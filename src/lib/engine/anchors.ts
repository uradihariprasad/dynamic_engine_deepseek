import type { Anchors, Candle } from "./types";
import { istDateOf, istMinuteOfDay, NSE_CLOSE_MIN, NSE_OPEN_MIN, OPENING_RANGE_END_MIN } from "./time";
import { sessionCandles } from "./candles";

export function computeAnchors(
  dailyCompleted: Candle[],
  intraday5m: Candle[],
  now = new Date(),
): Anchors {
  const completedDaily = dailyCompleted.filter((c) => c.complete);
  const lastDaily = completedDaily[completedDaily.length - 1] ?? null;
  const previousDaily = completedDaily[completedDaily.length - 2] ?? null;

  const today = istDateOf(now.getTime());
  const lastSessionDate = lastDaily ? istDateOf(lastDaily.ts) : null;
  const sessionDate = lastSessionDate ?? today;
  const sessionBars = sessionCandles(intraday5m, sessionDate);

  const currentDayHigh = sessionBars.length ? Math.max(...sessionBars.map((c) => c.high)) : null;
  const currentDayLow = sessionBars.length ? Math.min(...sessionBars.map((c) => c.low)) : null;
  const sessionOpen = sessionBars.length ? sessionBars[0].open : null;

  const orBars = sessionBars.filter((c) => {
    const minute = istMinuteOfDay(new Date(c.ts));
    return minute >= NSE_OPEN_MIN && minute < OPENING_RANGE_END_MIN;
  });
  const orComplete =
    sessionBars.length > 0 &&
    (istDateOf(now.getTime()) > sessionDate ||
      istMinuteOfDay(now) >= OPENING_RANGE_END_MIN ||
      sessionBars.some((c) => istMinuteOfDay(new Date(c.ts)) >= OPENING_RANGE_END_MIN));

  let openingRangeHigh: number | null = null;
  let openingRangeLow: number | null = null;
  let openingRangeStatus: Anchors["openingRangeStatus"] = "unavailable";
  if (orBars.length > 0 && orComplete) {
    openingRangeHigh = Math.max(...orBars.map((c) => c.high));
    openingRangeLow = Math.min(...orBars.map((c) => c.low));
    openingRangeStatus = "final";
  } else if (orBars.length > 0) {
    openingRangeStatus = "forming";
  }

  const usingTodayComplete = lastDaily && istDateOf(lastDaily.ts) === today && istMinuteOfDay(now) >= NSE_CLOSE_MIN;

  return {
    currentDayHigh,
    currentDayLow,
    previousDayHigh: usingTodayComplete ? lastDaily?.high ?? null : lastDaily?.high ?? null,
    previousDayLow: usingTodayComplete ? lastDaily?.low ?? null : lastDaily?.low ?? null,
    previousDayClose: lastDaily?.close ?? null,
    openingRangeHigh,
    openingRangeLow,
    openingRangeStatus,
    currentDayDate: sessionDate,
    previousDayDate: previousDaily ? istDateOf(previousDaily.ts) : null,
    sessionOpen,
  };
}
