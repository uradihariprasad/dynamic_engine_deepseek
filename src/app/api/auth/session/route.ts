import { auditEvent, AuthError, revokeCurrentSession, SESSION_HEADER, createSessionForToken, getSessionView } from "@/lib/server/session";
import { UpstoxError } from "@/lib/upstox/client";

export const dynamic = "force-dynamic";

const NO_STORE = { "Cache-Control": "no-store", Vary: `${SESSION_HEADER}, Cookie, Authorization` };

export async function GET(request: Request) {
  try {
    const session = await getSessionView(request);
    return Response.json({ ok: true, session }, { headers: NO_STORE });
  } catch {
    return Response.json({ ok: false, error: "Session state could not be read." }, { status: 500 });
  }
}

export async function POST(request: Request) {
  let accessToken: string | undefined;
  let handleOnly = false;
  try {
    const body = (await request.clone().json()) as { accessToken?: unknown; engineSession?: unknown };
    accessToken = typeof body.accessToken === "string" ? body.accessToken : undefined;
    handleOnly = !accessToken && typeof body.engineSession === "string";
  } catch {
    return Response.json({ ok: false, error: "Expected a JSON body containing accessToken." }, { status: 400 });
  }
  if (handleOnly) {
    // Session verification for the body transport (no token is accepted on this path).
    const view = await getSessionView(request);
    return Response.json({ ok: true, session: view }, { headers: NO_STORE });
  }
  if (!accessToken) {
    return Response.json({ ok: false, error: "An Upstox access token is required." }, { status: 400 });
  }
  try {
    const { view, handle } = await createSessionForToken(accessToken);
    // The handle is returned once, in the response body, and kept in client memory only.
    // It is an opaque engine handle (hashed at rest), never the Upstox access token.
    return Response.json(
      { ok: true, session: view, handle, transport: "opaque handle + HttpOnly cookie" },
      { headers: { ...NO_STORE, "X-Engine-Session-Transport": "handle" } },
    );
  } catch (error) {
    if (error instanceof AuthError) {
      return Response.json({ ok: false, error: error.message, code: error.code }, { status: error.status });
    }
    if (error instanceof UpstoxError) {
      return Response.json(
        { ok: false, error: `Upstox token validation failed: ${error.message}`, code: "TOKEN_REJECTED" },
        { status: error.status === 0 ? 502 : 401 },
      );
    }
    return Response.json(
      { ok: false, error: "Session could not be created. No token was stored." },
      { status: 500 },
    );
  }
}

export async function DELETE() {
  // Revoke every stored session so the single-tenant server fallback cannot resurrect
  // a disconnected account.
  await revokeCurrentSession("User logout", { revokeAll: true });
  await auditEvent("session.logout", `Logout requested via ${SESSION_HEADER}/Bearer/cookie.`);
  return Response.json({ ok: true });
}
