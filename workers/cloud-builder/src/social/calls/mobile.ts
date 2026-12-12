// Call addresses are separate from Expo: a PushKit token is not the ordinary APNs token,
// and FCM data-only messages need the installation's native token. Never log any of them.
import { symmetricDecrypt, symmetricEncrypt } from "better-auth/crypto";
import { sha256Hex } from "../../hash.js";
import { betterAuthCipherKey, betterAuthKeys } from "../../secret-rotation.js";
import { enforceOwnerRateLimit } from "../../owner-store/rate-limit.js";
import type { OwnerContext } from "../../owner-store/registry.js";
import type { MobileRouteResult } from "../../owner-store/domains/devices.js";
import { TEST_ACCOUNT_EMAIL_SUFFIX } from "../../auth/config.js";
import { callsConfigured } from "./hub-calls.js";

export type CallAddress = {
  platform: "ios" | "android";
  appId: string;
  development: boolean;
  deviceId: string;
  token: string;
  apnsToken?: string;
};

const deviceId = (value: unknown): value is string => typeof value === "string" && /^[a-zA-Z0-9_-]{6,128}$/u.test(value);
const appleToken = (value: unknown): value is string => typeof value === "string" && /^(?:[a-fA-F0-9]{2}){16,128}$/u.test(value);
const parse = (body: Record<string, unknown>): CallAddress | null => {
  const { mobileDeviceId, appId, platform, development, token, apnsToken } = body;
  if (!deviceId(mobileDeviceId) || typeof development !== "boolean" || typeof appId !== "string") return null;
  if (platform === "ios") {
    if (!["com.stella.mobile", "com.stella.rune", "com.stella.rune.dev"].includes(appId) || !appleToken(token)) return null;
    if (apnsToken !== undefined && (!appleToken(apnsToken) || token.toLowerCase() === apnsToken.toLowerCase())) return null;
    return { platform, appId, deviceId: mobileDeviceId, development, token: token.toLowerCase(), ...(apnsToken ? { apnsToken: apnsToken.toLowerCase() } : {}) };
  }
  if (platform !== "android" || !["com.fromyou.stella", "com.stella.rune.dev"].includes(appId) || apnsToken !== undefined) return null;
  if (typeof token !== "string" || !/^[a-zA-Z0-9_:-]{16,4096}$/u.test(token)) return null;
  return { platform, appId, deviceId: mobileDeviceId, development, token };
};

const ok = { status: 200, body: { ok: true } };
const forbidden = { status: 403, body: { error: "Sign in again to receive calls." } };

export const registerCallToken = async (ctx: OwnerContext, sessionId: string, body: Record<string, unknown>): Promise<MobileRouteResult> => {
  if (!sessionId) return forbidden;
  const keys = betterAuthKeys(ctx.env);
  const db = ctx.env.DB;
  if (!callsConfigured(ctx.env) || !db || !keys) return { status: 503, body: { error: "Calls aren't set up on this server." } };
  const address = parse(body);
  if (!address) return { status: 400, body: { error: "Invalid call registration." } };
  enforceOwnerRateLimit(ctx.db, ctx.now, "call.register", { count: 60, windowMs: 60_000 }, "Too many requests.");
  const enc = await symmetricEncrypt({ key: betterAuthCipherKey(keys), data: JSON.stringify({ ...address, ownerId: ctx.ownerId, sessionId }) });
  // REPLACE is atomic on all three identities: session, owner's device and globally unique
  // token. Even an in-flight registration cannot recreate a row after the session is gone.
  const [insert] = await db.batch([
    db.prepare(`INSERT OR REPLACE INTO mobile_call_tokens (session_id, owner_id, device_id, token_hash, address_enc, updated_at)
                SELECT s.id, s.userId, ?, ?, ?, ? FROM "session" s JOIN "user" u ON u.id = s.userId
                WHERE s.id = ? AND s.userId = ? AND s.expiresAt > ? AND COALESCE(u.isAnonymous, 0) = 0`)
      .bind(address.deviceId, await sha256Hex(address.token), enc, ctx.now, sessionId, ctx.ownerId, new Date().toISOString()),
    db.prepare(`DELETE FROM mobile_call_tokens WHERE session_id IN
                (SELECT session_id FROM mobile_call_tokens WHERE owner_id = ? ORDER BY updated_at DESC, rowid DESC LIMIT -1 OFFSET 25)`).bind(ctx.ownerId),
  ]);
  return insert?.meta.changes ? ok : forbidden;
};

export const unregisterCallToken = async (ctx: OwnerContext, sessionId: string, mobileDeviceId?: unknown): Promise<MobileRouteResult> => {
  if (!sessionId) return forbidden;
  // Also called by ordinary push-token/unregister, whose installation id may differ.
  await ctx.env.DB?.prepare(`DELETE FROM mobile_call_tokens WHERE owner_id = ? AND (session_id = ? OR device_id = ?)`)
    .bind(ctx.ownerId, sessionId, deviceId(mobileDeviceId) ? mobileDeviceId : null).run();
  return ok;
};

type AddressRow = { session_id: string; address_enc: string; test_account: number };
export const callAddresses = async (ctx: OwnerContext) => {
  const keys = betterAuthKeys(ctx.env);
  const db = ctx.env.DB;
  if (!db || !keys) return [];
  const { results } = await db.prepare(`SELECT t.session_id, t.address_enc, lower(u.email) LIKE ? AS test_account
    FROM mobile_call_tokens t JOIN "session" s ON s.id = t.session_id AND s.userId = t.owner_id JOIN "user" u ON u.id = t.owner_id
    WHERE t.owner_id = ? AND s.expiresAt > ? AND COALESCE(u.isAnonymous, 0) = 0 LIMIT 25`)
    .bind(`%${TEST_ACCOUNT_EMAIL_SUFFIX}`, ctx.ownerId, new Date().toISOString()).all<AddressRow>();
  return Promise.all(results.map(async (row) => {
    try {
      const value = JSON.parse(await symmetricDecrypt({ key: betterAuthCipherKey(keys), data: row.address_enc })) as CallAddress & { ownerId: string; sessionId: string };
      if (value.ownerId !== ctx.ownerId || value.sessionId !== row.session_id) return null;
      return {
        address: value,
        test: row.test_account === 1,
        // Signing (particularly the OAuth exchange) can race a logout, rotation or account switch.
        registered: async () => !!await db.prepare(`SELECT 1 FROM mobile_call_tokens t JOIN "session" s ON s.id = t.session_id
          WHERE t.session_id = ? AND t.address_enc = ? AND s.expiresAt > ?`).bind(row.session_id, row.address_enc, new Date().toISOString()).first(),
        // Never prune a replacement registration in response to an older send.
        prune: () => db.prepare("DELETE FROM mobile_call_tokens WHERE session_id = ? AND address_enc = ?").bind(row.session_id, row.address_enc).run(),
      };
    } catch {
      return null;
    }
  }));
};
