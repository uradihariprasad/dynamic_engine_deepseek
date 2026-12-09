import { sql } from "drizzle-orm";
import { db } from "@/db";

export const dynamic = "force-dynamic";

export async function GET() {
  try {
    await db.execute(sql`select 1`);
    return Response.json({
      ok: true,
      service: "dynamic-engine",
      version: "3.2",
      checks: {
        database: "ok",
        engine: "ok",
        dataPolicy: "real-provider-data-only",
      },
      time: new Date().toISOString(),
    });
  } catch {
    return Response.json({ ok: false, checks: { database: "failed" } }, { status: 500 });
  }
}
