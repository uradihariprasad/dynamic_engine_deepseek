/** Upstox endpoint registry — latest supported version per capability. */
export const UPSTOX = {
  v2: "https://api.upstox.com/v2",
  v3: "https://api.upstox.com/v3",
  profile: "/v2/user/profile",
  historicalCandleV3: (key: string, unit: string, interval: string, toDate: string, fromDate: string) =>
    `/v3/historical-candle/${encodeURIComponent(key)}/${unit}/${interval}/${toDate}/${fromDate}`,
  intradayCandleV3: (key: string, unit: string, interval: string) =>
    `/v3/historical-candle/intraday/${encodeURIComponent(key)}/${unit}/${interval}`,
  ltpV3: "/v3/market-quote/ltp",
  fullQuote: "/v2/market-quote/quotes",
  optionGreeksV3: "/v3/market-quote/option-greek",
  optionChain: "/v2/option/chain",
  optionContracts: "/v2/option/contract",
  marketStatus: (exchange: string) => `/v2/market/status/${exchange}`,
  feedAuthorize: "/v3/feed/market-data-feed/authorize",
  instrumentMasterCandidates: [
    "https://assets.upstox.com/market-quote/instruments/exchange/complete.json.gz",
    "https://assets.upstox.com/market-quote/instruments/exchange/NSE.json.gz",
    "https://assets.upstox.com/market-quote/instruments/exchange/BSE.json.gz",
  ],
} as const;

export const IST_OFFSET_MINUTES = 330;

/** Documented source freshness thresholds (seconds). */
export const FRESHNESS_THRESHOLDS = {
  spotQuote: 90,
  futuresQuote: 90,
  optionChain: 180,
  optionQuote: 120,
  marketDepth: 120,
  candles1m: 240,
  candles5m: 600,
  candles15m: 1200,
  dailyCandles: 60 * 60 * 20,
} as const;

export type SourceKind = keyof typeof FRESHNESS_THRESHOLDS;

export const RATE_LIMITS = {
  perSecond: 20,
  perMinute: 300,
  perThirtyMinutes: 1200,
  maxRetries: 2,
} as const;

/**
 * Structural timeframe used to form support/resistance. Default 5m (the 15m series now only
 * contributes confluence flags, never anchors). Override with STRUCTURE_TIMEFRAME=1m|5m|15m.
 */
const requestedTimeframe = (process.env.STRUCTURE_TIMEFRAME ?? "5m").toLowerCase();
export const STRUCTURE_TIMEFRAME: "1m" | "5m" | "15m" =
  requestedTimeframe === "1m" || requestedTimeframe === "15m" || requestedTimeframe === "5m"
    ? requestedTimeframe
    : "5m";

export const INDICATOR_CONFIG = {
  atrPeriod: 14,
  swingLeftBars: 2,
  swingRightBars: 2,
  displacementThreshold: 0.6,
  equalLevelPct: 0.0008,
  equalLevelAtr: 0.15,
  clusterPct: 0.001,
  clusterAtr: 0.35,
  trendDelta: 4,
  trendPersistenceCycles: 2,
  breakoutAtrPenetration: 0.25,
  sweepMaxWickAtr: 0.8,
  optionStrikeWindow: 10,
  /** Timeframe whose completed candles form support/resistance structure. */
  structureTimeframe: STRUCTURE_TIMEFRAME,
  /** Reaction-zone generation (V3.2 §2). */
  reactionMinWickAtr: 0.3,
  reactionMinDisplacementAtr: 0.5,
  reactionConfirmationBars: 3,
  reactionMinTests: 2,
  reactionLookbackBars: { "1m": 180, "5m": 160, "15m": 120, "1d": 60 } as Record<string, number>,
  /** Timeframe-specific structural zone expiry in completed bars (V3.1 §7). */
  zoneExpiryBars: { "1m": 90, "5m": 160, "15m": 120, "1d": 60 } as Record<string, number>,
  engineCycleMs: 10_000,
  profileBins: 60,
  valueAreaPct: 0.7,
} as const;
