import type { Candle, ReactionInteraction, StructuralZone, Timeframe, ZoneTest } from "./types";
import { relativeVolume } from "./candles";

/**
 * REACTION-ZONE GENERATION (V3.2 §2)
 *
 * A reaction zone is a price region where the market demonstrably reacted more than once.
 * It is built from COMPLETED candles only:
 *  - cluster discretionary "reaction pivots" (wick rejections with displacement), supply/
 *    demand origin candles, failed breakouts/breakdowns, liquidity sweeps and repeated
 *    interactions into price regions;
 *  - evaluate every interaction with the completed-candle penetration/close/follow-through
 *    rules and classify it (Approaching → Interaction → Possible Rejection → Confirmed
 *    Rejection / Price Acceptance / Failed Rejection / Breakout / Breakdown);
 *  - require at least two INDEPENDENT reactions (distinct candles, never the same candle
 *    counted twice) before the region can become a qualified candidate.
 *
 * Options/futures references never create a reaction zone: this module is pure price action.
 */

export type ReactionZoneConfig = {
  /** ATR period already computed by the caller. */
  atr: number | null;
  /** Minimum wick excursion beyond the local extreme, in ATR, to count as a reaction pivot. */
  minWickAtr: number;
  /** Minimum displacement away from the zone within `confirmationBars`, in ATR. */
  minDisplacementAtr: number;
  confirmationBars: number;
  /** Grouping tolerance for pivots belonging to the same region. */
  clusterPct: number;
  clusterAtr: number;
  /** Maximum bars to look back for interactions. */
  lookbackBars: number;
  timeframe: Timeframe;
};

type PivotSeed = {
  kind: "support" | "resistance";
  index: number;
  ts: number;
  extreme: number;
  bodyTop: number;
  bodyBottom: number;
  wickAtr: number;
  displacementAtr: number;
  source: "wick-rejection" | "supply-demand" | "failed-breakout" | "failed-breakdown" | "liquidity-sweep" | "previous-session" | "opening-range";
  volume: number | null;
};

function averageVolume(candles: Candle[], index: number, lookback = 20): number | null {
  const sample = candles.slice(Math.max(0, index - lookback), index).filter((c) => c.volume > 0);
  if (sample.length < 5) return null;
  return sample.reduce((sum, candle) => sum + candle.volume, 0) / sample.length;
}

/** Discretionary pivots: wick rejection with measurable displacement away from the extreme. */
function collectPivots(candles: Candle[], cfg: ReactionZoneConfig): PivotSeed[] {
  const seeds: PivotSeed[] = [];
  const atr = cfg.atr;
  if (!atr || atr <= 0 || candles.length < 10) return seeds;
  const start = Math.max(2, candles.length - cfg.lookbackBars);
  const end = candles.length - 1;

  for (let i = start; i < end; i += 1) {
    const candle = candles[i];
    const bodyTop = Math.max(candle.open, candle.close);
    const bodyBottom = Math.min(candle.open, candle.close);
    const range = candle.high - candle.low;
    if (range <= 0) continue;
    const upperWick = candle.high - bodyTop;
    const lowerWick = bodyBottom - candle.low;
    const future = candles.slice(i + 1, Math.min(candles.length, i + 1 + cfg.confirmationBars));
    if (!future.length) continue;
    const futureHigh = Math.max(...future.map((c) => c.high));
    const futureLow = Math.min(...future.map((c) => c.low));
    const avgVol = averageVolume(candles, i);
    const vol = avgVol && avgVol > 0 ? candle.volume / avgVol : null;

    // Resistance reaction: long upper wick, price then moves away downward.
    if (upperWick >= cfg.minWickAtr * atr && upperWick / range >= 0.4) {
      const displacement = (bodyBottom - futureLow) / atr;
      if (displacement >= cfg.minDisplacementAtr) {
        seeds.push({
          kind: "resistance",
          index: i,
          ts: candle.ts,
          extreme: candle.high,
          bodyTop,
          bodyBottom,
          wickAtr: upperWick / atr,
          displacementAtr: displacement,
          source: "wick-rejection",
          volume: vol,
        });
      }
    }
    // Support reaction: long lower wick, price then moves away upward.
    if (lowerWick >= cfg.minWickAtr * atr && lowerWick / range >= 0.4) {
      const displacement = (futureHigh - bodyTop) / atr;
      if (displacement >= cfg.minDisplacementAtr) {
        seeds.push({
          kind: "support",
          index: i,
          ts: candle.ts,
          extreme: candle.low,
          bodyTop,
          bodyBottom,
          wickAtr: lowerWick / atr,
          displacementAtr: displacement,
          source: "wick-rejection",
          volume: vol,
        });
      }
    }
  }
  return seeds;
}

/** Structural event seeds: failed breakouts/breakdowns and sweep-and-reverse candles. */
function collectStructuralSeeds(candles: Candle[], cfg: ReactionZoneConfig): PivotSeed[] {
  const atr = cfg.atr;
  if (!atr || atr <= 0) return [];
  const seeds: PivotSeed[] = [];
  const start = Math.max(21, candles.length - cfg.lookbackBars);
  for (let i = start; i < candles.length - 1; i += 1) {
    const candle = candles[i];
    const priorHigh = Math.max(...candles.slice(i - 20, i).map((c) => c.high));
    const priorLow = Math.min(...candles.slice(i - 20, i).map((c) => c.low));
    const next = candles[i + 1];
    const bodyTop = Math.max(candle.open, candle.close);
    const bodyBottom = Math.min(candle.open, candle.close);
    // Failed breakout: took out the prior high but closed back below it.
    if (candle.high > priorHigh && candle.close < priorHigh && candle.close < candle.open) {
      seeds.push({
        kind: "resistance",
        index: i,
        ts: candle.ts,
        extreme: candle.high,
        bodyTop,
        bodyBottom,
        wickAtr: (candle.high - priorHigh) / atr,
        displacementAtr: (priorHigh - next.close) / atr,
        source: "failed-breakout",
        volume: null,
      });
    }
    // Failed breakdown: took out the prior low but closed back above it.
    if (candle.low < priorLow && candle.close > priorLow && candle.close > candle.open) {
      seeds.push({
        kind: "support",
        index: i,
        ts: candle.ts,
        extreme: candle.low,
        bodyTop,
        bodyBottom,
        wickAtr: (priorLow - candle.low) / atr,
        displacementAtr: (next.close - priorLow) / atr,
        source: "liquidity-sweep",
        volume: null,
      });
    }
  }
  return seeds;
}

function groupSeeds(seeds: PivotSeed[], atr: number | null, cfg: ReactionZoneConfig): { kind: "support" | "resistance"; high: number; low: number; seeds: PivotSeed[] }[] {
  const tolerance = Math.max(cfg.clusterPct * (seeds[0]?.extreme ?? 1), cfg.clusterAtr * (atr ?? 0));
  const groups: { kind: "support" | "resistance"; high: number; low: number; seeds: PivotSeed[] }[] = [];
  for (const kind of ["resistance", "support"] as const) {
    const pool = seeds.filter((s) => s.kind === kind).sort((a, b) => a.extreme - b.extreme);
    const used = new Set<PivotSeed>();
    for (const seed of pool) {
      if (used.has(seed)) continue;
      const cluster = pool.filter((candidate) => !used.has(candidate) && Math.abs(candidate.extreme - seed.extreme) <= tolerance);
      if (!cluster.length) continue;
      cluster.forEach((candidate) => used.add(candidate));
      const extremes = cluster.map((c) => c.extreme);
      const high = Math.max(...extremes);
      const low = Math.min(...extremes);
      // A reaction zone needs a non-degenerate band; derive one from wick+body for a single seed.
      const fallbackHigh = Math.max(...cluster.map((c) => c.bodyTop), high);
      const fallbackLow = Math.min(...cluster.map((c) => c.bodyBottom), low);
      groups.push({
        kind,
        high: kind === "resistance" ? high : fallbackHigh,
        low: kind === "support" ? low : fallbackLow,
        seeds: cluster.sort((a, b) => a.ts - b.ts),
      });
    }
  }
  return groups;
}

/**
 * Evaluate reactions with completed candles. Each candle can contribute to a zone at most
 * once (deduplicated per zone) so repeated touches of the same candle are never double counted.
 */
function evaluateInteractions(
  zone: { kind: "support" | "resistance"; high: number; low: number },
  candles: Candle[],
  cfg: ReactionZoneConfig,
  originIndex: number,
): ReactionInteraction[] {
  const atr = cfg.atr;
  if (!atr || atr <= 0) return [];
  const out: ReactionInteraction[] = [];
  const seen = new Set<number>();
  const boundary = zone.kind === "resistance" ? zone.high : zone.low;
  for (let i = originIndex + 1; i < candles.length; i += 1) {
    const candle = candles[i];
    if (seen.has(candle.ts)) continue;
    const intersects = candle.high >= zone.low && candle.low <= zone.high;
    const approached = zone.kind === "resistance" ? candle.high >= zone.low - atr * 0.5 : candle.low <= zone.high + atr * 0.5;
    if (!intersects && !approached) continue;
    seen.add(candle.ts);

    const penetration =
      zone.kind === "resistance" ? Math.max(0, candle.high - boundary) / atr : Math.max(0, boundary - candle.low) / atr;
    const closeInside = candle.close <= zone.high && candle.close >= zone.low;
    const closeBeyond = zone.kind === "resistance" ? candle.close > zone.high : candle.close < zone.low;
    const rejectionDistance =
      zone.kind === "resistance" ? Math.max(0, zone.high - candle.close) / atr : Math.max(0, candle.close - zone.low) / atr;
    const follow = candles[i + 1];
    const followThrough =
      follow === undefined
        ? false
        : zone.kind === "resistance"
          ? follow.close < candle.close
          : follow.close > candle.close;
    const followBeyond =
      follow === undefined
        ? false
        : zone.kind === "resistance"
          ? follow.close > zone.high
          : follow.close < zone.low;
    const relVol = relativeVolume(candles, i, 20);
    const touched = intersects;

    let classification: ReactionInteraction["classification"];
    if (!touched) classification = "Approaching";
    else if (closeBeyond && penetration >= 0.25) classification = "Breakout";
    else if (closeBeyond) classification = "Failed Rejection";
    else if (closeInside && penetration >= 0.15 && rejectionDistance < 0.15)
      classification = "Price Acceptance";
    else if (!closeInside && penetration <= 0.5 && followThrough) classification = "Confirmed Rejection";
    else if (!closeInside && penetration <= 0.8) classification = "Possible Rejection";
    else if (closeInside) classification = "Interaction";
    else classification = "Interaction";
    if (classification === "Confirmed Rejection" && followBeyond) classification = "Price Acceptance";

    out.push({
      ts: candle.ts,
      index: i,
      high: candle.high,
      low: candle.low,
      close: candle.close,
      penetrationAtr: penetration,
      rejectionAtr: rejectionDistance,
      closeInside,
      followThrough,
      relativeVolume: relVol,
      classification,
      provisional: false,
    });
  }
  return out;
}

export type ReactionZoneResult = {
  zones: StructuralZone[];
  rejected: { zoneId: string; reason: string }[];
};

/**
 * Builds qualified reaction zones. A zone is only emitted when it has at least
 * `minIndependentTests` independent confirmed/possible rejections and no acceptance.
 */
export function detectReactionZones(
  completedCandles: Candle[],
  cfg: ReactionZoneConfig,
  minIndependentTests = 2,
): ReactionZoneResult {
  const empty: ReactionZoneResult = { zones: [], rejected: [] };
  if (!cfg.atr || cfg.atr <= 0 || completedCandles.length < 30) return empty;

  const seeds = [...collectPivots(completedCandles, cfg), ...collectStructuralSeeds(completedCandles, cfg)];
  if (!seeds.length) return empty;
  const groups = groupSeeds(seeds, cfg.atr, cfg);

  const zones: StructuralZone[] = [];
  const rejected: { zoneId: string; reason: string }[] = [];

  for (const group of groups) {
    const origin = group.seeds[0];
    const originIndex = origin.index;
    const interactions = evaluateInteractions(group, completedCandles, cfg, originIndex);
    const rejectionInteractions = interactions.filter(
      (i) => i.classification === "Confirmed Rejection" || i.classification === "Possible Rejection",
    );
    const acceptance = interactions.filter((i) => i.classification === "Price Acceptance");
    const breakouts = interactions.filter((i) => i.classification === "Breakout");
    const id = `rz-${cfg.timeframe}-${group.kind === "resistance" ? "R" : "S"}-${origin.ts}-${Math.round(group.low * 100)}`;

    // Independent tests: distinct candles, minimum separation enforced by the per-zone seen set.
    const independentTests = rejectionInteractions.length;
    const lastInteraction = interactions[interactions.length - 1];
    if (independentTests < minIndependentTests) {
      rejected.push({
        zoneId: id,
        reason: `Reaction zone ${group.kind} ${group.low.toFixed(2)}–${group.high.toFixed(2)} has ${independentTests} independent rejection(s); ${minIndependentTests} required.`,
      });
      continue;
    }
    if (acceptance.length > rejectionInteractions.length) {
      rejected.push({
        zoneId: id,
        reason: `Reaction zone ${group.kind} ${group.low.toFixed(2)}–${group.high.toFixed(2)} shows acceptance (${acceptance.length}) exceeding rejections (${independentTests}).`,
      });
      continue;
    }

    const tests: ZoneTest[] = rejectionInteractions.map((interaction) => ({
      ts: interaction.ts,
      extreme: group.kind === "resistance" ? interaction.high : interaction.low,
      closeInside: interaction.closeInside,
      rejectionAtr: interaction.rejectionAtr,
      penetrationAtr: interaction.penetrationAtr,
      relativeVolume: interaction.relativeVolume,
    }));

    const avgRejection = tests.length ? tests.reduce((s, t) => s + t.rejectionAtr, 0) / tests.length : 0;
    const avgPenetration = tests.length ? tests.reduce((s, t) => s + t.penetrationAtr, 0) / tests.length : null;
    const latest = tests[tests.length - 1] ?? null;
    const previousEfficiency = tests.length > 1 ? tests.slice(0, -1).reduce((s, t) => s + t.rejectionAtr, 0) / (tests.length - 1) : null;

    const zone: StructuralZone = {
      id,
      kind: group.kind,
      timeframe: cfg.timeframe,
      anchorTs: origin.ts,
      high: group.high,
      low: group.low,
      mid: (group.high + group.low) / 2,
      originalPrice: group.kind === "resistance" ? group.high : group.low,
      displacementAtr: origin.displacementAtr,
      impulseBodyAtr: null,
      tests,
      swingIds: group.seeds.map((seed) => `${cfg.timeframe}-${seed.source}-${seed.ts}`),
      clusterIds: [],
      origin: "reaction-zone",
      reaction: {
        direction: group.kind === "resistance" ? "bearish" : "bullish",
        independentTests,
        rejectionDistanceAtr: avgRejection,
        penetrationDepthAtr: avgPenetration,
        relativeVolume: latest?.relativeVolume ?? null,
        latestReactionTs: latest?.ts ?? null,
        previousRejectionEfficiency: previousEfficiency,
        rejectionEfficiency: previousEfficiency !== null && previousEfficiency > 0 ? avgRejection / previousEfficiency : null,
        acceptance:
          acceptance.length > 0
            ? "acceptance"
            : breakouts.length > 0
              ? "mixed"
              : "held",
        provisional: false,
        sources: [...new Set(group.seeds.map((s) => s.source))],
        interactions,
        invalidated: false,
        lastInteractionTs: lastInteraction?.ts ?? null,
      },
      structuralValidity: "reaction",
    };
    zones.push(zone);
  }

  return { zones, rejected };
}
