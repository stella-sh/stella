/**
 * Bun has no `node:sqlite`, so pi-durable's own Node adapter cannot load in
 * the desktop runtime.
 *
 * bun:sqlite is synchronous, so a conversation database runs on its own thread
 * (`BunSqliteThreadDatabase`): every read, write and fsync it does would otherwise hold the
 * runtime's only JavaScript thread, and with it every task, socket, claim and reply. On a busy
 * disk one COMMIT (whose automatic WAL checkpoint fsyncs), WAL restart (which fsyncs the WAL
 * header) or uncached page read takes seconds; 40 tasks on omarchy measured 30–50 s of every
 * minute frozen that way. `BunSqliteDatabase` runs on the caller's thread and is kept for
 * in-memory databases and for when a thread can't start.
 */
import { Database, type SQLQueryBindings, type Statement } from "bun:sqlite";
import { mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import { Worker } from "node:worker_threads";
import type { SqliteDatabase, SqliteExecutor, SqliteValue } from "@earendil-works/pi-durable/storage/sqlite";
import { SqliteStorage } from "@earendil-works/pi-durable/storage/sqlite";
import { checkpointWalOffThread, type WalCheckpoints } from "@stella/node-shared/storage/wal-checkpoints.js";
import { snapshotBeforePiUpgrade, stepBackPiSchema } from "./pi-snapshot.ts";
import { takeWriterLock } from "./writer-lock.ts";

const WAL_AUTO_CHECKPOINT_PAGES = 1_000;
const JOURNAL_SIZE_LIMIT_BYTES = 64 * 1024 * 1024;
const PAGE_CACHE_KIB = -8_192;
const BUSY_TIMEOUT_MS = 5_000;
const MAX_POOL_WORKERS = 4;
const IDLE_WORKER_TTL_MS = 15_000;
const ignore = () => {};

class SerialQueue {
  private tail: Promise<unknown> = Promise.resolve();
  private pending = 0;

  run<T>(operation: () => T): Promise<Awaited<T>> {
    if (this.pending > 0) return this.enqueue(operation);
    try {
      return Promise.resolve(operation()) as Promise<Awaited<T>>;
    } catch (error) {
      return Promise.reject(error);
    }
  }

  runAsync<T>(operation: () => Promise<T>): Promise<T> {
    if (this.pending > 0) return this.enqueue(operation);
    this.pending++;
    const { promise: barrier, resolve: release } = Promise.withResolvers<void>();
    this.tail = barrier;
    let started: Promise<T>;
    try {
      started = operation();
    } catch (error) {
      started = Promise.reject(error);
    }
    return started.finally(() => {
      this.pending--;
      release();
    });
  }

  private enqueue<T>(operation: () => T): Promise<Awaited<T>> {
    this.pending++;
    const settled = this.tail.then(operation).finally(() => {
      this.pending--;
    }) as Promise<Awaited<T>>;
    this.tail = settled.then(ignore, ignore);
    return settled;
  }
}

const STATEMENT_CACHE_SIZE = 256;

/** bun:sqlite returns BLOBs as Uint8Array and integers as numbers (or bigint with safeIntegers). */
const bindings = (params: readonly SqliteValue[]): SQLQueryBindings[] => params as SQLQueryBindings[];

abstract class BunSqliteExecutor implements SqliteExecutor {
  constructor(
    protected readonly database: Database,
    protected readonly statements: Map<string, Statement>,
  ) {}

  protected abstract runOperation<T>(operation: () => T): Promise<Awaited<T>>;

  exec(sql: string): Promise<void> {
    return this.runOperation(() => {
      this.database.run(sql);
    });
  }

  run(sql: string, ...params: SqliteValue[]): Promise<void> {
    return this.runOperation(() => {
      this.statement(sql).run(...bindings(params));
    });
  }

  runCounted(sql: string, ...params: SqliteValue[]): Promise<number> {
    return this.runOperation(() => Number(this.statement(sql).run(...bindings(params)).changes));
  }

  get<T extends object>(sql: string, ...params: SqliteValue[]): Promise<T | undefined> {
    return this.runOperation(() => (this.statement(sql).get(...bindings(params)) ?? undefined) as T | undefined);
  }

  all<T extends object>(sql: string, ...params: SqliteValue[]): Promise<T[]> {
    return this.runOperation(() => this.statement(sql).all(...bindings(params)) as T[]);
  }

  private statement(sql: string): Statement {
    let statement = this.statements.get(sql);
    if (statement === undefined) {
      statement = this.database.prepare(sql);
    } else {
      this.statements.delete(sql);
    }
    this.statements.set(sql, statement);
    while (this.statements.size > STATEMENT_CACHE_SIZE) {
      const oldest = this.statements.keys().next().value;
      if (oldest === undefined) break;
      this.statements.get(oldest)?.finalize();
      this.statements.delete(oldest);
    }
    return statement;
  }
}

class BunSqliteTransaction extends BunSqliteExecutor {
  constructor(
    database: Database,
    statements: Map<string, Statement>,
    private readonly scope: { active: boolean },
  ) {
    super(database, statements);
  }

  protected async runOperation<T>(operation: () => T): Promise<Awaited<T>> {
    if (!this.scope.active) throw new Error("SQLite transaction handle is no longer active");
    return (await operation()) as Awaited<T>;
  }
}

export class BunSqliteDatabase extends BunSqliteExecutor implements SqliteDatabase {
  private readonly access = new SerialQueue();
  private closed = false;

  constructor(database: Database) {
    super(database, new Map());
  }

  protected runOperation<T>(operation: () => T): Promise<Awaited<T>> {
    return this.access.run(operation);
  }

  transaction<T>(callback: (transaction: SqliteExecutor) => Promise<T>): Promise<T> {
    return this.access.runAsync(async () => {
      this.database.run("BEGIN IMMEDIATE");
      const scope = { active: true };
      try {
        const result = await callback(new BunSqliteTransaction(this.database, this.statements, scope));
        scope.active = false;
        this.database.run("COMMIT");
        return result;
      } catch (error) {
        scope.active = false;
        try {
          this.database.run("ROLLBACK");
        } catch (rollbackError) {
          throw new AggregateError([error, rollbackError], "SQLite transaction failed and rollback failed");
        }
        throw error;
      }
    });
  }

  close(): Promise<void> {
    return this.access.run(() => {
      if (this.closed) return;
      this.closed = true;
      for (const statement of this.statements.values()) statement.finalize();
      this.statements.clear();
      try {
        this.database.run("PRAGMA wal_checkpoint(TRUNCATE)");
      } finally {
        this.database.close();
      }
    });
  }
}

type ThreadRequest = {
  id: number;
  dbId: number;
  op: "open" | "exec" | "run" | "runCounted" | "get" | "all" | "close";
  path?: string;
  autoCheckpointPages?: number;
  sql?: string;
  params?: SqliteValue[];
};

type ThreadError = { name?: string; message: string; code?: unknown; errno?: unknown };

type ThreadReply = { id: number; value?: unknown; error?: ThreadError };

const THREAD_SOURCE = `
const { parentPort, workerData } = require("node:worker_threads");
const { Database } = require("bun:sqlite");
const { busyTimeoutMs, autoCheckpointPages, journalSizeLimitBytes, pageCacheKiB, cacheSize } = workerData;
const databases = new Map();
const statement = (entry, sql) => {
  const statements = entry.statements;
  let found = statements.get(sql);
  if (found === undefined) found = entry.db.prepare(sql);
  else statements.delete(sql);
  statements.set(sql, found);
  while (statements.size > cacheSize) {
    const oldest = statements.keys().next().value;
    if (oldest === undefined) break;
    statements.get(oldest).finalize();
    statements.delete(oldest);
  }
  return found;
};
const closeEntry = (dbId) => {
  const entry = databases.get(dbId);
  if (!entry) return;
  databases.delete(dbId);
  for (const found of entry.statements.values()) found.finalize();
  entry.statements.clear();
  try {
    entry.db.run("PRAGMA wal_checkpoint(TRUNCATE)");
  } finally {
    entry.db.close();
  }
};
const answer = (request) => {
  const params = request.params || [];
  if (request.op === "open") {
    closeEntry(request.dbId);
    const db = new Database(request.path, { create: true, strict: true });
    try {
      db.run("PRAGMA busy_timeout = " + busyTimeoutMs);
      db.run("PRAGMA journal_mode = WAL");
      db.run("PRAGMA synchronous = NORMAL");
      db.run("PRAGMA wal_autocheckpoint = " + (request.autoCheckpointPages ?? autoCheckpointPages));
      db.run("PRAGMA journal_size_limit = " + journalSizeLimitBytes);
      db.run("PRAGMA cache_size = " + pageCacheKiB);
    } catch (error) {
      db.close();
      throw error;
    }
    databases.set(request.dbId, { db, statements: new Map() });
    return undefined;
  }
  if (request.op === "close") {
    closeEntry(request.dbId);
    return undefined;
  }
  const entry = databases.get(request.dbId);
  if (!entry) throw new Error("SQLite database is closed");
  switch (request.op) {
    case "exec":
      entry.db.run(request.sql);
      return undefined;
    case "run":
      statement(entry, request.sql).run(...params);
      return undefined;
    case "runCounted":
      return Number(statement(entry, request.sql).run(...params).changes);
    case "get":
      return statement(entry, request.sql).get(...params) ?? undefined;
    case "all":
      return statement(entry, request.sql).all(...params);
  }
  throw new Error("Unknown database request " + request.op);
};
parentPort.on("message", (request) => {
  let reply;
  try {
    reply = { id: request.id, value: answer(request) };
  } catch (error) {
    reply = {
      id: request.id,
      error: {
        name: error && error.name,
        message: String((error && error.message) || error),
        code: error && error.code,
        errno: error && error.errno,
      },
    };
  }
  parentPort.postMessage(reply);
});
`;

const threadError = (error: ThreadError): Error => {
  const rebuilt = new Error(error.message) as Error & { code?: unknown; errno?: unknown };
  if (error.name) rebuilt.name = error.name;
  if (error.code !== undefined) rebuilt.code = error.code;
  if (error.errno !== undefined) rebuilt.errno = error.errno;
  return rebuilt;
};

let nextDbId = 1;

type SqliteLaneNative = {
  laneOpen(config: DatabaseThreadConfig): number;
  laneRequest(lane: number, dbId: number, op: ThreadRequest["op"], text: string | null, params: SqliteValue[] | null, autoCheckpointPages: number | null): Promise<unknown>;
  laneClose(lane: number): void;
};
type DatabaseThreadConfig = { busyTimeoutMs: number; autoCheckpointPages: number; journalSizeLimitBytes: number; pageCacheKiB: number; cacheSize: number };

/** The engine's own SQLite thread when the Host runs in the engine VM: same requests, no second JS runtime. */
const sqliteLane = ((): SqliteLaneNative | null => {
  const sqlite = (globalThis as { __stellaNative?: { sqlite?: Partial<SqliteLaneNative> } }).__stellaNative?.sqlite;
  return sqlite?.laneOpen && sqlite.laneRequest && sqlite.laneClose ? (sqlite as SqliteLaneNative) : null;
})();

class DatabaseWorker {
  private readonly worker: Worker | null = null;
  private readonly lane: number | null = null;
  private lanePending = 0;
  private readonly stop: (reason: Error) => void;
  private readonly waiting = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void }>();
  private readonly listeners = new Map<number, (worker: DatabaseWorker) => void>();
  private nextId = 0;
  private stopped: Error | undefined;
  private idleTimer: ReturnType<typeof setTimeout> | undefined;

  constructor(onPoolExit: (worker: DatabaseWorker) => void) {
    this.stop = (reason: Error) => {
      if (this.stopped) return;
      this.stopped = reason;
      this.clearIdleTimer();
      for (const waiter of this.waiting.values()) waiter.reject(reason);
      this.waiting.clear();
      const callbacks = [...this.listeners.values()];
      this.listeners.clear();
      onPoolExit(this);
      for (const onStopped of callbacks) onStopped(this);
    };
    const config: DatabaseThreadConfig = {
      busyTimeoutMs: BUSY_TIMEOUT_MS,
      autoCheckpointPages: WAL_AUTO_CHECKPOINT_PAGES,
      journalSizeLimitBytes: JOURNAL_SIZE_LIMIT_BYTES,
      pageCacheKiB: PAGE_CACHE_KIB,
      cacheSize: STATEMENT_CACHE_SIZE,
    };
    if (sqliteLane) {
      this.lane = sqliteLane.laneOpen(config);
      return;
    }
    const worker = new Worker(THREAD_SOURCE, { eval: true, name: "sqlite-database", workerData: config });
    this.worker = worker;
    worker.unref();
    worker.on("message", (reply: ThreadReply) => {
      const waiter = this.waiting.get(reply.id);
      if (!waiter) return;
      this.waiting.delete(reply.id);
      if (this.waiting.size === 0) worker.unref();
      if (reply.error) waiter.reject(threadError(reply.error));
      else waiter.resolve(reply.value);
    });
    const stop = this.stop;
    worker.on("error", (error) =>
      stop(new Error(`The SQLite database thread failed: ${error instanceof Error ? error.message : String(error)}`)),
    );
    worker.on("exit", (code) => stop(new Error(`The SQLite database thread exited (${code}).`)));
  }

  get alive(): boolean {
    return !this.stopped;
  }

  get load(): number {
    return this.listeners.size;
  }

  private clearIdleTimer(): void {
    if (this.idleTimer !== undefined) {
      clearTimeout(this.idleTimer);
      this.idleTimer = undefined;
    }
  }

  attach(dbId: number, onStopped: (worker: DatabaseWorker) => void): void {
    this.clearIdleTimer();
    this.listeners.set(dbId, onStopped);
  }

  detach(dbId: number): void {
    this.listeners.delete(dbId);
    if (this.listeners.size === 0 && this.alive) {
      reclaimIdleWorker(this);
    }
  }

  armIdleTermination(onExpire: () => void): void {
    this.clearIdleTimer();
    this.idleTimer = setTimeout(() => {
      this.idleTimer = undefined;
      if (this.listeners.size === 0 && this.waiting.size === 0 && this.lanePending === 0) onExpire();
    }, IDLE_WORKER_TTL_MS);
    this.idleTimer.unref();
  }

  request<T>(
    dbId: number,
    op: ThreadRequest["op"],
    options?: { path?: string; autoCheckpointPages?: number; sql?: string; params?: SqliteValue[] },
  ): Promise<T> {
    if (this.stopped) return Promise.reject(this.stopped);
    if (this.lane !== null && sqliteLane) {
      this.lanePending++;
      const settled = sqliteLane.laneRequest(
        this.lane,
        dbId,
        op,
        options?.path ?? options?.sql ?? null,
        options?.params?.length ? options.params : null,
        options?.autoCheckpointPages ?? null,
      ) as Promise<T>;
      return settled.finally(() => {
        this.lanePending--;
      });
    }
    const worker = this.worker!;
    const id = this.nextId++;
    const { promise, resolve, reject } = Promise.withResolvers<T>();
    this.waiting.set(id, { resolve: resolve as (value: unknown) => void, reject });
    if (this.waiting.size === 1) worker.ref();
    const message: ThreadRequest = { id, dbId, op };
    if (options?.path !== undefined) message.path = options.path;
    if (options?.autoCheckpointPages !== undefined) message.autoCheckpointPages = options.autoCheckpointPages;
    if (options?.sql !== undefined) message.sql = options.sql;
    if (options?.params?.length) message.params = options.params;
    worker.postMessage(message);
    return promise;
  }

  terminate(): Promise<unknown> {
    this.clearIdleTimer();
    if (this.lane !== null && sqliteLane) {
      sqliteLane.laneClose(this.lane);
      this.stop(new Error("SQLite database is closed"));
      return Promise.resolve(0);
    }
    this.stopped ??= new Error("SQLite database is closed");
    return this.worker!.terminate();
  }
}

const workerPool: DatabaseWorker[] = [];

function removeFromPool(target: DatabaseWorker): void {
  const index = workerPool.indexOf(target);
  if (index >= 0) workerPool.splice(index, 1);
}

function reclaimIdleWorker(idle: DatabaseWorker): void {
  if (workerPool.length > 1) {
    removeFromPool(idle);
    void idle.terminate();
    return;
  }
  idle.armIdleTermination(() => {
    if (idle.load === 0) {
      removeFromPool(idle);
      void idle.terminate();
    }
  });
}

function acquirePoolWorker(dbId: number, onStopped: (worker: DatabaseWorker) => void): DatabaseWorker {
  for (let i = workerPool.length - 1; i >= 0; i--) {
    if (!workerPool[i]!.alive) workerPool.splice(i, 1);
  }
  let chosen: DatabaseWorker | undefined;
  for (const candidate of workerPool) {
    if (candidate.load === 0) {
      chosen = candidate;
      break;
    }
  }
  if (!chosen) {
    if (workerPool.length < MAX_POOL_WORKERS) {
      chosen = new DatabaseWorker(removeFromPool);
      workerPool.push(chosen);
    } else {
      chosen = workerPool[0]!;
      for (let i = 1; i < workerPool.length; i++) {
        if (workerPool[i]!.load < chosen.load) chosen = workerPool[i]!;
      }
    }
  }
  chosen.attach(dbId, onStopped);
  return chosen;
}

class BunSqliteThreadTransaction implements SqliteExecutor {
  constructor(
    private readonly thread: DatabaseWorker,
    private readonly dbId: number,
    private readonly scope: { active: boolean },
  ) {}

  private send<T>(op: ThreadRequest["op"], sql: string, params: SqliteValue[]): Promise<T> {
    if (!this.scope.active) return Promise.reject(new Error("SQLite transaction handle is no longer active"));
    return this.thread.request<T>(this.dbId, op, { sql, params });
  }

  exec(sql: string): Promise<void> {
    return this.send("exec", sql, []);
  }

  run(sql: string, ...params: SqliteValue[]): Promise<void> {
    return this.send("run", sql, params);
  }

  runCounted(sql: string, ...params: SqliteValue[]): Promise<number> {
    return this.send("runCounted", sql, params);
  }

  get<T extends object>(sql: string, ...params: SqliteValue[]): Promise<T | undefined> {
    return this.send("get", sql, params);
  }

  all<T extends object>(sql: string, ...params: SqliteValue[]): Promise<T[]> {
    return this.send("all", sql, params);
  }
}

type PipelinedItem =
  | { kind: "single"; start: () => void }
  | { kind: "exclusive"; start: () => Promise<void> };

class PipelinedQueue {
  private exclusiveActive = false;
  private readonly queue: PipelinedItem[] = [];

  runSingle<T>(operation: () => Promise<T>): Promise<T> {
    if (!this.exclusiveActive && this.queue.length === 0) {
      return operation();
    }
    const { promise, resolve, reject } = Promise.withResolvers<T>();
    this.queue.push({
      kind: "single",
      start: () => {
        operation().then(resolve, reject);
      },
    });
    return promise;
  }

  runExclusive<T>(operation: () => Promise<T>): Promise<T> {
    const { promise, resolve, reject } = Promise.withResolvers<T>();
    const start = () => {
      this.exclusiveActive = true;
      let started: Promise<T>;
      try {
        started = operation();
      } catch (error) {
        started = Promise.reject(error);
      }
      return started.then(
        (value) => {
          resolve(value);
        },
        (error) => {
          reject(error);
        },
      ).finally(() => {
        this.exclusiveActive = false;
        this.drain();
      });
    };
    if (!this.exclusiveActive && this.queue.length === 0) {
      void start();
    } else {
      this.queue.push({ kind: "exclusive", start });
    }
    return promise;
  }

  private drain(): void {
    while (!this.exclusiveActive && this.queue.length > 0) {
      const next = this.queue.shift()!;
      if (next.kind === "single") {
        next.start();
      } else {
        void next.start();
        return;
      }
    }
  }
}

export class BunSqliteThreadDatabase implements SqliteDatabase {
  private readonly access = new PipelinedQueue();
  private readonly dbId = nextDbId++;
  private thread: DatabaseWorker | undefined;
  private opened: Promise<DatabaseWorker> | undefined;
  private walCheckpoints: WalCheckpoints | undefined;
  private closed = false;

  constructor(private readonly path: string) {}

  private live(): Promise<DatabaseWorker> {
    if (this.closed) return Promise.reject(new Error("SQLite database is closed"));
    if (this.thread?.alive && this.opened) return this.opened;
    const thread = acquirePoolWorker(this.dbId, (stopped) => {
      if (this.thread !== stopped) return;
      this.thread = undefined;
      this.opened = undefined;
      this.openedReady = false;
      this.walCheckpoints?.release();
      this.walCheckpoints = undefined;
    });
    this.thread = thread;
    let initialAutoCheckpoint = WAL_AUTO_CHECKPOINT_PAGES;
    const checkpoints = checkpointWalOffThread(this.path, (frames) => {
      if (frames === 0) {
        initialAutoCheckpoint = 0;
        return;
      }
      if (!this.closed && this.thread === thread && thread.alive) {
        void thread.request(this.dbId, "exec", { sql: `PRAGMA wal_autocheckpoint = ${frames}` }).catch(ignore);
      }
    });
    this.walCheckpoints = checkpoints;
    const opened = thread
      .request<void>(this.dbId, "open", { path: this.path, autoCheckpointPages: initialAutoCheckpoint })
      .then(() => {
        if (this.thread === thread) this.openedReady = true;
        return thread;
      });
    this.opened = opened;
    opened.catch(() => {
      if (this.opened !== opened) return;
      this.thread = undefined;
      this.opened = undefined;
      checkpoints.release();
      this.walCheckpoints = undefined;
      thread.detach(this.dbId);
    });
    return opened;
  }

  open(): Promise<void> {
    return this.access.runExclusive(() => this.live().then(ignore));
  }

  private send<T>(op: ThreadRequest["op"], sql: string, params: SqliteValue[]): Promise<T> {
    return this.access.runSingle(() => {
      if (this.closed) return Promise.reject(new Error("SQLite database is closed"));
      if (this.thread?.alive && this.opened) {
        const current = this.thread;
        if (this.openedReady) return current.request<T>(this.dbId, op, { sql, params });
      }
      return this.live().then((thread) => {
        this.openedReady = true;
        return thread.request<T>(this.dbId, op, { sql, params });
      });
    });
  }

  private openedReady = false;

  exec(sql: string): Promise<void> {
    return this.send("exec", sql, []);
  }

  run(sql: string, ...params: SqliteValue[]): Promise<void> {
    return this.send("run", sql, params);
  }

  runCounted(sql: string, ...params: SqliteValue[]): Promise<number> {
    return this.send("runCounted", sql, params);
  }

  get<T extends object>(sql: string, ...params: SqliteValue[]): Promise<T | undefined> {
    return this.send("get", sql, params);
  }

  all<T extends object>(sql: string, ...params: SqliteValue[]): Promise<T[]> {
    return this.send("all", sql, params);
  }

  transaction<T>(callback: (transaction: SqliteExecutor) => Promise<T>): Promise<T> {
    return this.access.runExclusive(async () => {
      const thread = await this.live();
      this.openedReady = true;
      await thread.request(this.dbId, "exec", { sql: "BEGIN IMMEDIATE" });
      const scope = { active: true };
      try {
        const result = await callback(new BunSqliteThreadTransaction(thread, this.dbId, scope));
        scope.active = false;
        await thread.request(this.dbId, "exec", { sql: "COMMIT" });
        return result;
      } catch (error) {
        scope.active = false;
        if (!thread.alive) {
          this.openedReady = false;
          throw error;
        }
        try {
          await thread.request(this.dbId, "exec", { sql: "ROLLBACK" });
        } catch (rollbackError) {
          throw new AggregateError([error, rollbackError], "SQLite transaction failed and rollback failed");
        }
        throw error;
      }
    });
  }

  close(): Promise<void> {
    return this.access.runExclusive(async () => {
      if (this.closed) return;
      this.closed = true;
      this.openedReady = false;
      const thread = this.thread;
      const checkpoints = this.walCheckpoints;
      this.thread = undefined;
      this.opened = undefined;
      this.walCheckpoints = undefined;
      if (checkpoints) {
        await (checkpoints.releaseAndWait ? checkpoints.releaseAndWait() : Promise.resolve(checkpoints.release()));
      }
      if (!thread?.alive) return;
      try {
        await thread.request(this.dbId, "close");
      } finally {
        thread.detach(this.dbId);
      }
    });
  }
}

async function openInThread(path: string): Promise<BunSqliteDatabase> {
  const database = new Database(path, { create: true, strict: true });
  const adapter = new BunSqliteDatabase(database);
  try {
    await adapter.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`);
    await adapter.exec("PRAGMA journal_mode = WAL");
    await adapter.exec("PRAGMA synchronous = NORMAL");
    await adapter.exec(`PRAGMA wal_autocheckpoint = ${WAL_AUTO_CHECKPOINT_PAGES}`);
    return adapter;
  } catch (error) {
    await adapter.close().catch(ignore);
    throw error;
  }
}

export async function openBunSqliteDatabase(path: string): Promise<SqliteDatabase> {
  if (path === ":memory:") return openInThread(path);
  await mkdir(dirname(path), { recursive: true });
  const adapter = new BunSqliteThreadDatabase(path);
  try {
    await adapter.open();
    return adapter;
  } catch (error) {
    await adapter.close().catch(ignore);
    const lane = sqliteLane ? "engine sqlite lane" : "database worker";
    console.error(`[bun-sqlite] ${path}: the ${lane} failed to open (${error instanceof Error ? error.message : String(error)}); SQLite now runs on the calling thread`);
    return openInThread(path);
  }
}

export async function openBunSqliteStorage(path: string): Promise<SqliteStorage> {
  if (path !== ":memory:") await mkdir(dirname(path), { recursive: true });
  const release = path === ":memory:" ? ignore : await takeWriterLock(path);
  try {
    await snapshotBeforePiUpgrade(path);
    if ((await stepBackPiSchema(path)) === "stepped-back") console.warn(`[pi] ${path}: stepped back from pi-durable 1.8's storage`);
    const database = await openBunSqliteDatabase(path);
    const close = database.close.bind(database);
    database.close = () => close().finally(release);
    return await SqliteStorage.open(database);
  } catch (error) {
    release();
    throw error;
  }
}
