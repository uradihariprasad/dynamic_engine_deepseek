import { and, desc, eq } from "drizzle-orm";
import { db } from "@/db";
import { alerts } from "@/db/schema";
import { AuthError, requireActiveSession } from "@/lib/server/session";
import { schedulerTelemetry } from "@/lib/upstox/client";
import { lastMasterSnapshotMeta } from "@/lib/upstox/instruments";
import { getSessionView } from "@/lib/server/session";
import { requestParams } from "@/lib/server/requestInput";
import { marketClock } from "@/lib/engine/time";

export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  try {
    await requireActiveSession(request);
    const params = await requestParams(request);
    const instrumentKey = params.instrument ?? null;
    const rows = await db
      .select()
      .from(alerts)
      .where(instrumentKey ? and(eq(alerts.instrumentKey, instrumentKey)) : undefined)
      .orderBy(desc(alerts.createdAt))
      .limit(40);
    const session = await getSessionView(request);
    const masterSnapshot = await lastMasterSnapshotMeta();
    return Response.json({
      ok: true,
      alerts: rows.map((row) => ({
        id: row.id,
        instrumentKey: row.instrumentKey,
        levelId: row.levelId,
        type: row.type,
        severity: row.severity,
        title: row.title,
        evidence: row.evidence,
        dataTimestamp: row.dataTimestamp?.getTime() ?? null,
        createdAt: row.createdAt.toISOString(),
      })),
      session,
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
    });
  } catch (error) {
    if (error instanceof AuthError) {
      return Response.json({ ok: false, error: error.message, code: error.code }, { status: 401 });
    }
    return Response.json({ ok: false, error: "Alerts could not be read." }, { status: 500 });
  }
}

export const POST = GET;
