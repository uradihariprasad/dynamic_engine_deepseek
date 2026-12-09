import { runSelfTests } from "@/lib/engine/selfTests";

export const dynamic = "force-dynamic";

export async function GET() {
  const report = runSelfTests();
  return Response.json({ ok: true, report });
}
