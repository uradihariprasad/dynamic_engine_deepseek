"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  CandlestickSeries,
  ColorType,
  HistogramSeries,
  LineSeries,
  LineStyle,
  createChart,
  createSeriesMarkers,
  type IChartApi,
  type IPriceLine,
  type ISeriesApi,
  type ISeriesMarkersPluginApi,
  type SeriesMarker,
  type Time,
  type LogicalRange,
  type UTCTimestamp,
} from "lightweight-charts";
import type { EngineOutput } from "@/lib/engine/types";
import { buildDisplayLevels, hexToRgba, type DisplayLevel } from "@/lib/ui/levelVisuals";
import { Badge, EmptyState } from "@/components/ui";
import { formatDateTime, formatNumber, formatPrice } from "@/lib/ui/format";
import { apiFetch } from "@/lib/ui/apiClient";
import {
  EMPTY_VIEWPORT,
  layoutAxisLabels,
  planIncrementalUpdate,
  shouldFitContent,
  toChartTime,
  type ViewportState,
} from "@/lib/chart/viewport";

type ChartCandle = {
  time: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
  complete: boolean;
};

type ChartPayload = {
  ok: boolean;
  error?: string;
  timeframe?: string;
  sourceTimestamps?: { historyLastCandle: number | null; intradayLastCandle: number | null; fetchedAt: string };
  diagnostics?: { candles: number; completedCandles: number; missingIntervals: number; duplicateTimestamps: number; invalidOhlc: number };
  candles?: ChartCandle[];
};

const INTERVALS: { key: string; label: string; note: string }[] = [
  { key: "1m", label: "1m", note: "immediate reaction" },
  { key: "5m", label: "5m", note: "primary intraday" },
  { key: "15m", label: "15m", note: "major structure" },
  { key: "1d", label: "1D", note: "swing context" },
];

/** EMA overlay period (V3.2 §10.1). */
const EMA_PERIOD = 21;

function emaSeries(candles: ChartCandle[], period: number): { time: UTCTimestamp; value: number }[] {
  if (candles.length < period) return [];
  const k = 2 / (period + 1);
  const out: { time: UTCTimestamp; value: number }[] = [];
  let prev = candles.slice(0, period).reduce((sum, candle) => sum + candle.close, 0) / period;
  for (let i = period - 1; i < candles.length; i += 1) {
    if (i > period - 1) prev = candles[i].close * k + prev * (1 - k);
    out.push({ time: toChartTime(candles[i].time) as UTCTimestamp, value: prev });
  }
  return out;
}

export function PriceChart({ instrumentKey, output }: { instrumentKey: string; output: EngineOutput }) {
  const [interval, setIntervalKey] = useState("5m");
  const [payload, setPayload] = useState<ChartPayload | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [fitRequested, setFitRequested] = useState(false);
  const [updateNote, setUpdateNote] = useState<string>("");
  const [viewportLocked, setViewportLocked] = useState(false);
  const [chips, setChips] = useState<{ slot: string; top: number; text: string; score: string; css: string; side: "support" | "resistance"; faded: boolean; promoted: boolean }[]>([]);

  const displayLevels: DisplayLevel[] = useMemo(
    () => buildDisplayLevels(output.levels, output.secondaryZones ?? [], output.spot ?? null),
    [output.levels, output.secondaryZones, output.spot],
  );

  const containerRef = useRef<HTMLDivElement | null>(null);
  const chartRef = useRef<IChartApi | null>(null);
  const candleSeriesRef = useRef<ISeriesApi<"Candlestick"> | null>(null);
  const volumeSeriesRef = useRef<ISeriesApi<"Histogram"> | null>(null);
  const emaSeriesRef = useRef<ISeriesApi<"Line"> | null>(null);
  const markerRef = useRef<ISeriesMarkersPluginApi<Time> | null>(null);
  const priceLinesRef = useRef<IPriceLine[]>([]);
  const renderedTimesRef = useRef<number[]>([]);
  const viewportRef = useRef<ViewportState | null>(null);
  const fittedKeyRef = useRef<string>("");
  const userAdjustedRef = useRef(false);

  // ---------------------------------------------------------------------------
  // Viewport persistence: capture the user's exact view before any data change.
  // ---------------------------------------------------------------------------
  const captureViewport = useCallback((): ViewportState => {
    const chart = chartRef.current;
    const candleSeries = candleSeriesRef.current;
    if (!chart || !candleSeries) return EMPTY_VIEWPORT;
    const logical = chart.timeScale().getVisibleLogicalRange();
    const priceRange = candleSeries.priceScale().getVisibleRange();
    const options = chart.timeScale().options();
    return {
      logicalFrom: logical?.from ?? null,
      logicalTo: logical?.to ?? null,
      priceFrom: priceRange?.from ?? null,
      priceTo: priceRange?.to ?? null,
      priceAutoScale: candleSeries.priceScale().options().autoScale,
      barSpacing: options.barSpacing ?? null,
      rightOffset: options.rightOffset ?? null,
    };
  }, []);

  const restoreViewport = useCallback((state: ViewportState | null) => {
    const chart = chartRef.current;
    const candleSeries = candleSeriesRef.current;
    if (!chart || !candleSeries || !state) return;
    if (state.logicalFrom !== null && state.logicalTo !== null && state.logicalTo > state.logicalFrom) {
      chart.timeScale().setVisibleLogicalRange({ from: state.logicalFrom, to: state.logicalTo } as LogicalRange);
    }
    if (state.barSpacing !== null || state.rightOffset !== null) {
      chart.timeScale().applyOptions({
        ...(state.barSpacing !== null ? { barSpacing: state.barSpacing } : {}),
        ...(state.rightOffset !== null ? { rightOffset: state.rightOffset } : {}),
      });
    }
    // Manual price zoom is preserved by keeping autoScale off and restoring the range.
    if (!state.priceAutoScale && state.priceFrom !== null && state.priceTo !== null) {
      candleSeries.priceScale().applyOptions({ autoScale: false });
      candleSeries.priceScale().setVisibleRange({ from: state.priceFrom, to: state.priceTo });
    }
  }, []);

  // Instrument/timeframe switch resets the series bookkeeping but keeps the chart instance.
  useEffect(() => {
    renderedTimesRef.current = [];
    viewportRef.current = null;
    fittedKeyRef.current = "";
    userAdjustedRef.current = false;
    setViewportLocked(false);
  }, [instrumentKey, interval]);

  // Track user interaction: once the user pans/zooms, auto-fit is never triggered again.
  useEffect(() => {
    const chart = chartRef.current;
    if (!chart) return;
    const markAdjusted = () => {
      userAdjustedRef.current = true;
      setViewportLocked(true);
    };
    chart.timeScale().subscribeVisibleLogicalRangeChange(markAdjusted);
    return () => {
      try {
        chart.timeScale().unsubscribeVisibleLogicalRangeChange(markAdjusted);
      } catch {
        // Chart may already be disposed.
      }
    };
  }, []);

  // ---------------------------------------------------------------------------
  // Data polling (chart cadence is independent of the 10s engine cycle).
  // ---------------------------------------------------------------------------
  useEffect(() => {
    let cancelled = false;
    let timer: number | undefined;
    const load = async () => {
      try {
        const response = await apiFetch(`/api/chart?instrument=${encodeURIComponent(instrumentKey)}&interval=${interval}`);
        const json = (await response.json()) as ChartPayload;
        if (cancelled) return;
        if (!response.ok || !json.ok) {
          setError(json.error ?? "Candles unavailable.");
        } else {
          setError(null);
          // Capture the viewport BEFORE state swap so the render effect can restore it.
          viewportRef.current = userAdjustedRef.current ? captureViewport() : viewportRef.current;
          setPayload(json);
        }
      } catch {
        if (!cancelled) setError("Chart data request failed. No synthetic candles are substituted.");
      } finally {
        if (!cancelled) setLoading(false);
        if (!cancelled) timer = window.setTimeout(load, 20_000);
      }
    };
    setLoading(true);
    void load();
    return () => {
      cancelled = true;
      if (timer) window.clearTimeout(timer);
    };
  }, [instrumentKey, interval, captureViewport]);

  // ---------------------------------------------------------------------------
  // Chart creation: exactly once. A refresh never recreates the instance.
  // ---------------------------------------------------------------------------
  useEffect(() => {
    if (!containerRef.current) return;
    const chart = createChart(containerRef.current, {
      layout: {
        background: { type: ColorType.Solid, color: "#080d12" },
        textColor: "#93a7b8",
        fontSize: 11,
        attributionLogo: false,
      },
      grid: {
        vertLines: { color: "rgba(30,44,56,0.45)" },
        horzLines: { color: "rgba(30,44,56,0.45)" },
      },
      rightPriceScale: {
        borderColor: "#1e2c38",
        scaleMargins: { top: 0.08, bottom: 0.24 },
        entireTextOnly: true,
      },
      timeScale: {
        borderColor: "#1e2c38",
        timeVisible: true,
        secondsVisible: false,
        rightOffset: 5,
        barSpacing: 7,
        minBarSpacing: 1.5,
      },
      handleScroll: { mouseWheel: true, pressedMouseMove: true, vertTouchDrag: false },
      handleScale: { mouseWheel: true, pinch: true, axisPressedMouseMove: { time: true, price: true } },
      crosshair: { mode: 1 },
      autoSize: true,
    });
    chartRef.current = chart;
    candleSeriesRef.current = chart.addSeries(CandlestickSeries, {
      upColor: "#3ddc97",
      downColor: "#ff6b8a",
      borderUpColor: "#3ddc97",
      borderDownColor: "#ff6b8a",
      wickUpColor: "#3ddc9788",
      wickDownColor: "#ff6b8a88",
      priceLineVisible: false,
    });
    emaSeriesRef.current = chart.addSeries(LineSeries, {
      color: "#f5b544",
      lineWidth: 2,
      priceLineVisible: false,
      lastValueVisible: false,
      crosshairMarkerVisible: false,
    });
    volumeSeriesRef.current = chart.addSeries(HistogramSeries, {
      priceFormat: { type: "volume" },
      priceScaleId: "",
      priceLineVisible: false,
      lastValueVisible: false,
    });
    volumeSeriesRef.current.priceScale().applyOptions({ scaleMargins: { top: 0.82, bottom: 0 } });
    try {
      markerRef.current = createSeriesMarkers(candleSeriesRef.current, []);
    } catch {
      markerRef.current = null;
    }

    return () => {
      chart.remove();
      chartRef.current = null;
      candleSeriesRef.current = null;
      volumeSeriesRef.current = null;
      emaSeriesRef.current = null;
      markerRef.current = null;
      priceLinesRef.current = [];
      renderedTimesRef.current = [];
    };
  }, []);

  // ---------------------------------------------------------------------------
  // Incremental candle + volume updates with viewport preservation (V3.2 §11.2).
  // ---------------------------------------------------------------------------
  useEffect(() => {
    const candleSeries = candleSeriesRef.current;
    const volumeSeries = volumeSeriesRef.current;
    const chart = chartRef.current;
    if (!candleSeries || !volumeSeries || !chart) return;

    const candles = payload?.candles ?? [];
    if (!candles.length) return;

    const plan = planIncrementalUpdate({ renderedTimes: renderedTimesRef.current, nextCandles: candles });
    const key = `${instrumentKey}:${interval}`;

    if (plan.needsFullReset) {
      const saved = userAdjustedRef.current ? viewportRef.current : null;
      candleSeries.setData(plan.updatedCandles.map((point) => ({ ...point, time: point.time as UTCTimestamp })));
      volumeSeries.setData(plan.updatedVolumes.map((point) => ({ ...point, time: point.time as UTCTimestamp })));
      emaSeriesRef.current?.setData(emaSeries(candles, EMA_PERIOD));
      renderedTimesRef.current = plan.updatedCandles.map((point) => point.time);
      if (saved) {
        restoreViewport(saved);
      }
      if (shouldFitContent({ fittedKey: fittedKeyRef.current, currentKey: key, userRequestedFit: fitRequested })) {
        fittedKeyRef.current = key;
        if (!saved) chart.timeScale().fitContent();
      }
      setViewportLocked(Boolean(saved));
      setUpdateNote(plan.reason);
      return;
    }

    if (!plan.updatedCandles.length) {
      setUpdateNote(plan.reason);
      return;
    }

    // Incremental tail updates: series.update() leaves the viewport untouched entirely.
    for (const point of plan.updatedCandles) candleSeries.update({ ...point, time: point.time as UTCTimestamp });
    for (const point of plan.updatedVolumes) volumeSeries.update({ ...point, time: point.time as UTCTimestamp });
    emaSeriesRef.current?.setData(emaSeries(candles, EMA_PERIOD));
    const appendedTimes = plan.updatedCandles.map((point) => point.time);
    renderedTimesRef.current = [...new Set([...renderedTimesRef.current.filter((t) => t < (appendedTimes[0] ?? Infinity)), ...appendedTimes])].sort((a, b) => a - b);

    if (fitRequested) {
      chart.timeScale().fitContent();
      setFitRequested(false);
    } else if (userAdjustedRef.current && viewportRef.current) {
      // series.update() preserves the range natively; re-applying the captured view is a
      // no-op safeguard for edge cases (e.g. a bar forming at the visible right edge).
      restoreViewport(viewportRef.current);
    }
    setUpdateNote(plan.reason);
  }, [payload, instrumentKey, interval, fitRequested, restoreViewport]);

  // ---------------------------------------------------------------------------
  // Overlays: level lines + zone bands + right-axis labels + BOS/CHoCH markers.
  // ---------------------------------------------------------------------------
  useEffect(() => {
    const candleSeries = candleSeriesRef.current;
    if (!candleSeries) return;

    for (const line of priceLinesRef.current) {
      try {
        candleSeries.removePriceLine(line);
      } catch {
        // Series disposed.
      }
    }
    priceLinesRef.current = [];

    const add = (price: number, color: string, style: LineStyle, width: 1 | 2 | 3 | 4, title: string) => {
      priceLinesRef.current.push(
        candleSeries.createPriceLine({ price, color, lineWidth: width, lineStyle: style, axisLabelVisible: false, title }),
      );
    };

    // Levels: colour by evaluated side and strength intensity, alpha from failure evidence.
    for (const entry of displayLevels) {
      if (entry.level.price === null) continue;
      const visual = entry.visual;
      const immediate = entry.slot === "IS" || entry.slot === "IR";
      const color = visual.css;
      add(entry.level.price, color, immediate ? LineStyle.Solid : LineStyle.Dashed, immediate ? 2 : 1, "");
      if (entry.level.zoneHigh !== null && entry.level.zoneLow !== null && entry.level.zoneHigh - entry.level.zoneLow > 0.01) {
        add(entry.level.zoneHigh, hexToRgba(visual.color, visual.alpha * 0.35), LineStyle.Dotted, 1, "");
        add(entry.level.zoneLow, hexToRgba(visual.color, visual.alpha * 0.35), LineStyle.Dotted, 1, "");
      }
    }

    // Secondary qualified reaction zones stay muted so they never compete with the four slots.
    for (const zone of output.secondaryZones.slice(0, 4)) {
      if (displayLevels.some((entry) => entry.level.id === zone.id)) continue;
      const color =
        zone.kind === "support" ? hexToRgba("#3ddc97", 0.22) : hexToRgba("#ff6b8a", 0.22);
      add(zone.kind === "resistance" ? zone.low : zone.high, color, LineStyle.Dotted, 1, "");
    }

    // Spot-mapped futures profile references.
    const profile = output.volumeProfile;
    const basis = output.basis.basis;
    if (profile.available && output.basis.available && basis !== null) {
      if (profile.vwap !== null) add(profile.vwap - basis, hexToRgba("#35e0d0", 0.8), LineStyle.Solid, 1, "VWAP→spot");
      if (profile.poc !== null) add(profile.poc - basis, hexToRgba("#f5b544", 0.75), LineStyle.LargeDashed, 1, "POC→spot");
      if (profile.vah !== null) add(profile.vah - basis, hexToRgba("#f5b544", 0.3), LineStyle.Dotted, 1, "VAH");
      if (profile.val !== null) add(profile.val - basis, hexToRgba("#f5b544", 0.3), LineStyle.Dotted, 1, "VAL");
    }
  }, [output, displayLevels, payload]);

  // BOS / CHoCH markers from confirmed structural events only.
  useEffect(() => {
    const plugin = markerRef.current;
    if (!plugin) return;
    const events = output.structure ?? [];
    const markers: SeriesMarker<Time>[] = events.slice(-14).map((event) => ({
        time: toChartTime(Math.floor(event.candleTs / 1000)) as UTCTimestamp,
        position: event.direction === "bullish" ? "belowBar" : "aboveBar",
        color: event.type === "CHoCH" ? "#35e0d0" : "#f5b544",
        shape: event.direction === "bullish" ? "arrowUp" : "arrowDown",
        text: event.type,
        size: 1,
      }));
    plugin.setMarkers(markers);
  }, [output, payload]);

  const refreshChips = useCallback(() => {
    const candleSeries = candleSeriesRef.current;
    const container = containerRef.current;
    if (!candleSeries || !container) return;
    const next: { slot: string; top: number; text: string; score: string; css: string; side: "support" | "resistance"; faded: boolean; promoted: boolean }[] = [];
    const height = container.clientHeight;
    const used: number[] = [];
    const sorted = [...displayLevels].filter((entry) => entry.level.price !== null).sort((a, b) => (b.level.price as number) - (a.level.price as number));
    for (const entry of sorted) {
      const price = entry.level.price as number;
      const coordinate = candleSeries.priceToCoordinate(price);
      if (coordinate === null) continue;
      // Collision-aware: nudge the LABEL only, never the price used for the line.
      let top = Number(coordinate);
      let attempts = 0;
      while (used.some((value) => Math.abs(value - top) < 18) && attempts < 24) {
        top += 18;
        attempts += 1;
      }
      if (top < 4 || top > height - 4) continue;
      used.push(top);
      const immediate = entry.slot === "IS" || entry.slot === "IR";
      next.push({
        slot: entry.slot,
        top,
        text: `${immediate ? "IMM" : "PRIMARY"} ${entry.level.side === "support" ? "SUP" : "RES"}`,
        score: entry.visual.strength === null ? "—" : entry.visual.strength.toFixed(0),
        css: entry.visual.css,
        side: entry.level.side,
        faded: entry.visual.alpha < 0.55,
        promoted: Boolean(entry.promotedFrom),
      });
    }
    setChips(next);
  }, [displayLevels]);

  useEffect(() => {
    const chart = chartRef.current;
    if (!chart) return;
    const handler = () => refreshChips();
    handler();
    chart.timeScale().subscribeVisibleLogicalRangeChange(handler);
    window.addEventListener("resize", handler);
    // Recompute once more after layout settles (mobile orientation change / font load).
    const settle = window.setTimeout(handler, 120);
    return () => {
      window.clearTimeout(settle);
      try {
        chart.timeScale().unsubscribeVisibleLogicalRangeChange(handler);
      } catch {
        // disposed
      }
      window.removeEventListener("resize", handler);
    };
  }, [refreshChips, payload]);

  const lastCandle = useMemo(() => payload?.candles?.at(-1) ?? null, [payload]);
  const activeInterval = INTERVALS.find((item) => item.key === interval);

  return (
    <section className="panel overflow-hidden">
      <header className="flex flex-col gap-2 border-b border-line/80 bg-ink-900/60 px-3 py-2.5 sm:flex-row sm:flex-wrap sm:items-center sm:justify-between sm:px-4 sm:py-3">
        <div className="min-w-0">
          <h2 className="truncate text-[13px] font-semibold tracking-tight text-frost sm:text-sm">
            {output.instrument.symbol} · dynamic S/R structure
          </h2>
          <p className="truncate text-[10px] text-mist sm:text-[11px]">
            Real Upstox candles · EMA{EMA_PERIOD} · BOS/CHoCH · {activeInterval?.note}
          </p>
        </div>
        <div className="rail sm:flex-wrap sm:overflow-visible">
          {INTERVALS.map((item) => (
            <button
              key={item.key}
              type="button"
              onClick={() => {
                // Explicit timeframe change: a fresh view is allowed.
                userAdjustedRef.current = false;
                setFitRequested(false);
                setIntervalKey(item.key);
              }}
              className={`rounded border px-2.5 py-1 font-mono text-[10px] uppercase tracking-[0.1em] transition ${
                interval === item.key ? "border-cyan/60 bg-cyan/15 text-cyan" : "border-line bg-ink-800 text-mist hover:text-frost"
              }`}
            >
              {item.label}
            </button>
          ))}
          <button
            type="button"
            onClick={() => {
              userAdjustedRef.current = false;
              viewportRef.current = null;
              setFitRequested(true);
            }}
            className="rounded border border-line bg-ink-800 px-2.5 py-1 font-mono text-[10px] uppercase tracking-[0.1em] text-mist transition hover:text-frost"
          >
            fit all
          </button>
        </div>
      </header>

      <div className="relative">
        <div ref={containerRef} className="h-[300px] w-full sm:h-[380px] lg:h-[460px]" />
        {/* Right-axis strength chips: score + side, coloured by evaluated side and intensity.
            Positions come from the price axis, so they stay attached to their true price. */}
        <div className="pointer-events-none absolute inset-y-0 right-0 w-[104px] sm:w-[132px]">
          {chips.map((chip) => (
            <div
              key={chip.slot}
              style={{ top: chip.top, backgroundColor: chip.css, opacity: chip.faded ? 0.7 : 1 }}
              className="absolute right-0 flex -translate-y-1/2 items-center gap-1 rounded-l border border-black/30 px-1.5 py-0.5 font-mono text-[9px] font-semibold text-ink-950 shadow-sm backdrop-blur-sm sm:text-[10px]"
            >
              <span className="truncate">{chip.text}</span>
              <span className="rounded bg-black/25 px-1 text-[9px] text-white">{chip.score}</span>
              {chip.promoted ? <span title="promoted after a stronger level faded">↗</span> : null}
            </div>
          ))}
        </div>
        {loading && !payload ? (
          <div className="absolute inset-0 flex items-center justify-center bg-ink-950/50 text-[11px] text-mist">Loading Upstox candles…</div>
        ) : null}
        {error ? (
          <div className="absolute inset-x-3 top-3 rounded border border-resistance/40 bg-ink-950/90 px-3 py-2 text-[11px] leading-5 text-resistance">
            Chart unavailable: {error}
          </div>
        ) : null}
      </div>

      <div className="flex flex-col gap-1.5 border-t border-line/80 px-3 py-2 text-[10px] text-mist sm:flex-row sm:flex-wrap sm:items-center sm:justify-between sm:px-4">
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
          <span className="inline-flex items-center gap-1"><span className="h-1.5 w-4 rounded bg-support" /> imm sup (solid)</span>
          <span className="inline-flex items-center gap-1"><span className="h-1.5 w-4 rounded bg-support/50" /> primary sup (dashed)</span>
          <span className="inline-flex items-center gap-1"><span className="h-1.5 w-4 rounded bg-resistance" /> imm res (solid)</span>
          <span className="inline-flex items-center gap-1"><span className="h-1.5 w-4 rounded bg-resistance/50" /> primary res (dashed)</span>
          <span className="inline-flex items-center gap-1"><span className="h-1.5 w-4 rounded bg-amber" /> EMA{EMA_PERIOD}/POC</span>
          <span className="inline-flex items-center gap-1"><span className="h-1.5 w-4 rounded bg-cyan" /> VWAP</span>
          <span className="font-mono text-line-bright">› ↕ = axis label offset (price unchanged)</span>
        </div>
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1 font-mono">
          <Badge tone={viewportLocked ? "cyan" : "neutral"}>{viewportLocked ? "viewport locked to your view" : "auto view"}</Badge>
          <span className="text-line-bright">axis times IST</span>
          {lastCandle ? (
            <>
              <span>{formatDateTime(lastCandle.time * 1000)}</span>
              <Badge tone={lastCandle.complete ? "support" : "amber"}>{lastCandle.complete ? "completed" : "forming"}</Badge>
              <span>vol {formatNumber(lastCandle.volume)}</span>
            </>
          ) : null}
          {payload?.diagnostics ? (
            <span className="hidden sm:inline">
              {payload.diagnostics.completedCandles}/{payload.diagnostics.candles} · gaps {payload.diagnostics.missingIntervals}
            </span>
          ) : null}
        </div>
      </div>

      <div className="flex flex-wrap items-center justify-between gap-2 border-t border-line/60 px-3 py-1.5 font-mono text-[9px] text-line-bright sm:px-4">
        <span className="long-text">chart update: {updateNote || "awaiting first payload"}</span>
        <span>
          axis chips: {chips.length} · faded levels {displayLevels.filter((entry) => entry.visual.alpha < 0.55).length} · last close{" "}
          {lastCandle ? formatPrice(lastCandle.close) : "—"}
        </span>
      </div>

      {!payload?.candles?.length && !loading ? (
        <div className="border-t border-line/80 p-4">
          <EmptyState
            title="No candles available"
            detail="Upstox returned no candles for this instrument and interval. Nothing is drawn or simulated; check the data-quality panel for the provider error."
          />
        </div>
      ) : null}
    </section>
  );
}
