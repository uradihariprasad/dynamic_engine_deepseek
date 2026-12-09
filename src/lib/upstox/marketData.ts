import { UPSTOX } from "./config";
import { upstoxGet, UpstoxError } from "./client";
import type { Candle } from "@/lib/engine/types";
import { istDateString, shiftIstDate } from "@/lib/engine/time";

export type Profile = {
  upstoxUserId: string | null;
  userName: string | null;
  userEmail: string | null;
  broker: string | null;
  userType: string | null;
  exchanges: string[];
  products: string[];
};

type RawProfile = {
  data?: {
    user_id?: string;
    user_name?: string;
    email?: string;
    broker?: string;
    user_type?: string;
    exchanges?: string[];
    products?: string[];
  };
};

export async function fetchProfile(token: string): Promise<Profile> {
  const res = await upstoxGet<RawProfile["data"]>({
    token,
    path: UPSTOX.profile,
    ttlMs: 5 * 60_000,
    noCache: true,
  });
  const data = res.data ?? {};
  if (!data.user_id && !data.user_name) {
    throw new UpstoxError("Upstox profile response did not contain an identity — token could not be validated.", {
      status: 401,
      endpoint: UPSTOX.profile,
    });
  }
  return {
    upstoxUserId: data.user_id ?? null,
    userName: data.user_name ?? null,
    userEmail: data.email ?? null,
    broker: data.broker ?? null,
    userType: data.user_type ?? null,
    exchanges: Array.isArray(data.exchanges) ? data.exchanges : [],
    products: Array.isArray(data.products) ? data.products : [],
  };
}

export type NormalizedQuote = {
  instrumentKey: string;
  /** Provider symbol from the response key, e.g. "NSE_FO:NIFTY FUT 29 DEC 26". */
  providerSymbol: string;
  lastPrice: number | null;
  closePrice: number | null;
  changePct: number | null;
  volume: number | null;
  openInterest: number | null;
  timestamp: number | null;
  ohlc: { open: number | null; high: number | null; low: number | null; close: number | null } | null;
  bestBid: number | null;
  bestAsk: number | null;
  bidQty: number | null;
  askQty: number | null;
  spreadPct: number | null;
  depthLevels: number;
};

type RawQuote = {
  instrument_token?: string;
  last_price?: number;
  close_price?: number;
  net_change?: number;
  volume?: number;
  oi?: number;
  timestamp?: string;
  symbol?: string;
  ohlc?: { open?: number; high?: number; low?: number; close?: number };
  depth?: { buy?: { price?: number; quantity?: number; orders?: number }[]; sell?: { price?: number; quantity?: number; orders?: number }[] };
};

function parseTimestamp(value: unknown): number | null {
  if (!value) return null;
  if (typeof value === "number") return value < 1e12 ? value * 1000 : value;
  const parsed = Date.parse(String(value));
  return Number.isFinite(parsed) ? parsed : null;
}

function normalizeQuote(key: string, raw: RawQuote, providerSymbol: string): NormalizedQuote {
  const buys = raw.depth?.buy ?? [];
  const sells = raw.depth?.sell ?? [];
  const bestBid = buys[0]?.price ?? null;
  const bestAsk = sells[0]?.price ?? null;
  const mid = bestBid && bestAsk ? (bestBid + bestAsk) / 2 : null;
  return {
    instrumentKey: key,
    providerSymbol,
    lastPrice: typeof raw.last_price === "number" ? raw.last_price : null,
    closePrice: typeof raw.close_price === "number" ? raw.close_price : raw.ohlc?.close ?? null,
    changePct:
      typeof raw.last_price === "number" && typeof raw.close_price === "number" && raw.close_price > 0
        ? ((raw.last_price - raw.close_price) / raw.close_price) * 100
        : typeof raw.net_change === "number" && typeof raw.ohlc?.close === "number" && raw.ohlc.close > 0
          ? (raw.net_change / (raw.ohlc.close - raw.net_change)) * 100
          : null,
    volume: typeof raw.volume === "number" ? raw.volume : null,
    openInterest: typeof raw.oi === "number" ? raw.oi : null,
    timestamp: parseTimestamp(raw.timestamp),
    ohlc: raw.ohlc
      ? {
          open: raw.ohlc.open ?? null,
          high: raw.ohlc.high ?? null,
          low: raw.ohlc.low ?? null,
          close: raw.ohlc.close ?? null,
        }
      : null,
    bestBid: bestBid ?? null,
    bestAsk: bestAsk ?? null,
    bidQty: buys.reduce((sum, level) => sum + (level.quantity ?? 0), 0) || null,
    askQty: sells.reduce((sum, level) => sum + (level.quantity ?? 0), 0) || null,
    spreadPct: mid && bestBid && bestAsk ? ((bestAsk - bestBid) / mid) * 100 : null,
    depthLevels: Math.max(buys.length, sells.length),
  };
}

export async function fetchQuotes(token: string, instrumentKeys: string[]): Promise<Record<string, NormalizedQuote>> {
  const out: Record<string, NormalizedQuote> = {};
  const unique = [...new Set(instrumentKeys)].filter(Boolean);
  const batches: string[][] = [];
  for (let i = 0; i < unique.length; i += 250) batches.push(unique.slice(i, i + 250));
  for (const batch of batches) {
    const res = await upstoxGet<Record<string, RawQuote>>({
      token,
      path: UPSTOX.fullQuote,
      params: { instrument_key: batch.join(",") },
      ttlMs: 4_000,
    });
    const data = res.data ?? {};
    for (const [rawKey, raw] of Object.entries(data)) {
      // Full-quote responses are keyed by exchange:symbol (e.g. "NSE_FO:NIFTY FUT 29 DEC 26"),
      // while instruments are addressed by exchange:token. Store both aliases so callers
      // can match by instrument key or by symbol.
      const providerSymbol = rawKey;
      const aliasKey = rawKey.replace(":", "|");
      const quote = normalizeQuote(aliasKey, raw, providerSymbol);
      out[aliasKey] = quote;
      out[providerSymbol] = quote;
      if (typeof raw?.symbol === "string" && raw.symbol.length) {
        out[raw.symbol.replace(":", "|")] = quote;
      }
      // Upstox returns provider symbols (e.g. NSE_FO:NIFTY26DECFUT) that differ from the
      // instrument master's trading symbol. `instrument_token` carries the authoritative
      // instrument key, so index by it to make derivative quotes deterministically matchable.
      if (typeof raw?.instrument_token === "string" && raw.instrument_token.length) {
        out[raw.instrument_token.replace(":", "|")] = quote;
      }
    }
  }
  return out;
}

export async function fetchLtp(token: string, instrumentKeys: string[]) {
  const res = await upstoxGet<Record<string, { last_price?: number; cp?: number }>>({
    token,
    path: UPSTOX.ltpV3,
    params: { instrument_key: [...new Set(instrumentKeys)].join(",") },
    ttlMs: 4_000,
  });
  return res;
}

type RawCandleResponse = {
  data?: { candles?: (string | number | null)[][] };
};

export async function fetchHistoricalCandles(
  token: string,
  instrumentKey: string,
  unit: "minutes" | "hours" | "days" | "weeks" | "months",
  interval: number,
  fromDate: string,
  toDate: string,
): Promise<{ candles: Candle[]; sourceTimestamp: number; fetchedAt: number }> {
  const res = await upstoxGet<RawCandleResponse["data"]>({
    token,
    path: UPSTOX.historicalCandleV3(instrumentKey, unit, String(interval), toDate, fromDate),
    ttlMs: 30_000,
  });
  const rows = res.data?.candles ?? [];
  const candles = parseCandles(rows);
  return {
    candles,
    sourceTimestamp: candles.length ? candles[candles.length - 1].ts : Date.parse(res.fetchedAt),
    fetchedAt: Date.parse(res.fetchedAt),
  };
}

export async function fetchIntradayCandles(
  token: string,
  instrumentKey: string,
  unit: "minutes" | "hours" | "days",
  interval: number,
): Promise<{ candles: Candle[]; sourceTimestamp: number; fetchedAt: number }> {
  const res = await upstoxGet<RawCandleResponse["data"]>({
    token,
    path: UPSTOX.intradayCandleV3(instrumentKey, unit, String(interval)),
    ttlMs: 8_000,
  });
  const rows = res.data?.candles ?? [];
  const candles = parseCandles(rows);
  return {
    candles,
    sourceTimestamp: candles.length ? candles[candles.length - 1].ts : Date.parse(res.fetchedAt),
    fetchedAt: Date.parse(res.fetchedAt),
  };
}

function parseCandles(rows: (string | number | null)[][]): Candle[] {
  const parsed: Candle[] = [];
  for (const row of rows) {
    if (!Array.isArray(row) || row.length < 5) continue;
    const ts = parseTimestamp(row[0]);
    const open = Number(row[1]);
    const high = Number(row[2]);
    const low = Number(row[3]);
    const close = Number(row[4]);
    if (ts === null || ![open, high, low, close].every(Number.isFinite)) continue;
    const volume = row[5] === null || row[5] === undefined ? 0 : Number(row[5]);
    const oi = row[6] === null || row[6] === undefined ? null : Number(row[6]);
    parsed.push({
      ts,
      open,
      high,
      low,
      close,
      volume: Number.isFinite(volume) ? volume : 0,
      openInterest: oi !== null && Number.isFinite(oi) ? oi : null,
      complete: false,
    });
  }
  parsed.sort((a, b) => a.ts - b.ts);
  const deduped: Candle[] = [];
  for (const candle of parsed) {
    const last = deduped[deduped.length - 1];
    if (last && last.ts === candle.ts) deduped[deduped.length - 1] = candle;
    else deduped.push(candle);
  }
  return deduped;
}

export async function fetchDailyCandles(token: string, instrumentKey: string, days = 150) {
  const to = istDateString(new Date());
  const from = shiftIstDate(to, -days);
  return fetchHistoricalCandles(token, instrumentKey, "days", 1, from, to);
}

export type RawOptionLeg = {
  instrumentKey: string | null;
  ltp: number | null;
  closePrice: number | null;
  volume: number | null;
  oi: number | null;
  prevOi: number | null;
  bidPrice: number | null;
  askPrice: number | null;
  bidQty: number | null;
  askQty: number | null;
  delta: number | null;
  gamma: number | null;
  theta: number | null;
  vega: number | null;
  iv: number | null;
};

export type OptionChainStrike = {
  strike: number;
  spot: number | null;
  call: RawOptionLeg;
  put: RawOptionLeg;
};

type RawLeg = {
  instrument_key?: string;
  market_data?: {
    ltp?: number;
    close_price?: number;
    volume?: number;
    oi?: number;
    prev_oi?: number;
    bid_price?: number;
    ask_price?: number;
    bid_qty?: number;
    ask_qty?: number;
  };
  option_greeks?: {
    delta?: number;
    gamma?: number;
    theta?: number;
    vega?: number;
    iv?: number;
  };
};

function leg(raw: RawLeg | undefined): RawOptionLeg {
  const m = raw?.market_data ?? {};
  const g = raw?.option_greeks ?? {};
  const pick = (value: unknown) => (typeof value === "number" && Number.isFinite(value) ? value : null);
  return {
    instrumentKey: raw?.instrument_key ?? null,
    ltp: pick(m.ltp),
    closePrice: pick(m.close_price),
    volume: pick(m.volume),
    oi: pick(m.oi),
    prevOi: pick(m.prev_oi),
    bidPrice: pick(m.bid_price),
    askPrice: pick(m.ask_price),
    bidQty: pick(m.bid_qty),
    askQty: pick(m.ask_qty),
    delta: pick(g.delta),
    gamma: pick(g.gamma),
    theta: pick(g.theta),
    vega: pick(g.vega),
    iv: pick(g.iv),
  };
}

export async function fetchOptionChain(
  token: string,
  underlyingKey: string,
  expiry: string,
): Promise<{ strikes: OptionChainStrike[]; fetchedAt: number; spot: number | null }> {
  const res = await upstoxGet<
    {
      expiry?: string;
      strike_price?: number;
      underlying_spot_price?: number;
      call_options?: RawLeg;
      put_options?: RawLeg;
    }[]
  >({
    token,
    path: UPSTOX.optionChain,
    params: { instrument_key: underlyingKey, expiry_date: expiry },
    ttlMs: 20_000,
  });
  const rows = Array.isArray(res.data) ? res.data : [];
  const strikes: OptionChainStrike[] = rows
    .filter((row) => typeof row.strike_price === "number")
    .map((row) => ({
      strike: Number(row.strike_price),
      spot: typeof row.underlying_spot_price === "number" ? row.underlying_spot_price : null,
      call: leg(row.call_options),
      put: leg(row.put_options),
    }))
    .sort((a, b) => a.strike - b.strike);
  const spot = strikes.find((s) => s.spot !== null)?.spot ?? null;
  return { strikes, fetchedAt: Date.parse(res.fetchedAt), spot };
}

export type OptionContract = {
  instrumentKey: string;
  tradingSymbol: string | null;
  strike: number | null;
  expiry: string | null;
  optionType: "CE" | "PE" | null;
  lotSize: number | null;
};

export async function fetchOptionContracts(token: string, underlyingKey: string): Promise<OptionContract[]> {
  const res = await upstoxGet<
    {
      instrument_key?: string;
      trading_symbol?: string;
      strike_price?: number;
      expiry?: string;
      instrument_type?: string;
      lot_size?: number;
    }[]
  >({
    token,
    path: UPSTOX.optionContracts,
    params: { instrument_key: underlyingKey },
    ttlMs: 10 * 60_000,
  });
  const rows = Array.isArray(res.data) ? res.data : [];
  return rows.map((row) => ({
    instrumentKey: row.instrument_key ?? "",
    tradingSymbol: row.trading_symbol ?? null,
    strike: typeof row.strike_price === "number" ? row.strike_price : null,
    expiry: row.expiry ?? null,
    optionType: row.instrument_type === "CE" || row.instrument_type === "PE" ? row.instrument_type : null,
    lotSize: typeof row.lot_size === "number" ? row.lot_size : null,
  }));
}

export type GreekRow = {
  instrumentKey: string;
  delta: number | null;
  gamma: number | null;
  theta: number | null;
  vega: number | null;
  iv: number | null;
};

export async function fetchOptionGreeks(token: string, instrumentKeys: string[]): Promise<Record<string, GreekRow>> {
  const out: Record<string, GreekRow> = {};
  const unique = [...new Set(instrumentKeys)].filter(Boolean);
  for (let i = 0; i < unique.length; i += 50) {
    const batch = unique.slice(i, i + 50);
    try {
      const res = await upstoxGet<Record<string, Record<string, number>>>({
        token,
        path: UPSTOX.optionGreeksV3,
        params: { instrument_key: batch.join(",") },
        ttlMs: 20_000,
      });
      for (const [key, raw] of Object.entries(res.data ?? {})) {
        const greeks = (raw as { option_greeks?: Record<string, number> }).option_greeks ?? raw;
        const pick = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : null);
        out[key.replace(":", "|")] = {
          instrumentKey: key.replace(":", "|"),
          delta: pick(greeks.delta),
          gamma: pick(greeks.gamma),
          theta: pick(greeks.theta),
          vega: pick(greeks.vega),
          iv: pick(greeks.iv),
        };
      }
    } catch {
      // Greeks are optional enrichment: the engine discloses the reduced-confidence mode.
    }
  }
  return out;
}

export async function fetchMarketStatus(token: string, exchange: "NSE" | "BSE") {
  try {
    const res = await upstoxGet<{ status?: string; last_updated?: string }>({
      token,
      path: UPSTOX.marketStatus(exchange),
      ttlMs: 60_000,
    });
    return { status: res.data?.status ?? null, lastUpdated: res.data?.last_updated ?? null };
  } catch {
    return null;
  }
}

export { UpstoxError };
