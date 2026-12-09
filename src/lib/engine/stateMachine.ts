import type {
  BreakoutAssessment,
  Candle,
  LifecycleState,
  ReactionClass,
  StrengthTrend,
  StructuralZone,
  SweepAssessment,
} from "./types";
import { INDICATOR_CONFIG } from "@/lib/upstox/config";

export type PriorLevelState = { score: number | null; trend: StrengthTrend; persistence: number };

export type TrendResult = { trend: StrengthTrend; delta: number | null; persistence: number; note: string };

/**
 * Strength and strength trend are separate outputs. A ±4 point move must persist for
 * at least two valid cycles before it becomes the published trend (hysteresis).
 */
export function deriveStrengthTrend(
  score: number | null,
  prior: PriorLevelState | null,
  cfg = { delta: INDICATOR_CONFIG.trendDelta, persistence: INDICATOR_CONFIG.trendPersistenceCycles },
): TrendResult {
  if (score === null || !prior || prior.score === null) {
    return {
      trend: "Insufficient Evidence",
      delta: null,
      persistence: 0,
      note: "No persisted prior score for this level — trend requires at least two valid evaluations.",
    };
  }
  const delta = score - prior.score;
  if (Math.abs(delta) < cfg.delta) {
    return {
      trend: "Stable",
      delta,
      persistence: 0,
      note: `Change of ${delta.toFixed(1)} points is below the meaningful threshold (±${cfg.delta}); published trend is Stable with no directional persistence.`,
    };
  }
  // Signed persistence encodes the direction observed across consecutive cycles
  // (sign = direction, magnitude = cycles), keeping hysteresis without extra state.
  const candidate: StrengthTrend = delta > 0 ? "Strengthening" : "Weakening";
  const signalIsUp = prior.persistence > 0;
  const signalIsDown = prior.persistence < 0;
  const sameDirection = (delta > 0 && signalIsUp) || (delta < 0 && signalIsDown);
  const magnitude = sameDirection ? Math.abs(prior.persistence) + 1 : 1;
  const persistence = delta > 0 ? magnitude : -magnitude;
  if (magnitude < cfg.persistence) {
    return {
      trend: prior.trend,
      delta,
      persistence,
      note: `Candidate ${candidate} (${delta >= 0 ? "+" : ""}${delta.toFixed(1)}) is on its first valid cycle; the previous trend is retained until ${cfg.persistence} consecutive cycles confirm it.`,
    };
  }
  return {
    trend: candidate,
    delta,
    persistence,
    note: `${candidate} confirmed by ${magnitude} consecutive valid cycles (Δ ${delta >= 0 ? "+" : ""}${delta.toFixed(1)}).`,
  };
}

export type ReactionInput = {
  zone: StructuralZone;
  completed5m: Candle[];
  atr5: number | null;
  breakout: BreakoutAssessment;
  sweep: SweepAssessment;
  cmp: number | null;
  provisionalCandle?: Candle | null;
};

/**
 * CORRECTED reaction classification (V3.1 §5).
 *
 * A touch is NOT a rejection. Structure is only confirmed with COMPLETED candles:
 *  - rejection requires a test of the zone, failure to sustain beyond it, a close back
 *    on the defended side, and follow-through on the next completed candle;
 *  - a close inside the zone is interaction/acceptance, not rejection;
 *  - a live-forming candle may only contribute "Approaching" / pressure context.
 */
export function classifyReaction(input: ReactionInput): ReactionClass {
  const { zone, completed5m, atr5, breakout } = input;
  if (!completed5m.length || !atr5 || atr5 <= 0) return "No Confirmed Reaction";

  if (breakout.state === "Confirmed Breakout") return "Confirmed Breakout";
  if (breakout.state === "Confirmed Breakdown") return "Confirmed Breakdown";
  if (breakout.state === "Failed Breakout") return "Failed Breakout";
  if (breakout.state === "Failed Breakdown") return "Failed Breakdown";
  if (breakout.state === "Potential Breakout") return "Breakout Pressure";
  if (breakout.state === "Potential Breakdown") return "Breakdown Pressure";
  if (breakout.state === "Breakout Retest") return "Breakout Pressure";
  if (breakout.state === "Breakdown Retest") return "Breakdown Pressure";

  const last = completed5m[completed5m.length - 1];
  const prev = completed5m.length >= 2 ? completed5m[completed5m.length - 2] : null;
  const touched = last.high >= zone.low && last.low <= zone.high;
  const priorTouched = prev ? prev.high >= zone.low && prev.low <= zone.high : false;
  const closeInside = last.close <= zone.high && last.close >= zone.low;
  const recentInside = completed5m.slice(-3).filter((c) => c.close <= zone.high && c.close >= zone.low).length;
  const referencePrice = input.cmp ?? last.close;

  if (zone.kind === "resistance") {
    // Breakout/breakdown structural states already handled above.
    const closedBelowZone = last.close < zone.low;
    const closedAboveZone = last.close > zone.high;
    const followThroughDown = prev ? last.close < prev.close : false;
    const followThroughUp = prev ? last.close > prev.close : false;
    if (closedBelowZone && (priorTouched || touched) && followThroughDown) {
      return "Bearish Rejection";
    }
    if (closedAboveZone && followThroughUp && recentInside === 0) return "Breakout Pressure";
    if (recentInside >= 2) return "Price Acceptance";
    if (closeInside) return "Resistance Interaction";
    const distanceAtr = Math.abs(referencePrice - zone.low) / atr5;
    if (!touched && distanceAtr <= 0.75) return "Approaching Resistance";
    return "No Confirmed Reaction";
  }

  const closedAboveZone = last.close > zone.high;
  const closedBelowZone = last.close < zone.low;
  const followThroughUp = prev ? last.close > prev.close : false;
  if (closedAboveZone && touched && followThroughUp) return "Bullish Rejection";
  if (closedBelowZone && prev && last.close < prev.close && recentInside === 0) return "Breakdown Pressure";
  if (recentInside >= 2) return "Price Acceptance";
  if (closeInside) return "Support Interaction";
  const distanceAtr = Math.abs(referencePrice - zone.high) / atr5;
  if (!touched && distanceAtr <= 0.75) return "Approaching Support";
  return "No Confirmed Reaction";
}

export type LifecycleInput = {
  zone: StructuralZone;
  trend: StrengthTrend;
  reaction: ReactionClass;
  breakout: BreakoutAssessment;
  roleReversed: boolean;
  expired: boolean;
  score: number | null;
};

export function deriveLifecycle(input: LifecycleInput): LifecycleState {
  if (input.roleReversed) return "Role Reversed";
  if (input.expired) return "Expired";
  if (input.breakout.state === "Confirmed Breakout" || input.breakout.state === "Confirmed Breakdown") return "Broken";
  if (input.breakout.state === "Failed Breakout" || input.breakout.state === "Failed Breakdown") return "Tested";
  if (input.trend === "Strengthening") return "Strengthening";
  if (input.trend === "Weakening") return "Weakening";
  if (input.zone.tests.length > 0) return "Tested";
  if (input.score !== null) return "Active";
  return "Qualified";
}

export type RoleReversalInput = {
  zone: StructuralZone;
  completedCandles: Candle[];
  atr: number | null;
  breakout: BreakoutAssessment;
  threshold: number;
};

/**
 * Role reversal requires a completed close beyond the zone, ATR-normalised
 * penetration, and no immediate close back through the zone.
 */
export function detectRoleReversal(input: RoleReversalInput): { reversed: boolean; note: string } {
  const { zone, completedCandles, atr } = input;
  if (!atr || atr <= 0 || completedCandles.length < 2) {
    return { reversed: false, note: "Insufficient completed candles or ATR for role-reversal validation." };
  }
  const boundary = zone.kind === "resistance" ? zone.high : zone.low;
  const closes = completedCandles.slice(-3);
  const beyondAll =
    zone.kind === "resistance"
      ? closes.length >= 2 && closes.slice(-2).every((c) => c.close > boundary + input.threshold * atr)
      : closes.length >= 2 && closes.slice(-2).every((c) => c.close < boundary - input.threshold * atr);
  if (!beyondAll) return { reversed: false, note: "Two consecutive completed closes beyond the zone were not observed." };
  const last = completedCandles[completedCandles.length - 1];
  const penetration = Math.abs(last.close - boundary) / atr;
  if (penetration < input.threshold) {
    return { reversed: false, note: `Penetration ${penetration.toFixed(2)} ATR is below the ${input.threshold} ATR flip threshold.` };
  }
  return {
    reversed: true,
    note: `Original ${zone.kind} invalidated: two completed closes ${penetration.toFixed(2)} ATR beyond ${boundary.toFixed(2)}; role flips with recorded flip timestamp ${new Date(last.ts).toISOString()}.`,
  };
}
