import type { Candle, Swing, SwingDetectionConfig, Timeframe } from "./types";
import { atrSeries } from "./candles";

/**
 * Confirmed fractal swing detector.
 * A pivot is only emitted once `rightBars` completed candles exist to its right, so a
 * newly forming candle can never repaint an already confirmed structural level.
 */
export function detectSwings<T extends Candle>(
  completedCandles: T[],
  timeframe: Timeframe,
  config: SwingDetectionConfig,
): Swing[] {
  const candles = completedCandles;
  const atr = atrSeries(candles, config.atrPeriod);
  const swings: Swing[] = [];
  const start = config.leftBars;
  const end = candles.length - config.rightBars;

  for (let i = start; i < end; i += 1) {
    const candle = candles[i];
    const localAtr = atr[i];
    let isHigh = true;
    let isLow = true;

    for (let j = i - config.leftBars; j <= i + config.rightBars; j += 1) {
      if (j === i) continue;
      if (candles[j].high >= candle.high) isHigh = false;
      if (candles[j].low <= candle.low) isLow = false;
      if (!isHigh && !isLow) break;
    }
    if (!isHigh && !isLow) continue;

    if (isHigh) {
      const { displacement, volume } = displacementAfter(candles, i, config.rightBars, "high");
      const ratio = localAtr && localAtr > 0 ? displacement / localAtr : null;
      if (ratio !== null && ratio >= config.displacementThreshold) {
        swings.push({
          id: `${timeframe}-H-${candle.ts}`,
          timeframe,
          kind: "high",
          index: i,
          ts: candle.ts,
          confirmedAtTs: candles[i + config.rightBars].ts,
          price: candle.high,
          bodyTop: Math.max(candle.open, candle.close),
          bodyBottom: Math.min(candle.open, candle.close),
          displacementAtr: ratio,
          departureVolume: volume,
        });
      }
    }

    if (isLow) {
      const { displacement, volume } = displacementAfter(candles, i, config.rightBars, "low");
      const ratio = localAtr && localAtr > 0 ? displacement / localAtr : null;
      if (ratio !== null && ratio >= config.displacementThreshold) {
        swings.push({
          id: `${timeframe}-L-${candle.ts}`,
          timeframe,
          kind: "low",
          index: i,
          ts: candle.ts,
          confirmedAtTs: candles[i + config.rightBars].ts,
          price: candle.low,
          bodyTop: Math.max(candle.open, candle.close),
          bodyBottom: Math.min(candle.open, candle.close),
          displacementAtr: ratio,
          departureVolume: volume,
        });
      }
    }
  }

  return swings.sort((a, b) => a.ts - b.ts);
}

function displacementAfter(
  candles: Candle[],
  index: number,
  rightBars: number,
  kind: "high" | "low",
): { displacement: number; volume: number | null } {
  const pivot = candles[index];
  let displacement = 0;
  let volume = 0;
  let volumeKnown = false;
  for (let j = index + 1; j <= index + rightBars && j < candles.length; j += 1) {
    const candle = candles[j];
    const move = kind === "high" ? pivot.high - candle.low : candle.high - pivot.low;
    displacement = Math.max(displacement, move);
    if (candle.volume > 0) {
      volume += candle.volume;
      volumeKnown = true;
    }
  }
  return { displacement, volume: volumeKnown ? volume : null };
}

export type EqualLevelGroup = {
  kind: "high" | "low";
  price: number;
  tolerance: number;
  timestamps: number[];
};

/**
 * Equal highs/lows require independent confirmed pivots within a volatility-normalised
 * tolerance. A single pivot is never treated as an equal-level confluence.
 */
export function findEqualLevels(
  swings: Swing[],
  cmp: number,
  atr5: number | null,
  pctTolerance: number,
  atrTolerance: number,
): EqualLevelGroup[] {
  const tolerance = Math.max(pctTolerance * cmp, atrTolerance * (atr5 ?? 0));
  const groups: EqualLevelGroup[] = [];
  for (const kind of ["high", "low"] as const) {
    const pool = swings.filter((s) => s.kind === kind).sort((a, b) => a.price - b.price);
    const used = new Set<string>();
    for (const swing of pool) {
      if (used.has(swing.id)) continue;
      const cluster = pool.filter((s) => Math.abs(s.price - swing.price) <= tolerance);
      if (cluster.length < 2) continue;
      cluster.forEach((s) => used.add(s.id));
      groups.push({
        kind,
        price: cluster.reduce((sum, s) => sum + s.price, 0) / cluster.length,
        tolerance,
        timestamps: cluster.map((s) => s.ts).sort((a, b) => a - b),
      });
    }
  }
  return groups;
}
