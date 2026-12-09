#!/usr/bin/env node
/**
 * Render start command for DYNAMIC ENGINE V3.1.
 *
 * 1. Validates required production configuration (fail fast with a clear message).
 * 2. Applies the Drizzle schema to the managed PostgreSQL instance (idempotent).
 * 3. Starts the Next.js production server on Render's $PORT bound to 0.0.0.0.
 *
 * Schema push is non-destructive (`push` only creates/adds what is missing) and safe to
 * run on every deploy/restart.
 */
import { spawn, spawnSync } from "node:child_process";

const log = (message) => console.log(`[dynamic-engine] ${message}`);
const fail = (message) => {
  console.error(`[dynamic-engine] FATAL: ${message}`);
  process.exit(1);
};

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) fail("DATABASE_URL is not set. Attach a Render PostgreSQL instance to this service.");

const tokenSecret = process.env.ENGINE_TOKEN_SECRET;
if (!tokenSecret || tokenSecret.length < 32) {
  console.warn(
    "[dynamic-engine] WARNING: ENGINE_TOKEN_SECRET is missing or shorter than 32 characters. The Upstox token encryption key must come from environment configuration (render.yaml generates it). The app will boot with a process-lifetime key and sessions will not survive a restart; /api/system reports this.",
  );
}

if (!/^postgres(ql)?:\/\//.test(databaseUrl)) {
  fail("DATABASE_URL must be a PostgreSQL connection string.");
}

const port = process.env.PORT || "3000";
log(`node ${process.version} · port ${port}`);
log(`database host: ${(() => {
  try {
    return new URL(databaseUrl).host;
  } catch {
    return "unparseable DATABASE_URL";
  }
})()}`);

// Managed providers (including Render) terminate TLS in front of Postgres. The internal
// connection string works as-is; external URLs may require ?sslmode=require.
if (/render\.com/.test(databaseUrl) && !/sslmode=/.test(databaseUrl)) {
  log("note: no sslmode in DATABASE_URL — using the provider default (Render internal connections do not require a flag).");
}

log("applying database schema (drizzle-kit push)…");
const push = spawnSync(
  "npx",
  [
    "--yes",
    "drizzle-kit@0.31.10",
    "push",
    "--dialect=postgresql",
    "--schema=./src/db/schema.ts",
    "--url",
    databaseUrl,
    "--force",
  ],
  { stdio: "inherit", env: { ...process.env, NEXT_TELEMETRY_DISABLED: "1" } },
);

if (push.status !== 0) {
  // A failed migration must be visible; the app still boots so /api/health can report the
  // real database state instead of Render showing an opaque crash loop.
  console.error(`[dynamic-engine] WARNING: schema push exited with code ${push.status}. Starting anyway and reporting database health via /api/health.`);
} else {
  log("schema up to date.");
}

log("starting Next.js…");
const server = spawn("npx", ["next", "start", "--hostname", "0.0.0.0", "--port", port], {
  stdio: "inherit",
  env: { ...process.env, NODE_ENV: "production" },
});

const shutdown = (signal) => {
  log(`${signal} received — shutting down.`);
  server.kill(signal);
};
process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));

server.on("exit", (code) => {
  log(`Next.js exited with code ${code ?? 0}.`);
  process.exit(code ?? 0);
});
