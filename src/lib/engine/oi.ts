import type { OiMetrics, OiWindow } from "./types";

/**
 * A timestamped option-chain observation.
 * `observedAt` is the PROVIDER observation timestamp (authoritative identity), never the
 * engine processing time. `engineObservedAt` is retained for audit only.
 */
export type OiSnapshotPoint = {
  observedAt: number;
  engineObservedAt?: number;
  spot: number | null;
  strikes: Record<string, StrikeObservation>;
};

export type StrikeObservation = {
  callOi: number | null;
  putOi: number | null;
  callLtp: number | null;
  putLtp: number | null;
  callIv?: number | null;
  putIv?: number | null;
  callDelta?: number | null;
  putDelta?: number | null;
};

export const OI_WINDOWS: { label: string; seconds: number }[] = [
  { label: "1m", seconds: 60 },
  { label: "5m", seconds: 300 },
  { label: "15m", seconds: 900 },
];

/** Duplicate snapshots are identical provider observations and must never be stored twice. */
export function dedupeSnapshots(points: OiSnapshotPoint[]): OiSnapshotPoint[] {
  const seen = new Map<number, OiSnapshotPoint>();
  for (const point of points) {
    if (!Number.isFinite(point.observedAt)) continue;
    seen.set(point.observedAt, point);
  }
  return [...seen.values()].sort((a, b) => a.observedAt - b.observedAt);
}

export function isNewObservation(latest: OiSnapshotPoint | null, candidate: OiSnapshotPoint): boolean {
  if (!latest) return true;
  if (!Number.isFinite(candidate.observedAt)) return false;
  return candidate.observedAt > latest.observedAt;
}

function num(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function diff(current: number | null, prior: number | null): number | null {
  if (current === null || prior === null) return null;
  return current - prior;
}

/**
 * Finds the observation nearest to a target instant within an explicit tolerance.
 * Returns null when no observation exists inside the tolerance: the window is then
 * reported unavailable rather than being approximated from another window.
 */
export function findObservation(
  points: OiSnapshotPoint[],
  target: number,
  toleranceMs: number,
  options: { forwardBackward?: "backward" | "either" } = {},
): OiSnapshotPoint | null {
  let best: OiSnapshotPoint | null = null;
  let bestDiff = Number.POSITIVE_INFINITY;
  for (const point of points) {
    const delta = point.observedAt - target;
    if (options.forwardBackward !== "either" && delta > 0) continue;
    const diff = Math.abs(delta);
    if (diff <= toleranceMs && diff < bestDiff) {
      best = point;
      bestDiff = diff;
    }
  }
  return best;
}

export type OiComputeInput = {
  history: OiSnapshotPoint[];
  now: number;
  strike: number | null;
  currentCallOi: number | null;
  currentPutOi: number | null;
  /** Tolerance as a fraction of the window; 0.5 means ±50% of the window length. */
  toleranceFraction?: number;
};

/**
 * Computes independent 1m / 5m / 15m rolling OI changes, session-cumulative change,
 * velocity and acceleration from real timestamped snapshots.
 */
export function computeOiMetrics(input: OiComputeInput): OiMetrics {
  const toleranceFraction = input.toleranceFraction ?? 0.6;
  const history = dedupeSnapshots(input.history);
  const key = input.strike === null ? null : String(input.strike);
  const currentPoint = history.length ? history[history.length - 1] : null;

  const currentCallOi = input.currentCallOi ?? (key && currentPoint ? num(currentPoint.strikes[key]?.callOi) : null);
  const currentPutOi = input.currentPutOi ?? (key && currentPoint ? num(currentPoint.strikes[key]?.putOi) : null);

  const windows: OiWindow[] = OI_WINDOWS.map(({ label, seconds }) => {
    const target = input.now - seconds * 1000;
    const reference = findObservation(history, target, seconds * 1000 * toleranceFraction);
    if (!reference || !key) {
      return {
        label,
        windowSeconds: seconds,
        available: false,
        callChange: null,
        putChange: null,
        referenceAt: null,
        actualIntervalSeconds: null,
        note: `No provider observation within ±${Math.round(toleranceFraction * 100)}% of the ${label} window. Rolling ${label} change is reported unavailable rather than derived from another window.`,
      };
    }
    const referenceStrike = reference.strikes[key];
    const callChange = diff(currentCallOi, num(referenceStrike?.callOi));
    const putChange = diff(currentPutOi, num(referenceStrike?.putOi));
    const actualIntervalSeconds = Math.round((input.now - reference.observedAt) / 1000);
    if (callChange === null && putChange === null) {
      return {
        label,
        windowSeconds: seconds,
        available: false,
        callChange: null,
        putChange: null,
        referenceAt: reference.observedAt,
        actualIntervalSeconds,
        note: `An observation exists ${actualIntervalSeconds}s ago but the strike ${input.strike} OI was missing in it.`,
      };
    }
    return {
      label,
      windowSeconds: seconds,
      available: true,
      callChange,
      putChange,
      referenceAt: reference.observedAt,
      actualIntervalSeconds,
      note: `ΔOI vs provider observation ${actualIntervalSeconds}s ago (target ${seconds}s).`,
    };
  });

  const sessionPoint = history[0] ?? null;
  const sessionStrike = key && sessionPoint ? sessionPoint.strikes[key] : null;
  const sessionCallChange = diff(currentCallOi, num(sessionStrike?.callOi));
  const sessionPutChange = diff(currentPutOi, num(sessionStrike?.putOi));

  const windowOf = (label: string) => windows.find((w) => w.label === label) ?? null;
  const w1 = windowOf("1m");
  const w5 = windowOf("5m");
  const w15 = windowOf("15m");

  const velocityFor = (window: OiWindow | null): { call: number | null; put: number | null } => {
    if (!window || !window.available || !window.actualIntervalSeconds || window.actualIntervalSeconds <= 0) {
      return { call: null, put: null };
    }
    const minutes = window.actualIntervalSeconds / 60;
    return {
      call: window.callChange === null ? null : window.callChange / minutes,
      put: window.putChange === null ? null : window.putChange / minutes,
    };
  };

  // Prefer the shortest genuine window for velocity, and the 5m vs 15m rates for
  // acceleration. Both are derived only from real observations.
  const velocityWindow = w1?.available ? w1 : w5?.available ? w5 : w15?.available ? w15 : null;
  const velocity = velocityFor(velocityWindow);
  const rateShort = velocityFor(w5?.available ? w5 : w1);
  const rateLong = velocityFor(w15);

  const acceleration = {
    call:
      rateShort.call !== null && rateLong.call !== null
        ? rateShort.call - rateLong.call
        : null,
    put:
      rateShort.put !== null && rateLong.put !== null
        ? rateShort.put - rateLong.put
        : null,
  };

  const observationIntervalSeconds =
    history.length >= 2
      ? Math.round((history[history.length - 1].observedAt - history[history.length - 2].observedAt) / 1000)
      : null;

  const unavailable: string[] = windows.filter((w) => !w.available).map((w) => w.label);
  const note = history.length === 0
    ? "No stored provider observations for this session and expiry yet. Rolling OI windows and OI velocity are unavailable; nothing is estimated."
    : `${history.length} provider observation${history.length === 1 ? "" : "s"} stored for this session (median gap ${observationIntervalSeconds ?? "n/a"}s).${
        unavailable.length ? ` Unavailable windows: ${unavailable.join(", ")}.` : " All rolling windows available."
      } Session cumulative change is measured from the first stored observation.`;

  return {
    strike: input.strike,
    currentCallOi,
    currentPutOi,
    sessionBaselineAt: sessionPoint?.observedAt ?? null,
    sessionCallChange,
    sessionPutChange,
    windows,
    callVelocityPerMin: velocity.call,
    putVelocityPerMin: velocity.put,
    callAccelerationPerMin2: acceleration.call,
    putAccelerationPerMin2: acceleration.put,
    observationIntervalSeconds,
    observationCount: history.length,
    note,
  };
}
