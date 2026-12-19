import type { DriveCatalog } from "../drive-catalog.js";
import type { EventShelf } from "../event-shelf.js";
import { releasingStub } from "../rpc-release.js";
import type { ThreadHistory } from "../thread-history.js";
import { RpcError } from "./errors.js";
import { JOB_STEP_MS } from "./job-pace.js";
import type { Migration, OwnerContext, OwnerDb, OwnerDbReader, OwnerDomain } from "./registry.js";
import { writerFloorLedgerId } from "./writer-floor.js";

/**
 * Where a helper's history, an account's event shelves and its moved Drive live. A sleeping store wakes in the time its Worker's code
 * takes to load, so new ones live in a small Worker of their own (workers/owner-stores) and wake in about 0.1 s rather
 * than a second. Both Workers run the same three classes.
 *
 * A store in the small Worker has the mark in its name, so which Worker holds it never depends on a lookup that could
 * come back empty. The one exception is a store moved back: it keeps its name, so its files stay where they are, and is
 * listed in `stores_back`. An older release looks for every name in its own Worker, which is right once all are back.
 */
export const SMALL_STORES_FLOOR = 11;
/** The release before this one knows the small Worker but not that a Drive can be there. */
export const SMALL_DRIVE_FLOOR = 12;
const MARK = "s1-";
export const STORES_BACK_JOB = "stores.back";
type Kind = "history" | "shelf" | "drive";
type Read = Pick<OwnerContext, "env"> & { db: OwnerDbReader };

const READER: Migration = {
  id: "stores.1-back",
  statements: [
    "CREATE TABLE stores_back(name TEXT PRIMARY KEY, erased INTEGER NOT NULL DEFAULT 0) WITHOUT ROWID",
    "CREATE TABLE stores_made(name TEXT PRIMARY KEY) WITHOUT ROWID",
  ],
};

export const storeUnavailable = () =>
  new RpcError("UNAVAILABLE", "This history is unavailable for a moment. Please retry.", { retryable: true });
const movingBack = (db: OwnerDbReader) => !!db.one("SELECT 1 FROM owner_jobs WHERE id=?", STORES_BACK_JOB);

/** Only an account whose floor keeps older releases away may have a store they cannot find. */
export const newStoreName = (db: OwnerDbReader, floor = SMALL_STORES_FLOOR): string => {
  const id = crypto.randomUUID();
  const small = db.one("SELECT 1 FROM _owner_migrations WHERE id=?", writerFloorLedgerId(floor));
  return small && !movingBack(db) ? MARK + id : id;
};
/** Stores known to hold something. Reached through a wrong binding, such a store looks brand new; told that it is not, it
 * asks for a retry instead of answering "empty" and taking new writes in the wrong place. */
export const isMade = (db: OwnerDbReader, name: string): boolean => !!db.one("SELECT 1 FROM stores_made WHERE name=?", name);
export const noteMade = (db: OwnerDb, name: string): void => {
  if (!isMade(db, name)) db.run("INSERT INTO stores_made VALUES(?)", name);
};
const isSmall = (db: OwnerDbReader, name: string) =>
  name.startsWith(MARK) && !db.one("SELECT 1 FROM stores_back WHERE name=?", name);

const histories = (ctx: Read, name: string, small: boolean) => {
  const stores = (small ? ctx.env.HISTORY_STORES : ctx.env.THREAD_HISTORIES) as DurableObjectNamespace<ThreadHistory> | undefined;
  if (!stores) throw storeUnavailable();
  return releasingStub(stores.getByName(name));
};
const shelves = (ctx: Read, name: string, small: boolean) => {
  const stores = (small ? ctx.env.SHELF_STORES : ctx.env.EVENT_SHELVES) as DurableObjectNamespace<EventShelf> | undefined;
  if (!stores) throw storeUnavailable();
  return releasingStub(stores.getByName(name));
};
const drives = (ctx: Read, name: string, small: boolean) => {
  const stores = (small ? ctx.env.DRIVE_STORES : ctx.env.DRIVE_CATALOGS) as DurableObjectNamespace<DriveCatalog> | undefined;
  if (!stores) throw storeUnavailable();
  return releasingStub(stores.getByName(name));
};
const OPEN = { history: histories, shelf: shelves, drive: drives };
export const driveStore = (ctx: Read, name: string) => drives(ctx, name, isSmall(ctx.db, name));
export const historyStore = (ctx: Read, name: string) => histories(ctx, name, isSmall(ctx.db, name));
export const shelfStore = (ctx: Read, name: string) => shelves(ctx, name, isSmall(ctx.db, name));

/** A store that cannot be reached, or a Worker a release behind that lacks a method, is a reason to retry. It never
 * means the store is empty. */
export const reach = async <T>(work: Promise<T>): Promise<T> => {
  try {
    return await work;
  } catch (error) {
    if (error instanceof RpcError) throw error;
    console.warn("owner_store_unreachable", String(error));
    throw storeUnavailable();
  }
};

/** Erases a store for good. One on its way back may have a part in each Worker; `stores_back` says which must have it. */
export const retireStore = async (ctx: OwnerContext, kind: Kind, name: string): Promise<void> => {
  const open = OPEN[kind];
  const made = isMade(ctx.db, name);
  const back = ctx.db.one<{ erased: number }>("SELECT erased FROM stores_back WHERE name=?", name);
  const small = name.startsWith(MARK);
  await Promise.all([
    ...(small ? [open(ctx, name, true).retire(made && !back?.erased)] : []),
    ...(!small || back || movingBack(ctx.db) ? [open(ctx, name, false).retire(made && (!small || !!back))] : []),
  ]);
  ctx.db.run("DELETE FROM stores_made WHERE name=?", name);
};

/** Takes an account out of the small Worker, so that an older release can open it again. */
export const startMovingBack = (ctx: OwnerContext): { changed: boolean } => {
  const { db } = ctx;
  const refuse = (message: string) => new RpcError("CONFLICT", message);
  if (!db.one("SELECT 1 FROM _owner_migrations WHERE id=?", writerFloorLedgerId(SMALL_STORES_FLOOR))) return { changed: false };
  if (movingBack(db)) return { changed: false };
  // A sleeping helper's history is named inside its card, where an older release would look in the wrong Worker.
  if (db.one("SELECT 1 FROM storage_stages WHERE stage='dormant'")) throw refuse("This account has sleeping helpers. It cannot be moved back.");
  if (db.one("SELECT 1 FROM storage_stages WHERE stage IN ('history','events','drive') AND (paused_at IS NULL OR paused_at>?)", ctx.now)) {
    throw refuse("Pause the history, events and Drive stages first.");
  }
  if (db.one("SELECT 1 FROM history_copy")) throw refuse("A helper is still being copied. Resume history until it is done.");
  if (db.one("SELECT 1 FROM catalog_copy")) throw refuse("Drive is still being copied. Resume it until it is done.");
  ctx.jobs.schedule(STORES_BACK_JOB, ctx.now, {}, { id: STORES_BACK_JOB });
  return { changed: true };
};

export const storesHome = (db: OwnerDbReader) => {
  const n = (query: string) => db.one<{ n: number }>(query)!.n;
  return {
    small: n(`SELECT count(*) n FROM history_routes WHERE incarnation GLOB '${MARK}*'`) + n(`SELECT count(*) n FROM event_sectors WHERE name GLOB '${MARK}*'`)
      + n(`SELECT count(*) n FROM catalog_routes WHERE incarnation GLOB '${MARK}*'`),
    back: n("SELECT count(*) n FROM stores_back"),
    moving: movingBack(db),
  };
};

/** Stores moving at once. An account may have twenty thousand, at over a second each. */
const BACK_LANES = 32;
const BACK_LIST = 256;
type Going = { name: string; kind: Kind; copied: number };
const going = (db: OwnerDb): Going[] => [
  // Copied, but its first Worker still has its rows.
  ...db.all<Going>(
    `SELECT name, CASE WHEN EXISTS(SELECT 1 FROM event_sectors e WHERE e.name=b.name) THEN 'shelf'
       WHEN EXISTS(SELECT 1 FROM catalog_routes r WHERE r.incarnation=b.name) THEN 'drive' ELSE 'history' END kind, 1 copied
     FROM stores_back b WHERE erased=0 LIMIT ${BACK_LIST}`,
  ),
  ...db.all<Going>(
    `SELECT name, kind, 0 copied FROM (
       SELECT incarnation name, 'history' kind FROM history_routes UNION ALL SELECT name, 'shelf' FROM event_sectors
       UNION ALL SELECT incarnation, 'drive' FROM catalog_routes
     ) t WHERE name GLOB '${MARK}*' AND NOT EXISTS (SELECT 1 FROM stores_back b WHERE b.name=t.name) LIMIT ${BACK_LIST}`,
  ),
];
const moveBack = async (ctx: OwnerContext, { name, kind, copied }: Going): Promise<void> => {
  const { db } = ctx;
  const open = OPEN[kind];
  const made = isMade(db, name);
  if (!copied) {
    if (!(await open(ctx, name, false).arrive(made)).done) return;
    // Erased meanwhile: its own erasure has both Workers to clear.
    const kept = db.one("SELECT 1 FROM history_routes WHERE incarnation=?1 UNION ALL SELECT 1 FROM event_sectors WHERE name=?1 UNION ALL SELECT 1 FROM catalog_routes WHERE incarnation=?1", name);
    if (!kept) return;
    db.run("INSERT OR IGNORE INTO stores_back(name) VALUES(?)", name);
  }
  await open(ctx, name, true).retire(made);
  db.run("UPDATE stores_back SET erased=1 WHERE name=?", name);
};

/** A few seconds of moves. One store that fails leaves the others moving, and is tried again on the next pass. */
const backPass = async (ctx: OwnerContext, until: number): Promise<"more" | "done"> => {
  const { db } = ctx;
  const stores = going(db);
  if (stores.length) {
    let failed: unknown;
    const lane = async () => {
      for (let store = stores.shift(); store; store = Date.now() < until ? stores.shift() : undefined) {
        await moveBack(ctx, store).catch((error) => {
          failed = error;
        });
      }
    };
    await Promise.all(Array.from({ length: BACK_LANES }, lane));
    if (failed) throw failed;
    return "more";
  }
  // An older release would look for these in the wrong Worker.
  if (db.one(`SELECT 1 FROM history_deletions WHERE incarnation GLOB '${MARK}*' UNION ALL SELECT 1 FROM catalog_retired WHERE incarnation GLOB '${MARK}*' LIMIT 1`)) return "done";
  // An older release would show a store left behind as empty, so ask for each one by name before letting it in.
  for (const { name } of db.all<{ name: string }>("SELECT incarnation name FROM history_routes UNION ALL SELECT name FROM event_sectors UNION ALL SELECT name FROM dormant_slots UNION ALL SELECT incarnation FROM catalog_routes")) {
    if (isSmall(db, name)) throw Error("A store is still in the small Worker");
  }
  ctx.storage.transactionSync(() => {
    for (const floor of [SMALL_STORES_FLOOR, SMALL_DRIVE_FLOOR]) db.run("DELETE FROM _owner_migrations WHERE id=?", writerFloorLedgerId(floor));
    ctx.jobs.cancel(STORES_BACK_JOB);
  });
  console.log(JSON.stringify({ event: "stores_back_done" }));
  return "done";
};

const WORKING = "stores.moving";
const backJob = (ctx: OwnerContext): void => {
  ctx.jobs.schedule(STORES_BACK_JOB, Date.now() + 5_000, {}, { id: STORES_BACK_JOB });
  if (ctx.db.memory?.has(WORKING)) return;
  ctx.db.memory?.set(WORKING, true);
  const until = Date.now() + 3_500;
  ctx.waitUntil!(
    (async () => {
      try {
        while ((await backPass(ctx, until)) === "more") {
          if (Date.now() < until) continue;
          ctx.jobs.schedule(STORES_BACK_JOB, Date.now() + JOB_STEP_MS, {}, { id: STORES_BACK_JOB });
          break;
        }
      } catch (error) {
        console.error("stores_back_deferred", String(error));
      } finally {
        ctx.db.memory?.delete(WORKING);
      }
    })(),
  );
};

export const storeHomeDomain = {
  name: "stores",
  migrations: [READER],
  jobs: { [STORES_BACK_JOB]: { run: backJob, maxAttempts: Infinity } },
  purge: (ctx) => {
    ctx.jobs.cancel(STORES_BACK_JOB);
    if (ctx.db.memory?.has(WORKING)) return { pending: true };
    // The list says where each store is, so it goes last.
    for (const table of ["history_routes", "history_deletions", "event_sectors", "catalog_routes", "catalog_copy", "catalog_retired"]) {
      if (ctx.db.one(`SELECT 1 FROM ${table} LIMIT 1`)) return { pending: true };
    }
    for (const table of ["stores_back", "stores_made"]) {
      ctx.db.run(`DELETE FROM ${table} WHERE name IN (SELECT name FROM ${table} LIMIT 2000)`);
      if (ctx.db.one(`SELECT 1 FROM ${table} LIMIT 1`)) return { pending: true, progressed: true };
    }
    return { pending: false, progressed: true };
  },
} satisfies OwnerDomain;