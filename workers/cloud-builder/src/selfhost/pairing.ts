import {
  PAIRING_CLAIM_PROOF_PATTERN,
  PAIRING_IN_PROGRESS_CODE,
  PAIRING_MAX_ATTEMPTS,
  PAIRING_TTL_MS,
  REVIEW_PAIRING_DEFAULT_DAYS,
  REVIEW_PAIRING_MAX_DAYS,
  formatPairingLink,
  type PairingClaimRequest,
  type PairingClaimResponse,
  type PairingStartResponse,
  type PairingStatusResponse,
} from "@stella/contracts/self-host";
import { makeSignature, symmetricDecrypt, symmetricEncrypt } from "better-auth/crypto";
import { bearerCredential } from "../../../shared/bearer.js";
import { adminAccessDenied } from "../admin/access.js";
import { createAuth, backendUrl, ownerInternalCall } from "../auth/auth.js";
import { revokeOwnerSessions } from "../session-revocation.js";
import { verifyUserToken } from "../auth-jwt.js";
import { clientIp, rateKeyForIp } from "../http/client-ip.js";
import { fail, json } from "../http/response.js";
import { fixedWorkSha256SecretEqual } from "../service-bearer.js";
import { serverDiscovery } from "./discovery.js";
import { ownerModeEnabled } from "./owner-mode.js";
import { betterAuthCipherKey, betterAuthKeys } from "../secret-rotation.js";
import { readServerIdentity, type ServerIdentity } from "./owner.js";

export const DEVICE_PAIRING_PREFIX = "/api/auth/device-pairing/";

const CLAIM_WINDOW_MS = 10 * 60_000;
const CLAIMS_PER_IP_PER_WINDOW = 10;
const STARTS_PER_WINDOW = 30;
const DEVICE_NAME_MAX = 80;
const RECEIPT_WINDOW_MS = 10 * 60_000;
const RECEIPT_MAX_DELIVERIES = 5;
const CLAIM_LEASE_MS = 30_000;
const PLATFORMS = new Set(["ios", "android", "macos", "windows", "linux", "web", "cli"]);
const ID_PATTERN = /^[A-Za-z0-9_-]{8,64}$/u;
const SECRET_PATTERN = /^[A-Za-z0-9_-]{32,128}$/u;

type PairingRow = {
  id: string;
  owner_user_id: string;
  secret_hash: string;
  status: string;
  attempts: number;
  expires_at: number;
  device_name: string | null;
  claimed_at: number | null;
  session_id: string | null;
  reusable: number;
  uses: number;
  claim_id: string | null;
};

const DAY_MS = 24 * 60 * 60_000;

const reviewPairingEnabled = (env: Cloudflare.Env): boolean =>
  (env as unknown as Record<string, unknown>).STELLA_REVIEW_PAIRING === "1";

const readStart = async (request: Request): Promise<{ review: boolean; days: number } | null> => {
  const text = await request.text().catch(() => "");
  if (!text.trim()) return { review: false, days: 0 };
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return null;
  }
  if (!body || typeof body !== "object") return null;
  const { review, days } = body as { review?: unknown; days?: unknown };
  if (review !== undefined && typeof review !== "boolean") return null;
  if (!review) return { review: false, days: 0 };
  if (days === undefined) return { review: true, days: REVIEW_PAIRING_DEFAULT_DAYS };
  if (typeof days !== "number" || !Number.isInteger(days) || days < 1 || days > REVIEW_PAIRING_MAX_DAYS) return null;
  return { review: true, days };
};

const db = (env: Cloudflare.Env): D1Database => {
  if (!env.DB) throw new Error("D1 is not bound.");
  return env.DB;
};

const base64url = (bytes: Uint8Array): string =>
  btoa(String.fromCharCode(...bytes)).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/u, "");

const randomToken = (bytes: number): string => base64url(crypto.getRandomValues(new Uint8Array(bytes)));

const sha256Hex = async (value: string): Promise<string> =>
  Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value))), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");

const constantTimeEqual = (left: string, right: string): boolean => {
  if (left.length !== right.length) return false;
  let difference = 0;
  for (let index = 0; index < left.length; index += 1) difference |= left.charCodeAt(index) ^ right.charCodeAt(index);
  return difference === 0;
};

const refuse = (status: number, code: string, error: string): Response => fail(status, error, { code });

const withinRate = async (env: Cloudflare.Env, key: string, limit: number, now: number): Promise<boolean> => {
  const windowStart = now - (now % CLAIM_WINDOW_MS);
  const row = await db(env)
    .prepare(
      `INSERT INTO device_pairing_rate (key, window_start, count) VALUES (?, ?, 1)
       ON CONFLICT(key) DO UPDATE SET
         count = CASE WHEN window_start = excluded.window_start THEN count + 1 ELSE 1 END,
         window_start = excluded.window_start
       RETURNING count`,
    )
    .bind(key, windowStart)
    .first<{ count: number }>();
  return (row?.count ?? 0) <= limit;
};

type Starter = { kind: "admin" } | { kind: "owner"; sessionId: string };

const authorizeStarter = async (
  request: Request,
  env: Cloudflare.Env,
  identity: ServerIdentity,
): Promise<Starter | Response> => {
  const credential = bearerCredential(request.headers.get("authorization")) ?? "";
  if (!credential) return refuse(401, "unauthenticated", "Sign in to connect a device.");
  const rawSecret = (env as unknown as Record<string, unknown>).STELLA_ADMIN_API_SECRET;
  const adminSecret = typeof rawSecret === "string" ? rawSecret.trim() : "";
  if (adminSecret && (await fixedWorkSha256SecretEqual(credential, adminSecret))) {
    const denied = await adminAccessDenied(request, env);
    return denied ?? { kind: "admin" };
  }
  if (credential.split(".").length === 3) {
    const verified = await verifyUserToken(credential, env);
    if (verified.ok && verified.token.ownerId === identity.ownerUserId) {
      return { kind: "owner", sessionId: verified.token.sessionId };
    }
    if (!verified.ok && verified.retryable) return refuse(503, "unavailable", "Couldn't check your sign-in. Try again.");
  } else {
    const session = (await createAuth(env)
      .api.getSession({ headers: new Headers({ authorization: `Bearer ${credential}` }) })
      .catch(() => null)) as { user?: { id?: string }; session?: { id?: string } } | null;
    if (session?.user?.id === identity.ownerUserId && session.session?.id) {
      return { kind: "owner", sessionId: session.session.id };
    }
  }
  return refuse(403, "forbidden", "Only this server's owner can connect devices.");
};

const ownerIdentity = async (env: Cloudflare.Env): Promise<ServerIdentity | Response> => {
  if (!ownerModeEnabled(env)) return refuse(404, "owner_mode_off", "This server doesn't use device pairing.");
  const identity = await readServerIdentity(env, true);
  return identity ?? refuse(409, "owner_missing", "This server has no owner yet. Run setup first.");
};

const start = async (request: Request, env: Cloudflare.Env): Promise<Response> => {
  const identity = await ownerIdentity(env);
  if (identity instanceof Response) return identity;
  const starter = await authorizeStarter(request, env, identity);
  if (starter instanceof Response) return starter;
  const options = await readStart(request);
  if (!options) {
    return refuse(400, "bad_request", `Send {} or {"review": true, "days": 1-${REVIEW_PAIRING_MAX_DAYS}}.`);
  }
  if (options.review && !reviewPairingEnabled(env)) {
    return refuse(403, "review_pairing_off", "Reusable review codes are off on this server (STELLA_REVIEW_PAIRING).");
  }
  if (options.review && starter.kind !== "admin") {
    return refuse(403, "forbidden", "Only the server's admin key can make a review code.");
  }
  const now = Date.now();
  if (!(await withinRate(env, `start:${identity.ownerUserId}`, STARTS_PER_WINDOW, now))) {
    return refuse(429, "pairing_rate_limited", "Too many pairing codes. Wait a few minutes.");
  }
  const pairingId = randomToken(16);
  const secret = randomToken(32);
  const expiresAt = now + (options.review ? options.days * DAY_MS : PAIRING_TTL_MS);
  await db(env)
    .prepare(
      `INSERT INTO device_pairings (id, owner_user_id, secret_hash, status, attempts, created_by, created_at, expires_at, reusable)
       VALUES (?, ?, ?, 'pending', 0, ?, ?, ?, ?)`,
    )
    .bind(
      pairingId,
      identity.ownerUserId,
      await sha256Hex(secret),
      starter.kind === "admin" ? "admin" : `session:${starter.sessionId}`,
      now,
      expiresAt,
      options.review ? 1 : 0,
    )
    .run();
  console.log(JSON.stringify({ event: "device_pairing_started", by: starter.kind, review: options.review }));
  const body: PairingStartResponse = {
    pairingId,
    secret,
    expiresAt,
    link: formatPairingLink({ server: backendUrl(env), pairingId, secret }),
    ...(options.review ? { reusable: true } : {}),
  };
  return json(body);
};

const statusOf = (row: PairingRow, now: number): PairingStatusResponse["status"] => {
  if (row.status === "claimed") return "claimed";
  if (row.status === "canceled") return "canceled";
  if (row.expires_at <= now || row.attempts >= PAIRING_MAX_ATTEMPTS) return "expired";
  return "pending";
};

const loadPairing = async (env: Cloudflare.Env, pairingId: string, ownerUserId: string): Promise<PairingRow | null> =>
  await db(env)
    .prepare("SELECT * FROM device_pairings WHERE id = ? AND owner_user_id = ?")
    .bind(pairingId, ownerUserId)
    .first<PairingRow>();

const status = async (request: Request, env: Cloudflare.Env): Promise<Response> => {
  const identity = await ownerIdentity(env);
  if (identity instanceof Response) return identity;
  const starter = await authorizeStarter(request, env, identity);
  if (starter instanceof Response) return starter;
  const pairingId = new URL(request.url).searchParams.get("pairingId") ?? "";
  if (!ID_PATTERN.test(pairingId)) return refuse(400, "bad_request", "Missing pairingId.");
  const row = await loadPairing(env, pairingId, identity.ownerUserId);
  if (!row) return refuse(404, "pairing_invalid", "No such pairing.");
  const body: PairingStatusResponse = {
    status: statusOf(row, Date.now()),
    deviceName: row.device_name,
    claimedAt: row.claimed_at,
    ...(row.reusable ? { reusable: true, uses: row.uses } : {}),
  };
  return json(body);
};

const cancel = async (request: Request, env: Cloudflare.Env): Promise<Response> => {
  const identity = await ownerIdentity(env);
  if (identity instanceof Response) return identity;
  const starter = await authorizeStarter(request, env, identity);
  if (starter instanceof Response) return starter;
  const body = (await request.json().catch(() => null)) as { pairingId?: unknown } | null;
  const pairingId = typeof body?.pairingId === "string" ? body.pairingId : "";
  if (!ID_PATTERN.test(pairingId)) return refuse(400, "bad_request", "Missing pairingId.");
  const result = await db(env)
    .prepare("UPDATE device_pairings SET status = 'canceled' WHERE id = ? AND owner_user_id = ? AND status = 'pending'")
    .bind(pairingId, identity.ownerUserId)
    .run();
  const signedOut = await revokePairingSessions(env, pairingId, identity.ownerUserId);
  return json({ canceled: Boolean(result.meta.changes), ...(signedOut ? { signedOut } : {}) });
};

const revokePairingSessions = async (env: Cloudflare.Env, pairingId: string, ownerUserId: string): Promise<number> => {
  const { results } = await db(env)
    .prepare(
      `SELECT s.session_id FROM device_pairing_sessions s
       JOIN device_pairings p ON p.id = s.pairing_id
       WHERE s.pairing_id = ? AND p.owner_user_id = ? AND p.reusable = 1`,
    )
    .bind(pairingId, ownerUserId)
    .all<{ session_id: string }>();
  for (const { session_id: sessionId } of results) {
    await db(env).prepare(`DELETE FROM "session" WHERE "id" = ? AND "userId" = ?`).bind(sessionId, ownerUserId).run();
    await revokeOwnerSessions(env, ownerUserId, { sessionId }).catch(() => undefined);
    await ownerInternalCall(env, ownerUserId, "devices.pushSessionEnded", { sessionId }).catch(() => undefined);
  }
  await db(env).prepare("DELETE FROM device_pairing_sessions WHERE pairing_id = ?").bind(pairingId).run();
  return results.length;
};

const signedSessionToken = async (env: Cloudflare.Env, token: string): Promise<string> => {
  const context = await createAuth(env).$context;
  return encodeURIComponent(`${token}.${await makeSignature(token, context.secret)}`);
};

const readClaim = async (request: Request): Promise<PairingClaimRequest | null> => {
  const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
  if (!body || typeof body.pairingId !== "string" || typeof body.secret !== "string") return null;
  if (!ID_PATTERN.test(body.pairingId) || !SECRET_PATTERN.test(body.secret)) return null;
  const deviceName =
    typeof body.deviceName === "string"
      ? body.deviceName.replace(/[\u0000-\u001f\u007f]/gu, "").trim().slice(0, DEVICE_NAME_MAX) || undefined
      : undefined;
  const platform =
    typeof body.platform === "string" && PLATFORMS.has(body.platform)
      ? (body.platform as PairingClaimRequest["platform"])
      : undefined;
  if (body.proof !== undefined && (typeof body.proof !== "string" || !PAIRING_CLAIM_PROOF_PATTERN.test(body.proof))) {
    return null;
  }
  return {
    pairingId: body.pairingId,
    secret: body.secret,
    ...(deviceName ? { deviceName } : {}),
    ...(platform ? { platform } : {}),
    ...(typeof body.proof === "string" ? { proof: body.proof } : {}),
  };
};

type ReceiptRow = {
  pairing_id: string;
  proof_hash: string;
  state: string;
  claim_id: string | null;
  session_id: string | null;
  user_id: string | null;
  token_enc: string | null;
  deliveries: number;
  updated_at: number;
  expires_at: number;
};

const cipherKey = (env: Cloudflare.Env) => {
  const keys = betterAuthKeys(env);
  if (!keys) throw new Error("Missing required auth secret: BETTER_AUTH_SECRET");
  return betterAuthCipherKey(keys);
};

const loadReceipt = async (env: Cloudflare.Env, pairingId: string, proofHash: string) =>
  await db(env)
    .prepare("SELECT * FROM device_pairing_receipts WHERE pairing_id = ? AND proof_hash = ?")
    .bind(pairingId, proofHash)
    .first<ReceiptRow>();

const inProgress = (): Response =>
  refuse(409, PAIRING_IN_PROGRESS_CODE, "Still finishing the connection. Try again in a moment.");

const claimBody = async (env: Cloudflare.Env, sessionToken: string, userId: string): Promise<Response> => {
  const body: PairingClaimResponse = { sessionToken, userId, server: await serverDiscovery(env) };
  return json(body);
};

/** The device that made the claim, asking again with its proof: the same outcome, no new session. */
const redeliver = async (
  env: Cloudflare.Env,
  input: PairingClaimRequest,
  receipt: ReceiptRow,
  now: number,
): Promise<Response> => {
  const row = await db(env).prepare("SELECT * FROM device_pairings WHERE id = ?").bind(input.pairingId).first<PairingRow>();
  if (!row || !constantTimeEqual(await sha256Hex(input.secret), row.secret_hash)) {
    return refuse(401, "pairing_invalid", "That pairing code isn't valid.");
  }
  if (receipt.state !== "complete" || !receipt.token_enc || !receipt.user_id) return inProgress();
  if (receipt.expires_at <= now) return refuse(410, "pairing_claimed", "This pairing code was already used.");
  const counted = await db(env)
    .prepare(
      `UPDATE device_pairing_receipts SET deliveries = deliveries + 1, updated_at = ?
       WHERE pairing_id = ? AND proof_hash = ? AND state = 'complete' AND deliveries < ?`,
    )
    .bind(now, receipt.pairing_id, receipt.proof_hash, RECEIPT_MAX_DELIVERIES)
    .run();
  if ((counted.meta.changes ?? 0) === 0) return refuse(410, "pairing_claimed", "This pairing code was already used.");
  const sessionToken = await symmetricDecrypt({ key: cipherKey(env), data: receipt.token_enc });
  console.log(JSON.stringify({ event: "device_pairing_redelivered", deliveries: receipt.deliveries + 1 }));
  return await claimBody(env, sessionToken, receipt.user_id);
};

/** Deletes a session this claim made, unless a committed code or receipt already hands it to a device. */
const deleteUnclaimedSession = async (env: Cloudflare.Env, sessionId: string, ownerUserId: string) => {
  const deleted = await db(env)
    .prepare(
      `DELETE FROM "session" WHERE "id" = ? AND "userId" = ?
         AND NOT EXISTS (SELECT 1 FROM device_pairings WHERE session_id = ?)
         AND NOT EXISTS (SELECT 1 FROM device_pairing_sessions WHERE session_id = ?)
         AND NOT EXISTS (SELECT 1 FROM device_pairing_receipts WHERE session_id = ? AND state = 'complete')`,
    )
    .bind(sessionId, ownerUserId, sessionId, sessionId, sessionId)
    .run();
  if ((deleted.meta.changes ?? 0) === 0) return;
  await revokeOwnerSessions(env, ownerUserId, { sessionId }).catch(() => undefined);
};

/** One claim's hold on a code: its generation is on the pairing (single-use) and on the device's receipt. */
type Hold = { claimId: string; secretHash: string; ownerUserId: string; reusable: boolean };

const RECEIPT_CLAIMING = "SELECT 1 FROM device_pairing_receipts WHERE pairing_id = ? AND proof_hash = ? AND state = 'claiming'";

/**
 * Takes over this device's own claim whose worker stalled past the lease: a new generation on the
 * receipt and, for a single-use code, on the pairing it holds, both or neither. Null when the
 * stalled claim no longer holds the code (it is forgotten, so the device claims afresh).
 */
const takeOver = async (
  env: Cloudflare.Env,
  input: PairingClaimRequest,
  proofHash: string,
  receipt: ReceiptRow,
  providedHash: string,
  claimId: string,
  now: number,
): Promise<Hold | Response | null> => {
  const row = await db(env).prepare("SELECT * FROM device_pairings WHERE id = ?").bind(input.pairingId).first<PairingRow>();
  if (!row || !constantTimeEqual(providedHash, row.secret_hash)) {
    return refuse(401, "pairing_invalid", "That pairing code isn't valid.");
  }
  const reusable = row.reusable === 1;
  const holds = reusable
    ? row.status === "pending"
    : row.status === "claiming" && row.session_id === null && row.claim_id === receipt.claim_id;
  if (!holds || row.expires_at <= now) {
    await db(env)
      .prepare(
        `DELETE FROM device_pairing_receipts
         WHERE pairing_id = ? AND proof_hash = ? AND state = 'claiming' AND claim_id IS ? AND updated_at = ?`,
      )
      .bind(input.pairingId, proofHash, receipt.claim_id, receipt.updated_at)
      .run();
    return null;
  }
  const receiptTaken = reusable
    ? db(env)
        .prepare(
          `UPDATE device_pairing_receipts SET claim_id = ?, updated_at = ?
           WHERE pairing_id = ? AND proof_hash = ? AND state = 'claiming' AND claim_id IS ? AND updated_at = ?
             AND EXISTS (SELECT 1 FROM device_pairings WHERE id = ? AND status = 'pending' AND reusable = 1)`,
        )
        .bind(claimId, now, input.pairingId, proofHash, receipt.claim_id, receipt.updated_at, input.pairingId)
    : db(env)
        .prepare(
          `UPDATE device_pairing_receipts SET claim_id = ?, updated_at = ?
           WHERE pairing_id = ? AND proof_hash = ? AND state = 'claiming' AND claim_id IS ? AND updated_at = ?
             AND EXISTS (SELECT 1 FROM device_pairings
                         WHERE id = ? AND status = 'claiming' AND session_id IS NULL AND claim_id IS ?)`,
        )
        .bind(claimId, now, input.pairingId, proofHash, receipt.claim_id, receipt.updated_at, input.pairingId, receipt.claim_id);
  const [taken] = await db(env).batch([
    receiptTaken,
    ...(reusable
      ? []
      : [
          db(env)
            .prepare(
              `UPDATE device_pairings SET claim_id = ?, claimed_at = ?
               WHERE id = ? AND status = 'claiming' AND session_id IS NULL AND claim_id IS ?
                 AND EXISTS (${RECEIPT_CLAIMING} AND claim_id = ?)`,
            )
            .bind(claimId, now, input.pairingId, receipt.claim_id, input.pairingId, proofHash, claimId),
        ]),
  ]);
  if ((taken?.meta.changes ?? 0) === 0) return inProgress();
  return { claimId, secretHash: row.secret_hash, ownerUserId: row.owner_user_id, reusable };
};

/** A fresh claim: counts the try, checks the secret, and holds the code under this claim's generation. */
const holdFresh = async (
  env: Cloudflare.Env,
  input: PairingClaimRequest,
  proofHash: string | null,
  providedHash: string,
  claimId: string,
  now: number,
): Promise<Hold | Response> => {
  // A single-use claim whose worker died before finishing goes back to pending after the lease,
  // so the code is usable again (its device's proof, if any, is forgotten with it).
  await db(env).batch([
    db(env)
      .prepare(
        `DELETE FROM device_pairing_receipts WHERE pairing_id = ? AND state = 'claiming' AND updated_at <= ?
           AND EXISTS (SELECT 1 FROM device_pairings p WHERE p.id = ? AND p.status = 'claiming' AND p.claimed_at <= ?
                         AND p.session_id IS NULL AND p.claim_id IS device_pairing_receipts.claim_id)`,
      )
      .bind(input.pairingId, now - CLAIM_LEASE_MS, input.pairingId, now - CLAIM_LEASE_MS),
    db(env)
      .prepare(
        `UPDATE device_pairings SET status = 'pending', claimed_at = NULL, claim_id = NULL
         WHERE id = ? AND status = 'claiming' AND claimed_at <= ? AND session_id IS NULL`,
      )
      .bind(input.pairingId, now - CLAIM_LEASE_MS),
  ]);
  const attempt = await db(env)
    .prepare(
      `UPDATE device_pairings SET attempts = attempts + 1
       WHERE id = ? AND status = 'pending' AND expires_at > ? AND attempts < ?
       RETURNING secret_hash, owner_user_id, attempts, reusable`,
    )
    .bind(input.pairingId, now, PAIRING_MAX_ATTEMPTS)
    .first<{ secret_hash: string; owner_user_id: string; attempts: number; reusable: number }>();
  if (!attempt) {
    const row = await db(env).prepare("SELECT * FROM device_pairings WHERE id = ?").bind(input.pairingId).first<PairingRow>();
    if (!row) return refuse(404, "pairing_invalid", "That pairing code isn't valid.");
    if (row.status === "claiming" && row.expires_at > now) return refuse(410, "pairing_claimed", "This pairing code was already used.");
    const state = statusOf(row, now);
    if (state === "claimed") return refuse(410, "pairing_claimed", "This pairing code was already used.");
    if (state === "canceled") return refuse(410, "pairing_canceled", "This pairing code was canceled.");
    if (row.attempts >= PAIRING_MAX_ATTEMPTS) {
      return refuse(403, "pairing_too_many_attempts", "Too many wrong tries. Make a new pairing code.");
    }
    return refuse(410, "pairing_expired", "This pairing code expired. Make a new one.");
  }
  if (!constantTimeEqual(providedHash, attempt.secret_hash)) {
    console.warn(JSON.stringify({ event: "device_pairing_wrong_secret", attempts: attempt.attempts }));
    return attempt.attempts >= PAIRING_MAX_ATTEMPTS
      ? refuse(403, "pairing_too_many_attempts", "Too many wrong tries. Make a new pairing code.")
      : refuse(401, "pairing_invalid", "That pairing code isn't valid.");
  }
  if (proofHash) {
    const recorded = await db(env)
      .prepare(
        `INSERT INTO device_pairing_receipts (pairing_id, proof_hash, state, claim_id, created_at, updated_at, expires_at)
         VALUES (?, ?, 'claiming', ?, ?, ?, ?) ON CONFLICT (pairing_id, proof_hash) DO NOTHING`,
      )
      .bind(input.pairingId, proofHash, claimId, now, now, now + RECEIPT_WINDOW_MS)
      .run();
    if ((recorded.meta.changes ?? 0) === 0) return inProgress();
  }
  if (attempt.reusable !== 1) {
    const held = await db(env)
      .prepare(
        `UPDATE device_pairings SET status = 'claiming', claimed_at = ?, claim_id = ?, device_name = ?, platform = ?
         WHERE id = ? AND status = 'pending' AND secret_hash = ? RETURNING owner_user_id`,
      )
      .bind(now, claimId, input.deviceName ?? null, input.platform ?? null, input.pairingId, attempt.secret_hash)
      .first<{ owner_user_id: string }>();
    if (!held) {
      if (proofHash) {
        await db(env)
          .prepare(`DELETE FROM device_pairing_receipts WHERE pairing_id = ? AND proof_hash = ? AND state = 'claiming' AND claim_id = ?`)
          .bind(input.pairingId, proofHash, claimId)
          .run();
      }
      return refuse(410, "pairing_claimed", "This pairing code was already used.");
    }
  }
  return { claimId, secretHash: attempt.secret_hash, ownerUserId: attempt.owner_user_id, reusable: attempt.reusable === 1 };
};

/**
 * The statements that hand `sessionId` to this claim, in one batch. The first is the claim's own
 * hold (its generation still on the pairing, or the reusable code still open, and on the device's
 * receipt); every later one runs only once the first has applied, so a lost hold changes nothing.
 */
const finishStatements = async (
  env: Cloudflare.Env,
  input: PairingClaimRequest,
  proofHash: string | null,
  hold: Hold,
  session: { id: string },
  sessionToken: string,
  now: number,
): Promise<D1PreparedStatement[]> => {
  const receiptHeld = proofHash ? ` AND EXISTS (${RECEIPT_CLAIMING} AND claim_id = ?)` : "";
  const receiptArgs = proofHash ? [input.pairingId, proofHash, hold.claimId] : [];
  const anchor = hold.reusable
    ? db(env)
        .prepare(
          `INSERT INTO device_pairing_sessions (pairing_id, session_id, created_at)
           SELECT ?, ?, ? WHERE EXISTS (SELECT 1 FROM device_pairings
                                        WHERE id = ? AND status = 'pending' AND reusable = 1 AND secret_hash = ?)${receiptHeld}`,
        )
        .bind(input.pairingId, session.id, now, input.pairingId, hold.secretHash, ...receiptArgs)
    : db(env)
        .prepare(
          `UPDATE device_pairings SET status = 'claimed', session_id = ?
           WHERE id = ? AND status = 'claiming' AND claim_id = ? AND session_id IS NULL${receiptHeld}`,
        )
        .bind(session.id, input.pairingId, hold.claimId, ...receiptArgs);
  const anchored = hold.reusable
    ? "EXISTS (SELECT 1 FROM device_pairing_sessions WHERE pairing_id = ? AND session_id = ?)"
    : "EXISTS (SELECT 1 FROM device_pairings WHERE id = ? AND status = 'claimed' AND session_id = ?)";
  const anchorArgs = [input.pairingId, session.id];
  return [
    anchor,
    ...(hold.reusable
      ? [
          db(env)
            .prepare(
              `UPDATE device_pairings SET attempts = 0, uses = uses + 1, claimed_at = ?, device_name = ?, platform = ?
               WHERE id = ? AND ${anchored}`,
            )
            .bind(now, input.deviceName ?? null, input.platform ?? null, input.pairingId, ...anchorArgs),
        ]
      : []),
    ...(proofHash
      ? [
          db(env)
            .prepare(
              `UPDATE device_pairing_receipts
                 SET state = 'complete', session_id = ?, user_id = ?, token_enc = ?, deliveries = 1, updated_at = ?, expires_at = ?
               WHERE pairing_id = ? AND proof_hash = ? AND state = 'claiming' AND claim_id = ? AND ${anchored}`,
            )
            .bind(
              session.id,
              hold.ownerUserId,
              await symmetricEncrypt({ key: cipherKey(env), data: sessionToken }),
              now,
              now + RECEIPT_WINDOW_MS,
              input.pairingId,
              proofHash,
              hold.claimId,
              ...anchorArgs,
            ),
        ]
      : []),
  ];
};

/** Whether a finish batch whose reply was lost did commit `sessionId` to this pairing. */
const finished = async (env: Cloudflare.Env, pairingId: string, hold: Hold, sessionId: string): Promise<boolean> => {
  const found = await db(env)
    .prepare(
      hold.reusable
        ? "SELECT 1 AS found FROM device_pairing_sessions WHERE pairing_id = ? AND session_id = ?"
        : "SELECT 1 AS found FROM device_pairings WHERE id = ? AND status = 'claimed' AND session_id = ?",
    )
    .bind(pairingId, sessionId)
    .first<{ found: number }>();
  return found !== null;
};

const claim = async (request: Request, env: Cloudflare.Env): Promise<Response> => {
  if (!ownerModeEnabled(env)) return refuse(404, "owner_mode_off", "This server doesn't use device pairing.");
  const now = Date.now();
  const ipKey = `claim:${await sha256Hex(rateKeyForIp(clientIp(request)))}`;
  if (!(await withinRate(env, ipKey, CLAIMS_PER_IP_PER_WINDOW, now))) {
    console.warn(JSON.stringify({ event: "device_pairing_rate_limited" }));
    return refuse(429, "pairing_rate_limited", "Too many tries. Wait a few minutes and scan a fresh code.");
  }
  const input = await readClaim(request);
  if (!input) return refuse(400, "bad_request", "That pairing code isn't valid.");
  const proofHash = input.proof ? await sha256Hex(`${input.pairingId}\n${input.proof}`) : null;
  const providedHash = await sha256Hex(input.secret);
  const claimId = randomToken(16);

  // A claim this device started: hand back its outcome, wait for it, or take over a stalled one.
  let hold: Hold | Response | null = null;
  if (proofHash) {
    const receipt = await loadReceipt(env, input.pairingId, proofHash);
    if (receipt) {
      const stalled = receipt.state === "claiming" && receipt.updated_at <= now - CLAIM_LEASE_MS;
      if (!stalled) return await redeliver(env, input, receipt, now);
      hold = await takeOver(env, input, proofHash, receipt, providedHash, claimId, now);
    }
  }
  hold ??= await holdFresh(env, input, proofHash, providedHash, claimId, now);
  if (hold instanceof Response) return hold;
  const held: Hold = hold;

  const ownerUserId = held.ownerUserId;
  let session: { id: string; token: string } | null = null;
  // Undo what this claim holds, so the code and the device's proof can be used again. Every
  // statement names this claim's generation, so it never touches a newer claim's hold.
  const compensate = async () => {
    if (session) await deleteUnclaimedSession(env, session.id, ownerUserId).catch(() => undefined);
    const undo = [
      ...(proofHash
        ? [
            db(env)
              .prepare("DELETE FROM device_pairing_receipts WHERE pairing_id = ? AND proof_hash = ? AND state = 'claiming' AND claim_id = ?")
              .bind(input.pairingId, proofHash, held.claimId),
          ]
        : []),
      ...(held.reusable
        ? []
        : [
            db(env)
              .prepare(
                `UPDATE device_pairings SET status = 'pending', claimed_at = NULL, claim_id = NULL
                 WHERE id = ? AND status = 'claiming' AND claim_id = ? AND session_id IS NULL`,
              )
              .bind(input.pairingId, held.claimId),
          ]),
    ];
    if (undo.length > 0) await db(env).batch(undo).catch(() => undefined);
  };
  let sessionToken: string;
  // Set when the finish may have committed but neither its reply nor a read-back says so. Nothing
  // is undone then: a committed receipt redelivers this session, and an uncommitted hold lapses
  // with its lease (the session, never handed out, expires on its own).
  let outcomeUnknown = false;
  try {
    const context = await createAuth(env).$context;
    session = (await context.internalAdapter.createSession(ownerUserId, false, {
      ipAddress: clientIp(request),
      userAgent: [input.deviceName, input.platform, request.headers.get("user-agent")]
        .filter(Boolean)
        .join(" · ")
        .slice(0, 400),
    })) as { id: string; token: string } | null;
    if (!session?.token) throw new Error("No session was created.");
    sessionToken = await signedSessionToken(env, session.token);
    const statements = await finishStatements(env, input, proofHash, held, session, sessionToken, now);
    let committed: boolean;
    try {
      const [anchor] = await db(env).batch(statements);
      committed = (anchor?.meta.changes ?? 0) > 0;
    } catch (error) {
      const readBack = await finished(env, input.pairingId, held, session.id).catch(() => null);
      outcomeUnknown = readBack === null;
      if (!readBack) throw error;
      committed = true;
    }
    if (!committed) {
      // This claim lost its hold meanwhile (a takeover, a cancel, or a reset): its session never reaches a device.
      await compensate();
      return refuse(410, "pairing_claimed", "This pairing code was already used.");
    }
  } catch (error) {
    if (!outcomeUnknown) await compensate();
    console.error(
      JSON.stringify({
        event: "device_pairing_claim_failed",
        outcomeUnknown,
        message: error instanceof Error ? error.message : String(error),
      }),
    );
    return refuse(503, "pairing_unavailable", "Couldn't finish connecting. Try again.");
  }
  console.log(
    JSON.stringify({ event: "device_pairing_claimed", platform: input.platform ?? null, reusable: held.reusable, proof: Boolean(proofHash) }),
  );
  return await claimBody(env, sessionToken, ownerUserId);
};

export const sweepDevicePairings = async (env: Cloudflare.Env, now = Date.now()): Promise<void> => {
  if (!ownerModeEnabled(env)) return;
  const { results: ended } = await db(env)
    .prepare(
      `SELECT DISTINCT p.id, p.owner_user_id FROM device_pairings p
       JOIN device_pairing_sessions s ON s.pairing_id = p.id
       WHERE p.reusable = 1 AND p.expires_at < ?`,
    )
    .bind(now)
    .all<{ id: string; owner_user_id: string }>();
  for (const pairing of ended) await revokePairingSessions(env, pairing.id, pairing.owner_user_id);
  await db(env).batch([
    db(env)
      .prepare("DELETE FROM device_pairing_sessions WHERE pairing_id IN (SELECT id FROM device_pairings WHERE expires_at < ?)")
      .bind(now - DAY_MS),
    db(env).prepare("DELETE FROM device_pairings WHERE expires_at < ?").bind(now - DAY_MS),
    db(env).prepare("DELETE FROM device_pairing_receipts WHERE expires_at < ?").bind(now),
    db(env).prepare("DELETE FROM device_pairing_rate WHERE window_start < ?").bind(now - CLAIM_WINDOW_MS),
  ]);
};

const ROUTES: Record<string, { method: string; run: (request: Request, env: Cloudflare.Env) => Promise<Response> }> = {
  start: { method: "POST", run: start },
  status: { method: "GET", run: status },
  cancel: { method: "POST", run: cancel },
  claim: { method: "POST", run: claim },
};

const CORS = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, POST, OPTIONS",
  "access-control-allow-headers": "authorization, content-type",
  "access-control-max-age": "7200",
};

export const handleDevicePairingRoute = async (request: Request, env: Cloudflare.Env): Promise<Response> => {
  const name = new URL(request.url).pathname.slice(DEVICE_PAIRING_PREFIX.length);
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
  const route = ROUTES[name];
  let response: Response;
  if (!route) response = refuse(404, "not_found", "Not found.");
  else if (request.method !== route.method) response = refuse(405, "method_not_allowed", "Method not allowed.");
  else {
    try {
      response = await route.run(request, env);
    } catch (error) {
      console.error(
        JSON.stringify({
          event: "device_pairing_failed",
          route: name,
          message: error instanceof Error ? error.message : String(error),
        }),
      );
      response = refuse(503, "pairing_unavailable", "Pairing is unavailable right now. Try again.");
    }
  }
  for (const [key, value] of Object.entries(CORS)) response.headers.set(key, value);
  return response;
};
