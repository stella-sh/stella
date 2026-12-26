import { dropCompactCopy } from "./compact-copy.js";
import { scrubOwed } from "./desktop-transaction.js";
import type { SqliteDatabase } from "./shared.js";

export const REWRITE_AFTER_ERASE = "maintenance.rewrite_after_erase";

/** Inside a write transaction: record the cleanup before VACUUM can take the last free space. */
export const oweEraseRewrite = (db: SqliteDatabase): void => {
  dropCompactCopy(db);
  db.prepare(
    `INSERT INTO meta (key, value, updated_at) VALUES (?, 'owed', ?)
     ON CONFLICT(key) DO UPDATE SET value = 'owed', updated_at = excluded.updated_at
     WHERE value <> 'owed'`,
  ).run(REWRITE_AFTER_ERASE, Date.now());
  // Adopt existing low-space debt now, never a later fallback after VACUUM.
  if (scrubOwed(db)) db.exec("PRAGMA application_id = 0");
};

export const finishEraseRewrite = (db: SqliteDatabase): void => {
  db.prepare(
    `INSERT INTO meta (key, value, updated_at) VALUES (?, 'done', ?)
     ON CONFLICT(key) DO UPDATE SET value = 'done' WHERE value = 'owed'`,
  ).run(REWRITE_AFTER_ERASE, Date.now());
};

export const isSqliteBusyError = (error: unknown): boolean => {
  const code = (error as { code?: unknown } | null)?.code;
  if (typeof code === "string" && /SQLITE_(BUSY|LOCKED)/.test(code)) {
    return true;
  }
  const message =
    error instanceof Error ? error.message : String(error ?? "");
  return /\b(database is locked|database table is locked|busy)\b/i.test(
    message,
  );
};
