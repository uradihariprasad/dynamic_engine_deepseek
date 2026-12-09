/**
 * Reads request input from the query string AND (for non-GET requests) a JSON body.
 * The body carries the opaque engine session handle so authentication survives proxies
 * that strip custom headers and browsers that block cookies. The body never contains the
 * Upstox access token and is never echoed back.
 */
export async function requestParams(request: Request): Promise<Record<string, string>> {
  const params: Record<string, string> = {};
  try {
    new URL(request.url).searchParams.forEach((value, key) => {
      params[key] = value;
    });
  } catch {
    // Relative URL: no query params.
  }
  if (request.method !== "GET" && request.method !== "HEAD") {
    try {
      const body = (await request.clone().json()) as Record<string, unknown>;
      for (const [key, value] of Object.entries(body)) {
        if (typeof value === "string") params[key] = value;
        else if (typeof value === "boolean" || typeof value === "number") params[key] = String(value);
      }
    } catch {
      // Bodyless request.
    }
  }
  return params;
}
