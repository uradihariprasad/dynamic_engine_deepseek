import { AuthError, requireActiveSession } from "@/lib/server/session";
import { requestParams } from "@/lib/server/requestInput";
import { findUnderlying, loadInstrumentMaster } from "@/lib/upstox/instruments";
import { fetchHistoricalCandles, fetchIntradayCandles } from "@/lib/upstox/marketData";
import { prepareSeries } from "@/lib/engine/candles";
import { istDateString, shiftIstDate } from "@/lib/engine/time";
import type { Candle, Timeframe } from "@/lib/engine/types";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

const INTERVALS: Record<string, { unit: "minutes" | "days"; interval: number; timeframe: Timeframe; days: number }> = {
  "1m": { unit: "minutes", interval: 1, timeframe: "1m", days: 3 },
  "5m": { unit: "minutes", interval: 5, timeframe: "5m", days: 10 },
  "15m": { unit: "minutes", interval: 15, timeframe: "15m", days: 20 },
  "1d": { unit: "days", interval: 1, timeframe: "1d", days: 180 },
};

export async function GET(request: Request) {
  try {
    const { accessToken } = await requireActiveSession(request);
    const params = await requestParams(request);
    const instrumentKey = params.instrument ?? "";
    const intervalKey = params.interval ?? "5m";
    const spec = INTERVALS[intervalKey];
    if (!spec) {
      return Response.json({ ok: false, error: `Unsupported interval '${intervalKey}'. Use 1m, 5m, 15m or 1d.` }, { status: 400 });
    }
    if (!instrumentKey) {
      return Response.json({ ok: false, error: "instrument query parameter is required." }, { status: 400 });
    }
    const master = await loadInstrumentMaster();
    const underlying = findUnderlying(master, instrumentKey);
    if (!underlying) {
      return Response.json({ ok: false, error: "Instrument is not a validated index or F&O underlying." }, { status: 404 });
    }
    const to = istDateString(new Date());
    const from = shiftIstDate(to, -spec.days);
    const intradaySpec = spec.timeframe === "1d" ? null : spec;
    const [history, intraday] = await Promise.all([
      fetchHistoricalCandles(accessToken, underlying.instrumentKey, spec.unit, spec.interval, from, to),
      intradaySpec
        ? fetchIntradayCandles(accessToken, underlying.instrumentKey, "minutes", spec.interval).catch(() => ({
            candles: [] as Candle[],
            sourceTimestamp: 0,
            fetchedAt: Date.now(),
          }))
        : Promise.resolve({ candles: [] as Candle[], sourceTimestamp: 0, fetchedAt: Date.now() }),
    ]);
    const merged = new Map<number, Candle>();
    for (const candle of [...history.candles, ...intraday.candles]) merged.set(candle.ts, candle);
    const prepared = prepareSeries([...merged.values()], spec.timeframe, new Date());
    return Response.json({
      ok: true,
      instrumentKey: underlying.instrumentKey,
      symbol: underlying.symbol,
      timeframe: spec.timeframe,
      sourceTimestamps: {
        historyLastCandle: history.sourceTimestamp || null,
        intradayLastCandle: intraday.sourceTimestamp || null,
        fetchedAt: new Date().toISOString(),
      },
      diagnostics: prepared.diagnostics,
      candles: prepared.candles.map((c) => ({
        time: Math.floor(c.ts / 1000),
        open: c.open,
        high: c.high,
        low: c.low,
        close: c.close,
        volume: c.volume,
        complete: c.complete,
      })),
    });
  } catch (error) {
    if (error instanceof AuthError) {
      return Response.json({ ok: false, error: error.message, code: error.code }, { status: 401 });
    }
    return Response.json(
      { ok: false, error: error instanceof Error ? error.message : "Candles unavailable from Upstox." },
      { status: 502 },
    );
  }
}

export const POST = GET;
