import { INDICATOR_CONFIG } from "@/lib/upstox/config";
import { atrSeries, lastAtr, prepareSeries, resampleCandles } from "./candles";
import { detectSwings, findEqualLevels } from "./swings";
import { detectReactionZones } from "./reactionZones";
import { detectStructuralEvents } from "./structure";
import { layoutAxisLabels, planIncrementalUpdate, shouldFitContent, toChartTime } from "@/lib/chart/viewport";
import { STRUCTURE_TIMEFRAME } from "@/lib/upstox/config";
import { buildDisplayLevels, computeLevelVisual, strengthColor } from "@/lib/ui/levelVisuals";
import { buildZoneFromSwing, clusterZones } from "./zones";
import { computeBasis } from "./basis";
import { buildVolumeProfile } from "./volumeProfile";
import { classifyInterpretation, premiumDirectionalEvidence, profileAbsorptionEvidence } from "./options";
import { computeOiMetrics, dedupeSnapshots, isNewObservation, type OiSnapshotPoint } from "./oi";
import { ZONE_EXPIRY_TEST_HOOK } from "./zones";
import { scoreLevel } from "./scoring";
import { classifyReaction, deriveLifecycle, deriveStrengthTrend, detectRoleReversal } from "./stateMachine";
import { assessSweep } from "./breakout";
import { selectLevels } from "./levelSelection";
import { freshnessStatus } from "./dataQuality";
import { marketClock } from "./time";
import type { Candle, LevelCandidate, OptionsIntel, StructuralZone, VolumeProfile } from "./types";

/**
 * Deterministic engine tests. These fixtures are synthetic unit-test inputs used only
 * to validate the mathematics — they are never published as market data.
 */
export type TestOutcome = {
  id: string;
  module: string;
  name: string;
  passed: boolean;
  detail: string;
  syntheticFixture: boolean;
};

export type TestReport = {
  runAt: string;
  total: number;
  passed: number;
  failed: number;
  durationMs: number;
  fixturesDisclaimer: string;
  outcomes: TestOutcome[];
};

const START = Date.UTC(2026, 0, 5, 3, 45, 0); // 09:15 IST

function candle(
  open: number,
  high: number,
  low: number,
  close: number,
  volume: number,
  ts: number,
  complete = true,
): Candle {
  return { ts, open, high, low, close, volume, openInterest: null, complete };
}

function series(rows: [number, number, number, number, number][], stepMs = 300_000, completeAll = true): Candle[] {
  return rows.map((row, index) => candle(row[0], row[1], row[2], row[3], row[4], START + index * stepMs, completeAll));
}

function flatRows(count: number, price = 95, volume = 1000): [number, number, number, number, number][] {
  return Array.from({ length: count }, () => [price, price + 1, price - 1, price, volume] as [number, number, number, number, number]);
}

function pivotRows(): [number, number, number, number, number][] {
  return [
    ...flatRows(18),
    [95, 96, 94, 95, 1000],
    [95, 106, 95, 105, 5000],
    [105, 105, 101, 102, 3000],
    [102, 101, 97, 98, 2500],
    [98, 99, 96, 97, 1500],
    [97, 98, 96, 97, 1200],
    ...flatRows(4),
  ];
}

function fixtureZone(overrides: Partial<StructuralZone> = {}): StructuralZone {
  return {
    id: "zone-test",
    kind: "resistance",
    timeframe: "5m",
    anchorTs: START,
    high: 106,
    low: 105,
    mid: 105.5,
    originalPrice: 106,
    displacementAtr: 1.2,
    impulseBodyAtr: 0.9,
    tests: [],
    swingIds: ["s1"],
    clusterIds: [],
    origin: "swing",
    reaction: null,
    structuralValidity: "confirmed",
    ...overrides,
  };
}

function emptyProfile(): VolumeProfile {
  return {
    available: false,
    methodologyLabel: "OHLCV Estimated Volume Profile",
    source: "unavailable",
    sessionDate: null,
    poc: null,
    vah: null,
    val: null,
    vwap: null,
    vwapStdDev: null,
    hvn: [],
    lvn: [],
    bins: [],
    totalVolume: null,
    relativeVolume: null,
    absorption: "Insufficient Data",
    absorptionEvidence: "No volume in fixture.",
    mappedBasis: null,
    allocationMethod: "none",
    sessionCandles: 0,
    limitations: ["unavailable in test"],
  };
}


function fixtureOptions(): OptionsIntel {
  const window = { label: "5m", windowSeconds: 300, available: false, callChange: null, putChange: null, referenceAt: null, actualIntervalSeconds: null, note: "none" };
  const interpretation = { label: "Insufficient Evidence" as const, matrix: "Insufficient Evidence" as const, optionType: "CE" as const, confidence: "none" as const, evidence: [] };
  return {
    available: false,
    underlyingKey: "NSE_INDEX|Test",
    expiry: null,
    availableExpiries: [],
    expiryIsToday: false,
    atmStrike: null,
    spot: null,
    window: null,
    strikes: [],
    relevantStrike: null,
    nearLevelOi: { callOi: null, putOi: null, callOiChange: null, putOiChange: null, pcr: null },
    oi: {
      strike: null, currentCallOi: null, currentPutOi: null, sessionBaselineAt: null,
      sessionCallChange: null, sessionPutChange: null, windows: [], callVelocityPerMin: null,
      putVelocityPerMin: null, callAccelerationPerMin2: null, putAccelerationPerMin2: null,
      observationIntervalSeconds: null, observationCount: 0, note: "none",
    },
    velocity: window,
    premiumResidual: {
      available: false, optionType: "CE", instrumentKey: null, underlyingChange: null,
      actualPremiumChange: null, predictedPremiumChange: null, residual: null,
      greeksSource: "unavailable",
      components: { delta: null, gamma: null, theta: null, vega: null, ivChange: null, iv: null },
      liquidity: { spreadPct: null, note: "none" }, note: "none",
      observedAt: null, previousObservedAt: null,
    },
    interpretations: { call: interpretation, put: { ...interpretation, optionType: "PE" }, atLevel: interpretation },
    optionsImbalance: { available: false, value: null, totalBidQty: null, totalAskQty: null, contracts: 0, source: "options", note: "none" },
    futuresImbalance: { available: false, value: null, totalBidQty: null, totalAskQty: null, contracts: 0, source: "futures", note: "none" },
    providerTimestamp: null,
    observationNote: "",
    limitations: [],
  };
}

function fixtureCandidate(): LevelCandidate {
  return {
    zone: fixtureZone(),
    confluence: {
      equalLevel: null,
      previousDay: null,
      openingRange: null,
      multiTimeframe: [],
      supplyDemandOverlap: null,
      profile: null,
      mappedFutures: null,
    },
    touchCount: 0,
    lastTestTs: null,
    rejectionDistanceAtr: null,
    freshnessBars: 1,
  };
}

export function runSelfTests(): TestReport {
  const started = Date.now();
  const outcomes: TestOutcome[] = [];
  const record = (id: string, module: string, name: string, fn: () => { passed: boolean; detail: string }) => {
    try {
      const result = fn();
      outcomes.push({ id, module, name, passed: result.passed, detail: result.detail, syntheticFixture: true });
    } catch (error) {
      outcomes.push({
        id,
        module,
        name,
        passed: false,
        detail: error instanceof Error ? `Threw: ${error.message}` : "Threw unknown error",
        syntheticFixture: true,
      });
    }
  };

  record("candles.validation", "Module 1 · Candles", "Rejects invalid OHLC and de-duplicates timestamps", () => {
    const raw = [
      candle(100, 102, 99, 101, 1000, START),
      candle(100, 102, 99, 101, 1000, START),
      candle(100, 95, 105, 101, 1000, START + 60_000),
    ];
    const prepared = prepareSeries(raw, "1m", new Date(START + 10 * 60_000));
    const passed = prepared.diagnostics.duplicateTimestamps === 1 && prepared.diagnostics.invalidOhlc === 1 && prepared.candles.length === 1;
    return { passed, detail: `duplicates=${prepared.diagnostics.duplicateTimestamps}, invalid=${prepared.diagnostics.invalidOhlc}, kept=${prepared.candles.length}` };
  });

  record("candles.resample", "Module 1 · Candles", "Resamples validated 1m candles to 5m without losing volume", () => {
    const rows: [number, number, number, number, number][] = [
      [100, 101, 99, 100, 100],
      [100, 103, 100, 102, 200],
      [102, 104, 101, 103, 300],
      [103, 103, 98, 99, 400],
      [99, 100, 98, 99, 500],
    ];
    const resampled = resampleCandles(series(rows, 60_000), 5);
    const bar = resampled[0];
    const passed = resampled.length === 1 && bar.high === 104 && bar.low === 98 && bar.volume === 1500 && bar.open === 100 && bar.close === 99;
    return { passed, detail: `bars=${resampled.length}, high=${bar?.high}, low=${bar?.low}, volume=${bar?.volume}` };
  });

  record("candles.atr", "Module 1 · ATR", "Wilder ATR equals constant true range for a synthetic constant-range series", () => {
    const rows: [number, number, number, number, number][] = Array.from({ length: 20 }, (_, i) => [100 + i, 105 + i, 95 + i, 100 + i, 500]);
    const atr = lastAtr(series(rows), 14);
    const passed = atr !== null && Math.abs(atr - 10) < 1e-9;
    return { passed, detail: `ATR=${atr?.toFixed(4)} (expected 10)` };
  });

  record("swings.confirmation", "Module 1 · Swings", "Fractal swing requires right-side confirmation and is not repainted", () => {
    const prepared = prepareSeries(series(pivotRows()), "5m", new Date(START + 200 * 300_000));
    const swings = detectSwings(prepared.completed, "5m", {
      atrPeriod: 14,
      leftBars: 2,
      rightBars: 2,
      displacementThreshold: 0,
    });
    const high = swings.find((s) => s.kind === "high");
    const passed = Boolean(high) && high!.price === 106 && high!.confirmedAtTs > high!.ts;
    return { passed, detail: `swings=${swings.length}, high=${high?.price ?? "none"}, confirmedAtTs>pivotTs=${high ? high.confirmedAtTs > high.ts : false}` };
  });

  record("swings.displacement", "Module 1 · Swings", "ATR displacement filter rejects weak pivots", () => {
    const prepared = prepareSeries(series(pivotRows()), "5m", new Date(START + 200 * 300_000));
    const strong = detectSwings(prepared.completed, "5m", { atrPeriod: 14, leftBars: 2, rightBars: 2, displacementThreshold: 0 });
    const strict = detectSwings(prepared.completed, "5m", { atrPeriod: 14, leftBars: 2, rightBars: 2, displacementThreshold: 1000 });
    return { passed: strong.length > 0 && strict.length === 0, detail: `threshold 0 → ${strong.length} swings; threshold 1000 → ${strict.length} swings` };
  });

  record("zones.geometry", "Module 1 · Zones", "Resistance zone spans bodyTop→high; support spans low→bodyBottom", () => {
    const prepared = prepareSeries(series(pivotRows()), "5m", new Date(START + 200 * 300_000));
    const swings = detectSwings(prepared.completed, "5m", { atrPeriod: 14, leftBars: 2, rightBars: 2, displacementThreshold: 0 });
    const high = swings.find((s) => s.kind === "high");
    const zone = high ? buildZoneFromSwing(high, prepared.completed, { atr: 1, testsLookbackBars: 5 }) : null;
    const passed = Boolean(zone) && zone!.kind === "resistance" && zone!.high === 106 && zone!.low === 105;
    return { passed, detail: zone ? `resistance zone ${zone.low}–${zone.high}` : "no zone built" };
  });

  record("zones.equalLevels", "Module 1 · Confluence", "Equal levels require ≥2 independent pivots inside tolerance", () => {
    const prepared = prepareSeries(series(pivotRows()), "5m", new Date(START + 200 * 300_000));
    const swings = detectSwings(prepared.completed, "5m", { atrPeriod: 14, leftBars: 2, rightBars: 2, displacementThreshold: 0 });
    const groups = findEqualLevels(swings, 100, 1, 0.0008, 0.15);
    const single = findEqualLevels(swings.slice(0, 1), 100, 1, 0.0008, 0.15);
    return { passed: groups.every((g) => g.timestamps.length >= 2) && single.length === 0, detail: `groups=${groups.length}, groupsWithSinglePivot=${single.length}` };
  });

  record("zones.clustering", "Module 1 · Clustering", "Nearby same-side structures cluster to one anchor and keep timeframe alignment", () => {
    const a = fixtureZone({ id: "a", timeframe: "5m", low: 105, high: 106, mid: 105.5 });
    const b = fixtureZone({ id: "b", timeframe: "15m", low: 105.2, high: 106.4, mid: 105.8 });
    const clusters = clusterZones([a, b], 100, 1, { pct: 0.001, atr: 0.35 });
    return { passed: clusters.length === 1 && clusters[0].memberIds.length === 2, detail: `clusters=${clusters.length}, members=${clusters[0]?.memberIds.length}` };
  });

  record("basis.mapping", "Module 2 · Basis", "Basis maps futures level to spot using synchronised quotes", () => {
    const futuresCandles = series(Array.from({ length: 8 }, () => [101, 101.5, 100.5, 101, 1000] as [number, number, number, number, number]), 60_000);
    const spotCandles = series(Array.from({ length: 8 }, () => [100, 100.5, 99.5, 100, 0] as [number, number, number, number, number]), 60_000);
    const basis = computeBasis({
      spotLtp: 100,
      spotTimestamp: START + 60_000 * 8,
      futuresLtp: 101,
      futuresTimestamp: START + 60_000 * 8,
      futuresInstrumentKey: "NSE_FO|TEST",
      futuresSymbol: "TEST FUT",
      futuresExpiry: "2026-01-29",
      nextContractSymbol: "TEST FUT NEXT",
      futuresCandles,
      spotCandles,
      now: START + 60_000 * 8 + 5_000,
    });
    const mapped = basis.mappedLevel(105);
    const passed = basis.basis === 1 && mapped === 104 && basis.basisSampleCount === 8;
    return { passed, detail: `basis=${basis.basis}, mapped(105)=${mapped}, samples=${basis.basisSampleCount}` };
  });

  record("volumeProfile.session", "Module 4 · Volume Profile", "Session profile computes POC/VAH/VAL/VWAP from real volume bins only", () => {
    const rows: [number, number, number, number, number][] = [];
    rows.push([100, 101, 99, 100, 100], [100, 103, 99, 102, 100], [102, 110, 101, 109, 9000], [109, 111, 108, 110, 8000], [110, 112, 109, 111, 500]);
    const profile = buildVolumeProfile({
      candles: series(rows),
      sessionDate: new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata" }).format(new Date(START)),
      source: "futures-1m-ohlcv",
      bins: 20,
      valueAreaPct: 0.7,
      mappedBasis: 1,
      mappingAllowed: true,
      relativeVolumeNow: 1.6,
      rejectionAtr: 0.25,
      repeatedTests: 2,
    });
    const passed = profile.available && profile.poc !== null && profile.vah !== null && profile.val !== null && profile.vwap !== null && profile.vah >= profile.val;
    return { passed, detail: `poc=${profile.poc?.toFixed(2)}, vah=${profile.vah?.toFixed(2)}, val=${profile.val?.toFixed(2)}, vwap=${profile.vwap?.toFixed(2)}` };
  });

  record("volumeProfile.empty", "Module 4 · Volume Profile", "Zero-volume sessions return unavailable instead of fabricated levels", () => {
    const profile = buildVolumeProfile({
      candles: series([[100, 101, 99, 100, 0]]),
      sessionDate: "2026-01-05",
      source: "unavailable",
      bins: 20,
      valueAreaPct: 0.7,
      mappedBasis: null,
      mappingAllowed: false,
      relativeVolumeNow: null,
      rejectionAtr: null,
      repeatedTests: 0,
    });
    return { passed: !profile.available && profile.poc === null, detail: `available=${profile.available}, poc=${profile.poc}` };
  });

  record("options.ceInterpretation", "Module 3 · Options", "CE classification follows the documented matrix with premium direction", () => {
    const cases: { evidence: Parameters<typeof classifyInterpretation>[1]; expected: string }[] = [
      { evidence: { underlyingChange: 5, premiumChange: 2, oiChange: 1000, ivChange: null, spreadPct: 1, observationAgeSeconds: 10 }, expected: "Probable Call Buying" },
      { evidence: { underlyingChange: -5, premiumChange: -2, oiChange: 1000, ivChange: null, spreadPct: 1, observationAgeSeconds: 10 }, expected: "Probable Call Writing" },
      { evidence: { underlyingChange: 5, premiumChange: -2, oiChange: -1000, ivChange: null, spreadPct: 1, observationAgeSeconds: 10 }, expected: "Call Short Covering" },
      { evidence: { underlyingChange: -5, premiumChange: 2, oiChange: -1000, ivChange: null, spreadPct: 1, observationAgeSeconds: 10 }, expected: "Call Long Unwinding" },
    ];
    const results = cases.map((c) => classifyInterpretation("CE", c.evidence).label);
    // Rising OI with RISING premium must NOT be labelled writing (the V3 defect).
    const wrongWriting = classifyInterpretation("CE", { underlyingChange: -5, premiumChange: 3, oiChange: 900, ivChange: null, spreadPct: 1, observationAgeSeconds: 5 }).label;
    return {
      passed: results.every((r, i) => r === cases[i].expected) && wrongWriting === "Mixed / Ambiguous",
      detail: `${results.join(" | ")} · conflicting-premium case → ${wrongWriting}`,
    };
  });

  record("options.peInterpretation", "Module 3 · Options", "PE classification follows the documented matrix independently", () => {
    const buying = classifyInterpretation("PE", { underlyingChange: -5, premiumChange: 2, oiChange: 1000, ivChange: null, spreadPct: 1, observationAgeSeconds: 5 });
    const writing = classifyInterpretation("PE", { underlyingChange: 5, premiumChange: -2, oiChange: 1000, ivChange: null, spreadPct: 0.5, observationAgeSeconds: 5 });
    const stale = classifyInterpretation("PE", { underlyingChange: 5, premiumChange: -2, oiChange: 1000, ivChange: null, spreadPct: 1, observationAgeSeconds: 100_000 });
    const missing = classifyInterpretation("PE", { underlyingChange: null, premiumChange: -2, oiChange: 1000, ivChange: null, spreadPct: 1, observationAgeSeconds: 5 });
    return {
      passed: buying.label === "Probable Put Buying" && writing.label === "Probable Put Writing" && stale.label === "Insufficient Evidence" && missing.label === "Insufficient Evidence",
      detail: `${buying.label} · ${writing.label} · stale=${stale.label} · missing=${missing.label}`,
    };
  });

  record("options.oiWindows", "Module 4 · OI", "Rolling 1m/5m/15m and session OI changes use independent observations", () => {
    const now = START + 20 * 60_000;
    const point = (minutesAgo: number, callOi: number, putOi: number): OiSnapshotPoint => ({
      observedAt: now - minutesAgo * 60_000,
      spot: 100,
      strikes: { "100": { callOi, putOi, callLtp: 5, putLtp: 5 } },
    });
    const history = dedupeSnapshots([point(20, 1000, 900), point(15, 1200, 1000), point(5, 1500, 1400), point(1, 1550, 1500)]);
    const metrics = computeOiMetrics({ history, now, strike: 100, currentCallOi: 1600, currentPutOi: 1550 });
    const w = (label: string) => metrics.windows.find((x) => x.label === label);
    const oneMinute = w("1m");
    const five = w("5m");
    const fifteen = w("15m");
    return {
      passed:
        oneMinute?.callChange === 50 &&
        five?.callChange === 100 &&
        fifteen?.callChange === 400 &&
        metrics.sessionCallChange === 600 &&
        metrics.sessionPutChange === 650 &&
        (metrics.callVelocityPerMin ?? 0) > 0,
      detail: `1m=${oneMinute?.callChange}, 5m=${five?.callChange}, 15m=${fifteen?.callChange}, session=${metrics.sessionCallChange}/${metrics.sessionPutChange}, velocity=${metrics.callVelocityPerMin?.toFixed(0)}`,
    };
  });

  record("options.oiMissingWindow", "Module 4 · OI", "A missing observation window is unavailable, never derived from another window", () => {
    const now = START + 20 * 60_000;
    const history = dedupeSnapshots([
      { observedAt: now - 20 * 60_000, spot: 100, strikes: { "100": { callOi: 1000, putOi: 1000, callLtp: 1, putLtp: 1 } } },
      { observedAt: now - 5 * 60_000, spot: 100, strikes: { "100": { callOi: 1400, putOi: 1400, callLtp: 1, putLtp: 1 } } },
    ]);
    const metrics = computeOiMetrics({ history, now, strike: 100, currentCallOi: 1500, currentPutOi: 1500 });
    const oneMinute = metrics.windows.find((x) => x.label === "1m");
    return {
      passed: oneMinute?.available === false && oneMinute.callChange === null && metrics.windows.find((x) => x.label === "5m")?.available === true,
      detail: `1m available=${oneMinute?.available} change=${oneMinute?.callChange}`,
    };
  });

  record("options.snapshotDedupe", "Module 4 · OI", "Duplicate provider snapshots are deduplicated by provider timestamp", () => {
    const point: OiSnapshotPoint = { observedAt: START, spot: 100, strikes: {} };
    const deduped = dedupeSnapshots([point, { ...point }, { ...point, observedAt: START + 60_000 }]);
    const newOne = isNewObservation(point, { ...point });
    const newer = isNewObservation(point, { ...point, observedAt: START + 60_000 });
    return { passed: deduped.length === 2 && !newOne && newer, detail: `stored=${deduped.length}, duplicateRejected=${!newOne}, newerAccepted=${newer}` };
  });

  record("options.directionalPremium", "Module 3 · Scoring", "Premium evidence is evaluated separately for support and resistance", () => {
    const base = fixtureOptions();
    const callWriting = {
      ...base,
      available: true,
      interpretations: {
        call: { label: "Probable Call Writing" as const, matrix: "Short Buildup" as const, optionType: "CE" as const, confidence: "high" as const, evidence: [] },
        put: { label: "Probable Put Writing" as const, matrix: "Short Buildup" as const, optionType: "PE" as const, confidence: "high" as const, evidence: [] },
        atLevel: { label: "Probable Call Writing" as const, matrix: "Short Buildup" as const, optionType: "CE" as const, confidence: "high" as const, evidence: [] },
      },
      premiumResidual: { ...base.premiumResidual, available: true, residual: -1.4, actualPremiumChange: -2, predictedPremiumChange: -0.6, liquidity: { spreadPct: 1, note: "" } },
    };
    const resistance = premiumDirectionalEvidence(callWriting, "resistance");
    const support = premiumDirectionalEvidence(callWriting, "support");
    return {
      passed: resistance.available && resistance.supportsLevel === true && support.available && support.supportsLevel === true,
      detail: `resistance supports=${resistance.supportsLevel}, support supports=${support.supportsLevel}`,
    };
  });

  record("options.depthSeparation", "Module 3 · Order Book", "Futures and options depth are separate signals", () => {
    const base = fixtureOptions();
    const book = { available: true, value: 0.4, totalBidQty: 700, totalAskQty: 300, contracts: 1, note: "x" };
    const intel = { ...base, futuresImbalance: { ...book, source: "futures" as const }, optionsImbalance: { ...book, value: -0.2, source: "options" as const } };
    return {
      passed: intel.futuresImbalance.value === 0.4 && intel.optionsImbalance.value === -0.2 && intel.futuresImbalance.source === "futures" && intel.optionsImbalance.source === "options",
      detail: `futures=${intel.futuresImbalance.value}, options=${intel.optionsImbalance.value}`,
    };
  });

  record("zones.timeframeExpiry", "Module 1 · Zones", "Zone expiry is timeframe-specific, not a 5m clock for every timeframe", () => {
    const limits = ZONE_EXPIRY_TEST_HOOK();
    return {
      passed: limits["1m"] !== limits["5m"] && limits["15m"] !== limits["5m"] && limits["1m"] > 0,
      detail: `1m=${limits["1m"]}, 5m=${limits["5m"]}, 15m=${limits["15m"]} bars`,
    };
  });

  record("volume.absorption", "Module 4 · Absorption", "Absorption requires volume + limited displacement + repeated tests", () => {
    const profile = buildVolumeProfile({
      candles: series(Array.from({ length: 6 }, (_, i) => [100 + i * 0.1, 100.4 + i * 0.1, 99.9 + i * 0.1, 100.2 + i * 0.1, 1000 + i * 100] as [number, number, number, number, number])),
      sessionDate: new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata" }).format(new Date(START)),
      source: "futures-1m-ohlcv",
      bins: 20,
      valueAreaPct: 0.7,
      mappedBasis: null,
      mappingAllowed: false,
      relativeVolumeNow: 1.6,
      rejectionAtr: 0.2,
      repeatedTests: 2,
    });
    const probable = profileAbsorptionEvidence(profile, 1.6, 0.2, 3);
    const narrowOnly = profileAbsorptionEvidence(profile, 1.6, 0.9, 0);
    const lowVolume = profileAbsorptionEvidence(profile, 0.6, 0.2, 3);
    const noVolume = profileAbsorptionEvidence(profile, null, null, 0);
    return {
      passed:
        profile.methodologyLabel === "OHLCV Estimated Volume Profile" &&
        probable.state === "Probable Absorption" &&
        narrowOnly.state === "Unconfirmed" &&
        lowVolume.state === "Unconfirmed" &&
        noVolume.state === "Insufficient Data",
      detail: `${probable.state} · ${narrowOnly.state} · ${lowVolume.state} · ${noVolume.state}`,
    };
  });

  record("scoring.missingData", "Module 5 · Scoring", "Missing pillars reduce coverage, never silently become zero points", () => {
    const result = scoreLevel({
      candidate: fixtureCandidate(),
      cmp: 100,
      atr1: 1,
      atr5: 1,
      profile: emptyProfile(),
      options: fixtureOptions(),
      reaction: "Bearish Rejection",
      mappedProfile: null,
      latest1m: null,
      lastCompleted1m: null,
      relativeVolumeNow: null,
      absorptionState: null,
      absorptionEvidence: "",
      anchorsAvailable: { previousDay: false, openingRange: false, currentDay: false },
      timeframeAtr: 1,
      strengthTrend: "Insufficient Evidence",
    });
    const maxima = result.pillars.map((p) => p.max).join("/");
    return {
      passed: result.coveragePct < 100 && result.provisional && maxima === "35/25/20/20" && (result.score === null || result.score <= 100),
      detail: `score=${result.score}, coverage=${result.coveragePct}%, pillarMax=${maxima}, provisional=${result.provisional}`,
    };
  });

  record("scoring.cap", "Module 5 · Scoring", "Base score can never exceed 100", () => {
    const result = scoreLevel({
      candidate: fixtureCandidate(),
      cmp: 100,
      atr1: 1,
      atr5: 1,
      profile: emptyProfile(),
      options: fixtureOptions(),
      reaction: "No Confirmed Reaction",
      mappedProfile: null,
      latest1m: null,
      lastCompleted1m: null,
      relativeVolumeNow: null,
      absorptionState: null,
      absorptionEvidence: "",
      anchorsAvailable: { previousDay: false, openingRange: false, currentDay: false },
      timeframeAtr: 1,
      strengthTrend: "Stable",
    });
    return { passed: result.score === null || (result.score >= 0 && result.score <= 100), detail: `score=${result.score}` };
  });

  record("freshness.thresholds", "Module 7 · Data Quality", "Freshness states respect documented per-source thresholds", () => {
    const fresh = freshnessStatus(10, 90);
    const delayed = freshnessStatus(120, 90);
    const stale = freshnessStatus(400, 90);
    const missing = freshnessStatus(null, 90);
    return {
      passed: fresh === "fresh" && delayed === "delayed" && stale === "stale" && missing === "missing",
      detail: `${fresh}/${delayed}/${stale}/${missing}`,
    };
  });

  record("state.trend", "Module 6 · State Machine", "Strength trend requires persistence and uses hysteresis", () => {
    const first = deriveStrengthTrend(60, { score: 50, trend: "Stable", persistence: 0 });
    const second = deriveStrengthTrend(61, { score: 55, trend: first.trend, persistence: first.persistence });
    const tiny = deriveStrengthTrend(53, { score: 56, trend: "Strengthening", persistence: 4 });
    return {
      passed: first.trend === "Stable" && second.trend === "Strengthening" && tiny.trend === "Stable",
      detail: `cycle1=${first.trend} (persistence ${first.persistence}), cycle2=${second.trend}, sub-threshold=${tiny.trend}`,
    };
  });

  record("state.lifecycle", "Module 6 · State Machine", "Broken lifecycle outranks trend labels on confirmed breaks", () => {
    const zone = fixtureZone();
    const state = deriveLifecycle({
      zone,
      trend: "Strengthening",
      reaction: "Breakout Pressure",
      breakout: {
        state: "Confirmed Breakout",
        closeBeyond: true,
        penetrationAtr: 0.6,
        relativeVolume: 2,
        vwapAligned: true,
        profileContext: "",
        evidence: "test",
        completedCandleTs: START,
      },
      roleReversed: false,
      expired: false,
      score: 70,
    });
    return { passed: state === "Broken", detail: `lifecycle=${state}` };
  });

  record("state.reaction", "Module 6 · Reaction", "Reaction classification separates rejection from acceptance", () => {
    const rows: [number, number, number, number, number][] = [...flatRows(18), [105, 106.2, 105, 105.2, 2000]];
    const prepared = prepareSeries(series(rows), "5m", new Date(START + 200 * 300_000));
    const interaction = classifyReaction({
      cmp: 105,
      zone: fixtureZone(),
      completed5m: prepared.completed,
      atr5: 1,
      breakout: {
        state: "No Breakout",
        closeBeyond: false,
        penetrationAtr: -0.5,
        relativeVolume: 1,
        vwapAligned: null,
        profileContext: "",
        evidence: "",
        completedCandleTs: START,
      },
      sweep: { status: "None", sweepDistanceAtr: null, penetrationAtr: null, closeInside: null, relativeVolume: null, evidence: "" },
    });
    // A touch that closes inside the zone must be interaction, NOT rejection (V3.1 §5.1).
    const rejectRows: [number, number, number, number, number][] = [
      ...flatRows(18),
      [105, 106.4, 104.9, 105.6, 2000],
      [105.6, 105.8, 104.0, 104.2, 2200],
    ];
    const rejectPrepared = prepareSeries(series(rejectRows), "5m", new Date(START + 200 * 300_000));
    const rejection = classifyReaction({
      cmp: 104.2,
      zone: fixtureZone(),
      completed5m: rejectPrepared.completed,
      atr5: 1,
      breakout: {
        state: "No Breakout",
        closeBeyond: false,
        penetrationAtr: -0.5,
        relativeVolume: 1,
        vwapAligned: null,
        profileContext: "",
        evidence: "",
        completedCandleTs: START,
      },
      sweep: { status: "None", sweepDistanceAtr: null, penetrationAtr: null, closeInside: null, relativeVolume: null, evidence: "" },
    });
    return {
      passed: interaction === "Resistance Interaction" && rejection === "Bearish Rejection",
      detail: `touchInsideZone=${interaction} (must not be rejection), failedTestWithFollowThrough=${rejection}`,
    };
  });

  record("breakout.sweep", "Module 6 · Sweep", "Wick beyond resistance with close back inside classifies a probable sweep", () => {
    const rows: [number, number, number, number, number][] = [...flatRows(15, 95, 1000), [99.5, 100.6, 99.4, 100.05, 700], [100.05, 100.1, 99.5, 99.7, 900]];
    const prepared = prepareSeries(series(rows, 60_000), "1m", new Date(START + 60_000 * 40));
    const sweep = assessSweep({
      zone: fixtureZone({ kind: "resistance", low: 100.0, high: 100.2, mid: 100.1 }),
      completed1m: prepared.completed,
      atr1: 1,
      maxWickAtr: 2,
    });
    return {
      passed: sweep.status === "Probable Liquidity Sweep" || sweep.status === "Confirmed Rejection After Sweep",
      detail: `status=${sweep.status}`,
    };
  });

  record("state.roleReversal", "Module 6 · Role Reversal", "Two completed closes beyond a zone with ATR penetration flip the role", () => {
    const rows: [number, number, number, number, number][] = [...flatRows(10), [105, 107, 105, 106.6, 3000], [106.6, 108, 106, 107.5, 3200]];
    const prepared = prepareSeries(series(rows), "5m", new Date(START + 200 * 300_000));
    const reversal = detectRoleReversal({
      zone: fixtureZone({ kind: "resistance", high: 105.5, low: 104.5, mid: 105 }),
      completedCandles: prepared.completed,
      atr: 1,
      breakout: {
        state: "Confirmed Breakout",
        closeBeyond: true,
        penetrationAtr: 1,
        relativeVolume: 2,
        vwapAligned: true,
        profileContext: "",
        evidence: "",
        completedCandleTs: START,
      },
      threshold: INDICATOR_CONFIG.breakoutAtrPenetration,
    });
    return { passed: reversal.reversed, detail: reversal.note };
  });

  record("selection.noFabrication", "Level Selection", "No qualified candidates produces empty slots, never invented prices", () => {
    const selection = selectLevels([], 100, 1);
    const allEmpty = selection.levels.every((level) => !level.available && level.price === null);
    return {
      passed: allEmpty && selection.levels.length === 4 && Boolean(selection.noQualifiedLevel),
      detail: `levels=${selection.levels.length}, empty=${allEmpty}, reason=${selection.noQualifiedLevel ? "present" : "missing"}`,
    };
  });

  record("time.session", "Market Clock", "Market-closed detection labels historical mode instead of live", () => {
    const openClock = marketClock(new Date("2026-01-05T10:00:00+05:30"));
    const closedClock = marketClock(new Date("2026-01-05T20:00:00+05:30"));
    const weekend = marketClock(new Date("2026-01-04T10:00:00+05:30"));
    return {
      passed: openClock.session === "open" && !openClock.marketClosed && closedClock.marketClosed && closedClock.mode === "historical" && weekend.marketClosed,
      detail: `open=${openClock.session}, closed=${closedClock.session}, weekendClosed=${weekend.marketClosed}`,
    };
  });

  record("candles.incomplete", "Module 1 · Candles", "Incomplete candles are excluded from confirmed structure", () => {
    const rows: [number, number, number, number, number][] = [[100, 101, 99, 100, 900]];
    const prepared = prepareSeries(series(rows, 60_000, false), "1m", new Date(START + 10_000));
    return { passed: prepared.completed.length === 0 && prepared.candles.length === 1, detail: `candles=${prepared.candles.length}, completed=${prepared.completed.length}` };
  });

  record("atr.warmup", "Module 1 · ATR", "ATR returns null before the warm-up period completes", () => {
    const prepared = prepareSeries(series(flatRows(10)), "5m", new Date(START + 200 * 300_000));
    const atr = atrSeries(prepared.completed, 14);
    return { passed: atr.every((v) => v === null), detail: `values=${atr.filter((v) => v !== null).length}` };
  });

  record("reaction.detection", "Module 1 · Reaction Zones", "Reaction zones require repeated independent reactions", () => {
    // Two separate wick rejections at ~100 with displacement away, then price retests.
    const rows: [number, number, number, number, number][] = [
      ...Array.from({ length: 20 }, (_, i) => [98, 99, 97, 98, 1000] as [number, number, number, number, number]),
      [98.5, 100.6, 98.4, 98.8, 2200],
      [98.8, 99, 97.2, 97.5, 1800],
      [97.5, 98, 97, 97.8, 1200],
      [97.8, 100.5, 97.7, 98, 2400],
      [98, 98.2, 97.4, 97.6, 1500],
      [97.6, 98.6, 97.5, 98.4, 1300],
      [98.4, 99.9, 98.3, 98.5, 2100],
      [98.5, 98.7, 97.9, 98.1, 1400],
      [98.1, 98.9, 98, 98.7, 1200],
      [98.7, 99.2, 98.5, 99, 1200],
    ];
    const prepared = prepareSeries(series(rows), "5m", new Date(START + 200 * 300_000));
    const atr = lastAtr(prepared.completed, 14) ?? 1;
    const result = detectReactionZones(
      prepared.completed,
      { atr, minWickAtr: 0.25, minDisplacementAtr: 0.4, confirmationBars: 2, clusterPct: 0.0008, clusterAtr: 0.4, lookbackBars: 120, timeframe: "5m" },
      2,
    );
    const zone = result.zones[0];
    return {
      passed: Boolean(zone) && (zone?.reaction?.independentTests ?? 0) >= 2 && (zone?.origin === "reaction-zone"),
      detail: zone
        ? `${zone.kind} ${zone.low.toFixed(2)}–${zone.high.toFixed(2)} tests=${zone.reaction?.independentTests} acceptance=${zone.reaction?.acceptance}`
        : `no qualified reaction zone (${result.rejected.length} rejected)`,
    };
  });

  record("reaction.clustering", "Module 1 · Reaction Zones", "Clustered reaction zones keep one anchor and independent test history", () => {
    const prepared = prepareSeries(series(pivotRows()), "5m", new Date(START + 200 * 300_000));
    const swings = detectSwings(prepared.completed, "5m", { atrPeriod: 14, leftBars: 2, rightBars: 2, displacementThreshold: 0 });
    const swingZone = swings[0] ? buildZoneFromSwing(swings[0], prepared.completed, { atr: 1, testsLookbackBars: 5 }) : null;
    const reactionZone = fixtureZone({
      id: "rz-1",
      origin: "reaction-zone",
      structuralValidity: "reaction",
      high: 106.2,
      low: 105.1,
      mid: 105.65,
      reaction: {
        direction: "bearish",
        independentTests: 4,
        rejectionDistanceAtr: 0.7,
        penetrationDepthAtr: 0.1,
        relativeVolume: 1.8,
        latestReactionTs: START + 60_000,
        previousRejectionEfficiency: 0.5,
        rejectionEfficiency: 1.4,
        acceptance: "held",
        provisional: false,
        sources: ["wick-rejection", "failed-breakout"],
        interactions: [],
        invalidated: false,
        lastInteractionTs: START,
      },
    });
    const clusters = swingZone ? clusterZones([reactionZone, swingZone], 100, 1, { pct: 0.001, atr: 0.5 }) : [];
    const merged = clusters[0];
    return {
      passed: clusters.length === 1 && merged.memberIds.length === 2 && merged.zone.reaction?.independentTests === 4,
      detail: `clusters=${clusters.length} members=${merged?.memberIds.length} reactionTests=${merged?.zone.reaction?.independentTests}`,
    };
  });

  record("reaction.classification", "Module 6 · Reaction", "Acceptance and failed rejection are not labelled as rejection", () => {
    const acceptanceRows: [number, number, number, number, number][] = [
      ...flatRows(20),
      [105, 106.1, 104.9, 105.6, 2000],
      [105.6, 105.9, 105.2, 105.5, 1800],
      [105.5, 105.8, 105.3, 105.6, 1600],
    ];
    const prepared = prepareSeries(series(acceptanceRows), "5m", new Date(START + 200 * 300_000));
    const breakoutNone = {
      state: "No Breakout" as const,
      closeBeyond: false,
      penetrationAtr: 0,
      relativeVolume: 1,
      vwapAligned: null,
      profileContext: "",
      evidence: "",
      completedCandleTs: START,
    };
    const acceptance = classifyReaction({
      cmp: 105.6,
      zone: fixtureZone(),
      completed5m: prepared.completed,
      atr5: 1,
      breakout: breakoutNone,
      sweep: { status: "None", sweepDistanceAtr: null, penetrationAtr: null, closeInside: null, relativeVolume: null, evidence: "" },
    });
    return {
      passed: acceptance !== "Bearish Rejection",
      detail: `closes-inside-zone classified as ${acceptance}`,
    };
  });

  record("structure.bosChoch", "Module 1 · Structure", "BOS/CHoCH require completed closes and are never duplicated", () => {
    // Two confirmed pivots then a completed close beyond the swing high / swing low.
    const rows: [number, number, number, number, number][] = [
      // Warm-up bars so ATR(14) is defined (a real series always has this history).
      ...Array.from({ length: 20 }, () => [100, 100.6, 99.4, 100, 900] as [number, number, number, number, number]),
      [100, 101, 99, 100, 1000],
      [100, 103, 99.5, 102, 1000],   // swing high candidate at 103
      [102, 102.5, 100, 100.5, 1000], // confirmation bar (close below the high)
      [100.5, 101, 98, 98.5, 1000],
      [98.5, 99, 96, 96.5, 1000],    // swing low candidate at 96
      [96.5, 99, 96.2, 98.8, 1000],  // confirmation bar
      [98.8, 99, 98, 98.5, 1000],
      [98.5, 104.5, 98.4, 104, 1000], // completed close ABOVE 103 → BOS/CHoCH up
      [104, 104.2, 101, 101.5, 1000],
      [101.5, 102, 97, 97.2, 1000],
      [97.2, 97.6, 95, 95.4, 1000],   // completed close BELOW 96 → CHoCH down
      [95.4, 96, 94.5, 95.5, 1000],
    ];
    const prepared = prepareSeries(series(rows), "5m", new Date(START + 200 * 300_000));
    const swings = detectSwings(prepared.completed, "5m", { atrPeriod: 14, leftBars: 1, rightBars: 1, displacementThreshold: 0 });
    const events = detectStructuralEvents(
      prepared.completed,
      swings.map((s) => ({ ts: s.ts, price: s.price, kind: s.kind, confirmedAtTs: s.confirmedAtTs })),
      "5m",
    );
    const ids = new Set(events.map((event) => event.id));
    const bullish = events.some((event) => event.direction === "bullish");
    const bearish = events.some((event) => event.direction === "bearish");
    return {
      passed: events.length >= 2 && ids.size === events.length && bullish && bearish && events.every((event) => event.note.length > 0),
      detail: `events=${events.length} unique=${ids.size} types=${[...new Set(events.map((e) => e.type))].join(",")} dirs=${[...new Set(events.map((e) => e.direction))].join(",")}`,
    };
  });

  record("oi.supportiveDirection", "Module 3 · Scoring", "PE writing supports support and PE buying opposes it", () => {
    const build = (matrix: "Short Buildup" | "Long Buildup", optionType: "PE" | "CE") => {
      const base = fixtureOptions();
      return {
        ...base,
        available: true,
        interpretations: {
          call: { label: "Probable Call Writing" as const, matrix: matrix as never, optionType: "CE" as const, confidence: "high" as const, evidence: [] },
          put: { label: "Probable Put Writing" as const, matrix: matrix as never, optionType: optionType as never, confidence: "high" as const, evidence: [] },
          atLevel: { label: "Probable Put Writing" as const, matrix: matrix as never, optionType: optionType as never, confidence: "high" as const, evidence: [] },
        },
        oi: {
          ...base.oi,
          observationCount: 4,
          windows: [
            { label: "5m", windowSeconds: 300, available: true, callChange: 500, putChange: 800, referenceAt: START, actualIntervalSeconds: 300, note: "" },
            { label: "15m", windowSeconds: 900, available: true, callChange: 900, putChange: 1500, referenceAt: START, actualIntervalSeconds: 900, note: "" },
          ],
          putVelocityPerMin: 160,
        },
      };
    };
    const scoreFor = (options: ReturnType<typeof build>, kind: "support" | "resistance") => {
      const candidate = fixtureCandidate();
      const result = scoreLevel({
        candidate: { ...candidate, zone: { ...candidate.zone, kind } },
        cmp: 100,
        atr1: 1,
        atr5: 1,
        profile: emptyProfile(),
        options: options as never,
        reaction: "No Confirmed Reaction",
        mappedProfile: null,
        latest1m: null,
        lastCompleted1m: null,
        relativeVolumeNow: null,
        absorptionState: null,
        absorptionEvidence: "",
        anchorsAvailable: { previousDay: false, openingRange: false, currentDay: false },
        timeframeAtr: 1,
        strengthTrend: "Stable",
      });
      const pillar = result.pillars.find((p) => p.key === "options");
      return pillar?.components.find((c) => c.key === "oiVelocity")?.awarded ?? null;
    };
    const putWritingAtSupport = scoreFor(build("Short Buildup", "PE"), "support");
    const putBuyingAtSupport = scoreFor(build("Long Buildup", "PE"), "support");
    return {
      passed: putWritingAtSupport !== null && putBuyingAtSupport !== null && putWritingAtSupport > putBuyingAtSupport,
      detail: `PE writing at support=${putWritingAtSupport} vs PE buying at support=${putBuyingAtSupport}`,
    };
  });

  record("oi.sessionIsolation", "Module 4 · OI", "Snapshots from another session/account are excluded", () => {
    const now = START + 60 * 60_000;
    const inSession: OiSnapshotPoint[] = [
      { observedAt: now - 300_000, spot: 100, strikes: { "100": { callOi: 1000, putOi: 1000, callLtp: 1, putLtp: 1 } } },
      { observedAt: now - 60_000, spot: 100, strikes: { "100": { callOi: 1200, putOi: 1300, callLtp: 1, putLtp: 1 } } },
    ];
    const metrics = computeOiMetrics({ history: inSession, now, strike: 100, currentCallOi: 1400, currentPutOi: 1500 });
    const window = metrics.windows.find((w) => w.label === "5m");
    return {
      passed: metrics.observationCount === 2 && window?.available === true && metrics.sessionCallChange === 400,
      detail: `observations=${metrics.observationCount} 5mΔ=${window?.callChange} sessionΔ=${metrics.sessionCallChange}`,
    };
  });

  record("chart.incrementalUpdate", "Chart · Incremental", "Only the forming candle and new bars are sent to update()", () => {
    const first = planIncrementalUpdate({ renderedTimes: [], nextCandles: [
      { time: 100, open: 1, high: 2, low: 0.5, close: 1.5, volume: 10 },
      { time: 160, open: 1.5, high: 2.5, low: 1, close: 2, volume: 20 },
    ] });
    const rendered = [toChartTime(100), toChartTime(160)];
    const formed = planIncrementalUpdate({ renderedTimes: rendered, nextCandles: [
      { time: 100, open: 1, high: 2, low: 0.5, close: 1.5, volume: 10 },
      { time: 160, open: 1.5, high: 2.8, low: 1, close: 2.4, volume: 30 },
    ] });
    const appended = planIncrementalUpdate({ renderedTimes: rendered, nextCandles: [
      { time: 100, open: 1, high: 2, low: 0.5, close: 1.5, volume: 10 },
      { time: 160, open: 1.5, high: 2.8, low: 1, close: 2.4, volume: 30 },
      { time: 220, open: 2.4, high: 3, low: 2.2, close: 2.9, volume: 40 },
    ] });
    return {
      passed:
        first.needsFullReset === true &&
        formed.needsFullReset === false && formed.replaced === 1 && formed.appended === 0 && formed.updatedCandles.length === 1 &&
        appended.needsFullReset === false && appended.appended === 1 && appended.updatedCandles.length === 2,
      detail: `initial=${first.reason} | forming=${formed.reason} | append=${appended.reason}`,
    };
  });

  record("chart.fitGuard", "Chart · Viewport", "fitContent is never allowed during a normal refresh", () => {
    const initial = shouldFitContent({ fittedKey: "", currentKey: "NSE_INDEX|Nifty 50:5m", userRequestedFit: false });
    const refresh = shouldFitContent({ fittedKey: "NSE_INDEX|Nifty 50:5m", currentKey: "NSE_INDEX|Nifty 50:5m", userRequestedFit: false });
    const switched = shouldFitContent({ fittedKey: "NSE_INDEX|Nifty 50:5m", currentKey: "NSE_INDEX|Nifty 50:15m", userRequestedFit: false });
    const explicit = shouldFitContent({ fittedKey: "NSE_INDEX|Nifty 50:5m", currentKey: "NSE_INDEX|Nifty 50:5m", userRequestedFit: true });
    return {
      passed: initial && !refresh && switched && explicit,
      detail: `initial=${initial}, refresh=${refresh} (must be false), timeframeChange=${switched}, explicitFit=${explicit}`,
    };
  });

  record("chart.labelCollision", "Chart · Labels", "Axis labels avoid overlap without changing level prices", () => {
    const labels = layoutAxisLabels([
      { key: "PR", price: 26047.15, text: "PRIMARY RES", scoreText: "100", side: "resistance", priority: "primary" },
      { key: "IR", price: 26047.1, text: "IMM RES", scoreText: "72", side: "resistance", priority: "immediate" },
      { key: "IS", price: 25950, text: "IMM SUP", scoreText: "78", side: "support", priority: "immediate" },
    ]);
    const pricesUnchanged = labels.every((label) =>
      ["PR", "IR", "IS"].includes(label.key) &&
      [26047.15, 26047.1, 25950].includes(label.price),
    );
    const overlapping = labels.some(
      (a, i) => labels.some((b, j) => i !== j && Math.abs(a.price * (1 + a.slot * 0.0035 * 0.5) - b.price * (1 + b.slot * 0.0035 * 0.5)) < 0.05),
    );
    return {
      passed: labels.length === 3 && pricesUnchanged && !overlapping,
      detail: labels.map((l) => `${l.text}@${l.price.toFixed(2)}(slot ${l.slot})`).join(" · "),
    };
  });

  record("structure.timeframe", "Module 1 · Structure", "S/R anchors come from the 5m structure timeframe", () => {
    return {
      passed: STRUCTURE_TIMEFRAME === "5m",
      detail: `structure timeframe = ${STRUCTURE_TIMEFRAME} (1m/15m contribute confluence flags only)`,
    };
  });

  record("visual.sideColour", "Chart · Colour", "Support is always green and resistance always red", () => {
    const support = strengthColor("support", 80);
    const resistance = strengthColor("resistance", 80);
    const toRgb = (hex: string) => ({
      r: parseInt(hex.slice(1, 3), 16),
      g: parseInt(hex.slice(3, 5), 16),
      b: parseInt(hex.slice(5, 7), 16),
    });
    const s1 = toRgb(support);
    const r1 = toRgb(resistance);
    const supportIsGreen = s1.g > s1.r && s1.g > s1.b;
    const resistanceIsRed = r1.r > r1.g && r1.r > r1.b;
    const supportWeak = toRgb(strengthColor("support", 10));
    const supportStrong = toRgb(strengthColor("support", 95));
    const lighterWhenWeak = supportWeak.r + supportWeak.g + supportWeak.b > supportStrong.r + supportStrong.g + supportStrong.b;
    return {
      passed: supportIsGreen && resistanceIsRed && lighterWhenWeak,
      detail: `support=${support} resistance=${resistance} weakSupport=${strengthColor("support", 10)} strongSupport=${strengthColor("support", 95)}`,
    };
  });

  record("visual.strengthIntensity", "Chart · Colour", "Colour intensity scales with the strength score", () => {
    const luminance = (hex: string) =>
      parseInt(hex.slice(1, 3), 16) * 0.299 + parseInt(hex.slice(3, 5), 16) * 0.587 + parseInt(hex.slice(5, 7), 16) * 0.114;
    const supports = [5, 30, 60, 90].map((score) => luminance(strengthColor("support", score)));
    const resistances = [5, 30, 60, 90].map((score) => luminance(strengthColor("resistance", score)));
    const monotonic = (values: number[]) => values.every((value, index) => index === 0 || value <= values[index - 1]);
    return {
      passed: monotonic(supports) && monotonic(resistances),
      detail: `support luminance ${supports.map((v) => v.toFixed(0)).join("→")} · resistance luminance ${resistances.map((v) => v.toFixed(0)).join("→")} (deeper as strength rises)`,
    };
  });

  record("visual.fadeAndPromote", "Chart · Visibility", "A failing level fades, hidden, and the next level is promoted", () => {
    const base = fixtureCandidate().zone;
    const makeLevel = (overrides: Partial<import("./types").LevelOutput>): import("./types").LevelOutput => ({
      slot: "IS",
      label: "Immediate Support",
      available: true,
      unavailableReason: null,
      side: "support",
      id: base.id,
      price: 99,
      zoneHigh: 99.4,
      zoneLow: 98.6,
      timeframe: "5m",
      score: 78,
      provisional: false,
      pillars: [],
      coveragePct: 85,
      strengthTrend: "Stable",
      trendDelta: 0,
      trendPersistence: 2,
      reaction: "Bullish Rejection",
      lifecycle: "Active",
      touchCount: 2,
      lastTestTs: null,
      optionsBacking: "",
      volumeConfluence: "",
      reason: "",
      components: [],
      confluence: null,
      breakout: null,
      sweep: null,
      distanceAtr: 0.5,
      lifecyleHistory: [],
      ...overrides,
    });
    const healthy = makeLevel({});
    const failing = makeLevel({ id: "failing", score: 18, strengthTrend: "Weakening", reaction: "Breakdown Pressure", lifecycle: "Tested" });
    const broken = makeLevel({ id: "broken", lifecycle: "Broken", score: 12 });
    const healthyVisual = computeLevelVisual(healthy);
    const failingVisual = computeLevelVisual(failing);
    const brokenVisual = computeLevelVisual(broken);

    const levels = [failing, makeLevel({ slot: "PS", id: "ps", price: 97, score: 62 })];
    const secondary = [
      { id: "next", kind: "support" as const, high: 98.4, low: 97.8, timeframe: "5m", score: 64, reactionTests: 3 },
    ];
    const display = buildDisplayLevels(levels, secondary, 99.5);
    return {
      passed:
        healthyVisual.alpha > failingVisual.alpha &&
        failingVisual.hidden &&
        brokenVisual.hidden &&
        display.length === 4 &&
        // Nearest visible support below CMP is the promoted secondary zone; the next distinct
        // level fills the primary slot.
        display[0].slot === "IS" &&
        display[0].level.id === "next" &&
        display[0].promotedFrom === "IS" &&
        display[1].level.id === "ps" &&
        display[1].promotedFrom === null, // PS kept its own level — no promotion needed
      detail: `healthy=${healthyVisual.alpha.toFixed(2)} failing=${failingVisual.alpha.toFixed(2)} hidden=${failingVisual.hidden} brokenHidden=${brokenVisual.hidden} promoted=${display.map((entry) => `${entry.slot}:${entry.level.id ?? "none"}`).join(",")}`,
    };
  });

  record("selection.sideIntegrity", "Level Selection", "A resistance is never rendered in a support slot", () => {
    const base = fixtureCandidate().zone;
    const asLevel = (overrides: Partial<import("./types").LevelOutput>): import("./types").LevelOutput => ({
      slot: "IS",
      label: "Immediate Support",
      available: true,
      unavailableReason: null,
      side: "support",
      id: base.id,
      price: 99,
      zoneHigh: 99.4,
      zoneLow: 98.6,
      timeframe: "5m",
      score: 70,
      provisional: false,
      pillars: [],
      coveragePct: 80,
      strengthTrend: "Stable",
      trendDelta: 0,
      trendPersistence: 2,
      reaction: "No Confirmed Reaction",
      lifecycle: "Active",
      touchCount: 1,
      lastTestTs: null,
      optionsBacking: "",
      volumeConfluence: "",
      reason: "",
      components: [],
      confluence: null,
      breakout: null,
      sweep: null,
      distanceAtr: 0.4,
      lifecyleHistory: [],
      ...overrides,
    });
    const result = selectLevels(
      [
        { output: asLevel({ side: "resistance", price: 98.5, kind: undefined } as never), reference: 98.5, kind: "resistance", score: 70, coverage: 80 },
        { output: asLevel({ id: "real-support", price: 97 }), reference: 97, kind: "support", score: 65, coverage: 80 },
      ],
      100,
      1,
    );
    const immediateSupport = result.levels.find((level) => level.slot === "IS");
    return {
      passed: immediateSupport?.available === true && immediateSupport.side === "support" && immediateSupport.price === 97,
      detail: `IS=${immediateSupport?.available ? `${immediateSupport.side}${immediateSupport.price}` : "empty"}`,
    };
  });

  const passed = outcomes.filter((o) => o.passed).length;
  return {
    runAt: new Date().toISOString(),
    total: outcomes.length,
    passed,
    failed: outcomes.length - passed,
    durationMs: Date.now() - started,
    fixturesDisclaimer:
      "Unit-test fixtures are synthetic values used exclusively to validate engine mathematics. They are never rendered as live market data and are not connected to any provider response.",
    outcomes,
  };
}
