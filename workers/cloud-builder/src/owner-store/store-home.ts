import type { EventShelf } from "../event-shelf.js";
import { releasingStub } from "../rpc-release.js";
import type { ThreadHistory } from "../thread-history.js";
import { RpcError } from "./errors.js";
import { JOB_STEP_MS } from "./job-pace.js";
import type { Migration, OwnerContext, OwnerDb, OwnerDbReader, OwnerDomain } from "./registry.js";
import { writerFloorLedgerId } from "./writer-floor.js";

/**
 * Where a helper's history and an account's event shelves live. A sleeping store wakes in the time its Worker's code
 * takes to load, so new ones live in a small Worker of their own (workers/owner-stores) and wake in about 0.1 s rather
 * than a second. Both Workers run the same two classes.
 *
 * A store in the small Worker has the mark in its name, so which Worker holds it never depends on a lookup that could
 * come back empty. The one exception is a store moved back: it keeps its name, so its files stay where they are, and is
 * listed in `stores_back`. An older release looks for every name in its own Worker, which is right once all are back.
 */
export const SMALL_STORES_FLOOR = 11;
const MARK = "s1-";
export const STORES_BACK_JOB = "stores.back";
type Kind = "history" | "shelf";
type Read = Pick<OwnerContext, "env"> & { db: OwnerDbReader };

const READER: Migration = {
  id: "stores.1-back",
  statements: ["CREATE TABLE stores_back(name TEXT PRIMARY KEY, erased INTEGER NOT NULL DEFAULT 0) WITHOUT ROWID"],
};

export const storeUnavailable = () =>
  new RpcError("UNAVAILABLE", "This history is unavailable for a moment. Please retry.", { retryable: true });
const movingBack = (db: OwnerDbReader) => !!db.one("SELECT 1 FROM owner_jobs WHERE id=?", STORES_BACK_JOB);

/** Only an account whose floor keeps older releases away may have a store they cannot find. */
export const newStoreName = (db: OwnerDbReader): string => {
  const id = crypto.randomUUID();
  const small = db.one("SELECT 1 FROM _owner_migrations WHERE id=?", writerFloorLedgerId(SMALL_STORES_FLOOR));
  return small && !movingBack(db) ? MARK + id : id;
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

/** Erases a store for good. One on its way back may have a part in each Worker. */
export const retireStore = async (ctx: Read, kind: Kind, name: string): Promise<void> => {
  const open = kind === "history" ? histories : shelves;
  const back = name.startsWith(MARK) && (movingBack(ctx.db) || !isSmall(ctx.db, name));
  await Promise.all((back ? [true, false] : [isSmall(ctx.db, name)]).map((small) => open(ctx, name, small).retire()));
};

const next = (db: OwnerDb): { kind: Kind; name: string } | undefined => {
  for (const [kind, table, column] of [["history", "history_routes", "incarnation"], ["shelf", "event_sectors", "name"]] as const) {
    const row = db.one<{ name: string }>(
      `SELECT t.${column} name FROM ${table} t WHERE t.${column} GLOB '${MARK}*' AND NOT EXISTS (SELECT 1 FROM stores_back b WHERE b.name=t.${column}) LIMIT 1`,
    );
    if (row) return { kind, name: row.name };
  }
  return undefined;
};

/** Takes an account out of the small Worker, so that an older release can open it again. */
export const startMovingBack = (ctx: OwnerContext): { changed: boolean } => {
  const { db } = ctx;
  const refuse = (message: string) => new RpcError("CONFLICT", message);
  if (!db.one("SELECT 1 FROM _owner_migrations WHERE id=?", writerFloorLedgerId(SMALL_STORES_FLOOR))) return { changed: false };
  if (movingBack(db)) return { changed: false };
  // A sleeping helper's history is named inside its card, where an older release would look in the wrong Worker.
  if (db.one("SELECT 1 FROM storage_stages WHERE stage='dormant'")) throw refuse("This account has sleeping helpers. It cannot be moved back.");
  if (db.one("SELECT 1 FROM storage_stages WHERE stage IN ('history','events') AND (paused_at IS NULL OR paused_at>?)", ctx.now)) {
    throw refuse("Pause the history and events stages first.");
  }
  if (db.one("SELECT 1 FROM history_copy")) throw refuse("A helper is still being copied. Resume history until it is done.");
  ctx.jobs.schedule(STORES_BACK_JOB, ctx.now, {}, { id: STORES_BACK_JOB });
  return { changed: true };
};

export const storesHome = (db: OwnerDbReader) => {
  const n = (query: string) => db.one<{ n: number }>(query)!.n;
  return {
    small: n(`SELECT count(*) n FROM history_routes WHERE incarnation GLOB '${MARK}*'`) + n(`SELECT count(*) n FROM event_sectors WHERE name GLOB '${MARK}*'`),
    back: n("SELECT count(*) n FROM stores_back"),
    moving: movingBack(db),
  };
};

const backPage = async (ctx: OwnerContext): Promise<"more" | "done"> => {
  const { db } = ctx;
  // Its first Worker still has the copy until this says otherwise.
  const left = db.one<{ name: string; kind: Kind | null }>(
    `SELECT b.name, CASE WHEN EXISTS(SELECT 1 FROM event_sectors e WHERE e.name=b.name) THEN 'shelf' ELSE 'history' END kind
     FROM stores_back b WHERE erased=0 LIMIT 1`,
  );
  if (left) {
    await (left.kind === "shelf" ? shelves(ctx, left.name, true) : histories(ctx, left.name, true)).retire();
    db.run("UPDATE stores_back SET erased=1 WHERE name=?", left.name);
    return "more";
  }
  const store = next(db);
  if (store) {
    const target = store.kind === "history" ? histories(ctx, store.name, false) : shelves(ctx, store.name, false);
    if (!(await target.arrive()).done) return "more";
    // Erased meanwhile: its own erasure has both Workers to clear.
    ctx.storage.transactionSync(() => {
      const now = next(db);
      if (now?.name === store.name) db.run("INSERT INTO stores_back(name) VALUES(?)", store.name);
    });
    return "more";
  }
  // An older release would look for these in the wrong Worker.
  if (db.one(`SELECT 1 FROM history_deletions WHERE incarnation GLOB '${MARK}*' LIMIT 1`)) return "done";
  // An older release would show a store left behind as empty, so ask for each one by name before letting it in.
  for (const { name } of db.all<{ name: string }>("SELECT incarnation name FROM history_routes UNION ALL SELECT name FROM event_sectors UNION ALL SELECT name FROM dormant_slots")) {
    if (isSmall(db, name)) throw Error("A store is still in the small Worker");
  }
  ctx.storage.transactionSync(() => {
    db.run("DELETE FROM _owner_migrations WHERE id=?", writerFloorLedgerId(SMALL_STORES_FLOOR));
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
        while ((await backPage(ctx)) === "more") {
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
    for (const table of ["history_routes", "history_deletions", "event_sectors"]) {
      if (ctx.db.one(`SELECT 1 FROM ${table} LIMIT 1`)) return { pending: true };
    }
    ctx.db.run("DELETE FROM stores_back WHERE name IN (SELECT name FROM stores_back LIMIT 2000)");
    return { pending: !!ctx.db.one("SELECT 1 FROM stores_back LIMIT 1"), progressed: true };
  },
} satisfies OwnerDomain;