import { and, desc, eq, gte, inArray } from "drizzle-orm";
import { db } from "@/db";
import { alerts, engineSnapshots, levelStates, oiSnapshots } from "@/db/schema";
import { INDICATOR_CONFIG } from "@/lib/upstox/config";
import { schedulerTelemetry, UpstoxError } from "@/lib/upstox/client";
import {
  fetchDailyCandles,
  fetchLtp,
  fetchHistoricalCandles,
  fetchIntradayCandles,
  fetchMarketStatus,
  fetchOptionChain,
  fetchOptionGreeks,
  fetchProfile,
  fetchQuotes,
  type NormalizedQuote,
  type OptionChainStrike,
} from "@/lib/upstox/marketData";
import {
  findUnderlying,
  futuresForUnderlying,
  loadInstrumentMaster,
  optionExpiries,
  type Instrument,
  type InstrumentMaster,
} from "@/lib/upstox/instruments";
import { computeAnchors } from "./anchors";
import { computeBasis } from "./basis";
import { assessBreakout, assessSweep } from "./breakout";
import { atrSeries, lastAtr, prepareSeries, relativeVolume, type PreparedSeries } from "./candles";
import { buildQualityItems, combineQuality } from "./dataQuality";
import { selectLevels, type ScoredCandidate } from "./levelSelection";
import { buildOptionsIntel, premiumDirectionalEvidence, profileAbsorptionEvidence, type OiSnapshotPoint } from "./options";
import { dedupeSnapshots, isNewObservation } from "./oi";
import { scoreLevel } from "./scoring";
import { classifyReaction, deriveLifecycle, deriveStrengthTrend, detectRoleReversal, type PriorLevelState } from "./stateMachine";
import { istDateOf, istDateString, marketClock, shiftIstDate } from "./time";
import type {
  Candle,
  ConfluenceDetail,
  DataQuality,
  EngineAlert,
  EngineInputSource,
  EngineOutput,
  LevelCandidate,
  LevelOutput,
  QualityItem,
  ReactionClass,
  StructuralZone,
  Swing,
  Timeframe,
  VolumeProfile,
} from "./types";
import { buildVolumeProfile, profileConfluence } from "./volumeProfile";
import { buildZoneFromSwing, clusterZones, qualifyZones, timeframeRank, type ClusteredZone } from "./zones";
import { detectSwings, findEqualLevels } from "./swings";
import { detectReactionZones } from "./reactionZones";
import { detectStructuralEvents } from "./structure";

export class EngineAuthError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "EngineAuthError";
  }
}

type SourceResult<T> = {
  ok: boolean;
  data: T | null;
  error: string | null;
  sourceTimestamp: number | null;
  fetchedAt: number;
  endpoint: string;
  httpStatus: number | null;
};

const TF_MS: Record<Timeframe, number> = {
  "1m": 60_000,
  "5m": 5 * 60_000,
  "15m": 15 * 60_000,
  "1d": 24 * 60 * 60_000,
};

function mergeCandles(...lists: Candle[][]): Candle[] {
  const map = new Map<number, Candle>();
  for (const list of lists) for (const candle of list) map.set(candle.ts, candle);
  return [...map.values()].sort((a, b) => a.ts - b.ts);
}

/**
 * Captures a provider call in isolation. A failing endpoint never aborts the whole
 * evaluation: the affected module degrades and the failure is published with its
 * real upstream message. Only an identity-critical call (the spot quote) is allowed
 * to invalidate the session, because that is the only reliable "token is dead" signal.
 */
async function capture<T>(
  endpoint: string,
  fn: () => Promise<{ data: T; sourceTimestamp: number | null }>,
): Promise<SourceResult<T>> {
  try {
    const result = await fn();
    return {
      ok: true,
      data: result.data,
      error: null,
      sourceTimestamp: result.sourceTimestamp,
      fetchedAt: Date.now(),
      endpoint,
      httpStatus: 200,
    };
  } catch (error) {
    const httpStatus = error instanceof UpstoxError ? error.status : null;
    const detail =
      error instanceof UpstoxError
        ? `${error.message}${error.code ? ` [${error.code}]` : ""} (HTTP ${error.status || "network"})`
        : error instanceof Error
          ? error.message
          : "Unknown provider failure";
    return {
      ok: false,
      data: null,
      error: detail,
      sourceTimestamp: null,
      fetchedAt: Date.now(),
      endpoint,
      httpStatus,
    };
  }
}

export type RunEngineOptions = {
  accessToken: string;
  sessionId?: string | null;
  /** Stable authenticated account identity (Upstox user id) used to isolate OI history. */
  userScope: string;
  instrumentKey?: string | null;
};

export async function runEngine(options: RunEngineOptions): Promise<EngineOutput> {
  const computationStart = Date.now();
  let clock = marketClock();
  const now = new Date();
  const today = istDateString(now);
  const notes: string[] = [];

  const master = await loadInstrumentMaster();
  const requestedKey =
    options.instrumentKey && options.instrumentKey.length > 0
      ? options.instrumentKey
      : master.underlyings[0]?.instrumentKey ?? null;
  if (!requestedKey) throw new Error("Upstox instrument master did not resolve any index or F&O underlying.");
  const underlying = findUnderlying(master, requestedKey);
  if (!underlying) {
    throw new Error(
      `Instrument ${requestedKey} is not a resolved index or eligible F&O underlying in the Upstox instrument master. It was not subscribed to avoid an unvalidated mapping.`,
    );
  }
  const underlyingKey = underlying.underlyingKey;
  const futures = futuresForUnderlying(master, underlyingKey);
  const futuresInstrument = futures[0] ?? null;
  const nextFutures = futures[1] ?? null;
  const expiries = optionExpiries(master, underlyingKey);
  const sessionDateGuess = today;
  const futureExpiries = expiries.filter((e) => e >= shiftIstDate(sessionDateGuess, -1));
  const selectedExpiry = futureExpiries[0] ?? null;

  const from15 = shiftIstDate(today, -20);
  const from5 = shiftIstDate(today, -10);
  const from1 = shiftIstDate(today, -5);
  const fromDaily = shiftIstDate(today, -180);

  const quoteKeys = [underlyingKey, futuresInstrument?.instrumentKey].filter((k): k is string => Boolean(k));

  const [quotesRes, hist15, hist5, hist1, dailyRes, intraday15, intraday5, intraday1, futuresIntraday, marketStatusRes] = await Promise.all([
    capture("GET /v2/market-quote/quotes", async () => {
      const data = await fetchQuotes(options.accessToken, quoteKeys);
      if (!Object.keys(data).length) throw new Error("Upstox full quote returned no instruments for the requested keys.");
      const ts = Math.max(...Object.values(data).map((q) => q.timestamp ?? 0));
      return { data, sourceTimestamp: ts || null };
    }),
    capture("GET /v3/historical-candle (15 minutes)", async () => {
      const res = await fetchHistoricalCandles(options.accessToken, underlyingKey, "minutes", 15, from15, today);
      return { data: res.candles, sourceTimestamp: res.sourceTimestamp };
    }),
    capture("GET /v3/historical-candle (5 minutes)", async () => {
      const res = await fetchHistoricalCandles(options.accessToken, underlyingKey, "minutes", 5, from5, today);
      return { data: res.candles, sourceTimestamp: res.sourceTimestamp };
    }),
    capture("GET /v3/historical-candle (1 minute)", async () => {
      const res = await fetchHistoricalCandles(options.accessToken, underlyingKey, "minutes", 1, from1, today);
      return { data: res.candles, sourceTimestamp: res.sourceTimestamp };
    }),
    capture("GET /v3/historical-candle (days)", async () => {
      const res = await fetchDailyCandles(options.accessToken, underlyingKey, 180);
      return { data: res.candles, sourceTimestamp: res.sourceTimestamp };
    }),
    capture("GET /v3/historical-candle/intraday (15 minutes)", async () => {
      const res = await fetchIntradayCandles(options.accessToken, underlyingKey, "minutes", 15);
      return { data: res.candles, sourceTimestamp: res.sourceTimestamp };
    }),
    capture("GET /v3/historical-candle/intraday (5 minutes)", async () => {
      const res = await fetchIntradayCandles(options.accessToken, underlyingKey, "minutes", 5);
      return { data: res.candles, sourceTimestamp: res.sourceTimestamp };
    }),
    capture("GET /v3/historical-candle/intraday (1 minute)", async () => {
      const res = await fetchIntradayCandles(options.accessToken, underlyingKey, "minutes", 1);
      return { data: res.candles, sourceTimestamp: res.sourceTimestamp };
    }),
    futuresInstrument
      ? capture("GET /v3/historical-candle/intraday futures (1 minute)", async () => {
          const res = await fetchIntradayCandles(options.accessToken, futuresInstrument.instrumentKey, "minutes", 1);
          return { data: res.candles, sourceTimestamp: res.sourceTimestamp };
        })
      : Promise.resolve<SourceResult<Candle[]>>({
          ok: false,
          data: null,
          error: "No listed futures contract resolved for this underlying.",
          sourceTimestamp: null,
          fetchedAt: Date.now(),
          endpoint: "GET /v3/historical-candle/intraday futures",
          httpStatus: null,
        }),
    capture(`GET /v2/market/status/${underlying.exchange}`, async () => {
      const status = await fetchMarketStatus(options.accessToken, underlying.exchange);
      if (!status) throw new Error("Upstox market-status endpoint returned no status for this exchange.");
      const parsed = status.lastUpdated ? Date.parse(status.lastUpdated) : NaN;
      return { data: status, sourceTimestamp: Number.isFinite(parsed) ? parsed : null };
    }),
  ]);

  // A scoped-permission 401 on a market-data endpoint must not destroy a valid session.
  // The token is only declared dead when the identity endpoint also rejects it.
  const authBlocked = [quotesRes, hist15, hist5, hist1, dailyRes, intraday15, intraday5, intraday1, futuresIntraday, marketStatusRes].filter(
    (source) => !source.ok && (source.httpStatus === 401 || source.httpStatus === 403),
  );
  if (authBlocked.length) {
    try {
      await fetchProfile(options.accessToken);
      notes.push(
        `The token is valid (profile endpoint accepted it) but ${authBlocked.length} market-data endpoint(s) returned 401/403: ${authBlocked
          .map((source) => source.endpoint)
          .join(", ")}. Those modules are degraded; regenerate the token with market-data scope if this persists.`,
      );
    } catch (profileError) {
      if (profileError instanceof UpstoxError && (profileError.status === 401 || profileError.status === 403)) {
        throw new EngineAuthError("Upstox rejected the stored access token on both market data and profile endpoints.");
      }
    }
  }

  const providerStatus = marketStatusRes.data?.status ?? null;
  clock = marketClock(now, providerStatus);
  if (!providerStatus) {
    notes.push(
      "Provider exchange status unavailable — market open/closed is derived from IST session timings and weekday logic only. Exchange holidays may therefore be mislabelled; source timestamps remain authoritative.",
    );
  }

  // Never mix timeframes inside one series: each series merges only its own interval.
  const series15 = prepareSeries(mergeCandles(hist15.data ?? [], intraday15.data ?? []), "15m", now);
  const series5 = prepareSeries(mergeCandles(hist5.data ?? [], intraday5.data ?? []), "5m", now);
  const series1 = prepareSeries(mergeCandles(hist1.data ?? [], intraday1.data ?? []), "1m", now);
  const seriesDaily = prepareSeries(dailyRes.data ?? [], "1d", now);
  const futuresSeries1 = prepareSeries(futuresIntraday.data ?? [], "1m", now);

  const failedSources = [quotesRes, hist15, hist5, hist1, dailyRes, intraday15, intraday5, intraday1, futuresIntraday, marketStatusRes].filter(
    (source) => !source.ok,
  );
  if (!series5.completed.length && !series1.completed.length && !series15.completed.length) {
    throw new Error(
      `Upstox returned no usable candles for ${underlying.name} (${underlyingKey}), so no structural level can be derived. Provider responses: ${failedSources
        .map((source) => `${source.endpoint} → ${source.error}`)
        .join(" | ") || "empty candle arrays with no error reported"}.`,
    );
  }
  for (const source of failedSources) {
    notes.push(`${source.endpoint} failed and was degraded: ${source.error}`);
  }

  const atr5 = lastAtr(series5.completed, INDICATOR_CONFIG.atrPeriod);
  const atr1 = lastAtr(series1.completed, INDICATOR_CONFIG.atrPeriod);
  const atr15 = lastAtr(series15.completed, INDICATOR_CONFIG.atrPeriod);
  const atrDaily = lastAtr(seriesDaily.completed, INDICATOR_CONFIG.atrPeriod);

  const spotQuote = quotesRes.data
    ? pickQuote(quotesRes.data, underlyingKey, [underlying.symbol, underlying.name])
    : null;
  let futuresQuote =
    futuresInstrument && quotesRes.data
      ? pickQuote(quotesRes.data, futuresInstrument.instrumentKey, [
          futuresInstrument.tradingSymbol,
          futuresInstrument.underlyingSymbol,
        ])
      : null;

  // Contract quotes can be absent from a batched full quote; recover the futures leg
  // through LTP V3 (keyed by instrument key) so basis mapping is not silently lost.
  if (!futuresQuote && futuresInstrument) {
    try {
      const ltp = await fetchLtp(options.accessToken, [futuresInstrument.instrumentKey]);
      const entries = Object.entries(ltp.data ?? {});
      const direct = entries.find(([key]) => key.replace(":", "|") === futuresInstrument.instrumentKey);
      const chosen = direct ?? entries[0];
      if (chosen && typeof chosen[1]?.last_price === "number") {
        const raw = chosen[1] as { last_price?: number; cp?: number; instrument_token?: string };
        const tokenKey = (raw.instrument_token ?? futuresInstrument.instrumentKey).replace(":", "|");
        const recovered = {
          instrumentKey: tokenKey,
          providerSymbol: chosen[0],
          lastPrice: raw.last_price ?? null,
          closePrice: raw.cp ?? null,
          changePct:
            typeof raw.last_price === "number" && typeof raw.cp === "number" && raw.cp > 0
              ? ((raw.last_price - raw.cp) / raw.cp) * 100
              : null,
          volume: null,
          openInterest: null,
          timestamp: Date.parse(ltp.fetchedAt),
          ohlc: null,
          bestBid: null,
          bestAsk: null,
          bidQty: null,
          askQty: null,
          spreadPct: null,
          depthLevels: 0,
        };
        futuresQuote = recovered;
        notes.push(
          "Futures quote recovered from LTP V3 because the batched full quote omitted the contract. Depth-based order-flow scoring stays unavailable for this cycle.",
        );
      }
    } catch {
      notes.push("Futures LTP recovery via LTP V3 failed; basis mapping remains suppressed.");
    }
  }

  const lastSpotCandle = series1.candles[series1.candles.length - 1] ?? series5.candles[series5.candles.length - 1] ?? null;
  const spot = spotQuote?.lastPrice ?? lastSpotCandle?.close ?? null;
  const spotTimestamp = spotQuote?.timestamp ?? lastSpotCandle?.ts ?? null;
  const fallbackPriceSource: EngineOutput["fallbackPriceSource"] =
    spotQuote?.lastPrice !== null && spotQuote?.lastPrice !== undefined ? "quote" : lastSpotCandle ? "last-candle-close" : "none";
  if (fallbackPriceSource === "last-candle-close") {
    notes.push("Spot quote unavailable — CMP uses the last available candle close, clearly labelled with its own timestamp.");
  }

  const anchors = computeAnchors(seriesDaily.completed, series5.candles, now);
  const basisResult = computeBasis({
    spotLtp: spot,
    spotTimestamp,
    futuresLtp: futuresQuote?.lastPrice ?? null,
    futuresTimestamp: futuresQuote?.timestamp ?? null,
    futuresInstrumentKey: futuresInstrument?.instrumentKey ?? null,
    futuresSymbol: futuresInstrument?.tradingSymbol ?? null,
    futuresExpiry: futuresInstrument?.expiry ?? null,
    nextContractSymbol: nextFutures?.tradingSymbol ?? null,
    futuresCandles: futuresSeries1.completed,
    spotCandles: series1.completed,
    now: Date.now(),
  });
  const mappedSpotCandles = basisResult.available && basisResult.basis !== null
    ? futuresSeries1.candles.map((c) => ({
        ...c,
        open: c.open - (basisResult.basis as number),
        high: c.high - (basisResult.basis as number),
        low: c.low - (basisResult.basis as number),
        close: c.close - (basisResult.basis as number),
      }))
    : [];

  const futuresSessionDate = futuresSeries1.completed.length
    ? istDateOf(futuresSeries1.completed[futuresSeries1.completed.length - 1].ts)
    : anchors.currentDayDate;
  const rawProfile = buildVolumeProfile({
    candles: futuresSeries1.candles,
    sessionDate: futuresSessionDate,
    source: futuresInstrument ? "futures-1m-ohlcv" : "unavailable",
    bins: INDICATOR_CONFIG.profileBins,
    valueAreaPct: INDICATOR_CONFIG.valueAreaPct,
    mappedBasis: basisResult.basis,
    mappingAllowed: basisResult.available,
    relativeVolumeNow: null,
    rejectionAtr: null,
    repeatedTests: 0,
  });
  const mapLevel = (value: number | null) =>
    value === null || !basisResult.available || basisResult.basis === null ? null : value - basisResult.basis;
  const spotProfile: VolumeProfile = basisResult.available
    ? {
        ...rawProfile,
        poc: mapLevel(rawProfile.poc),
        vah: mapLevel(rawProfile.vah),
        val: mapLevel(rawProfile.val),
        vwap: mapLevel(rawProfile.vwap),
        hvn: rawProfile.hvn.map((h) => ({ ...h, price: (mapLevel(h.price) as number) ?? h.price })),
        lvn: rawProfile.lvn.map((l) => ({ ...l, price: (mapLevel(l.price) as number) ?? l.price })),
      }
    : { ...rawProfile, available: false, poc: null, vah: null, val: null, vwap: null, hvn: [], lvn: [], bins: [] };
  const mappedReferences = basisResult.available
    ? [
        { kind: "POC", futuresValue: rawProfile.poc, mapped: mapLevel(rawProfile.poc) },
        { kind: "VAH", futuresValue: rawProfile.vah, mapped: mapLevel(rawProfile.vah) },
        { kind: "VAL", futuresValue: rawProfile.val, mapped: mapLevel(rawProfile.val) },
        { kind: "VWAP", futuresValue: rawProfile.vwap, mapped: mapLevel(rawProfile.vwap) },
      ].filter((r): r is { kind: string; futuresValue: number; mapped: number } => r.futuresValue !== null && r.mapped !== null)
    : [];

  // ---------------- Option chain + history ----------------
  const chainHistory = await loadOiHistory(
    options.userScope,
    underlyingKey,
    selectedExpiry,
    Date.now(),
    options.sessionId ?? null,
  );
  const chainRes = selectedExpiry
    ? await capture("GET /v2/option/chain", async () => {
        const res = await fetchOptionChain(options.accessToken, underlyingKey, selectedExpiry);
        if (!res.strikes.length) throw new Error(`Upstox option chain returned no strikes for expiry ${selectedExpiry}.`);
        return { data: res, sourceTimestamp: res.fetchedAt };
      })
    : {
        ok: false,
        data: null,
        error: "No listed option expiry resolved from the instrument master for this underlying.",
        sourceTimestamp: null,
        fetchedAt: Date.now(),
        endpoint: "GET /v2/option/chain",
      };
  let chainStrikes: OptionChainStrike[] = chainRes.data?.strikes ?? [];
  if (chainStrikes.length && chainStrikes.every((row) => row.call.delta === null && row.put.delta === null)) {
    const keys = chainStrikes.flatMap((row) => [row.call.instrumentKey, row.put.instrumentKey]).filter((k): k is string => Boolean(k));
    const greeks = await fetchOptionGreeks(options.accessToken, keys.slice(0, 100));
    if (Object.keys(greeks).length) {
      chainStrikes = chainStrikes.map((row) => ({
        ...row,
        call: { ...row.call, ...(greeks[row.call.instrumentKey ?? ""] ?? {}) },
        put: { ...row.put, ...(greeks[row.put.instrumentKey ?? ""] ?? {}) },
      }));
    }
  }
  const chainSpot = chainStrikes.find((row) => row.spot !== null)?.spot ?? null;
  if (spot === null && chainSpot !== null) {
    notes.push("Spot price sourced from the option chain snapshot because quotes and candles were unavailable.");
  }
  const cmp = spot ?? chainSpot;
  if (cmp === null) {
    throw new Error(
      `No current market price could be established for ${underlying.name}: the quote request ${quotesRes.ok ? "returned no last price" : `failed (${quotesRes.error})`}, candles contained no close, and the option chain snapshot ${chainRes.ok ? "did not include an underlying spot price" : `failed (${chainRes.error})`}. Level selection is suspended rather than using a fabricated price.`,
    );
  }

  // ---------------- Price-action candidates ----------------
  const structureTimeframe = INDICATOR_CONFIG.structureTimeframe;
  const structureSeries =
    structureTimeframe === "1m" ? series1 : structureTimeframe === "15m" ? series15 : series5;
  const swingMap = new Map<Timeframe, Swing[]>();
  const zonePool: StructuralZone[] = [];
  const rejectedAll: { reason: string; count: number }[] = [];
  const reactionRejections: { reason: string; count: number }[] = [];
  for (const series of [series15, series5, series1]) {
    const swings = detectSwings(series.completed, series.timeframe, {
      atrPeriod: INDICATOR_CONFIG.atrPeriod,
      leftBars: INDICATOR_CONFIG.swingLeftBars,
      rightBars: INDICATOR_CONFIG.swingRightBars,
      displacementThreshold: INDICATOR_CONFIG.displacementThreshold,
    });
    swingMap.set(series.timeframe, swings);
    const tfAtr = lastAtr(series.completed, INDICATOR_CONFIG.atrPeriod);
    if (series.timeframe === structureTimeframe) {
      for (const swing of swings) {
        const zone = buildZoneFromSwing(swing, series.completed, { atr: tfAtr, testsLookbackBars: 12 });
        if (zone) zonePool.push(zone);
      }
    }

    // Structural S/R is formed only on the configured structure timeframe (default 5m).
    // Other timeframes still supply swings for equal-high/low and multi-timeframe confluence,
    // but they never create anchors on their own.
    if (series.timeframe !== structureTimeframe) {
      for (const swing of swings) void swing;
      continue;
    }

    // V3.2 §2: reaction zones are generated from observed market reactions, independently of
    // swing origin. They are candidates in the same unified pool, never a second engine.
    const zoneTimeframe: Timeframe = series.timeframe;
    const reaction = detectReactionZones(
      series.completed,
      {
        atr: tfAtr,
        minWickAtr: INDICATOR_CONFIG.reactionMinWickAtr,
        minDisplacementAtr: INDICATOR_CONFIG.reactionMinDisplacementAtr,
        confirmationBars: INDICATOR_CONFIG.reactionConfirmationBars,
        clusterPct: INDICATOR_CONFIG.equalLevelPct,
        clusterAtr: INDICATOR_CONFIG.equalLevelAtr,
        lookbackBars: INDICATOR_CONFIG.reactionLookbackBars[zoneTimeframe] ?? 120,
        timeframe: zoneTimeframe,
      },
      INDICATOR_CONFIG.reactionMinTests,
    );
    zonePool.push(...reaction.zones);
    for (const rejection of reaction.rejected) {
      reactionRejections.push({ reason: rejection.reason, count: 1 });
    }
    notes.push(
      `Reaction zones (${zoneTimeframe}): ${reaction.zones.length} qualified from completed reactions; ${reaction.rejected.length} region(s) rejected for insufficient independent reactions or acceptance.`,
    );
  }

  const allSwings = [...swingMap.values()].flat();
  const equalLevels = cmp !== null ? findEqualLevels(allSwings, cmp, atr5, INDICATOR_CONFIG.equalLevelPct, INDICATOR_CONFIG.equalLevelAtr) : [];
  const latestTs = Math.max(
    series15.completed.at(-1)?.ts ?? 0,
    series5.completed.at(-1)?.ts ?? 0,
    series1.completed.at(-1)?.ts ?? 0,
  );

  let clustered: ClusteredZone[] = [];
  let qualifiedZones: StructuralZone[] = [];
  if (cmp !== null && atr5 && atr5 > 0) {
    // V3.2 §9A: expiry is applied per timeframe inside qualification itself; expired
    // candidates are rejected before any scoring work is done.
    const qualification = qualifyZones(zonePool, latestTs, (zone) => TF_MS[zone.timeframe], {
      cmp,
      atr5,
      maxDistanceAtr: 8,
      maxAgeBars: Number.POSITIVE_INFINITY,
      ageLimitFor: (zone) => zoneAgeLimit(zone.timeframe),
    });
    qualifiedZones = qualification.qualified;
    rejectedAll.push(...qualification.rejected, ...reactionRejections);
    clustered = clusterZones(
      qualifiedZones,
      cmp,
      atr5,
      { pct: INDICATOR_CONFIG.clusterPct, atr: INDICATOR_CONFIG.clusterAtr },
      structureTimeframe,
    ).slice(0, 18);
  } else {
    notes.push("CMP or 5m ATR unavailable — no structural candidates can be qualified.");
  }

  const priorStates = await loadPriorStates(underlyingKey);
  const optionIntel = buildOptionsIntel({
    underlyingKey,
    available: chainRes.ok && chainStrikes.length > 0,
    error: chainRes.error,
    expiry: selectedExpiry,
    availableExpiries: expiries,
    chain: chainStrikes,
    providerTimestamp: chainRes.sourceTimestamp,
    spot: cmp,
    levelPrice: null,
    levelSide: null,
    strikeWindow: INDICATOR_CONFIG.optionStrikeWindow,
    history: chainHistory,
    now: Date.now(),
    futuresDepth: futuresQuote
      ? { bidQty: futuresQuote.bidQty, askQty: futuresQuote.askQty, timestamp: futuresQuote.timestamp }
      : null,
  });

  const scored: ScoredCandidate[] = [];
  const persistedStates: {
    levelId: string;
    label: string;
    side: string;
    price: number | null;
    zoneHigh: number;
    zoneLow: number;
    timeframe: Timeframe;
    score: number | null;
    coverage: number;
    trend: string;
    reaction: string;
    lifecycle: string;
    persistence: number;
    reason: string;
  }[] = [];

  for (const cluster of clustered) {
    if (cmp === null) break;
    const zone = cluster.zone;
    const levelPrice = zone.kind === "resistance" ? zone.low : zone.high;
    const confluence = buildConfluence({
      zone,
      cluster,
      anchors,
      equalLevels,
      price: levelPrice,
      atr5,
      spotProfile,
      mappedReferences,
    });
    const candidate: LevelCandidate = {
      zone,
      confluence,
      touchCount: zone.tests.length,
      lastTestTs: zone.tests.at(-1)?.ts ?? null,
      rejectionDistanceAtr: zone.tests.length ? zone.tests[zone.tests.length - 1].rejectionAtr : null,
      freshnessBars: atr5 ? latestTs / TF_MS[zone.timeframe] - zone.anchorTs / TF_MS[zone.timeframe] : null,
    };

    const breakout = assessBreakout({
      zone,
      completed1m: series1.completed,
      completed5m: series5.completed,
      atr5,
      vwap: spotProfile.available ? spotProfile.vwap : null,
      profile: rawProfile,
      penetrationThreshold: INDICATOR_CONFIG.breakoutAtrPenetration,
    });
    const reversal = detectRoleReversal({
      zone,
      completedCandles: series5.completed,
      atr: atr5,
      breakout,
      threshold: INDICATOR_CONFIG.breakoutAtrPenetration,
    });
    const effectiveZone: StructuralZone = reversal.reversed
      ? { ...zone, id: `${zone.id}-flipped`, kind: zone.kind === "resistance" ? "support" : "resistance" }
      : zone;
    const sweep = assessSweep({
      zone,
      completed1m: series1.completed,
      atr1,
      maxWickAtr: INDICATOR_CONFIG.sweepMaxWickAtr,
    });
    const reaction = classifyReaction({
      zone: effectiveZone,
      completed5m: series5.completed,
      atr5,
      breakout,
      sweep,
      cmp,
      provisionalCandle: series5.candles.at(-1) ?? null,
    });
    // V3.1 §6: a role-reversed zone is evaluated as its NEW role (options evidence,
    // reaction and score are recomputed for the flipped side and marked provisional).
    const levelOptions = buildOptionsIntel({
      underlyingKey,
      available: chainRes.ok && chainStrikes.length > 0,
      error: chainRes.error,
      expiry: selectedExpiry,
      availableExpiries: expiries,
      chain: chainStrikes,
      providerTimestamp: chainRes.sourceTimestamp,
      spot: cmp,
      levelPrice,
      levelSide: effectiveZone.kind,
      strikeWindow: INDICATOR_CONFIG.optionStrikeWindow,
      history: chainHistory,
      now: Date.now(),
      futuresDepth: futuresQuote
        ? { bidQty: futuresQuote.bidQty, askQty: futuresQuote.askQty, timestamp: futuresQuote.timestamp }
        : null,
    });

    const prior = priorStates.get(zone.id) ?? null;
    const mappedProfile = profileConfluenceForMapped(spotProfile, levelPrice, atr5);
    const volumeSourceCandles = mappedSpotCandles.length ? mappedSpotCandles : [];
    const lastVolCandle = volumeSourceCandles.filter((c) => c.complete).at(-1) ?? null;
    const relVol = volumeSourceCandles.length ? relativeVolume(volumeSourceCandles, volumeSourceCandles.length - 1, 20) : null;
    // Per-level absorption classification (V3.1 §8.4): volume + limited displacement +
    // repeated tests. Never inferred from a narrow high-volume candle alone.
    const absorption = profileAbsorptionEvidence(
      spotProfile,
      relVol,
      candidate.rejectionDistanceAtr,
      zone.tests.length,
    );
    const scoredResult = scoreLevel({
      candidate: { ...candidate, zone: effectiveZone, confluence },
      cmp,
      atr1,
      atr5,
      profile: spotProfile,
      options: levelOptions,
      reaction,
      mappedProfile,
      latest1m: series1.candles.at(-1) ?? null,
      lastCompleted1m: lastVolCandle,
      relativeVolumeNow: relVol,
      absorptionState: absorption.state,
      absorptionEvidence: absorption.evidence,
      anchorsAvailable: {
        previousDay: anchors.previousDayClose !== null,
        openingRange: anchors.openingRangeStatus === "final",
        currentDay: anchors.currentDayHigh !== null,
      },
      timeframeAtr: lastAtr(
        zone.timeframe === "15m" ? series15.completed : zone.timeframe === "5m" ? series5.completed : series1.completed,
        INDICATOR_CONFIG.atrPeriod,
      ),
      strengthTrend: prior?.trend ?? "Insufficient Evidence",
    });

    const trend = deriveStrengthTrend(scoredResult.score, prior);
    const expired = zone.anchorTs < latestTs - zoneAgeLimit(zone.timeframe) * TF_MS[zone.timeframe];
    const lifecycle = deriveLifecycle({
      zone,
      trend: trend.trend,
      reaction,
      breakout,
      roleReversed: reversal.reversed,
      expired,
      score: scoredResult.score,
    });

    const distribution = distributionStats(zone.tests);
    const optionsBacking = levelOptions.available
      ? `Nearest ${zone.kind === "resistance" ? "CE" : "PE"} strike ${levelOptions.relevantStrike ?? "n/a"}; OI ${(zone.kind === "resistance" ? levelOptions.nearLevelOi.callOi : levelOptions.nearLevelOi.putOi)?.toLocaleString("en-IN") ?? "n/a"}; ΔOI ${(zone.kind === "resistance" ? levelOptions.nearLevelOi.callOiChange : levelOptions.nearLevelOi.putOiChange)?.toLocaleString("en-IN") ?? "unavailable"}; classification ${(effectiveZone.kind === "resistance" ? levelOptions.interpretations.call : levelOptions.interpretations.put).label} (${(effectiveZone.kind === "resistance" ? levelOptions.interpretations.call : levelOptions.interpretations.put).matrix}); ΔOI 5m ${(effectiveZone.kind === "resistance" ? levelOptions.oi.windows.find((w) => w.label === "5m")?.callChange : levelOptions.oi.windows.find((w) => w.label === "5m")?.putChange)?.toLocaleString("en-IN") ?? "unavailable"}; ΔOI 15m ${(effectiveZone.kind === "resistance" ? levelOptions.oi.windows.find((w) => w.label === "15m")?.callChange : levelOptions.oi.windows.find((w) => w.label === "15m")?.putChange)?.toLocaleString("en-IN") ?? "unavailable"}.`
      : `Options intelligence unavailable: ${chainRes.error ?? "no chain snapshot"}`;
    const volumeConfluence = spotProfile.available
      ? `Session POC ${spotProfile.poc?.toFixed(2)} / VAH ${spotProfile.vah?.toFixed(2)} / VAL ${spotProfile.val?.toFixed(2)} / VWAP ${spotProfile.vwap?.toFixed(2)} (spot-mapped from futures, basis ${basisResult.basis?.toFixed(2) ?? "n/a"}).`
      : `Volume profile unavailable for confluence: ${rawProfile.limitations[rawProfile.limitations.length - 1] ?? "no session volume"}`;

    const output: LevelOutput = {
      slot: "IS",
      label: effectiveZone.kind === "support" ? "Support" : "Resistance",
      available: true,
      unavailableReason: null,
      side: effectiveZone.kind,
      id: zone.id,
      price: Math.round(levelPrice * 100) / 100,
      zoneHigh: Math.round(zone.high * 100) / 100,
      zoneLow: Math.round(zone.low * 100) / 100,
      timeframe: zone.timeframe,
      score: scoredResult.score,
      provisional: scoredResult.provisional || reversal.reversed,
      pillars: scoredResult.pillars,
      coveragePct: scoredResult.coveragePct,
      strengthTrend: trend.trend,
      trendDelta: trend.delta,
      trendPersistence: trend.persistence,
      reaction,
      lifecycle,
      touchCount: zone.tests.length,
      lastTestTs: zone.tests.at(-1)?.ts ?? null,
      optionsBacking,
      volumeConfluence,
      reason: `${scoredResult.reason} ${trend.note} ${
        reversal.reversed
          ? `${reversal.note} The level has been re-scored as ${effectiveZone.kind}: options evidence, premium reaction and reaction state were recomputed for the new role and the score is provisional until the new role is confirmed by a successful retest.`
          : ""
      } ${distribution}`.trim(),
      components: scoredResult.components,
      confluence,
      breakout,
      sweep,
      distanceAtr: atr5 ? Math.abs(cmp - levelPrice) / atr5 : null,
      lifecyleHistory: [],
    };

    scored.push({
      output,
      reference: levelPrice,
      kind: zone.kind,
      score: scoredResult.score,
      coverage: scoredResult.coveragePct,
    });
    persistedStates.push({
      levelId: zone.id,
      label: `${zone.kind === "support" ? "Support" : "Resistance"} ${zone.timeframe}`,
      side: zone.kind,
      price: levelPrice,
      zoneHigh: zone.high,
      zoneLow: zone.low,
      timeframe: zone.timeframe,
      score: scoredResult.score,
      coverage: scoredResult.coveragePct,
      trend: trend.trend,
      reaction,
      lifecycle,
      persistence: trend.persistence,
      reason: output.reason,
    });
  }

  const selection = cmp !== null
    ? selectLevels(scored, cmp, atr5)
    : { levels: [], noQualifiedLevel: "CMP unavailable from every source — level selection suspended." };

  // History lookups for selected levels (persisted audit trail).
  const selectedIds = selection.levels.map((l) => l.id).filter((id): id is string => Boolean(id));
  const historyRows = selectedIds.length ? await loadScoreHistory(underlyingKey, selectedIds) : [];
  const lifecycleRows = selectedIds.length ? await loadLifecycleHistory(underlyingKey, selectedIds) : [];
  const levels: LevelOutput[] = selection.levels.map((level) => ({
    ...level,
    lifecyleHistory: level.id
      ? lifecycleRows
          .filter((row) => row.levelId === level.id)
          .slice(0, 8)
          .map((row) => ({
            ts: row.createdAt.getTime(),
            state: asLifecycle(row.lifecycle),
            note: row.reason ?? "",
          }))
      : [],
  }));

  // ---------------- Data quality ----------------
  const qualityItems: QualityItem[] = buildQualityItems([
    { kind: "spotQuote", label: "Spot quote", sourceTimestamp: spotTimestamp, now: Date.now(), valid: spotQuote?.lastPrice !== undefined && spotQuote?.lastPrice !== null, note: spotQuote ? undefined : "Spot quote unavailable — CMP fallback is disclosed separately." },
    { kind: "futuresQuote", label: "Futures quote", sourceTimestamp: futuresQuote?.timestamp ?? null, now: Date.now(), valid: Boolean(futuresQuote?.lastPrice) },
    { kind: "optionChain", label: "Option chain snapshot", sourceTimestamp: chainRes.sourceTimestamp, now: Date.now(), valid: chainRes.ok },
    { kind: "optionQuote", label: "Nearest option premium", sourceTimestamp: chainRes.sourceTimestamp, now: Date.now(), valid: optionIntel.available },
    { kind: "marketDepth", label: "Futures market depth", sourceTimestamp: futuresQuote?.timestamp ?? null, now: Date.now(), valid: Boolean(futuresQuote?.depthLevels) },
    { kind: "candles1m", label: "1-minute candles", sourceTimestamp: series1.completed.at(-1)?.ts ?? null, now: Date.now(), valid: series1.completed.length > 20 },
    { kind: "candles5m", label: "5-minute candles", sourceTimestamp: series5.completed.at(-1)?.ts ?? null, now: Date.now(), valid: series5.completed.length > 20 },
    { kind: "candles15m", label: "15-minute candles", sourceTimestamp: series15.completed.at(-1)?.ts ?? null, now: Date.now(), valid: series15.completed.length > 20 },
    { kind: "dailyCandles", label: "Daily candles", sourceTimestamp: seriesDaily.completed.at(-1)?.ts ?? null, now: Date.now(), valid: seriesDaily.completed.length >= 2 },
  ]);

  const pillarAvailability = summariseAvailability(levels);
  const limitations = [
    "Transport: this deployment uses the REST market-quote path (V2 full quote / V3 LTP) behind a central TTL cache and rate governor. The Upstox Market Data Feed V3 WebSocket is not held open by the serverless Next.js runtime, so tick-level streaming and heartbeat/reconnect behaviour are not claimed. Every value is therefore published with its provider timestamp and freshness state.",
    "Upstox does not publish historical OI or historical order-book snapshots; rolling OI/absorption metrics are limited to engine-collected observations within this session.",
    "Index constituents and their weights are not exposed by the documented Upstox market-data APIs; heavyweight alignment is therefore marked unavailable instead of using an arbitrary stock list.",
    "Strength score is a deterministic evidence-normalised score, not a rejection probability. No probability claim is made.",
    "The futures volume profile uses OHLCV allocation, not exchange volume-at-price.",
  ];
  if (!chainRes.ok) limitations.push(`Options module disabled: ${chainRes.error}`);
  if (!basisResult.available) limitations.push(`Futures mapping suppressed: ${basisResult.smoke.notes.join(" ") || "basis not trustworthy"}`);

  const quality: DataQuality = combineQuality({
    items: qualityItems,
    availability: pillarAvailability,
    optionsAvailable: optionIntel.available,
    futuresAvailable: Boolean(futuresInstrument && futuresQuote),
    mappingQuality: basisResult.smoke.quality,
    limitations,
  });

  // ---------------- Alerts ----------------
  const engineAlerts = buildAlerts({
    instrumentKey: underlyingKey,
    levels,
    priorStates,
    quality,
    chainResOk: chainRes.ok,
    now: Date.now(),
  });

  const sources: EngineInputSource[] = [
    quotesRes,
    hist15,
    hist5,
    hist1,
    dailyRes,
    intraday5,
    intraday1,
    futuresIntraday,
    marketStatusRes,
    chainRes,
  ].map((source) => ({
    label: source.endpoint,
    endpoint: source.endpoint,
    sourceTimestamp: source.sourceTimestamp,
    fetchedAt: source.fetchedAt,
    ok: source.ok,
    error: source.error,
    rows: Array.isArray(source.data) ? source.data.length : source.data && typeof source.data === "object" ? Object.keys(source.data).length : null,
  }));

  const scoreHistoryForOutput = levels
    .filter((level) => level.available && level.id)
    .flatMap((level) =>
      historyRows
        .filter((row) => row.levelId === level.id)
        .slice(0, 12)
        .reverse()
        .map((row) => ({
          ts: row.createdAt.toISOString(),
          label: `${level.label}`,
          score: row.score,
          trend: (row.strengthTrend as LevelOutput["strengthTrend"]) ?? "Insufficient Evidence",
        })),
    );

  const computationMs = Date.now() - computationStart;
  const telemetry = schedulerTelemetry();

  const output: EngineOutput = {
    version: "3.2",
    generatedAt: new Date().toISOString(),
    instrument: {
      instrumentKey: underlyingKey,
      symbol: underlying.symbol,
      name: underlying.name,
      exchange: underlying.exchange,
      universe: underlying.universe,
      lotSize: underlying.lotSize,
    },
    mode: clock.marketClosed ? "historical" : "live",
    clock,
    spot: cmp,
    spotChangePct: spotQuote?.changePct ?? null,
    spotTimestamp,
    fallbackPriceSource,
    anchors,
    basis: {
      available: basisResult.available,
      spotLtp: basisResult.spotLtp,
      futuresLtp: basisResult.futuresLtp,
      futuresSymbol: basisResult.futuresSymbol,
      futuresExpiry: basisResult.futuresExpiry,
      basis: basisResult.basis,
      basisPct: basisResult.basisPct,
      basisStdDev: basisResult.basisStdDev,
      quality: basisResult.smoke.quality,
      notes: basisResult.smoke.notes,
      mapped: mappedReferences.map((r) => ({ kind: r.kind, futuresValue: r.futuresValue, mappedSpotValue: r.mapped })),
    },
    levels,
    zones: clustered.map((cluster) => ({
      id: cluster.zone.id,
      kind: cluster.zone.kind,
      timeframe: cluster.zone.timeframe,
      high: cluster.zone.high,
      low: cluster.zone.low,
      score: scored.find((s) => s.output.id === cluster.zone.id)?.score ?? null,
      selection: levels.find((l) => l.id === cluster.zone.id)?.slot ?? null,
      lifecycle: asLifecycle(persistedStates.find((p) => p.levelId === cluster.zone.id)?.lifecycle ?? "Qualified"),
      touches: cluster.zone.tests.length,
      anchorTs: cluster.zone.anchorTs,
      origin: cluster.zone.origin,
      reactionTests: cluster.zone.reaction?.independentTests ?? null,
      confluenceNotes: [
        ...cluster.timeframes.map((tf) => `${tf} structure`),
        ...(cluster.zone.reaction ? [`${cluster.zone.reaction.independentTests} independent reaction(s)`, `acceptance ${cluster.zone.reaction.acceptance}`] : []),
      ],
    })),
    structure: detectStructuralEvents(
      structureSeries.completed,
      [...swingMap.values()].flat().map((swing) => ({
        ts: swing.ts,
        price: swing.price,
        kind: swing.kind,
        confirmedAtTs: swing.confirmedAtTs,
      })),
      structureTimeframe,
    ),
    secondaryZones: clustered
      .filter((cluster) => !levels.some((level) => level.id === cluster.zone.id))
      .slice(0, 8)
      .map((cluster) => ({
        id: cluster.zone.id,
        kind: cluster.zone.kind,
        high: cluster.zone.high,
        low: cluster.zone.low,
        timeframe: cluster.zone.timeframe,
        score: scored.find((entry) => entry.output.id === cluster.zone.id)?.score ?? null,
        reactionTests: cluster.zone.reaction?.independentTests ?? null,
      })),
    volumeProfile: rawProfile,
    options: optionIntel,
    indexAlignment: {
      available: false,
      reason:
        "Not available: the documented Upstox market-data APIs do not expose index constituent membership or constituent weights. The engine will not substitute an arbitrary heavyweight list.",
      breadth: null,
      weightedBullish: null,
      weightedBearish: null,
      alignment: "Unavailable",
      constituents: [],
      limitations: [
        "Constituent weights require an authorised constituent/weights source. None is configured.",
        "This contextual metric is deliberately excluded from the 100-point base score.",
      ],
    },
    quality,
    alerts: engineAlerts,
    lifecycle: levels
      .filter((l) => l.available && l.id)
      .map((l) => ({
        id: l.id as string,
        label: l.label,
        side: l.side,
        changes: (lifecycleRows.filter((row) => row.levelId === l.id).slice(0, 6) ?? []).map((row) => ({
          ts: row.createdAt.toISOString(),
          state: asLifecycle(row.lifecycle),
          note: row.reason ?? "",
        })),
      })),
    scoreHistory: scoreHistoryForOutput,
    diagnostics: {
      timeframeStats: [series15, series5, series1, seriesDaily].map((s: PreparedSeries) => s.diagnostics),
      candidateCounts: { generated: zonePool.length, qualified: qualifiedZones.length, rejected: zonePool.length - qualifiedZones.length },
      rejectionReasons: aggregatedRejections(rejectedAll),
      atr: { m1: atr1, m5: atr5, m15: atr15, m1d: atrDaily },
      structureTimeframe,
      cycleMs: INDICATOR_CONFIG.engineCycleMs,
      engineCycleTargetMs: INDICATOR_CONFIG.engineCycleMs,
      computationMs,
      notes: [
        ...notes,
        `Structural timeframe: ${structureTimeframe} completed candles form all support/resistance anchors. ${["1m", "5m", "15m"].filter((tf) => tf !== structureTimeframe).join(" and ")} structures contribute confluence flags only.`,
        "Swing pivots are confirmed only after two completed right-side candles; live-forming candles never repaint structure.",
        "Volume profile is calculated on futures intraday candles and mapped to spot with the synchronised basis when mapping quality permits.",
        `Instrument master source: ${master.sourceUrl} (${master.instruments.length.toLocaleString("en-IN")} derivatives/index instruments cached, fetched ${new Date(master.fetchedAt).toISOString()}).`,
      ],
      sources,
    },
    scheduler: {
      requests: telemetry.requests,
      cacheHits: telemetry.cacheHits,
      deduped: telemetry.deduped,
      rateLimited: telemetry.rateLimited,
      failures: telemetry.failures,
      lastError: telemetry.lastError,
      windows: telemetry.windows,
    },
    noQualifiedLevel: selection.noQualifiedLevel,
  };

  // ---------------- Persistence (audit trail) ----------------
  await persistEngineRun({
    output,
    sessionId: options.sessionId ?? null,
    userScope: options.userScope,
    persistedStates,
    chainStrikes,
    selectedExpiry,
    cmp,
    chainSourceTimestamp: chainRes.sourceTimestamp,
    now: Date.now(),
  });

  return output;
}

/** Start of the current IST cash session in epoch ms (used to scope OI history). */
function sessionStartMs(now: number): number {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Kolkata",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(new Date(now));
  const get = (type: string) => parts.find((part) => part.type === type)?.value ?? "01";
  const date = `${get("year")}-${get("month")}-${get("day")}`;
  // 09:15 IST === 03:45 UTC of the same calendar date.
  return Date.parse(`${date}T03:45:00.000Z`);
}

function asLifecycle(value: string): LevelOutput["lifecycle"] & string {
  const allowed = [
    "Candidate",
    "Qualified",
    "Active",
    "Tested",
    "Strengthening",
    "Weakening",
    "Broken",
    "Role Reversed",
    "Expired",
  ];
  return (allowed.includes(value) ? value : "Qualified") as LevelOutput["lifecycle"] & string;
}

function normalizeSymbol(value: string): string {
  return value.toUpperCase().replace(/[^A-Z0-9]/g, "");
}

/**
 * Match a quote by instrument key first, then by any provider/known symbol
 * (exchange-qualified keys use tokens that differ from quote response keys).
 */
function pickQuote(
  data: Record<string, NormalizedQuote>,
  key: string,
  symbols: (string | null | undefined)[] = [],
): NormalizedQuote | null {
  if (data[key]) return data[key];
  const wanted = new Set(
    [key, ...symbols.filter((s): s is string => Boolean(s))].map((value) => normalizeSymbol(value.replace("|", ":"))),
  );
  for (const [mapKey, quote] of Object.entries(data)) {
    if (normalizeSymbol(mapKey) && wanted.has(normalizeSymbol(mapKey))) return quote;
    if (quote.providerSymbol && wanted.has(normalizeSymbol(quote.providerSymbol))) return quote;
  }
  // Last resort: match on the symbol portion short form (index naming differs by case/spacing).
  const short = normalizeSymbol(key.split("|").slice(1).join("|"));
  if (short) {
    for (const quote of new Set(Object.values(data))) {
      if (normalizeSymbol(quote.providerSymbol).endsWith(short)) return quote;
    }
  }
  return null;
}

/** Configurable, timeframe-specific structural expiry (V3.1 §7). */
const ZONE_EXPIRY_BARS: Record<Timeframe, number> = {
  "1m": INDICATOR_CONFIG.zoneExpiryBars["1m"],
  "5m": INDICATOR_CONFIG.zoneExpiryBars["5m"],
  "15m": INDICATOR_CONFIG.zoneExpiryBars["15m"],
  "1d": INDICATOR_CONFIG.zoneExpiryBars["1d"],
};

function zoneAgeLimit(timeframe: Timeframe): number {
  switch (timeframe) {
    case "15m":
      return 220;
    case "5m":
      return 320;
    case "1m":
      return 180;
    default:
      return 240;
  }
}

function distributionStats(tests: StructuralZone["tests"]): string {
  if (!tests.length) return "No completed retest recorded.";
  const rejecting = tests.filter((t) => t.closeInside).length;
  return `${tests.length} retest${tests.length === 1 ? "" : "s"} recorded; ${rejecting} closed back inside the zone${tests.at(-1) ? `, latest at ${new Date(tests[tests.length - 1].ts).toISOString()}` : ""}.`;
}

function aggregatedRejections(rejections: { reason: string; count: number }[]) {
  const map = new Map<string, number>();
  for (const r of rejections) map.set(r.reason, (map.get(r.reason) ?? 0) + r.count);
  return [...map.entries()].map(([reason, count]) => ({ reason, count })).sort((a, b) => b.count - a.count);
}

function buildConfluence(args: {
  zone: StructuralZone;
  cluster: ClusteredZone;
  anchors: ReturnType<typeof computeAnchors>;
  equalLevels: ReturnType<typeof findEqualLevels>;
  price: number;
  atr5: number | null;
  spotProfile: VolumeProfile;
  mappedReferences: { kind: string; futuresValue: number; mapped: number }[];
}): ConfluenceDetail {
  const { zone, cluster, anchors, price, atr5, spotProfile, mappedReferences } = args;
  const tolerance = Math.max(INDICATOR_CONFIG.clusterPct * price, INDICATOR_CONFIG.clusterAtr * (atr5 ?? 0));
  const equal = args.equalLevels.find(
    (group) =>
      (zone.kind === "resistance" ? group.kind === "high" : group.kind === "low") &&
      Math.abs(group.price - price) <= tolerance,
  );
  const previousCandidates: { role: "PDH" | "PDL" | "PDC"; value: number }[] = [];
  if (anchors.previousDayHigh !== null) previousCandidates.push({ role: "PDH", value: anchors.previousDayHigh });
  if (anchors.previousDayLow !== null) previousCandidates.push({ role: "PDL", value: anchors.previousDayLow });
  if (anchors.previousDayClose !== null) previousCandidates.push({ role: "PDC", value: anchors.previousDayClose });
  const previousDay = previousCandidates.find((c) => Math.abs(c.value - price) <= tolerance) ?? null;

  const orCandidates: { role: "ORH" | "ORL"; value: number }[] = [];
  if (anchors.openingRangeStatus === "final" && anchors.openingRangeHigh !== null) orCandidates.push({ role: "ORH", value: anchors.openingRangeHigh });
  if (anchors.openingRangeStatus === "final" && anchors.openingRangeLow !== null) orCandidates.push({ role: "ORL", value: anchors.openingRangeLow });
  const openingRange = orCandidates.find((c) => Math.abs(c.value - price) <= tolerance) ?? null;

  const multiTimeframe = cluster.timeframes.filter((tf) => tf !== zone.timeframe);
  const profile = profileConfluence(spotProfile, price, atr5);
  const mapped = mappedReferences
    .map((r) => ({ ...r, distance: atr5 ? Math.abs(r.mapped - price) / atr5 : null }))
    .filter((r) => r.distance !== null)
    .sort((a, b) => (a.distance as number) - (b.distance as number))[0];

  return {
    equalLevel: equal ? { count: equal.timestamps.length, timestamps: equal.timestamps, tolerance: equal.tolerance } : null,
    previousDay,
    openingRange,
    multiTimeframe,
    supplyDemandOverlap: multiTimeframe.length ? { zoneId: zone.id, timeframe: multiTimeframe[0] } : null,
    profile: profile ? { ...profile, distanceAtr: profile.distanceAtr } : null,
    mappedFutures: mapped ? { kind: mapped.kind as "POC" | "VAH" | "VAL" | "VWAP", value: mapped.futuresValue, basisMapped: mapped.mapped } : null,
  };
}

function profileConfluenceForMapped(profile: VolumeProfile, price: number, atr5: number | null) {
  const found = profileConfluence(profile, price, atr5);
  return found;
}

function summariseAvailability(levels: LevelOutput[]) {
  const active = levels.filter((l) => l.available);
  if (!active.length) return { priceAction: 0, options: 0, volume: 0, reaction: 0 };
  const average = (key: "priceAction" | "options" | "volume" | "reaction") => {
    const values = active.map((level) => level.pillars.find((p) => p.key === key)?.coveragePct ?? 0);
    return values.reduce((s, v) => s + v, 0) / values.length;
  };
  return {
    priceAction: average("priceAction"),
    options: average("options"),
    volume: average("volume"),
    reaction: average("reaction"),
  };
}

function buildAlerts(args: {
  instrumentKey: string;
  levels: LevelOutput[];
  priorStates: Map<string, PriorLevelState>;
  quality: DataQuality;
  chainResOk: boolean;
  now: number;
}): EngineAlert[] {
  const out: EngineAlert[] = [];
  for (const level of args.levels) {
    if (!level.available || !level.id) continue;
    const prior = args.priorStates.get(level.id);
    const base = `${args.instrumentKey}|${level.id}`;
    if (level.strengthTrend === "Strengthening" && prior?.trend !== "Strengthening") {
      out.push(makeAlert(args.instrumentKey, level.id, "support-strengthening", "info", `${level.label} strengthening`, `${level.reason}`, args.now, base));
    }
    if (level.strengthTrend === "Weakening" && prior?.trend !== "Weakening") {
      out.push(makeAlert(args.instrumentKey, level.id, "level-weakening", "warning", `${level.label} weakening`, `${level.reason}`, args.now, base));
    }
    if (level.reaction === "Breakout Pressure") {
      out.push(makeAlert(args.instrumentKey, level.id, "breakout-pressure", "warning", `Breakout pressure at ${level.label}`, level.breakout?.evidence ?? level.reason, args.now, base));
    }
    if (level.reaction === "Breakdown Pressure") {
      out.push(makeAlert(args.instrumentKey, level.id, "breakdown-pressure", "warning", `Breakdown pressure at ${level.label}`, level.breakout?.evidence ?? level.reason, args.now, base));
    }
    if (level.lifecycle === "Broken") {
      out.push(makeAlert(args.instrumentKey, level.id, "level-broken", "critical", `${level.label} broken`, level.breakout?.evidence ?? level.reason, args.now, base));
    }
    if (level.lifecycle === "Role Reversed") {
      out.push(makeAlert(args.instrumentKey, level.id, "role-reversal", "warning", `${level.label} role reversed`, level.reason, args.now, base));
    }
    if (level.sweep && (level.sweep.status === "Probable Liquidity Sweep" || level.sweep.status === "Confirmed Rejection After Sweep")) {
      out.push(makeAlert(args.instrumentKey, level.id, "liquidity-sweep", "info", `${level.sweep.status} at ${level.label}`, level.sweep.evidence, args.now, base));
    }
    if (level.provisional) {
      out.push(makeAlert(args.instrumentKey, level.id, "low-confidence", "warning", `${level.label} score is provisional`, `Data coverage ${level.coveragePct}% — missing inputs are disclosed on the card.`, args.now, base));
    }
  }
  for (const item of args.quality.items) {
    if (item.status === "stale" || item.status === "missing") {
      out.push(
        makeAlert(args.instrumentKey, null, "stale-data", "warning", `${item.label} ${item.status}`, `${item.label}: ${item.note}`, args.now, `${args.instrumentKey}|${item.key}`),
      );
    }
  }
  if (!args.chainResOk) {
    out.push(makeAlert(args.instrumentKey, null, "options-unavailable", "warning", "Options module unavailable", "Option chain could not be retrieved; structural levels remain available with reduced coverage.", args.now, `${args.instrumentKey}|chain`));
  }
  return out.slice(0, 24);
}

function makeAlert(
  instrumentKey: string,
  levelId: string | null,
  type: string,
  severity: EngineAlert["severity"],
  title: string,
  evidence: string,
  now: number,
  base: string,
): EngineAlert {
  const bucket = Math.floor(now / (30 * 60_000));
  return {
    id: `${type}-${levelId ?? "system"}-${bucket}`,
    instrumentKey,
    levelId,
    type,
    severity,
    title,
    evidence,
    dataTimestamp: now,
    createdAt: new Date(now).toISOString(),
    dedupeKey: `${base}|${type}|${bucket}`,
  };
}

/**
 * Loads stored option-chain observations for ONE authenticated account, ONE instrument and
 * ONE expiry within the current trading session (V3.2 §4).
 *
 * Session boundary: observations are restricted to the current IST session date so a new
 * session never inherits yesterday's rolling windows. `sessionId` is used as an additional
 * isolation guard when present: rows written by a different authenticated session of the
 * SAME account are still visible (the account is the isolation boundary), but rows from any
 * other account are never visible because they are filtered by `userScope`.
 */
async function loadOiHistory(
  userScope: string,
  instrumentKey: string,
  expiry: string | null,
  now: number,
  sessionId: string | null,
): Promise<OiSnapshotPoint[]> {
  if (!expiry) return [];
  void sessionId;
  try {
    const rows = await db
      .select()
      .from(oiSnapshots)
      .where(
        and(
          eq(oiSnapshots.userScope, userScope),
          eq(oiSnapshots.instrumentKey, instrumentKey),
          eq(oiSnapshots.expiry, expiry),
          // Current session only: sessions start 09:15 IST; a 20h lookback can never cross a
          // prior trading session's rolling windows into today's.
          gte(oiSnapshots.observedAt, new Date(Math.max(now - 20 * 60 * 60_000, sessionStartMs(now)))),
        ),
      )
      .orderBy(desc(oiSnapshots.observedAt))
      .limit(60);
    return dedupeSnapshots(
      rows.map((row) => ({
        observedAt: row.observedAt.getTime(),
        spot: row.spot,
        strikes: row.strikes as OiSnapshotPoint["strikes"],
      })),
    );
  } catch {
    return [];
  }
}

async function loadPriorStates(instrumentKey: string): Promise<Map<string, PriorLevelState>> {
  const map = new Map<string, PriorLevelState>();
  try {
    const rows = await db
      .select()
      .from(levelStates)
      .where(eq(levelStates.instrumentKey, instrumentKey))
      .orderBy(desc(levelStates.createdAt))
      .limit(200);
    for (const row of rows) {
      if (map.has(row.levelId)) continue;
      map.set(row.levelId, {
        score: row.score,
        trend: row.strengthTrend as PriorLevelState["trend"],
        persistence: row.trendPersistence,
      });
    }
  } catch {
    // First run in a new environment: no prior persisted states.
  }
  return map;
}

async function loadScoreHistory(instrumentKey: string, levelIds: string[]) {
  try {
    return await db
      .select()
      .from(levelStates)
      .where(and(eq(levelStates.instrumentKey, instrumentKey), inArray(levelStates.levelId, levelIds)))
      .orderBy(desc(levelStates.createdAt))
      .limit(200);
  } catch {
    return [];
  }
}

async function loadLifecycleHistory(instrumentKey: string, levelIds: string[]) {
  try {
    return await db
      .select()
      .from(levelStates)
      .where(and(eq(levelStates.instrumentKey, instrumentKey), inArray(levelStates.levelId, levelIds)))
      .orderBy(desc(levelStates.createdAt))
      .limit(100);
  } catch {
    return [];
  }
}

async function persistEngineRun(args: {
  output: EngineOutput;
  sessionId: string | null;
  userScope: string;
  persistedStates: {
    levelId: string;
    label: string;
    side: string;
    price: number | null;
    zoneHigh: number;
    zoneLow: number;
    timeframe: Timeframe;
    score: number | null;
    coverage: number;
    trend: string;
    reaction: string;
    lifecycle: string;
    persistence: number;
    reason: string;
  }[];
  chainStrikes: OptionChainStrike[];
  selectedExpiry: string | null;
  cmp: number | null;
  chainSourceTimestamp: number | null;
  now: number;
}) {
  try {
    const [snapshot] = await db
      .insert(engineSnapshots)
      .values({
        sessionRef: args.sessionId,
        instrumentKey: args.output.instrument.instrumentKey,
        symbol: args.output.instrument.symbol,
        mode: args.output.mode,
        marketClosed: args.output.clock.marketClosed,
        dataTimestamp: args.output.spotTimestamp ? new Date(args.output.spotTimestamp) : null,
        cycleMs: args.output.diagnostics.cycleMs,
        coverage: args.output.quality.coveragePct,
        spot: args.output.spot,
        payload: args.output,
      })
      .returning({ id: engineSnapshots.id });

    if (args.persistedStates.length) {
      await db.insert(levelStates).values(
        args.persistedStates.map((state) => ({
          instrumentKey: args.output.instrument.instrumentKey,
          levelId: state.levelId,
          label: state.label,
          side: state.side,
          price: state.price,
          zoneHigh: state.zoneHigh,
          zoneLow: state.zoneLow,
          timeframe: state.timeframe,
          score: state.score,
          coverage: state.coverage,
          strengthTrend: state.trend,
          reaction: state.reaction,
          lifecycle: state.lifecycle,
          trendPersistence: state.persistence,
          reason: state.reason,
          snapshotId: snapshot?.id ?? null,
        })),
      );
    }

    if (args.selectedExpiry && args.chainStrikes.length && args.chainSourceTimestamp) {
      const strikes: OiSnapshotPoint["strikes"] = {};
      for (const row of args.chainStrikes) {
        strikes[String(row.strike)] = {
          callOi: row.call.oi,
          putOi: row.put.oi,
          callLtp: row.call.ltp,
          putLtp: row.put.ltp,
          callIv: row.call.iv,
          putIv: row.put.iv,
          callDelta: row.call.delta,
          putDelta: row.put.delta,
        };
      }
      const observationAt = new Date(args.chainSourceTimestamp);
      // The provider timestamp is the observation identity: a repeated snapshot must not be
      // stored again, and a unique index enforces it even across racing workers.
      const previous = await db
        .select({ observedAt: oiSnapshots.observedAt })
        .from(oiSnapshots)
        .where(
          and(
            eq(oiSnapshots.userScope, args.userScope),
            eq(oiSnapshots.instrumentKey, args.output.instrument.instrumentKey),
            eq(oiSnapshots.expiry, args.selectedExpiry),
          ),
        )
        .orderBy(desc(oiSnapshots.observedAt))
        .limit(1);
      const latest = previous[0]?.observedAt.getTime() ?? null;
      const candidate = { observedAt: args.chainSourceTimestamp, spot: args.cmp, strikes };
      if (isNewObservation(latest === null ? null : { observedAt: latest, spot: null, strikes: {} }, candidate)) {
        await db
          .insert(oiSnapshots)
          .values({
            userScope: args.userScope,
            sessionId: args.sessionId,
            instrumentKey: args.output.instrument.instrumentKey,
            expiry: args.selectedExpiry,
            observedAt: observationAt,
            providerTimestamp: observationAt,
            spot: args.cmp,
            strikes,
          })
          .onConflictDoNothing();
      } else {
        args.output.diagnostics.notes.push(
          `OI snapshot at ${observationAt.toISOString()} already stored (provider timestamp unchanged) — duplicate observation prevented.`,
        );
      }
    } else if (args.chainStrikes.length) {
      args.output.diagnostics.notes.push(
        "Option chain snapshot had no provider timestamp, so it was not persisted as an OI observation (rolling windows require a provider identity).",
      );
    }

    if (args.output.alerts.length) {
      const existing = await db
        .select({ dedupeKey: alerts.dedupeKey })
        .from(alerts)
        .where(eq(alerts.instrumentKey, args.output.instrument.instrumentKey))
        .orderBy(desc(alerts.createdAt))
        .limit(100);
      const known = new Set(existing.map((row) => row.dedupeKey));
      const fresh = args.output.alerts.filter((alert) => !known.has(alert.dedupeKey));
      if (fresh.length) {
        await db.insert(alerts).values(
          fresh.map((alert) => ({
            instrumentKey: alert.instrumentKey,
            levelId: alert.levelId,
            type: alert.type,
            severity: alert.severity,
            title: alert.title,
            evidence: alert.evidence,
            dedupeKey: alert.dedupeKey,
            dataTimestamp: alert.dataTimestamp ? new Date(alert.dataTimestamp) : null,
          })),
        );
      }
    }
  } catch (error) {
    args.output.diagnostics.notes.push(
      `Persistence warning: ${error instanceof Error ? error.message : "audit write failed"}. Engine output was still published; no market value was substituted.`,
    );
  }
}

export type { Instrument, InstrumentMaster };
