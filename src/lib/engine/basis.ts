import type { BasisMapping, Candle } from "./types";

export type BasisInput = {
  spotLtp: number | null;
  spotTimestamp: number | null;
  futuresLtp: number | null;
  futuresTimestamp: number | null;
  futuresInstrumentKey: string | null;
  futuresSymbol: string | null;
  futuresExpiry: string | null;
  nextContractSymbol: string | null;
  futuresCandles: Candle[];
  spotCandles: Candle[];
  now: number;
};

export type BasisResult = BasisMapping & {
  samples: { ts: number; basis: number }[];
};

/**
 * Synchronised futures-to-spot basis mapping.
 * Basis = futures LTP − spot LTP; a futures reference level maps to
 * mappedSpot = futuresLevel − basis. The mapping is never applied when either
 * leg is stale or the basis distribution is unstable.
 */
export function computeBasis(input: BasisInput): BasisResult {
  const notes: string[] = [];
  const samples: { ts: number; basis: number }[] = [];
  const spotByTs = new Map(input.spotCandles.filter((c) => c.complete).map((c) => [c.ts, c.close]));
  for (const future of input.futuresCandles) {
    if (!future.complete) continue;
    const spotClose = spotByTs.get(future.ts);
    if (typeof spotClose === "number" && spotClose > 0) {
      samples.push({ ts: future.ts, basis: future.close - spotClose });
    }
  }
  const recent = samples.slice(-60);
  const basisNow =
    input.spotLtp !== null && input.futuresLtp !== null ? input.futuresLtp - input.spotLtp : null;
  const basisPct =
    basisNow !== null && input.spotLtp && input.spotLtp > 0 ? (basisNow / input.spotLtp) * 100 : null;
  const mean = recent.length ? recent.reduce((s, r) => s + r.basis, 0) / recent.length : null;
  const stdDev =
    recent.length > 2 && mean !== null
      ? Math.sqrt(recent.reduce((s, r) => s + (r.basis - mean) ** 2, 0) / (recent.length - 1))
      : null;
  const prior = recent.length > 10 ? recent[recent.length - 10].basis : null;
  const basisChangePct =
    basisNow !== null && prior !== null && prior !== 0 ? ((basisNow - prior) / Math.abs(prior)) * 100 : null;

  const spotAge = input.spotTimestamp ? (input.now - input.spotTimestamp) / 1000 : null;
  const futuresAge = input.futuresTimestamp ? (input.now - input.futuresTimestamp) / 1000 : null;
  const skew =
    input.spotTimestamp && input.futuresTimestamp
      ? Math.abs(input.spotTimestamp - input.futuresTimestamp) / 1000
      : null;

  let quality: "high" | "medium" | "low" = "high";
  if (basisNow === null) {
    quality = "low";
    notes.push("Futures or spot quote unavailable — futures levels are shown unmapped and are not used as spot levels.");
  }
  if (skew !== null && skew > 60) {
    quality = quality === "high" ? "medium" : quality;
    notes.push(`Spot and futures quote timestamps differ by ${Math.round(skew)}s; mapping confidence reduced.`);
  }
  if (spotAge !== null && spotAge > 90) {
    quality = "low";
    notes.push("Spot quote is stale relative to feed expectations; mapping suspended until refreshed.");
  }
  if (futuresAge !== null && futuresAge > 90) {
    quality = "low";
    notes.push("Futures quote is stale; mapped levels are not presented as current.");
  }
  if (stdDev !== null && mean !== null && Math.abs(mean) > 0 && stdDev / Math.abs(mean) > 0.5) {
    quality = "low";
    notes.push("Basis distribution is unstable (σ/|basis| > 50%); mapping suppressed.");
  }
  if (recent.length < 5) {
    quality = quality === "high" ? "medium" : quality;
    notes.push("Fewer than five synchronised futures/spot candle pairs; basis volatility is provisional.");
  }
  if (input.nextContractSymbol && input.futuresSymbol && input.nextContractSymbol !== input.futuresSymbol) {
    notes.push(`Rollover watch: next listed contract is ${input.nextContractSymbol}.`);
  }

  const mappingAllowed = quality !== "low" && basisNow !== null;

  return {
    available: mappingAllowed,
    spotInstrumentKey: null,
    futuresInstrumentKey: input.futuresInstrumentKey,
    futuresSymbol: input.futuresSymbol,
    futuresExpiry: input.futuresExpiry,
    spotLtp: input.spotLtp,
    futuresLtp: input.futuresLtp,
    basis: basisNow,
    basisPct,
    basisSampleCount: recent.length,
    basisStdDev: stdDev,
    basisChangePct,
    mappedLevel: (futuresLevel: number) => (mappingAllowed && basisNow !== null ? futuresLevel - basisNow : null),
    smoke: {
      rollover: Boolean(input.nextContractSymbol && input.futuresSymbol && input.nextContractSymbol !== input.futuresSymbol),
      nextContract: input.nextContractSymbol,
      quality,
      notes,
    },
    samples: recent,
  };
}

export function mapFuturesToSpot(futuresLevel: number, basis: number | null, allowed: boolean): number | null {
  if (!allowed || basis === null || !Number.isFinite(futuresLevel)) return null;
  return futuresLevel - basis;
}
