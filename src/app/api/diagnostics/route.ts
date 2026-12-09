import { AuthError, requireActiveSession } from "@/lib/server/session";
import { UpstoxError, schedulerTelemetry } from "@/lib/upstox/client";
import {
  fetchDailyCandles,
  fetchHistoricalCandles,
  fetchIntradayCandles,
  fetchLtp,
  fetchMarketStatus,
  fetchOptionChain,
  fetchOptionContracts,
  fetchOptionGreeks,
  fetchProfile,
  fetchQuotes,
} from "@/lib/upstox/marketData";
import {
  findUnderlying,
  futuresForUnderlying,
  loadInstrumentMaster,
  optionExpiries,
} from "@/lib/upstox/instruments";
import { istDateString, marketClock, shiftIstDate } from "@/lib/engine/time";
import { requestParams } from "@/lib/server/requestInput";

export const dynamic = "force-dynamic";
export const maxDuration = 120;

type StepStatus = "ok" | "empty" | "failed" | "skipped";

type Step = {
  key: string;
  label: string;
  endpoint: string;
  status: StepStatus;
  latencyMs: number;
  detail: string;
  rows: number | null;
  errorCode: string | null;
  httpStatus: number | null;
};

function describeError(error: unknown): { message: string; code: string | null; httpStatus: number | null } {
  if (error instanceof UpstoxError) {
    return { message: error.message, code: error.code, httpStatus: error.status };
  }
  return {
    message: error instanceof Error ? error.message : "Unknown failure",
    code: null,
    httpStatus: null,
  };
}

export async function GET(request: Request) {
  const started = Date.now();
  let accessToken: string;
  let sessionId: string;
  try {
    const active = await requireActiveSession(request);
    accessToken = active.accessToken;
    sessionId = active.session.id;
  } catch (error) {
    if (error instanceof AuthError) {
      return Response.json({ ok: false, error: error.message, code: error.code }, { status: 401 });
    }
    return Response.json({ ok: false, error: "Session could not be read." }, { status: 401 });
  }

  const params = await requestParams(request);
  const requestedKey = params.instrument ?? "";
  const steps: Step[] = [];

  const step = async <T>(
    key: string,
    label: string,
    endpoint: string,
    fn: () => Promise<{ rows: number | null; detail: string; data?: T }>,
  ): Promise<T | null> => {
    const t0 = Date.now();
    try {
      const result = await fn();
      steps.push({
        key,
        label,
        endpoint,
        status: result.rows !== null && result.rows > 0 ? "ok" : "empty",
        latencyMs: Date.now() - t0,
        detail: result.detail,
        rows: result.rows,
        errorCode: null,
        httpStatus: 200,
      });
      return result.data ?? null;
    } catch (error) {
      const described = describeError(error);
      steps.push({
        key,
        label,
        endpoint,
        status: "failed",
        latencyMs: Date.now() - t0,
        detail: described.message,
        rows: null,
        errorCode: described.code,
        httpStatus: described.httpStatus,
      });
      return null;
    }
  };

  const profile = await step("profile", "Access token identity (profile)", "GET /v2/user/profile", async () => {
    const data = await fetchProfile(accessToken);
    return { rows: 1, detail: `${data.userName ?? "user"} · broker ${data.broker ?? "unknown"} · products ${data.products.join(",") || "n/a"}`, data };
  });

  const master = await step("master", "Instrument master download & parse", "GET assets.upstox.com/…/complete.json.gz", async () => {
    const data = await loadInstrumentMaster();
    return {
      rows: data.instruments.length,
      detail: `${data.instruments.length.toLocaleString("en-IN")} derivative/index rows · ${data.underlyings.length} eligible underlyings · source ${data.sourceUrl.split("/").pop()}`,
      data,
    };
  });

  if (!master) {
    return Response.json({
      ok: false,
      verdict: "Instrument master unavailable — nothing can be resolved or subscribed.",
      steps,
      hints: [
        "The official Upstox instrument master is the only contract source. It must be reachable from the server.",
        "Retry diagnostics; if it keeps failing, the hosting network egress is blocking assets.upstox.com.",
      ],
      clock: marketClock(),
      scheduler: schedulerTelemetry(),
      elapsedMs: Date.now() - started,
      sessionId: sessionId.slice(0, 8),
    });
  }

  const targetKey =
    requestedKey && master.underlyings.some((u) => u.underlyingKey === requestedKey)
      ? requestedKey
      : master.underlyings[0]?.underlyingKey ?? null;
  const underlying = targetKey ? findUnderlying(master, targetKey) : null;
  const futures = underlying ? futuresForUnderlying(master, underlying.underlyingKey) : [];
  const expiries = underlying ? optionExpiries(master, underlying.underlyingKey) : [];
  const today = istDateString(new Date());
  const selectedExpiry = expiries.filter((e) => e >= shiftIstDate(today, -1))[0] ?? expiries[0] ?? null;
  const futuresInstrument = futures[0] ?? null;

  steps.push({
    key: "resolution",
    label: "Underlying / futures / expiry resolution",
    endpoint: "instrument master lookup",
    status: underlying ? (futuresInstrument ? "ok" : "empty") : "failed",
    latencyMs: 0,
    detail: underlying
      ? `${underlying.name} (${underlying.underlyingKey}) · futures ${futuresInstrument?.tradingSymbol ?? "none listed"} · ${futures.length} contracts · ${expiries.length} expiries · nearest ${selectedExpiry ?? "none"}`
      : `Requested instrument '${requestedKey}' is not an eligible derivative-backed underlying. Try ${master.underlyings.slice(0, 3).map((u) => u.name).join(", ")}.`,
    rows: expiries.length,
    errorCode: underlying ? null : "UNRESOLVED_UNDERLYING",
    httpStatus: null,
  });

  if (underlying) {
    const quoteKeys = [underlying.underlyingKey, futuresInstrument?.instrumentKey].filter((k): k is string => Boolean(k));
    await step("quotes", "Full market quote (spot + futures)", "GET /v2/market-quote/quotes", async () => {
      const quotes = await fetchQuotes(accessToken, quoteKeys);
      const spot = quotes[underlying.underlyingKey];
      const fut = futuresInstrument ? quotes[futuresInstrument.instrumentKey] : null;
      const missing = quoteKeys.filter((k) => !quotes[k]);
      const detail = `spot LTP ${spot?.lastPrice ?? "n/a"} @ ${spot?.timestamp ? new Date(spot.timestamp).toISOString() : "no ts"} · futures LTP ${fut?.lastPrice ?? "n/a"} · depth levels ${fut?.depthLevels ?? 0}${missing.length ? ` · unmatched keys: ${missing.join(", ")}` : ""}`;
      return { rows: Object.keys(quotes).length, detail, data: quotes };
    });

    await step("ltp", "LTP V3 (lightweight price path)", "GET /v3/market-quote/ltp", async () => {
      const res = await fetchLtp(accessToken, [underlying.underlyingKey]);
      return { rows: Object.keys(res.data ?? {}).length, detail: `keys returned: ${Object.keys(res.data ?? {}).join(", ") || "none"}` };
    });

    await step("hist5", "Historical candles V3 · 5 minutes (10 days)", "GET /v3/historical-candle/…/minutes/5", async () => {
      const res = await fetchHistoricalCandles(accessToken, underlying.underlyingKey, "minutes", 5, shiftIstDate(today, -10), today);
      return {
        rows: res.candles.length,
        detail: res.candles.length
          ? `${res.candles.length} candles · last ${new Date(res.candles[res.candles.length - 1].ts).toISOString()}`
          : "Upstox accepted the request but returned an empty candle array for this range.",
      };
    });

    await step("hist1", "Historical candles V3 · 1 minute (5 days)", "GET /v3/historical-candle/…/minutes/1", async () => {
      const res = await fetchHistoricalCandles(accessToken, underlying.underlyingKey, "minutes", 1, shiftIstDate(today, -5), today);
      return { rows: res.candles.length, detail: res.candles.length ? `${res.candles.length} candles` : "empty array returned" };
    });

    await step("hist15", "Historical candles V3 · 15 minutes (20 days)", "GET /v3/historical-candle/…/minutes/15", async () => {
      const res = await fetchHistoricalCandles(accessToken, underlying.underlyingKey, "minutes", 15, shiftIstDate(today, -20), today);
      return { rows: res.candles.length, detail: res.candles.length ? `${res.candles.length} candles` : "empty array returned" };
    });

    await step("daily", "Historical candles V3 · days (180 days)", "GET /v3/historical-candle/…/days/1", async () => {
      const res = await fetchDailyCandles(accessToken, underlying.underlyingKey, 180);
      return { rows: res.candles.length, detail: res.candles.length ? `${res.candles.length} daily candles` : "empty array returned" };
    });

    await step("intraday1", "Intraday candles V3 · 1 minute", "GET /v3/historical-candle/intraday/…/minutes/1", async () => {
      const res = await fetchIntradayCandles(accessToken, underlying.underlyingKey, "minutes", 1);
      return { rows: res.candles.length, detail: res.candles.length ? `${res.candles.length} candles (current session)` : "no current-session candles (expected when the market is closed)" };
    });

    await step("intraday15", "Intraday candles V3 · 15 minutes", "GET /v3/historical-candle/intraday/…/minutes/15", async () => {
      const res = await fetchIntradayCandles(accessToken, underlying.underlyingKey, "minutes", 15);
      return { rows: res.candles.length, detail: res.candles.length ? `${res.candles.length} candles` : "no current-session candles" };
    });

    if (futuresInstrument) {
      await step("futuresIntraday", "Futures intraday candles · 1 minute", "GET /v3/historical-candle/intraday/{futures}/minutes/1", async () => {
        const res = await fetchIntradayCandles(accessToken, futuresInstrument.instrumentKey, "minutes", 1);
        return { rows: res.candles.length, detail: res.candles.length ? `${res.candles.length} futures candles` : "no current-session futures candles" };
      });
    }

    await step("contracts", "Option contracts for underlying", "GET /v2/option/contract", async () => {
      const contracts = await fetchOptionContracts(accessToken, underlying.underlyingKey);
      return {
        rows: contracts.length,
        detail: contracts.length
          ? `${contracts.length} contracts · expiries ${[...new Set(contracts.map((c) => c.expiry).filter(Boolean))].slice(0, 5).join(", ")}`
          : "No option contracts returned for this underlying (it may not have listed options).",
      };
    });

    if (selectedExpiry) {
      await step("chain", "Option chain snapshot", "GET /v2/option/chain", async () => {
        const chain = await fetchOptionChain(accessToken, underlying.underlyingKey, selectedExpiry);
        const withGreeks = chain.strikes.filter((s) => s.call.delta !== null || s.put.delta !== null).length;
        return {
          rows: chain.strikes.length,
          detail: `${chain.strikes.length} strikes for ${selectedExpiry} · greeks present on ${withGreeks} strikes · chain spot ${chain.spot ?? "not returned"}`,
          data: chain,
        };
      });

      await step("greeks", "Option Greeks V3", "GET /v3/market-quote/option-greek", async () => {
        const chain = await fetchOptionChain(accessToken, underlying.underlyingKey, selectedExpiry);
        const keys = chain.strikes.slice(0, 4).flatMap((s) => [s.call.instrumentKey, s.put.instrumentKey]).filter((k): k is string => Boolean(k));
        if (!keys.length) throw new Error("No option instrument keys available for a Greeks probe.");
        const greeks = await fetchOptionGreeks(accessToken, keys);
        return { rows: Object.keys(greeks).length, detail: `${Object.keys(greeks).length}/${keys.length} contracts returned greeks` };
      });
    }

    await step("status", `Exchange status (${underlying.exchange})`, "GET /v2/market/status/{exchange}", async () => {
      const status = await fetchMarketStatus(accessToken, underlying.exchange);
      if (!status) throw new Error("Market-status endpoint returned no payload.");
      return { rows: 1, detail: `status ${status.status ?? "unknown"} · last updated ${status.lastUpdated ?? "n/a"}` };
    });
  }

  const quoteStep = steps.find((s) => s.key === "quotes");
  const candleSteps = steps.filter((s) => ["hist5", "hist1", "hist15", "daily", "intraday1"].includes(s.key));
  const criticalOk = Boolean(underlying) && quoteStep?.status === "ok" && candleSteps.some((s) => s.status === "ok");
  const hints: string[] = [];
  const authFailures = steps.filter((s) => s.status === "failed" && (s.httpStatus === 401 || s.httpStatus === 403));
  if (authFailures.length && profile) {
    hints.push(
      `The token authenticates (profile OK) but ${authFailures.length} market-data endpoint(s) returned 401/403: ${authFailures.map((s) => s.key).join(", ")}. Upstox tokens are permission-scoped — regenerate the token with market-data scope and, where required, a static IP whitelist.`,
    );
  }
  if (!profile) hints.push("Profile validation failed: the token is expired, revoked, or not a valid Upstox access token.");
  if (quoteStep?.status === "failed" && quoteStep.errorCode?.startsWith("UDAPI")) {
    hints.push(`Quote error ${quoteStep.errorCode}: ${quoteStep.detail}`);
  }
  if (candleSteps.every((s) => s.status !== "ok")) hints.push("No candle endpoint returned data — price-action structure cannot be built, so no level can exist.");
  if (steps.find((s) => s.key === "chain")?.status === "failed") hints.push("Option chain failed: options intelligence degrades to unavailable while price action continues.");
  if (!futuresInstrument) hints.push("No futures contract resolved for this underlying: basis mapping, futures volume profile and depth are unavailable by design.");
  const emptyCandles = candleSteps.filter((s) => s.status === "empty");
  if (emptyCandles.length && !criticalOk) hints.push("Candle requests succeeded but returned empty arrays — check the date range versus the exchange calendar.");
  if (!hints.length) hints.push("All critical sources responded. Engine evaluation should publish levels; if a slot is empty, no qualified structure exists above/below CMP.");

  return Response.json({
    ok: true,
    verdict: criticalOk ? "Critical sources available" : "Critical sources incomplete",
    instrument: underlying
      ? { instrumentKey: underlying.underlyingKey, name: underlying.name, exchange: underlying.exchange, universe: underlying.universe }
      : null,
    steps,
    hints,
    clock: marketClock(),
    scheduler: schedulerTelemetry(),
    elapsedMs: Date.now() - started,
    sessionId: sessionId.slice(0, 8),
  });
}

export const POST = GET;
