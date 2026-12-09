"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { EngineAlert, EngineOutput } from "@/lib/engine/types";
import { Badge, BrandMark, Metric, StatusBadge } from "@/components/ui";
import { buildDisplayLevels } from "@/lib/ui/levelVisuals";
import { LevelCard } from "@/components/LevelCard";
import { PriceChart } from "@/components/PriceChart";
import {
  AlertsPanel,
  AlignmentPanel,
  ConnectionDiagnostics,
  DiagnosticsPanel,
  HistoryPanel,
  OptionsPanel,
  OrderFlowPanel,
  QualityPanel,
  ValidationPanel,
  VelocityPanel,
  VolumeProfilePanel,
} from "@/components/Panels";
import { formatDateTime, formatNumber, formatPct, formatPrice, formatSigned, formatTimestamp, timeAgo } from "@/lib/ui/format";
import { apiFetch, setSessionHandle } from "@/lib/ui/apiClient";

export type TerminalSession = {
  authenticated: boolean;
  valid: boolean;
  profile: {
    upstoxUserId: string | null;
    userName: string | null;
    userEmail: string | null;
    broker: string | null;
    userType: string | null;
    exchanges: string[];
    products: string[];
  } | null;
  createdAt?: string | null;
  expiresAt: string | null;
  lastValidatedAt: string | null;
  tokenStorage: string;
  reason?: string | null;
  transport?: "header" | "cookie" | "body" | null;
};

type Underlying = {
  underlyingKey: string;
  symbol: string;
  name: string;
  exchange: "NSE" | "BSE";
  universe: "index" | "stock";
  lotSize: number | null;
};

type UniverseResponse = {
  ok: boolean;
  error?: string;
  universe?: {
    fetchedAt: string;
    sourceUrl: string;
    totalInstruments: number;
    derivativeCount: number;
    underlyings: Underlying[];
  };
};

type EngineResponse = {
  ok: boolean;
  output?: EngineOutput;
  error?: string;
  code?: string;
  meta?: { fromCache: boolean; cacheAgeMs: number; serverMs: number };
};

type AlertRow = {
  id: string;
  title: string;
  evidence: string;
  severity: "info" | "warning" | "critical";
  type: string;
  createdAt: string;
  dataTimestamp: number | null;
};

export function Terminal({
  session,
  onDisconnect,
}: {
  session: TerminalSession;
  onDisconnect: () => void;
}) {
  const [universe, setUniverse] = useState<UniverseResponse["universe"] | null>(null);
  const [universeError, setUniverseError] = useState<string | null>(null);
  const [selected, setSelected] = useState<string>("");
  const [selectorOpen, setSelectorOpen] = useState(false);
  const [search, setSearch] = useState("");
  const [output, setOutput] = useState<EngineOutput | null>(null);
  const [error, setError] = useState<{ message: string; code?: string } | null>(null);
  const [loading, setLoading] = useState(false);
  const [auto, setAuto] = useState(true);
  const [lastFetchAt, setLastFetchAt] = useState<number | null>(null);
  const [fromCache, setFromCache] = useState(false);
  const [persistedAlerts, setPersistedAlerts] = useState<AlertRow[]>([]);
  const [now, setNow] = useState(() => Date.now());
  const [showDiagnostics, setShowDiagnostics] = useState(false);
  const inFlight = useRef(false);

  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 5_000);
    return () => window.clearInterval(timer);
  }, []);

  const loadUniverse = useCallback(async () => {
    try {
      const response = await apiFetch("/api/instruments", {
        cache: "no-store",
        signal: AbortSignal.timeout(180_000),
      });
      const json = (await response.json()) as UniverseResponse;
      if (!response.ok || !json.ok || !json.universe) {
        setUniverseError(json.error ?? "Instrument master unavailable from Upstox.");
        setShowDiagnostics(true);
        return;
      }
      setUniverse(json.universe);
      setUniverseError(null);
      if (!selected && json.universe.underlyings.length) {
        const preferred =
          json.universe.underlyings.find((u) => u.name.trim().toUpperCase() === "NIFTY 50") ??
          json.universe.underlyings.find((u) => u.universe === "index") ??
          json.universe.underlyings[0];
        setSelected(preferred.underlyingKey);
      }
      if (!json.universe.underlyings.length) {
        setUniverseError(
          "The instrument master loaded but contained no derivative-backed underlyings. This usually means the master file was truncated or the segment layout changed.",
        );
        setShowDiagnostics(true);
      }
    } catch (error) {
      setUniverseError(
        error instanceof DOMException && error.name === "TimeoutError"
          ? "Instrument master request timed out after 180s."
          : "Instrument master request failed.",
      );
      setShowDiagnostics(true);
    }
  }, [selected]);

  useEffect(() => {
    void loadUniverse();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const loadEngine = useCallback(
    async (force: boolean, instrumentKey: string) => {
      if (!instrumentKey || inFlight.current) return;
      inFlight.current = true;
      setLoading(true);
      try {
        const response = await apiFetch(
          `/api/engine?instrument=${encodeURIComponent(instrumentKey)}${force ? "&refresh=1" : ""}`,
          { cache: "no-store", signal: AbortSignal.timeout(180_000) },
        );
        const json = (await response.json()) as EngineResponse;
        if (!response.ok || !json.ok || !json.output) {
          setError({ message: json.error ?? "Engine evaluation failed.", code: json.code });
          setShowDiagnostics(true);
          return;
        }
        setOutput(json.output);
        setError(null);
        setLastFetchAt(Date.now());
        setFromCache(Boolean(json.meta?.fromCache));
        void loadAlerts(instrumentKey);
      } catch (error) {
        setError({
          message:
            error instanceof DOMException && error.name === "TimeoutError"
              ? "Engine evaluation exceeded 180s. Provider calls did not complete — run connection diagnostics to see which endpoint is slow or failing."
              : "Network failure while evaluating the engine. No fallback data is shown.",
        });
        setShowDiagnostics(true);
      } finally {
        inFlight.current = false;
        setLoading(false);
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [],
  );

  const loadAlerts = async (instrumentKey: string) => {
    try {
      const response = await apiFetch(`/api/alerts?instrument=${encodeURIComponent(instrumentKey)}`);
      const json = (await response.json()) as { ok?: boolean; alerts?: AlertRow[] };
      if (json.ok && json.alerts) setPersistedAlerts(json.alerts);
    } catch {
      // Alerts are derived from the engine output as well; persistence failure is non-fatal.
    }
  };

  useEffect(() => {
    if (!selected) return;
    setOutput(null);
    setPersistedAlerts([]);
    void loadEngine(true, selected);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selected]);

  useEffect(() => {
    if (!auto || !selected) return;
    const timer = window.setInterval(() => {
      void loadEngine(true, selected);
    }, 10_000);
    return () => window.clearInterval(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [auto, selected]);

  const logout = async () => {
    try {
      await apiFetch("/api/auth/session", { method: "DELETE" });
    } catch {
      // Local teardown still happens; the server row is revoked on the next request.
    }
    setSessionHandle(null);
    onDisconnect();
  };

  const filtered = useMemo(() => {
    const list = universe?.underlyings ?? [];
    const query = search.trim().toLowerCase();
    if (!query) return list;
    return list.filter((item) => `${item.symbol} ${item.name}`.toLowerCase().includes(query));
  }, [universe, search]);

  const indices = filtered.filter((item) => item.universe === "index");
  const stocks = filtered.filter((item) => item.universe === "stock");
  const selectedInstrument = universe?.underlyings.find((item) => item.underlyingKey === selected) ?? null;

  const mergedAlerts: EngineAlert[] = useMemo(() => {
    const fromEngine = output?.alerts ?? [];
    const known = new Set(fromEngine.map((alert) => alert.id));
    const persisted: EngineAlert[] = persistedAlerts
      .filter((alert) => !known.has(alert.id))
      .map((alert) => ({
        id: alert.id,
        instrumentKey: selected,
        levelId: null,
        type: alert.type,
        severity: alert.severity,
        title: alert.title,
        evidence: alert.evidence,
        dataTimestamp: alert.dataTimestamp,
        createdAt: alert.createdAt,
        dedupeKey: alert.id,
      }));
    return [...fromEngine, ...persisted].slice(0, 30);
  }, [output, persistedAlerts, selected]);

  const spotValue = output?.spot ?? null;
  const changeTone = (output?.spotChangePct ?? 0) >= 0 ? "text-support" : "text-resistance";

  return (
    <div>
      <header className="sticky-safe sticky top-0 z-30 border-b border-line/80 bg-ink-950/95 backdrop-blur">
        <div className="mx-auto max-w-[1600px] px-3 pb-2 pt-2 sm:px-6 sm:pb-2.5">
          {/* Row 1 — brand + session controls */}
          <div className="flex items-center justify-between gap-2">
            <div className="flex min-w-0 items-center gap-2">
              <BrandMark className="h-7 w-7 shrink-0 sm:h-8 sm:w-8" />
              <div className="min-w-0">
                <div className="flex items-baseline gap-1.5">
                  <span className="truncate text-[11px] font-semibold tracking-[0.14em] text-frost sm:text-[13px] sm:tracking-[0.16em]">
                    DYNAMIC ENGINE
                  </span>
                  <span className="rounded border border-cyan/40 bg-cyan/10 px-1 py-0.5 font-mono text-[8px] text-cyan sm:text-[9px]">V3.2</span>
                </div>
                <p className="hidden text-[9px] uppercase tracking-[0.16em] text-mist sm:block">
                  Price-action-first intelligence terminal
                </p>
              </div>
            </div>

            <div className="flex shrink-0 items-center gap-1">
              <Badge tone={output?.clock.marketClosed ? "amber" : "support"} className="whitespace-nowrap">
                <span className={`h-1.5 w-1.5 rounded-full ${output?.clock.marketClosed ? "bg-amber" : "bg-support live-dot"}`} />
                <span className="hidden xs:inline">{output ? (output.clock.marketClosed ? "HIST" : "LIVE") : "WAIT"}</span>
                <span className="xs:hidden">{output ? (output.clock.marketClosed ? "H" : "L") : "…"}</span>
              </Badge>
              {output ? (
                <Badge
                  tone={output.quality.confidenceLabel === "High" ? "support" : output.quality.confidenceLabel === "Moderate" ? "amber" : "resistance"}
                  className="hidden whitespace-nowrap sm:inline-flex"
                >
                  coverage {output.quality.coveragePct}%
                </Badge>
              ) : null}
              <div className="flex items-center gap-1 border-l border-line pl-1 sm:hidden">
                <button
                  type="button"
                  onClick={() => setAuto((value) => !value)}
                  aria-label={auto ? "Disable auto refresh" : "Enable auto refresh"}
                  className={`rounded border px-1.5 py-1 font-mono text-[9px] uppercase ${
                    auto ? "border-cyan/50 bg-cyan/10 text-cyan" : "border-line bg-ink-800 text-mist"
                  }`}
                >
                  auto
                </button>
                <button
                  type="button"
                  onClick={() => selected && loadEngine(true, selected)}
                  disabled={loading || !selected}
                  aria-label="Refresh engine evaluation"
                  className="rounded border border-line bg-ink-800 px-1.5 py-1 font-mono text-[9px] uppercase text-mist disabled:opacity-40"
                >
                  {loading ? "…" : "ref"}
                </button>
                <button
                  type="button"
                  onClick={() => setShowDiagnostics((value) => !value)}
                  aria-label="Toggle diagnostics"
                  className={`rounded border px-1.5 py-1 font-mono text-[9px] uppercase ${
                    showDiagnostics ? "border-amber/60 bg-amber/10 text-amber" : "border-line bg-ink-800 text-mist"
                  }`}
                >
                  diag
                </button>
                <button
                  type="button"
                  onClick={logout}
                  aria-label="Disconnect Upstox session"
                  className="rounded border border-resistance/30 bg-resistance/10 px-1.5 py-1 font-mono text-[9px] uppercase text-resistance"
                >
                  out
                </button>
              </div>
            </div>
          </div>

          {/* Row 2 — instrument selector + desktop controls */}
          <div className="mt-2 flex flex-wrap items-center gap-1.5">
            <div className="relative w-full sm:w-auto">
              <button
                type="button"
                onClick={() => setSelectorOpen((value) => !value)}
                aria-expanded={selectorOpen}
                aria-label="Select instrument"
                className="flex w-full items-center justify-between gap-2 rounded border border-line bg-ink-800 px-2.5 py-1.5 text-left transition hover:border-cyan/40 sm:min-w-[230px] sm:w-auto"
              >
                <span className="min-w-0">
                  <span className="block truncate text-[12px] font-semibold text-frost">
                    {selectedInstrument?.name ?? "Select instrument"}
                  </span>
                  <span className="block truncate font-mono text-[9px] uppercase tracking-[0.1em] text-mist">
                    {selectedInstrument
                      ? `${selectedInstrument.exchange} · ${selectedInstrument.universe}${selectedInstrument.lotSize ? ` · lot ${selectedInstrument.lotSize}` : ""}`
                      : universeError
                        ? "universe error"
                        : "loading master…"}
                  </span>
                </span>
                <span className="shrink-0 text-[10px] text-mist">{selectorOpen ? "▲" : "▼"}</span>
              </button>
              {selectorOpen ? (
                <>
                  <div className="fixed inset-0 z-30 bg-ink-950/40" onClick={() => setSelectorOpen(false)} />
                  <div
                    className="absolute left-0 right-0 top-[calc(100%+6px)] z-40 rounded-lg border border-line bg-ink-900 p-2 shadow-2xl sm:right-auto"
                    style={{ width: "min(360px, calc(100vw - 1.5rem))" }}
                  >
                    <input
                      autoFocus
                      value={search}
                      onChange={(event) => setSearch(event.target.value)}
                      placeholder="Search NIFTY 50, BANKNIFTY, RELIANCE…"
                      aria-label="Search instruments"
                      className="w-full rounded border border-line bg-ink-950 px-2 py-1.5 text-[11px] text-frost outline-none placeholder:text-line-bright focus:border-cyan/50"
                    />
                    <div className="mt-1.5 max-h-[min(60vh,340px)] overflow-y-auto">
                      {[
                        { label: `Indices · ${indices.length}`, items: indices },
                        { label: `F&O stocks · ${stocks.length}`, items: stocks },
                      ].map((group) => (
                        <div key={group.label}>
                          <div className="label-xs px-1 py-1">{group.label}</div>
                          {group.items.length === 0 ? <div className="px-1 pb-1 text-[10px] text-line-bright">none</div> : null}
                          {group.items.map((item) => (
                            <button
                              key={item.underlyingKey}
                              type="button"
                              onClick={() => {
                                setSelected(item.underlyingKey);
                                setSelectorOpen(false);
                                setSearch("");
                              }}
                              className={`flex w-full items-center justify-between gap-2 rounded px-2 py-1.5 text-left hover:bg-ink-800 ${
                                item.underlyingKey === selected ? "bg-cyan/10" : ""
                              }`}
                            >
                              <span className="truncate text-[11px] text-frost">{item.name}</span>
                              <span className="shrink-0 font-mono text-[9px] text-mist">{item.symbol}</span>
                            </button>
                          ))}
                        </div>
                      ))}
                    </div>
                    <div className="mt-1 border-t border-line/60 px-1 pt-1 font-mono text-[9px] text-line-bright">
                      {universe
                        ? `${universe.underlyings.length} resolved underlyings · master ${formatTimestamp(Date.parse(universe.fetchedAt))}`
                        : universeError ?? "master loading"}
                    </div>
                  </div>
                </>
              ) : null}
            </div>

            <div className="hidden flex-1 flex-wrap items-center justify-end gap-1.5 sm:flex">
              {output ? <Badge tone="neutral">{output.clock.session}</Badge> : null}
              {output ? (
                <Badge tone={output.quality.confidenceLabel === "High" ? "support" : output.quality.confidenceLabel === "Moderate" ? "amber" : "resistance"}>
                  coverage {output.quality.coveragePct}%
                </Badge>
              ) : null}
              {output ? (
                <Badge
                  tone={
                    output.diagnostics.sources.filter((source) => source.ok).length === output.diagnostics.sources.length
                      ? "support"
                      : output.diagnostics.sources.some((source) => source.ok)
                        ? "amber"
                        : "resistance"
                  }
                >
                  api {output.diagnostics.sources.filter((source) => source.ok).length}/{output.diagnostics.sources.length}
                </Badge>
              ) : null}
              <button
                type="button"
                onClick={() => setAuto((value) => !value)}
                className={`rounded border px-2 py-1 font-mono text-[9px] uppercase tracking-[0.1em] transition ${
                  auto ? "border-cyan/50 bg-cyan/10 text-cyan" : "border-line bg-ink-800 text-mist"
                }`}
              >
                auto 10s {auto ? "on" : "off"}
              </button>
              <button
                type="button"
                onClick={() => setShowDiagnostics((value) => !value)}
                className={`rounded border px-2 py-1 font-mono text-[9px] uppercase tracking-[0.1em] transition ${
                  showDiagnostics ? "border-amber/60 bg-amber/10 text-amber" : "border-line bg-ink-800 text-mist hover:text-frost"
                }`}
              >
                diagnostics
              </button>
              <button
                type="button"
                onClick={() => selected && loadEngine(true, selected)}
                disabled={loading || !selected}
                className="rounded border border-line bg-ink-800 px-2 py-1 font-mono text-[9px] uppercase tracking-[0.1em] text-mist transition hover:text-frost disabled:opacity-40"
              >
                {loading ? "evaluating…" : "refresh"}
              </button>
              <div className="ml-1 flex items-center gap-2 border-l border-line pl-2">
                <div className="hidden text-right lg:block">
                  <div className="max-w-[150px] truncate text-[10px] font-medium text-frost">{session.profile?.userName ?? "Upstox session"}</div>
                  <div className="font-mono text-[9px] text-mist">
                    {session.profile?.broker ?? "broker"} · {session.profile?.upstoxUserId ?? "—"}
                  </div>
                </div>
                <button
                  type="button"
                  onClick={logout}
                  className="rounded border border-resistance/30 bg-resistance/10 px-2 py-1 font-mono text-[9px] uppercase tracking-[0.1em] text-resistance hover:bg-resistance/20"
                >
                  disconnect
                </button>
              </div>
            </div>
          </div>

          {/* Row 3 — mobile section rail */}
          {output ? (
            <nav aria-label="Terminal sections" className="rail mt-2 sm:hidden">
              {[
                { id: "section-levels", label: "Levels" },
                { id: "section-chart", label: "Chart" },
                { id: "section-options", label: "Options" },
                { id: "section-flow", label: "Order flow" },
                { id: "section-volume", label: "Volume" },
                { id: "section-quality", label: "Quality" },
                { id: "section-diagnostics", label: "Diagnostics" },
              ].map((item) => (
                <a
                  key={item.id}
                  href={`#${item.id}`}
                  className="rounded border border-line bg-ink-800 px-2 py-1 font-mono text-[9px] uppercase tracking-[0.1em] text-mist active:bg-ink-700"
                >
                  {item.label}
                </a>
              ))}
            </nav>
          ) : null}
        </div>
      </header>

      <div className="pb-safe mx-auto max-w-[1600px] px-3 py-3 sm:px-6 sm:py-4">
        {error ? (
          <div className="mb-4 rounded-lg border border-resistance/40 bg-resistance/10 p-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <div className="text-[12px] font-semibold text-resistance">
                  {error.code === "TOKEN_REJECTED" ? "Upstox session rejected" : "Engine evaluation unavailable"}
                </div>
                <p className="mt-0.5 text-[11px] leading-5 text-frost/80">{error.message}</p>
              </div>
              <div className="flex gap-2">
                {error.code === "TOKEN_REJECTED" ? (
                  <button type="button" onClick={logout} className="rounded border border-resistance/50 px-2 py-1 text-[10px] uppercase tracking-[0.1em] text-resistance">
                    reconnect
                  </button>
                ) : (
                  <button
                    type="button"
                    onClick={() => selected && loadEngine(true, selected)}
                    className="rounded border border-line px-2 py-1 text-[10px] uppercase tracking-[0.1em] text-mist hover:text-frost"
                  >
                    retry
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => setShowDiagnostics(true)}
                  className="rounded border border-amber/40 bg-amber/10 px-2 py-1 text-[10px] uppercase tracking-[0.1em] text-amber"
                >
                  diagnose
                </button>
              </div>
            </div>
            <p className="mt-1.5 text-[10px] leading-4 text-line-bright">
              No mock or substitute market data is ever displayed. Modules with failed provider calls are reported as
              unavailable in the data-quality panel.
            </p>
          </div>
        ) : null}

        {universeError ? (
          <div className="mb-4 rounded-lg border border-amber/40 bg-amber/10 p-3 text-[11px] leading-5 text-amber">
            Instrument master: {universeError} — the engine cannot resolve contracts without the official Upstox instrument
            master. Nothing is hardcoded.
          </div>
        ) : null}

        {output && output.diagnostics.sources.some((source) => !source.ok) ? (
          <div className="mb-4 rounded-lg border border-amber/40 bg-amber/10 p-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="text-[11px] font-semibold text-amber">
                {output.diagnostics.sources.filter((source) => !source.ok).length} provider call(s) failed — affected modules are
                degraded, not filled in
              </div>
              <button
                type="button"
                onClick={() => setShowDiagnostics(true)}
                className="rounded border border-amber/50 px-2 py-1 text-[10px] uppercase tracking-[0.1em] text-amber"
              >
                run diagnostics
              </button>
            </div>
            <ul className="mt-1 space-y-0.5 text-[10px] leading-4 text-frost/80">
              {output.diagnostics.sources
                .filter((source) => !source.ok)
                .map((source, index) => (
                  <li key={`${source.endpoint}-${index}`}>
                    • <span className="font-mono">{source.endpoint}</span> → {source.error}
                  </li>
                ))}
            </ul>
          </div>
        ) : null}

        {showDiagnostics ? (
          <div className="mb-4">
            <ConnectionDiagnostics instrumentKey={selected || output?.instrument.instrumentKey || ""} autoRun={!output} />
          </div>
        ) : null}

        {output ? (
          <>
            <section className="panel mb-3 px-3 py-3 sm:mb-4 sm:px-4">
              <div className="grid grid-cols-2 gap-x-3 gap-y-3 sm:grid-cols-3 lg:grid-cols-4 xl:grid-cols-7">
                <div className="col-span-2 sm:col-span-1">
                  <div className="label-xs">{output.instrument.symbol} · CMP</div>
                  <div className={`tabular mt-0.5 text-xl font-semibold sm:text-2xl ${changeTone}`}>{formatPrice(spotValue)}</div>
                  <div className="mt-0.5 font-mono text-[10px] text-mist">
                    {formatPct(output.spotChangePct)} · {output.spotTimestamp ? formatTimestamp(output.spotTimestamp) : "ts unavailable"}
                  </div>
                </div>
                <Metric label="futures" value={formatPrice(output.basis.futuresLtp)} sub={output.basis.futuresSymbol ?? "no contract resolved"} />
                <Metric
                  label="basis"
                  value={formatSigned(output.basis.basis)}
                  sub={`mapping ${output.basis.quality} · σ ${output.basis.basisStdDev === null ? "—" : output.basis.basisStdDev.toFixed(2)}`}
                  valueClass={(output.basis.basis ?? 0) >= 0 ? "text-support" : "text-resistance"}
                />
                <Metric label="options expiry" value={output.options.expiry ?? "—"} sub={output.options.available ? `ATM ${formatPrice(output.options.atmStrike, 0)} · PCR ${output.options.nearLevelOi.pcr === null ? "—" : output.options.nearLevelOi.pcr.toFixed(2)}` : "chain unavailable"} />
                <Metric label="session profile" value={output.volumeProfile.available ? formatPrice(output.volumeProfile.poc) : "—"} sub={output.volumeProfile.available ? `POC (futures) · VA ${formatPrice(output.volumeProfile.val)}–${formatPrice(output.volumeProfile.vah)}` : "no traded volume"} />
                <Metric
                  label="structure timeframe"
                  value={output.diagnostics.structureTimeframe ?? "5m"}
                  sub={`EMA/level anchors from ${output.diagnostics.structureTimeframe ?? "5m"} completed candles`}
                />
                <Metric label="last evaluation" value={lastFetchAt ? timeAgo(lastFetchAt, now) : "—"} sub={`${output.diagnostics.computationMs}ms compute · ${fromCache ? "coalesced" : "fresh run"}`} />
                <Metric label="api budget" value={`${output.scheduler.windows.lastMinute}/min`} sub={`${output.scheduler.cacheHits} cache · ${output.scheduler.deduped} deduped · ${output.scheduler.rateLimited} throttled`} />
              </div>
              <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 border-t border-line/60 pt-2 font-mono text-[9px] uppercase leading-4 tracking-[0.08em] text-line-bright">
                <span>engine generated {formatDateTime(output.generatedAt)}</span>
                <span>last completed session {output.anchors.currentDayDate ?? "—"}</span>
                <span>PDH/PDL/PDC {formatPrice(output.anchors.previousDayHigh)} / {formatPrice(output.anchors.previousDayLow)} / {formatPrice(output.anchors.previousDayClose)}</span>
                <span>OR {output.anchors.openingRangeStatus} {formatPrice(output.anchors.openingRangeLow)}–{formatPrice(output.anchors.openingRangeHigh)}</span>
                <span>{output.clock.note}</span>
              </div>
            </section>

            <div id="section-chart" className="grid scroll-mt-32 gap-4 xl:grid-cols-[1.6fr_1fr]">
              <PriceChart instrumentKey={output.instrument.instrumentKey} output={output} />
              <div className="space-y-4">
                <section className="panel px-4 py-3">
                  <div className="flex items-center justify-between">
                    <h2 className="text-sm font-semibold text-frost">Level selection</h2>
                    <Badge tone={output.noQualifiedLevel ? "amber" : "cyan"}>
                      {output.levels.filter((level) => level.available).length}/4 slots qualified
                    </Badge>
                  </div>
                  <p className="mt-1 text-[10px] leading-4 text-mist">
                    Immediate and primary levels are selected from qualified price-action structures only. Empty slots are
                    reported, never filled.
                  </p>
                  {output.noQualifiedLevel ? (
                    <div className="mt-2 rounded border border-amber/40 bg-amber/10 px-2 py-1.5 text-[10px] leading-4 text-amber">
                      {output.noQualifiedLevel}
                    </div>
                  ) : null}
                  <div className="mt-2 grid grid-cols-1 gap-2 min-[420px]:grid-cols-2">
                    {output.levels.map((level) => (
                      <div key={level.slot} className="rounded border border-line/70 bg-ink-900/50 px-2 py-1.5">
                        <div className="label-xs">{level.label}</div>
                        <div className={`tabular mt-0.5 text-sm ${level.available ? (level.side === "support" ? "text-support" : "text-resistance") : "text-line-bright"}`}>
                          {level.available ? formatPrice(level.price) : "no qualified level"}
                        </div>
                        <div className="mt-0.5 flex items-center justify-between font-mono text-[9px] text-mist">
                          <span>{level.available ? `${level.score?.toFixed(1) ?? "—"}/100` : "—"}</span>
                          <span>{level.available ? `${level.timeframe} · ${level.coveragePct}%` : "—"}</span>
                        </div>
                      </div>
                    ))}
                  </div>
                </section>
                <section className="panel px-4 py-3">
                  <h2 className="text-sm font-semibold text-frost">Session integrity</h2>
                  <div className="mt-2 space-y-1.5 font-mono text-[10px] text-mist">
                    <div className="flex justify-between gap-2"><span>mode</span><span className="text-frost">{output.mode.toUpperCase()} · {output.clock.session}</span></div>
                    <div className="flex justify-between gap-2"><span>exchange status</span><span className="text-frost">{output.clock.providerStatus ?? "provider status unavailable (clock-derived)"}</span></div>
                    <div className="flex justify-between gap-2"><span>fallback price source</span><span className="text-frost">{output.fallbackPriceSource}</span></div>
                    <div className="flex justify-between gap-2"><span>structure timeframe</span><span className="text-frost">confirmed swings only</span></div>
                    <div className="flex justify-between gap-2"><span>session state</span><span className="text-frost">{output.anchors.openingRangeStatus} opening range</span></div>
                    <div className="flex justify-between gap-2"><span>token storage</span><span className="max-w-[62%] text-right text-frost">{session.tokenStorage}</span></div>
                    <div className="flex justify-between gap-2">
                      <span>auth transport</span>
                      <span className="text-frost">
                        {session.transport === "body"
                          ? "opaque handle (request body)"
                          : session.transport === "cookie"
                            ? "HttpOnly cookie"
                            : session.transport === "header"
                              ? "opaque handle (header)"
                              : "in-memory handle"}
                      </span>
                    </div>
                    <div className="flex justify-between gap-2"><span>session expires</span><span className="text-frost">{formatDateTime(session.expiresAt)}</span></div>
                  </div>
                </section>
              </div>
            </div>

            <section id="section-levels" className="mt-4 grid scroll-mt-32 grid-cols-1 gap-3 md:grid-cols-2 xl:grid-cols-4">
              {buildDisplayLevels(output.levels, output.secondaryZones ?? [], spotValue).map((entry) => (
                <LevelCard
                  key={`${entry.slot}-${entry.level.id ?? "empty"}`}
                  level={{ ...entry.level, slot: entry.slot, label: entry.label }}
                  cmp={spotValue}
                  options={output.options}
                  promoted={Boolean(entry.promotedFrom)}
                />
              ))}
            </section>

            <div className="mt-4 grid grid-cols-1 gap-4 xl:grid-cols-2">
              <div id="section-options" className="scroll-mt-32"><OptionsPanel options={output.options} /></div>
              <div><VelocityPanel options={output.options} /></div>
              <div id="section-flow" className="scroll-mt-32"><OrderFlowPanel output={output} /></div>
              <div id="section-volume" className="scroll-mt-32"><VolumeProfilePanel profile={output.volumeProfile} /></div>
              <div id="section-quality" className="scroll-mt-32"><QualityPanel quality={output.quality} scheduler={output.scheduler} /></div>
              <div><AlertsPanel alerts={mergedAlerts} /></div>
              <div><HistoryPanel output={output} /></div>
              <div><ValidationPanel instrumentKey={output.instrument.instrumentKey} /></div>
              <div><AlignmentPanel alignment={output.indexAlignment} /></div>
            </div>
            <div id="section-diagnostics" className="mt-4 scroll-mt-32">
              <DiagnosticsPanel output={output} />
            </div>
            <footer className="mt-6 flex flex-col gap-2 border-t border-line/60 pt-3 text-[10px] leading-4 text-line-bright sm:flex-row sm:items-center sm:justify-between">
              <span>
                DYNAMIC ENGINE V3 · real Upstox data only · no fabricated market values · scores are evidence-normalised
                strength, not rejection probability. Broker tokens are decrypted only on the server; Disconnect revokes
                every stored session. One authenticated account per request — no shared fallback.
              </span>
              <span className="font-mono">
                {output.instrument.instrumentKey} · master {formatNumber(universe?.totalInstruments ?? null)} instruments · {output.diagnostics.sources.filter((s) => s.ok).length}/{output.diagnostics.sources.length} sources ok
              </span>
            </footer>
          </>
        ) : (
          <div className="space-y-4">
            {loading || (!selected && !universeError && !error) ? (
              <div className="panel animate-pulse p-6">
                <div className="label-xs">resolving live evidence</div>
                <div className="mt-2 h-6 w-64 rounded bg-ink-800" />
                <div className="mt-4 grid gap-3 sm:grid-cols-4">
                  {[0, 1, 2, 3].map((index) => (
                    <div key={index} className="h-24 rounded border border-line/60 bg-ink-900/60" />
                  ))}
                </div>
                <p className="mt-4 text-[11px] leading-5 text-mist">
                  Fetching Upstox instrument master, candles, quotes, option chain and futures volume before publishing any
                  value. No placeholder prices are rendered while data is in flight. The first evaluation is the slowest
                  (full historical ingest); later cycles reuse cached provider responses.
                </p>
                {selected ? (
                  <p className="mt-2 font-mono text-[10px] text-line-bright">
                    instrument {selected} · provider calls in progress · diagnostics will open automatically on failure
                  </p>
                ) : null}
              </div>
            ) : (
              <div className="panel p-6">
                <StatusBadge status="missing" />
                <h2 className="mt-2 text-sm font-semibold text-frost">
                  {!selected ? "No instrument could be resolved" : "No engine output published yet"}
                </h2>
                <p className="mt-1 text-[11px] leading-5 text-mist">
                  {universeError ??
                    error?.message ??
                    "Select an instrument and trigger an evaluation. The engine will not display any level, score or OI value until real provider evidence is available."}
                </p>
                <button
                  type="button"
                  onClick={() => selected && loadEngine(true, selected)}
                  className="mt-3 rounded border border-cyan/40 bg-cyan/10 px-3 py-1.5 text-[11px] uppercase tracking-[0.1em] text-cyan"
                >
                  Evaluate now
                </button>
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
