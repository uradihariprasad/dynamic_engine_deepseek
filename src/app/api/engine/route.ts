import { AuthError, markSessionRejected, requireActiveSession } from "@/lib/server/session";
import { requestParams } from "@/lib/server/requestInput";
import { engineRunStatus, getEngineOutput } from "@/lib/server/engineCache";
import { EngineAuthError } from "@/lib/engine/pipeline";
import { UpstoxError } from "@/lib/upstox/client";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

export async function GET(request: Request) {
  const started = Date.now();
  let sessionId: string | null = null;
  try {
    const { session, accessToken } = await requireActiveSession(request);
    sessionId = session.id;
    const params = await requestParams(request);
    const instrumentKey = params.instrument ?? "";
    if (!instrumentKey) {
      return Response.json({ ok: false, error: "instrument query parameter is required." }, { status: 400 });
    }
    const force = params.refresh === "1";
    const result = await getEngineOutput({
      accessToken,
      sessionId: session.id,
      userScope: session.upstoxUserId ?? `session:${session.id}`,
      instrumentKey,
      force,
    });
    return Response.json({
      ok: true,
      output: result.output,
      meta: {
        fromCache: result.fromCache,
        cacheAgeMs: result.cacheAgeMs,
        serverMs: Date.now() - started,
        runStatus: engineRunStatus(session.id, instrumentKey),
      },
    });
  } catch (error) {
    if (error instanceof AuthError) {
      return Response.json({ ok: false, error: error.message, code: error.code }, { status: 401 });
    }
    if (error instanceof EngineAuthError) {
      if (sessionId) await markSessionRejected(sessionId, "Upstox rejected the stored access token during an engine run.");
      return Response.json(
        {
          ok: false,
          error: "Upstox rejected the stored access token. The session has been invalidated — connect a fresh daily token.",
          code: "TOKEN_REJECTED",
        },
        { status: 401 },
      );
    }
    if (error instanceof UpstoxError && (error.status === 401 || error.status === 403)) {
      if (sessionId) await markSessionRejected(sessionId, "Upstox rejected the stored token.");
      return Response.json({ ok: false, error: "Upstox rejected the stored access token.", code: "TOKEN_REJECTED" }, { status: 401 });
    }
    return Response.json(
      {
        ok: false,
        error: error instanceof Error ? error.message : "Engine evaluation failed.",
        code: "ENGINE_ERROR",
        note: "No fallback or mock market data is substituted. Modules with unavailable inputs are reported as disabled.",
      },
      { status: 502 },
    );
  }
}

export const POST = GET;
