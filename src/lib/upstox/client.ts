import crypto from "node:crypto";
import { RATE_LIMITS } from "./config";

export class UpstoxError extends Error {
  status: number;
  code: string | null;
  endpoint: string;
  retryAfterMs: number | null;

  constructor(message: string, opts: { status: number; endpoint: string; code?: string | null; retryAfterMs?: number | null }) {
    super(message);
    this.name = "UpstoxError";
    this.status = opts.status;
    this.endpoint = opts.endpoint;
    this.code = opts.code ?? null;
    this.retryAfterMs = opts.retryAfterMs ?? null;
  }
}

export type SchedulerTelemetry = {
  requests: number;
  successes: number;
  failures: number;
  rateLimited: number;
  cacheHits: number;
  deduped: number;
  inFlight: number;
  lastRequestAt: string | null;
  lastError: string | null;
  lastStatus: number | null;
  lastEndpoint: string | null;
  windows: { lastSecond: number; lastMinute: number; lastThirtyMinutes: number };
  budget: { perSecond: number; perMinute: number; perThirtyMinutes: number };
  latencyMs: number | null;
};

type GlobalScheduler = {
  telemetry: SchedulerTelemetry;
  requestTimes: number[];
  cache: Map<string, { expires: number; value: unknown }>;
  inFlight: Map<string, Promise<unknown>>;
};

const globalForScheduler = globalThis as typeof globalThis & {
  __dynamicEngineScheduler?: GlobalScheduler;
};

function state(): GlobalScheduler {
  if (!globalForScheduler.__dynamicEngineScheduler) {
    globalForScheduler.__dynamicEngineScheduler = {
      telemetry: {
        requests: 0,
        successes: 0,
        failures: 0,
        rateLimited: 0,
        cacheHits: 0,
        deduped: 0,
        inFlight: 0,
        lastRequestAt: null,
        lastError: null,
        lastStatus: null,
        lastEndpoint: null,
        windows: { lastSecond: 0, lastMinute: 0, lastThirtyMinutes: 0 },
        budget: {
          perSecond: RATE_LIMITS.perSecond,
          perMinute: RATE_LIMITS.perMinute,
          perThirtyMinutes: RATE_LIMITS.perThirtyMinutes,
        },
        latencyMs: null,
      },
      requestTimes: [],
      cache: new Map(),
      inFlight: new Map(),
    };
  }
  return globalForScheduler.__dynamicEngineScheduler;
}

export function schedulerTelemetry(): SchedulerTelemetry {
  const s = state();
  const now = Date.now();
  s.requestTimes = s.requestTimes.filter((t) => now - t < 30 * 60_000);
  s.telemetry.windows = {
    lastSecond: s.requestTimes.filter((t) => now - t < 1000).length,
    lastMinute: s.requestTimes.filter((t) => now - t < 60_000).length,
    lastThirtyMinutes: s.requestTimes.length,
  };
  s.telemetry.inFlight = s.inFlight.size;
  return { ...s.telemetry, windows: { ...s.telemetry.windows } };
}

function pruneCache() {
  const s = state();
  const now = Date.now();
  if (s.cache.size < 400) return;
  for (const [key, entry] of s.cache) {
    if (entry.expires < now) s.cache.delete(key);
  }
}

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Shared request budget across every worker in the process. */
async function acquireSlot(): Promise<void> {
  const s = state();
  for (;;) {
    const now = Date.now();
    s.requestTimes = s.requestTimes.filter((t) => now - t < 30 * 60_000);
    const lastSecond = s.requestTimes.filter((t) => now - t < 1000).length;
    const lastMinute = s.requestTimes.filter((t) => now - t < 60_000).length;
    if (
      lastSecond < RATE_LIMITS.perSecond &&
      lastMinute < RATE_LIMITS.perMinute &&
      s.requestTimes.length < RATE_LIMITS.perThirtyMinutes
    ) {
      s.requestTimes.push(now);
      return;
    }
    await sleep(60 + Math.floor(Math.random() * 120));
  }
}

export type RequestOptions = {
  token: string;
  path: string;
  params?: Record<string, string | number | boolean | undefined>;
  ttlMs?: number;
  timeoutMs?: number;
  noCache?: boolean;
};

export type UpstoxResponse<T> = {
  data: T;
  fetchedAt: string;
  status: number;
  cacheAgeMs: number;
  endpoint: string;
};

function tokenFingerprint(token: string): string {
  return crypto.createHash("sha256").update(token).digest("hex").slice(0, 16);
}

function buildUrl(path: string, params: RequestOptions["params"]): string {
  const url = new URL(path.startsWith("http") ? path : `https://api.upstox.com${path}`);
  if (params) {
    for (const [key, value] of Object.entries(params)) {
      if (value !== undefined && value !== null && value !== "") url.searchParams.set(key, String(value));
    }
  }
  return url.toString();
}

/**
 * Single authoritative gateway for Upstox REST traffic.
 * - TTL cache + in-flight de-duplication (no simultaneous duplicate requests)
 * - shared rate-limit budget with documented headroom
 * - exponential backoff + jitter, honours Retry-After
 * - errors never include the access token
 */
export async function upstoxGet<T>(opts: RequestOptions): Promise<UpstoxResponse<T>> {
  const s = state();
  const url = buildUrl(opts.path, opts.params);
  const cacheKey = `${tokenFingerprint(opts.token)}:${url}`;
  const ttl = opts.ttlMs ?? 5_000;
  pruneCache();

  if (!opts.noCache) {
    const hit = s.cache.get(cacheKey);
    if (hit && hit.expires > Date.now()) {
      s.telemetry.cacheHits += 1;
      const value = hit.value as UpstoxResponse<T>;
      return { ...value, cacheAgeMs: Date.now() - new Date(value.fetchedAt).getTime() };
    }
    const pending = s.inFlight.get(cacheKey);
    if (pending) {
      s.telemetry.deduped += 1;
      return (await pending) as UpstoxResponse<T>;
    }
  }

  const task = (async (): Promise<UpstoxResponse<T>> => {
    let lastError: UpstoxError | null = null;
    for (let attempt = 0; attempt <= RATE_LIMITS.maxRetries; attempt += 1) {
      await acquireSlot();
      const started = Date.now();
      s.telemetry.requests += 1;
      s.telemetry.lastEndpoint = new URL(url).pathname;
      s.telemetry.lastRequestAt = new Date().toISOString();
      try {
        const response = await fetch(url, {
          method: "GET",
          headers: {
            Accept: "application/json",
            Authorization: `Bearer ${opts.token}`,
            "Api-Version": "2.0",
          },
          cache: "no-store",
          signal: AbortSignal.timeout(opts.timeoutMs ?? 20_000),
        });
        const text = await response.text();
        s.telemetry.lastStatus = response.status;
        s.telemetry.latencyMs = Date.now() - started;
        let parsed: unknown = null;
        try {
          parsed = text ? JSON.parse(text) : null;
        } catch {
          parsed = null;
        }
        if (!response.ok) {
          const body = parsed as { errors?: { message?: string; errorCode?: string }[]; message?: string } | null;
          const message =
            body?.errors?.[0]?.message ?? body?.message ?? `Upstox request failed with HTTP ${response.status}`;
          const code = body?.errors?.[0]?.errorCode ?? null;
          const retryAfterHeader = response.headers.get("retry-after");
          const retryAfterMs = retryAfterHeader ? Number(retryAfterHeader) * 1000 : null;
          const err = new UpstoxError(message, {
            status: response.status,
            endpoint: new URL(url).pathname,
            code,
            retryAfterMs,
          });
          if (response.status === 429) s.telemetry.rateLimited += 1;
          if ((response.status === 429 || response.status >= 500) && attempt < RATE_LIMITS.maxRetries) {
            const backoff = (retryAfterMs ?? 350 * 2 ** attempt) + Math.random() * 250;
            await sleep(Math.min(backoff, 8_000));
            lastError = err;
            continue;
          }
          s.telemetry.failures += 1;
          s.telemetry.lastError = `${response.status} ${code ?? ""} ${message}`.trim();
          throw err;
        }
        s.telemetry.successes += 1;
        const payload = parsed as { data?: T; status?: string } | null;
        const data = (payload && typeof payload === "object" && "data" in payload ? payload.data : payload) as T;
        const fetchedAt = new Date().toISOString();
        const result: UpstoxResponse<T> = {
          data,
          fetchedAt,
          status: response.status,
          cacheAgeMs: 0,
          endpoint: new URL(url).pathname,
        };
        if (!opts.noCache) s.cache.set(cacheKey, { expires: Date.now() + ttl, value: result });
        return result;
      } catch (error) {
        if (error instanceof UpstoxError) {
          if (attempt >= RATE_LIMITS.maxRetries) throw error;
          lastError = error;
          continue;
        }
        const message = error instanceof Error ? error.message : "Network failure";
        s.telemetry.failures += 1;
        s.telemetry.lastError = message;
        lastError = new UpstoxError(message, { status: 0, endpoint: new URL(url).pathname });
        if (attempt < RATE_LIMITS.maxRetries) {
          await sleep(350 * 2 ** attempt + Math.random() * 250);
        }
      }
    }
    throw lastError ?? new UpstoxError("Unknown Upstox failure", { status: 0, endpoint: new URL(url).pathname });
  })();

  if (!opts.noCache) s.inFlight.set(cacheKey, task as Promise<unknown>);
  try {
    return await task;
  } finally {
    if (!opts.noCache) s.inFlight.delete(cacheKey);
  }
}

export function clearResponseCache() {
  state().cache.clear();
}
