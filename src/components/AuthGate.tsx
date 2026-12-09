"use client";

import { useEffect, useMemo, useState } from "react";
import { Badge, BrandMark, EmptyState } from "@/components/ui";
import type { TestReport } from "@/lib/engine/selfTests";
import { apiFetch, setSessionHandle } from "@/lib/ui/apiClient";
import type { TerminalSession } from "@/components/Terminal";

type ClockPayload = {
  ist: string;
  session: string;
  marketClosed: boolean;
  lastSessionDate: string;
  note: string;
  nextSessionOpen: string;
  weekday: string;
};

type SessionNotice = { event: string; at: string; message: string } | null;

const MODULES = [
  {
    id: "01",
    name: "Price-Action Candidate Generator",
    role: "Decides WHERE a level exists",
    detail: "Confirmed 1m/5m/15m fractal pivots, ATR displacement filter, supply/demand zones, equal highs/lows, PDH/PDL/PDC and opening range anchors, zone clustering.",
    deps: "Historical + intraday candles V3 · daily candles",
  },
  {
    id: "02",
    name: "Futures-to-Spot Mapping",
    role: "Projects volume evidence onto spot",
    detail: "Synchronised basis = futures LTP − spot LTP; mapped level = futures level − basis. Mapping confidence degrades on timestamp skew, basis instability, contract rollover or stale legs.",
    deps: "Full market quote · futures intraday candles",
  },
  {
    id: "03",
    name: "Options Intelligence",
    role: "Explains pressure, never creates structure",
    detail: "Expiry and ATM resolution from the contract master, ATM ±10 strikes, timestamped OI observation, rolling OI velocity from stored snapshots, delta-adjusted premium residual, order-book imbalance.",
    deps: "Option chain V2 · Greeks V3 · depth",
  },
  {
    id: "04",
    name: "Volume Profile & Absorption",
    role: "Locates accepted value",
    detail: "Session-correct futures profile: POC, VAH/VAL, HVN/LVN, VWAP and σ bands from completed candles. OHLCV allocation is disclosed; a narrow high-volume candle alone never proves absorption.",
    deps: "Futures 1m intraday · basis mapping",
  },
  {
    id: "05",
    name: "Dynamic Strength Scoring",
    role: "Makes every point explainable",
    detail: "Fixed 35 / 25 / 20 / 20 pillar architecture with per-component availability. Missing evidence is never scored as zero — coverage is published and provisional scores are flagged.",
    deps: "Modules 1–4 + live quote reaction",
  },
  {
    id: "06",
    name: "State Machine & Breakout / Trap",
    role: "Separates strength from behaviour",
    detail: "Persistence-confirmed strength trend with ±4 hysteresis, reaction classification, nine-state lifecycle, role-reversal validation, completed-candle breakout/retest logic and liquidity-sweep assessment.",
    deps: "Score history · completed candles",
  },
  {
    id: "07",
    name: "Data Quality & Confidence",
    role: "Refuses to overstate certainty",
    detail: "Per-source freshness thresholds, timestamp validation, candle completeness and mapping quality. Confidence describes evidence completeness — never a rejection probability.",
    deps: "Every upstream module",
  },
];

const CAPABILITIES = [
  { label: "Historical candles", api: "Historical Candle V3", endpoint: "/v3/historical-candle", status: "live" },
  { label: "Current session candles", api: "Intraday Candle V3", endpoint: "/v3/historical-candle/intraday", status: "live" },
  { label: "Prices & depth", api: "Full Market Quote V2 · LTP V3", endpoint: "/v2/market-quote/quotes", status: "live" },
  { label: "Option chain", api: "Option Chain V2", endpoint: "/v2/option/chain", status: "live" },
  { label: "Option Greeks", api: "Option Greek V3", endpoint: "/v3/market-quote/option-greek", status: "live" },
  { label: "Identity validation", api: "User Profile V2", endpoint: "/v2/user/profile", status: "live" },
  { label: "Contract master", api: "Instrument master (gzip JSON)", endpoint: "assets.upstox.com", status: "live" },
  { label: "Streaming transport", api: "Market Data Feed V3 WebSocket", endpoint: "REST quote path used instead", status: "unavailable" },
  { label: "Historical OI / order book", api: "Not published by Upstox", endpoint: "—", status: "unavailable" },
  { label: "Index constituents & weights", api: "Not exposed by documented APIs", endpoint: "—", status: "unavailable" },
];

export function AuthGate({
  onAuthenticated,
}: {
  onAuthenticated: (handle: string, session: TerminalSession) => Promise<void> | void;
}) {
  const [token, setToken] = useState("");
  const [showToken, setShowToken] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [clock, setClock] = useState<ClockPayload | null>(null);
  const [notice, setNotice] = useState<SessionNotice>(null);
  const [configWarning, setConfigWarning] = useState<string | null>(null);
  const [tests, setTests] = useState<TestReport | null>(null);
  const [testsError, setTestsError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    const loadClock = async () => {
      try {
        const response = await fetch("/api/system", { cache: "no-store" });
        const json = (await response.json()) as {
          clock?: ClockPayload;
          sessionNotice?: SessionNotice;
          configuration?: { tokenKeySource?: string; warning?: string | null };
        };
        if (!cancelled && json.clock) setClock(json.clock);
        if (!cancelled && json.sessionNotice) setNotice(json.sessionNotice);
        if (!cancelled) setConfigWarning(json.configuration?.warning ?? null);
      } catch {
        // Clock is a convenience display; failure does not block connection.
      }
    };
    const loadTests = async () => {
      try {
        const response = await fetch("/api/self-test", { cache: "no-store" });
        const json = (await response.json()) as { report?: TestReport; error?: string };
        if (!cancelled) {
          if (json.report) setTests(json.report);
          else setTestsError(json.error ?? "Engine tests did not return a report.");
        }
      } catch {
        if (!cancelled) setTestsError("Engine tests could not be executed in this environment.");
      }
    };
    void loadClock();
    void loadTests();
    const timer = window.setInterval(loadClock, 30_000);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, []);

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const response = await apiFetch("/api/auth/session", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ accessToken: token }),
      });
      const json = (await response.json()) as {
        ok?: boolean;
        error?: string;
        handle?: string;
        session?: TerminalSession;
      };
      if (!response.ok || !json.ok) {
        setError(json.error ?? "Token validation failed.");
        return;
      }
      if (!json.session) {
        setError(
          "Upstox accepted the token, but the engine did not return a session view. Nothing was displayed because no authenticated session exists.",
        );
        return;
      }
      // Adopt the opaque handle when present, but never block the terminal on a second
      // round-trip: the engine call itself reports any transport problem precisely,
      // and the server can also resolve the single-tenant session without a credential.
      if (json.handle) setSessionHandle(json.handle);
      setToken("");
      await onAuthenticated(json.handle ?? "", json.session);
    } catch {
      setError("Network failure while validating the token. The token was not stored.");
    } finally {
      setBusy(false);
    }
  };

  const summary = useMemo(() => {
    if (!tests) return null;
    return { total: tests.total, passed: tests.passed, failed: tests.failed, durationMs: tests.durationMs };
  }, [tests]);

  return (
    <div className="mx-auto max-w-[1500px] px-3 pb-12 sm:px-6 sm:pb-16 lg:px-8">
      <header className="sticky top-0 z-30 -mx-3 mb-6 border-b border-line/80 bg-ink-950/90 px-3 py-2.5 backdrop-blur sm:-mx-6 sm:mb-8 sm:px-6 sm:py-3 lg:-mx-8 lg:px-8">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex min-w-0 items-center gap-2 sm:gap-3">
            <BrandMark className="h-7 w-7 shrink-0 sm:h-8 sm:w-8" />
            <div>
              <div className="flex items-baseline gap-2">
                <span className="text-sm font-semibold tracking-[0.18em] text-frost">DYNAMIC ENGINE</span>
                <span className="rounded border border-cyan/40 bg-cyan/10 px-1.5 py-0.5 font-mono text-[10px] text-cyan">V3</span>
              </div>
              <p className="text-[10px] uppercase tracking-[0.18em] text-mist">Price-action-first S/R intelligence · NSE / BSE</p>
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-1.5 sm:gap-2">
            <Badge tone={clock?.marketClosed ? "amber" : "support"}>
              <span className={`h-1.5 w-1.5 rounded-full ${clock?.marketClosed ? "bg-amber" : "bg-support live-dot"}`} />
              {clock ? (clock.marketClosed ? `Market closed · ${clock.session}` : "Market open") : "Clock sync…"}
            </Badge>
            <Badge tone="neutral" className="hidden sm:inline-flex">{clock?.ist ?? "IST —"}</Badge>
            <a
              href="#connect"
              className="rounded border border-cyan/40 bg-cyan/10 px-3 py-1.5 text-[11px] font-semibold uppercase tracking-[0.12em] text-cyan transition hover:bg-cyan/20"
            >
              Connect Upstox
            </a>
          </div>
        </div>
      </header>

      <section className="grid gap-6 lg:grid-cols-[1.35fr_1fr]">
        <div className="panel relative overflow-hidden p-4 sm:p-6 lg:p-8">
          <div className="pointer-events-none absolute -right-24 -top-24 h-64 w-64 rounded-full bg-cyan/10 blur-3xl" />
          <Badge tone="cyan">Live evidence terminal · token gated</Badge>
          <h1 className="mt-3 max-w-2xl text-[1.6rem] font-semibold leading-tight tracking-tight text-frost sm:mt-4 sm:text-3xl lg:text-[2.6rem]">
            Price action defines the level.
            <span className="block text-cyan">Options, futures flow and volume define how it behaves.</span>
          </h1>
          <p className="mt-3 max-w-2xl text-[13px] leading-6 text-mist sm:mt-4 sm:text-sm">
            DYNAMIC ENGINE monitors structurally valid support and resistance zones across three intraday
            timeframes and continuously re-scores their strength using real Upstox option-chain OI, futures
            basis and depth, session volume profile and live price reaction. Nothing is estimated. When evidence
            is missing, the engine says so and reduces coverage.
          </p>
          <div className="mt-6 grid gap-3 sm:grid-cols-2">
            {[
              { k: "7", v: "Independent quantitative modules", s: "Deterministic, unit-tested calculations" },
              { k: "4", v: "Weighted evidence pillars", s: "PA 35 · Options 25 · Volume 20 · Reaction 20" },
              { k: "0", v: "Fabricated market values", s: "Unavailable inputs are disclosed, never filled" },
              { k: "10s", v: "Target evaluation cycle", s: "Structure updates only on confirmed events" },
            ].map((item) => (
              <div key={item.v} className="rounded-lg border border-line/70 bg-ink-900/60 p-2.5 sm:p-3">
                <div className="tabular text-xl font-semibold text-cyan">{item.k}</div>
                <div className="mt-0.5 text-xs font-medium text-frost">{item.v}</div>
                <div className="mt-0.5 text-[11px] text-mist">{item.s}</div>
              </div>
            ))}
          </div>
          <div className="mt-6 flex flex-wrap items-center gap-2">
            <Badge>NIFTY 50</Badge>
            <Badge>SENSEX</Badge>
            <Badge>BANKNIFTY</Badge>
            <Badge>F&amp;O stocks</Badge>
            <span className="text-[11px] text-mist">Universe resolved dynamically from the Upstox instrument master — no hardcoded keys.</span>
          </div>
        </div>

        <div id="connect" className="panel scroll-mt-24 p-4 sm:p-6">
          <div className="flex items-center justify-between">
            <h2 className="text-sm font-semibold tracking-tight text-frost">Connect daily Upstox session</h2>
            <Badge tone="amber">Required</Badge>
          </div>
          {configWarning ? (
            <div className="mt-3 rounded border border-amber/40 bg-amber/10 px-3 py-2 text-[11px] leading-5 text-amber">
              <div className="font-semibold">Deployment configuration</div>
              <p className="mt-0.5">{configWarning}</p>
            </div>
          ) : null}
          {notice ? (
            <div className="mt-3 rounded border border-amber/40 bg-amber/10 px-3 py-2 text-[11px] leading-5 text-amber">
              <div className="font-semibold">Why am I seeing the connect screen?</div>
              <p className="mt-0.5">{notice.message}</p>
              <p className="mt-0.5 font-mono text-[10px] text-amber/80">{new Date(notice.at).toLocaleString("en-IN", { timeZone: "Asia/Kolkata" })} IST</p>
            </div>
          ) : null}
          <p className="mt-2 text-[12px] leading-5 text-mist">
            The engine has no market data until a valid daily access token is supplied. The token is validated
            against <span className="font-mono text-[11px] text-frost">/v2/user/profile</span>, then sealed
            server-side. It never reaches browser JavaScript, local storage, URLs or logs.
          </p>
          <form onSubmit={submit} className="mt-4 space-y-3">
            <label className="block">
              <span className="label-xs">Upstox access token</span>
              <div className="mt-1 flex overflow-hidden rounded border border-line focus-within:border-cyan/60">
                <input
                  type={showToken ? "text" : "password"}
                  value={token}
                  onChange={(event) => setToken(event.target.value)}
                  autoComplete="off"
                  spellCheck={false}
                  placeholder="eyJhbGciOi…"
                  className="min-w-0 flex-1 bg-ink-900 px-3 py-2 font-mono text-[12px] text-frost outline-none placeholder:text-line-bright"
                />
                <button
                  type="button"
                  onClick={() => setShowToken((s) => !s)}
                  className="border-l border-line bg-ink-800 px-2 text-[10px] uppercase tracking-[0.1em] text-mist hover:text-frost"
                >
                  {showToken ? "Hide" : "Show"}
                </button>
              </div>
            </label>
            {error ? (
              <div className="rounded border border-resistance/40 bg-resistance/10 px-3 py-2 text-[11px] leading-5 text-resistance">
                {error}
              </div>
            ) : null}
            <button
              type="submit"
              disabled={busy || token.trim().length < 20}
              className="w-full rounded bg-cyan px-3 py-2 text-[12px] font-semibold uppercase tracking-[0.14em] text-ink-950 transition hover:bg-cyan/90 disabled:cursor-not-allowed disabled:opacity-40"
            >
              {busy ? "Validating with Upstox…" : "Validate & connect"}
            </button>
          </form>
          <ul className="mt-4 space-y-1.5 text-[11px] leading-5 text-mist">
            <li>• Token encrypted at rest (AES-256-GCM key held outside the client).</li>
            <li>• Opaque in-memory session handle, so blocked cookies cannot break the terminal.</li>
            <li>• Logout revokes the stored token server-side; nothing is written to localStorage.</li>
            <li>• The engine never requests or stores your Upstox password.</li>
            <li>• A rejected token invalidates the session and is never retried with fallback data.</li>
          </ul>
          <div className="mt-4 rounded border border-line bg-ink-900/70 p-3 text-[11px] leading-5 text-mist">
            <div className="font-semibold text-frost">Need a token?</div>
            Generate a daily access token in the Upstox developer console, then paste it here. Tokens expire daily by
            design.
            <a
              href="https://account.upstox.com/developer/apps"
              target="_blank"
              rel="noreferrer"
              className="mt-1 block font-mono text-[11px] text-cyan underline decoration-cyan/40 underline-offset-2"
            >
              account.upstox.com/developer/apps ↗
            </a>
          </div>
          <div className="mt-3 rounded border border-line bg-ink-900/70 p-3 text-[11px] leading-5 text-mist">
            <span className="font-semibold text-frost">Market status:</span>{" "}
            {clock ? `${clock.session} · last session ${clock.lastSessionDate} · ${clock.weekday}` : "synchronising…"}
            <p className="mt-1">{clock?.note ?? "Closed-market values are stamped with their true source timestamp."}</p>
          </div>
        </div>
      </section>

      <section className="mt-8">
        <div className="flex items-end justify-between gap-3">
          <div>
            <h2 className="text-lg font-semibold tracking-tight text-frost">Engine architecture</h2>
            <p className="text-[12px] text-mist">Seven independent modules with explicit inputs, validation rules and dependencies.</p>
          </div>
          <Badge tone="cyan">Deterministic pipeline</Badge>
        </div>
        <div className="mt-4 grid gap-3 md:grid-cols-2 xl:grid-cols-3">
          {MODULES.map((module) => (
            <article key={module.id} className="panel p-4">
              <div className="flex items-center justify-between">
                <span className="tabular text-[11px] text-cyan">{module.id}</span>
                <span className="rounded border border-line px-1.5 py-0.5 text-[10px] uppercase tracking-[0.1em] text-mist">{module.role}</span>
              </div>
              <h3 className="mt-2 text-sm font-semibold text-frost">{module.name}</h3>
              <p className="mt-1.5 text-[11px] leading-5 text-mist">{module.detail}</p>
              <p className="mt-2 border-t border-line/60 pt-2 font-mono text-[10px] uppercase tracking-[0.08em] text-line-bright">
                inputs · {module.deps}
              </p>
            </article>
          ))}
        </div>
      </section>

      <section className="mt-8 grid gap-4 lg:grid-cols-[1.1fr_1fr]">
        <div className="panel p-4 sm:p-5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h2 className="text-sm font-semibold text-frost">Engine validation suite</h2>
              <p className="text-[11px] text-mist">Deterministic unit tests executed by the server on every request.</p>
            </div>
            {summary ? (
              <Badge tone={summary.failed === 0 ? "support" : "resistance"}>
                {summary.passed}/{summary.total} passing · {summary.durationMs}ms
              </Badge>
            ) : (
              <Badge tone="amber">running…</Badge>
            )}
          </div>
          {testsError ? <p className="mt-3 text-[11px] text-resistance">{testsError}</p> : null}
          <div className="mt-3 max-h-[min(60vh,360px)] space-y-1.5 overflow-y-auto pr-1">
            {tests?.outcomes.map((outcome) => (
              <details key={outcome.id} className="rounded border border-line/70 bg-ink-900/60 px-3 py-2">
                <summary className="flex cursor-pointer list-none items-center justify-between gap-2">
                  <span className="flex min-w-0 items-center gap-2">
                    <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${outcome.passed ? "bg-support" : "bg-resistance"}`} />
                    <span className="truncate text-[11px] text-frost">{outcome.name}</span>
                  </span>
                  <span className="hidden shrink-0 font-mono text-[10px] uppercase text-mist sm:inline">{outcome.module}</span>
                </summary>
                <p className="mt-1.5 border-t border-line/60 pt-1.5 font-mono text-[10px] leading-4 text-mist">{outcome.detail}</p>
              </details>
            ))}
            {!tests && !testsError ? <div className="text-[11px] text-mist">Executing engine tests…</div> : null}
          </div>
          {tests ? <p className="mt-3 text-[10px] leading-4 text-line-bright">{tests.fixturesDisclaimer}</p> : null}
        </div>

        <div className="space-y-4">
          <div className="panel p-5">
            <h2 className="text-sm font-semibold text-frost">Provider capability matrix</h2>
            <p className="text-[11px] text-mist">Latest supported version per capability — no blind V3 migration.</p>
            <div className="mt-3 divide-y divide-line/60">
              {CAPABILITIES.map((capability) => (
                <div key={capability.label} className="flex items-start justify-between gap-3 py-2">
                  <div className="min-w-0">
                    <div className="text-[11px] font-medium text-frost">{capability.label}</div>
                    <div className="truncate font-mono text-[10px] text-mist">
                      {capability.api} · {capability.endpoint}
                    </div>
                  </div>
                  <Badge tone={capability.status === "live" ? "support" : "amber"}>{capability.status}</Badge>
                </div>
              ))}
            </div>
          </div>
          <div className="panel p-5">
            <h2 className="text-sm font-semibold text-frost">Non-negotiable integrity rules</h2>
            <ul className="mt-2 space-y-1.5 text-[11px] leading-5 text-mist">
              <li>• Options signals never create a structural level; price action alone defines location.</li>
              <li>• Closed-market values keep their original timestamps and are labelled historical.</li>
              <li>• Scores are evidence-normalised strength, not rejection probability.</li>
              <li>• Repeated touches are not penalised without shrinking bounce efficiency and acceptance evidence.</li>
              <li>• Breakouts and sweeps require completed-candle confirmation; unconfirmed states are named as such.</li>
              <li>• Missing inputs reduce published coverage instead of being replaced with zeros or mock values.</li>
            </ul>
          </div>
        </div>
      </section>

      <section className="mt-8 grid gap-4 md:grid-cols-2">
        <div className="panel p-5">
          <h2 className="text-sm font-semibold text-frost">Known limitations, stated up front</h2>
          <div className="mt-3 space-y-2">
            <EmptyState
              title="No historical OI / order-book snapshots"
              detail="Upstox does not publish historical option-chain OI or historical market depth. Rolling OI velocity is computed only from engine-collected snapshots in the current session; before that, the panel states the real observation interval instead of inventing a 1-minute series."
            />
            <EmptyState
              title="Heavyweight alignment unavailable"
              detail="Documented Upstox market-data APIs do not expose index constituent membership or weights. Rather than hardcoding a five-stock proxy, the module reports unavailable and is excluded from the base score."
            />
          </div>
        </div>
        <div className="panel p-5">
          <h2 className="text-sm font-semibold text-frost">Methodology guarantees</h2>
          <div className="mt-3 space-y-2 text-[11px] leading-5 text-mist">
            <p>
              <span className="font-semibold text-frost">Multi-timeframe confirmation.</span> Swings require a confirmed
              fractal with two completed right-side candles and ATR-normalised displacement (≥0.6 ATR research default),
              so a forming candle can never repaint a level.
            </p>
            <p>
              <span className="font-semibold text-frost">Separated concerns.</span> Level coordinates move only on new
              confirmed structure, invalidation, role reversal or expiry. Scores and strength trends update on the
              evaluation cycle with persistence hysteresis.
            </p>
            <p>
              <span className="font-semibold text-frost">Auditable output.</span> Every score component carries its
              evidence, source timestamp and availability. Published engine outputs, level states, OI observations and
              alerts are persisted in PostgreSQL for audit.
            </p>
            <p className="rounded border border-line bg-ink-900/60 p-2 text-[10px] leading-4 text-line-bright">
              This application provides market intelligence, not investment advice. It makes no prediction of future
              prices and no claim of institutional positioning certainty.
            </p>
          </div>
        </div>
      </section>
    </div>
  );
}
