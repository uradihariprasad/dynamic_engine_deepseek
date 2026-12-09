import { db } from "@/db";
import { validationRuns } from "@/db/schema";
import { fetchHistoricalCandles } from "@/lib/upstox/marketData";
import { findUnderlying, loadInstrumentMaster } from "@/lib/upstox/instruments";
import { atrSeries, prepareSeries } from "@/lib/engine/candles";
import { detectSwings } from "@/lib/engine/swings";
import { buildZoneFromSwing } from "@/lib/engine/zones";
import { INDICATOR_CONFIG } from "@/lib/upstox/config";
import { istDateString, shiftIstDate } from "@/lib/engine/time";
import type { Candle, Timeframe } from "@/lib/engine/types";

export type ValidationResult = {
  instrumentKey: string;
  symbol: string;
  generatedAt: string;
  timeframe: Timeframe;
  sessions: number;
  horizonCandles: number;
  penetrationAllowanceAtr: number;
  sampleCount: number;
  rejectionRatePct: number | null;
  breakoutRatePct: number | null;
  falseRejectionRatePct: number | null;
  averageMaeAtr: number | null;
  averageMfeAtr: number | null;
  medianTimeToReactionCandles: number | null;
  survivalMedianCandles: number | null;
  byKind: { kind: string; samples: number; rejectionRatePct: number | null }[];
  limitations: string[];
  evidenceWindow: { from: string; to: string; candles: number };
};

/**
 * Chronological, walk-forward level outcome measurement on genuine provider candles.
 * Decision timestamps only use information available at pivot confirmation (no leakage).
 * No historical OI/order-book inputs exist at Upstox, so only price-action outcomes are measured.
 */
export async function runPriceActionValidation(accessToken: string, instrumentKey: string): Promise<ValidationResult> {
  const master = await loadInstrumentMaster();
  const underlying = findUnderlying(master, instrumentKey);
  if (!underlying) throw new Error(`Unresolved instrument ${instrumentKey}.`);
  const to = istDateString(new Date());
  const from = shiftIstDate(to, -30);
  const response = await fetchHistoricalCandles(accessToken, underlying.instrumentKey, "minutes", 5, from, to);
  const series = prepareSeries(response.candles, "5m", new Date());
  const candles = series.completed;
  if (candles.length < 100) {
    throw new Error(`Only ${candles.length} completed 5m candles returned; at least 100 are required for a meaningful outcome sample.`);
  }
  const atr = atrSeries(candles, INDICATOR_CONFIG.atrPeriod);
  const swings = detectSwings(candles, "5m", {
    atrPeriod: INDICATOR_CONFIG.atrPeriod,
    leftBars: INDICATOR_CONFIG.swingLeftBars,
    rightBars: INDICATOR_CONFIG.swingRightBars,
    displacementThreshold: INDICATOR_CONFIG.displacementThreshold,
  });

  const horizon = 24;
  const allowance = 0.5;
  const rejectionTarget = 0.8;
  let samples = 0;
  let rejections = 0;
  let breakouts = 0;
  let falseRejections = 0;
  let maeSum = 0;
  let mfeSum = 0;
  const reactionTimes: number[] = [];
  const survivalTimes: number[] = [];
  const byKind = new Map<string, { samples: number; rejections: number }>();

  for (const swing of swings) {
    const confirmIndex = candles.findIndex((c) => c.ts >= swing.confirmedAtTs);
    if (confirmIndex < 0 || confirmIndex + horizon >= candles.length) continue;
    const decisionAtr = atr[confirmIndex];
    if (!decisionAtr || decisionAtr <= 0) continue;
    const zone = buildZoneFromSwing(swing, candles.slice(0, confirmIndex + 1), { atr: decisionAtr, testsLookbackBars: 0 });
    if (!zone) continue;
    const boundary = zone.kind === "resistance" ? zone.high : zone.low;
    const forward = candles.slice(confirmIndex + 1, confirmIndex + 1 + horizon);
    if (forward.length < horizon) continue;
    samples += 1;
    let maxBeyond = 0;
    let maxAway = 0;
    let rejectionTime: number | null = null;
    let survival: number | null = null;
    for (let i = 0; i < forward.length; i += 1) {
      const bar = forward[i];
      const beyondAtr =
        zone.kind === "resistance" ? (bar.high - boundary) / decisionAtr : (boundary - bar.low) / decisionAtr;
      const awayAtr =
        zone.kind === "resistance" ? (boundary - bar.low) / decisionAtr : (bar.high - boundary) / decisionAtr;
      maxBeyond = Math.max(maxBeyond, beyondAtr);
      maxAway = Math.max(maxAway, awayAtr);
      if (survival === null && beyondAtr > allowance) survival = i + 1;
      if (rejectionTime === null && awayAtr >= rejectionTarget && beyondAtr <= allowance) rejectionTime = i + 1;
    }
    const broken = maxBeyond > allowance;
    const rejected = !broken && maxAway >= rejectionTarget;
    if (rejected) {
      rejections += 1;
      reactionTimes.push(rejectionTime ?? horizon);
    }
    if (broken) {
      breakouts += 1;
      if (maxAway >= rejectionTarget) falseRejections += 1;
    }
    survivalTimes.push(survival ?? horizon);
    maeSum += maxBeyond;
    mfeSum += maxAway;
    const key = zone.kind;
    const bucket = byKind.get(key) ?? { samples: 0, rejections: 0 };
    bucket.samples += 1;
    if (rejected) bucket.rejections += 1;
    byKind.set(key, bucket);
  }

  const median = (values: number[]): number | null => {
    if (!values.length) return null;
    const sorted = [...values].sort((a, b) => a - b);
    return sorted[Math.floor(sorted.length / 2)];
  };

  const result: ValidationResult = {
    instrumentKey: underlying.instrumentKey,
    symbol: underlying.symbol,
    generatedAt: new Date().toISOString(),
    timeframe: "5m",
    sessions: Math.max(1, Math.round(series.diagnostics.candles / 75)),
    horizonCandles: horizon,
    penetrationAllowanceAtr: allowance,
    sampleCount: samples,
    rejectionRatePct: samples ? (rejections / samples) * 100 : null,
    breakoutRatePct: samples ? (breakouts / samples) * 100 : null,
    falseRejectionRatePct: rejections + breakouts ? (falseRejections / (rejections + breakouts)) * 100 : null,
    averageMaeAtr: samples ? maeSum / samples : null,
    averageMfeAtr: samples ? mfeSum / samples : null,
    medianTimeToReactionCandles: median(reactionTimes),
    survivalMedianCandles: median(survivalTimes),
    byKind: [...byKind.entries()].map(([kind, bucket]) => ({
      kind,
      samples: bucket.samples,
      rejectionRatePct: bucket.samples ? (bucket.rejections / bucket.samples) * 100 : null,
    })),
    limitations: [
      "Walk-forward sample uses only confirmed pivots available at each decision timestamp; future candles never create historical signals.",
      "Upstox does not provide historical option-chain snapshots or historical order books, so options/volume-order-flow pillars cannot be validated historically.",
      "Outcome definition: rejection = no close beyond the zone by more than 0.5 × ATR14 within 24 completed 5m candles and at least 0.8 × ATR excursion away from the level; otherwise breakout.",
      "This is a methodology validation on genuine candles, not a calibrated probability model. No transaction costs or execution fills are modelled because no trading strategy is deployed.",
      `Evidence window: ${series.diagnostics.candles} completed 5m candles (${from} → ${to}), missing intervals detected: ${series.diagnostics.missingIntervals}.`,
    ],
    evidenceWindow: { from, to, candles: series.diagnostics.candles },
  };

  try {
    await db.insert(validationRuns).values({
      instrumentKey: result.instrumentKey,
      timeframe: result.timeframe,
      sessions: result.sessions,
      sampleCount: result.sampleCount,
      payload: result,
    });
  } catch {
    // Validation remains available even if the audit write fails.
  }

  return result;
}

export type { Candle };
