import type { Candle, StructuralEvent } from "./types";

/**
 * BOS / CHoCH detection (V3.2 §10.6)
 *
 * Uses confirmed swing pivots only and emits each event once:
 *  - BOS (Break of Structure): a completed close beyond the last confirmed swing in the
 *    direction of the prevailing structure.
 *  - CHoCH (Change of Character): the first completed close that breaks the opposing swing,
 *    flipping the structural bias.
 *
 * A sweep of a swing high/low by a WICK that closes back inside is explicitly ignored so a
 * failed breakout is not labelled BOS.
 */
export function detectStructuralEvents(
  completedCandles: Candle[],
  swings: { ts: number; price: number; kind: "high" | "low"; confirmedAtTs: number }[],
  timeframe: string,
): StructuralEvent[] {
  if (completedCandles.length < 10 || swings.length < 2) return [];
  const pivots = [...swings].sort((a, b) => a.confirmedAtTs - b.confirmedAtTs);
  const events: StructuralEvent[] = [];
  const emitted = new Set<string>();
  let bias: "bullish" | "bearish" | null = null;
  let lastSwingHigh: { ts: number; price: number } | null = null;
  let lastSwingLow: { ts: number; price: number } | null = null;
  let pivotIndex = 0;

  for (const candle of completedCandles) {
    // Activate pivots only once they are CONFIRMED (right-side bars complete). Using the
    // pivot's own timestamp would let a pivot that forms on the breakout candle mask the
    // break it is supposed to measure — a look-ahead defect.
    while (pivotIndex < pivots.length && pivots[pivotIndex].confirmedAtTs <= candle.ts) {
      const pivot = pivots[pivotIndex];
      if (pivot.kind === "high") lastSwingHigh = { ts: pivot.ts, price: pivot.price };
      else lastSwingLow = { ts: pivot.ts, price: pivot.price };
      pivotIndex += 1;
    }
    if (!lastSwingHigh || !lastSwingLow) continue;

    if (candle.close > lastSwingHigh.price) {
      const type: StructuralEvent["type"] = bias === "bearish" ? "CHoCH" : "BOS";
      const key = `${type}-up-${candle.ts}`;
      if (!emitted.has(key)) {
        emitted.add(key);
        events.push({
          id: key,
          type,
          direction: "bullish",
          price: lastSwingHigh.price,
          candleTs: candle.ts,
          close: candle.close,
          timeframe,
          label: `${type} ↑`,
          note:
            type === "CHoCH"
              ? `Completed close ${candle.close.toFixed(2)} above the last confirmed swing high ${lastSwingHigh.price.toFixed(2)} flipped structure bullish.`
              : `Completed close ${candle.close.toFixed(2)} broke structure above ${lastSwingHigh.price.toFixed(2)} with the bias already bullish.`,
        });
      }
      bias = "bullish";
      lastSwingHigh = null;
    } else if (candle.close < lastSwingLow.price) {
      const type: StructuralEvent["type"] = bias === "bullish" ? "CHoCH" : "BOS";
      const key = `${type}-down-${candle.ts}`;
      if (!emitted.has(key)) {
        emitted.add(key);
        events.push({
          id: key,
          type,
          direction: "bearish",
          price: lastSwingLow.price,
          candleTs: candle.ts,
          close: candle.close,
          timeframe,
          label: `${type} ↓`,
          note:
            type === "CHoCH"
              ? `Completed close ${candle.close.toFixed(2)} below the last confirmed swing low ${lastSwingLow.price.toFixed(2)} flipped structure bearish.`
              : `Completed close ${candle.close.toFixed(2)} broke structure below ${lastSwingLow.price.toFixed(2)} with the bias already bearish.`,
        });
      }
      bias = "bearish";
      lastSwingLow = null;
    }
  }

  return events;
}
