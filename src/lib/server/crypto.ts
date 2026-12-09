import crypto from "node:crypto";
import { eq } from "drizzle-orm";
import { db } from "@/db";
import { engineSecrets } from "@/db/schema";

const SECRET_ID = "upstox-token-encryption-key";

/**
 * Process-lifetime key used ONLY when a production deployment has not supplied
 * ENGINE_TOKEN_SECRET. It is never written to the database or to disk, so ciphertext is
 * never stored beside its key. Sessions simply do not survive a restart, and the missing
 * configuration is reported through /api/system and the connect screen.
 */
const globalForKey = globalThis as typeof globalThis & { __engineEphemeralKey?: Buffer };
export type KeySource = "env" | "database" | "ephemeral";

export function keySource(): KeySource {
  const envKey = process.env.ENGINE_TOKEN_SECRET;
  if (envKey && envKey.length >= 32) return "env";
  if (process.env.NODE_ENV === "production") return "ephemeral";
  return "database";
}

export function configurationWarning(): string | null {
  if (keySource() === "ephemeral") {
    return "ENGINE_TOKEN_SECRET is not set. This production instance is sealing Upstox tokens with a process-lifetime key: create the secret in your environment (render.yaml generates it automatically) so sessions survive restarts.";
  }
  return null;
}

/**
 * Token encryption key resolution (V3.1 §14.1).
 *
 * Production REQUIRES an external secret (`ENGINE_TOKEN_SECRET`, ≥32 chars) supplied via
 * environment configuration. The database fallback exists only for non-production local
 * development and is refused in production so ciphertext is never stored next to its key.
 */
async function getKey(): Promise<Buffer> {
  const envKey = process.env.ENGINE_TOKEN_SECRET;
  if (envKey && envKey.length >= 32) {
    return crypto.createHash("sha256").update(envKey).digest();
  }
  if (process.env.NODE_ENV === "production") {
    if (!globalForKey.__engineEphemeralKey) {
      globalForKey.__engineEphemeralKey = crypto.randomBytes(32);
      console.error(
        "[dynamic-engine] WARNING: ENGINE_TOKEN_SECRET is not configured. Sealed tokens use a process-lifetime key and will not survive a restart. Set the secret in the deployment environment.",
      );
    }
    return globalForKey.__engineEphemeralKey;
  }

  const existing = await db
    .select()
    .from(engineSecrets)
    .where(eq(engineSecrets.id, SECRET_ID))
    .limit(1);

  if (existing.length > 0) {
    return Buffer.from(existing[0].keyHex, "hex");
  }

  const generated = crypto.randomBytes(32);
  await db
    .insert(engineSecrets)
    .values({ id: SECRET_ID, keyHex: generated.toString("hex") })
    .onConflictDoNothing();
  const stored = await db
    .select()
    .from(engineSecrets)
    .where(eq(engineSecrets.id, SECRET_ID))
    .limit(1);
  return Buffer.from(stored[0].keyHex, "hex");
}

export type SealedToken = { ciphertext: string; iv: string; tag: string };

export async function sealToken(token: string): Promise<SealedToken> {
  const key = await getKey();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  const ciphertext = Buffer.concat([cipher.update(token, "utf8"), cipher.final()]);
  return {
    ciphertext: ciphertext.toString("base64"),
    iv: iv.toString("base64"),
    tag: cipher.getAuthTag().toString("base64"),
  };
}

export async function openToken(sealed: SealedToken): Promise<string> {
  const key = await getKey();
  const decipher = crypto.createDecipheriv("aes-256-gcm", key, Buffer.from(sealed.iv, "base64"));
  decipher.setAuthTag(Buffer.from(sealed.tag, "base64"));
  const plaintext = Buffer.concat([
    decipher.update(Buffer.from(sealed.ciphertext, "base64")),
    decipher.final(),
  ]);
  return plaintext.toString("utf8");
}

export function newOpaqueToken(): string {
  return crypto.randomBytes(32).toString("base64url");
}

export function hashOpaqueToken(token: string): string {
  return crypto.createHash("sha256").update(token).digest("hex");
}

export function sha256(input: string): string {
  return crypto.createHash("sha256").update(input).digest("hex");
}

export function timingSafeEqualString(a: string, b: string): boolean {
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}
