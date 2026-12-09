import type {
  Candle,
  LevelCandidate,
  OptionsIntel,
  PillarScore,
  ReactionClass,
  ScoreComponent,
  StrengthTrend,
  VolumeProfile,
  ZoneKind,
} from "./types";
import { closeLocationInRange, overlap } from "./candles";
import { premiumDirectionalEvidence } from "./options";

export const PILLAR_MAX = { priceAction: 35, options: 25, volume: 20, reaction: 20 } as const;
export const TOTAL_MAX = 100;

export type ScoreInput = {
  candidate: LevelCandidate;
  cmp: number;
  atr1: number | null;
  atr5: number | null;
  profile: VolumeProfile;
  options: OptionsIntel;
  reaction: ReactionClass;
  mappedProfile: { kind: string; value: number; distanceAtr: number } | null;
  latest1m: Candle | null;
  lastCompleted1m: Candle | null;
  relativeVolumeNow: number | null;
  absorptionState: import("./types").AbsorptionState | null;
  absorptionEvidence: string;
  anchorsAvailable: { previousDay: boolean; openingRange: boolean; currentDay: boolean };
  timeframeAtr: number | null;
  strengthTrend: StrengthTrend;
};

export type ScoreResult = {
  score: number | null;
  coveragePct: number;
  provisional: boolean;
  pillars: PillarScore[];
  components: ScoreComponent[];
  reason: string;
  evidenceNotes: string[];
};

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

function component(
  key: string,
  label: string,
  max: number,
  awarded: number | null,
  evidence: string,
  sourceTimestamp: number | null = null,
): ScoreComponent {
  return { key, label, max, awarded, evidence, available: awarded !== null, sourceTimestamp };
}

/**
 * Deterministic 0–100 base score. Missing inputs are never scored as zero: each
 * component is either measured or marked unavailable, and the final score is
 * normalised over available weight with explicit coverage disclosure.
 */
export function scoreLevel(input: ScoreInput): ScoreResult {
  const { candidate, cmp, atr5, atr1, profile, options, reaction } = input;
  const zone = candidate.zone;
  const notes: string[] = [];

  // ---------------- Pillar 1: Price action structure (35) ----------------
  const reactionEvidence = zone.reaction;
  const baseTf = zone.timeframe === "15m" ? 9 : zone.timeframe === "5m" ? 7 : 5;
  // Reaction-zone quality (V3.2 §5.1): independent tests, rejection efficiency and
  // acceptance status. Confirmed structural anchors carry the highest structural priority.
  const reactionPoints = (() => {
    if (!reactionEvidence) return null;
    let points = 0;
    points += Math.min(2, reactionEvidence.independentTests * 0.5);
    if (reactionEvidence.rejectionEfficiency !== null && reactionEvidence.rejectionEfficiency >= 1) points += 0.5;
    if (reactionEvidence.acceptance === "acceptance") points -= 1;
    if (reactionEvidence.invalidated) points = 0;
    return clamp(points, 0, 3);
  })();
  const tfPoints = baseTf + (reactionPoints ?? 0) + (zone.structuralValidity === "confirmed" ? (zone.timeframe === "15m" ? 3 : 2) : 0);
  const timeframeQuality = component(
    "tf",
    "Timeframe & reaction quality",
    12,
    clamp(tfPoints, 0, 12),
    zone.structuralValidity === "confirmed"
      ? `Confirmed ${zone.timeframe} structural anchor (${zone.swingIds.length} pivot${zone.swingIds.length === 1 ? "" : "s"}) with ${zone.displacementAtr.toFixed(2)} ATR displacement.${reactionEvidence ? ` Merged ${reactionEvidence.independentTests} independent reaction test(s); rejection efficiency ${reactionEvidence.rejectionEfficiency === null ? "n/a" : `${reactionEvidence.rejectionEfficiency.toFixed(2)}×`}; acceptance ${reactionEvidence.acceptance}.` : ""}`
      : `Reaction zone (${zone.timeframe}) from ${reactionEvidence?.sources.join(", ") ?? "observed reactions"} with ${reactionEvidence?.independentTests ?? 0} independent tests, rejection ${reactionEvidence?.rejectionDistanceAtr.toFixed(2) ?? "n/a"} ATR, penetration ${reactionEvidence?.penetrationDepthAtr?.toFixed(2) ?? "n/a"} ATR, acceptance ${reactionEvidence?.acceptance ?? "n/a"}.`,
    reactionEvidence?.latestReactionTs ?? zone.anchorTs,
  );

  const impulse = component(
    "impulse",
    "Impulse displacement",
    10,
    atr5 ? clamp(zone.displacementAtr / 1.5, 0, 1) * 10 : null,
    atr5
      ? `ATR-normalised departure ${zone.displacementAtr.toFixed(2)} ATR${zone.impulseBodyAtr !== null ? `; origin candle body ${zone.impulseBodyAtr.toFixed(2)} ATR` : ""}.`
      : "ATR unavailable — displacement cannot be normalised.",
    zone.anchorTs,
  );

  const confluenceParts: { points: number; max: number; label: string; available: boolean }[] = [];
  confluenceParts.push({
    points: candidate.confluence.equalLevel ? 4 : 0,
    max: 4,
    label: candidate.confluence.equalLevel
      ? `${candidate.confluence.equalLevel.count} independent equal ${zone.kind === "resistance" ? "highs" : "lows"} within ${candidate.confluence.equalLevel.tolerance.toFixed(2)}`
      : "No independent equal highs/lows",
    available: true,
  });
  confluenceParts.push({
    points: candidate.confluence.previousDay ? 3 : 0,
    max: 3,
    label: candidate.confluence.previousDay
      ? `Overlaps ${candidate.confluence.previousDay.role} ${candidate.confluence.previousDay.value.toFixed(2)}`
      : "No previous-day anchor overlap",
    available: input.anchorsAvailable.previousDay,
  });
  confluenceParts.push({
    points: candidate.confluence.openingRange ? 2 : 0,
    max: 2,
    label: candidate.confluence.openingRange
      ? `Overlaps ${candidate.confluence.openingRange.role} ${candidate.confluence.openingRange.value.toFixed(2)}`
      : "No opening-range overlap",
    available: input.anchorsAvailable.openingRange,
  });
  confluenceParts.push({
    points: candidate.confluence.multiTimeframe.length > 1 ? 3 : 0,
    max: 3,
    label:
      candidate.confluence.multiTimeframe.length > 1
        ? `Independent timeframe alignment: ${candidate.confluence.multiTimeframe.join(", ")}`
        : "Single-timeframe structure",
    available: true,
  });
  confluenceParts.push({
    points: candidate.confluence.supplyDemandOverlap ? 2 : 0,
    max: 2,
    label: candidate.confluence.supplyDemandOverlap
      ? `Overlaps separate ${candidate.confluence.supplyDemandOverlap.timeframe} supply/demand zone`
      : "No separate supply/demand overlap",
    available: true,
  });
  confluenceParts.push({
    points: candidate.confluence.profile || input.mappedProfile ? 3 : 0,
    max: 3,
    label: candidate.confluence.profile
      ? `Coincides with ${candidate.confluence.profile.kind} (${candidate.confluence.profile.value.toFixed(2)}, ${candidate.confluence.profile.distanceAtr.toFixed(2)} ATR)`
      : input.mappedProfile
        ? `Coincides with mapped ${input.mappedProfile.kind} (${input.mappedProfile.value.toFixed(2)})`
        : "No volume-profile confluence",
    available: profile.available,
  });
  const availableConfluenceMax = confluenceParts.filter((p) => p.available).reduce((s, p) => s + p.max, 0);
  const confluenceAwarded = confluenceParts.filter((p) => p.available).reduce((s, p) => s + p.points, 0);
  const confluence = component(
    "confluence",
    "Structural confluence",
    13,
    availableConfluenceMax > 0 ? (confluenceAwarded / availableConfluenceMax) * 13 : null,
    confluenceParts.map((p) => `${p.available ? "" : "[unavailable] "}${p.label}`).join(" · "),
    zone.anchorTs,
  );

  // ---------------- Pillar 2: Options intelligence (25) ----------------
  // V3.1 §3.3 / §10.5: futures depth is NEVER scored here. Only options depth counts.
  const oi = options.oi;
  const strikeSide = zone.kind === "resistance" ? "call" : "put";
  const nearOi = zone.kind === "resistance" ? options.nearLevelOi.callOi : options.nearLevelOi.putOi;
  const windowOi =
    options.strikes.length > 0
      ? options.strikes.reduce((acc, row) => acc + ((zone.kind === "resistance" ? row.callOi : row.putOi) ?? 0), 0)
      : null;
  const oiConcentration =
    options.available && windowOi && windowOi > 0 && nearOptional(nearOi) !== null
      ? clamp((nearOptional(nearOi) as number) / windowOi, 0, 1)
      : null;
  const oiStructure = component(
    "oi",
    "OI structure near level",
    5,
    oiConcentration !== null ? oiConcentration * 5 : null,
    oiConcentration !== null
      ? `Nearest ${zone.kind === "resistance" ? "CE" : "PE"} strikes hold ${(oiConcentration * 100).toFixed(1)}% of the window OI (level strike ${options.relevantStrike ?? "n/a"}). Current OI ${nearOi?.toLocaleString("en-IN") ?? "n/a"}.`
      : options.available
        ? "Option chain lacks OI for the nearest strikes."
        : "Option chain unavailable — OI structure not scored.",
    options.providerTimestamp,
  );

  const interpretation = strikeSide === "call" ? options.interpretations.call : options.interpretations.put;
  const window5 = oi.windows.find((w) => w.label === "5m") ?? null;
  const window15 = oi.windows.find((w) => w.label === "15m") ?? null;
  const deltaOi = zone.kind === "resistance" ? window5?.callChange ?? null : window5?.putChange ?? null;
  const deltaOi15 = zone.kind === "resistance" ? window15?.callChange ?? null : window15?.putChange ?? null;
  const velocity = zone.kind === "resistance" ? oi.callVelocityPerMin : oi.putVelocityPerMin;
  // V3.2 §9C: the previous version compared BOTH sides to "Short Buildup". That is wrong for
  // PE: at support, put WRITING (Short Buildup on PE) is supportive, and put BUYING
  // (Long Buildup on PE) is breakdown pressure. The interpretation is already option-type
  // aware (classifyInterpretation mirrors the matrix for PE), so the mapping is explicit:
  //   resistance + CE Short Buildup  → writing above price → supportive
  //   support    + PE Short Buildup  → writing below price → supportive
  //   Long Buildup on either side    → buying pressure against the zone → not supportive
  const writingSide: "CE" | "PE" = zone.kind === "resistance" ? "CE" : "PE";
  const supportiveOi = interpretation.optionType === writingSide && interpretation.matrix === "Short Buildup";
  const opposingOi =
    interpretation.optionType === writingSide &&
    (interpretation.matrix === "Long Buildup" || interpretation.matrix === "Short Covering");
  const oiVelocityPoints = (() => {
    if (!oi.observationCount || deltaOi === null) return null;
    let points = supportiveOi ? 3.5 : interpretation.matrix === "Ambiguous" || interpretation.matrix === "Insufficient Evidence" ? 1.5 : 0.5;
    if (deltaOi15 !== null && supportiveOi && Math.sign(deltaOi15) === Math.sign(deltaOi)) points += 1.5;
    return clamp(points, 0, 5);
  })();
  const oiVelocityComponent = component(
    "oiVelocity",
    "Rolling OI change & velocity",
    5,
    oiVelocityPoints,
    oi.observationCount === 0
      ? oi.note
      : `ΔOI 5m ${deltaOi?.toLocaleString("en-IN") ?? "unavailable"} · ΔOI 15m ${deltaOi15?.toLocaleString("en-IN") ?? "unavailable"} · session ${(zone.kind === "resistance" ? oi.sessionCallChange : oi.sessionPutChange)?.toLocaleString("en-IN") ?? "unavailable"} · velocity ${velocity === null ? "unavailable" : `${velocity.toFixed(0)}/min`} · acceleration ${(zone.kind === "resistance" ? oi.callAccelerationPerMin2 : oi.putAccelerationPerMin2) === null ? "unavailable" : `${((zone.kind === "resistance" ? oi.callAccelerationPerMin2 : oi.putAccelerationPerMin2) as number).toFixed(0)}/min²`}. ${interpretation.optionType} classification ${interpretation.label} (${interpretation.matrix}) — ${supportiveOi ? "writing pressure supports this zone" : opposingOi ? "buying/covering pressure works against this zone" : "no directional OI conclusion"}.`,
    options.providerTimestamp,
  );

  const premiumEvidence = premiumDirectionalEvidence(options, zone.kind);
  const premiumAwarded = (() => {
    if (!premiumEvidence.available || premiumEvidence.supportsLevel === null) return null;
    return premiumEvidence.supportsLevel ? 8 : interpretation.matrix === "Ambiguous" ? 3 : 0;
  })();
  const premium = component(
    "premium",
    "Premium reaction (directional)",
    8,
    premiumAwarded,
    premiumEvidence.evidence,
    options.providerTimestamp,
  );

  const imbalance = component(
    "imbalance",
    "Options order-book imbalance",
    7,
    options.optionsImbalance.available && options.optionsImbalance.value !== null
      ? options.optionsImbalance.optionType === writingSide
        ? clamp((zone.kind === "resistance" ? -options.optionsImbalance.value : options.optionsImbalance.value) * 0.5 + 0.5, 0, 1) * 7
        : null
      : null,
    options.optionsImbalance.value !== null
      ? `Relevant ${zone.kind === "resistance" ? "CE" : "PE"} displayed depth imbalance ${(options.optionsImbalance.value * 100).toFixed(1)}% (bid ${options.optionsImbalance.totalBidQty ?? "n/a"} / ask ${options.optionsImbalance.totalAskQty ?? "n/a"}). ${options.optionsImbalance.note}`
      : options.optionsImbalance.note,
    options.providerTimestamp,
  );

  // ---------------- Pillar 3: Volume intelligence (20) ----------------
  const profileDistance = (() => {
    if (!profile.available || !atr5 || atr5 <= 0) return null;
    const candidates = [
      { kind: "POC", value: profile.poc },
      { kind: "VAH", value: profile.vah },
      { kind: "VAL", value: profile.val },
      { kind: "VWAP", value: profile.vwap },
    ].filter((c): c is { kind: string; value: number } => c.value !== null);
    if (!candidates.length) return null;
    let best = candidates[0];
    for (const candidateItem of candidates) {
      if (Math.abs(candidateItem.value - zone.mid) < Math.abs(best.value - zone.mid)) best = candidateItem;
    }
    return { kind: best.kind, value: best.value, distanceAtr: Math.abs(best.value - zone.mid) / atr5 };
  })();
  const profilePoints =
    profileDistance === null
      ? null
      : profileDistance.distanceAtr <= 0.15
        ? 10
        : profileDistance.distanceAtr <= 0.35
          ? 7
          : profileDistance.distanceAtr <= 0.6
            ? 4
            : profileDistance.distanceAtr <= 1
              ? 2
              : 0;
  const profileConfluence = component(
    "profile",
    "Volume profile confluence",
    10,
    profilePoints,
    profileDistance
      ? `Nearest profile reference ${profileDistance.kind} at ${profileDistance.value.toFixed(2)} (${profileDistance.distanceAtr.toFixed(2)} ATR from zone mid).`
      : profile.available
        ? "No profile references available for comparison."
        : profile.limitations.join(" "),
    profile.available ? null : null,
  );

  const testCandle = findLatestTestCandle(input.lastCompleted1m, zone.high, zone.low);
  const absorptionAwarded = (() => {
    if (!input.absorptionState) return null;
    switch (input.absorptionState) {
      case "Probable Absorption":
        return 10;
      case "Possible Absorption":
        return 6;
      case "Unconfirmed":
        return 2;
      default:
        return null;
    }
  })();
  const absorptionComponent = component(
    "absorption",
    "Absorption & relative volume",
    10,
    absorptionAwarded,
    input.absorptionEvidence ??
      "Absorption requires relative volume, limited displacement and repeated tests; classification unavailable.",
    input.lastCompleted1m?.ts ?? null,
  );

  // ---------------- Pillar 4: Live price reaction (20) ----------------
  const tests = zone.tests;
  const latestTest = tests[tests.length - 1] ?? null;
  const rejectionAwarded = (() => {
    if (!latestTest || !atr1) return null;
    const geometry = clamp(latestTest.rejectionAtr / 0.8, 0, 1) * 6;
    const penetrationPenalty = clamp(latestTest.penetrationAtr, 0, 1) * 3;
    const held = latestTest.closeInside ? 3 : 0;
    return clamp(geometry + held - penetrationPenalty, 0, 10);
  })();
  const rejection = component(
    "rejection",
    "Rejection geometry",
    10,
    rejectionAwarded,
    latestTest
      ? `Latest test ${new Date(latestTest.ts).toISOString()} showed ${latestTest.rejectionAtr.toFixed(2)} ATR rejection with ${latestTest.penetrationAtr.toFixed(2)} ATR penetration; close ${latestTest.closeInside ? "inside" : "outside"} the zone.`
      : "Zone has no completed test yet — rejection geometry unavailable.",
    latestTest?.ts ?? null,
  );

  const bounceEfficiency =
    latestTest && atr1 ? latestTest.rejectionAtr : null;
  const touchFatigueAwarded = (() => {
    if (bounceEfficiency === null || !atr5) return null;
    const efficiencyScore = clamp(bounceEfficiency / 0.8, 0, 1) * 6;
    const acceptancePenalty = reaction === "Price Acceptance" ? 4 : 0;
    const volumeConfirmation = latestTest?.relativeVolume && latestTest.relativeVolume >= 1.1 ? 2 : 0;
    const recency = latestTest && input.lastCompleted1m && input.lastCompleted1m.ts - latestTest.ts < 3 * 300_000 ? 2 : 0;
    return clamp(efficiencyScore + volumeConfirmation + recency - acceptancePenalty, 0, 10);
  })();
  const touchFatigue = component(
    "fatigue",
    "Bounce / rejection efficiency",
    10,
    touchFatigueAwarded,
    touchFatigueAwarded === null
      ? "No completed test — bounce efficiency unavailable (touch count alone is never penalised)."
      : `${tests.length} test${tests.length === 1 ? "" : "s"}; ${zone.kind === "resistance" ? "rejection" : "bounce"} efficiency ${bounceEfficiency?.toFixed(2)} ATR${reactionEvidence?.rejectionEfficiency !== null && reactionEvidence?.rejectionEfficiency !== undefined ? ` (latest vs previous ${reactionEvidence.rejectionEfficiency.toFixed(2)}×)` : ""}. Repeated tests are not penalised while rejection and volume remain strong.`,
    latestTest?.ts ?? null,
  );

  const pillars: PillarScore[] = [
    buildPillar("priceAction", "Price Action Structure", PILLAR_MAX.priceAction, [timeframeQuality, impulse, confluence]),
    buildPillar("options", "Options Intelligence", PILLAR_MAX.options, [oiStructure, oiVelocityComponent, premium, imbalance]),
    buildPillar("volume", "Volume Intelligence", PILLAR_MAX.volume, [profileConfluence, absorptionComponent]),
    buildPillar("reaction", "Live Price Reaction", PILLAR_MAX.reaction, [rejection, touchFatigue]),
  ];

  const components = pillars.flatMap((p) => p.components);
  const availableMax = pillars.reduce((s, p) => s + p.maxAvailable, 0);
  const awarded = pillars.reduce((s, p) => s + p.awardedAvailable, 0);
  const coveragePct = Math.round(availableMax);
  const score = availableMax > 0 ? (awarded / availableMax) * 100 : null;
  const provisional = availableMax < 70;

  const topEvidence = components
    .filter((c) => c.available && c.awarded !== null && c.awarded > 0)
    .sort((a, b) => (b.awarded ?? 0) / b.max - (a.awarded ?? 0) / a.max)
    .slice(0, 3)
    .map((c) => c.evidence.split(".")[0]);
  const missing = components.filter((c) => !c.available).map((c) => c.label);

  const reasonParts = [
    `${zone.kind === "resistance" ? "Resistance" : "Support"} from a confirmed ${zone.timeframe} swing at ${zone.anchorTs ? new Date(zone.anchorTs).toISOString() : "n/a"}.`,
    ...topEvidence,
    missing.length ? `Unavailable evidence: ${missing.join(", ")}.` : "All intended evidence available.",
    `Reaction: ${reaction}. Data coverage ${coveragePct}%${provisional ? " — score marked provisional." : ""}.`,
  ];
  if (input.strengthTrend === "Strengthening" || input.strengthTrend === "Weakening") {
    reasonParts.push(`Strength trend ${input.strengthTrend} across persisted score history.`);
  }
  notes.push(...missing.map((m) => `${m} unavailable`));

  return {
    score: score === null ? null : Math.round(clamp(score, 0, 100) * 10) / 10,
    coveragePct,
    provisional,
    pillars,
    components,
    reason: reasonParts.join(" "),
    evidenceNotes: notes,
  };
}

function buildPillar(
  key: PillarScore["key"],
  label: string,
  max: number,
  components: ScoreComponent[],
): PillarScore {
  const available = components.filter((c) => c.available);
  const maxAvailable = available.reduce((s, c) => s + c.max, 0);
  const awardedAvailable = available.reduce((s, c) => s + (c.awarded ?? 0), 0);
  return {
    key,
    label,
    max,
    awardedAvailable,
    maxAvailable,
    components,
    coveragePct: max > 0 ? (maxAvailable / max) * 100 : 0,
  };
}

function nearOptional(value: number | null): number | null {
  return value === null || !Number.isFinite(value) ? null : value;
}

function findLatestTestCandle(candle: Candle | null, zoneHigh: number, zoneLow: number): Candle | null {
  if (!candle) return null;
  return overlap(candle.low, candle.high, zoneLow, zoneHigh) > 0 ? candle : null;
}

export function levelDistanceAtr(price: number | null, cmp: number, atr: number | null): number | null {
  if (price === null || !atr || atr <= 0) return null;
  return Math.abs(cmp - price) / atr;
}

export function zoneSide(zone: { kind: ZoneKind }): ZoneKind {
  return zone.kind;
}

export function priceGeometry(candle: Candle): { closeLocation: number } {
  return { closeLocation: closeLocationInRange(candle) };
}
