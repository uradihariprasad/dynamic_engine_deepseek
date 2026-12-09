import type { Candle, Timeframe } from "./types";
import { istDateOf, istMinuteOfDay, NSE_CLOSE_MIN } from "./time";

export const TIMEFRAME_MS: Record<Timeframe, number> = {
  "1m": 60_000,
  "5m": 5 * 60_000,
  "15m": 15 * 60_000,
  "1d": 24 * 60 * 60_000,
};

export type PreparedSeries = {
  timeframe: Timeframe;
  candles: Candle[];
  completed: Candle[];
  diagnostics: {
    timeframe: Timeframe;
    candles: number;
    completedCandles: number;
    missingIntervals: number;
    duplicateTimestamps: number;
    lastTimestamp: number | null;
    firstTimestamp: number | null;
    invalidOhlc: number;
  };
};

/**
 * Validate + normalise a candle series. OHLC integrity failures are counted and the
 * offending candles are dropped (never silently zero-filled).
 */
export function prepareSeries(
  raw: Candle[],
  timeframe: Timeframe,
  now = new Date(),
): PreparedSeries {
  const sorted = [...raw].sort((a, b) => a.ts - b.ts);
  const deduped: Candle[] = [];
  let duplicates = 0;
  let invalid = 0;
  for (const candle of sorted) {
    const validOhlc =
      Number.isFinite(candle.open) &&
      Number.isFinite(candle.high) &&
      Number.isFinite(candle.low) &&
      Number.isFinite(candle.close) &&
      candle.high >= Math.max(candle.open, candle.close) - 1e-9 &&
      candle.low <= Math.min(candle.open, candle.close) + 1e-9 &&
      candle.high >= candle.low &&
      candle.low > 0;
    if (!validOhlc) {
      invalid += 1;
      continue;
    }
    const prev = deduped[deduped.length - 1];
    if (prev && prev.ts === candle.ts) {
      duplicates += 1;
      deduped[deduped.length - 1] = { ...candle, complete: completed(candle, timeframe, now) };
      continue;
    }
    deduped.push({ ...candle, complete: completed(candle, timeframe, now) });
  }

  const step =
    timeframe === "1d"
      ? TIMEFRAME_MS["1d"]
      : deduped.length > 2
        ? medianStep(deduped.map((c) => c.ts))
        : TIMEFRAME_MS[timeframe];
  let missing = 0;
  for (let i = 1; i < deduped.length; i += 1) {
    const gap = deduped[i].ts - deduped[i - 1].ts;
    if (step > 0 && gap > step * 1.5) {
      const sessions = timeframe === "1d" ? 1 : 1;
      const expected = Math.max(0, Math.round(gap / step) - 1);
      if (timeframe === "1d") missing += Math.max(0, expected - sessions * 2);
      else missing += expected;
    }
  }

  const completedCandles = deduped.filter((c) => c.complete);
  return {
    timeframe,
    candles: deduped,
    completed: completedCandles,
    diagnostics: {
      timeframe,
      candles: deduped.length,
      completedCandles: completedCandles.length,
      missingIntervals: missing,
      duplicateTimestamps: duplicates,
      lastTimestamp: deduped.length ? deduped[deduped.length - 1].ts : null,
      firstTimestamp: deduped.length ? deduped[0].ts : null,
      invalidOhlc: invalid,
    },
  };
}

function completed(candle: Candle, timeframe: Timeframe, now: Date): boolean {
  if (timeframe === "1d") {
    const candleDate = istDateOf(candle.ts);
    const today = istDateOf(now.getTime());
    if (candleDate < today) return true;
    return istMinuteOfDay(now) >= NSE_CLOSE_MIN;
  }
  return candle.ts + TIMEFRAME_MS[timeframe] <= now.getTime();
}

function medianStep(timestamps: number[]): number {
  const diffs: number[] = [];
  for (let i = 1; i < timestamps.length; i += 1) {
    const diff = timestamps[i] - timestamps[i - 1];
    if (diff > 0) diffs.push(diff);
  }
  if (!diffs.length) return 0;
  diffs.sort((a, b) => a - b);
  return diffs[Math.floor(diffs.length / 2)];
}

/** Resample validated 1-minute candles when a native interval is unavailable. */
export function resampleCandles(candles: Candle[], minutes: number): Candle[] {
  if (minutes <= 1) return candles;
  const bucketMs = minutes * 60_000;
  const buckets = new Map<number, Candle>();
  for (const candle of candles) {
    const bucket = Math.floor(candle.ts / bucketMs) * bucketMs;
    const existing = buckets.get(bucket);
    if (!existing) {
      buckets.set(bucket, { ...candle, ts: bucket });
    } else {
      existing.high = Math.max(existing.high, candle.high);
      existing.low = Math.min(existing.low, candle.low);
      existing.close = candle.close;
      existing.volume += candle.volume;
      existing.complete = existing.complete && candle.complete;
    }
  }
  return [...buckets.values()].sort((a, b) => a.ts - b.ts);
}

export function trueRange(current: Candle, previous: Candle | null): number {
  if (!previous) return current.high - current.low;
  return Math.max(
    current.high - current.low,
    Math.abs(current.high - previous.close),
    Math.abs(current.low - previous.close),
  );
}

export function atrSeries(candles: Candle[], period = 14): (number | null)[] {
  const out: (number | null)[] = new Array(candles.length).fill(null);
  if (candles.length < period + 1) return out;
  const ranges: number[] = [];
  for (let i = 0; i < candles.length; i += 1) {
    ranges.push(trueRange(candles[i], i > 0 ? candles[i - 1] : null));
  }
  let sum = 0;
  for (let i = 1; i <= period; i += 1) sum += ranges[i];
  let prevAtr = sum / period;
  out[period] = prevAtr;
  for (let i = period + 1; i < candles.length; i += 1) {
    prevAtr = (prevAtr * (period - 1) + ranges[i]) / period;
    out[i] = prevAtr;
  }
  return out;
}

export function lastAtr(candles: Candle[], period = 14): number | null {
  const series = atrSeries(candles, period);
  for (let i = series.length - 1; i >= 0; i -= 1) {
    if (series[i] !== null) return series[i] as number;
  }
  return null;
}

export function sessionCandles(candles: Candle[], date: string): Candle[] {
  return candles.filter((c) => istDateOf(c.ts) === date);
}

export function lastSessionDateOf(candles: Candle[]): string | null {
  if (!candles.length) return null;
  return istDateOf(candles[candles.length - 1].ts);
}

export function averageVolume(candles: Candle[], lookback = 20): number | null {
  const sample = candles.slice(-lookback).filter((c) => c.volume > 0);
  if (!sample.length) return null;
  return sample.reduce((sum, c) => sum + c.volume, 0) / sample.length;
}

export function relativeVolume(candles: Candle[], index: number, lookback = 20): number | null {
  const base = averageVolume(candles.slice(0, index), lookback);
  if (!base || base <= 0) return null;
  return candles[index].volume / base;
}

export function closeLocationInRange(candle: Candle): number {
  const range = candle.high - candle.low;
  if (range <= 0) return 0.5;
  return (candle.close - candle.low) / range;
}

export function overlap(aLow: number, aHigh: number, bLow: number, bHigh: number): number {
  const top = Math.min(aHigh, bHigh);
  const bottom = Math.max(aLow, bLow);
  return Math.max(0, top - bottom);
}

export function candleRangeAtr(candle: Candle, atr: number | null): number | null {
  if (!atr || atr <= 0) return null;
  return (candle.high - candle.low) / atr;
}
