import type { MarketClock } from "./types";

const IST_TZ = "Asia/Kolkata";

const partsFormatter = new Intl.DateTimeFormat("en-GB", {
  timeZone: IST_TZ,
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hour12: false,
  weekday: "short",
});

export function istParts(date: Date) {
  const parts = partsFormatter.formatToParts(date);
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? "";
  return {
    year: get("year"),
    month: get("month"),
    day: get("day"),
    hour: Number(get("hour")),
    minute: Number(get("minute")),
    second: Number(get("second")),
    weekday: get("weekday"),
  };
}

export function istDateString(date: Date): string {
  const p = istParts(date);
  return `${p.year}-${p.month}-${p.day}`;
}

export function istDateOf(ms: number): string {
  return istDateString(new Date(ms));
}

export function istClockLabel(date: Date): string {
  const p = istParts(date);
  return `${p.year}-${p.month}-${p.day} ${String(p.hour).padStart(2, "0")}:${String(p.minute).padStart(2, "0")}:${String(p.second).padStart(2, "0")} IST`;
}

/** Minutes from IST midnight for a timestamp. */
export function istMinuteOfDay(date: Date): number {
  const p = istParts(date);
  return p.hour * 60 + p.minute + p.second / 60;
}

export const NSE_OPEN_MIN = 9 * 60 + 15;
export const NSE_CLOSE_MIN = 15 * 60 + 30;
export const OPENING_RANGE_END_MIN = 9 * 60 + 30;

const HOLIDAYS_2026 = new Set<string>([
  // Exchange holidays are verified from the Upstox market-holidays capability when a
  // token is active. Only weekday/weekend logic is applied without a token.
]);

export function isTradingWeekday(weekday: string): boolean {
  return weekday !== "Sat" && weekday !== "Sun";
}

export function marketClock(now = new Date(), providerStatus?: string | null): MarketClock {
  const p = istParts(now);
  const dateStr = `${p.year}-${p.month}-${p.day}`;
  const minuteOfDay = p.hour * 60 + p.minute + p.second / 60;
  const tradingDay = isTradingWeekday(p.weekday) && !HOLIDAYS_2026.has(dateStr);
  let session: MarketClock["session"] = "closed";
  if (tradingDay) {
    if (minuteOfDay >= NSE_OPEN_MIN && minuteOfDay < NSE_CLOSE_MIN) session = "open";
    else if (minuteOfDay >= NSE_CLOSE_MIN) session = "post-close";
    else if (minuteOfDay >= 9 * 60) session = "pre-open";
  }
  // Provider-reported exchange status overrides the local clock when available.
  if (providerStatus) {
    const normalised = providerStatus.toUpperCase();
    if (normalised.includes("OPEN") && !normalised.includes("PRE")) session = "open";
    else if (normalised.includes("PRE")) session = "pre-open";
    else if (normalised.includes("CLOS") || normalised.includes("SUSPEND")) session = "closed";
  }
  const marketClosed = session !== "open";
  return {
    nowIso: now.toISOString(),
    ist: istClockLabel(now),
    weekday: p.weekday,
    isTradingDay: tradingDay,
    session,
    marketClosed,
    mode: marketClosed ? "historical" : "live",
    lastSessionDate: dateStr,
    nextSessionOpen: tradingDay
      ? minuteOfDay < NSE_OPEN_MIN
        ? `${dateStr} 09:15 IST`
        : "Next trading day 09:15 IST"
      : "Next trading day 09:15 IST",
    note: marketClosed
      ? `Cash/derivatives session is closed${providerStatus ? ` (exchange status: ${providerStatus})` : " (weekday/time-derived status; provider status unavailable)"}. Values shown are the most recent available data stamped with their true source timestamps — not live prices.`
      : `Market session is open${providerStatus ? ` (exchange status: ${providerStatus})` : ""}. Prices and OI are labelled with provider timestamps; no value is assumed real-time unless its timestamp is fresh.`,
    providerStatus: providerStatus ?? null,
  };
}

export function previousTradingDates(now = new Date(), count = 10): string[] {
  const dates: string[] = [];
  let cursor = new Date(now.getTime());
  for (let i = 0; i < count * 3 && dates.length < count; i += 1) {
    cursor = new Date(cursor.getTime() - 24 * 60 * 60 * 1000);
    const p = istParts(cursor);
    const dateStr = `${p.year}-${p.month}-${p.day}`;
    if (isTradingWeekday(p.weekday)) dates.push(dateStr);
  }
  return dates;
}

export function shiftIstDate(dateStr: string, days: number): string {
  const [y, m, d] = dateStr.split("-").map(Number);
  const base = new Date(Date.UTC(y, (m ?? 1) - 1, d ?? 1));
  base.setUTCDate(base.getUTCDate() + days);
  return `${base.getUTCFullYear()}-${String(base.getUTCMonth() + 1).padStart(2, "0")}-${String(
    base.getUTCDate(),
  ).padStart(2, "0")}`;
}
