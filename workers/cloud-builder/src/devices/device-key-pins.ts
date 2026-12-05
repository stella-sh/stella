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

export type DeviceKeyAdmission =
  | { ok: true; pqKeyHash?: string }
  | { ok: false; reason: "downgrade" | "key_mismatch" };

type PinRow = { alg: HybridDpopAlgorithm; public_key: string };

const pinOf = (db: D1Database, hash: string) =>
  db.prepare("SELECT alg, public_key FROM device_pq_keys WHERE device_key_hash = ?").bind(hash);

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
 * identity for good; after that only hybrid proofs with that exact key are admitted.
 */
export const admitDeviceKey = async (
  db: D1Database | undefined,
  key: VerifiedDeviceKey,
  now: number,
): Promise<DeviceKeyAdmission> => {
  const hybrid = key.hybrid ? await hybridKeyOf(key) : null;
  if (key.hybrid && !hybrid) return { ok: false, reason: "key_mismatch" };
  if (!db) return { ok: true };
  if (!key.hybrid || !hybrid) {
    const pinned = await pinOf(db, key.deviceKeyHash).first<PinRow>();
    return pinned ? { ok: false, reason: "downgrade" } : { ok: true };
  }
  const [, read] = await db.batch<PinRow>([
    db
      .prepare(
        `INSERT INTO device_pq_keys (device_key_hash, alg, public_key, bound_at) VALUES (?, ?, ?, ?)
         ON CONFLICT (device_key_hash) DO NOTHING`,
      )
      .bind(key.deviceKeyHash, key.hybrid.alg, hybrid.publicKey, now),
    pinOf(db, key.deviceKeyHash),
  ]);
  const pinned = read?.results?.[0];
  if (!pinned || pinned.alg !== key.hybrid.alg || pinned.public_key !== hybrid.publicKey) {
    return { ok: false, reason: "key_mismatch" };
  }
  return { ok: true, pqKeyHash: hybrid.pqKeyHash };
};
