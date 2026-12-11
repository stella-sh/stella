/**
 * WAL checkpoints for databases written on the runtime's JavaScript thread, run on a
 * background thread instead.
 *
 * bun:sqlite is synchronous. SQLite's automatic checkpoint runs inside the COMMIT that pushes
 * the WAL past `wal_autocheckpoint` frames: it copies the frames back into the database file and
 * fsyncs both files. With `synchronous = NORMAL` that is the only fsync a WAL database does, but
 * on a busy disk one fsync can take seconds (btrfs waits for its log or transaction commit, which
 * flushes every other process's writes too). Measured on omarchy with 40 tasks: COMMITs of the
 * chat database held the thread 3–12 s in `btrfs_sync_log`/`wait_log_commit`, and every socket,
 * claim and reply of the runtime waited with it.
 *
 * A database registered here turns its automatic checkpoints off, and one worker thread per
 * process checkpoints it with its own connection: PASSIVE, which never waits for nor blocks a
 * reader or writer, once the WAL holds SQLite's default 1,000 frames or has had frames waiting
 * for a while. The thread inspects `-wal` metadata via `stat()` (never opening/closing `-shm`,
 * which would drop POSIX fcntl WAL locks), so an idle database costs it no SQLite call. If the
 * thread can't start or dies, the registered connections get their automatic checkpoints back.
 */

import { Worker } from "node:worker_threads";
import path from "node:path";
import { getFileLogger } from "../observability/file-logger.js";
import type { SqliteConnection } from "./shared.js";

/** SQLite's own `wal_autocheckpoint` default, restored when the thread is gone. */
const CHECKPOINT_FRAMES = 1_000;
/** Frames below the threshold are still copied back once writes have paused this long. */
const IDLE_CHECKPOINT_MS = 10_000;
const POLL_MS = 250;
const IDLE_POLL_MS = 1_000;
/** Delayed verification probe after a clean PASSIVE to catch same-size/same-mtime stat collisions. */
const VERIFY_CLEAN_MS = 2_000;
const CLOSE_IDLE_DB_MS = 30_000;
/** 24-byte WAL frame header + default 4096-byte page size. */
const WAL_FRAME_BYTES = 4_120;
/** A checkpoint that took longer than this is logged: the disk it shows was slow no longer stalls anyone. */
const SLOW_CHECKPOINT_MS = 1_000;

const WORKER_SOURCE = `
const { parentPort, workerData } = require("node:worker_threads");
const { Database } = require("bun:sqlite");
const fs = require("node:fs");
const { frames, idleMs, pollMs, idlePollMs, verifyCleanMs, closeIdleDbMs, walFrameBytes, slowMs } = workerData;
const thresholdBytes = BigInt(frames) * BigInt(walFrameBytes);
const watched = new Map();
let timer = null;
let currentIntervalMs = 0;

// Inspect the -wal file with stat() only: never open()+close() the -shm or main database file
// from another fd in the same process, because POSIX close() drops all fcntl WAL locks held by
// SQLite connections in this process on that inode.
const walStat = (file) => {
  try {
    const info = fs.statSync(file + "-wal", { bigint: true });
    return { size: info.size, mtimeNs: info.mtimeNs, ino: info.ino };
  } catch {
    return null;
  }
};

const sameStat = (a, b) =>
  Boolean(a && b && a.size === b.size && a.mtimeNs === b.mtimeNs && a.ino === b.ino);

const adoptStat = (entry, st) => {
  if (st) {
    entry.size = st.size;
    entry.mtimeNs = st.mtimeNs;
    entry.ino = st.ino;
  } else {
    entry.size = 0n;
    entry.mtimeNs = 0n;
    entry.ino = 0n;
  }
};

const close = (entry) => {
  try {
    entry.db?.close();
  } catch {}
  entry.db = null;
};

const schedule = (ms) => {
  if (watched.size === 0) {
    if (timer) {
      clearInterval(timer);
      timer = null;
      currentIntervalMs = 0;
    }
    return;
  }
  if (timer && currentIntervalMs === ms) return;
  if (timer) clearInterval(timer);
  currentIntervalMs = ms;
  timer = setInterval(tick, ms);
};

const runPassive = (file, entry) => {
  const before = walStat(file);
  const started = performance.now();
  let result;
  try {
    if (!entry.db) {
      entry.db = new Database(file, { readwrite: true, create: false });
      entry.db.run("PRAGMA busy_timeout = 0");
    }
    result = entry.db.query("PRAGMA wal_checkpoint(PASSIVE)").get();
  } catch (error) {
    close(entry);
    parentPort.postMessage({ type: "failed", file, error: String(error && error.message || error) });
    return null;
  }
  const ms = performance.now() - started;
  const after = walStat(file);
  const busy = Number(result && result.busy || 0);
  const logFrames = Number(result && result.log || 0);
  const checkpointed = Number(result && result.checkpointed || 0);
  if (ms >= slowMs) {
    parentPort.postMessage({ type: "slow", file, ms: Math.round(ms), frames: logFrames });
  }
  return {
    before,
    after,
    busy,
    logFrames,
    checkpointed,
    complete: busy === 0 && checkpointed >= logFrames,
    unchanged: !after || after.size === 0n || sameStat(before, after),
  };
};

const tick = () => {
  const now = Date.now();
  let anyPending = false;
  for (const [file, entry] of watched) {
    const state = walStat(file);
    if (!state || state.size === 0n) {
      adoptStat(entry, null);
      entry.clean = true;
      entry.verifiedClean = true;
      entry.recheck = false;
      if (entry.db && now - entry.lastActivityAt >= closeIdleDbMs) close(entry);
      continue;
    }
    if (!sameStat(state, entry)) {
      adoptStat(entry, state);
      entry.changedAt = now;
      entry.lastActivityAt = now;
      entry.clean = false;
      entry.verifiedClean = false;
      entry.recheck = false;
    }
    if (entry.clean) {
      if (!entry.verifiedClean) {
        if (now - entry.lastProbeAt < verifyCleanMs) {
          anyPending = true;
          continue;
        }
        const probe = runPassive(file, entry);
        if (!probe) {
          anyPending = true;
          continue;
        }
        const doneAt = Date.now();
        entry.lastActivityAt = doneAt;
        adoptStat(entry, probe.after);
        if (probe.complete && probe.unchanged) {
          if (!probe.after || probe.after.size === 0n || probe.logFrames === entry.lastLogFrames) {
            entry.verifiedClean = true;
          } else {
            // Hidden frames from a same-size/same-mtime stat collision were just backfilled; verify once more after quiescence.
            entry.lastLogFrames = probe.logFrames;
            entry.lastProbeAt = doneAt;
            anyPending = true;
          }
        } else {
          entry.clean = false;
          entry.verifiedClean = false;
          entry.recheck = probe.complete && !probe.unchanged;
          entry.changedAt = doneAt;
          anyPending = true;
        }
        continue;
      }
      if (entry.db && now - entry.lastActivityAt >= closeIdleDbMs) close(entry);
      continue;
    }
    anyPending = true;
    if (!entry.recheck && state.size < thresholdBytes && now - entry.changedAt < idleMs) continue;
    const pass = runPassive(file, entry);
    if (!pass) continue;
    const doneAt = Date.now();
    entry.lastActivityAt = doneAt;
    adoptStat(entry, pass.after);
    if (pass.complete && pass.unchanged) {
      entry.clean = true;
      entry.verifiedClean = !pass.after || pass.after.size === 0n;
      entry.recheck = false;
      entry.lastLogFrames = pass.logFrames;
      entry.lastProbeAt = doneAt;
    } else {
      entry.clean = false;
      entry.verifiedClean = false;
      if (pass.complete && !pass.unchanged) {
        // A concurrent commit landed while PASSIVE was copying its earlier snapshot: retry on the next poll tick.
        if (!entry.recheck) {
          entry.recheck = true;
        } else {
          entry.recheck = false;
          entry.changedAt = doneAt;
        }
      } else {
        entry.recheck = false;
      }
    }
  }
  schedule(anyPending ? pollMs : idlePollMs);
};

parentPort.on("message", (message) => {
  if (message.type === "watch") {
    if (!watched.has(message.file)) {
      const now = Date.now();
      watched.set(message.file, {
        db: null,
        size: -1n,
        mtimeNs: -1n,
        ino: -1n,
        changedAt: now,
        lastActivityAt: now,
        lastProbeAt: 0,
        lastLogFrames: -1,
        clean: false,
        verifiedClean: false,
        recheck: false,
      });
    }
    schedule(pollMs);
  } else if (message.type === "unwatch") {
    const entry = watched.get(message.file);
    watched.delete(message.file);
    if (entry) close(entry);
    parentPort.postMessage({ type: "released", file: message.file });
    if (watched.size === 0) schedule(0);
  }
});
`;

type Registration = { refs: number; restore: Set<() => void> };

const registered = new Map<string, Registration>();
const releaseWaiters = new Map<string, Array<() => void>>();
let worker: Worker | null | undefined;

const resolveReleaseWaiters = (file: string) => {
  const waiters = releaseWaiters.get(file);
  if (!waiters) return;
  releaseWaiters.delete(file);
  for (const resolve of waiters) resolve();
};

const log = () => getFileLogger();

/** Every registered connection gets SQLite's automatic checkpoints back: the thread is gone. */
const giveBack = (reason: string) => {
  worker = null;
  const restores = [...registered.values()].flatMap((registration) => [
    ...registration.restore,
  ]);
  registered.clear();
  for (const key of [...releaseWaiters.keys()]) resolveReleaseWaiters(key);
  for (const restore of restores) {
    try {
      restore();
    } catch {}
  }
  log()?.warn("storage.wal-checkpoints.stopped", {
    reason,
    databases: restores.length,
  });
};

const ensureWorker = (): Worker | null => {
  if (worker !== undefined) return worker;
  try {
    const started = new Worker(WORKER_SOURCE, {
      eval: true,
      name: "sqlite-wal-checkpoints",
      workerData: {
        frames: CHECKPOINT_FRAMES,
        idleMs: IDLE_CHECKPOINT_MS,
        pollMs: POLL_MS,
        idlePollMs: IDLE_POLL_MS,
        verifyCleanMs: VERIFY_CLEAN_MS,
        closeIdleDbMs: CLOSE_IDLE_DB_MS,
        walFrameBytes: WAL_FRAME_BYTES,
        slowMs: SLOW_CHECKPOINT_MS,
      },
    });
    started.unref();
    started.on(
      "message",
      (message: {
        type?: string;
        file?: string;
        ms?: number;
        frames?: number;
        error?: string;
      }) => {
        const database = message.file ? path.basename(message.file) : undefined;
        if (message.type === "slow") {
          log()?.process("storage.wal-checkpoint.slow", {
            database,
            ms: message.ms,
            frames: message.frames,
          });
        } else if (message.type === "failed") {
          log()?.warn("storage.wal-checkpoint.failed", {
            database,
            error: message.error,
          });
        } else if (message.type === "released" && message.file) {
          resolveReleaseWaiters(message.file);
        }
      },
    );
    started.on("error", (error) => {
      if (worker === started)
        giveBack(error instanceof Error ? error.message : String(error));
    });
    started.on("exit", (code) => {
      if (worker === started) giveBack(`exited ${code}`);
    });
    worker = started;
  } catch (error) {
    worker = null;
    log()?.warn("storage.wal-checkpoints.unavailable", {
      error: error instanceof Error ? error.message : String(error),
    });
  }
  return worker;
};

export type WalCheckpoints = {
  /** Whether the background thread checkpoints this database (its connection's automatic checkpoints are off). */
  readonly offThread: boolean;
  /** Before closing the connection: the thread drops its own connection once no other registration needs it. */
  release(): void;
  /** Release and wait until the background thread has closed its connection (if this was the last registration). */
  releaseAndWait?(): Promise<void>;
};

const NOT_MOVED: WalCheckpoints = {
  offThread: false,
  release: () => {},
  releaseAndWait: () => Promise.resolve(),
};

/**
 * Moves the WAL checkpoints of the database at `file` off this thread. `setAutoCheckpoint` runs
 * `PRAGMA wal_autocheckpoint = <frames>` on the caller's connection: 0 now, SQLite's default again
 * if the background thread is ever lost. Only under Bun (bun:sqlite); elsewhere nothing changes.
 */
export const checkpointWalOffThread = (
  file: string,
  setAutoCheckpoint: (frames: number) => void,
): WalCheckpoints => {
  if (!process.versions.bun || !file || file === ":memory:") return NOT_MOVED;
  const thread = ensureWorker();
  if (!thread) return NOT_MOVED;
  const key = path.resolve(file);
  const restore = () => setAutoCheckpoint(CHECKPOINT_FRAMES);
  setAutoCheckpoint(0);
  let registration = registered.get(key);
  if (!registration) {
    registration = { refs: 0, restore: new Set() };
    registered.set(key, registration);
    thread.postMessage({ type: "watch", file: key });
  }
  registration.refs += 1;
  registration.restore.add(restore);
  let released = false;
  const doRelease = (wait: boolean): Promise<void> | void => {
    if (released) return wait ? Promise.resolve() : undefined;
    released = true;
    const current = registered.get(key);
    if (current !== registration) return wait ? Promise.resolve() : undefined;
    current.restore.delete(restore);
    current.refs -= 1;
    if (current.refs > 0) return wait ? Promise.resolve() : undefined;
    registered.delete(key);
    if (!worker) return wait ? Promise.resolve() : undefined;
    if (!wait) {
      worker.postMessage({ type: "unwatch", file: key });
      return undefined;
    }
    const done = new Promise<void>((resolve) => {
      const list = releaseWaiters.get(key);
      if (list) list.push(resolve);
      else releaseWaiters.set(key, [resolve]);
    });
    worker.postMessage({ type: "unwatch", file: key });
    return done;
  };
  return {
    offThread: true,
    release: () => {
      void doRelease(false);
    },
    releaseAndWait: () => doRelease(true) as Promise<void>,
  };
};

/** Whether the background thread checkpoints the database at `file`. */
export const walCheckpointedOffThread = (file: string): boolean =>
  Boolean(worker) && registered.has(path.resolve(file));

/**
 * `checkpointWalOffThread` for a `SqliteConnection` (stella.sqlite, which the runtime and its
 * host both write on their only thread): released when the connection closes. Checkpoints that
 * can't catch up while tasks keep writing let the WAL grow; `journal_size_limit` truncates it
 * back at the next WAL restart.
 */
export const checkpointConnectionOffThread = (
  db: SqliteConnection,
  file: string,
): void => {
  let closed = false;
  const checkpoints = checkpointWalOffThread(file, (frames) => {
    if (!closed) db.exec(`PRAGMA wal_autocheckpoint = ${frames};`);
  });
  if (checkpoints.offThread)
    db.exec(`PRAGMA journal_size_limit = ${64 * 1024 * 1024};`);
  db.beforeClose(() => {
    closed = true;
    checkpoints.release();
  });
};
