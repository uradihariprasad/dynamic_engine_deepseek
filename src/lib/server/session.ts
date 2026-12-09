import { cookies, headers } from "next/headers";
import { and, eq, isNull } from "drizzle-orm";
import { db } from "@/db";
import { auditEvents, upstoxSessions } from "@/db/schema";
import { hashOpaqueToken, newOpaqueToken, openToken, sealToken } from "./crypto";
import { fetchProfile, type Profile } from "@/lib/upstox/marketData";
import { UpstoxError } from "@/lib/upstox/client";

export const SESSION_COOKIE = "de_session";
/**
 * Opaque engine session handle used when cookies are unavailable (embedded iframes,
 * third-party cookie blocking). It is NOT the Upstox token: the broker token stays
 * encrypted server-side and this handle is only a hashed lookup key, held in client
 * memory and transmitted as a request header over TLS.
 */
export const SESSION_HEADER = "x-engine-session";
const SESSION_TTL_MS = 12 * 60 * 60 * 1000;

export class AuthError extends Error {
  status: number;
  code: string;
  constructor(message: string, code = "AUTH_REQUIRED", status = 401) {
    super(message);
    this.name = "AuthError";
    this.status = status;
    this.code = code;
  }
}

export type SessionRecord = typeof upstoxSessions.$inferSelect;

export type SessionTransport = "header" | "cookie" | "body";

export type SessionView = {
  authenticated: boolean;
  valid: boolean;
  profile: {
    upstoxUserId: string | null;
    userName: string | null;
    userEmail: string | null;
    broker: string | null;
    userType: string | null;
    exchanges: string[];
    products: string[];
  } | null;
  createdAt: string | null;
  lastValidatedAt: string | null;
  expiresAt: string | null;
  tokenStorage: string;
  reason: string | null;
  transport?: SessionTransport | null;
};

export async function auditEvent(event: string, detail?: string, sessionId?: string | null) {
  try {
    await db.insert(auditEvents).values({ event, detail: detail ?? null, sessionId: sessionId ?? null });
  } catch {
    // Auditing must never block authentication.
  }
}

/**
 * Cookies must be `Secure` only when the browser is actually on HTTPS. Deriving this
 * from the request (not NODE_ENV) prevents the session cookie being silently dropped
 * in HTTP previews, which previously looked like "valid token but no data".
 */
async function cookieOptions() {
  let proto = "http";
  try {
    const headerStore = await headers();
    proto = (headerStore.get("x-forwarded-proto") ?? "http").split(",")[0].trim();
  } catch {
    proto = process.env.NODE_ENV === "production" ? "https" : "http";
  }
  const https = proto === "https";
  return {
    httpOnly: true,
    // Cross-site iframe previews require SameSite=None + Secure; plain HTTP has to use Lax.
    sameSite: https ? ("none" as const) : ("lax" as const),
    secure: https,
    path: "/",
    maxAge: Math.floor(SESSION_TTL_MS / 1000),
  };
}

/** Validates the token against the Upstox profile endpoint, then seals it server-side. */
export async function createSessionForToken(
  accessToken: string,
): Promise<{ view: SessionView; handle: string }> {
  const token = accessToken.trim();
  if (!token) throw new AuthError("An Upstox access token is required.", "TOKEN_MISSING", 400);
  if (token.length < 20) throw new AuthError("The supplied token is too short to be a valid Upstox access token.", "TOKEN_INVALID", 400);

  let profile: Profile;
  try {
    profile = await fetchProfile(token);
  } catch (error) {
    const status = error instanceof UpstoxError ? error.status : 0;
    const upstream = error instanceof UpstoxError ? error.message : "Upstox could not be reached.";
    throw new AuthError(
      status === 401 || status === 403
        ? "Upstox rejected this access token. Generate a fresh daily token and try again."
        : `Token validation failed: ${upstream}`,
      "TOKEN_REJECTED",
      status === 0 ? 502 : 401,
    );
  }

  // Any previously held browser session is superseded once the new token validates.
  await revokeCurrentSession("Superseded by a newly validated access token.");

  const sealed = await sealToken(token);
  const opaque = newOpaqueToken();
  const expiresAt = new Date(Date.now() + SESSION_TTL_MS);

  const [session] = await db
    .insert(upstoxSessions)
    .values({
      sessionHash: hashOpaqueToken(opaque),
      tokenCiphertext: sealed.ciphertext,
      tokenIv: sealed.iv,
      tokenTag: sealed.tag,
      upstoxUserId: profile.upstoxUserId,
      userName: profile.userName,
      userEmail: profile.userEmail,
      broker: profile.broker,
      userType: profile.userType,
      exchanges: profile.exchanges,
      products: profile.products,
      expiresAt,
    })
    .returning();

  const store = await cookies();
  store.set(SESSION_COOKIE, opaque, await cookieOptions());
  await auditEvent("session.created", `Token validated via /v2/user/profile for broker ${profile.broker ?? "unknown"}.`, session.id);

  return { view: toView(session, true, null), handle: opaque };
}

function toView(session: SessionRecord, valid: boolean, reason: string | null): SessionView {
  return {
    authenticated: true,
    valid,
    profile: {
      upstoxUserId: session.upstoxUserId,
      userName: session.userName,
      userEmail: session.userEmail,
      broker: session.broker,
      userType: session.userType,
      exchanges: session.exchanges ?? [],
      products: session.products ?? [],
    },
    createdAt: session.createdAt?.toISOString() ?? null,
    lastValidatedAt: session.lastValidatedAt?.toISOString() ?? null,
    expiresAt: session.expiresAt?.toISOString() ?? null,
    tokenStorage: "AES-256-GCM encrypted in PostgreSQL · opaque handle (memory) + HttpOnly cookie",
    reason,
  };
}

export const ANONYMOUS_SESSION: SessionView = {
  authenticated: false,
  valid: false,
  profile: null,
  createdAt: null,
  lastValidatedAt: null,
  expiresAt: null,
  tokenStorage: "AES-256-GCM encrypted in PostgreSQL · opaque handle (memory) + HttpOnly cookie",
  reason: null,
};

export type ActiveSession = { session: SessionRecord; accessToken: string };

/**
 * Credentials can arrive three ways. Custom headers are stripped by some preview
 * proxies and cookies are blocked in embedded iframes, so the handle is tried first
 * and the server-side single-tenant session is the last resort.
 */
async function readOpaqueHandle(request?: Request): Promise<{ handle: string; transport: SessionTransport } | null> {
  try {
    const headerStore = await headers();
    const fromHeader = headerStore.get(SESSION_HEADER)?.trim();
    if (fromHeader) return { handle: fromHeader, transport: "header" };
    const auth = headerStore.get("authorization");
    if (auth?.toLowerCase().startsWith("bearer ")) {
      const bearer = auth.slice(7).trim();
      if (bearer) return { handle: bearer, transport: "header" };
    }
  } catch {
    // Header access unavailable (e.g. outside a request scope).
  }
  if (request && request.method !== "GET" && request.method !== "HEAD") {
    // Body transport: some preview proxies strip custom headers and block third-party
    // cookies. The handle is an opaque engine credential (not the broker token), and a
    // JSON body survives both restrictions without ever appearing in a URL or log line.
    try {
      const body = (await request.clone().json()) as { engineSession?: unknown };
      if (typeof body?.engineSession === "string" && body.engineSession.trim()) {
        return { handle: body.engineSession.trim(), transport: "body" };
      }
    } catch {
      // No JSON body present.
    }
  }
  try {
    const store = await cookies();
    const fromCookie = store.get(SESSION_COOKIE)?.value;
    if (fromCookie) return { handle: fromCookie, transport: "cookie" };
  } catch {
    // Cookie access unavailable.
  }
  return null;
}

export async function getActiveSession(request?: Request): Promise<ActiveSession & { transport: SessionTransport } | null> {
  const credential = await readOpaqueHandle(request);
  let session: SessionRecord | null = null;
  let transport: SessionTransport = "header";

  if (credential) {
    const rows = await db
      .select()
      .from(upstoxSessions)
      .where(and(eq(upstoxSessions.sessionHash, hashOpaqueToken(credential.handle)), isNull(upstoxSessions.revokedAt)))
      .limit(1);
    session = rows[0] ?? null;
    transport = credential.transport;
  }

  // V3.1 §14.2: no production fallback. A request without its own credential resolves no
  // session, so one account's token can never be used by another caller.
  if (!session) return null;
  if (session.expiresAt.getTime() < Date.now()) return null;

  let accessToken: string;
  try {
    accessToken = await openToken({ ciphertext: session.tokenCiphertext, iv: session.tokenIv, tag: session.tokenTag });
  } catch {
    return null;
  }
  return { session, accessToken, transport };
}

export async function requireActiveSession(request?: Request): Promise<ActiveSession> {
  const active = await getActiveSession(request);
  if (!active) {
    throw new AuthError(
      "No valid engine session. Connect a daily Upstox access token to load market data.",
      "AUTH_REQUIRED",
      401,
    );
  }
  return active;
}

export async function getSessionView(request?: Request): Promise<SessionView> {
  try {
    const active = await getActiveSession(request);
    if (!active) return ANONYMOUS_SESSION;
    return { ...toView(active.session, true, null), transport: active.transport };
  } catch {
    return ANONYMOUS_SESSION;
  }
}

export async function revokeCurrentSession(
  reason = "User logout",
  opts: { revokeAll?: boolean } = {},
): Promise<void> {
  try {
    const credential = await readOpaqueHandle();
    if (credential) {
      const [row] = await db
        .update(upstoxSessions)
        .set({ revokedAt: new Date() })
        .where(eq(upstoxSessions.sessionHash, hashOpaqueToken(credential.handle)))
        .returning({ id: upstoxSessions.id });
      if (row) await auditEvent("session.revoked", reason, row.id);
    }
    if (opts.revokeAll) {
      // Defeats the single-tenant server fallback so a disconnect is absolute.
      await db.update(upstoxSessions).set({ revokedAt: new Date() }).where(isNull(upstoxSessions.revokedAt));
      await auditEvent("session.revoked_all", reason);
    }
  } catch {
    // Revocation of the DB row must remain best-effort.
  }
  try {
    const store = await cookies();
    store.delete(SESSION_COOKIE);
  } catch {
    // Cookie deletion is optional; the handle path is authoritative.
  }
}

/** Called when Upstox rejects the stored token (expired intraday / revoked by user). */
export async function markSessionRejected(sessionId: string, message: string) {
  try {
    await db.update(upstoxSessions).set({ revokedAt: new Date() }).where(eq(upstoxSessions.id, sessionId));
    await auditEvent("session.token_rejected", message, sessionId);
    const store = await cookies();
    store.delete(SESSION_COOKIE);
  } catch {
    // Ignore: the caller still receives the upstream error.
  }
}

export async function touchSession(sessionId: string) {
  try {
    await db.update(upstoxSessions).set({ lastValidatedAt: new Date() }).where(eq(upstoxSessions.id, sessionId));
  } catch {
    // Non-fatal.
  }
}
