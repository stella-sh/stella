import {
  base64UrlDecode,
  base64UrlEncode,
  classicalDevicePublicKey,
  deviceKeyHash,
  devicePqKeyHash,
  expectedRawPublicKeyLength,
  isHybridDpopAlgorithm,
  type HybridDpopAlgorithm,
  type VerifiedDeviceKey,
} from "@stella/contracts/gateway/dpop";
import { log } from "../build-session/shared/keys.js";

export type DeviceKeyAdmission =
  | { ok: true; pqKeyHash?: string }
  | { ok: false; reason: "downgrade" | "key_mismatch" };

type PinRow = {
  alg: HybridDpopAlgorithm;
  public_key: string;
  bound_at: number;
  confirmed_at: number | null;
};

/**
 * How long a first hybrid proof stays tentative. A launcher tries a new app version and goes
 * back to the previous one when it doesn't come up (Windows killed working versions at 90 s
 * before launcher 286), so a computer can prove hybrid once and then return to a build that
 * has no hybrid key. A pin only becomes permanent once the device proves hybrid again after
 * this long, i.e. the hybrid build stayed.
 */
export const DEVICE_PQ_PIN_CONFIRM_AFTER_MS = 30 * 60_000;

/**
 * Confirmed-only pin cache: once a hybrid key has `confirmed_at !== null` in D1 it can never
 * be downgraded or mutated, so reconnects and device requests skip D1 completely.
 * Tentative pins (`confirmed_at IS NULL`) are NEVER cached so the 30-min rollback invariant holds.
 */
const CONFIRMED_PIN_CACHE_MAX = 2_048;
type ConfirmedPinEntry = {
  alg: HybridDpopAlgorithm;
  publicKey: string;
  pqKeyHash: string;
};
const confirmedPinCache = new Map<string, ConfirmedPinEntry>();

const cacheConfirmedPin = (hash: string, entry: ConfirmedPinEntry): void => {
  if (confirmedPinCache.size >= CONFIRMED_PIN_CACHE_MAX) {
    const oldest = confirmedPinCache.keys().next().value;
    if (oldest !== undefined) confirmedPinCache.delete(oldest);
  }
  confirmedPinCache.set(hash, entry);
};

export const clearConfirmedPinCache = (): void => {
  confirmedPinCache.clear();
};

const pinOf = (db: D1Database, hash: string) =>
  db
    .prepare("SELECT alg, public_key, bound_at, confirmed_at FROM device_pq_keys WHERE device_key_hash = ?")
    .bind(hash);

const hybridKeyOf = async (
  key: VerifiedDeviceKey,
): Promise<{ publicKey: string; pqKeyHash: string } | null> => {
  const hybrid = key.hybrid;
  if (!hybrid || !isHybridDpopAlgorithm(hybrid.alg)) return null;
  let raw: Uint8Array;
  try {
    raw = base64UrlDecode(hybrid.publicKey);
  } catch {
    return null;
  }
  if (raw.byteLength !== expectedRawPublicKeyLength(hybrid.alg)) return null;
  if ((await deviceKeyHash(classicalDevicePublicKey(hybrid.alg, raw))) !== key.deviceKeyHash) return null;
  return { publicKey: base64UrlEncode(raw), pqKeyHash: devicePqKeyHash(raw) };
};

/**
 * The per-device ratchet: the first hybrid key a device proves with is pinned to its classical
 * identity. The pin is tentative until the same key proves again `DEVICE_PQ_PIN_CONFIRM_AFTER_MS`
 * later; a classical proof while it is tentative is a rollback to a build without hybrid keys and
 * releases it. Once confirmed, only hybrid proofs with that exact key are admitted.
 */
export const admitDeviceKey = async (
  db: D1Database | undefined,
  key: VerifiedDeviceKey,
  now: number,
): Promise<DeviceKeyAdmission> => {
  const hybrid = key.hybrid ? await hybridKeyOf(key) : null;
  if (key.hybrid && !hybrid) return { ok: false, reason: "key_mismatch" };
  if (!db) return { ok: true };
  const cachedConfirmed = confirmedPinCache.get(key.deviceKeyHash);
  if (cachedConfirmed) {
    if (!key.hybrid || !hybrid) return { ok: false, reason: "downgrade" };
    if (cachedConfirmed.alg !== key.hybrid.alg || cachedConfirmed.publicKey !== hybrid.publicKey) {
      return { ok: false, reason: "key_mismatch" };
    }
    return { ok: true, pqKeyHash: cachedConfirmed.pqKeyHash };
  }
  if (!key.hybrid || !hybrid) {
    const pinned = await pinOf(db, key.deviceKeyHash).first<PinRow>();
    if (!pinned) return { ok: true };
    if (pinned.confirmed_at !== null) {
      try {
        cacheConfirmedPin(key.deviceKeyHash, {
          alg: pinned.alg,
          publicKey: pinned.public_key,
          pqKeyHash: devicePqKeyHash(base64UrlDecode(pinned.public_key)),
        });
      } catch {
        // Ignore malformed legacy row; still refuse downgrade.
      }
      return { ok: false, reason: "downgrade" };
    }
    const released = await db
      .prepare("DELETE FROM device_pq_keys WHERE device_key_hash = ? AND confirmed_at IS NULL")
      .bind(key.deviceKeyHash)
      .run();
    if ((released.meta?.changes ?? 0) === 0) {
      // Confirmed by a hybrid proof in the meantime.
      return { ok: false, reason: "downgrade" };
    }
    log("info", "device_key_pin_released", {
      deviceKeyHash: key.deviceKeyHash.slice(0, 12),
      pinAgeMs: Math.max(0, now - pinned.bound_at),
    });
    return { ok: true };
  }
  const [, , read] = await db.batch<PinRow>([
    db
      .prepare(
        `INSERT INTO device_pq_keys (device_key_hash, alg, public_key, bound_at) VALUES (?, ?, ?, ?)
         ON CONFLICT (device_key_hash) DO NOTHING`,
      )
      .bind(key.deviceKeyHash, key.hybrid.alg, hybrid.publicKey, now),
    db
      .prepare(
        `UPDATE device_pq_keys SET confirmed_at = ?
         WHERE device_key_hash = ? AND alg = ? AND public_key = ? AND confirmed_at IS NULL AND bound_at <= ?`,
      )
      .bind(now, key.deviceKeyHash, key.hybrid.alg, hybrid.publicKey, now - DEVICE_PQ_PIN_CONFIRM_AFTER_MS),
    pinOf(db, key.deviceKeyHash),
  ]);
  const pinned = read?.results?.[0];
  if (!pinned || pinned.alg !== key.hybrid.alg || pinned.public_key !== hybrid.publicKey) {
    if (pinned && pinned.confirmed_at !== null) {
      try {
        cacheConfirmedPin(key.deviceKeyHash, {
          alg: pinned.alg,
          publicKey: pinned.public_key,
          pqKeyHash: devicePqKeyHash(base64UrlDecode(pinned.public_key)),
        });
      } catch {}
    }
    return { ok: false, reason: "key_mismatch" };
  }
  if (pinned.confirmed_at !== null) {
    cacheConfirmedPin(key.deviceKeyHash, {
      alg: pinned.alg,
      publicKey: pinned.public_key,
      pqKeyHash: hybrid.pqKeyHash,
    });
  }
  return { ok: true, pqKeyHash: hybrid.pqKeyHash };
};