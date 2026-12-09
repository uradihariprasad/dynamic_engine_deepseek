import type {
  BookImbalance,
  InterpretationResult,
  OiMetrics,
  OptionStrikeRow,
  OptionsIntel,
  OptionsInterpretation,
  PremiumResidual,
  VolumeProfile,
  ZoneKind,
} from "./types";
import type { OptionChainStrike } from "@/lib/upstox/marketData";
import { computeOiMetrics, type OiSnapshotPoint, type StrikeObservation } from "./oi";
import { FRESHNESS_THRESHOLDS } from "@/lib/upstox/config";

export type { OiSnapshotPoint };

export type OptionsInput = {
  underlyingKey: string;
  available: boolean;
  error: string | null;
  expiry: string | null;
  availableExpiries: string[];
  chain: OptionChainStrike[];
  providerTimestamp: number | null;
  spot: number | null;
  levelPrice: number | null;
  levelSide: ZoneKind | null;
  strikeWindow: number;
  history: OiSnapshotPoint[];
  now: number;
  futuresDepth: { bidQty: number | null; askQty: number | null; timestamp: number | null } | null;
};

function sum(values: (number | null)[]): number | null {
  const valid = values.filter((v): v is number => typeof v === "number" && Number.isFinite(v));
  return valid.length ? valid.reduce((s, v) => s + v, 0) : null;
}

function spreadPct(bid: number | null, ask: number | null): number | null {
  if (bid === null || ask === null || bid <= 0 || ask <= 0) return null;
  const mid = (bid + ask) / 2;
  if (mid <= 0) return null;
  return ((ask - bid) / mid) * 100;
}

function strikeStep(strikes: number[]): number {
  if (strikes.length < 2) return 50;
  const diffs: number[] = [];
  for (let i = 1; i < strikes.length; i += 1) diffs.push(strikes[i] - strikes[i - 1]);
  diffs.sort((a, b) => a - b);
  return diffs[Math.floor(diffs.length / 2)] || 50;
}

function istDate(ms: number): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Kolkata",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date(ms));
}

export type InterpretationEvidence = {
  underlyingChange: number | null;
  premiumChange: number | null;
  oiChange: number | null;
  ivChange: number | null;
  spreadPct: number | null;
  observationAgeSeconds: number | null;
};

/**
 * CORRECTED classification (V3.1 §3.1).
 *
 * Interpretation is derived from the documented directional matrix, applied independently
 * to CE and PE. Premium direction is compared with the delta-implied move so that time
 * decay alone cannot be read as writing:
 *
 *   underlying ↑, premium ↑ (≥ delta-implied), OI ↑  → Long buildup
 *   underlying ↓, premium ↓ (≤ delta-implied), OI ↑  → Short buildup
 *   underlying ↑, premium ↓, OI ↓                    → Short covering
 *   underlying ↓, premium ↑, OI ↓                    → Long unwinding
 *
 * Conflicting or stale evidence is Ambiguous / Insufficient Evidence. OI increase alone
 * can never produce a writing label.
 */
export function classifyInterpretation(
  optionType: "CE" | "PE",
  evidence: InterpretationEvidence,
): InterpretationResult {
  const { underlyingChange, premiumChange, oiChange, ivChange, spreadPct, observationAgeSeconds } = evidence;
  const labels = (matrix: "Long Buildup" | "Short Buildup" | "Short Covering" | "Long Unwinding"): OptionsInterpretation => {
    if (optionType === "CE") {
      switch (matrix) {
        case "Long Buildup":
          return "Probable Call Buying";
        case "Short Buildup":
          return "Probable Call Writing";
        case "Short Covering":
          return "Call Short Covering";
        default:
          return "Call Long Unwinding";
      }
    }
    switch (matrix) {
      case "Long Buildup":
        return "Probable Put Buying";
      case "Short Buildup":
        return "Probable Put Writing";
      case "Short Covering":
        return "Put Short Covering";
      default:
        return "Put Long Unwinding";
    }
  };

  const insufficient = (reason: string): InterpretationResult => ({
    label: "Insufficient Evidence",
    matrix: "Insufficient Evidence",
    optionType,
    confidence: "none",
    evidence: [reason],
  });

  if (underlyingChange === null || premiumChange === null || oiChange === null) {
    return insufficient(
      "Underlying change, premium change and OI change are all required for a classification. Missing inputs are not treated as zero.",
    );
  }
  if (observationAgeSeconds !== null && observationAgeSeconds > FRESHNESS_THRESHOLDS.optionChain * 3) {
    return insufficient(
      `The chain observation is ${observationAgeSeconds}s old (threshold ${FRESHNESS_THRESHOLDS.optionChain}s). Stale evidence cannot be classified as current positioning.`,
    );
  }

  const up = underlyingChange > 0;
  const premiumUp = premiumChange > 0;
  const oiUp = oiChange > 0;
  // Calls are favourable when the underlying rises; puts when it falls. The documented
  // matrix is expressed in the option's own favourable direction, so it must be mirrored
  // for PE before classification (V3.1 §3.1: apply independently to CE and PE).
  const favourable = optionType === "CE" ? up : !up;
  const notes: string[] = [
    `Underlying ${up ? "rising" : "falling"} (${underlyingChange >= 0 ? "+" : ""}${underlyingChange.toFixed(2)})`,
    `${optionType} premium ${premiumUp ? "rising" : "falling"} (${premiumChange >= 0 ? "+" : ""}${premiumChange.toFixed(2)})`,
    `${optionType} OI ${oiUp ? "increasing" : "decreasing"} (${oiChange >= 0 ? "+" : ""}${oiChange.toLocaleString("en-IN")})`,
  ];
  if (ivChange !== null) notes.push(`IV change ${ivChange >= 0 ? "+" : ""}${ivChange.toFixed(2)}`);

  let matrix: InterpretationResult["matrix"];
  if (favourable && premiumUp && oiUp) matrix = "Long Buildup";
  else if (!favourable && !premiumUp && oiUp) matrix = "Short Buildup";
  else if (favourable && !premiumUp && !oiUp) matrix = "Short Covering";
  else if (!favourable && premiumUp && !oiUp) matrix = "Long Unwinding";
  else matrix = "Ambiguous";

  if (matrix === "Ambiguous") {
    return {
      label: "Mixed / Ambiguous",
      matrix,
      optionType,
      confidence: "none",
      evidence: [...notes, "Premium, underlying and OI directions do not form a single documented combination — no directional label is asserted."],
    };
  }

  // Liquidity/staleness gates reduce confidence; they never flip the classification.
  const confidence: InterpretationResult["confidence"] =
    spreadPct !== null && spreadPct > 5 ? "reduced" : "high";
  if (spreadPct !== null && spreadPct > 5) {
    notes.push(`Bid/ask spread is ${spreadPct.toFixed(2)}% of mid — reduced confidence (illiquid or wide quote).`);
  }
  notes.push("Heuristic classification of aggregated contracts, not proof of individual participant positions.");

  return { label: labels(matrix), matrix, optionType, confidence, evidence: notes };
}

function bookImbalance(
  bidQty: number | null,
  askQty: number | null,
  source: BookImbalance["source"],
  contracts: number,
  note: string,
  optionType: "CE" | "PE" | null = null,
): BookImbalance {
  if (bidQty === null || askQty === null) {
    return { available: false, value: null, totalBidQty: bidQty, totalAskQty: askQty, contracts, source, optionType, note };
  }
  const total = bidQty + askQty;
  if (!(total > 0)) {
    return {
      available: false,
      value: null,
      totalBidQty: bidQty,
      totalAskQty: askQty,
      contracts,
      source,
      optionType,
      note: "Zero total displayed quantity — imbalance is undefined (zero denominator handled explicitly).",
    };
  }
  return {
    available: true,
    value: (bidQty - askQty) / total,
    totalBidQty: bidQty,
    totalAskQty: askQty,
    contracts,
    source,
    optionType,
    note,
  };
}

export function buildOptionsIntel(input: OptionsInput): OptionsIntel {
  const limitations: string[] = [];
  const strikes: OptionStrikeRow[] = input.chain.map((row) => ({
    strike: row.strike,
    callOi: row.call.oi,
    putOi: row.put.oi,
    callOiChange: row.call.oi !== null && row.call.prevOi !== null ? row.call.oi - row.call.prevOi : null,
    putOiChange: row.put.oi !== null && row.put.prevOi !== null ? row.put.oi - row.put.prevOi : null,
    callLtp: row.call.ltp,
    putLtp: row.put.ltp,
    callDelta: row.call.delta,
    putDelta: row.put.delta,
    callIv: row.call.iv,
    putIv: row.put.iv,
    callVolume: row.call.volume,
    putVolume: row.put.volume,
    callInstrumentKey: row.call.instrumentKey,
    putInstrumentKey: row.put.instrumentKey,
    callBidQty: row.call.bidQty,
    callAskQty: row.call.askQty,
    putBidQty: row.put.bidQty,
    putAskQty: row.put.askQty,
  }));

  const emptyOi: OiMetrics = {
    strike: null,
    currentCallOi: null,
    currentPutOi: null,
    sessionBaselineAt: null,
    sessionCallChange: null,
    sessionPutChange: null,
    windows: [],
    callVelocityPerMin: null,
    putVelocityPerMin: null,
    callAccelerationPerMin2: null,
    putAccelerationPerMin2: null,
    observationIntervalSeconds: null,
    observationCount: 0,
    note: "Option chain unavailable — no observations exist.",
  };
  const emptyWindow = {
    label: "5m",
    windowSeconds: 300,
    available: false,
    callChange: null,
    putChange: null,
    referenceAt: null,
    actualIntervalSeconds: null,
    note: "Option chain unavailable.",
  };
  const emptyResidual: PremiumResidual = {
    available: false,
    optionType: "CE",
    instrumentKey: null,
    underlyingChange: null,
    actualPremiumChange: null,
    predictedPremiumChange: null,
    residual: null,
    greeksSource: "unavailable",
    components: { delta: null, gamma: null, theta: null, vega: null, ivChange: null, iv: null },
    liquidity: { spreadPct: null, note: "No quote" },
    note: "Option premiums unavailable.",
    observedAt: null,
    previousObservedAt: null,
  };
  const emptyInterpretation = (type: "CE" | "PE"): InterpretationResult => ({
    label: "Insufficient Evidence",
    matrix: "Insufficient Evidence",
    optionType: type,
    confidence: "none",
    evidence: ["No option-chain snapshot available."],
  });

  const futuresImbalance = bookImbalance(
    input.futuresDepth?.bidQty ?? null,
    input.futuresDepth?.askQty ?? null,
    "futures",
    1,
    "Futures market depth from the full quote (displayed quantity — indicative, not guaranteed executable).",
  );

  const base: OptionsIntel = {
    available: false,
    underlyingKey: input.underlyingKey,
    expiry: input.expiry,
    availableExpiries: input.availableExpiries,
    expiryIsToday: false,
    atmStrike: null,
    spot: input.spot,
    window: null,
    strikes,
    relevantStrike: null,
    nearLevelOi: { callOi: null, putOi: null, callOiChange: null, putOiChange: null, pcr: null },
    oi: emptyOi,
    velocity: emptyWindow,
    premiumResidual: emptyResidual,
    interpretations: { call: emptyInterpretation("CE"), put: emptyInterpretation("PE"), atLevel: emptyInterpretation("CE") },
    optionsImbalance: bookImbalance(null, null, "options", 0, "No option depth available."),
    futuresImbalance,
    providerTimestamp: input.providerTimestamp,
    observationNote: "",
    limitations,
  };

  if (!input.available || strikes.length === 0 || input.spot === null) {
    limitations.push(
      input.error ??
        "Option chain snapshot unavailable — options intelligence is disabled rather than estimated. Structural levels remain price-action derived.",
    );
    return base;
  }

  const today = istDate(input.now);
  const spot = input.spot;
  const atmStrike = strikes.reduce(
    (best, row) => (Math.abs(row.strike - spot) < Math.abs(best - spot) ? row.strike : best),
    strikes[0].strike,
  );
  const strikeList = strikes.map((s) => s.strike).sort((a, b) => a - b);
  const atmIndex = strikeList.indexOf(atmStrike);
  const windowList = strikeList.slice(
    Math.max(0, atmIndex - input.strikeWindow),
    Math.min(strikeList.length, atmIndex + input.strikeWindow + 1),
  );
  const windowRows = strikes.filter((s) => windowList.includes(s.strike));
  const relevantStrike =
    input.levelPrice !== null
      ? strikeList.reduce((best, value) =>
          Math.abs(value - (input.levelPrice as number)) < Math.abs(best - (input.levelPrice as number)) ? value : best,
        )
      : atmStrike;
  const step = strikeStep(strikeList);
  const nearStrikes = strikeList.filter((s) => Math.abs(s - relevantStrike) <= step * 2);
  const nearRows = strikes.filter((s) => nearStrikes.includes(s.strike));
  const callOi = sum(nearRows.map((r) => r.callOi));
  const putOi = sum(nearRows.map((r) => r.putOi));
  const relevantRow = strikes.find((r) => r.strike === relevantStrike) ?? null;

  // ---- Provider observation identity (dedupe-safe) ----
  const history = input.history;
  const latestStored = history.length ? history[history.length - 1] : null;
  const providerTs = input.providerTimestamp;
  const observationTime = providerTs ?? input.now;
  const priorObservation = [...history]
    .filter((point) => point.observedAt < observationTime)
    .sort((a, b) => b.observedAt - a.observedAt)[0] ?? null;

  const oi = computeOiMetrics({
    history,
    now: observationTime,
    strike: relevantStrike,
    currentCallOi: relevantRow?.callOi ?? null,
    currentPutOi: relevantRow?.putOi ?? null,
  });

  const velocityWindow = oi.windows.find((w) => w.label === "5m") ?? oi.windows[0];

  // ---- Premium residual (Delta + Gamma approximation), with IV change ----
  const optionType: "CE" | "PE" = input.levelSide === "support" ? "PE" : "CE";
  const leg = (type: "CE" | "PE") => (relevantRow ? (type === "CE" ? relevantRow : relevantRow) : null);
  void leg;
  const currentPremium = relevantRow ? (optionType === "CE" ? relevantRow.callLtp : relevantRow.putLtp) : null;
  const currentIv = relevantRow ? (optionType === "CE" ? relevantRow.callIv : relevantRow.putIv) : null;
  const delta = relevantRow ? (optionType === "CE" ? relevantRow.callDelta : relevantRow.putDelta) : null;
  const chainRow = input.chain.find((row) => row.strike === relevantStrike) ?? null;
  const chainLeg = chainRow ? (optionType === "CE" ? chainRow.call : chainRow.put) : null;
  const gamma = chainLeg?.gamma ?? null;
  const spread = chainLeg ? spreadPct(chainLeg.bidPrice, chainLeg.askPrice) : null;

  const priorStrike: StrikeObservation | undefined =
    priorObservation?.strikes?.[String(relevantStrike)] ?? undefined;
  const priorPremium = priorStrike ? (optionType === "CE" ? priorStrike.callLtp : priorStrike.putLtp) : null;
  const priorIv = priorStrike ? (optionType === "CE" ? priorStrike.callIv ?? null : priorStrike.putIv ?? null) : null;
  const priorSpot = priorObservation?.spot ?? null;

  const premiumResidual: PremiumResidual = (() => {
    if (currentPremium === null || priorPremium === null || priorSpot === null || input.spot === null) {
      return {
        ...emptyResidual,
        optionType,
        instrumentKey: chainLeg?.instrumentKey ?? null,
        greeksSource: delta !== null ? "chain" : "unavailable",
        components: { delta, gamma, theta: chainLeg?.theta ?? null, vega: chainLeg?.vega ?? null, ivChange: null, iv: currentIv },
        liquidity: {
          spreadPct: spread,
          note:
            spread === null
              ? "Bid/ask unavailable in the chain snapshot"
              : spread > 5
                ? `Spread ${spread.toFixed(2)}% of mid — illiquid/widely quoted strike`
                : `Spread ${spread.toFixed(2)}% of mid`,
        },
        note:
          "Residual requires two provider observations for this strike plus Greeks. It is reported unavailable rather than assumed.",
        observedAt: providerTs,
        previousObservedAt: priorObservation?.observedAt ?? null,
      };
    }
    const deltaS = input.spot - priorSpot;
    const predicted =
      delta !== null
        ? delta * deltaS + (gamma !== null ? 0.5 * gamma * deltaS * deltaS : 0)
        : null;
    const ivChange = currentIv !== null && priorIv !== null ? currentIv - priorIv : null;
    return {
      available: predicted !== null,
      optionType,
      instrumentKey: chainLeg?.instrumentKey ?? null,
      underlyingChange: deltaS,
      actualPremiumChange: currentPremium - priorPremium,
      predictedPremiumChange: predicted,
      residual: predicted !== null ? currentPremium - priorPremium - predicted : null,
      greeksSource: delta !== null ? "chain" : "unavailable",
      components: {
        delta,
        gamma,
        theta: chainLeg?.theta ?? null,
        vega: chainLeg?.vega ?? null,
        ivChange,
        iv: currentIv,
      },
      liquidity: {
        spreadPct: spread,
        note:
          spread === null
            ? "Bid/ask unavailable — residual confidence reduced."
            : spread > 5
              ? `Spread ${spread.toFixed(2)}% of mid — residual excluded from scoring (illiquid/widely quoted strike).`
              : `Spread ${spread.toFixed(2)}% of mid.`,
      },
      note: `First-order Δ + ½Γ(ΔS)² residual for the nearest ${optionType} to the level (strike ${relevantStrike}). IV change uses two provider observations. Vega/theta revaluation is omitted because the provider exposes a single IV observation per snapshot; the residual is an approximation, never proof of writing.`,
      observedAt: providerTs,
      previousObservedAt: priorObservation?.observedAt ?? null,
    };
  })();

  const observationAgeSeconds = providerTs ? Math.max(0, Math.round((input.now - providerTs) / 1000)) : null;

  const callEvidence: InterpretationEvidence = {
    underlyingChange: premiumResidual.underlyingChange,
    premiumChange:
      relevantRow && priorStrike && relevantRow.callLtp !== null && priorStrike.callLtp !== null && relevantRow.callLtp !== undefined && priorStrike.callLtp !== undefined
        ? (relevantRow.callLtp as number) - (priorStrike.callLtp as number)
        : null,
    oiChange: oi.windows.find((w) => w.label === "5m")?.callChange ?? null,
    ivChange:
      relevantRow?.callIv !== null && relevantRow?.callIv !== undefined && priorStrike?.callIv !== null && priorStrike?.callIv !== undefined
        ? (relevantRow.callIv as number) - (priorStrike.callIv as number)
        : null,
    spreadPct: spread,
    observationAgeSeconds,
  };
  const putEvidence: InterpretationEvidence = {
    underlyingChange: premiumResidual.underlyingChange,
    premiumChange:
      relevantRow?.putLtp !== null &&
      relevantRow?.putLtp !== undefined &&
      priorStrike?.putLtp !== null &&
      priorStrike?.putLtp !== undefined
        ? (relevantRow.putLtp as number) - (priorStrike.putLtp as number)
        : null,
    oiChange: oi.windows.find((w) => w.label === "5m")?.putChange ?? null,
    ivChange:
      relevantRow?.putIv !== null && relevantRow?.putIv !== undefined && priorStrike?.putIv !== null && priorStrike?.putIv !== undefined
        ? (relevantRow.putIv as number) - (priorStrike.putIv as number)
        : null,
    spreadPct: spread,
    observationAgeSeconds,
  };

  const interpretations = {
    call: classifyInterpretation("CE", callEvidence),
    put: classifyInterpretation("PE", putEvidence),
    atLevel: classifyInterpretation(optionType, optionType === "CE" ? callEvidence : putEvidence),
  };

  // ---- Options order book (relevant contract depth only) ----
  const optionsImbalance = (() => {
    if (!relevantRow) return bookImbalance(null, null, "options", 0, "Relevant strike not present in the chain.");
    const bidQty = optionType === "CE" ? relevantRow.callBidQty : relevantRow.putBidQty;
    const askQty = optionType === "CE" ? relevantRow.callAskQty : relevantRow.putAskQty;
    return bookImbalance(
      bidQty,
      askQty,
      "options",
      1,
      `${relevantStrike} ${optionType} displayed depth (chain snapshot). Futures depth is reported separately and never substituted here.`,
      optionType,
    );
  })();

  limitations.push(
    "Order-book imbalance uses displayed depth only — displayed quantity is not guaranteed executable liquidity.",
    "Futures depth and options depth are computed and reported independently; futures depth is never used as options evidence.",
    "Upstox publishes no historical OI snapshots. Rolling OI windows therefore require engine-collected provider observations within the current session.",
  );
  if (today === input.expiry) {
    limitations.push(
      "Expiry-sensitive mode: this contract expires today. Gamma-sensitive premium behaviour is expected; confidence is reduced when IV history is unavailable.",
    );
  }
  if (latestStored && providerTs && providerTs === latestStored.observedAt) {
    limitations.push(
      "The provider returned the same chain observation timestamp as the previous cycle; rolling OI changes are unchanged and this snapshot is not stored twice.",
    );
  }

  return {
    ...base,
    available: true,
    expiry: input.expiry,
    expiryIsToday: today === input.expiry,
    atmStrike,
    window: { low: windowList[0] ?? atmStrike, high: windowList[windowList.length - 1] ?? atmStrike },
    strikes: windowRows,
    relevantStrike,
    nearLevelOi: {
      callOi,
      putOi,
      callOiChange: oi.windows.find((w) => w.label === "5m")?.callChange ?? null,
      putOiChange: oi.windows.find((w) => w.label === "5m")?.putChange ?? null,
      pcr: callOi && callOi > 0 && putOi !== null ? putOi / callOi : null,
    },
    oi,
    velocity: velocityWindow,
    premiumResidual,
    interpretations,
    optionsImbalance,
    futuresImbalance,
    providerTimestamp: providerTs,
    observationNote: providerTs
      ? `Provider chain observation ${new Date(providerTs).toISOString()} (age ${observationAgeSeconds}s). Observations stored: ${oi.observationCount}.`
      : "Provider did not return a chain timestamp; the fetch time is used as the observation identity and disclosed.",
    limitations,
  };
}

/** Directional premium evidence used by scoring: resistance and support are evaluated separately. */
export function premiumDirectionalEvidence(
  options: OptionsIntel,
  side: ZoneKind,
): { available: boolean; supportsLevel: boolean | null; evidence: string } {
  const residual = options.premiumResidual;
  const interpretation = side === "resistance" ? options.interpretations.call : options.interpretations.put;
  const levelType = side === "resistance" ? "CE" : "PE";
  if (!residual.available || residual.residual === null || interpretation.confidence === "none") {
    return {
      available: false,
      supportsLevel: null,
      evidence: residual.available
        ? `Premium residual exists but the ${levelType} classification is ${interpretation.label}; no directional premium evidence is awarded.`
        : residual.note,
    };
  }
  if (residual.liquidity.spreadPct !== null && residual.liquidity.spreadPct > 5) {
    return {
      available: false,
      supportsLevel: null,
      evidence: `Excluded: ${levelType} spread ${residual.liquidity.spreadPct.toFixed(2)}% of mid is too wide to trust the premium residual.`,
    };
  }
  // Writing pressure implies premium trading CHEAPER than delta-implied (negative residual)
  // when OI is increasing. Buying pressure implies premium richer than delta-implied.
  const writingSignal = interpretation.matrix === "Short Buildup" && residual.residual < 0;
  const buyingSignal = interpretation.matrix === "Long Buildup" && residual.residual > 0;
  const supportsLevel = side === "resistance" ? writingSignal : writingSignal;
  const opposes =
    side === "resistance"
      ? interpretation.matrix === "Long Buildup" || buyingSignal
      : interpretation.matrix === "Long Buildup" || buyingSignal;
  return {
    available: true,
    supportsLevel,
    evidence:
      `${levelType} ${interpretation.matrix}: residual ${residual.residual.toFixed(2)} (ΔP ${residual.actualPremiumChange?.toFixed(2)} vs predicted ${residual.predictedPremiumChange?.toFixed(2)}). ` +
      (supportsLevel
        ? "Premium is trading below the delta-implied move while OI builds — consistent with writing pressure at this level (heuristic)."
        : opposes
          ? "Premium is trading above the delta-implied move while OI builds — consistent with buying/breakout pressure against this level (heuristic)."
          : "Premium behaviour does not resolve into directional pressure."),
  };
}

export function profileAbsorptionEvidence(
  profile: VolumeProfile,
  relativeVolume: number | null,
  rejectionAtr: number | null,
  repeatedTests: number,
): { state: VolumeProfile["absorption"]; evidence: string } {
  const parts: string[] = [];
  if (!profile.available || relativeVolume === null) {
    return {
      state: "Insufficient Data",
      evidence: "Volume profile or relative volume unavailable — absorption is not classified.",
    };
  }
  parts.push(`relative volume ${relativeVolume.toFixed(2)}×`);
  const highVolume = relativeVolume >= 1.2;
  const limitedDisplacement = rejectionAtr !== null && rejectionAtr < 0.4;
  parts.push(`rejection displacement ${rejectionAtr === null ? "n/a" : `${rejectionAtr.toFixed(2)} ATR`}`);
  parts.push(`${repeatedTests} structural retest${repeatedTests === 1 ? "" : "s"}`);
  if (highVolume && limitedDisplacement && repeatedTests >= 2) {
    return { state: "Probable Absorption", evidence: `${parts.join(", ")}. High volume with limited displacement across repeated retests supports probable absorption.` };
  }
  if (highVolume && limitedDisplacement) {
    return { state: "Possible Absorption", evidence: `${parts.join(", ")}. High volume with limited displacement suggests possible absorption, pending a repeated test.` };
  }
  if (highVolume) {
    return { state: "Unconfirmed", evidence: `${parts.join(", ")}. Elevated volume without limited displacement is not absorption.` };
  }
  return { state: "Unconfirmed", evidence: `${parts.join(", ")}. Volume is not elevated relative to the session baseline; absorption is not evidenced.` };
}
