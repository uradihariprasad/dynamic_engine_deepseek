import type { BreakoutAssessment, Candle, StructuralZone, SweepAssessment, VolumeProfile } from "./types";
import { relativeVolume } from "./candles";

export type BreakoutInput = {
  zone: StructuralZone;
  completed1m: Candle[];
  completed5m: Candle[];
  atr5: number | null;
  vwap: number | null;
  profile: VolumeProfile;
  penetrationThreshold: number;
};

/**
 * Breakout/breakdown assessment on completed candles only.
 * "Potential" requires a close beyond the zone; "Confirmed" additionally requires
 * ATR-normalised penetration, relative volume and VWAP alignment.
 */
export function assessBreakout(input: BreakoutInput): BreakoutAssessment {
  const base: BreakoutAssessment = {
    state: input.zone.kind === "resistance" ? "No Breakout" : "No Breakout",
    closeBeyond: null,
    penetrationAtr: null,
    relativeVolume: null,
    vwapAligned: null,
    profileContext: profileContext(input.profile, input.zone),
    evidence: "No completed candle has closed beyond the zone.",
    completedCandleTs: null,
  };
  const candles = input.completed5m;
  if (candles.length < 2 || !input.atr5 || input.atr5 <= 0) {
    return { ...base, evidence: "Insufficient completed 5m candles or ATR unavailable — breakout evidence cannot be established." };
  }

  const last = candles[candles.length - 1];
  const prev = candles[candles.length - 2];
  const relVol = relativeVolume(candles, candles.length - 1, 20);
  const vwapAligned =
    input.vwap === null
      ? null
      : input.zone.kind === "resistance"
        ? last.close > input.vwap
        : last.close < input.vwap;

  const beyond = (candle: Candle) =>
    input.zone.kind === "resistance" ? candle.close > input.zone.high : candle.close < input.zone.low;
  const penetration = (candle: Candle) =>
    input.zone.kind === "resistance"
      ? (candle.close - input.zone.high) / (input.atr5 as number)
      : (input.zone.low - candle.close) / (input.atr5 as number);

  const lastBeyond = beyond(last);
  const prevBeyond = beyond(prev);
  const pen = penetration(last);
  const lastBackInside =
    input.zone.kind === "resistance"
      ? last.close < input.zone.low
      : last.close > input.zone.high;

  if (prevBeyond && !lastBeyond && lastBackInside) {
    return {
      ...base,
      state: input.zone.kind === "resistance" ? "Failed Breakout" : "Failed Breakdown",
      closeBeyond: false,
      penetrationAtr: penetration(prev),
      relativeVolume: relVol,
      vwapAligned,
      completedCandleTs: last.ts,
      evidence: `Price closed beyond the zone on ${new Date(prev.ts).toISOString()} but the latest completed candle closed back through the zone — failed acceptance.`,
    };
  }

  if (lastBeyond) {
    const volumeOk = relVol !== null && relVol >= 1.2;
    const confirmed = pen >= input.penetrationThreshold && volumeOk;
    const retest = prevBeyond && Math.abs(pen) < input.penetrationThreshold;
    const state = retest
      ? input.zone.kind === "resistance"
        ? "Breakout Retest"
        : "Breakdown Retest"
      : confirmed
        ? input.zone.kind === "resistance"
          ? "Confirmed Breakout"
          : "Confirmed Breakdown"
        : input.zone.kind === "resistance"
          ? "Potential Breakout"
          : "Potential Breakdown";
    const missing: string[] = [];
    if (!volumeOk) missing.push("relative futures volume below 1.2× baseline");
    if (vwapAligned === false) missing.push("close not aligned with session VWAP");
    return {
      ...base,
      state,
      closeBeyond: true,
      penetrationAtr: pen,
      relativeVolume: relVol,
      vwapAligned,
      completedCandleTs: last.ts,
      evidence: `Completed 5m close ${last.close.toFixed(2)} beyond zone ${input.zone.kind === "resistance" ? input.zone.high.toFixed(2) : input.zone.low.toFixed(2)} by ${pen.toFixed(2)} ATR; relative volume ${relVol === null ? "unavailable" : `${relVol.toFixed(2)}×`}.${missing.length ? ` Confirmation gaps: ${missing.join(", ")}.` : " Penetration and volume confirm acceptance."}`,
    };
  }

  return {
    ...base,
    closeBeyond: false,
    penetrationAtr: pen,
    relativeVolume: relVol,
    vwapAligned,
    completedCandleTs: last.ts,
    evidence: `Latest completed 5m close ${last.close.toFixed(2)} remains ${input.zone.kind === "resistance" ? "below" : "above"} the zone boundary.`,
  };
}

function profileContext(profile: VolumeProfile, zone: StructuralZone): string {
  if (!profile.available) return "Volume profile unavailable.";
  if (profile.poc === null) return "POC unavailable.";
  const mid = zone.mid;
  const nearest = profile.poc;
  return `Zone mid is ${Math.abs(mid - nearest).toFixed(2)} points from session POC; value area ${profile.val?.toFixed(2) ?? "n/a"}–${profile.vah?.toFixed(2) ?? "n/a"}.`;
}

export type SweepInput = {
  zone: StructuralZone;
  completed1m: Candle[];
  atr1: number | null;
  maxWickAtr: number;
};

/** Liquidity sweep detection — describes behaviour only, never participant intent. */
export function assessSweep(input: SweepInput): SweepAssessment {
  const none: SweepAssessment = {
    status: "None",
    sweepDistanceAtr: null,
    penetrationAtr: null,
    closeInside: null,
    relativeVolume: null,
    evidence: "No completed 1m candle wicked beyond the zone and closed back inside.",
  };
  const candles = input.completed1m;
  if (candles.length < 3 || !input.atr1 || input.atr1 <= 0) {
    return { ...none, evidence: "Insufficient completed 1m candles or ATR unavailable — sweep assessment disabled." };
  }
  for (let i = candles.length - 1; i >= Math.max(0, candles.length - 5); i -= 1) {
    const candle = candles[i];
    const sweepBeyond =
      input.zone.kind === "resistance" ? candle.high - input.zone.high : input.zone.low - candle.low;
    const swept = sweepBeyond > 0;
    const closedInside =
      candle.close <= input.zone.high && candle.close >= input.zone.low;
    const wickAtr = sweepBeyond / input.atr1;
    if (!swept || wickAtr > input.maxWickAtr) continue;
    const relVol = relativeVolume(candles, i, 20);
    const follow = candles[i + 1];
    const confirmedRejection =
      closedInside &&
      follow !== undefined &&
      (input.zone.kind === "resistance" ? follow.close < candle.close : follow.close > candle.close);
    const accepted =
      !closedInside && follow !== undefined && (input.zone.kind === "resistance" ? follow.close > input.zone.high : follow.close < input.zone.low);
    return {
      status: accepted
        ? "Failed Sweep / Acceptance Beyond Level"
        : confirmedRejection
          ? "Confirmed Rejection After Sweep"
          : closedInside
            ? "Probable Liquidity Sweep"
            : "Unconfirmed Sweep",
      sweepDistanceAtr: wickAtr,
      penetrationAtr: wickAtr,
      closeInside: closedInside,
      relativeVolume: relVol,
      evidence: `1m candle at ${new Date(candle.ts).toISOString()} wicked ${wickAtr.toFixed(2)} ATR beyond the zone boundary and ${closedInside ? "closed back inside" : "did not close back inside"}; relative volume ${relVol === null ? "unavailable" : `${relVol.toFixed(2)}×`}. This describes price behaviour, not participant intent.`,
    };
  }
  return none;
}
