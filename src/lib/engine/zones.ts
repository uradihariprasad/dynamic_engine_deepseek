import { INDICATOR_CONFIG } from "@/lib/upstox/config";
import type { Candle, Swing, StructuralZone, Timeframe, ZoneTest } from "./types";
import { overlap, relativeVolume } from "./candles";

export type ZoneBuildConfig = {
  atr: number | null;
  testsLookbackBars: number;
};

/** Supply zone = [bodyTop, high]; demand zone = [low, bodyBottom]. */
export function buildZoneFromSwing(
  swing: Swing,
  candles: Candle[],
  config: ZoneBuildConfig,
): StructuralZone | null {
  const pivotCandle = candles[swing.index];
  if (!pivotCandle) return null;
  const bodyTop = Math.max(pivotCandle.open, pivotCandle.close);
  const bodyBottom = Math.min(pivotCandle.open, pivotCandle.close);
  let high: number;
  let low: number;
  if (swing.kind === "high") {
    high = pivotCandle.high;
    low = bodyTop;
  } else {
    high = bodyBottom;
    low = pivotCandle.low;
  }
  if (!(high > low)) return null;

  const bodyAtr = config.atr && config.atr > 0 ? Math.abs(pivotCandle.close - pivotCandle.open) / config.atr : null;
  const tests = collectTests(
    { high, low, kind: swing.kind === "high" ? "resistance" : "support" },
    candles,
    swing.index,
    config,
  );

  return {
    id: `zone-${swing.id}`,
    kind: swing.kind === "high" ? "resistance" : "support",
    timeframe: swing.timeframe,
    anchorTs: swing.ts,
    high,
    low,
    mid: (high + low) / 2,
    originalPrice: swing.kind === "high" ? high : low,
    displacementAtr: swing.displacementAtr,
    impulseBodyAtr: bodyAtr,
    tests,
    swingIds: [swing.id],
    clusterIds: [],
    origin: "swing",
    reaction: null,
    structuralValidity: "confirmed",
  };
}

function collectTests(
  zone: { high: number; low: number; kind: "support" | "resistance" },
  candles: Candle[],
  anchorIndex: number,
  config: ZoneBuildConfig,
): ZoneTest[] {
  if (!candles.length || config.atr === null || config.atr <= 0) return [];
  const tests: ZoneTest[] = [];
  const start = anchorIndex + 2;
  const end = Math.min(candles.length, candles.length);
  for (let i = start; i < end; i += 1) {
    const candle = candles[i];
    const intersects = overlap(candle.low, candle.high, zone.low, zone.high) > 0;
    if (!intersects) continue;
    const closeInside = candle.close <= zone.high && candle.close >= zone.low;
    const rejectionAtr =
      zone.kind === "resistance"
        ? Math.max(0, zone.high - candle.close) / config.atr
        : Math.max(0, candle.close - zone.low) / config.atr;
    const penetrationAtr =
      zone.kind === "resistance"
        ? Math.max(0, candle.high - zone.high) / config.atr
        : Math.max(0, zone.low - candle.low) / config.atr;
    tests.push({
      ts: candle.ts,
      extreme: zone.kind === "resistance" ? candle.high : candle.low,
      closeInside,
      rejectionAtr,
      penetrationAtr,
      relativeVolume: relativeVolume(candles, i, 20),
    });
  }
  return tests.slice(-config.testsLookbackBars);
}

export type CandidatesContext = {
  cmp: number;
  atr5: number | null;
  maxDistanceAtr: number;
  maxAgeBars: number;
  /** Per-zone expiry override (timeframe-specific). Takes precedence when provided. */
  ageLimitFor?: (zone: StructuralZone) => number;
};

/**
 * Candidate qualification: structure validity + ATR distance relevance + freshness +
 * integrity. Does not fabricate a level when nothing qualifies.
 */
export function qualifyZones(
  zones: StructuralZone[],
  latestCandleTs: number,
  timeframeMsByZone: (zone: StructuralZone) => number,
  ctx: CandidatesContext,
): { qualified: StructuralZone[]; rejected: { reason: string; count: number }[] } {
  const rejected = new Map<string, number>();
  const reasons = (reason: string) => rejected.set(reason, (rejected.get(reason) ?? 0) + 1);
  const qualified: StructuralZone[] = [];
  const seen = new Set<string>();

  for (const zone of zones) {
    if (!(zone.high > zone.low) || !Number.isFinite(zone.high) || !Number.isFinite(zone.low)) {
      reasons("Zone integrity failure (non-positive or non-finite range)");
      continue;
    }
    const atr = ctx.atr5;
    if (!atr || atr <= 0) {
      reasons("ATR unavailable — displacement and relevance cannot be validated");
      continue;
    }
    if (zone.displacementAtr < 0.6) {
      reasons("Insufficient ATR displacement at pivot");
      continue;
    }
    const reference = zone.kind === "support" ? zone.high : zone.low;
    const distanceAtr = Math.abs(ctx.cmp - reference) / atr;
    if (distanceAtr > ctx.maxDistanceAtr) {
      reasons(`Beyond relevance window (${distanceAtr.toFixed(2)} ATR > ${ctx.maxDistanceAtr} ATR)`);
      continue;
    }
    const ageBars = (latestCandleTs - zone.anchorTs) / Math.max(1, timeframeMsByZone(zone));
    const ageLimit = ctx.ageLimitFor ? ctx.ageLimitFor(zone) : ctx.maxAgeBars;
    if (ageBars > ageLimit) {
      reasons(`Zone expired — ${ageBars.toFixed(0)} bars old exceeds the ${ageLimit}-bar ${zone.timeframe} expiry`);
      continue;
    }
    const key = `${zone.kind}:${Math.round(zone.mid * 20) / 20}`;
    if (seen.has(key)) {
      reasons("Duplicate zone removed by qualification de-duplication");
      continue;
    }
    seen.add(key);
    qualified.push(zone);
  }

  return {
    qualified,
    rejected: [...rejected.entries()].map(([reason, count]) => ({ reason, count })),
  };
}

export type ClusterTolerance = { pct: number; atr: number };

export type ClusteredZone = {
  zone: StructuralZone;
  memberIds: string[];
  timeframes: Timeframe[];
};

/**
 * Clusters nearby structures. The dominant price-action structure stays the anchor;
 * clustered members contribute confluence flags only, so correlated structures are
 * never double-counted as independent evidence.
 */
export function clusterZones(
  zones: StructuralZone[],
  cmp: number,
  atr5: number | null,
  tolerance: ClusterTolerance,
  preferredTimeframe?: Timeframe,
): ClusteredZone[] {
  const tol = Math.max(tolerance.pct * cmp, tolerance.atr * (atr5 ?? 0));
  // The configured structural timeframe always wins the anchor, so a 15m zone can never
  // silently replace a 5m structure when the engine is set to 5m.
  const rank = (zone: StructuralZone) =>
    (preferredTimeframe && zone.timeframe === preferredTimeframe ? 100 : 0) + timeframeRank(zone.timeframe);
  const sorted = [...zones].sort((a, b) => rank(b) - rank(a) || b.displacementAtr - a.displacementAtr);
  const clusters: ClusteredZone[] = [];
  const used = new Set<string>();

  for (const zone of sorted) {
    if (used.has(zone.id)) continue;
    const members = sorted.filter((other) => {
      if (used.has(other.id)) return false;
      if (other.kind !== zone.kind) return false;
      return overlap(zone.low, zone.high, other.low, other.high) > 0 || Math.abs(zone.mid - other.mid) <= tol;
    });
    members.forEach((m) => used.add(m.id));

    // Anchor selection: configured timeframe first, then 15m > 5m > 1m, then confirmed
    // swing over reaction zone, then displacement.
    const anchor =
      [...members].sort(
        (a, b) =>
          rank(b) - rank(a) ||
          (a.structuralValidity === "confirmed" ? -1 : 0) - (b.structuralValidity === "confirmed" ? -1 : 0) ||
          b.displacementAtr - a.displacementAtr,
      )[0] ?? zone;

    // Reaction history stays independent per member and is never double counted: a candle
    // timestamp contributes at most one test to the merged zone.
    const mergedTests: ZoneTest[] = [];
    const seenTs = new Set<number>();
    for (const member of [...members].sort((a, b) => a.anchorTs - b.anchorTs)) {
      for (const test of member.tests) {
        if (seenTs.has(test.ts)) continue;
        seenTs.add(test.ts);
        mergedTests.push(test);
      }
    }
    mergedTests.sort((a, b) => a.ts - b.ts);
    const reactionMembers = members.filter((m) => m.origin === "reaction-zone" && m.reaction);
    const mergedReaction =
      anchor.reaction ??
      (reactionMembers.length
        ? reactionMembers.map((m) => m.reaction!).sort((a, b) => b.independentTests - a.independentTests)[0]
        : null);
    const timeframes = [...new Set(members.map((m) => m.timeframe))];
    clusters.push({
      zone: {
        ...anchor,
        origin: reactionMembers.length && anchor.origin !== "reaction-zone" ? anchor.origin : anchor.origin,
        reaction: mergedReaction,
        tests: mergedTests,
        clusterIds: members.map((m) => m.id),
        swingIds: [...new Set(members.flatMap((m) => m.swingIds))],
      },
      memberIds: members.map((m) => m.id),
      timeframes,
    });
  }
  return clusters;
}

export function timeframeRank(tf: Timeframe): number {
  switch (tf) {
    case "15m":
      return 3;
    case "5m":
      return 2;
    case "1m":
      return 1;
    default:
      return 0;
  }
}

/** Exposed for unit testing of timeframe-specific expiry configuration (V3.1 §7). */
export function ZONE_EXPIRY_TEST_HOOK(): Record<string, number> {
  return { ...INDICATOR_CONFIG.zoneExpiryBars } as Record<string, number>;
}
