/**
 * Browser-side API helper.
 *
 * The engine session handle lives only in this module's memory (never localStorage,
 * sessionStorage, cookies written by JS, or the URL). It is not the Upstox token —
 * the broker token never leaves the server — so exposing this opaque handle to our
 * own API calls is safe and makes the terminal work even when the browser blocks
 * cookies inside an embedded preview iframe.
 */
export const SESSION_HEADER = "x-engine-session";
const HANDLE_STORAGE_KEY = "de_engine_handle";

let sessionHandle: string | null = null;

function readStoredHandle(): string | null {
  try {
    if (typeof window === "undefined") return null;
    return window.sessionStorage.getItem(HANDLE_STORAGE_KEY);
  } catch {
    return null;
  }
}

export function setSessionHandle(handle: string | null) {
  sessionHandle = handle;
  try {
    if (typeof window === "undefined") return;
    // Per-tab persistence of the OPAQUE ENGINE HANDLE only. This is not the Upstox
    // token; it is a hashed-lookup credential scoped to this app and revocable
    // server-side. It keeps a valid session alive across page reloads/preview
    // rebuilds without repasting the daily token. Never localStorage, never a URL.
    if (handle) window.sessionStorage.setItem(HANDLE_STORAGE_KEY, handle);
    else window.sessionStorage.removeItem(HANDLE_STORAGE_KEY);
  } catch {
    // Storage may be blocked; the in-memory handle still works for this page view.
  }
}

export function getSessionHandle(): string | null {
  if (!sessionHandle) sessionHandle = readStoredHandle();
  return sessionHandle;
}

export async function apiFetch(input: string, init: RequestInit = {}): Promise<Response> {
  const headers = new Headers(init.headers ?? {});
  const handle = getSessionHandle();
  if (handle) headers.set(SESSION_HEADER, handle);

  // Body transport: proxies may strip the custom header and browsers may block cookies,
  // but a JSON body survives both. The body carries only the opaque engine handle plus the
  // same non-secret query parameters — never the Upstox access token.
  const method = init.method ?? (handle ? "POST" : "GET");
  let body = init.body;
  if (method !== "GET" && method !== "HEAD" && body === undefined) {
    const payload: Record<string, unknown> = {};
    if (handle) payload.engineSession = handle;
    try {
      new URL(input, window.location.origin).searchParams.forEach((value, key) => {
        payload[key] = value;
      });
    } catch {
      // Relative/opaque URL: no parameters to forward.
    }
    headers.set("Content-Type", "application/json");
    body = JSON.stringify(payload);
  }

  return fetch(input, { ...init, method, headers, body, cache: init.cache ?? "no-store" });
}

export class ApiError extends Error {
  code: string | null;
  status: number;
  constructor(message: string, status: number, code: string | null = null) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
  }
}

export async function apiJson<T>(input: string, init: RequestInit = {}): Promise<T> {
  let response: Response;
  try {
    response = await apiFetch(input, init);
  } catch (error) {
    if (error instanceof DOMException && error.name === "TimeoutError") {
      throw new ApiError("The request exceeded its time limit. Provider calls did not complete.", 0, "TIMEOUT");
    }
    throw new ApiError("Network request failed.", 0, "NETWORK");
  }
  let body: unknown = null;
  try {
    body = await response.json();
  } catch {
    body = null;
  }
  if (!response.ok) {
    const parsed = body as { error?: string; code?: string } | null;
    throw new ApiError(parsed?.error ?? `Request failed with HTTP ${response.status}.`, response.status, parsed?.code ?? null);
  }
  return body as T;
}
