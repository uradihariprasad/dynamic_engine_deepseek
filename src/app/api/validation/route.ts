import { AuthError, markSessionRejected, requireActiveSession } from "@/lib/server/session";
import { runPriceActionValidation } from "@/lib/server/validation";
import { UpstoxError } from "@/lib/upstox/client";
import { requestParams } from "@/lib/server/requestInput";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

export async function GET(request: Request) {
  let sessionId: string | null = null;
  try {
    const { session, accessToken } = await requireActiveSession(request);
    sessionId = session.id;
    const params = await requestParams(request);
    const instrumentKey = params.instrument ?? null;
    if (!instrumentKey) {
      return Response.json({ ok: false, error: "instrument query parameter is required." }, { status: 400 });
    }
    const result = await runPriceActionValidation(accessToken, instrumentKey);
    return Response.json({ ok: true, validation: result });
  } catch (error) {
    if (error instanceof AuthError) {
      return Response.json({ ok: false, error: error.message, code: error.code }, { status: 401 });
    }
    if (error instanceof UpstoxError && (error.status === 401 || error.status === 403)) {
      if (sessionId) await markSessionRejected(sessionId, "Token rejected during historical validation.");
      return Response.json({ ok: false, error: "Upstox rejected the stored access token.", code: "TOKEN_REJECTED" }, { status: 401 });
    }
    return Response.json(
      {
        ok: false,
        error: error instanceof Error ? error.message : "Historical validation failed.",
        note: "Validation runs only on genuine provider candles; no simulated prices or proxy data are used.",
      },
      { status: 502 },
    );
  }
}

export const POST = GET;
