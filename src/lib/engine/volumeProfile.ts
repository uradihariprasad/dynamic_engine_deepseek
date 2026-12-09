import type { Candle, VolumeProfile } from "./types";
import { istDateOf } from "./time";

export type VolumeProfileInput = {
  candles: Candle[];
  sessionDate: string | null;
  source: "futures-1m-ohlcv" | "equity-1m-ohlcv" | "unavailable";
  bins: number;
  valueAreaPct: number;
  mappedBasis: number | null;
  mappingAllowed: boolean;
  /** Relative volume of the latest completed session candle vs the session baseline. */
  relativeVolumeNow: number | null;
  rejectionAtr: number | null;
  repeatedTests: number;
};

/**
 * Session volume profile built from real traded volume.
 * Allocation disclosure: each OHLCV candle's volume is distributed uniformly across
 * the price bins it spans. This is an OHLCV-based approximation, not an exchange
 * trade-by-trade volume-at-price feed.
 */
export function buildVolumeProfile(input: VolumeProfileInput): VolumeProfile {
  const limitations = [
    "OHLCV Estimated Volume Profile: each candle's volume is allocated uniformly across the price bins it spans. This is an estimate, not exchange trade-by-trade volume-at-price.",
    "A narrow candle with high volume alone is never classified as absorption.",
  ];
  const sessionBars = input.candles.filter(
    (c) => c.complete && c.volume > 0 && input.sessionDate !== null && istDateOf(c.ts) === input.sessionDate,
  );

  if (input.source === "unavailable" || input.sessionDate === null || sessionBars.length < 3) {
    return {
      available: false,
      methodologyLabel: "OHLCV Estimated Volume Profile",
      source: input.source,
      sessionDate: input.sessionDate,
      poc: null,
      vah: null,
      val: null,
      vwap: null,
      vwapStdDev: null,
      hvn: [],
      lvn: [],
      bins: [],
      totalVolume: null,
      relativeVolume: null,
      absorption: "Insufficient Data",
      absorptionEvidence: "No completed session volume — absorption cannot be classified.",
      mappedBasis: input.mappedBasis,
      allocationMethod: "OHLCV uniform-range allocation (not applied: no session volume)",
      sessionCandles: sessionBars.length,
      limitations: [
        ...limitations,
        input.source === "unavailable"
          ? "No futures/equity instrument with traded volume was resolved, so no volume profile is produced."
          : `Only ${sessionBars.length} completed volume-bearing candles are available for the session; a profile is not statistically meaningful.`,
      ],
    };
  }

  const lowest = Math.min(...sessionBars.map((c) => c.low));
  const highest = Math.max(...sessionBars.map((c) => c.high));
  const binCount = Math.max(10, input.bins);
  const binSize = (highest - lowest) / binCount || 1;
  const volumes = new Array<number>(binCount).fill(0);

  let totalVolume = 0;
  let pv = 0;
  let pv2 = 0;
  for (const candle of sessionBars) {
    totalVolume += candle.volume;
    const typical = (candle.high + candle.low + candle.close) / 3;
    pv += typical * candle.volume;
    pv2 += candle.volume * typical * typical;
    const startBin = Math.max(0, Math.min(binCount - 1, Math.floor((candle.low - lowest) / binSize)));
    const endBin = Math.max(0, Math.min(binCount - 1, Math.floor((candle.high - lowest) / binSize)));
    const span = endBin - startBin + 1;
    const perBin = candle.volume / span;
    for (let b = startBin; b <= endBin; b += 1) volumes[b] += perBin;
  }

  const vwap = totalVolume > 0 ? pv / totalVolume : null;
  const variance = totalVolume > 0 && vwap !== null ? Math.max(0, pv2 / totalVolume - vwap * vwap) : null;
  const vwapStdDev = variance !== null ? Math.sqrt(variance) : null;

  const bins = volumes.map((volume, index) => ({
    price: lowest + binSize * (index + 0.5),
    volume,
  }));
  const pocIndex = volumes.indexOf(Math.max(...volumes));
  const binTotal = volumes.reduce((s, v) => s + v, 0);
  const target = binTotal * input.valueAreaPct;
  let lower = pocIndex;
  let upper = pocIndex;
  let accumulated = volumes[pocIndex];
  while (accumulated < target && (lower > 0 || upper < binCount - 1)) {
    const below = lower > 0 ? volumes[lower - 1] : -1;
    const above = upper < binCount - 1 ? volumes[upper + 1] : -1;
    if (above >= below) {
      upper += 1;
      accumulated += Math.max(above, 0);
    } else {
      lower -= 1;
      accumulated += Math.max(below, 0);
    }
  }

  const averageBinVolume = binTotal / binCount;
  const hvn = bins
    .filter((b) => b.volume >= averageBinVolume * 1.5)
    .sort((a, b) => b.volume - a.volume)
    .slice(0, 4)
    .map((b) => ({ price: b.price, volume: b.volume, share: binTotal ? (b.volume / binTotal) * 100 : 0 }));
  const lvn = bins
    .filter((b) => b.volume <= averageBinVolume * 0.5)
    .sort((a, b) => a.volume - b.volume)
    .slice(0, 4)
    .map((b) => ({ price: b.price, volume: b.volume, share: binTotal ? (b.volume / binTotal) * 100 : 0 }));

  const mappedNote =
    input.mappingAllowed && input.mappedBasis !== null
      ? `Session VWAP/POC/VAH/VAL are futures prices; basis-mapped spot references are displayed separately (basis ${input.mappedBasis.toFixed(2)}).`
      : "Levels are raw futures prices; basis mapping was suppressed, so no spot projection is shown.";

  return {
    available: true,
    methodologyLabel: "OHLCV Estimated Volume Profile",
    source: input.source,
    sessionDate: input.sessionDate,
    poc: bins[pocIndex].price,
    vah: bins[upper].price,
    val: bins[lower].price,
    vwap,
    vwapStdDev,
    hvn,
    lvn,
    bins,
    totalVolume,
    relativeVolume: input.relativeVolumeNow,
    absorption: deriveAbsorption(input.relativeVolumeNow, input.rejectionAtr, input.repeatedTests),
    absorptionEvidence: absorptionEvidenceText(input.relativeVolumeNow, input.rejectionAtr, input.repeatedTests),
    mappedBasis: input.mappingAllowed ? input.mappedBasis : null,
    allocationMethod: "OHLCV uniform-range allocation across high-low span per completed candle",
    sessionCandles: sessionBars.length,
    limitations: [...limitations, mappedNote],
  };
}

function deriveAbsorption(
  relativeVolume: number | null,
  rejectionAtr: number | null,
  repeatedTests: number,
): VolumeProfile["absorption"] {
  if (relativeVolume === null) return "Insufficient Data";
  const highVolume = relativeVolume >= 1.2;
  const limitedDisplacement = rejectionAtr !== null && rejectionAtr < 0.4;
  if (highVolume && limitedDisplacement && repeatedTests >= 2) return "Probable Absorption";
  if (highVolume && limitedDisplacement) return "Possible Absorption";
  return "Unconfirmed";
}

function absorptionEvidenceText(
  relativeVolume: number | null,
  rejectionAtr: number | null,
  repeatedTests: number,
): string {
  if (relativeVolume === null) return "Relative volume unavailable — absorption not classified.";
  return `Relative volume ${relativeVolume.toFixed(2)}× · rejection displacement ${rejectionAtr === null ? "n/a" : `${rejectionAtr.toFixed(2)} ATR`} · ${repeatedTests} repeated test${repeatedTests === 1 ? "" : "s"}.`;
}

export function profileConfluence(
  profile: VolumeProfile,
  price: number,
  atr: number | null,
): { kind: "POC" | "VAH" | "VAL" | "VWAP" | "HVN" | "LVN"; value: number; distanceAtr: number } | null {
  if (!profile.available || !atr || atr <= 0) return null;
  const candidates: { kind: "POC" | "VAH" | "VAL" | "VWAP" | "HVN" | "LVN"; value: number }[] = [];
  if (profile.poc !== null) candidates.push({ kind: "POC", value: profile.poc });
  if (profile.vah !== null) candidates.push({ kind: "VAH", value: profile.vah });
  if (profile.val !== null) candidates.push({ kind: "VAL", value: profile.val });
  if (profile.vwap !== null) candidates.push({ kind: "VWAP", value: profile.vwap });
  for (const hvn of profile.hvn) candidates.push({ kind: "HVN", value: hvn.price });
  for (const lvn of profile.lvn) candidates.push({ kind: "LVN", value: lvn.price });
  let best: { kind: "POC" | "VAH" | "VAL" | "VWAP" | "HVN" | "LVN"; value: number; distanceAtr: number } | null = null;
  for (const candidate of candidates) {
    const distanceAtr = Math.abs(candidate.value - price) / atr;
    if (!best || distanceAtr < best.distanceAtr) best = { ...candidate, distanceAtr };
  }
  return best;
}
