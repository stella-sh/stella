import type { CoreDomain, OwnerCoreContext, OwnerDbReader } from "../core.js";
import { RpcError } from "../errors.js";

export type LocalImportClaim = { item: string; subject: string; mark: string };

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

const SERVER_ITEM = "server";
const heldFor = (server: string) => `server:${server}`;

/** What nobody claimed on the server this computer was on before is held for that server, and freed when it's back there. */
const startOn = (ctx: OwnerCoreContext, server: string, before: string): void =>
  inTransaction(ctx, () => {
    const noted = ctx.db.one<{ subject: string }>("SELECT subject FROM local_owner_imports WHERE item = ?", SERVER_ITEM)?.subject;
    if (noted === server) return;
    if ((noted ?? before) !== server) {
      reserve(ctx, heldFor(noted ?? before), Number.MAX_SAFE_INTEGER);
      ctx.db.run("DELETE FROM local_owner_imports WHERE subject = ?", heldFor(server));
    }
    ctx.db.run(
      `INSERT INTO local_owner_imports (item, subject, mark, updated_at) VALUES (?, ?, '', ?)
       ON CONFLICT(item) DO UPDATE SET subject = excluded.subject, updated_at = excluded.updated_at`,
      SERVER_ITEM,
      server,
      ctx.now,
    );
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
    "imports.startOn": (ctx, args): void => {
      const input = args as Record<string, unknown>;
      startOn(ctx, field(input.server, "server"), field(input.before, "before"));
    },
    "imports.list": (ctx): LocalImportClaim[] => claimsOf(ctx.db),
    "imports.reserve": (ctx, args): LocalImportClaim[] =>
      reserve(ctx, field((args as Record<string, unknown>).subject, "subject"), Number.MAX_SAFE_INTEGER),
    "imports.reserveAsOf": (ctx, args): { asOf: number; claims: LocalImportClaim[] } => {
      const input = args as Record<string, unknown>;
      const subject = field(input.subject, "subject");
      const { asOf } = input;
      if (typeof asOf !== "number" || !Number.isFinite(asOf)) throw new RpcError("BAD_REQUEST", "asOf must be a time.");
      return { asOf, claims: reserve(ctx, subject, asOf) };
    },
    /** Files that appeared or changed in a time that belongs to one account are kept for it, whoever signs in next. */
    "imports.holdDrive": (ctx, args): void => {
      const input = args as Record<string, unknown>;
      const subject = field(input.subject, "subject");
      const { from, until } = input;
      if (typeof from !== "number" || typeof until !== "number") throw new RpcError("BAD_REQUEST", "A time is required.");
      if (!hasDrive(ctx.db)) return;
      ctx.db.run(
        `INSERT INTO local_owner_imports (item, subject, mark, updated_at)
         SELECT 'file:' || file_id, ?, '', ? FROM local_drive_files WHERE updated_at >= ? AND updated_at <= ?
         ON CONFLICT(item) DO UPDATE SET subject = excluded.subject, mark = '', updated_at = excluded.updated_at
         WHERE local_owner_imports.subject <> excluded.subject`,
        subject,
        ctx.now,
        from,
        until,
      );
    },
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
