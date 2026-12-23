import { log } from "../build-session/shared/keys.js";
import { retryIdempotentD1 } from "../patient-d1.js";

/**
 * A key counts as made after noting began only this long after the first note: until then a server that doesn't note yet
 * may still have answered another account on the device.
 */
const NOTING_SURE_AFTER_MS = 24 * 60 * 60_000;

/** Migration 0060 isn't applied yet: the server came before its database. */
export const deviceKeyNotesMissing = (error: unknown): boolean =>
  /no such table: device_key_(accounts|notes)/u.test(error instanceof Error ? error.message : String(error));

/**
 * Which accounts use a device's key (they registered it, connected or opened a session with it), so that deleting one of
 * them leaves a key another still uses. An account whose deletion has begun is not noted again: its rows are already gone
 * or about to be.
 */
export const noteDeviceKeyAccount = async (
  db: D1Database,
  ownerId: string,
  deviceKeyHash: string,
  now: number,
): Promise<void> => {
  await retryIdempotentD1(() =>
    db.batch([
      db.prepare("INSERT INTO device_key_notes (id, started_at) VALUES (1, ?) ON CONFLICT (id) DO NOTHING").bind(now),
      db
        .prepare(
          `INSERT INTO device_key_accounts (device_key_hash, owner_id)
           SELECT ?1, ?2 WHERE NOT EXISTS (SELECT 1 FROM account_deletions WHERE user_id = ?2 AND status <> 'pending')
           ON CONFLICT (device_key_hash, owner_id) DO NOTHING`,
        )
        .bind(deviceKeyHash, ownerId),
    ]),
  );
};

/**
 * Account deletion: the hybrid keys pinned to this account's devices go, except where another account uses the same
 * device. A key from before noting began always stays, since an account that hasn't been back since isn't noted.
 * `deviceKeyHashes` are the devices the account still lists; devices it removed are found through its notes. One batch,
 * so a repeated pass finds either everything or nothing left to do.
 */
export const eraseDeviceKeysOfAccount = async (
  db: D1Database,
  ownerId: string,
  deviceKeyHashes: readonly string[],
): Promise<void> => {
  try {
    await db.batch([
      db
        .prepare(
          `DELETE FROM device_pq_keys
           WHERE device_key_hash IN (SELECT value FROM json_each(?1)
                                     UNION SELECT device_key_hash FROM device_key_accounts WHERE owner_id = ?2)
             AND bound_at > (SELECT started_at + ?3 FROM device_key_notes WHERE id = 1)
             AND NOT EXISTS (SELECT 1 FROM device_key_accounts other
                             WHERE other.device_key_hash = device_pq_keys.device_key_hash AND other.owner_id <> ?2)`,
        )
        .bind(JSON.stringify(deviceKeyHashes), ownerId, NOTING_SURE_AFTER_MS),
      db.prepare("DELETE FROM device_key_accounts WHERE owner_id = ?").bind(ownerId),
    ]);
  } catch (error) {
    // A server updated before its database must not hold a deletion open.
    if (!deviceKeyNotesMissing(error)) throw error;
    log("error", "device_key_erase_skipped", { reason: "migration 0060 is not applied" });
  }
};
