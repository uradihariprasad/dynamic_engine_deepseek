/** Shared, serialisable types for the DYNAMIC ENGINE V3 quantitative pipeline. */

export type Timeframe = "1m" | "5m" | "15m" | "1d";

export type Candle = {
  ts: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
  openInterest: number | null;
  complete: boolean;
};

export type SwingKind = "high" | "low";

export type StructuralEvent = {
  id: string;
  type: "BOS" | "CHoCH";
  direction: "bullish" | "bearish";
  price: number;
  candleTs: number;
  close: number;
  timeframe: string;
  label: string;
  note: string;
};

export type Swing = {
  id: string;
  timeframe: Timeframe;
  kind: SwingKind;
  index: number;
  ts: number;
  confirmedAtTs: number;
  price: number;
  bodyTop: number;
  bodyBottom: number;
  displacementAtr: number;
  departureVolume: number | null;
};

export type ZoneTest = {
  ts: number;
  extreme: number;
  closeInside: boolean;
  rejectionAtr: number;
  penetrationAtr: number;
  relativeVolume: number | null;
};

export type ZoneKind = "support" | "resistance";

export type ReactionInteractionClassification =
  | "Approaching"
  | "Interaction"
  | "Possible Rejection"
  | "Confirmed Rejection"
  | "Price Acceptance"
  | "Failed Rejection"
  | "Breakout"
  | "Breakdown";

/** One completed-candle interaction with a zone (V3.2 §2.2). */
export type ReactionInteraction = {
  ts: number;
  index: number;
  high: number;
  low: number;
  close: number;
  penetrationAtr: number;
  rejectionAtr: number;
  closeInside: boolean;
  followThrough: boolean;
  relativeVolume: number | null;
  classification: ReactionInteractionClassification;
  provisional: boolean;
};

/** Reaction-zone evidence attached to a unified structural candidate (V3.2 §2.1). */
export type ReactionEvidence = {
  direction: "bullish" | "bearish";
  independentTests: number;
  rejectionDistanceAtr: number;
  penetrationDepthAtr: number | null;
  relativeVolume: number | null;
  latestReactionTs: number | null;
  previousRejectionEfficiency: number | null;
  /** latest rejection ÷ previous average rejection (>1 improving). */
  rejectionEfficiency: number | null;
  acceptance: "held" | "acceptance" | "mixed";
  provisional: boolean;
  sources: string[];
  interactions: ReactionInteraction[];
  invalidated: boolean;
  lastInteractionTs: number | null;
};

export type StructuralZone = {
  id: string;
  kind: ZoneKind;
  timeframe: Timeframe;
  anchorTs: number;
  high: number;
  low: number;
  mid: number;
  originalPrice: number;
  displacementAtr: number;
  impulseBodyAtr: number | null;
  tests: ZoneTest[];
  swingIds: string[];
  clusterIds: string[];
  /** Where the candidate came from: confirmed swing structure vs observed reactions. */
  origin: "swing" | "reaction-zone";
  reaction: ReactionEvidence | null;
  structuralValidity: "confirmed" | "reaction";
};

export type ConfluenceDetail = {
  equalLevel: { count: number; timestamps: number[]; tolerance: number } | null;
  previousDay: { role: "PDH" | "PDL" | "PDC"; value: number } | null;
  openingRange: { role: "ORH" | "ORL"; value: number } | null;
  multiTimeframe: Timeframe[];
  supplyDemandOverlap: { zoneId: string; timeframe: Timeframe } | null;
  profile: { kind: "POC" | "VAH" | "VAL" | "VWAP" | "HVN" | "LVN"; value: number; distanceAtr: number } | null;
  mappedFutures: { kind: "POC" | "VAH" | "VAL" | "VWAP"; value: number; basisMapped: number } | null;
  sweep?: SweepAssessment | null;
};

export type LevelCandidate = {
  zone: StructuralZone;
  confluence: ConfluenceDetail;
  touchCount: number;
  lastTestTs: number | null;
  rejectionDistanceAtr: number | null;
  freshnessBars: number | null;
};

export type SwingDetectionConfig = {
  atrPeriod: number;
  leftBars: number;
  rightBars: number;
  displacementThreshold: number;
};

export type Anchors = {
  currentDayHigh: number | null;
  currentDayLow: number | null;
  previousDayHigh: number | null;
  previousDayLow: number | null;
  previousDayClose: number | null;
  openingRangeHigh: number | null;
  openingRangeLow: number | null;
  openingRangeStatus: "final" | "forming" | "unavailable";
  currentDayDate: string | null;
  previousDayDate: string | null;
  sessionOpen: number | null;
};

export type BasisMapping = {
  available: boolean;
  spotInstrumentKey: string | null;
  futuresInstrumentKey: string | null;
  futuresSymbol: string | null;
  futuresExpiry: string | null;
  spotLtp: number | null;
  futuresLtp: number | null;
  basis: number | null;
  basisPct: number | null;
  basisSampleCount: number;
  basisStdDev: number | null;
  basisChangePct: number | null;
  mappedLevel: (futuresLevel: number) => number | null;
  smoke: { rollover: boolean; nextContract: string | null; quality: "high" | "medium" | "low"; notes: string[] };
};

export type OptionStrikeRow = {
  strike: number;
  callOi: number | null;
  putOi: number | null;
  callOiChange: number | null;
  putOiChange: number | null;
  callLtp: number | null;
  putLtp: number | null;
  callDelta: number | null;
  putDelta: number | null;
  callIv: number | null;
  putIv: number | null;
  callVolume: number | null;
  putVolume: number | null;
  callInstrumentKey: string | null;
  putInstrumentKey: string | null;
  callBidQty: number | null;
  callAskQty: number | null;
  putBidQty: number | null;
  putAskQty: number | null;
};

export type OiObservation = {
  observedAt: number;
  sourceTimestamp: number | null;
  intervalSeconds: number | null;
  strike: number;
  callOi: number | null;
  putOi: number | null;
};

export type OiWindow = {
  label: string;
  windowSeconds: number;
  available: boolean;
  callChange: number | null;
  putChange: number | null;
  referenceAt: number | null;
  actualIntervalSeconds: number | null;
  note: string;
};

export type OiMetrics = {
  strike: number | null;
  currentCallOi: number | null;
  currentPutOi: number | null;
  sessionBaselineAt: number | null;
  sessionCallChange: number | null;
  sessionPutChange: number | null;
  windows: OiWindow[];
  callVelocityPerMin: number | null;
  putVelocityPerMin: number | null;
  callAccelerationPerMin2: number | null;
  putAccelerationPerMin2: number | null;
  observationIntervalSeconds: number | null;
  observationCount: number;
  note: string;
};

export type BookImbalance = {
  available: boolean;
  value: number | null;
  totalBidQty: number | null;
  totalAskQty: number | null;
  contracts: number;
  source: "futures" | "options";
  /** Which option contract the depth belongs to (options stream only). */
  optionType?: "CE" | "PE" | null;
  note: string;
};

export type InterpretationResult = {
  label: OptionsInterpretation;
  matrix: "Long Buildup" | "Short Buildup" | "Short Covering" | "Long Unwinding" | "Ambiguous" | "Insufficient Evidence";
  optionType: "CE" | "PE";
  confidence: "high" | "reduced" | "none";
  evidence: string[];
};

export type OiVelocity = {
  available: boolean;
  observationIntervalSeconds: number | null;
  windowSeconds: number;
  strike: number | null;
  callChange: number | null;
  putChange: number | null;
  callVelocityPerMin: number | null;
  putVelocityPerMin: number | null;
  note: string;
};

export type PremiumResidual = {
  available: boolean;
  optionType: "CE" | "PE";
  instrumentKey: string | null;
  underlyingChange: number | null;
  actualPremiumChange: number | null;
  predictedPremiumChange: number | null;
  residual: number | null;
  greeksSource: "chain" | "greeks-api" | "unavailable";
  components: { delta: number | null; gamma: number | null; theta: number | null; vega: number | null; ivChange: number | null; iv: number | null };
  /** Provider observation timestamp of the current and prior chain snapshots. */
  observedAt: number | null;
  previousObservedAt: number | null;
  liquidity: { spreadPct: number | null; note: string };
  note: string;
};

export type OptionsInterpretation =
  | "Probable Call Writing"
  | "Probable Call Buying"
  | "Call Short Covering"
  | "Call Long Unwinding"
  | "Probable Put Writing"
  | "Probable Put Buying"
  | "Put Short Covering"
  | "Put Long Unwinding"
  | "Mixed / Ambiguous"
  | "Insufficient Evidence";

export type OptionsIntel = {
  available: boolean;
  underlyingKey: string;
  expiry: string | null;
  availableExpiries: string[];
  expiryIsToday: boolean;
  atmStrike: number | null;
  spot: number | null;
  window: { low: number; high: number } | null;
  strikes: OptionStrikeRow[];
  relevantStrike: number | null;
  nearLevelOi: {
    callOi: number | null;
    putOi: number | null;
    callOiChange: number | null;
    putOiChange: number | null;
    pcr: number | null;
  };
  oi: OiMetrics;
  /** Rolling-window velocity summary retained for the dashboard (5m window). */
  velocity: OiWindow;
  premiumResidual: PremiumResidual;
  interpretations: { call: InterpretationResult; put: InterpretationResult; atLevel: InterpretationResult };
  optionsImbalance: BookImbalance;
  futuresImbalance: BookImbalance;
  providerTimestamp: number | null;
  observationNote: string;
  limitations: string[];
};

export type AbsorptionState = "Possible Absorption" | "Probable Absorption" | "Unconfirmed" | "Insufficient Data";

export type VolumeProfile = {
  available: boolean;
  /** Explicit methodology label: volume is estimated by allocating OHLCV across the candle range. */
  methodologyLabel: "OHLCV Estimated Volume Profile";
  source: "futures-1m-ohlcv" | "equity-1m-ohlcv" | "unavailable";
  sessionDate: string | null;
  poc: number | null;
  vah: number | null;
  val: number | null;
  vwap: number | null;
  vwapStdDev: number | null;
  hvn: { price: number; volume: number; share: number }[];
  lvn: { price: number; volume: number; share: number }[];
  bins: { price: number; volume: number }[];
  totalVolume: number | null;
  /** Completed-candle volume relative to its own session baseline (null when unavailable). */
  relativeVolume: number | null;
  absorption: AbsorptionState;
  absorptionEvidence: string;
  mappedBasis: number | null;
  allocationMethod: string;
  sessionCandles: number;
  limitations: string[];
};

export type PillarKey = "priceAction" | "options" | "volume" | "reaction";

export type ScoreComponent = {
  key: string;
  label: string;
  max: number;
  awarded: number | null;
  evidence: string;
  available: boolean;
  sourceTimestamp: number | null;
};

export type PillarScore = {
  key: PillarKey;
  label: string;
  max: number;
  awardedAvailable: number;
  maxAvailable: number;
  components: ScoreComponent[];
  coveragePct: number;
};

export type StrengthTrend = "Strengthening" | "Weakening" | "Stable" | "Insufficient Evidence";

export type ReactionClass =
  | "Approaching Support"
  | "Support Interaction"
  | "Bullish Rejection"
  | "Breakdown Pressure"
  | "Approaching Resistance"
  | "Resistance Interaction"
  | "Bearish Rejection"
  | "Breakout Pressure"
  | "Price Acceptance"
  | "Confirmed Breakout"
  | "Confirmed Breakdown"
  | "Failed Breakout"
  | "Failed Breakdown"
  | "No Confirmed Reaction";

export type LifecycleState =
  | "Candidate"
  | "Qualified"
  | "Active"
  | "Tested"
  | "Strengthening"
  | "Weakening"
  | "Broken"
  | "Role Reversed"
  | "Expired";

export type SweepAssessment = {
  status: "Probable Liquidity Sweep" | "Confirmed Rejection After Sweep" | "Unconfirmed Sweep" | "Failed Sweep / Acceptance Beyond Level" | "None";
  sweepDistanceAtr: number | null;
  penetrationAtr: number | null;
  closeInside: boolean | null;
  relativeVolume: number | null;
  evidence: string;
};

export type BreakoutAssessment = {
  state: "Potential Breakout" | "Confirmed Breakout" | "Failed Breakout" | "Breakout Retest" | "No Breakout" | "Potential Breakdown" | "Confirmed Breakdown" | "Failed Breakdown" | "Breakdown Retest";
  closeBeyond: boolean | null;
  penetrationAtr: number | null;
  relativeVolume: number | null;
  vwapAligned: boolean | null;
  profileContext: string;
  evidence: string;
  completedCandleTs: number | null;
};

export type LevelSelectionSlot = "IS" | "PS" | "IR" | "PR";

export type LevelOutput = {
  slot: LevelSelectionSlot;
  label: string;
  available: boolean;
  unavailableReason: string | null;
  side: ZoneKind;
  id: string | null;
  price: number | null;
  zoneHigh: number | null;
  zoneLow: number | null;
  timeframe: Timeframe | null;
  score: number | null;
  provisional: boolean;
  pillars: PillarScore[];
  coveragePct: number | null;
  strengthTrend: StrengthTrend;
  trendDelta: number | null;
  trendPersistence: number;
  reaction: ReactionClass;
  lifecycle: LifecycleState | null;
  touchCount: number;
  lastTestTs: number | null;
  optionsBacking: string;
  volumeConfluence: string;
  reason: string;
  components: ScoreComponent[];
  confluence: ConfluenceDetail | null;
  breakout: BreakoutAssessment | null;
  sweep: SweepAssessment | null;
  distanceAtr: number | null;
  lifecyleHistory: { ts: number; state: LifecycleState; note: string }[];
};

export type DataQualityStatus = "fresh" | "delayed" | "stale" | "missing" | "invalid" | "unavailable";

export type QualityItem = {
  key: string;
  label: string;
  status: DataQualityStatus;
  ageSeconds: number | null;
  thresholdSeconds: number | null;
  sourceTimestamp: number | null;
  note: string;
};

export type DataQuality = {
  coveragePct: number;
  confidenceLabel: "High" | "Moderate" | "Low" | "Insufficient";
  items: QualityItem[];
  priceActionQuality: number;
  optionsQuality: number;
  futuresQuality: number;
  mappingQuality: number;
  limitations: string[];
};

export type MarketClock = {
  nowIso: string;
  ist: string;
  weekday: string;
  isTradingDay: boolean;
  session: "pre-open" | "open" | "closed" | "post-close";
  marketClosed: boolean;
  mode: "live" | "historical";
  lastSessionDate: string;
  nextSessionOpen: string;
  note: string;
  providerStatus?: string | null;
};

export type IndexAlignment = {
  available: boolean;
  reason: string;
  breadth: number | null;
  weightedBullish: number | null;
  weightedBearish: number | null;
  alignment: "Bullish" | "Bearish" | "Mixed" | "Unavailable";
  constituents: { symbol: string; weight: number | null; changePct: number | null }[];
  limitations: string[];
};

export type EngineAlert = {
  id: string;
  instrumentKey: string;
  levelId: string | null;
  type: string;
  severity: "info" | "warning" | "critical";
  title: string;
  evidence: string;
  dataTimestamp: number | null;
  createdAt: string;
  dedupeKey: string;
};

export type EngineInputSource = {
  label: string;
  endpoint: string;
  sourceTimestamp: number | null;
  fetchedAt: number;
  ok: boolean;
  error: string | null;
  rows?: number | null;
};

export type EngineOutput = {
  version: "3.2";
  generatedAt: string;
  instrument: {
    instrumentKey: string;
    symbol: string;
    name: string;
    exchange: string;
    universe: "index" | "stock";
    lotSize: number | null;
  };
  mode: "live" | "historical";
  clock: MarketClock;
  spot: number | null;
  spotChangePct: number | null;
  spotTimestamp: number | null;
  fallbackPriceSource: "quote" | "last-candle-close" | "none";
  anchors: Anchors;
  basis: {
    available: boolean;
    spotLtp: number | null;
    futuresLtp: number | null;
    futuresSymbol: string | null;
    futuresExpiry: string | null;
    basis: number | null;
    basisPct: number | null;
    basisStdDev: number | null;
    quality: "high" | "medium" | "low";
    notes: string[];
    mapped: { kind: string; futuresValue: number; mappedSpotValue: number }[];
  };
  levels: LevelOutput[];
  zones: {
    id: string;
    kind: ZoneKind;
    timeframe: Timeframe;
    high: number;
    low: number;
    score: number | null;
    selection: LevelSelectionSlot | null;
    lifecycle: LifecycleState;
    touches: number;
    anchorTs: number;
    origin: "swing" | "reaction-zone";
    reactionTests: number | null;
    confluenceNotes: string[];
  }[];
  /** Confirmed BOS / CHoCH events for structural chart markers. */
  structure: StructuralEvent[];
  /** Qualified reaction zones that are not among the four primary slots. */
  secondaryZones: {
    id: string;
    kind: ZoneKind;
    high: number;
    low: number;
    timeframe: Timeframe;
    score: number | null;
    reactionTests: number | null;
  }[];
  volumeProfile: VolumeProfile;
  options: OptionsIntel;
  indexAlignment: IndexAlignment;
  quality: DataQuality;
  alerts: EngineAlert[];
  lifecycle: { id: string; label: string; side: ZoneKind; changes: { ts: string; state: LifecycleState; note: string }[] }[];
  scoreHistory: { ts: string; label: string; score: number | null; trend: StrengthTrend }[];
  diagnostics: {
    timeframeStats: {
      timeframe: Timeframe;
      candles: number;
      completedCandles: number;
      missingIntervals: number;
      duplicateTimestamps: number;
      lastTimestamp: number | null;
      invalidOhlc: number;
      firstTimestamp: number | null;
    }[];
    candidateCounts: { generated: number; qualified: number; rejected: number };
    rejectionReasons: { reason: string; count: number }[];
    atr: { m1: number | null; m5: number | null; m15: number | null; m1d: number | null };
    structureTimeframe: Timeframe;
    cycleMs: number;
    engineCycleTargetMs: number;
    computationMs: number;
    notes: string[];
    sources: EngineInputSource[];
  };
  scheduler: {
    requests: number;
    cacheHits: number;
    deduped: number;
    rateLimited: number;
    failures: number;
    lastError: string | null;
    windows: { lastSecond: number; lastMinute: number; lastThirtyMinutes: number };
  };
  noQualifiedLevel?: string | null;
};
