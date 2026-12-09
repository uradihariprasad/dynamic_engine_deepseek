import { gzipSync, gunzipSync } from "node:zlib";
import crypto from "node:crypto";
import { desc } from "drizzle-orm";
import { db } from "@/db";
import { instrumentMasterSnapshots } from "@/db/schema";
import { UPSTOX } from "./config";

export type Instrument = {
  instrumentKey: string;
  tradingSymbol: string;
  name: string;
  shortName: string | null;
  underlyingSymbol: string | null;
  underlyingKey: string | null;
  exchange: string;
  segment: string;
  instrumentType: string;
  lotSize: number | null;
  strikePrice: number | null;
  expiry: string | null;
  weekly: boolean | null;
  tickSize: number | null;
  freezeQuantity: number | null;
};

export type Underlying = {
  underlyingKey: string;
  symbol: string;
  name: string;
  exchange: "NSE" | "BSE";
  universe: "index" | "stock";
  lotSize: number | null;
  instrumentKey: string;
};

export type InstrumentMaster = {
  fetchedAt: number;
  sourceUrl: string;
  instruments: Instrument[];
  byKey: Map<string, Instrument>;
  underlyings: Underlying[];
  derivativeCount: number;
};

type GlobalCache = {
  master?: InstrumentMaster;
  inflight?: Promise<InstrumentMaster>;
};
const g = globalThis as typeof globalThis & { __dynamicEngineMaster?: GlobalCache };
const cache: GlobalCache = (g.__dynamicEngineMaster ??= {});

const MASTER_TTL_MS = 6 * 60 * 60 * 1000;

const IST_DATE = new Intl.DateTimeFormat("en-CA", {
  timeZone: "Asia/Kolkata",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});

function epochToIstDate(value: unknown): string | null {
  if (value === null || value === undefined || value === "") return null;
  const num = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(num) || num <= 0) return null;
  const ms = num < 1e12 ? num * 1000 : num;
  return IST_DATE.format(new Date(ms));
}

type RawInstrument = Record<string, unknown>;

function num(value: unknown): number | null {
  if (value === null || value === undefined || value === "") return null;
  const parsed = typeof value === "number" ? value : Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function str(value: unknown): string {
  return typeof value === "string" ? value : value === null || value === undefined ? "" : String(value);
}

function normalizeInstrument(raw: RawInstrument): Instrument {
  const segment = str(raw.segment);
  const instrumentKey = str(raw.instrument_key);
  return {
    instrumentKey,
    tradingSymbol: str(raw.trading_symbol),
    name: str(raw.name),
    shortName: raw.short_name ? str(raw.short_name) : null,
    underlyingSymbol: raw.underlying_symbol ? str(raw.underlying_symbol) : null,
    underlyingKey: raw.underlying_key ? str(raw.underlying_key) : null,
    exchange: str(raw.exchange),
    segment,
    instrumentType: str(raw.instrument_type).toUpperCase(),
    lotSize: num(raw.lot_size),
    strikePrice: num(raw.strike_price),
    expiry: epochToIstDate(raw.expiry),
    weekly: typeof raw.weekly === "boolean" ? raw.weekly : null,
    tickSize: num(raw.tick_size),
    freezeQuantity: num(raw.freeze_quantity),
  };
}

function indexUnderlyingCandidates(instruments: Instrument[]) {
  const derivativeUnderlyings = new Map<string, Instrument>();
  for (const inst of instruments) {
    if (inst.instrumentType === "FUT" && (inst.segment === "NSE_FO" || inst.segment === "BSE_FO")) {
      const key = inst.underlyingKey ?? (inst.underlyingSymbol ? `${inst.segment}|${inst.underlyingSymbol}` : null);
      if (!key) continue;
      const existing = derivativeUnderlyings.get(key);
      if (!existing || (inst.expiry && existing.expiry && inst.expiry < existing.expiry)) {
        derivativeUnderlyings.set(key, inst);
      }
    }
  }

  const underlyings: Underlying[] = [];
  const seen = new Set<string>();
  const push = (u: Underlying) => {
    const id = `${u.instrumentKey}`;
    if (seen.has(id)) return;
    seen.add(id);
    underlyings.push(u);
  };

  for (const inst of instruments) {
    if (inst.segment !== "NSE_INDEX" && inst.segment !== "BSE_INDEX") continue;
    // Only indices that actually have listed derivatives are eligible: an index without
    // a futures contract cannot produce basis, volume profile or option-chain evidence.
    if (!derivativeUnderlyings.has(inst.instrumentKey)) continue;
    push({
      underlyingKey: inst.instrumentKey,
      symbol: inst.tradingSymbol,
      name: inst.name || inst.tradingSymbol,
      exchange: inst.segment === "BSE_INDEX" ? "BSE" : "NSE",
      universe: "index",
      lotSize: null,
      instrumentKey: inst.instrumentKey,
    });
  }

  for (const [key, fut] of derivativeUnderlyings) {
    const symbol = fut.underlyingSymbol ?? fut.name;
    if (!symbol) continue;
    addStockUnderlying(underlyings, seen, key, symbol, fut);
  }

  underlyings.sort((a, b) => {
    const rank = (u: Underlying) => {
      if (u.universe !== "index") return 10;
      const name = u.name.trim().toUpperCase().replace(/^(NSE|BSE)\s+/, "");
      if (name === "NIFTY 50") return 0;
      if (name === "SENSEX") return 1;
      if (name === "NIFTY BANK") return 2;
      if (name === "NIFTY FIN SERVICE" || name === "FINNIFTY") return 3;
      if (name === "MIDCPNIFTY" || name === "NIFTY MIDCAP SELECT") return 4;
      return 5;
    };
    const diff = rank(a) - rank(b);
    return diff !== 0 ? diff : a.name.localeCompare(b.name);
  });

  return { underlyings, derivativeUnderlyings };
}

function addStockUnderlying(
  underlyings: Underlying[],
  seen: Set<string>,
  key: string,
  symbol: string,
  fut: Instrument,
) {
  if (seen.has(key)) return;
  seen.add(key);
  underlyings.push({
    underlyingKey: key,
    symbol,
    name: fut.name || symbol,
    exchange: fut.segment === "BSE_FO" ? "BSE" : "NSE",
    universe: "stock",
    lotSize: fut.lotSize,
    instrumentKey: key,
  });
}

export async function loadInstrumentMaster(force = false): Promise<InstrumentMaster> {
  if (!force && cache.master && Date.now() - cache.master.fetchedAt < MASTER_TTL_MS) {
    return cache.master;
  }
  if (cache.inflight) return cache.inflight;

  cache.inflight = (async () => {
    const attempts: { url: string; error: string }[] = [];
    for (const url of UPSTOX.instrumentMasterCandidates) {
      try {
        const response = await fetch(url, {
          headers: { Accept: "application/gzip, application/json" },
          cache: "no-store",
          signal: AbortSignal.timeout(120_000),
        });
        if (!response.ok) {
          attempts.push({ url, error: `HTTP ${response.status}` });
          continue;
        }
        const buffer = Buffer.from(await response.arrayBuffer());
        let json: string;
        try {
          json = gunzipSync(buffer).toString("utf8");
        } catch {
          json = buffer.toString("utf8");
        }
        const parsed = JSON.parse(json) as unknown;
        if (!Array.isArray(parsed)) {
          attempts.push({ url, error: "Response was not a JSON array" });
          continue;
        }
        const instruments = (parsed as RawInstrument[])
          .map(normalizeInstrument)
          .filter(
            (inst) =>
              inst.instrumentKey.length > 0 &&
              (inst.segment === "NSE_FO" ||
                inst.segment === "BSE_FO" ||
                inst.segment === "NSE_INDEX" ||
                inst.segment === "BSE_INDEX"),
          );
        const { underlyings } = indexUnderlyingCandidates(instruments);
        const derivativeCount = instruments.filter(
          (i) => i.instrumentType === "FUT" || i.instrumentType === "CE" || i.instrumentType === "PE",
        ).length;
        const master: InstrumentMaster = {
          fetchedAt: Date.now(),
          sourceUrl: url,
          instruments,
          byKey: new Map(instruments.map((inst) => [inst.instrumentKey, inst])),
          underlyings,
          derivativeCount,
        };
        cache.master = master;
        try {
          await db.insert(instrumentMasterSnapshots).values({
            sourceUrl: url,
            fetchedAt: new Date(master.fetchedAt),
            rowCount: instruments.length,
            derivativeCount,
            gzipBase64: gzipSync(buffer).toString("base64"),
            sha256: crypto.createHash("sha256").update(buffer).digest("hex"),
          });
        } catch {
          // Persisting the audit snapshot must never block data availability.
        }
        return master;
      } catch (error) {
        attempts.push({ url, error: error instanceof Error ? error.message : "Unknown fetch failure" });
      }
    }
    throw new Error(
      `Unable to load the Upstox instrument master from any documented endpoint. ${attempts
        .map((a) => `${a.url}: ${a.error}`)
        .join(" | ")}`,
    );
  })();

  try {
    return await cache.inflight;
  } finally {
    cache.inflight = undefined;
  }
}

export function findUnderlying(master: InstrumentMaster, instrumentKey: string): Underlying | null {
  return master.underlyings.find((u) => u.instrumentKey === instrumentKey) ?? null;
}

export function futuresForUnderlying(master: InstrumentMaster, underlyingKey: string): Instrument[] {
  return master.instruments
    .filter(
      (inst) =>
        inst.instrumentType === "FUT" &&
        (inst.segment === "NSE_FO" || inst.segment === "BSE_FO") &&
        (inst.underlyingKey === underlyingKey || inst.instrumentKey === underlyingKey),
    )
    .sort((a, b) => (a.expiry ?? "").localeCompare(b.expiry ?? ""));
}

export function optionExpiries(master: InstrumentMaster, underlyingKey: string): string[] {
  const set = new Set<string>();
  for (const inst of master.instruments) {
    if (inst.instrumentType !== "CE" && inst.instrumentType !== "PE") continue;
    if (inst.underlyingKey !== underlyingKey) continue;
    if (inst.expiry) set.add(inst.expiry);
  }
  return [...set].sort();
}

export function optionStrikes(master: InstrumentMaster, underlyingKey: string, expiry: string): Instrument[] {
  return master.instruments.filter(
    (inst) =>
      (inst.instrumentType === "CE" || inst.instrumentType === "PE") &&
      inst.underlyingKey === underlyingKey &&
      inst.expiry === expiry,
  );
}

export type UniversePayload = {
  fetchedAt: string;
  sourceUrl: string;
  totalInstruments: number;
  derivativeCount: number;
  underlyings: Underlying[];
  stale: boolean;
};

export async function universePayload(force = false): Promise<UniversePayload> {
  const master = await loadInstrumentMaster(force);
  return {
    fetchedAt: new Date(master.fetchedAt).toISOString(),
    sourceUrl: master.sourceUrl,
    totalInstruments: master.instruments.length,
    derivativeCount: master.derivativeCount,
    underlyings: master.underlyings,
    stale: Date.now() - master.fetchedAt > MASTER_TTL_MS,
  };
}

export async function lastMasterSnapshotMeta() {
  const rows = await db
    .select({
      fetchedAt: instrumentMasterSnapshots.fetchedAt,
      sourceUrl: instrumentMasterSnapshots.sourceUrl,
      rowCount: instrumentMasterSnapshots.rowCount,
      derivativeCount: instrumentMasterSnapshots.derivativeCount,
    })
    .from(instrumentMasterSnapshots)
    .orderBy(desc(instrumentMasterSnapshots.createdAt))
    .limit(1);
  return rows[0] ?? null;
}
