import {
  boolean,
  index,
  integer,
  jsonb,
  pgTable,
  real,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";

/**
 * DYNAMIC ENGINE V3 persistence layer.
 *
 * Security invariant: raw Upstox access tokens are never stored in plaintext and
 * are never sent to the browser. They are encrypted with AES-256-GCM using a
 * server-only key and referenced only through an opaque HttpOnly session cookie.
 */
export const engineSecrets = pgTable("engine_secrets", {
  id: text("id").primaryKey(),
  keyHex: text("key_hex").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

export const upstoxSessions = pgTable(
  "upstox_sessions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    sessionHash: text("session_hash").notNull().unique(),
    tokenCiphertext: text("token_ciphertext").notNull(),
    tokenIv: text("token_iv").notNull(),
    tokenTag: text("token_tag").notNull(),
    upstoxUserId: text("upstox_user_id"),
    userName: text("user_name"),
    userEmail: text("user_email"),
    broker: text("broker"),
    userType: text("user_type"),
    exchanges: jsonb("exchanges").$type<string[]>(),
    products: jsonb("products").$type<string[]>(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    lastValidatedAt: timestamp("last_validated_at", { withTimezone: true }).notNull().defaultNow(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
  },
  (table) => [index("upstox_sessions_hash_idx").on(table.sessionHash)],
);

export const auditEvents = pgTable(
  "audit_events",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    sessionId: uuid("session_id"),
    event: text("event").notNull(),
    detail: text("detail"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index("audit_events_created_idx").on(table.createdAt)],
);

export const instrumentMasterSnapshots = pgTable("instrument_master_snapshots", {
  id: uuid("id").primaryKey().defaultRandom(),
  sourceUrl: text("source_url").notNull(),
  fetchedAt: timestamp("fetched_at", { withTimezone: true }).notNull(),
  rowCount: integer("row_count").notNull(),
  derivativeCount: integer("derivative_count").notNull(),
  gzipBase64: text("gzip_base64").notNull(),
  sha256: text("sha256").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

export const engineSnapshots = pgTable(
  "engine_snapshots",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    sessionRef: uuid("session_ref"),
    instrumentKey: text("instrument_key").notNull(),
    symbol: text("symbol").notNull(),
    mode: text("mode").notNull(),
    marketClosed: boolean("market_closed").notNull(),
    dataTimestamp: timestamp("data_timestamp", { withTimezone: true }),
    cycleMs: integer("cycle_ms").notNull(),
    coverage: real("coverage").notNull(),
    spot: real("spot"),
    payload: jsonb("payload").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index("engine_snapshots_instrument_idx").on(table.instrumentKey, table.createdAt),
  ],
);

export const levelStates = pgTable(
  "level_states",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    instrumentKey: text("instrument_key").notNull(),
    levelId: text("level_id").notNull(),
    label: text("label").notNull(),
    side: text("side").notNull(),
    price: real("price"),
    zoneHigh: real("zone_high"),
    zoneLow: real("zone_low"),
    timeframe: text("timeframe").notNull(),
    score: real("score"),
    coverage: real("coverage"),
    strengthTrend: text("strength_trend").notNull(),
    reaction: text("reaction").notNull(),
    lifecycle: text("lifecycle").notNull(),
    trendPersistence: integer("trend_persistence").notNull().default(0),
    reason: text("reason"),
    snapshotId: uuid("snapshot_id"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index("level_states_instrument_idx").on(table.instrumentKey, table.createdAt)],
);

/**
 * Option-chain observations.
 *
 * V3.1 §4.3/§14.3:
 *  - `observedAt` is the PROVIDER observation timestamp and is the identity of the snapshot.
 *  - `providerTimestamp` is retained for audit; `createdAt` is the engine processing time.
 *  - `userScope` isolates one broker account's history from any other session.
 *  - the unique index makes duplicate provider snapshots impossible to store twice.
 */
export const oiSnapshots = pgTable(
  "oi_snapshots",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userScope: text("user_scope").notNull().default("unscoped"),
    sessionId: uuid("session_id"),
    instrumentKey: text("instrument_key").notNull(),
    expiry: text("expiry").notNull(),
    observedAt: timestamp("observed_at", { withTimezone: true }).notNull(),
    providerTimestamp: timestamp("provider_timestamp", { withTimezone: true }),
    spot: real("spot"),
    strikes: jsonb("strikes").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index("oi_snapshots_lookup_idx").on(table.userScope, table.instrumentKey, table.expiry, table.observedAt),
    uniqueIndex("oi_snapshots_observation_identity_idx").on(
      table.userScope,
      table.instrumentKey,
      table.expiry,
      table.observedAt,
    ),
  ],
);

export const alerts = pgTable(
  "alerts",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    instrumentKey: text("instrument_key").notNull(),
    levelId: text("level_id"),
    type: text("type").notNull(),
    severity: text("severity").notNull(),
    title: text("title").notNull(),
    evidence: text("evidence").notNull(),
    dedupeKey: text("dedupe_key").notNull(),
    dataTimestamp: timestamp("data_timestamp", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index("alerts_instrument_idx").on(table.instrumentKey, table.createdAt)],
);

export const validationRuns = pgTable("validation_runs", {
  id: uuid("id").primaryKey().defaultRandom(),
  instrumentKey: text("instrument_key").notNull(),
  timeframe: text("timeframe").notNull(),
  sessions: integer("sessions").notNull(),
  sampleCount: integer("sample_count").notNull(),
  payload: jsonb("payload").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});
