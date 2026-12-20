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
const MOVING: Migration = {
  id: "stores.2-moving",
  statements: [
    // Handed to a lane and not done with. An older release reads neither this nor the index.
    "CREATE TABLE stores_moving(name TEXT PRIMARY KEY, kind TEXT NOT NULL) WITHOUT ROWID",
    "CREATE INDEX history_by_incarnation ON history_routes(incarnation)",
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
    ...(!small || back || movingBack(ctx.db) || ctx.db.one("SELECT 1 FROM stores_moving WHERE name=?", name) ? [open(ctx, name, false).retire(made && (!small || !!back))] : []),
  ]);
  for (const table of ["stores_made", "stores_moving"]) ctx.db.run(`DELETE FROM ${table} WHERE name=?`, name);
};

/** Takes an account out of the small Worker, so that an older release can open it again. */
export const startMovingBack = (ctx: OwnerContext): { changed: boolean } => {
  const { db } = ctx;
  const refuse = (message: string) => new RpcError("CONFLICT", message);
  if (!db.one("SELECT 1 FROM _owner_migrations WHERE id=?", writerFloorLedgerId(SMALL_STORES_FLOOR))) return { changed: false };
  if (movingBack(db)) return { changed: ctx.storage.kv.delete(STOPPING) };
  // A sleeping helper's history is named inside its card, where an older release would look in the wrong Worker.
  if (db.one("SELECT 1 FROM storage_stages WHERE stage='dormant'")) throw refuse("This account has sleeping helpers. It cannot be moved back.");
  if (db.one("SELECT 1 FROM storage_stages WHERE stage IN ('history','events','drive') AND (paused_at IS NULL OR paused_at>?)", ctx.now)) {
    throw refuse("Pause the history, events and Drive stages first.");
  }
  if (db.one("SELECT 1 FROM history_copy")) throw refuse("A helper is still being copied. Resume history until it is done.");
  if (db.one("SELECT 1 FROM catalog_copy")) throw refuse("Drive is still being copied. Resume it until it is done.");
  if (ctx.storage.kv.get<Wrote>(WROTE)?.done) ctx.storage.kv.delete(WROTE);
  ctx.jobs.schedule(STORES_BACK_JOB, ctx.now, {}, { id: STORES_BACK_JOB });
  return { changed: true };
};

/** Calls the move back off for now. Stores already back stay back, the ones on their way go on where they were and take
 * writes again, and the account keeps needing this release. Starting again goes on with the rest. */
export const pauseMovingBack = (ctx: OwnerContext): { changed: boolean } => {
  if (!movingBack(ctx.db) || ctx.storage.kv.get(STOPPING)) return { changed: false };
  ctx.storage.kv.put(STOPPING, true);
  ctx.jobs.schedule(STORES_BACK_JOB, ctx.now, {}, { id: STORES_BACK_JOB });
  return { changed: true };
};

export const storesHome = (db: OwnerDbReader, kv: SyncKvStorage) => {
  const n = (query: string) => db.one<{ n: number }>(query)!.n;
  return {
    small: n(`SELECT count(*) n FROM history_routes WHERE incarnation GLOB '${MARK}*'`) + n(`SELECT count(*) n FROM event_sectors WHERE name GLOB '${MARK}*'`)
      + n(`SELECT count(*) n FROM catalog_routes WHERE incarnation GLOB '${MARK}*'`),
    back: n("SELECT count(*) n FROM stores_back"),
    moving: movingBack(db),
    /** Rows the move back has written so far, pauses included. Cloudflare's own count runs minutes late. */
    wrote: kv.get<Wrote>(WROTE)?.rows ?? 0,
  };
};

/** Stores moving at once. An account may have twenty thousand, at over a second each. */
const BACK_LANES = 32;
const BACK_LIST = 256;
const STOPPING = "stores.stopping";
const WROTE = "stores.wrote";
/** `done`: of a move that finished. The next one starts from nothing, and a paused one goes on. */
type Wrote = { rows: number; done?: true };
/** What one store costs outside its own rows, as measured on Cloudflare: the lists here, and erasing the one left behind. */
const WROTE_PER_STORE = 10;
/** In memory: how far the list of stores has been handed out. Lost with the object, so it starts from the top again, and
 * the stores already done are passed over once. */
const REACHED = "stores.reached";
type Going = { name: string; kind: Kind; copied: number };
const LISTS = [["history", "history_routes", "incarnation"], ["shelf", "event_sectors", "name"], ["drive", "catalog_routes", "incarnation"]] as const;
const going = (db: OwnerDb): Going[] => {
  type Reached = { list: number; after: string };
  let at = db.memory?.get(REACHED) as Reached | undefined;
  if (!at) {
    at = { list: 0, after: MARK };
    // Copied under the release before this one, but its first Worker still has its rows.
    db.run(`INSERT OR IGNORE INTO stores_moving SELECT name, CASE WHEN EXISTS(SELECT 1 FROM event_sectors e WHERE e.name=b.name) THEN 'shelf'
        WHEN EXISTS(SELECT 1 FROM catalog_routes r WHERE r.incarnation=b.name) THEN 'drive' ELSE 'history' END
      FROM stores_back b WHERE erased=0`);
  }
  let room = BACK_LIST - db.one<{ n: number }>("SELECT count(*) n FROM stores_moving")!.n;
  while (room > 0 && at.list < LISTS.length) {
    const [kind, table, column]: (typeof LISTS)[number] = LISTS[at.list]!;
    // The mark's own last character is "-", and "." comes right after it.
    const names: Array<{ name: string }> = db.all<{ name: string }>(
      `SELECT t.${column} name FROM ${table} t WHERE t.${column}>? AND t.${column}<'s1.'
         AND NOT EXISTS (SELECT 1 FROM stores_back b WHERE b.name=t.${column}) ORDER BY t.${column} LIMIT ?`,
      at.after,
      room,
    );
    for (const { name } of names) db.run("INSERT OR IGNORE INTO stores_moving VALUES(?,?)", name, kind);
    at = names.length < room ? { list: at.list + 1, after: MARK } : { list: at.list, after: names.at(-1)!.name };
    room -= names.length;
  }
  db.memory?.set(REACHED, at);
  return db.all<Going>("SELECT name, kind, EXISTS(SELECT 1 FROM stores_back b WHERE b.name=m.name) copied FROM stores_moving m LIMIT ?", BACK_LIST);
};
const moveBack = async (ctx: OwnerContext, { name, kind, copied }: Going, wrote: (rows: number) => void): Promise<void> => {
  const { db } = ctx;
  const open = OPEN[kind];
  const made = isMade(db, name);
  if (!copied) {
    const arrived = await open(ctx, name, false).arrive(made);
    // A store still on the release before this one answers without a count.
    wrote(arrived.wrote ?? 0);
    if (arrived.failed) throw Error(arrived.failed);
    if (!arrived.done) return;
    const [, table, column] = LISTS.find(([k]) => k === kind)!;
    // Erased meanwhile: its own erasure has both Workers to clear.
    if (!db.one(`SELECT 1 FROM ${table} WHERE ${column}=?`, name)) return db.run("DELETE FROM stores_moving WHERE name=?", name);
    db.run("INSERT OR IGNORE INTO stores_back(name) VALUES(?)", name);
  }
  await open(ctx, name, true).retire(made);
  wrote(WROTE_PER_STORE);
  db.run("UPDATE stores_back SET erased=1 WHERE name=?", name);
  db.run("DELETE FROM stores_moving WHERE name=?", name);
};
const callOff = async (ctx: OwnerContext, store: Going, wrote: (rows: number) => void): Promise<void> => {
  if (store.copied || (await OPEN[store.kind](ctx, store.name, false).abandon()).arrived) return moveBack(ctx, store, wrote);
  ctx.db.run("DELETE FROM stores_moving WHERE name=?", store.name);
};

/** A few seconds of moves. One store that fails leaves the others moving, and is tried again on the next pass. */
const backPass = async (ctx: OwnerContext, until: number): Promise<"more" | "done"> => {
  const { db } = ctx;
  const { kv } = ctx.storage;
  const stopping = !!kv.get(STOPPING);
  const stores = stopping
    ? db.all<Going>("SELECT name, kind, EXISTS(SELECT 1 FROM stores_back b WHERE b.name=m.name) copied FROM stores_moving m LIMIT ?", BACK_LIST)
    : going(db);
  if (stores.length) {
    const step = stopping ? callOff : moveBack;
    let failed: unknown;
    let rows = 0;
    const lane = async () => {
      for (let store = stores.shift(); store; store = Date.now() < until && !!kv.get(STOPPING) === stopping ? stores.shift() : undefined) {
        await step(ctx, store, (n) => (rows += n)).catch((error) => {
          failed = error;
        });
      }
    };
    await Promise.all(Array.from({ length: BACK_LANES }, lane));
    kv.put(WROTE, { rows: (kv.get<Wrote>(WROTE)?.rows ?? 0) + rows } satisfies Wrote);
    if (failed) throw failed;
    return "more";
  }
  db.memory?.delete(REACHED);
  if (stopping) {
    ctx.storage.transactionSync(() => {
      kv.delete(STOPPING);
      ctx.jobs.cancel(STORES_BACK_JOB);
    });
    console.log(JSON.stringify({ event: "stores_back_paused" }));
    return "done";
  }
  // An older release would look for these in the wrong Worker.
  if (db.one(`SELECT 1 FROM history_deletions WHERE incarnation GLOB '${MARK}*' UNION ALL SELECT 1 FROM catalog_retired WHERE incarnation GLOB '${MARK}*' LIMIT 1`)) return "done";
  // An older release would show a store left behind as empty, so ask for each one by name before letting it in.
  const left = `SELECT 1 FROM (SELECT incarnation name FROM history_routes UNION ALL SELECT name FROM event_sectors UNION ALL SELECT name FROM dormant_slots
    UNION ALL SELECT incarnation FROM catalog_routes) t WHERE name GLOB '${MARK}*' AND NOT EXISTS (SELECT 1 FROM stores_back b WHERE b.name=t.name) LIMIT 1`;
  if (db.one(left)) throw Error("A store is still in the small Worker");
  ctx.storage.transactionSync(() => {
    for (const floor of [SMALL_STORES_FLOOR, SMALL_DRIVE_FLOOR]) db.run("DELETE FROM _owner_migrations WHERE id=?", writerFloorLedgerId(floor));
    kv.put(WROTE, { rows: kv.get<Wrote>(WROTE)?.rows ?? 0, done: true } satisfies Wrote);
    ctx.jobs.cancel(STORES_BACK_JOB);
  });
  console.log(JSON.stringify({ event: "stores_back_done" }));
  return "done";
};

/** A store on its way refuses writes for a moment. While an account moves back this counts them, for whoever watches the move. */
const WRITES = "stores.writes";
type Writes = { writes: number; refused: number; slowestMs: number; waiting: Map<string, number> };
export const noteWrite = (db: OwnerDbReader, name: () => string, accepted: boolean): void => {
  let seen = db.memory?.get(WRITES) as Writes | undefined;
  if (!seen) {
    if (!movingBack(db)) return;
    seen = { writes: 0, refused: 0, slowestMs: 0, waiting: new Map() };
    db.memory?.set(WRITES, seen);
  }
  const key = name();
  seen.writes++;
  const since = seen.waiting.get(key);
  if (!accepted) {
    seen.refused++;
    if (since === undefined && seen.waiting.size < 1_000) seen.waiting.set(key, Date.now());
  } else if (since !== undefined) {
    seen.slowestMs = Math.max(seen.slowestMs, Date.now() - since);
    seen.waiting.delete(key);
    if (!movingBack(db)) logWrites(db);
  }
};
const logWrites = (db: OwnerDbReader): void => {
  const seen = db.memory?.get(WRITES) as Writes | undefined;
  if (!seen) return;
  const { writes, refused, slowestMs, waiting } = seen;
  const waitingMs = waiting.size ? Date.now() - Math.min(...waiting.values()) : 0;
  console.log(JSON.stringify({ event: "stores_back_writes", writes, refused, slowestMs, waiting: waiting.size, waitingMs }));
  if (movingBack(db) || waiting.size) Object.assign(seen, { writes: 0, refused: 0, slowestMs: 0 });
  else db.memory?.delete(WRITES);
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
        logWrites(ctx.db);
        ctx.db.memory?.delete(WORKING);
      }
    })(),
  );
};

export const storeHomeDomain = {
  name: "stores",
  migrations: [READER, MOVING],
  jobs: { [STORES_BACK_JOB]: { run: backJob, maxAttempts: Infinity } },
  purge: (ctx) => {
    ctx.jobs.cancel(STORES_BACK_JOB);
    if (ctx.db.memory?.has(WORKING)) return { pending: true };
    // The list says where each store is, so it goes last.
    for (const table of ["history_routes", "history_deletions", "event_sectors", "catalog_routes", "catalog_copy", "catalog_retired"]) {
      if (ctx.db.one(`SELECT 1 FROM ${table} LIMIT 1`)) return { pending: true };
    }
    for (const key of [STOPPING, WROTE]) ctx.storage.kv.delete(key);
    for (const table of ["stores_back", "stores_made", "stores_moving"]) {
      ctx.db.run(`DELETE FROM ${table} WHERE name IN (SELECT name FROM ${table} LIMIT 2000)`);
      if (ctx.db.one(`SELECT 1 FROM ${table} LIMIT 1`)) return { pending: true, progressed: true };
    }
    return { pending: false, progressed: true };
  },
} satisfies OwnerDomain;