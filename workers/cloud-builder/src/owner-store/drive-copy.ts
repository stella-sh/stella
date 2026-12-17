import { releasingStub } from "../rpc-release.js";
import { readOwnerState } from "./domains/account.js";
import {
  COPY_JOB, HANDOFF, LEGACY_WRITERS, TICK_JOB, catalogRoute, driveFingerprint, driveTables,
  type DriveEntry, type DriveRow, type DriveTable,
} from "./drive-format.js";
import type { Migration, OwnerContext, OwnerDb } from "./registry.js";

// Capture the SQLite identity, not the path (a rename changes both a name
// and a revision). Re-reading a reused rowid is correct even after DELETE +
// INSERT. Each rewrite advances its ticket, including a rewrite during RPC.
// Overflow abandons this *copy*, never a user edit. In particular a rollback
// to the reader cannot leave a growing edit log on the owner's database.
const MAX_EDITS = 65_536;
const watch = driveTables.flatMap((table) => ["INSERT", "UPDATE", "DELETE"].map((action) => {
  const ref = action === "DELETE" ? "OLD" : "NEW";
  return `CREATE TRIGGER catalog_watch_${table}_${action} AFTER ${action} ON ${table}
    WHEN EXISTS (SELECT 1 FROM catalog_copy WHERE edits <= ${MAX_EDITS})
    BEGIN
      UPDATE catalog_copy SET edits = edits + 1;
      INSERT INTO catalog_edits (kind, rid, stamp) VALUES ('${table}', ${ref}.rowid, (SELECT edits FROM catalog_copy))
      ON CONFLICT (kind, rid) DO UPDATE SET stamp = excluded.stamp;
    END`;
}));

export const CATALOG_READER: Migration = {
  id: "driveCatalog.1-routes",
  statements: [
    "CREATE TABLE catalog_enabled (id INTEGER PRIMARY KEY CHECK (id = 1))",
    `CREATE TABLE catalog_routes (scope TEXT PRIMARY KEY, incarnation TEXT NOT NULL, ticket INTEGER NOT NULL,
      ack INTEGER NOT NULL DEFAULT 0, revision INTEGER NOT NULL DEFAULT 0)`,
    `CREATE TABLE catalog_copy (id INTEGER PRIMARY KEY CHECK (id = 1), incarnation TEXT NOT NULL,
      idx INTEGER NOT NULL DEFAULT 0, rid INTEGER NOT NULL DEFAULT 0, ticket INTEGER NOT NULL DEFAULT 0,
      edits INTEGER NOT NULL DEFAULT 0, verified INTEGER NOT NULL DEFAULT 0)`,
    "CREATE TABLE catalog_edits (kind TEXT NOT NULL, rid INTEGER NOT NULL, stamp INTEGER NOT NULL, PRIMARY KEY(kind, rid))",
    "CREATE TABLE catalog_retired (incarnation TEXT PRIMARY KEY)",
    ...watch,
  ],
};

export const COPY_ACTIVE = false;
// The same Gate also serves the user's live turns. Bound its synchronous
// slice even for a full index with a large set of randomly ordered keys.
const ROWS = 16;
// Draining files also fans out into usage and unlisting triggers.
const DELETE_ROWS = 8;
const PAGE_BYTES = 32 * 1024;
const COPY_RUNNING = "owner.archiveWorking";
type Copy = { incarnation: string; idx: number; rid: number; ticket: number; verified: number; edits: number };
const copying = (db: OwnerDb) => db.one<Copy>("SELECT * FROM catalog_copy WHERE id = 1");

const removePage = (db: OwnerDb, table: string): boolean => {
  if (!db.one(`SELECT 1 FROM ${table} LIMIT 1`)) return false;
  db.run(`DELETE FROM ${table} WHERE rowid IN (SELECT rowid FROM ${table} ORDER BY rowid LIMIT ?)`, ROWS);
  return true;
};

// A route already points at the checked copy. The first remaining source
// row is the restart position; no shadow index or free-list rebuild needed.
export const drainSourcePage = (ctx: OwnerContext, limit = DELETE_ROWS): boolean => {
  // Retired rows aren't visible. In particular, don't dirty all live Drive
  // subscriptions on every cleanup page after an otherwise invisible switch.
  for (const table of ["catalog_edits", ...driveTables]) {
    if (!ctx.db.one(`SELECT 1 FROM ${table} LIMIT 1`)) continue;
    ctx.storage.sql.exec(`DELETE FROM ${table} WHERE rowid IN (SELECT rowid FROM ${table} ORDER BY rowid LIMIT ?)`, limit);
    return true;
  }
  return false;
};

export const retireCatalog = (db: OwnerDb): void => {
  db.run("INSERT OR IGNORE INTO catalog_retired SELECT incarnation FROM catalog_copy");
  db.run("INSERT OR IGNORE INTO catalog_retired SELECT incarnation FROM catalog_routes");
  db.run("DELETE FROM catalog_copy");
  db.run("DELETE FROM catalog_routes");
};

export const eraseRetired = async (ctx: OwnerContext): Promise<boolean> => {
  const old = ctx.db.one<{ incarnation: string }>("SELECT incarnation FROM catalog_retired LIMIT 1");
  if (!old) return false;
  await releasingStub(ctx.env.DRIVE_CATALOGS.getByName(old.incarnation)).erase({ ownerId: ctx.ownerId, incarnation: old.incarnation });
  ctx.db.run("DELETE FROM catalog_retired WHERE incarnation = ?", old.incarnation);
  return true;
};

const pageOf = (ctx: OwnerContext, cursor: Copy) => {
  const page: DriveEntry[] = [];
  const stamps: number[] = [];
  let size = 0;
  const full = (entry: DriveEntry) => {
    page.push(entry);
    size += 128;
    // Three bytes per UTF-16 code unit upper-bounds UTF-8 for valid text.
    if (entry.row) for (const value of Object.values(entry.row)) size += typeof value === "string" ? value.length * 3 : 8;
    return page.length >= ROWS || size >= PAGE_BYTES;
  };
  while (cursor.idx < driveTables.length) {
    const table = driveTables[cursor.idx]!;
    for (const { rid, ...row } of ctx.storage.sql.exec<DriveRow & { rid: number }>(
      `SELECT rowid AS rid, * FROM ${table} WHERE rowid > ? ORDER BY rowid LIMIT ?`, cursor.rid, ROWS,
    )) {
      cursor.rid = rid;
      if (full({ table, rid, row })) return { page, stamps };
    }
    cursor.idx++;
    cursor.rid = 0;
    if (page.length) return { page, stamps };
  }
  for (const { kind, rid, stamp } of ctx.db.all<{ kind: DriveTable; rid: number; stamp: number }>(
    "SELECT * FROM catalog_edits ORDER BY rowid LIMIT ?", ROWS,
  )) {
    stamps.push(stamp);
    if (full({ table: kind, rid, row: ctx.db.one(`SELECT * FROM ${kind} WHERE rowid = ?`, rid) })) break;
  }
  return { page, stamps };
};

const switchRoute = (ctx: OwnerContext, copy: Copy): boolean => {
  const db = ctx.db;
  if (!readOwnerState(db).writable || db.memory?.get(LEGACY_WRITERS) || db.one("SELECT 1 FROM catalog_edits LIMIT 1")) return false;
  ctx.storage.transactionSync(() => {
    // Hot frames already describe this exact state. Publish without marking
    // a view dirty: the next actual catalog revision invalidates it, otherwise
    // a connected subscriber would receive a duplicate at the switch.
    ctx.storage.sql.exec("INSERT INTO catalog_routes(scope, incarnation, ticket) VALUES ('*', ?, ?)", copy.incarnation, copy.ticket);
    db.run("DELETE FROM catalog_copy");
    ctx.jobs.schedule(TICK_JOB, Date.now(), null, { id: TICK_JOB });
  });
  return true;
};

type Progress = "done" | "busy" | "cleanup" | "switched" | number;
export const moveDrivePage = async (ctx: OwnerContext): Promise<Progress> => {
  const db = ctx.db;
  if (!readOwnerState(db).writable) return "busy";
  if (catalogRoute(db)) return drainSourcePage(ctx) ? "cleanup" : "done";
  if (!COPY_ACTIVE || !db.one("SELECT 1 FROM catalog_enabled")) return "done";
  if (db.one("SELECT 1 FROM catalog_retired LIMIT 1")) {
    await eraseRetired(ctx);
    return "cleanup";
  }
  let copy = copying(db);
  if (!copy) {
    if (removePage(db, "catalog_edits")) return "cleanup";
    db.run("INSERT INTO catalog_copy (id, incarnation) VALUES (1, ?)", crypto.randomUUID());
    copy = copying(db)!;
  }
  if (copy.edits > MAX_EDITS) {
    ctx.storage.transactionSync(() => retireCatalog(db));
    return "cleanup";
  }
  const { page, stamps } = pageOf(ctx, copy);
  // Even an empty Drive gets a checked, durable first import. Never initialize
  // an empty catalog on a live read if the child is lost or misrouted.
  if (!page.length && copy.ticket && copy.ticket === copy.verified) return switchRoute(ctx, copy) ? "switched" : "busy";
  const memory = db.memory;
  let release: (() => void) | undefined;
  if (stamps.length && !db.one("SELECT 1 FROM catalog_edits LIMIT 1 OFFSET ?", stamps.length) && memory) {
    memory.set(HANDOFF, new Promise<void>((resolve) => { release = resolve; }));
  }
  try {
    const { incarnation } = copy;
    const ticket = ++copy.ticket;
    db.run("UPDATE catalog_copy SET ticket = ? WHERE id = 1", ticket);
    const stub = releasingStub(ctx.env.DRIVE_CATALOGS.getByName(incarnation));
    const [expected, actual] = await Promise.all([
      driveFingerprint(page), stub.importPage({ ownerId: ctx.ownerId, incarnation }, ticket, page),
    ]);
    const current = copying(db);
    if (!current || current.ticket !== ticket || current.incarnation !== incarnation) return "busy";
    if (actual !== expected) throw new Error("Drive catalog verification failed; source retained");
    ctx.storage.transactionSync(() => {
      db.run("UPDATE catalog_copy SET verified = ticket, idx = ?, rid = ? WHERE id = 1", copy.idx, copy.rid);
      for (let i = 0; i < stamps.length; i++) {
        db.run("DELETE FROM catalog_edits WHERE kind = ? AND rid = ? AND stamp = ?", page[i]!.table, page[i]!.rid, stamps[i]!);
      }
    });
    if ((stamps.length || !page.length) && current.edits <= MAX_EDITS && switchRoute(ctx, copy)) return "switched";
    return page.length;
  } finally {
    if (release) {
      memory?.delete(HANDOFF);
      release();
    }
  }
};

export const copyDrive = (ctx: OwnerContext): void => {
  if (readOwnerState(ctx.db).purge) return;
  if (!COPY_ACTIVE && !catalogRoute(ctx.db)) {
    // During rollback, preserve the wake-up even though the transfer is
    // parked. Returning to activation won't replay an applied migration.
    ctx.jobs.schedule(COPY_JOB, Date.now() + 60_000, null, { id: COPY_JOB });
    return;
  }
  ctx.jobs.schedule(COPY_JOB, Date.now() + 5_000, null, { id: COPY_JOB });
  if (ctx.db.memory?.has(COPY_RUNNING)) return;
  ctx.db.memory?.set(COPY_RUNNING, true);
  const run = async () => {
    const start = Date.now();
    let rows = 0;
    let switched = false;
    try {
      for (let i = 0; i < 384 && Date.now() - start < 4_000; i++) {
        // A cold foreground read waiting for the shared scratch slot takes
        // priority at the next page boundary. The recovery wake is already set.
        if (ctx.db.memory?.has("owner.archiveReadTail")) break;
        const result = await moveDrivePage(ctx);
        if (result === "done") {
          ctx.jobs.cancel(COPY_JOB);
          break;
        }
        if (result === "busy") break;
        if (result === "switched") switched = true;
        if (typeof result === "number") rows += result;
        await scheduler.wait(6);
      }
    } catch (error) {
      console.error("drive_catalog_deferred", String(error));
    } finally {
      ctx.db.memory?.delete(COPY_RUNNING);
      console.log(JSON.stringify({ event: "drive_catalog_copy", rows, switched, ms: Date.now() - start, bytes: ctx.storage.sql.databaseSize }));
    }
  };
  ctx.waitUntil!(run());
};