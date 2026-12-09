import { INDICATOR_CONFIG } from "@/lib/upstox/config";
import { runEngine } from "@/lib/engine/pipeline";
import type { EngineOutput } from "@/lib/engine/types";

type Entry = {
  output: EngineOutput | null;
  running: Promise<EngineOutput> | null;
  lastRunAt: number;
  lastError: string | null;
};

const globalForEngine = globalThis as typeof globalThis & {
  __dynamicEngineRuns?: Map<string, Entry>;
};
const runs: Map<string, Entry> = (globalForEngine.__dynamicEngineRuns ??= new Map());

export type EngineFetchResult = {
  output: EngineOutput;
  fromCache: boolean;
  cacheAgeMs: number;
};

/**
 * One authoritative engine output per instrument + session.
 * Overlapping evaluations are collapsed; an evaluation runs at most once per
 * 10-second cycle unless explicitly force-refreshed.
 */
export async function getEngineOutput(args: {
  accessToken: string;
  sessionId: string;
  userScope: string;
  instrumentKey: string;
  force?: boolean;
}): Promise<EngineFetchResult> {
  const cacheKey = `${args.sessionId}:${args.instrumentKey}`;
  const entry: Entry = runs.get(cacheKey) ?? { output: null, running: null, lastRunAt: 0, lastError: null };
  runs.set(cacheKey, entry);

  const age = Date.now() - entry.lastRunAt;
  if (!args.force && entry.output && age < INDICATOR_CONFIG.engineCycleMs) {
    return { output: entry.output, fromCache: true, cacheAgeMs: age };
  }
  if (entry.running) {
    const output = await entry.running;
    return { output, fromCache: true, cacheAgeMs: Date.now() - entry.lastRunAt };
  }

  entry.running = (async () => {
    try {
      const output = await runEngine({
        accessToken: args.accessToken,
        sessionId: args.sessionId,
        userScope: args.userScope,
        instrumentKey: args.instrumentKey,
      });
      entry.output = output;
      entry.lastRunAt = Date.now();
      entry.lastError = null;
      return output;
    } catch (error) {
      entry.lastError = error instanceof Error ? error.message : "Engine run failed";
      throw error;
    } finally {
      entry.running = null;
    }
  })();

  const output = await entry.running;
  return { output, fromCache: false, cacheAgeMs: 0 };
}

export function engineRunStatus(sessionId: string, instrumentKey: string) {
  const entry = runs.get(`${sessionId}:${instrumentKey}`);
  return {
    lastRunAt: entry?.lastRunAt ? new Date(entry.lastRunAt).toISOString() : null,
    lastError: entry?.lastError ?? null,
    running: Boolean(entry?.running),
    trackedInstruments: [...runs.keys()].filter((key) => key.startsWith(`${sessionId}:`)).length,
  };
}
