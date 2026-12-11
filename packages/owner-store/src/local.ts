// A computer's own owner store, for when no one is signed in: the same domains the account's cloud
// store runs (`CoreDomain`s), on the computer's SQLite, answering the same backend API. Its own UI,
// its runtime and the devices paired to it all read and write these rows, so what the computer
// shows and what its devices see are one source. A call or view only the cloud serves answers
// FORBIDDEN with reason `needs_account`.
import type { BackendError, RpcResponse } from "@stella/contracts/backend/protocol";
import { NEEDS_ACCOUNT } from "@stella/contracts/backend/protocol";
import type { CallName, ViewName } from "@stella/contracts/backend/api";
import type { CoreCallDef, CoreDomain, CoreViewDef, OwnerCaller, OwnerCoreContext, OwnerCoreViewContext, OwnerDb, OwnerJobs, SqlValue } from "./core.js";
import { RpcError, toBackendError, unknownOperation } from "./errors.js";
import { RATE_LIMIT_MIGRATION } from "./rate-limit.js";

/** The SQLite both bun:sqlite's Database and node:sqlite's DatabaseSync are. */
export type LocalSqlite = {
  exec(sql: string): unknown;
  prepare(sql: string): {
    all(...params: SqlValue[]): unknown[];
    run(...params: SqlValue[]): unknown;
    /** bun:sqlite's; node:sqlite has none (its statements end with the database). */
    finalize?(): void;
  };
  close(): void;
};

export const LOCAL_OWNER_ID = "local";

const LOCAL_CALLER: OwnerCaller = {
  ownerId: LOCAL_OWNER_ID,
  subject: LOCAL_OWNER_ID,
  sessionId: LOCAL_OWNER_ID,
  expiresAtMs: Number.MAX_SAFE_INTEGER,
};

const DEFAULT_MAX_BODY_BYTES = 256 * 1024;
const STATEMENT_CACHE_MAX = 512;
const CLOCK_VIEW_REFRESH_MS = 30_000;
const BUSY_TIMEOUT_MS = 5_000;
const MIGRATE_BUSY_ATTEMPTS = 3;

const isBusy = (error: unknown): boolean => {
  const code = (error as { code?: unknown } | null)?.code;
  const text = typeof code === "string" ? code : error instanceof Error ? error.message : "";
  return /SQLITE_BUSY|database is locked/i.test(text);
};

export const needsAccount = (what: string): BackendError => ({
  code: "FORBIDDEN",
  message: `${what} needs a Stella account.`,
  retryable: false,
  reason: NEEDS_ACCOUNT,
});

const IDENTIFIER = /[A-Za-z_][A-Za-z0-9_]*/g;
const WRITE_TARGET =
  /\b(?:INSERT(?:\s+OR\s+[A-Za-z]+)?\s+INTO|REPLACE\s+INTO|UPDATE(?:\s+OR\s+[A-Za-z]+)?|DELETE\s+FROM)\s+["`[]?([A-Za-z_][A-Za-z0-9_]*)/gi;
const SCHEMA_CHANGE = /^\s*(?:CREATE|DROP|ALTER)\b/i;

/** The tables a statement writes; null when it may change the schema (every view reads again). */
const writeTargets = (query: string): string[] | null => {
  if (SCHEMA_CHANGE.test(query)) return null;
  const tables = new Set<string>();
  for (const match of query.matchAll(WRITE_TARGET)) {
    const name = match[1]!.toLowerCase();
    if (name !== "set") tables.add(name);
  }
  return tables.size > 0 ? [...tables] : null;
};

/** The frames a live view sends, as the cloud's live socket does. */
export type LocalLiveFrame = { t: "value"; value: unknown } | { t: "error"; error: BackendError };

type Watch = {
  view: string;
  argsJson: string;
  send: (frame: LocalLiveFrame) => void;
  tables: Set<string> | null;
  clock: boolean;
  at: number;
  last: string | null;
};

export type LocalOwnerStoreOptions = {
  db: LocalSqlite;
  domains: CoreDomain[];
  log?: (event: string, fields: Record<string, unknown>) => void;
};

export class LocalOwnerStore {
  private readonly sql: LocalSqlite;
  private readonly calls = new Map<string, CoreCallDef<CallName>>();
  private readonly views = new Map<string, CoreViewDef<ViewName>>();
  private readonly internals = new Map<string, NonNullable<CoreDomain["internal"]>[string]>();
  private readonly statements = new Map<string, ReturnType<LocalSqlite["prepare"]>>();
  private readonly memory = new Map<string, unknown>();
  private readonly watches = new Set<Watch>();
  private readonly log: NonNullable<LocalOwnerStoreOptions["log"]>;
  private knownTables: Set<string> | null = null;
  private dirtyTables: Set<string> | null = new Set();
  private dirty = false;
  private flushQueued = false;
  private clockTimer: ReturnType<typeof setInterval> | null = null;
  private depth = 0;
  private closed = false;

  constructor(options: LocalOwnerStoreOptions) {
    this.sql = options.db;
    this.log = options.log ?? ((event, fields) => console.error(`[local-owner] ${event}`, fields));
    for (const domain of options.domains) {
      for (const [name, def] of Object.entries(domain.calls ?? {})) if (def) this.calls.set(name, def as CoreCallDef<CallName>);
      for (const [name, def] of Object.entries(domain.views ?? {})) if (def) this.views.set(name, def as CoreViewDef<ViewName>);
      for (const [name, def] of Object.entries(domain.internal ?? {})) this.internals.set(name, def);
    }
    // Another process can hold this file's writer lock (two copies of the app on one data folder):
    // a write waits for it a bounded while, then fails instead of hanging or failing at once.
    this.sql.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`);
    this.sql.exec("PRAGMA journal_mode = WAL");
    this.sql.exec("PRAGMA synchronous = NORMAL");
    this.migrate([{ name: "system", migrations: [RATE_LIMIT_MIGRATION] }, ...options.domains]);
  }

  /**
   * Applies each migration this file hasn't had, once, even with another process opening the same
   * file at the same moment: which migrations are applied is read again after the writer lock is
   * held, so a migration the other process applied while this one waited is skipped, not run twice.
   */
  private migrate(domains: CoreDomain[]): void {
    this.sql.exec("CREATE TABLE IF NOT EXISTS _owner_migrations (id TEXT PRIMARY KEY, applied_at INTEGER NOT NULL)");
    const appliedIds = () =>
      new Set((this.sql.prepare("SELECT id FROM _owner_migrations").all() as Array<{ id: string }>).map((row) => row.id));
    const pending = (applied: Set<string>) =>
      domains.flatMap((domain) => (domain.migrations ?? []).filter((migration) => !applied.has(migration.id)));
    // The unlocked read only says whether to take the lock; the decision is made under it.
    if (pending(appliedIds()).length === 0) return;
    for (let attempt = 1; ; attempt += 1) {
      try {
        this.transaction(() => {
          for (const migration of pending(appliedIds())) {
            for (const statement of migration.statements) this.sql.exec(statement);
            this.sql.prepare("INSERT INTO _owner_migrations (id, applied_at) VALUES (?, ?)").run(migration.id, Date.now());
          }
        });
        break;
      } catch (error) {
        // The other process held the lock past busy_timeout: a few more bounded waits, then give up.
        if (!isBusy(error) || attempt >= MIGRATE_BUSY_ATTEMPTS) throw error;
        this.log("migrate_busy", { attempt });
      }
    }
    this.knownTables = null;
  }

  private statement(query: string) {
    let prepared = this.statements.get(query);
    if (!prepared) {
      if (this.statements.size >= STATEMENT_CACHE_MAX) this.statements.clear();
      prepared = this.sql.prepare(query);
      this.statements.set(query, prepared);
    }
    return prepared;
  }

  private transaction<T>(fn: () => T): T {
    if (this.depth > 0) return fn();
    this.sql.exec("BEGIN IMMEDIATE");
    this.depth += 1;
    try {
      const value = fn();
      this.sql.exec("COMMIT");
      return value;
    } catch (error) {
      try {
        this.sql.exec("ROLLBACK");
      } catch {
        // No transaction left to end (SQLite ended it with the failure): the failure is what matters.
      }
      throw error;
    } finally {
      this.depth -= 1;
    }
  }

  private tables(): Set<string> {
    this.knownTables ??= new Set(
      (this.sql.prepare("SELECT name FROM sqlite_master WHERE type IN ('table', 'view')").all() as Array<{ name: string }>).map(
        (row) => row.name.toLowerCase(),
      ),
    );
    return this.knownTables;
  }

  private noteWrite(query: string): void {
    const targets = writeTargets(query);
    this.dirty = true;
    if (targets === null) {
      this.knownTables = null;
      this.statements.clear();
      this.dirtyTables = null;
    } else if (this.dirtyTables) {
      for (const table of targets) this.dirtyTables.add(table);
    }
    if (this.flushQueued) return;
    this.flushQueued = true;
    queueMicrotask(() => {
      this.flushQueued = false;
      this.flush();
    });
  }

  private reader(tables?: Set<string>): OwnerDb {
    const read = <T>(query: string, params: SqlValue[]): T[] => {
      if (tables) {
        const known = this.tables();
        for (const word of query.match(IDENTIFIER) ?? []) {
          const name = word.toLowerCase();
          if (known.has(name)) tables.add(name);
        }
      }
      return this.statement(query).all(...params) as T[];
    };
    return {
      all: <T extends Record<string, SqlValue>>(query: string, ...params: SqlValue[]) => read<T>(query, params),
      one: <T extends Record<string, SqlValue>>(query: string, ...params: SqlValue[]) => read<T>(query, params)[0] ?? null,
      run: (query: string, ...params: SqlValue[]) => {
        this.statement(query).run(...params);
        this.noteWrite(query);
      },
      transaction: <T>(fn: () => T): T => this.transaction(fn),
      memory: this.memory,
    };
  }

  private readonly jobs: OwnerJobs = {
    schedule: (kind) => {
      throw new RpcError("UNAVAILABLE", `This computer's own store runs no ${kind} jobs.`);
    },
    cancel: () => undefined,
    soon: () => undefined,
  };

  private context(now = Date.now()): OwnerCoreContext {
    return { ownerId: LOCAL_OWNER_ID, caller: LOCAL_CALLER, db: this.reader(), jobs: this.jobs, now };
  }

  /** Whether this store serves the call (anything else needs the account's cloud). */
  serves(name: string): boolean {
    return this.calls.has(name);
  }

  /** Runs one backend call, as `POST /api/rpc/<name>` does in the cloud. */
  async call(name: string, args: unknown, bodyBytes = 0): Promise<RpcResponse> {
    const def = this.calls.get(name);
    if (!def) return { ok: false, error: needsAccount(name) };
    try {
      if (bodyBytes > (def.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES)) throw new RpcError("BAD_REQUEST", "The request is too large.");
      const parsed = def.parse(args ?? {});
      const value = await def.handler(this.context(), parsed as never);
      return { ok: true, value: value ?? null };
    } catch (error) {
      if (!(error instanceof RpcError)) this.log("call_failed", { name, message: error instanceof Error ? error.message : String(error) });
      return { ok: false, error: toBackendError(error) };
    }
  }

  /** Runs an operation the computer itself makes (never a device's), as the cloud's internal calls. */
  async internal(name: string, args: unknown): Promise<unknown> {
    const def = this.internals.get(name);
    if (!def) throw unknownOperation(name);
    return await def(this.context(), args ?? {});
  }

  /** A live view: its value now and each time a write changes it; returns the release. */
  watch(view: string, args: unknown, send: (frame: LocalLiveFrame) => void): () => void {
    const watch: Watch = { view, argsJson: JSON.stringify(args ?? null), send, tables: null, clock: false, at: 0, last: null };
    this.watches.add(watch);
    this.evaluate(watch, Date.now());
    this.armClock();
    return () => {
      this.watches.delete(watch);
      this.armClock();
    };
  }

  /**
   * Ends the store: its live views stop (their owners subscribe again to whatever store follows)
   * and the database file is let go, so its folder can be removed (Windows refuses an open file).
   */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.watches.clear();
    this.armClock();
    for (const statement of this.statements.values()) {
      try {
        statement.finalize?.();
      } catch {
        // A statement that won't finalize ends with the database.
      }
    }
    this.statements.clear();
    this.sql.close();
  }

  private evaluate(watch: Watch, now: number): void {
    const tables = new Set<string>();
    let clock = false;
    let frame: LocalLiveFrame;
    try {
      const def = this.views.get(watch.view);
      if (!def) throw Object.assign(new Error(watch.view), { needsAccount: true });
      const args = def.parse(JSON.parse(watch.argsJson));
      const context: OwnerCoreViewContext = {
        ownerId: LOCAL_OWNER_ID,
        caller: LOCAL_CALLER,
        db: this.reader(tables),
        get now() {
          clock = true;
          return now;
        },
      };
      frame = { t: "value", value: JSON.parse(JSON.stringify(def.read(context, args as never) ?? null)) };
      watch.tables = tables;
    } catch (error) {
      if ((error as { needsAccount?: boolean }).needsAccount) {
        frame = { t: "error", error: needsAccount(watch.view) };
      } else {
        if (!(error instanceof RpcError)) this.log("view_failed", { view: watch.view, message: error instanceof Error ? error.message : String(error) });
        frame = { t: "error", error: toBackendError(error) };
      }
      watch.tables = null;
    }
    watch.clock = clock;
    watch.at = now;
    const text = JSON.stringify(frame);
    if (text === watch.last) return;
    watch.last = text;
    try {
      watch.send(frame);
    } catch (error) {
      this.log("watch_send_failed", { view: watch.view, message: error instanceof Error ? error.message : String(error) });
    }
  }

  private flush(): void {
    if (!this.dirty) return;
    const written = this.dirtyTables;
    this.dirty = false;
    this.dirtyTables = new Set();
    const now = Date.now();
    for (const watch of [...this.watches]) {
      if (!this.watches.has(watch)) continue;
      const stale = written === null || watch.tables === null || [...written].some((table) => watch.tables!.has(table));
      if (stale) this.evaluate(watch, now);
    }
  }

  private armClock(): void {
    const wanted = [...this.watches].some((watch) => watch.clock);
    if (wanted && !this.clockTimer) {
      this.clockTimer = setInterval(() => {
        const now = Date.now();
        for (const watch of [...this.watches]) {
          if (watch.clock && now - watch.at >= CLOCK_VIEW_REFRESH_MS) this.evaluate(watch, now);
        }
      }, CLOCK_VIEW_REFRESH_MS);
      (this.clockTimer as { unref?: () => void }).unref?.();
    } else if (!wanted && this.clockTimer) {
      clearInterval(this.clockTimer);
      this.clockTimer = null;
    }
  }
}
