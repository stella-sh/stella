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
import { primaryOrReplica, REPLICA_NEWEST_WRITE_SQL, type D1Reader } from "../d1-replica.js";
import { retryIdempotentD1 } from "../patient-d1.js";
import { waitUntil } from "cloudflare:workers";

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

const PIN_SQL = "SELECT alg, public_key, bound_at, confirmed_at FROM device_pq_keys WHERE device_key_hash = ?";

const pinOf = (db: D1Database, hash: string) => db.prepare(PIN_SQL).bind(hash);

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

export type DeviceKeyReplicas = Partial<Pick<Cloudflare.Env, "D1_REPLICA_READERS">>;

/**
 * The per-device ratchet: the first hybrid key a device proves with is pinned to its classical
 * identity. The pin is tentative until the same key proves again `DEVICE_PQ_PIN_CONFIRM_AFTER_MS`
 * later; a classical proof while it is tentative is a rollback to a build without hybrid keys and
 * releases it. Once confirmed, only hybrid proofs with that exact key are admitted.
 *
 * With `replicas`, a D1 read replica answers when the primary has failed or been silent for a second
 * (D1 can hold every query to a database for tens of seconds), but only what a lagging copy can't get
 * wrong; the primary's own work carries on and still pins or confirms the key when it gets through.
 */
export const admitDeviceKey = async (
  db: D1Database | undefined,
  key: VerifiedDeviceKey,
  now: number,
  replicas?: DeviceKeyReplicas,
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
  const primary = admitOnPrimary(db, key, hybrid, now);
  const readers = replicas?.D1_REPLICA_READERS;
  if (!readers) return await primary;
  // If a replica answers, the primary still pins or confirms the key once it gets through; nobody waits on that.
  waitUntil(
    primary
      .catch(async () => {
        await retryIdempotentD1(
          async () =>
            key.hybrid && hybrid ? await pinHybrid(db, key, hybrid, now) : await releaseTentativePin(db, key.deviceKeyHash),
          PIN_WRITE_GIVE_UP_AFTER_MS,
        );
      })
      .catch((error: unknown) =>
        log("info", "device_key_pin_write_failed", { message: error instanceof Error ? error.message : String(error) }),
      ),
  );
  return await primaryOrReplica("device-key-pin", { DB: db, D1_REPLICA_READERS: readers }, primary, (reader) => admitOnReplica(reader, key, hybrid));
};

const cacheIfConfirmed = (hash: string, pinned: PinRow): void => {
  if (pinned.confirmed_at === null) return;
  try {
    cacheConfirmedPin(hash, {
      alg: pinned.alg,
      publicKey: pinned.public_key,
      pqKeyHash: devicePqKeyHash(base64UrlDecode(pinned.public_key)),
    });
  } catch {
    // Ignore malformed legacy row; still refuse downgrade.
  }
};

/** How long a pin or release a replica admitted keeps trying to reach the primary once the first try gave up. */
const PIN_WRITE_GIVE_UP_AFTER_MS = 60_000;

/** Pins are stamped by other isolates' clocks. */
const PIN_CLOCK_MARGIN_MS = 60_000;

/** A pin confirmed after the copy's newest write could be missed, so only a copy this fresh may admit a device. */
const PIN_REPLICA_MAX_LAG_MS = 2 * 60_000;

/**
 * What a replica may decide. A confirmed pin never changes, so it decides alone. A device with no pin, or
 * one proving the key it is pinned to, is admitted; pinning and confirming wait for the primary. A classical
 * proof releases a tentative pin too young to have been confirmed anywhere yet. Refusing a key that differs
 * from a tentative pin is left to the primary, since the copy may be behind.
 */
const admitOnReplica = async (
  reader: D1Reader,
  key: VerifiedDeviceKey,
  hybrid: { publicKey: string; pqKeyHash: string } | null,
): Promise<DeviceKeyAdmission | null> => {
  const [pin, newest] = await reader.batch([
    reader.prepare(PIN_SQL).bind(key.deviceKeyHash),
    reader.prepare(REPLICA_NEWEST_WRITE_SQL),
  ]);
  const pinned = (pin?.results?.[0] ?? null) as PinRow | null;
  if (pinned) cacheIfConfirmed(key.deviceKeyHash, pinned);
  // A confirmed pin never changes, so even an old copy decides for it.
  if (pinned && pinned.confirmed_at !== null) {
    if (!key.hybrid || !hybrid) return { ok: false, reason: "downgrade" };
    return pinned.alg === key.hybrid.alg && pinned.public_key === hybrid.publicKey
      ? { ok: true, pqKeyHash: hybrid.pqKeyHash }
      : { ok: false, reason: "key_mismatch" };
  }
  const newestWriteAt = (newest?.results?.[0] as { at?: unknown } | undefined)?.at;
  if (typeof newestWriteAt !== "number" || Date.now() - newestWriteAt > PIN_REPLICA_MAX_LAG_MS) return null;
  if (!key.hybrid || !hybrid) {
    if (!pinned) return { ok: true };
    return Date.now() - pinned.bound_at < DEVICE_PQ_PIN_CONFIRM_AFTER_MS - PIN_CLOCK_MARGIN_MS ? { ok: true } : null;
  }
  if (!pinned || (pinned.alg === key.hybrid.alg && pinned.public_key === hybrid.publicKey)) {
    return { ok: true, pqKeyHash: hybrid.pqKeyHash };
  }
  return null;
};

/** Every statement here can run twice with the same outcome, so a refusal is asked again. */
const admitOnPrimary = async (
  db: D1Database,
  key: VerifiedDeviceKey,
  hybrid: { publicKey: string; pqKeyHash: string } | null,
  now: number,
): Promise<DeviceKeyAdmission> => {
  if (!key.hybrid || !hybrid) {
    const pinned = await retryIdempotentD1(() => pinOf(db, key.deviceKeyHash).first<PinRow>());
    if (!pinned) return { ok: true };
    if (pinned.confirmed_at !== null) {
      cacheIfConfirmed(key.deviceKeyHash, pinned);
      return { ok: false, reason: "downgrade" };
    }
    const released = await retryIdempotentD1(() => releaseTentativePin(db, key.deviceKeyHash));
    if ((released.meta?.changes ?? 0) === 0) {
      // Confirmed by a hybrid proof in the meantime, or released by an earlier try of this one.
      const still = await retryIdempotentD1(() => pinOf(db, key.deviceKeyHash).first<PinRow>());
      if (still) return { ok: false, reason: "downgrade" };
    }
    log("info", "device_key_pin_released", {
      deviceKeyHash: key.deviceKeyHash.slice(0, 12),
      pinAgeMs: Math.max(0, now - pinned.bound_at),
    });
    return { ok: true };
  }
  const [, , read] = await retryIdempotentD1(() => pinHybrid(db, key, hybrid, now));
  const pinned = read?.results?.[0];
  if (!pinned || pinned.alg !== key.hybrid.alg || pinned.public_key !== hybrid.publicKey) {
    if (pinned) cacheIfConfirmed(key.deviceKeyHash, pinned);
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

const releaseTentativePin = async (db: D1Database, hash: string) =>
  await db.prepare("DELETE FROM device_pq_keys WHERE device_key_hash = ? AND confirmed_at IS NULL").bind(hash).run();

/** Pins the device's first hybrid key, confirms it once proven again later, and reads the pin back. */
const pinHybrid = async (
  db: D1Database,
  key: VerifiedDeviceKey,
  hybrid: { publicKey: string; pqKeyHash: string },
  now: number,
) => {
  const alg = key.hybrid?.alg;
  if (!alg) throw new Error("Only a hybrid proof pins a key.");
  return await db.batch<PinRow>([
    db
      .prepare(
        `INSERT INTO device_pq_keys (device_key_hash, alg, public_key, bound_at) VALUES (?, ?, ?, ?)
         ON CONFLICT (device_key_hash) DO NOTHING`,
      )
      .bind(key.deviceKeyHash, alg, hybrid.publicKey, now),
    db
      .prepare(
        `UPDATE device_pq_keys SET confirmed_at = ?
         WHERE device_key_hash = ? AND alg = ? AND public_key = ? AND confirmed_at IS NULL AND bound_at <= ?`,
      )
      .bind(now, key.deviceKeyHash, alg, hybrid.publicKey, now - DEVICE_PQ_PIN_CONFIRM_AFTER_MS),
    pinOf(db, key.deviceKeyHash),
  ]);
};
