import type { SqliteDatabase } from "./shared.js";

// stella.sqlite reserves its application_id (otherwise zero) for a pending scrub. Page 1
// already changes when SQLite frees pages. A meta row could require an extra WAL frame or
// a page split precisely when there isn't space for it. The marker commits with the edit.
const SCRUB_OWED = 0x53544c45; // STLE

export const scrubOwed = (db: SqliteDatabase): boolean =>
  (db.prepare("PRAGMA application_id").get() as { application_id: number }).application_id === SCRUB_OWED;

export const isSqliteFull = (error: unknown): boolean => {
  const e = error as { code?: string; errno?: number; errcode?: number; message?: string } | null;
  return e?.code === "SQLITE_FULL" || e?.errno === 13 || e?.errcode === 13 || e?.message === "database or disk is full";
};

// Only a top-level statement may be retried by itself. SQLite can already have
// left the transaction when FULL reaches JS; checking autocommit then is too late.
const inTransaction = new WeakSet<SqliteDatabase>();
export const desktopWriters = new WeakSet<SqliteDatabase>();

export function retryStandalone<T>(db: SqliteDatabase, error: unknown, work: () => T): T {
  if (!isSqliteFull(error) || !desktopWriters.has(db) || inTransaction.has(db)) throw error;
  return retryWithDeferredScrub(db, work);
}

type Begin = (db: SqliteDatabase) => void;
const immediate: Begin = (db) => db.exec("BEGIN IMMEDIATE;");

const transaction = <T>(db: SqliteDatabase, work: () => T, defer: boolean, begin: Begin): T => {
  begin(db);
  inTransaction.add(db);
  try {
    const result = work();
    if (defer) db.exec(`PRAGMA application_id = ${SCRUB_OWED}`);
    db.exec("COMMIT;");
    return result;
  } catch (error) {
    // FULL may already have rolled back the whole transaction.
    try { db.exec("ROLLBACK;"); } catch {}
    throw error;
  } finally {
    inTransaction.delete(db);
  }
};

function retryWithDeferredScrub<T>(db: SqliteDatabase, work: () => T, begin = immediate): T {
  db.exec("PRAGMA secure_delete = FAST;");
  try {
    return transaction(db, work, true, begin);
  } finally {
    db.exec("PRAGMA secure_delete = ON;");
  }
}

/** Only for replayable database work. Publish notifications and other effects after commit. */
export function desktopTransaction<T>(db: SqliteDatabase, work: () => T, begin = immediate): T {
  try {
    return transaction(db, work, false, begin);
  } catch (error) {
    if (!isSqliteFull(error)) throw error;
    return retryWithDeferredScrub(db, work, begin);
  }
}
