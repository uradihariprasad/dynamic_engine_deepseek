import { AuthError, requireActiveSession } from "@/lib/server/session";
import { universePayload } from "@/lib/upstox/instruments";
import { EngineAuthError } from "@/lib/engine/pipeline";
import { requestParams } from "@/lib/server/requestInput";

export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  try {
    const { session } = await requireActiveSession(request);
    const params = await requestParams(request);
    const force = params.refresh === "1";
    const payload = await universePayload(force);
    return Response.json({ ok: true, session: { lastValidatedAt: session.lastValidatedAt }, universe: payload });
  } catch (error) {
    if (error instanceof AuthError) {
      return Response.json({ ok: false, error: error.message, code: error.code }, { status: 401 });
    }
    if (error instanceof EngineAuthError) {
      return Response.json({ ok: false, error: error.message, code: "TOKEN_REJECTED" }, { status: 401 });
    }
    return Response.json(
      {
        ok: false,
        error: error instanceof Error ? error.message : "Instrument master could not be loaded.",
        code: "UNIVERSE_UNAVAILABLE",
      },
      { status: 502 },
    );
  }
}

export const POST = GET;
