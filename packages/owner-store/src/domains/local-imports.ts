// Which account took each of this computer's own items (a view, a Drive file) when someone signed
// in. An item made while no one was signed in belongs to the first account that signs in after it:
// at that sign-in the account reserves every item no account has yet, in one transaction and before
// it reaches its backend, and then copies them at its own pace; no other account ever takes them.
// An item is its creation, not its name: a Drive file deleted and made again at the same path is a
// new item, and an item's claim goes with it when it is deleted.
// The desktop asks for these only from this computer (internal operations, never a device's call).
import type { CoreDomain, OwnerCoreContext, OwnerDbReader } from "../core.js";
import { RpcError } from "../errors.js";

/**
 * One item an account took: `view:<viewId>` or `file:<fileId>`; `mark` is the version the account
 * has a copy of ("" until its first copy lands).
 */
export type LocalImportClaim = { item: string; subject: string; mark: string };

/** A Drive file as an import copies it: its identity (`file:<fileId>`), where it is, and its version now. */
export type LocalImportFile = { item: string; path: string; version: string; contentType: string; source: string };

const MAX_FIELD = 4_096;
const LEGACY_DRIVE_PREFIX = "drive:";

const field = (value: unknown, name: string, allowEmpty = false): string => {
  if (typeof value !== "string" || value.length > MAX_FIELD || (!allowEmpty && value.length === 0)) {
    throw new RpcError("BAD_REQUEST", `${name} is required.`);
  }
  return value;
};

const inTransaction = <T,>(ctx: OwnerCoreContext, fn: () => T): T => (ctx.db.transaction ?? ((run: () => T) => run()))(fn);

const hasDrive = (db: OwnerDbReader): boolean =>
  db.one("SELECT 1 AS found FROM sqlite_master WHERE type = 'table' AND name = 'local_drive_files'") !== null;

const claimsOf = (db: OwnerDbReader): LocalImportClaim[] =>
  db.all<LocalImportClaim>("SELECT item, subject, mark FROM local_owner_imports");

/**
 * Earlier versions named a Drive file by its path (`drive:<path>`). Such a name means the file at
 * that path now, unless that file was made after `mark` (the version that was copied), when it is
 * another file.
 */
const itemOf = (db: OwnerDbReader, item: string, mark: string): string | null => {
  if (!item.startsWith(LEGACY_DRIVE_PREFIX)) return item;
  if (!hasDrive(db)) return null;
  const file = db.one<{ file_id: string; created_at: number }>(
    "SELECT file_id, created_at FROM local_drive_files WHERE path = ?",
    item.slice(LEGACY_DRIVE_PREFIX.length),
  );
  if (!file) return null;
  const copiedAt = mark ? Number(mark) : Number.NaN;
  if (Number.isFinite(copiedAt) && file.created_at > copiedAt) return null;
  return `file:${file.file_id}`;
};

const reserve = (ctx: OwnerCoreContext, subject: string, asOf: number): LocalImportClaim[] =>
  inTransaction(ctx, () => {
    ctx.db.run(
      `INSERT OR IGNORE INTO local_owner_imports (item, subject, mark, updated_at)
       SELECT 'view:' || id, ?, '', ? FROM view_index WHERE created_at <= ?`,
      subject,
      ctx.now,
      asOf,
    );
    if (hasDrive(ctx.db)) {
      ctx.db.run(
        `INSERT OR IGNORE INTO local_owner_imports (item, subject, mark, updated_at)
         SELECT 'file:' || file_id, ?, '', ? FROM local_drive_files WHERE created_at <= ?`,
        subject,
        ctx.now,
        asOf,
      );
    }
    return claimsOf(ctx.db);
  });

export const localImportsDomain: CoreDomain = {
  name: "localImports",
  migrations: [
    {
      id: "localImports.1-init",
      statements: [
        `CREATE TABLE local_owner_imports (
           item TEXT PRIMARY KEY,
           subject TEXT NOT NULL,
           mark TEXT NOT NULL,
           updated_at INTEGER NOT NULL
         )`,
      ],
    },
    {
      id: "localImports.2-views-leave-with-their-claims",
      statements: [
        "DELETE FROM local_owner_imports WHERE substr(item, 1, 5) = 'view:' AND substr(item, 6) NOT IN (SELECT id FROM view_index)",
        `CREATE TRIGGER local_owner_imports_view_deleted AFTER DELETE ON view_index
         BEGIN
           DELETE FROM local_owner_imports WHERE item = 'view:' || OLD.id;
         END`,
      ],
    },
  ],
  internal: {
    "imports.list": (ctx): LocalImportClaim[] => claimsOf(ctx.db),
    /** `subject` signed in: it takes every item no account has taken yet, all at once, before anything is copied. Returns every claim. */
    "imports.reserve": (ctx, args): LocalImportClaim[] =>
      reserve(ctx, field((args as Record<string, unknown>).subject, "subject"), Number.MAX_SAFE_INTEGER),
    /**
     * `subject` signed in at `asOf` and takes only now: it takes every item no account has taken
     * yet that was made by then. Returns every claim and the `asOf` it kept to.
     */
    "imports.reserveAsOf": (ctx, args): { asOf: number; claims: LocalImportClaim[] } => {
      const input = args as Record<string, unknown>;
      const subject = field(input.subject, "subject");
      const { asOf } = input;
      if (typeof asOf !== "number" || !Number.isFinite(asOf)) throw new RpcError("BAD_REQUEST", "asOf must be a time.");
      return { asOf, claims: reserve(ctx, subject, asOf) };
    },
    /** Records that `subject` holds a copy of `item` at `mark`. False, changing nothing, unless `subject` took it. */
    "imports.checkpoint": (ctx, args): boolean => {
      const input = args as Record<string, unknown>;
      const item = field(input.item, "item");
      const subject = field(input.subject, "subject");
      const mark = field(input.mark, "mark", true);
      return inTransaction(ctx, () => {
        const held = ctx.db.one<{ subject: string }>("SELECT subject FROM local_owner_imports WHERE item = ?", item);
        if (held?.subject !== subject) return false;
        ctx.db.run(
          "UPDATE local_owner_imports SET mark = ?, updated_at = ? WHERE item = ?",
          mark,
          ctx.now,
          item,
        );
        return true;
      });
    },
    /**
     * Records that `subject` took `item` at `mark` (what earlier versions of the desktop ask, item by
     * item). False, changing nothing, when another account took it first or the item is gone.
     */
    "imports.claim": (ctx, args): boolean => {
      const input = args as Record<string, unknown>;
      const subject = field(input.subject, "subject");
      const mark = field(input.mark, "mark", true);
      return inTransaction(ctx, () => {
        const item = itemOf(ctx.db, field(input.item, "item"), mark);
        if (!item) return false;
        const held = ctx.db.one<{ subject: string }>("SELECT subject FROM local_owner_imports WHERE item = ?", item);
        if (held && held.subject !== subject) return false;
        ctx.db.run(
          `INSERT INTO local_owner_imports (item, subject, mark, updated_at) VALUES (?, ?, ?, ?)
           ON CONFLICT(item) DO UPDATE SET mark = excluded.mark, updated_at = excluded.updated_at`,
          item,
          subject,
          mark,
          ctx.now,
        );
        return true;
      });
    },
    "imports.driveFiles": (ctx): LocalImportFile[] =>
      hasDrive(ctx.db)
        ? ctx.db
            .all<{ file_id: string; path: string; blob: string; content_type: string; source: string }>(
              "SELECT file_id, path, blob, content_type, source FROM local_drive_files ORDER BY updated_at DESC, path",
            )
            .map((row) => ({
              item: `file:${row.file_id}`,
              path: row.path,
              version: row.blob,
              contentType: row.content_type,
              source: row.source,
            }))
        : [],
  },
};
