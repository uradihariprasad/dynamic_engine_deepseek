/**
 * Pure helpers for the persistent chart viewport (V3.2 §11).
 *
 * These functions hold the logic that guarantees the user's zoom, scroll position and
 * manual price scale are never reset by an automatic refresh, so they can be unit tested
 * without a browser canvas.
 */

export type ViewportState = {
  /** Visible logical range (bar indices, fractional) — captures horizontal zoom + scroll. */
  logicalFrom: number | null;
  logicalTo: number | null;
  /** Manual price-axis range in price units, when the user has scaled the axis. */
  priceFrom: number | null;
  priceTo: number | null;
  /** True when the price scale is in automatic mode. */
  priceAutoScale: boolean;
  barSpacing: number | null;
  rightOffset: number | null;
};

export const EMPTY_VIEWPORT: ViewportState = {
  logicalFrom: null,
  logicalTo: null,
  priceFrom: null,
  priceTo: null,
  priceAutoScale: true,
  barSpacing: null,
  rightOffset: null,
};

export function hasViewport(v: ViewportState | null): boolean {
  return Boolean(v && v.logicalFrom !== null && v.logicalTo !== null && v.logicalTo > v.logicalFrom);
}

/**
 * Fitting is allowed ONLY on the first paint or when the user switches instrument/timeframe
 * (or explicitly asks for it) — never on a data refresh.
 */
export function shouldFitContent(args: {
  fittedKey: string;
  currentKey: string;
  userRequestedFit: boolean;
}): boolean {
  if (args.userRequestedFit) return true;
  return args.fittedKey !== args.currentKey;
}

export type CandlePoint = { time: number; open: number; high: number; low: number; close: number };
export type VolumePoint = { time: number; value: number; color?: string };

export type IncrementalPlan = {
  updatedCandles: CandlePoint[];
  updatedVolumes: VolumePoint[];
  barrier: number | null;
  needsFullReset: boolean;
  appended: number;
  replaced: number;
  reason: string;
};

const IST_OFFSET_SECONDS = 330 * 60;

export function toChartTime(epochSeconds: number): number {
  return epochSeconds + IST_OFFSET_SECONDS;
}

/**
 * Minimal update set between rendered candles and a new payload:
 * - same timestamp on the last bar → replace (forming candle)
 * - newer timestamps → append only the new bars
 * - older bars revised → full reset (with viewport restore)
 */
export function planIncrementalUpdate(args: {
  renderedTimes: number[];
  nextCandles: { time: number; open: number; high: number; low: number; close: number; volume: number }[];
}): IncrementalPlan {
  const { renderedTimes, nextCandles } = args;
  const chartCandles: CandlePoint[] = nextCandles.map((candle) => ({
    time: toChartTime(candle.time),
    open: candle.open,
    high: candle.high,
    low: candle.low,
    close: candle.close,
  }));
  const chartVolumes: VolumePoint[] = nextCandles.map((candle) => ({
    time: toChartTime(candle.time),
    value: candle.volume,
    color: candle.close >= candle.open ? "rgba(61,220,151,0.35)" : "rgba(255,107,138,0.35)",
  }));

  if (renderedTimes.length === 0) {
    return {
      updatedCandles: chartCandles,
      updatedVolumes: chartVolumes,
      barrier: null,
      needsFullReset: true,
      appended: chartCandles.length,
      replaced: 0,
      reason: "First payload for this series — full initialisation.",
    };
  }

  const rendered = [...renderedTimes].sort((a, b) => a - b);
  const firstRendered = rendered[0];
  const lastRendered = rendered[rendered.length - 1];
  if (chartCandles.length === 0) {
    return {
      updatedCandles: [],
      updatedVolumes: [],
      barrier: null,
      needsFullReset: false,
      appended: 0,
      replaced: 0,
      reason: "Empty payload — existing series retained.",
    };
  }

  const changedBefore = chartCandles.some((candle) => candle.time < firstRendered && !rendered.includes(candle.time));
  if (changedBefore) {
    return {
      updatedCandles: chartCandles,
      updatedVolumes: chartVolumes,
      barrier: null,
      needsFullReset: true,
      appended: 0,
      replaced: 0,
      reason: "Historical bars were revised by the provider — full reset with viewport restore.",
    };
  }

  const tail = chartCandles.filter((candle) => candle.time >= lastRendered);
  const tailVolumes = chartVolumes.filter((point) => point.time >= lastRendered);
  const replaced = tail.some((candle) => candle.time === lastRendered) ? 1 : 0;
  const appended = tail.filter((candle) => candle.time > lastRendered).length;
  const updatedCandles = tail.slice().sort((a, b) => a.time - b.time);
  const updatedVolumes = tailVolumes.slice().sort((a, b) => a.time - b.time);

  return {
    updatedCandles,
    updatedVolumes,
    barrier: updatedCandles.at(-1)?.time ?? null,
    needsFullReset: false,
    appended,
    replaced,
    reason:
      appended > 0
        ? `${appended} new candle(s) appended, forming candle updated.`
        : replaced
          ? "Forming candle updated in place."
          : "No new candles — chart untouched.",
  };
}

/**
 * Collision-aware right-axis label layout (V3.2 §10.3).
 * Offsets move LABEL positions only — level prices are never modified.
 */
export type AxisLabel = {
  key: string;
  price: number;
  text: string;
  scoreText: string;
  side: "support" | "resistance";
  priority: "primary" | "immediate" | "secondary";
  offset: boolean;
  slot: number;
};

export function layoutAxisLabels(
  labels: Omit<AxisLabel, "offset" | "slot">[],
  spacingPct = 0.0035,
): AxisLabel[] {
  const sorted = [...labels].sort((a, b) => b.price - a.price);
  const used: number[] = [];
  return sorted.map((label) => {
    const gap = Math.max(label.price * spacingPct, 1e-9);
    let slot = 0;
    for (let attempt = 0; attempt < 30; attempt += 1) {
      const candidate = label.price - attempt * gap;
      if (!used.some((taken) => Math.abs(taken - candidate) < gap * 0.9)) {
        used.push(candidate);
        slot = -attempt;
        break;
      }
    }
    return { ...label, slot, offset: slot !== 0 };
  });
}
