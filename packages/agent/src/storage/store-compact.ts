import { Database } from "bun:sqlite";
import { closeSync, existsSync, fsyncSync, ftruncate, openSync, readSync, rmSync } from "node:fs";
import { open, rename, rm, stat } from "node:fs/promises";
import path from "node:path";
import { Worker } from "node:worker_threads";
import { sleep } from "@stella/node-shared/shared/effect-timers.js";

/**
 * Gives a conversation store's free pages back to the disk without holding anyone up. SQLite only shrinks a file with a
 * VACUUM, which would stop every chat on the computer for minutes on a large store. So a thread writes a compact copy
 * while the store stays open (`VACUUM INTO` only reads), and the next start, before anything opens the store, brings the
 * copy up to date with what was written since and puts it in the store's place. Until that rename the store itself is
 * untouched, so stopping at any point leaves it as it was.
 *
 * Bringing it up to date relies on what Pi never changes: an entry once stored, and a finished task. Whatever does change
 * one (an erase) counts it in `stella_image_state.rewrites` through triggers, and the copy is then thrown away.
 */
const MIN_FREE_BYTES = 1024 ** 3;
const MIN_FREE_SHARE = 0.15;
const DISK_HEADROOM_BYTES = 3 * 1024 ** 3;
/** More than this since the copy was made would make the start wait: a new copy is made instead. */
const MAX_CATCH_UP_ENTRIES = 60_000;

const compactOf = (file: string) => `${file}.compact`;
const partialOf = (file: string) => `${file}.compacting`;
const removeCopy = async (file: string) => {
  await Promise.all(["", "-journal", "-wal", "-shm"].map((suffix) => rm(`${file}${suffix}`, { force: true })));
};

/** What the copy is called from the moment it is taken: one left behind is half changed, and is only ever deleted. */
const takingOf = (file: string) => `${file}.compact-taking`;

/** After an erase: a copy made before it still has what was erased. Every place that rewrites or removes entries calls this. */
export const dropCompacted = (file: string): void => {
  for (const copy of [compactOf(file), partialOf(file), takingOf(file)]) {
    for (const suffix of ["", "-journal"]) {
      try {
        rmSync(`${copy}${suffix}`, { force: true });
      } catch {
        // Windows doesn't delete a file that is open: its writer sees that entries were rewritten, and does.
      }
    }
  }
};

const COMPACT_SOURCE = `
const { workerData, parentPort } = require("node:worker_threads");
const { Database } = require("bun:sqlite");
const fs = require("node:fs");
const { file, partial, compact, minFreeBytes, minFreeShare, headroomBytes, stopped } = workerData;
const db = new Database(file, { readonly: true });
try {
  db.run("PRAGMA busy_timeout = 5000");
  // Set once the store is being put back for an older version, which would never clear the copy away.
  const state = () => db.query("SELECT off, rewrites FROM stella_image_state").get();
  const off = () => state()?.off !== 0;
  const one = (name) => Number(Object.values(db.query("PRAGMA " + name).get())[0]);
  const page = one("page_size");
  const total = one("page_count") * page;
  const free = one("freelist_count") * page;
  const disk = fs.statfsSync(file);
  if (!stopped[0] && !off() && free >= minFreeBytes && free >= total * minFreeShare && disk.bavail * disk.bsize >= total - free + headroomBytes) {
    const startedAt = performance.now();
    const { rewrites } = state();
    fs.rmSync(partial, { force: true });
    db.query("VACUUM INTO ?").run(partial);
    fs.chmodSync(partial, fs.statSync(file).mode & 0o777);
    const written = fs.openSync(partial, "r+");
    fs.fsyncSync(written);
    fs.closeSync(written);
    if (stopped[0] || off() || state().rewrites !== rewrites) return fs.rmSync(partial, { force: true });
    fs.renameSync(partial, compact);
    parentPort.postMessage({ before: total, after: fs.statSync(compact).size, ms: Math.round(performance.now() - startedAt) });
  }
} finally {
  db.close();
  // An erase meanwhile only reached the log: the file itself stayed as it was for as long as it was read here.
  const live = new Database(file, { readwrite: true, create: false });
  try {
    live.run("PRAGMA busy_timeout = 200");
    live.run("PRAGMA wal_checkpoint(TRUNCATE)");
  } finally {
    live.close();
  }
}
`;

export function compactInBackground(file: string): { stop(): void } {
  const stopped = new Int32Array(new SharedArrayBuffer(4));
  const worker = new Worker(COMPACT_SOURCE, {
    eval: true,
    name: "store-compact",
    workerData: {
      file,
      partial: partialOf(file),
      compact: compactOf(file),
      minFreeBytes: MIN_FREE_BYTES,
      minFreeShare: MIN_FREE_SHARE,
      headroomBytes: DISK_HEADROOM_BYTES,
      stopped,
    },
  });
  worker.unref();
  worker.on("message", ({ before, after, ms }: { before: number; after: number; ms: number }) =>
    console.info(`[storage] ${file}: compact copy ready (${before} to ${after} bytes, ${ms} ms); the next start uses it`),
  );
  worker.on("error", (error) => console.warn(`[storage] ${file}: no compact copy: ${String(error)}`));
  // Nothing interrupts the writing of a copy, and what follows it has to happen.
  return { stop: () => void Atomics.store(stopped, 0, 1) };
}

/** Builds up to #103 kept a copy from before Pi 1.4's schema; nothing reads it. */
const leftoverOf = (file: string) => `${file}.pi-1.1.0`;
const LEFTOVER_CHECK_AFTER_MS = 5 * 60_000;

const LEFTOVER_SOURCE = `
const { workerData } = require("node:worker_threads");
const { Database } = require("bun:sqlite");
const fs = require("node:fs");
const { file, leftover } = workerData;
const store = new Database(file, { readonly: true });
try {
  store.run("PRAGMA busy_timeout = 5000");
  const answer = Object.values(store.query("PRAGMA quick_check(1)").get())[0];
  if (answer !== "ok") throw new Error("the store itself isn't whole: " + answer);
  fs.rmSync(leftover, { force: true });
} finally {
  store.close();
}
`;

/** Once the store has opened as usual, and was read from end to end and found whole; until then the old copy may be all there is. */
export function removeLeftover(file: string): void {
  const leftover = leftoverOf(file);
  if (!existsSync(leftover)) return;
  setTimeout(() => {
    const worker = new Worker(LEFTOVER_SOURCE, { eval: true, name: "store-leftover", workerData: { file, leftover } });
    worker.unref();
    worker.on("error", (error) => console.warn(`[storage] ${leftover} stays: ${String(error)}`));
  }, LEFTOVER_CHECK_AFTER_MS).unref();
}

const one = <T>(database: Database, sql: string): T => Object.values(database.query(sql).get() as Record<string, unknown>)[0] as T;

const SCHEMA_OF = (schema: string) => `SELECT group_concat(sql, ';') AS sql FROM (SELECT sql FROM ${schema}.sqlite_master WHERE sql IS NOT NULL ORDER BY type, name)`;
/** Small, or changed in place: taken over whole. */
const WHOLE_TABLES = ["durable_metadata", "conversations", "submissions", "documents", "document_revisions", "stella_image_state"];
const COUNTED_TABLES = ["record_ids", "entries", "tasks", "stella_images", "stella_image_refs", ...WHOLE_TABLES];

const catchUp = (copy: Database): boolean => {
  if (one(copy, SCHEMA_OF("main")) !== one(copy, SCHEMA_OF("live"))) return false;
  const same = copy
    .query<{ same: number }, []>(
      "SELECT a.rewrites = b.rewrites AND a.off = 0 AND b.off = 0 AS same FROM main.stella_image_state a, live.stella_image_state b",
    )
    .get()?.same;
  if (!same) return false;
  copy.run("CREATE TEMP TABLE fresh AS SELECT id, record_type FROM live.record_ids r WHERE NOT EXISTS (SELECT 1 FROM main.record_ids m WHERE m.id = r.id)");
  if (one<number>(copy, "SELECT count(*) FROM fresh WHERE record_type = 'entry'") > MAX_CATCH_UP_ENTRIES) return false;
  copy.run("INSERT INTO main.record_ids SELECT id, record_type FROM fresh");
  copy.run("INSERT INTO main.entries SELECT * FROM live.entries WHERE id IN (SELECT id FROM fresh WHERE record_type = 'entry')");
  copy.run("INSERT INTO main.stella_image_refs SELECT * FROM live.stella_image_refs WHERE entry_id IN (SELECT id FROM fresh WHERE record_type = 'entry')");
  copy.run(
    `INSERT OR IGNORE INTO main.stella_images SELECT * FROM live.stella_images
     WHERE hash IN (SELECT hash FROM main.stella_image_refs WHERE entry_id IN (SELECT id FROM fresh WHERE record_type = 'entry'))`,
  );
  copy.run(
    `INSERT OR REPLACE INTO main.tasks SELECT * FROM live.tasks
     WHERE id IN (SELECT id FROM fresh WHERE record_type = 'task' UNION ALL SELECT id FROM main.tasks WHERE status <> 'terminal')`,
  );
  for (const table of WHOLE_TABLES) {
    copy.run(`DELETE FROM main.${table}`);
    copy.run(`INSERT INTO main.${table} SELECT * FROM live.${table}`);
  }
  return COUNTED_TABLES.every((table) => one(copy, `SELECT count(*) FROM main.${table}`) === one(copy, `SELECT count(*) FROM live.${table}`));
};

const isBusy = (error: unknown) => /SQLITE_BUSY|SQLITE_LOCKED|database is locked/i.test(`${(error as { code?: unknown })?.code ?? ""} ${String(error)}`);

const sizeOf = (file: string) =>
  stat(file).then(
    (info) => info.size,
    () => 0,
  );

const syncDirectory = async (directory: string) => {
  if (process.platform === "win32") return;
  const handle = await open(directory, "r");
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
};

/** SQLite counts every write to a database in its header. */
const writesTo = (file: string): number => {
  const header = Buffer.alloc(4);
  const opened = openSync(file, "r");
  try {
    readSync(opened, header, 0, 4, 24);
  } finally {
    closeSync(opened);
  }
  return header.readUInt32BE(0);
};

const RENAME_TRIES = 10;
const RENAME_WAIT_MS = 20;
/**
 * Windows renames nothing over a file that is open, so the store is let go of first: false when something was written to
 * it since. It also refuses while anything else has the file open, which a virus scanner does for a moment.
 */
const swapLetGo = async (file: string, writes: number): Promise<boolean> => {
  for (let left = RENAME_TRIES; ; left -= 1) {
    if (writesTo(file) !== writes) return false;
    try {
      await rename(takingOf(file), file);
      return true;
    } catch (error) {
      if (left === 1 || !/^(EPERM|EACCES|EBUSY)$/.test(String((error as { code?: unknown }).code))) throw error;
      await sleep(RENAME_WAIT_MS);
    }
  }
};

/**
 * What a program opened just before the swap, and hasn't read from yet, is the old store, while SQLite looks for its log by
 * name: it would find the new store's and write into that. So the old one stays locked for as long as this process lives,
 * emptied, since its room only comes back once nothing has it open. Closing either of these would let the lock go.
 */
const replaced: { copy: Database; file: number }[] = [];

const WAL_TRIES = 100;
const WAL_WAIT_MS = 20;
/** Holding the store took it out of WAL mode. Opening it would have to change that, which fails while another process writes. */
const backToWal = async (file: string): Promise<void> => {
  for (let left = WAL_TRIES; left > 0; left -= 1) {
    const store = new Database(file, { readwrite: true, create: false });
    try {
      if (one<string>(store, "PRAGMA journal_mode = WAL") === "wal") return;
    } catch (error) {
      if (!isBusy(error)) throw error;
    } finally {
      store.close();
    }
    await sleep(WAL_WAIT_MS);
  }
};

const flushFile = async (file: string): Promise<void> => {
  const handle = await open(file, "r+");
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
};

/**
 * Run with the store's writer lock held, before anything opens it. The start waits for this, so the copy is flushed to the
 * disk once, when it is complete: a stop before that leaves one by the name that is only deleted.
 */
export async function takeCompacted(file: string): Promise<"taken" | "none"> {
  await removeCopy(partialOf(file));
  const compact = takingOf(file);
  await removeCopy(compact);
  if ((await sizeOf(compactOf(file))) === 0) return "none";
  const startedAt = performance.now();
  const before = await sizeOf(file);
  let leftWal = false;
  let untouched = true;
  let current = false;
  let writes = 0;
  const swap = async (copy: Database) => {
    const old = openSync(file, "r+");
    try {
      await rename(compact, file);
    } catch (error) {
      closeSync(old);
      throw error;
    }
    replaced.push({ copy, file: old });
    // Before the old store is emptied: until the disk has the rename, a power cut brings that one back.
    await syncDirectory(path.dirname(file));
  };
  /** The store is in use, and nothing changed: the copy waits for the next start. */
  const letGo = async (): Promise<"none"> => {
    await rename(compact, compactOf(file)).catch(() => undefined);
    if (leftWal) await backToWal(file);
    return "none";
  };
  const attempt = async (): Promise<boolean> => {
    const copy = new Database(compact, { readwrite: true, create: false });
    try {
      copy.run("PRAGMA busy_timeout = 200");
      copy.run("PRAGMA journal_mode = MEMORY");
      copy.run("PRAGMA synchronous = OFF");
      copy.query("ATTACH ? AS live").run(file);
      // Folds the store's log in and takes it away, which only works with the store open nowhere else. From then on it is
      // held through the rename, so no other process (an erase, a step back) writes what the copy wouldn't have; one that
      // already waits for the old file finds it locked. Locked from the moment it leaves WAL mode: one that turned that back
      // on in between would leave a log under the store's name, which SQLite would then put into the new file.
      copy.run("PRAGMA live.locking_mode = EXCLUSIVE");
      if (one<string>(copy, "PRAGMA live.journal_mode = DELETE") !== "delete") return false;
      leftWal = true;
      copy.run("BEGIN EXCLUSIVE");
      if (existsSync(`${file}-wal`)) {
        copy.run("ROLLBACK");
        return false;
      }
      untouched = false;
      current = catchUp(copy);
      copy.run(current ? "COMMIT" : "ROLLBACK");
      if (current) await flushFile(compact);
      if (process.platform === "win32") writes = writesTo(file);
      else if (current) await swap(copy);
      return true;
    } finally {
      if (!replaced.some((held) => held.copy === copy)) copy.close();
    }
  };
  try {
    await rename(compactOf(file), compact);
    if (!(await attempt())) return await letGo();
    if (current && process.platform === "win32") current = await swapLetGo(file, writes);
  } catch (error) {
    if (untouched && isBusy(error)) return await letGo();
    await removeCopy(compact);
    // What stopped the swap is what gets reported.
    if (leftWal) await backToWal(file).catch(() => undefined);
    throw error;
  }
  if (!current) await removeCopy(compact);
  await backToWal(file);
  if (!current) return "none";
  // Last, and the start doesn't wait for it: gigabytes take a second to give back.
  const old = replaced.at(-1);
  if (old) ftruncate(old.file, 0, () => undefined);
  console.info(`[storage] ${file}: compact copy in place (${before} to ${await sizeOf(file)} bytes, ${Math.round(performance.now() - startedAt)} ms)`);
  return "taken";
}
