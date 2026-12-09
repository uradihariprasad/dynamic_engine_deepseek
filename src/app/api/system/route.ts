import { desc, gte } from "drizzle-orm";
import { db } from "@/db";
import { auditEvents } from "@/db/schema";
import { getSessionView } from "@/lib/server/session";
import { schedulerTelemetry } from "@/lib/upstox/client";
import { lastMasterSnapshotMeta } from "@/lib/upstox/instruments";
import { marketClock } from "@/lib/engine/time";
import { INDICATOR_CONFIG, FRESHNESS_THRESHOLDS, RATE_LIMITS } from "@/lib/upstox/config";
import { configurationWarning, keySource } from "@/lib/server/crypto";

export const dynamic = "force-dynamic";

/**
 * Privacy-safe session-end notice: explains why the gate reappeared without exposing
 * user identity, tokens or provider payloads.
 */
async function lastSessionNotice() {
  try {
    const rows = await db
      .select({ event: auditEvents.event, createdAt: auditEvents.createdAt })
      .from(auditEvents)
      .where(gte(auditEvents.createdAt, new Date(Date.now() - 24 * 60 * 60_000)))
      .orderBy(desc(auditEvents.createdAt))
      .limit(5);
    const ended = rows.find(
      (row) =>
        row.event === "session.token_rejected" ||
        row.event === "session.revoked" ||
        row.event === "session.revoked_all",
    );
    if (!ended) return null;
    return {
      event: ended.event,
      at: ended.createdAt.toISOString(),
      message:
        ended.event === "session.token_rejected"
          ? "Your previous session ended because Upstox rejected the stored access token (expired intraday, revoked, or scope-restricted). Reconnect with a fresh daily token — market data is never served from a rejected session."
          : "Your previous session was disconnected or cleared. Reconnect with your daily Upstox access token to resume evaluation; the engine never serves data without an authenticated session.",
    };
  } catch {
    return null;
  }
}

type MasterSnapshotMeta = { fetchedAt: Date; sourceUrl: string; rowCount: number; derivativeCount: number } | null;

export async function GET(request: Request) {
  const session = await getSessionView(request);
  let masterSnapshot: MasterSnapshotMeta = null;
  try {
    masterSnapshot = await lastMasterSnapshotMeta();
  } catch {
    masterSnapshot = null;
  }
  const sessionNotice = await lastSessionNotice();
  return Response.json({
    ok: true,
    session,
    sessionNotice,
    configuration: {
      tokenKeySource: keySource(),
      warning: configurationWarning(),
    },
    clock: marketClock(),
    scheduler: schedulerTelemetry(),
    instrumentMaster: masterSnapshot
      ? {
          sourceUrl: masterSnapshot.sourceUrl,
          fetchedAt: masterSnapshot.fetchedAt.toISOString(),
          rowCount: masterSnapshot.rowCount,
          derivativeCount: masterSnapshot.derivativeCount,
        }
      : null,
    config: {
      engineCycleMs: INDICATOR_CONFIG.engineCycleMs,
      freshnessThresholds: FRESHNESS_THRESHOLDS,
      rateLimits: RATE_LIMITS,
      indicatorConfig: INDICATOR_CONFIG,
    },
    capabilities: {
      historicalCandles: "Upstox Historical Candle V3 (/v3/historical-candle)",
      intradayCandles: "Upstox Intraday Candle V3 (/v3/historical-candle/intraday)",
      quotes: "Upstox Full Market Quote (/v2/market-quote/quotes) + LTP V3",
      optionChain: "Upstox Option Chain (/v2/option/chain)",
      optionGreeks: "Upstox Option Greeks V3 (/v3/market-quote/option-greek)",
      profile: "Upstox User Profile (/v2/user/profile)",
      instrumentMaster: "Upstox instrument master (assets.upstox.com, gzip JSON)",
      unavailable: [
        "Market Data Feed V3 WebSocket: not held open by the serverless runtime; the REST quote path (V2 full quote / V3 LTP) is used with a central TTL cache, de-duplication and rate governor",
        "Historical OI snapshots (provider does not publish them)",
        "Historical market-depth / order-book snapshots",
        "Index constituent membership and weights",
      ],
    },
  });
}

export const POST = GET;
