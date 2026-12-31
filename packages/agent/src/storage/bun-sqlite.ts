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
import { statSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import { Worker } from "node:worker_threads";
import type { Context } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord/json";
import {
  StorageRequestError,
  type CommitResult,
  type ConversationId,
  type ConversationQuery,
  type ConversationRecord,
  type Cursor,
  type DocumentAddress,
  type DocumentId,
  type DocumentPoint,
  type DocumentQuery,
  type DocumentRecord,
  type EntryId,
  type EntryQuery,
  type EntryRecord,
  type Id,
  type Page,
  type Seq,
  type Storage,
  type StorageWrite,
  type StoredDocument,
  type SubmissionId,
  type SubmissionQuery,
  type SubmissionRecord,
  type TaskId,
  type TaskQuery,
  type TaskRecord,
} from "@earendil-works/pi-durable";
import type { SqliteDatabase, SqliteExecutor, SqliteValue } from "@earendil-works/pi-durable/storage/sqlite";
import { CURRENT_SQLITE_SCHEMA_VERSION, SqliteStorage } from "@earendil-works/pi-durable/storage/sqlite";
import { checkpointWalOffThread, type WalCheckpoints } from "@stella/node-shared/storage/wal-checkpoints.js";
import { stepBackPiSchema } from "./pi-snapshot.ts";
import { checkedOutReadsEntryImages, guardStorage, probationForOpen, restoreReadableStore, runningCommit, snapshotBeforeRaise, stepBackOnClose, storeCaps } from "./format-guard.ts";
import { takeWriterLock } from "./writer-lock.ts";
import { ENTRY_IMAGES_SOURCE, entryImagesOver, readsEntryImages, writesEntryImages, type EntryImages } from "@stella/node-shared/storage/entry-images.js";
import { tryImageWriter } from "@stella/node-shared/storage-formats/step-back.js";
import { compactInBackground, removeLeftover, takeCompacted } from "./store-compact.ts";

const WAL_AUTO_CHECKPOINT_PAGES = 1_000;
const JOURNAL_SIZE_LIMIT_BYTES = 64 * 1024 * 1024;
const PAGE_CACHE_KIB = -8_192;
const BUSY_TIMEOUT_MS = 5_000;
const MAX_POOL_WORKERS = 4;
/** Older entries are packed in short transactions with a rest several times as long, so a commit never waits long. */
const PACK_FIRST_MS = 30_000;
const PACK_ROUND_MS = 25;
const PACK_REST_FACTOR = 5;
const PACK_REST_MIN_MS = 100;
/** Past this the log waits for its checkpoints (a slow disk, a long reader) before more is packed. */
const PACK_WAL_BYTES = 64 * 1024 * 1024;
const PACK_WAL_REST_MS = 5_000;
const PACK_WAL_REST_MAX_MS = 10 * 60_000;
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
  readonly maxBoundParameters = 4096;
  constructor(
    protected readonly database: Database,
    protected readonly statements: Map<string, Statement>,
    protected readonly images?: EntryImages,
  ) {}

  protected abstract runOperation<T>(operation: () => T): Promise<Awaited<T>>;

  exec(sql: string): Promise<void> {
    return this.runOperation(() => {
      this.database.run(sql);
    });
  }

  run(sql: string, ...params: SqliteValue[]): Promise<void> {
    return this.runOperation(() => {
      this.statement(sql).run(...bindings(this.images?.params(sql, params) ?? params));
    });
  }

  runCounted(sql: string, ...params: SqliteValue[]): Promise<number> {
    return this.runOperation(() => Number(this.statement(sql).run(...bindings(params)).changes));
  }

  get<T extends object>(sql: string, ...params: SqliteValue[]): Promise<T | undefined> {
    return this.runOperation(() => {
      const query = () => (this.statement(sql).get(...bindings(params)) ?? undefined) as T | undefined;
      return this.images ? this.images.read(sql, query) : query();
    });
  }

  all<T extends object>(sql: string, ...params: SqliteValue[]): Promise<T[]> {
    return this.runOperation(() => {
      const query = () => this.statement(sql).all(...bindings(params)) as T[];
      return this.images ? this.images.read(sql, query) : query();
    });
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
    images?: EntryImages,
  ) {
    super(database, statements, images);
  }

  protected async runOperation<T>(operation: () => T): Promise<Awaited<T>> {
    if (!this.scope.active) throw new Error("SQLite transaction handle is no longer active");
    return (await operation()) as Awaited<T>;
  }
}

export class BunSqliteDatabase extends BunSqliteExecutor implements SqliteDatabase {
  private readonly access = new SerialQueue();
  private closed = false;

  constructor(database: Database, images?: EntryImages) {
    super(database, new Map(), images);
  }

  protected runOperation<T>(operation: () => T): Promise<Awaited<T>> {
    return this.access.run(operation);
  }

  transaction<T>(callback: (transaction: SqliteExecutor) => Promise<T>): Promise<T> {
    return this.access.runAsync(async () => {
      this.database.run("BEGIN IMMEDIATE");
      const scope = { active: true };
      try {
        const result = await callback(new BunSqliteTransaction(this.database, this.statements, scope, this.images));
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

type ThreadOp =
  | "open"
  | "exec"
  | "run"
  | "runCounted"
  | "get"
  | "all"
  | "close"
  | "storage.open"
  | "storage.commit"
  | "storage.conversation"
  | "storage.scanConversations"
  | "storage.entry"
  | "storage.findLatestHeadMarker"
  | "storage.scanEntries"
  | "storage.task"
  | "storage.scanTasks"
  | "storage.submission"
  | "storage.scanSubmissions"
  | "storage.submissionByRequest"
  | "storage.findDocument"
  | "storage.document"
  | "storage.scanDocuments"
  | "storage.packOlder"
  | "storage.close";

type ThreadRequest = {
  id: number;
  dbId: number;
  op: ThreadOp;
  path?: string;
  autoCheckpointPages?: number;
  sql?: string;
  params?: SqliteValue[];
  payload?: unknown;
};

type ThreadError = {
  name?: string;
  message: string;
  code?: unknown;
  errno?: unknown;
  isStorageRequestError?: boolean;
};

type ThreadReply = { id: number; value?: unknown; error?: ThreadError };

const resolveSqliteStorageUrl = (): string | undefined => {
  try {
    return import.meta.resolve("@earendil-works/pi-durable/storage/sqlite");
  } catch {
    return undefined;
  }
};

const THREAD_SOURCE = `${ENTRY_IMAGES_SOURCE}
const { parentPort, workerData } = require("node:worker_threads");
const { Database } = require("bun:sqlite");
const { busyTimeoutMs, autoCheckpointPages, journalSizeLimitBytes, pageCacheKiB, cacheSize, sqliteStorageUrl } = workerData;
const databases = new Map();
let sqliteStorageModulePromise;
const loadSqliteStorage = () => {
  if (!sqliteStorageModulePromise) {
    if (!sqliteStorageUrl) return Promise.reject(new Error("SqliteStorage module URL is unavailable"));
    sqliteStorageModulePromise = import(sqliteStorageUrl);
  }
  return sqliteStorageModulePromise;
};
const serializeError = (error) => {
  if (error && typeof error === "object") {
    return {
      name: error.name,
      message: String(error.message ?? error),
      code: error.code,
      errno: error.errno,
      isStorageRequestError: error.name === "StorageRequestError",
    };
  }
  return { message: String(error) };
};
const statement = (entry, sql) => {
  const statements = entry.statements;
  let found = statements.get(sql);
  if (found === undefined) {
    found = entry.db.prepare(sql);
    statements.set(sql, found);
  } else if (statements.size >= cacheSize) {
    statements.delete(sql);
    statements.set(sql, found);
  }
  while (statements.size > cacheSize) {
    const oldest = statements.keys().next().value;
    if (oldest === undefined) break;
    statements.get(oldest).finalize();
    statements.delete(oldest);
  }
  return found;
};
const openDatabase = (filePath, autoCheckpoint) => {
  const db = new Database(filePath, { create: true, strict: true });
  try {
    db.run("PRAGMA busy_timeout = " + busyTimeoutMs);
    db.run("PRAGMA journal_mode = WAL");
    db.run("PRAGMA synchronous = NORMAL");
    db.run("PRAGMA wal_autocheckpoint = " + (autoCheckpoint ?? autoCheckpointPages));
    db.run("PRAGMA journal_size_limit = " + journalSizeLimitBytes);
    db.run("PRAGMA cache_size = " + pageCacheKiB);
  } catch (error) {
    db.close();
    throw error;
  }
  return db;
};
const closeEntry = (dbId) => {
  const entry = databases.get(dbId);
  if (!entry) return;
  databases.delete(dbId);
  entry.closed = true;
  for (const found of entry.statements.values()) found.finalize();
  entry.statements.clear();
  try {
    entry.db.run("PRAGMA wal_checkpoint(TRUNCATE)");
  } finally {
    entry.db.close();
  }
};
class WorkerSerialQueue {
  constructor() {
    this.tail = Promise.resolve();
    this.pending = 0;
  }
  run(op) {
    if (this.pending > 0) return this.enqueue(op);
    try {
      return Promise.resolve(op());
    } catch (error) {
      return Promise.reject(error);
    }
  }
  runAsync(op) {
    if (this.pending > 0) return this.enqueue(op);
    this.pending++;
    let release;
    const barrier = new Promise((r) => { release = r; });
    this.tail = barrier;
    let started;
    try {
      started = op();
    } catch (error) {
      started = Promise.reject(error);
    }
    return started.finally(() => {
      this.pending--;
      release();
    });
  }
  enqueue(op) {
    this.pending++;
    const settled = this.tail.then(op).finally(() => { this.pending--; });
    this.tail = settled.then(() => {}, () => {});
    return settled;
  }
}
const imagesOf = (entry) => entryImages.over({
  run: (sql, params) => { statement(entry, sql).run(...params); },
  get: (sql, params) => statement(entry, sql).get(...params) ?? undefined,
  all: (sql, params) => statement(entry, sql).all(...params),
});
const makeInWorkerDb = (entry, dbId) => {
  const access = new WorkerSerialQueue();
  const makeTx = (scope) => ({
    maxBoundParameters: 4096,
    exec: (sql) => {
      if (!scope.active) return Promise.reject(new Error("SQLite transaction handle is no longer active"));
      entry.db.run(sql);
      return Promise.resolve();
    },
    run: (sql, ...params) => {
      if (!scope.active) return Promise.reject(new Error("SQLite transaction handle is no longer active"));
      statement(entry, sql).run(...entry.images.params(sql, params));
      return Promise.resolve();
    },
    runCounted: (sql, ...params) => {
      if (!scope.active) return Promise.reject(new Error("SQLite transaction handle is no longer active"));
      return Promise.resolve(Number(statement(entry, sql).run(...params).changes));
    },
    get: (sql, ...params) => {
      if (!scope.active) return Promise.reject(new Error("SQLite transaction handle is no longer active"));
      return Promise.resolve(entry.images.read(sql, () => statement(entry, sql).get(...params) ?? undefined));
    },
    all: (sql, ...params) => {
      if (!scope.active) return Promise.reject(new Error("SQLite transaction handle is no longer active"));
      return Promise.resolve(entry.images.read(sql, () => statement(entry, sql).all(...params)));
    },
  });
  return {
    exec: (sql) => access.run(() => { entry.db.run(sql); }),
    run: (sql, ...params) => access.run(() => { statement(entry, sql).run(...entry.images.params(sql, params)); }),
    runCounted: (sql, ...params) => access.run(() => Number(statement(entry, sql).run(...params).changes)),
    get: (sql, ...params) => access.run(() => entry.images.read(sql, () => statement(entry, sql).get(...params) ?? undefined)),
    all: (sql, ...params) => access.run(() => entry.images.read(sql, () => statement(entry, sql).all(...params))),
    transaction: (callback) => access.runAsync(async () => {
      entry.db.run("BEGIN IMMEDIATE");
      const scope = { active: true };
      try {
        const result = await callback(makeTx(scope));
        scope.active = false;
        entry.db.run("COMMIT");
        return result;
      } catch (error) {
        scope.active = false;
        try {
          entry.db.run("ROLLBACK");
        } catch (rollbackError) {
          throw new AggregateError([error, rollbackError], "SQLite transaction failed and rollback failed");
        }
        throw error;
      }
    }),
    close: () => access.run(() => { closeEntry(dbId); }),
  };
};
const answerSync = (request) => {
  const params = request.params || [];
  if (request.op === "open") {
    closeEntry(request.dbId);
    const db = openDatabase(request.path, request.autoCheckpointPages);
    databases.set(request.dbId, { db, statements: new Map(), closed: false });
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
const answerStorage = async (request) => {
  const p = request.payload;
  if (request.op === "storage.open") {
    closeEntry(request.dbId);
    const { SqliteStorage, CURRENT_SQLITE_SCHEMA_VERSION } = await loadSqliteStorage();
    const db = openDatabase(request.path, request.autoCheckpointPages);
    const entry = { db, statements: new Map(), closed: false, storage: undefined, images: undefined, facade: undefined };
    entry.images = imagesOf(entry);
    entry.facade = makeInWorkerDb(entry, request.dbId);
    databases.set(request.dbId, entry);
    try {
      const storage = await SqliteStorage.open(entry.facade);
      if (p && p.packImages) await entry.facade.transaction(async () => entry.images.start());
      const userVersion = db.query("PRAGMA user_version").get()?.user_version;
      if (userVersion !== CURRENT_SQLITE_SCHEMA_VERSION) {
        db.run("PRAGMA user_version = " + CURRENT_SQLITE_SCHEMA_VERSION);
      }
      entry.storage = storage;
      return { nextId: storage.nextId };
    } catch (error) {
      closeEntry(request.dbId);
      throw error;
    }
  }
  if (request.op === "storage.close") {
    const entry = databases.get(request.dbId);
    if (!entry) return undefined;
    if (entry.storage) {
      await entry.storage.close();
    } else {
      closeEntry(request.dbId);
    }
    return undefined;
  }
  const entry = databases.get(request.dbId);
  if (!entry || !entry.storage) throw new Error("SqliteStorage is closed");
  const storage = entry.storage;
  switch (request.op) {
    case "storage.packOlder":
      return entry.facade.transaction(async () => {
        // A packed entry leaves its old pages empty until the file is compacted: an erase later on couldn't find it there.
        const before = Object.values(entry.db.query("PRAGMA secure_delete").get())[0];
        entry.db.run("PRAGMA secure_delete = ON");
        try {
          return entry.images.packOlder(p.budgetMs);
        } finally {
          entry.db.run("PRAGMA secure_delete = " + (before === 2 ? "FAST" : before));
        }
      });
    case "storage.commit": {
      if (typeof p.candidateNextId === "number" && p.candidateNextId > storage.nextId) {
        storage.nextId = p.candidateNextId;
      }
      const seqs = [];
      const result = await storage.commit(p.batches, (index, seq) => {
        seqs[index] = seq;
      });
      return result.kind === "stored"
        ? { kind: "stored", stored: result.stored, seqs, nextId: storage.nextId }
        : { kind: "refused", stored: result.stored, seqs, nextId: storage.nextId, refused: serializeError(result.refused) };
    }
    case "storage.conversation":
      return storage.conversation(p.id);
    case "storage.scanConversations":
      return storage.scanConversations(p.query, p.limit, p.cursor);
    case "storage.entry":
      return p.hasContext
        ? storage.entry(p.a, p.b, {})
        : storage.entry(p.a, {});
    case "storage.findLatestHeadMarker":
      return storage.findLatestHeadMarker(p.conversationId, p.atOrBeforeEntryId);
    case "storage.scanEntries":
      return storage.scanEntries(p.query, p.limit, p.cursor);
    case "storage.task":
      return storage.task(p.id);
    case "storage.scanTasks":
      return storage.scanTasks(p.query, p.limit, p.cursor);
    case "storage.submission":
      return storage.submission(p.id);
    case "storage.scanSubmissions":
      return storage.scanSubmissions(p.query, p.limit, p.cursor);
    case "storage.submissionByRequest":
      return storage.submissionByRequest(p.conversationId, p.requestId);
    case "storage.findDocument":
      return storage.findDocument(p.address, p.at);
    case "storage.document":
      return storage.document(p.id, p.at);
    case "storage.scanDocuments":
      return storage.scanDocuments(p.query, p.limit, p.cursor);
  }
  throw new Error("Unknown storage request " + request.op);
};
parentPort.on("message", (request) => {
  if (request.op.startsWith("storage.")) {
    answerStorage(request).then(
      (value) => parentPort.postMessage({ id: request.id, value }),
      (error) => parentPort.postMessage({ id: request.id, error: serializeError(error) }),
    );
    return;
  }
  let reply;
  try {
    reply = { id: request.id, value: answerSync(request) };
  } catch (error) {
    reply = { id: request.id, error: serializeError(error) };
  }
  parentPort.postMessage(reply);
});
`;

const threadError = (error: ThreadError): Error => {
  if (error.isStorageRequestError || error.name === "StorageRequestError") {
    return new StorageRequestError(error.message);
  }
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
type DatabaseThreadConfig = {
  busyTimeoutMs: number;
  autoCheckpointPages: number;
  journalSizeLimitBytes: number;
  pageCacheKiB: number;
  cacheSize: number;
  sqliteStorageUrl?: string | undefined;
};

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
      sqliteStorageUrl: resolveSqliteStorageUrl(),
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
    options?: { path?: string; autoCheckpointPages?: number; sql?: string; params?: SqliteValue[]; payload?: unknown },
  ): Promise<T> {
    if (this.stopped) return Promise.reject(this.stopped);
    if (this.lane !== null && sqliteLane) {
      // The engine's lane runs plain statements only; SqliteStorage itself lives in the Bun worker thread.
      if (op.startsWith("storage.")) return Promise.reject(new Error(`The engine's SQLite lane can't run ${op}; SqliteStorage needs the Bun host`));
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
    if (options?.payload !== undefined) message.payload = options.payload;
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

async function openInThread(path: string, images = false): Promise<BunSqliteDatabase> {
  const database = new Database(path, { create: true, strict: true });
  const adapter = new BunSqliteDatabase(database, images ? entryImagesOver(database) : undefined);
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

type WorkerCommitReply =
  | { kind: "stored"; stored: number; seqs: Seq[]; nextId: number }
  | { kind: "refused"; stored: number; seqs: Seq[]; nextId: number; refused: ThreadError };

class BunSqliteThreadStorage implements Storage {
  private readonly access = new PipelinedQueue();
  private readonly dbId = nextDbId++;
  private thread: DatabaseWorker | undefined;
  private walCheckpoints: WalCheckpoints | undefined;
  private nextId = 1;
  private closed = false;
  private closing: Promise<void> | undefined;
  private admittedReads = 0;
  private readsDrained: (() => void) | undefined;

  private constructor(
    private readonly path: string,
    private readonly releaseLock: () => void,
    private readonly packImages: boolean,
  ) {}

  static async open(path: string, releaseLock: () => void, packImages: boolean): Promise<BunSqliteThreadStorage> {
    const storage = new BunSqliteThreadStorage(path, releaseLock, packImages);
    await storage.initialize();
    return storage;
  }

  private async initialize(): Promise<void> {
    const thread = acquirePoolWorker(this.dbId, (stopped) => {
      if (this.thread !== stopped) return;
      this.thread = undefined;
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
    try {
      const opened = await thread.request<{ nextId: number }>(this.dbId, "storage.open", {
        path: this.path,
        autoCheckpointPages: initialAutoCheckpoint,
        payload: { packImages: this.packImages },
      });
      this.nextId = opened.nextId;
      if (this.packImages) this.packLater(PACK_FIRST_MS);
    } catch (error) {
      this.thread = undefined;
      checkpoints.release();
      this.walCheckpoints = undefined;
      thread.detach(this.dbId);
      throw error;
    }
  }

  /** Packs older entries round by round, then has the file rebuilt without the room they left. */
  private packLater(delayMs: number): void {
    this.packTimer = setTimeout(() => {
      // The log keeps its size once written back, and grows only while the next write can't start it over.
      const wal = statSync(`${this.path}-wal`, { throwIfNoEntry: false })?.size ?? 0;
      const grew = wal > PACK_WAL_BYTES && wal > this.packWal;
      this.packWal = wal;
      this.packWaits = grew ? this.packWaits + 1 : 0;
      if (grew) return this.packLater(Math.min(PACK_WAL_REST_MS * 2 ** (this.packWaits - 1), PACK_WAL_REST_MAX_MS));
      const startedAt = performance.now();
      this.access
        .runExclusive(() => this.liveThread().request<boolean>(this.dbId, "storage.packOlder", { payload: { budgetMs: PACK_ROUND_MS } }))
        .then((done) => {
          if (this.closed) return;
          if (!done) this.packLater(Math.max(PACK_REST_MIN_MS, (performance.now() - startedAt) * PACK_REST_FACTOR));
          else this.compacting = compactInBackground(this.path);
        })
        .catch((error) => {
          if (!this.closed) console.warn(`[storage] ${this.path}: packing older images stopped until the next start: ${String(error)}`);
        });
    }, delayMs);
    this.packTimer.unref();
  }

  private packTimer: ReturnType<typeof setTimeout> | undefined;
  private packWal = 0;
  private packWaits = 0;
  private compacting: { stop(): void } | undefined;

  private assertOpen(): void {
    if (this.closed) throw new Error("SqliteStorage is closed");
  }

  private liveThread(): DatabaseWorker {
    this.assertOpen();
    if (!this.thread?.alive) throw new Error("SqliteStorage is closed");
    return this.thread;
  }

  private async admitRead<T>(op: ThreadOp, payload: unknown): Promise<T> {
    this.assertOpen();
    this.admittedReads++;
    try {
      return await this.access.runSingle(() => {
        const thread = this.liveThread();
        return thread.request<T>(this.dbId, op, { payload });
      });
    } finally {
      if (--this.admittedReads === 0) this.readsDrained?.();
    }
  }

  async commit(
    batches: readonly (readonly StorageWrite[])[],
    receive: (index: number, seq: Seq) => void,
    _context: Context,
  ): Promise<CommitResult> {
    this.assertOpen();
    const reply = await this.access.runExclusive(() => {
      const thread = this.liveThread();
      return thread.request<WorkerCommitReply>(this.dbId, "storage.commit", {
        payload: { batches, candidateNextId: this.nextId },
      });
    });
    this.nextId = Math.max(this.nextId, reply.nextId);
    for (let i = 0; i < reply.seqs.length; i++) {
      receive(i, reply.seqs[i]!);
    }
    return reply.kind === "stored"
      ? { kind: "stored", stored: reply.stored }
      : { kind: "refused", stored: reply.stored, refused: threadError(reply.refused) };
  }

  mintIdSync<I extends Id<string>>(): I {
    this.assertOpen();
    if (!Number.isSafeInteger(this.nextId)) throw new Error("ID space is exhausted");
    return this.nextId++ as unknown as I;
  }

  mintId<I extends Id<string>>(): Promise<I> {
    try {
      return Promise.resolve(this.mintIdSync<I>());
    } catch (error) {
      return Promise.reject(error);
    }
  }

  conversation(id: ConversationId, _context: Context): Promise<ConversationRecord | undefined> {
    return this.admitRead("storage.conversation", { id });
  }

  scanConversations(query: ConversationQuery, limit: number, cursor: Cursor | undefined, _context: Context): Promise<Page<ConversationRecord, Cursor>> {
    return this.admitRead("storage.scanConversations", { query, limit, cursor });
  }

  entry(id: EntryId, context: Context): Promise<{ entry: EntryRecord; commitSeq: Seq } | undefined>;
  entry(conversationId: ConversationId, id: EntryId, context: Context): Promise<{ entry: EntryRecord; commitSeq: Seq } | undefined>;
  entry(
    idOrConversationId: EntryId | ConversationId,
    idOrContext: EntryId | Context,
    context?: Context,
  ): Promise<{ entry: EntryRecord; commitSeq: Seq } | undefined> {
    const hasContext = context !== undefined;
    return this.admitRead("storage.entry", {
      a: idOrConversationId,
      b: hasContext ? idOrContext : undefined,
      hasContext,
    });
  }

  findLatestHeadMarker(
    conversationId: ConversationId,
    atOrBeforeEntryId: EntryId | undefined,
    _context: Context,
  ): Promise<(EntryRecord & { readonly head: EntryId }) | undefined> {
    return this.admitRead("storage.findLatestHeadMarker", { conversationId, atOrBeforeEntryId });
  }

  scanEntries(query: EntryQuery, limit: number, cursor: Cursor | undefined, _context: Context): Promise<Page<EntryRecord, Cursor>> {
    return this.admitRead("storage.scanEntries", { query, limit, cursor });
  }

  task(id: TaskId, _context: Context): Promise<TaskRecord<JsonValue, JsonValue, JsonValue> | undefined> {
    return this.admitRead("storage.task", { id });
  }

  scanTasks(query: TaskQuery, limit: number, cursor: Cursor | undefined, _context: Context): Promise<Page<TaskRecord<JsonValue, JsonValue, JsonValue>, Cursor>> {
    return this.admitRead("storage.scanTasks", { query, limit, cursor });
  }

  submission(id: SubmissionId, _context: Context): Promise<SubmissionRecord | undefined> {
    return this.admitRead("storage.submission", { id });
  }

  scanSubmissions(query: SubmissionQuery, limit: number, cursor: Cursor | undefined, _context: Context): Promise<Page<SubmissionRecord, Cursor>> {
    return this.admitRead("storage.scanSubmissions", { query, limit, cursor });
  }

  submissionByRequest(conversationId: ConversationId, requestId: string, _context: Context): Promise<SubmissionRecord | undefined> {
    return this.admitRead("storage.submissionByRequest", { conversationId, requestId });
  }

  findDocument(address: DocumentAddress, at: DocumentPoint, _context: Context): Promise<DocumentRecord | undefined> {
    return this.admitRead("storage.findDocument", { address, at });
  }

  document(id: DocumentId, at: DocumentPoint, _context: Context): Promise<StoredDocument | undefined> {
    return this.admitRead("storage.document", { id, at });
  }

  scanDocuments(query: DocumentQuery, limit: number, cursor: Cursor | undefined, _context: Context): Promise<Page<DocumentRecord, Cursor>> {
    return this.admitRead("storage.scanDocuments", { query, limit, cursor });
  }

  close(_context: Context): Promise<void> {
    if (this.closing === undefined) {
      this.closed = true;
      clearTimeout(this.packTimer);
      this.compacting?.stop();
      this.closing = this.closeStorage();
    }
    return this.closing;
  }

  private async closeStorage(): Promise<void> {
    try {
      if (this.admittedReads > 0) {
        await new Promise<void>((resolve) => {
          this.readsDrained = resolve;
        });
      }
      await this.access.runExclusive(async () => {
        const thread = this.thread;
        const checkpoints = this.walCheckpoints;
        this.thread = undefined;
        this.walCheckpoints = undefined;
        if (checkpoints) {
          await (checkpoints.releaseAndWait ? checkpoints.releaseAndWait() : Promise.resolve(checkpoints.release()));
        }
        if (!thread?.alive) return;
        try {
          await thread.request(this.dbId, "storage.close");
        } finally {
          thread.detach(this.dbId);
        }
      });
    } finally {
      this.releaseLock();
    }
  }
}

export async function openBunSqliteStorage(path: string): Promise<Storage> {
  if (path === ":memory:") {
    const database = await openInThread(path);
    return await SqliteStorage.open(database);
  }
  await mkdir(dirname(path), { recursive: true });
  const release = await takeWriterLock(path);
  try {
    if ((await stepBackPiSchema(path)) === "stepped-back") console.warn(`[pi] ${path}: stepped back from a newer pi-durable's storage`);
    await restoreReadableStore(path).catch((error) => console.warn(`[storage-formats] ${path}: restore check failed: ${String(error)}`));
    const probation = await probationForOpen();
    const caps = storeCaps(probation);
    await snapshotBeforeRaise(path, caps.documents).catch((error) => console.warn(`[storage-formats] ${path}: snapshot failed: ${String(error)}`));
    await takeCompacted(path).catch((error) => console.warn(`[storage] ${path}: the compacted copy was not taken: ${String(error)}`));
    const running = await runningCommit();
    using writer = writesEntryImages() && readsEntryImages(probation.reader) ? tryImageWriter(path) : undefined;
    const packImages = !!writer && (await checkedOutReadsEntryImages());
    try {
      const opened = await BunSqliteThreadStorage.open(path, release, packImages);
      removeLeftover(path);
      return stepBackOnClose(guardStorage(opened, caps.documents, caps.tasks), path, running);
    } catch (error) {
      console.error(`[bun-sqlite] ${path}: the storage thread failed to open (${error instanceof Error ? error.message : String(error)}); SQLite now runs on the calling thread`);
      const database = await openInThread(path, true);
      const close = database.close.bind(database);
      database.close = () => close().finally(release);
      const storage = await SqliteStorage.open(database);
      const row = await database.get<{ user_version?: number }>("PRAGMA user_version");
      if (row?.user_version !== CURRENT_SQLITE_SCHEMA_VERSION) {
        await database.exec(`PRAGMA user_version = ${CURRENT_SQLITE_SCHEMA_VERSION}`);
      }
      return stepBackOnClose(guardStorage(storage, caps.documents, caps.tasks), path, running);
    }
  } catch (error) {
    release();
    throw error;
  }
}
