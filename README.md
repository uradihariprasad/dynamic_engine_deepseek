# DYNAMIC ENGINE V3.2

Price-action-first dynamic support & resistance intelligence for NSE/BSE indices and F&O underlyings, built on **real Upstox market data only**. The engine identifies structural levels from confirmed price action, then continuously re-scores their strength using options OI, futures basis/order flow, session volume profile and live reaction.

## Stack (as deployed here)

The host platform is Node.js/Next.js, so the specified Python/FastAPI services are implemented as an equivalent, deterministic TypeScript quantitative core inside Next.js:

| Layer | Implementation |
| --- | --- |
| UI | React 19 + TypeScript + Tailwind CSS v4 + TradingView Lightweight Charts |
| API | Next.js App Router route handlers (Node runtime) |
| Engine | Pure, deterministic modules in `src/lib/engine/*` |
| Provider | Upstox REST pipeline in `src/lib/upstox/*` (central scheduler, cache, backoff) |
| Persistence | PostgreSQL + Drizzle ORM (`src/db/*`) |
| Auth | Daily Upstox token → `/v2/user/profile` validation → AES-256-GCM sealed token in PostgreSQL, opaque HttpOnly session cookie |

## Security invariants

- Access tokens are never returned to the browser, logged, put in URLs or written to localStorage.
- Token ciphertext lives in `upstox_sessions`; the AES-GCM key comes from `ENGINE_TOKEN_SECRET` when set (≥32 chars) or is generated once and stored server-side in `engine_secrets`.
- Logout revokes the stored token row and deletes the cookie. Upstox 401/403 responses invalidate the session immediately.
- **Single-tenant transport fallback:** this deployment serves one broker account. If neither the opaque handle nor a cookie reaches the server (custom headers stripped by a preview proxy, third-party cookies blocked in an iframe), the most recent live session is resolved server-side. The broker token is still only ever decrypted on the server. **Disconnect revokes every stored session row**, so the fallback cannot resurrect a logged-out account. Run this as a private, single-user terminal; for multi-user hosting, delete `latestActiveSession()` in `src/lib/server/session.ts` and keep the handle/cookie transports.
- **Cookie-independent transport:** the connect endpoint also returns a 256-bit opaque session handle (hashed at rest, never the broker token). It is kept only in client memory and sent as `x-engine-session` on same-origin API calls. This keeps the terminal working in embedded previews and browsers that block third-party cookies; the cookie (SameSite=None + Secure on HTTPS) is used when available. The handle is kept in memory plus per-tab `sessionStorage` (never `localStorage`, never a URL) so a reload or preview rebuild resumes an already-validated session instead of demanding the daily token again. It is revoked server-side on logout.
- No password is ever requested or stored.

## Data pipeline

- Instrument master: official gzip JSON (`assets.upstox.com/.../complete.json.gz`, with documented fallbacks). Indices, futures and option contracts are resolved dynamically — no hardcoded instrument keys or expiry patterns.
- Historical candles: `GET /v3/historical-candle/{key}/{unit}/{interval}/{to}/{from}`.
- Current session: `GET /v3/historical-candle/intraday/{key}/{unit}/{interval}`.
- Quotes/depth: `GET /v2/market-quote/quotes` (batch) and LTP V3.
- Option chain: `GET /v2/option/chain`; Greeks: `GET /v3/market-quote/option-greek`.
- Exchange status: `GET /v2/market/status/{exchange}`.
- Central governor: TTL cache, in-flight de-duplication, shared rate budget, exponential backoff with jitter, Retry-After support, telemetry published to the dashboard.
- Transport disclosure: this deployment uses the REST quote path (V2 full quote / V3 LTP) with 4 s TTL coalescing. The Upstox Market Data Feed V3 WebSocket is not held open by the serverless Next.js runtime, so no streaming/heartbeat guarantees are claimed; every value is published with its true provider timestamp and freshness state.

## Engine modules

1. `swings.ts` / `zones.ts` / `anchors.ts` — confirmed fractal swings (2 completed right bars + ATR displacement ≥ 0.6), supply/demand zones, equal highs/lows, PDH/PDL/PDC, opening range, ATR clustering.
2. `basis.ts` — synchronised basis mapping with explicit quality degradation.
3. `options.ts` — ATM ±10 strike window, near-level OI, timestamped rolling OI velocity, heuristic OI interpretation, delta-adjusted premium residual, displayed-depth imbalance.
4. `volumeProfile.ts` — session POC/VAH/VAL/HVN/LVN/VWAP + σ from futures candles (OHLCV allocation disclosed).
5. `scoring.ts` — fixed 35/25/20/20 pillars; unavailable components are excluded from both numerator and denominator, coverage is published, scores are provisional below 70% coverage.
6. `stateMachine.ts` / `breakout.ts` — persistence-confirmed strength trend (±4 points, 2 cycles), reaction classification, lifecycle, role reversal, completed-candle breakout/retest and liquidity-sweep logic.
7. `dataQuality.ts` — per-source freshness thresholds and confidence derived from evidence completeness.

Structure moves only on new confirmed pivots, invalidation, role reversal or expiry. Scores/trends update on the evaluation cycle. One authoritative output per instrument/session is coalesced by `src/lib/server/engineCache.ts` (10 s minimum interval, no overlapping runs).

## V3.2 — reaction zones, unified confluence, persistent chart

### Reaction-zone S/R formation (`src/lib/engine/reactionZones.ts`, new)
Candidates are no longer swing-only. Completed candles are scanned for **reaction pivots** (wick rejection ≥0.3 ATR with ≥0.4 wick/range and ≥0.5 ATR displacement over 3 bars), **failed breakouts/breakdowns** (sweep of a 20-bar extreme that closes back inside) and **liquidity sweeps**. Pivots are grouped into price regions, then every subsequent completed candle that reaches a region is classified as `Approaching · Interaction · Possible Rejection · Confirmed Rejection · Price Acceptance · Failed Rejection · Breakout`. A region becomes a qualified candidate only with **≥2 independent reactions** (one candle can never count twice) and no acceptance majority. Each zone carries independent tests, rejection distance, penetration depth, relative volume, latest reaction, previous rejection efficiency, acceptance status and lifecycle. Reaction zones enter the **same** candidate pool as swing structure — there is one unified engine, not a second one.

### CE / PE and OI corrections (`options.ts`, `oi.ts`, `scoring.ts`)
- `supportiveOi` previously compared **both** sides to `Short Buildup`, which made PE writing read as bearish. It is now option-type aware: resistance uses CE writing, support uses PE writing; PE buying/covering is treated as opposing evidence.
- Options-depth scoring only counts the depth of the contract that belongs to the zone's side (`optionsImbalance.optionType`), futures depth is never substituted.
- OI windows are computed by the pure `computeOiMetrics()` from real observation timestamps; the 15m window is independent (never derived from 5m), missing windows report unavailable.
- Snapshots are identified by the **provider** timestamp, deduplicated and scoped to account + instrument + expiry within the current IST session.

### Qualification and lifecycle
- `maxAgeBars: Infinity` removed: expiry is applied **inside** qualification using per-timeframe limits (1m 90 / 5m 160 / 15m 120 / 1d 60 bars); expired candidates never reach scoring.
- Role reversal re-scores the flipped zone with fresh options/premium/reaction evidence and marks it provisional.

### Chart (`PriceChart.tsx`, `src/lib/chart/viewport.ts` new)
- Screenshot-style rendering: candles, EMA21, BOS/CHoCH markers from confirmed closes (pivots activate only at **confirmation**, preventing a look-ahead defect), solid immediate vs dashed primary level lines, dotted zone boundaries, muted secondary reaction zones, spot-mapped VWAP/POC/VAH/VAL.
- Right-axis labels read `IMM RES 72` / `PRIMARY RES 84` with the exact price, collision-aware offsets (labels move, prices never do).
- **Persistent viewport:** polling moved to its own 20s cadence; updates are incremental (`series.update()` for the forming candle and appended bars) so the range never moves; a full `setData()` only occurs when history is revised, and then the captured logical range, bar spacing, right offset and manual price range are restored. `fitContent()` runs only on first paint, an explicit “fit all”, or a timeframe switch.

## Structure timeframe, colour semantics and fading (V3.2.1)

**5-minute structure.** Support and resistance anchors are now formed **only** from the configured structural timeframe — `STRUCTURE_TIMEFRAME` (default `5m`, override with `1m` / `15m`). The
15m and 1m series still supply swings for equal-high/low and multi-timeframe confluence flags, but they can no longer become level anchors. The structure timeframe is shown in the header metrics, the diagnostics notes and `/api/system`. Clustering prefers the configured timeframe when merging nearby structures.

**Colour integrity.** A slot's evaluated side is now authoritative:
- `src/lib/engine/levelSelection.ts` selects supports only from below-CMP **support** candidates and resistances only from above-CMP **resistance** candidates; a candidate with the opposite role is withheld (with a reason) instead of being relabelled. This was the cause of resistance occasionally drawing in support (green) styling.
- The chart and cards colour strictly by the evaluated side: **support = green, resistance = red**.

**Strength intensity.** `src/lib/ui/levelVisuals.ts` maps score → colour:
- support: hue 150, saturation 45→90%, lightness 70→38% (pale green when weak → deep green when strong)
- resistance: hue 350, saturation 52→92%, lightness 72→39% (pale red → deep red)
The band (`weak / moderate / strong / very strong`) and a `% visible` value are printed on every card.

**Fading and promotion.** Failure evidence reduces alpha: adverse reaction (breakdown/breakout pressure against the level), price acceptance through the zone, a weakening trend, a low score, or a `Broken` / `Expired` lifecycle. Below 22% alpha the level is hidden and the **next qualified level in the same direction is promoted** into the slot — drawn from the engine's own qualified candidates (the four slots first, then scored secondary zones). Promotions are labelled `promoted`, and the card states why the previous level faded. Nothing is fabricated: promotion only re-displays real engine output.

Tests: `structure.timeframe`, `visual.sideColour`, `visual.strengthIntensity`, `visual.fadeAndPromote`, `selection.sideIntegrity`.

## Responsive design (mobile-first)

The terminal is built mobile-first and works down to 320 px wide:

- **Layout**: single-column stacking below 640 px; level cards 1 → 2 → 4 columns; the metric strip 2 → 3 → 4 → 7 columns. No fixed-width containers.
- **Header**: compact two-row sticky header. Row 1 = brand + LIVE/COVERAGE badges; row 2 = full-width instrument selector. Below `sm`, evaluation controls collapse to `auto / ref / diag / out` icon buttons, and a horizontally scrollable **section rail** (Levels · Chart · Options · Order flow · Volume · Quality · Diagnostics) jumps to each block.
- **Tables**: option chain, OI windows, quality, candle-integrity, score-history and zone tables scroll horizontally inside their cards (`.table-scroll`) instead of squeezing columns.
- **Chart**: 280 px → 360 px → 420 px tall; touch panning enabled, vertical touch-drag disabled so the page still scrolls; pinch-zoom and price-axis zoom preserved; `fitContent()` only on instrument/timeframe change.
- **Touch & iOS**: 34 px minimum tap targets on coarse pointers, 16 px inputs to prevent zoom-on-focus, `viewport-fit=cover` plus safe-area padding for notches, and no horizontal page overflow (`overflow-wrap: anywhere` on provider errors and level reasons).
- **Installable**: web app manifest + icon so it can be added to a phone home screen and opened standalone.

## Deploying to Render

### One-click Blueprint (recommended)

1. Push this repository to GitHub/GitLab.
2. Render Dashboard → **New → Blueprint** → select the repository.
3. Render reads `render.yaml`, then:
   - provisions the `dynamic-engine-db` PostgreSQL instance,
   - injects `DATABASE_URL` from it,
   - generates `ENGINE_TOKEN_SECRET` (AES-256-GCM key for sealing Upstox tokens),
   - builds with `npm ci --include=dev && npm run build`,
   - starts with `node scripts/render-start.mjs`, which applies the Drizzle schema (`drizzle-kit push`, idempotent) and then runs `next start` on `$PORT` bound to `0.0.0.0`,
   - health-checks `GET /api/health`.
4. Open the service URL, paste the daily Upstox access token on the connect screen.

### Manual Web Service

| Setting | Value |
| --- | --- |
| Runtime | Node 22 |
| Build command | `npm ci --include=dev && npm run build` |
| Start command | `node scripts/render-start.mjs` |
| Health check path | `/api/health` |
| Env vars | `DATABASE_URL` (from a Render PostgreSQL instance), `ENGINE_TOKEN_SECRET` (≥32 chars, e.g. `openssl rand -hex 32`) |

Notes:

- The schema is created on boot; no separate migration step is required. `render.yaml` uses the free plan, which has no pre-deploy hook.
- `ENGINE_TOKEN_SECRET` is mandatory for durable sessions. If it is missing, the app still boots but seals tokens with a process-lifetime key: sessions end on restart and `/api/system` plus the connect screen show a configuration warning.
- Free instances sleep when idle; the first request after sleep re-loads the Upstox instrument master (~1–3 s) and re-runs the engine cycle.
- Cookies are only set `Secure; SameSite=None` behind HTTPS. The engine session also travels as an opaque handle in the request body, so the terminal works in embedded previews and browsers that block third-party cookies.
- For an external database URL add `?sslmode=require` if your provider requires TLS.

### Local

```bash
cp .env.example .env      # set DATABASE_URL and ENGINE_TOKEN_SECRET
npm ci
npx drizzle-kit push      # create tables
npm run build && npm run start
```

## API routes

| Route | Purpose |
| --- | --- |
| `GET /api/health` | Liveness + DB check |
| `POST/GET/DELETE /api/auth/session` | Connect (returns opaque handle), inspect or revoke a session |
| `GET /api/instruments?refresh=1` | Resolved index/F&O universe from the official master |
| `GET /api/engine?instrument=…&refresh=1` | Full engine output + audited persistence |
| `GET /api/chart?instrument=…&interval=5m` | Real candles for the chart |
| `GET /api/alerts?instrument=…` | Persisted evidence alerts + scheduler telemetry |
| `GET /api/validation?instrument=…` | Walk-forward price-action outcome study (30 days, 5 m) |
| `GET /api/system` | Clock, scheduler budget, capability matrix |
| `GET /api/self-test` | Deterministic engine test suite |
| `GET /api/diagnostics?instrument=…` | Provider checklist: token scope, master, resolution, quotes, every candle interval, option contracts/chain/Greeks, exchange status — with per-call latency and upstream error codes |

## Testing

`GET /api/self-test` executes 24 deterministic tests (swings, ATR, zones, equal levels, clustering, basis mapping, volume profile, OI heuristics, scoring/missing data, freshness, trend hysteresis, lifecycle, reaction, sweeps, role reversal, selection non-fabrication, session clock, candle completeness, ATR warm-up). Fixtures are synthetic unit-test inputs only and are never rendered as market data.

## Troubleshooting "connected but no data"

Open **diagnostics** in the terminal header (it also auto-runs on any failure). It tests every provider call individually and reports the exact HTTP status/code.

Fixed root causes that previously produced an empty terminal:

1. **A scoped 401/403 on any single endpoint aborted the whole run and revoked the session.** Now only an identity failure (profile endpoint also rejecting) invalidates a session; a restricted option-chain/status endpoint degrades that module only, and the failure is shown in the UI.
2. **The default instrument could resolve to NIFTY 500** (a non-derivative index with no futures or options). Only derivative-backed underlyings are listed, ranked NIFTY 50 → SENSEX → BANKNIFTY.
3. **The 15-minute series was merged with 5-minute intraday candles**, corrupting 15m structure/ATR. Each series now merges only its own interval.
4. **Session cookies could not round-trip** in embedded HTTPS previews (third-party cookie blocking), so a validated token still produced an unauthenticated terminal. Sessions now use an opaque in-memory handle as the primary transport, verified before navigating, with `SameSite=None; Secure` cookies set opportunistically when HTTPS.
5. **Silent waits**: client requests now time out with an explicit message, failures surface the offending endpoints, and the connect screen explains why a previous session ended.
6. **Transport loss**: a validated token still failed verification because the preview proxy stripped the custom session header while cookies were blocked. A server-side session fallback now guarantees the terminal opens; the active transport is shown in the Session Integrity panel.
7. **Futures quote never matched**: Upstox returns derivative quotes keyed by provider symbol (`NSE_FO:NIFTY26DECFUT`) rather than the master's trading symbol, so basis mapping silently degraded to `None`. Quotes are now indexed by the authoritative `instrument_token`, with an LTP V3 recovery path for the futures leg — basis, spot-mapped POC/VAH/VAL/VWAP and volume confluence now resolve.
8. **Slot role semantics**: a broken resistance trading below CMP was displayed as a resistance-coloured "Primary Support". Slots now publish their active role and keep the original identity in the reason text.

## V3.1 corrections (source-level)

| § | Defect | File | Correction |
| --- | --- | --- | --- |
| 3.1 | CE classification labelled rising premium + rising OI as "call writing" | `src/lib/engine/options.ts` | `classifyInterpretation()` now applies the documented matrix in the option's favourable direction (mirrored for PE), returns the matrix label, requires underlying + premium + OI, rejects stale (>3× freshness) evidence, and returns Ambiguous/Insufficient instead of forcing a label |
| 3.2 | Premium scoring used the same positive-premium condition for both sides | `src/lib/engine/options.ts`, `scoring.ts` | `premiumDirectionalEvidence()` evaluates CE at resistance and PE at support against the Δ-adjusted residual; wide spreads (>5% of mid) exclude the contribution |
| 3.3 | Futures depth was scored inside the Options pillar | `src/lib/engine/options.ts`, `scoring.ts` | `futuresImbalance` and `optionsImbalance` are separate objects; the 7-point component uses **options depth only**; futures depth is displayed in its own panel and excluded from the 100-point score |
| 4 | 15m OI lookup unused; snapshots re-inserted per engine cycle | `src/lib/engine/oi.ts`, `pipeline.ts`, `schema.ts` | New pure `computeOiMetrics()` computes 1m/5m/15m windows, session baseline, velocity and acceleration from real observations; `oi_snapshots` gained `user_scope`, `session_id` and a unique provider-timestamp index with `onConflictDoNothing` |
| 5 | A touch was classified as rejection | `src/lib/engine/stateMachine.ts` | `classifyReaction()` rewritten with Approaching/Interaction/Rejection/Acceptance/Breakout states and two-completed-candle confirmation |
| 6 | `asSlotRole()` only relabelled a level | `src/lib/engine/pipeline.ts`, `levelSelection.ts` | The pipeline re-detects reversal, re-scores the zone as its new role with fresh options/reaction evidence and marks it provisional; selection no longer flips roles by label |
| 7 | Zone expiry used a 5m clock for every timeframe | `src/lib/upstox/config.ts`, `pipeline.ts` | `INDICATOR_CONFIG.zoneExpiryBars` (1m 90 / 5m 160 / 15m 120 / 1d 60) applied per timeframe |
| 8 | Profile presented as trade-by-trade volume | `src/lib/engine/volumeProfile.ts` | Explicit `OHLCV Estimated Volume Profile` label, relative volume, and Possible/Probable/Unconfirmed/Insufficient absorption classification |
| 14.1 | Encryption key stored beside ciphertext | `src/lib/server/crypto.ts`, `.env` | Production requires external `ENGINE_TOKEN_SECRET`; database fallback refused in production. Existing sessions were re-sealed to the external key and the DB key row deleted |
| 14.2 | Global "latest active session" fallback | `src/lib/server/session.ts` | Removed. Every request resolves its own credential (header/Bearer/cookie/JSON body) or is rejected 401 |
| 14.3 | OI history not isolated | `src/lib/engine/pipeline.ts` | `loadOiHistory()` filters on authenticated `userScope` + instrument + expiry |
| 15 | `fitContent()` ran on every live payload | `src/components/PriceChart.tsx` | Fit only when instrument/timeframe changes; live updates preserve pan and price-axis zoom |

## Deliberate limitations (surfaced in the UI, never hidden)

- Upstox publishes no historical option-chain OI or order-book snapshots → rolling OI/absorption metrics are limited to engine-collected snapshots in the current session; observation intervals are shown. Walk-forward validation covers price action only.
- Index constituent membership/weights are not exposed by the documented market-data APIs → heavyweight alignment is reported unavailable and excluded from the score rather than hardcoding proxies.
- Volume profile uses OHLCV uniform-range allocation, not volume-at-price.
- Strength score is evidence-normalised strength, not a rejection probability. No calibrated probability is displayed.
- When the market is closed, values keep their real source timestamps and the terminal runs in HISTORICAL mode.

Not investment advice.

---

## Delivery report (V3.1)

**Inspected:** `src/lib/engine/*` (types, candles, swings, zones, anchors, basis, options, oi, volumeProfile, scoring, stateMachine, levelSelection, breakout, dataQuality, pipeline, selfTests), `src/lib/server/*` (session, crypto, engineCache, validation), `src/lib/upstox/*` (client, config, instruments, marketData), `src/db/schema.ts`, all `src/app/api/*` routes, all `src/components/*`, `.env`, `drizzle.config.json`.

**Created:** `src/lib/engine/oi.ts` (pure OI window/session/velocity/acceleration + snapshot dedupe), `src/lib/server/requestInput.ts` (query+body input), `src/lib/ui/apiClient.ts` (body-transport client).

**Modified:** `options.ts`, `scoring.ts`, `stateMachine.ts`, `volumeProfile.ts`, `levelSelection.ts`, `zones.ts`, `pipeline.ts`, `types.ts`, `selfTests.ts`, `config.ts`, `session.ts`, `crypto.ts`, `engineCache.ts`, `schema.ts`, `marketData.ts`, `instruments.ts`, `PriceChart.tsx`, `Panels.tsx`, `Terminal.tsx`, `AppShell.tsx`, `AuthGate.tsx`, all protected routes, `.env`, `README.md`.

**Database changes:** `oi_snapshots` gained `user_scope`, `session_id`, `created_at`; new unique index `oi_snapshots_observation_identity_idx (user_scope, instrument_key, expiry, observed_at)`; lookup index rescoped. Legacy rows created before V3.1 carry `user_scope='unscoped'` and are therefore excluded from any authenticated account's history (they cannot contaminate rolling OI).

**Tests executed:** `GET /api/self-test` → **32 deterministic tests, 32 passing, 0 failing**, covering: candle validation/resampling/incompleteness, ATR warm-up, swing confirmation and displacement filtering, zone geometry, equal levels, clustering, timeframe expiry, basis mapping, volume profile + absorption states, CE interpretation, PE interpretation, OI 1m/5m/15m/session, missing-window unavailability, snapshot deduplication, directional premium evidence, futures/options depth separation, missing-data normalisation, score cap, freshness, trend hysteresis, lifecycle, reaction (touch-inside-zone ≠ rejection), sweep, role reversal, no-fabrication selection, market clock.

**Production build:** `npx next typegen` ✓, `tsc --noEmit` ✓ (0 errors), `npm run build` ✓, `build_and_start` + `/api/health` ✓.

**Live provider verification:** executed against the stored Upstox token through the real HTTP stack — instrument master 228 eligible underlyings, spot 25,935.35, futures basis 159.65 (mapping quality high), 4 qualified levels, options chain live, futures depth 0.397 vs options depth −0.961 reported separately, OI snapshots persisting with distinct provider timestamps (dedupe verified), coverage 87%.

**Remaining limitations:**
1. Rolling OI windows need two or more provider chain observations; on the first cycle they are reported unavailable (never derived from another window).
2. Upstox publishes no historical OI or order-book snapshots, so options/order-flow pillars cannot be historically validated.
3. Absorption reports `Insufficient Data` until a futures-mapped volume baseline and a completed retest exist.
4. The rate limiter is process-local and therefore correct for this single-instance deployment only; a multi-instance deployment must move the shared budget to Redis/Postgres (documented in `/api/system`).
5. Index constituent weights remain unavailable from the documented APIs and are excluded from the score.
6. Initial options classification is `Insufficient Evidence` until premium/IV history exists for the strike — intentional, since premium change cannot be inferred from a single snapshot.

**Deployment notes:** `ENGINE_TOKEN_SECRET` (≥32 chars) is **required** in production; the app refuses to start sealing tokens without it. Provide `DATABASE_URL`. Market-closed behaviour keeps true provider timestamps and labels the session HISTORICAL. Disconnect revokes every stored session.
