import type { RpcResponse } from "@stella/contracts/backend/protocol";
import {
  LIVE_CLOSE,
  LIVE_MAX_FRAME_BYTES,
  LIVE_MAX_SUBSCRIPTIONS,
  LIVE_SUBPROTOCOL,
  type LiveClientFrame,
  type LiveServerFrame,
} from "@stella/contracts/backend/protocol";
import {
  diffLiveRows,
  liveRowKeys,
  type LivePatch,
  type LiveRowsSnapshot,
} from "@stella/contracts/backend/live-patch";
import { forkAbortTimer } from "@stella/runtime/kernel/tools/effect-runtime.js";
import { RpcError, toBackendError, unknownOperation } from "./errors.js";
import { sessionRevokedBy, type SessionRevocations } from "../session-revocation.js";
import {
  OWNER_WRITER_GENERATION,
  OwnerWriterFloorError,
  migrationWriterFloor,
  writerFloorLedgerId,
  writerFloorOfLedgerId,
  type OwnerClient,
} from "./writer-floor.js";
import type {
  InternalDef,
  OwnerCaller,
  OwnerContext,
  OwnerCredentialKind,
  OwnerCrewScope,
  OwnerDb,
  OwnerHost,
  OwnerJobs,
  OwnerRegistry,
  OwnerViewContext,
  SqlValue,
  ViewScope,
} from "./registry.js";

export const LIVE_SOCKET_TAG = "live";
const LIVE_REAUTH_LEAD_MS = 2 * 60_000;
const LIVE_REAUTH_RETRY_BASE_MS = 5_000;
const LIVE_REAUTH_RETRY_MAX_MS = 60_000;
const JOB_BATCH = 32;
const RUNNING_JOB_RECHECK_MS = 30_000;
const JOB_MAX_PASSES = 16;
const FLUSH_COALESCE_MS = 250;
const CLOCK_VIEW_REFRESH_MS = 30_000;
const FLUSH_LOG_ROWS = 1_000;
const QUERY_TABLES_CACHE_MAX = 4_096;
/** Durable Object SQLite refuses a statement with more than 100 bound values ("too many SQL variables"). */
const SQL_BIND_LIMIT = 100;
/** A statement this close to the limit is logged once (sql_binds_near_limit), before a bigger backlog breaks it. */
const SQL_BINDS_NEAR_LIMIT = 80;
const sqlHead = (query: string): string => query.replace(/\s+/gu, " ").trim().slice(0, 160);
const JOB_DEFAULT_MAX_ATTEMPTS = 20;
const CONTRACTING_STATEMENT = /\bDROP\s+(?:TABLE|COLUMN)\b|\bRENAME\b/i;
const PLATFORM_READY_MARKER = "platform.ready-v1";
const JOB_MAX_BACKOFF_MS = 60 * 60_000;
const JOB_RETRY_BASE_MS = 5_000;
// Cloudflare WebSocket Hibernation caps serialized attachments at 2,048 bytes.
// Keep generous headroom for V8 structured-clone framing and auth updates.
const LIVE_ATTACHMENT_MAX_JSON_CHARS = 1_350;
const LIVE_SNAPSHOTS_MAX = 256;
const LIVE_SNAPSHOTS_PRUNE_INTERVAL = 64;

// Write-only / operational tables not read by any live view. Writing solely to
// these tables skips cold-wake view flushes; trackingReader removes any table
// that a view ever reads, keeping this safe if future views add dependencies.
const INITIAL_NON_VIEW_TABLES = [
  "owner_rate_limits",
  "agent_log_records",
  "agent_log_holders",
  "claude_sessions",
  "claude_session_files",
  "claude_session_chunks",
  "claude_session_supersessions",
  "risk_signals",
  "risk_score",
  "owner_fence_leases",
  "owner_jobs",
  "billing_receipts",
  "billing_cost_ledger",
  "billing_cost_daily",
  "conversation_sockets",
  "revoked_sessions",
  "agent_dispatch_prompts",
  "agent_cancel_receipts",
  "agent_message_receipts",
  "agent_teammate_waits",
  "drive_uploads",
] as const;

const PLATFORM_DDL = [
  `CREATE TABLE IF NOT EXISTS _owner_migrations (
     id TEXT PRIMARY KEY,
     applied_at INTEGER NOT NULL
   )`,
  `CREATE TABLE IF NOT EXISTS owner_jobs (
     id TEXT PRIMARY KEY,
     kind TEXT NOT NULL,
     run_at INTEGER NOT NULL,
     payload TEXT NOT NULL,
     attempts INTEGER NOT NULL DEFAULT 0,
     stamp TEXT
   )`,
  `CREATE INDEX IF NOT EXISTS owner_jobs_run_at ON owner_jobs (run_at)`,
  `CREATE TABLE IF NOT EXISTS owner_live_subs (
     conn_id TEXT NOT NULL,
     sub_id TEXT NOT NULL,
     view TEXT NOT NULL,
     args TEXT NOT NULL,
     hash TEXT,
     PRIMARY KEY (conn_id, sub_id)
   )`,
  // The rows a keyed list view last went out with, per view, args and caller, so the next change can go as a patch.
  `CREATE TABLE IF NOT EXISTS owner_live_snapshots (
     eval_key TEXT PRIMARY KEY,
     view TEXT NOT NULL,
     hash TEXT NOT NULL,
     rows TEXT NOT NULL
   )`,
  `CREATE TABLE IF NOT EXISTS owner_schema_stamp (
     id INTEGER PRIMARY KEY CHECK (id = 1),
     max_rowid INTEGER NOT NULL,
     sig TEXT NOT NULL
   )`,
];

const CREATED_RELATION = /\bCREATE\s+(?:TEMP\s+|TEMPORARY\s+)?(?:TABLE|VIEW)\s+(?:IF\s+NOT\s+EXISTS\s+)?["`[]?([A-Za-z_][A-Za-z0-9_]*)/gi;
const DROPPED_RELATION = /\bDROP\s+(?:TABLE|VIEW)\s+(?:IF\s+EXISTS\s+)?["`[]?([A-Za-z_][A-Za-z0-9_]*)/gi;
const RENAMED_TABLE = /\bALTER\s+TABLE\s+["`[]?([A-Za-z_][A-Za-z0-9_]*)["`\]]?\s+RENAME\s+TO\s+["`[]?([A-Za-z_][A-Za-z0-9_]*)/gi;

type RegistrySchemaInfo = {
  signature: string;
  tables: ReadonlySet<string>;
  maxFloor: number;
};

const registrySchemaCache = new WeakMap<OwnerRegistry, RegistrySchemaInfo>();

const schemaInfoFor = (registry: OwnerRegistry): RegistrySchemaInfo => {
  const cached = registrySchemaCache.get(registry);
  if (cached) return cached;
  const tables = new Set<string>();
  const applyDdl = (statement: string) => {
    for (const m of statement.matchAll(CREATED_RELATION)) tables.add(m[1]!.toLowerCase());
    for (const m of statement.matchAll(DROPPED_RELATION)) tables.delete(m[1]!.toLowerCase());
    for (const m of statement.matchAll(RENAMED_TABLE)) {
      tables.delete(m[1]!.toLowerCase());
      tables.add(m[2]!.toLowerCase());
    }
  };
  for (const statement of PLATFORM_DDL) applyDdl(statement);
  let maxFloor = 0;
  for (const migration of registry.migrations) {
    maxFloor = Math.max(maxFloor, migrationWriterFloor(migration));
    for (const statement of migration.statements) applyDdl(statement);
  }
  const signature = valueHash(
    `${PLATFORM_READY_MARKER}:${OWNER_WRITER_GENERATION}:${registry.migrations.map((m) => m.id).join("\n")}`,
  );
  const info: RegistrySchemaInfo = { signature, tables, maxFloor };
  registrySchemaCache.set(registry, info);
  return info;
};

/**
 * A job's stamp names one scheduling of it: the runner settles a job only while its stamp is the one it
 * read. Every write that reschedules a job must rotate it, including raw `INSERT INTO owner_jobs` writers in
 * domains and workers that predate stamps (which run against the same database after a rollback), so the
 * database rotates it itself: a row written without a stamp gets one, and any change to what or when a job runs
 * that kept the old stamp gets a fresh one. Unstamped rows left by older writers are stamped here too, so
 * `stamp IS ?` never matches across two schedulings.
 */
const OWNER_JOB_STAMP_DDL = [
  `UPDATE owner_jobs SET stamp = lower(hex(randomblob(16))) WHERE stamp IS NULL`,
  `CREATE TRIGGER IF NOT EXISTS owner_jobs_stamp_insert AFTER INSERT ON owner_jobs
     WHEN NEW.stamp IS NULL
     BEGIN UPDATE owner_jobs SET stamp = lower(hex(randomblob(16))) WHERE id = NEW.id; END`,
  `CREATE TRIGGER IF NOT EXISTS owner_jobs_stamp_update AFTER UPDATE OF kind, run_at, payload, attempts ON owner_jobs
     WHEN NEW.stamp IS OLD.stamp
     BEGIN UPDATE owner_jobs SET stamp = lower(hex(randomblob(16))) WHERE id = NEW.id; END`,
];

type LiveAuth =
  | { phase: "authenticated" }
  | { phase: "reauth_requested"; attempt: number; askAgainAtMs: number };

type LiveAttachment = {
  kind: "live";
  connId: string;
  caller: OwnerCaller;
  auth?: LiveAuth;
  closed?: true;
  /** Compact JSON map `{ [subId]: hash }` kept in Hibernation attachment to avoid SQLite hash writes. */
  hashes?: string;
  /** When true, `owner_live_subs.hash` is the sole authoritative hash store for this socket. */
  hashesSpilled?: true;
  /** The client takes keyed list views as patches. */
  patch?: true;
};

type ViewSnapshot = { hash: string; rows: LiveRowsSnapshot };

const rowsSnapshot = (value: unknown, key: string): LiveRowsSnapshot | null => {
  if (!Array.isArray(value)) return null;
  const keys = liveRowKeys(value, key);
  return keys ? { keys, hashes: value.map((row) => valueHash(encodeJson(row))) } : null;
};

const parseAttachmentHashes = (raw: string | undefined): Record<string, string> => {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, string>)
      : {};
  } catch {
    return {};
  }
};

const trySerializeAttachment = (socket: WebSocket, attachment: LiveAttachment): boolean => {
  if (JSON.stringify(attachment).length > LIVE_ATTACHMENT_MAX_JSON_CHARS) return false;
  try {
    socket.serializeAttachment(attachment);
    return true;
  } catch {
    return false;
  }
};

const liveAuthDeadline = (attachment: LiveAttachment): number => {
  const { expiresAtMs } = attachment.caller;
  const auth = attachment.auth ?? { phase: "authenticated" };
  return auth.phase === "authenticated"
    ? expiresAtMs - LIVE_REAUTH_LEAD_MS
    : Math.min(auth.askAgainAtMs, expiresAtMs);
};

const WEBSOCKET_OPEN = 1;

const markLiveClosed = (socket: WebSocket, attachment: LiveAttachment): void => {
  if (attachment.closed) return;
  try {
    const { hashes: _dropped, ...rest } = attachment;
    socket.serializeAttachment({ ...rest, closed: true } satisfies LiveAttachment);
  } catch {
  }
};

type LiveSubRow = {
  conn_id: string;
  sub_id: string;
  view: string;
  args: string;
  hash: string | null;
};

type JobRow = {
  id: string;
  kind: string;
  run_at: number;
  payload: string;
  attempts: number;
  stamp: string | null;
};

export type OwnerStoreLog = (
  level: "info" | "error",
  event: string,
  fields: Record<string, unknown>,
) => void;

export type OwnerStoreOptions = {
  ctx: DurableObjectState;
  env: Cloudflare.Env;
  ownerId: () => string;
  registry: OwnerRegistry;
  host: OwnerHost;
  verifyToken: (token: string) => Promise<OwnerCaller | null>;
  log?: OwnerStoreLog;
};

export const valueHash = (text: string): string => {
  let a = 0x811c9dc5;
  let b = 0x01000193 ^ 0x5bd1e995;
  for (let index = 0; index < text.length; index++) {
    const code = text.charCodeAt(index);
    a = Math.imul(a ^ code, 0x01000193);
    b = Math.imul(b ^ code, 0x01000193) ^ (b >>> 13);
  }
  return `${(a >>> 0).toString(16).padStart(8, "0")}${(b >>> 0)
    .toString(16)
    .padStart(8, "0")}`;
};

const encodeJson = (value: unknown): string => JSON.stringify(value ?? null);

const IDENTIFIER = /[A-Za-z_][A-Za-z0-9_]*/g;
const WRITE_TARGET =
  /\b(?:INSERT(?:\s+OR\s+[A-Za-z]+)?\s+INTO|REPLACE\s+INTO|UPDATE(?:\s+OR\s+[A-Za-z]+)?|DELETE\s+FROM)\s+["`[]?([A-Za-z_][A-Za-z0-9_]*)/gi;
const SCHEMA_CHANGE = /^\s*(?:CREATE|DROP|ALTER)\b/i;

const writeTargets = (query: string): string[] | null => {
  if (SCHEMA_CHANGE.test(query)) return null;
  const tables = new Set<string>();
  for (const match of query.matchAll(WRITE_TARGET)) {
    const name = match[1]!.toLowerCase();
    if (name !== "set") tables.add(name);
  }
  return tables.size > 0 ? [...tables] : null;
};

type ViewDeps = { tables: ReadonlySet<string> | null; clock: boolean; at: number };

type EvaluatedView =
  | { hash: string; ok: true; jsonText: string; rawValue: unknown; tables: Set<string>; clock: boolean }
  | { hash: string; ok: false; error: ReturnType<typeof toBackendError>; tables: null; clock: boolean };

export type WriteScopeHint = { table: string; keys: readonly string[] };

const storeByMemory = new WeakMap<Map<string, unknown>, OwnerStore>();

/**
 * Runs a synchronous write block while attributing writes to the named tables to specific scope
 * keys, so live-view flushes can skip subscriptions scoped to other keys. Writes to any table not
 * named in `scopes` remain table-wide wildcards. Never span an `await` inside `fn`; use
 * `withScopedDb` for async handlers.
 */
export const addWriteScope = (db: OwnerDb, table: string, keys: readonly string[]): void => {
  const store = db.memory ? storeByMemory.get(db.memory) : undefined;
  if (!store || keys.length === 0) return;
  store.addDirtyScopeKeys(table, keys);
};

export const withWriteScope = <T>(
  db: OwnerDb,
  scopes: readonly WriteScopeHint[],
  fn: () => T,
): T => {
  const store = db.memory ? storeByMemory.get(db.memory) : undefined;
  if (!store || scopes.length === 0) return fn();
  return store.runWithWriteScopes(scopes, fn);
};

/**
 * Returns a view of `db` whose `run()` calls carry `scopes`, safe across `await` boundaries
 * because scopes are only active during each synchronous `db.run()` call.
 */
export const withScopedDb = (db: OwnerDb, scopes: readonly WriteScopeHint[]): OwnerDb => {
  if (scopes.length === 0) return db;
  return {
    all: db.all,
    one: db.one,
    run: (query: string, ...params: SqlValue[]) => withWriteScope(db, scopes, () => db.run(query, ...params)),
    ...(db.transaction ? { transaction: db.transaction } : {}),
    ...(db.memory ? { memory: db.memory } : {}),
  };
};

const subKey = (connId: string, subId: string): string => `${connId}\u0000${subId}`;
const evalKeyOf = (view: string, argsJson: string, subject: string): string =>
  `${view}\u0000${argsJson}\u0000${subject}`;

export class OwnerStore {
  private readonly ctx: DurableObjectState;
  private readonly env: Cloudflare.Env;
  private readonly ownerIdOf: () => string;
  private readonly registry: OwnerRegistry;
  private readonly host: OwnerHost;
  private readonly verifyToken: OwnerStoreOptions["verifyToken"];
  private readonly log: OwnerStoreLog;
  private schemaReady = false;
  private dirty = false;
  private dirtyTables: Set<string> | null = new Set();
  /** Per-table dirty scope keys since the last flush; `null` means table-wide wildcard. */
  private dirtyTableScopes = new Map<string, Set<string> | null>();
  private readonly activeWriteScopes: Array<readonly WriteScopeHint[]> = [];
  private deadlinesDirty = false;
  private jobsWantedSoon = false;
  private flushQueued = false;
  private cancelFlush: (() => void) | null = null;
  private lastFlushAt = 0;
  private knownTables: Set<string> | null = null;
  private liveSubsCache: Map<string, Map<string, LiveSubRow>> | null = null;
  private readonly nonViewTables = new Set<string>(INITIAL_NON_VIEW_TABLES);
  private readonly queryTables = new Map<string, string[]>();
  private readonly writeTables = new Map<string, string[] | null>();
  private readonly viewDeps = new Map<string, ViewDeps>();
  private readonly staticTableSets = new Map<string, ReadonlySet<string>>();
  private readonly subScopes = new Map<string, Map<string, Set<string>> | null>();
  /** Bounded LRU of `owner_live_snapshots` rows read so far, by eval key (null: none kept). */
  private readonly viewSnapshots = new Map<string, ViewSnapshot | null>();
  private snapshotWrites = 0;
  private readonly memory = new Map<string, unknown>();

  constructor(options: OwnerStoreOptions) {
    this.ctx = options.ctx;
    this.env = options.env;
    this.ownerIdOf = options.ownerId;
    this.registry = options.registry;
    this.host = options.host;
    this.verifyToken = options.verifyToken;
    this.log = options.log ?? (() => {});
    storeByMemory.set(this.memory, this);
  }

  /** @internal */
  addDirtyScopeKeys(table: string, keys: readonly string[]): void {
    const normalized = table.toLowerCase();
    if (this.dirtyTables === null) return;
    const current = this.dirtyTableScopes.get(normalized);
    if (current === null) return;
    let set = current;
    if (!set) {
      set = new Set();
      this.dirtyTableScopes.set(normalized, set);
    }
    for (const key of keys) set.add(key);
  }

  /** @internal */
  runWithWriteScopes<T>(scopes: readonly WriteScopeHint[], fn: () => T): T {
    this.activeWriteScopes.push(scopes);
    try {
      return fn();
    } finally {
      this.activeWriteScopes.pop();
    }
  }

  private get sql(): SqlStorage {
    return this.ctx.storage.sql;
  }

  ensureSchema(): void {
    if (this.schemaReady) return;
    const schemaInfo = schemaInfoFor(this.registry);
    // O(1) cold-wake fast path (2 row reads vs 11 DDL/pragma statements + full ledger scan):
    // `_owner_migrations` is strictly append-only, so any new migration or raised writer floor
    // strictly increases `MAX(rowid)`. If `owner_schema_stamp` matches both `MAX(rowid)` and
    // this build's registry signature, the schema and floor are already verified.
    try {
      const stamp = this.sql
        .exec<{ max_rowid: number; sig: string }>("SELECT max_rowid, sig FROM owner_schema_stamp WHERE id = 1")
        .toArray()[0];
      if (stamp && stamp.sig === schemaInfo.signature) {
        const latest = this.sql
          .exec<{ max_rowid: number | null }>("SELECT MAX(rowid) AS max_rowid FROM _owner_migrations")
          .toArray()[0];
        if (latest && latest.max_rowid === stamp.max_rowid) {
          this.knownTables ??= new Set(schemaInfo.tables);
          this.schemaReady = true;
          return;
        }
      }
    } catch {
      // Table does not exist yet on a fresh or pre-stamp owner; fall through to full check.
    }
    for (const statement of PLATFORM_DDL) this.sql.exec(statement);
    const ledgerColumns = this.sql
      .exec<{ name: string }>("SELECT name FROM pragma_table_info('_owner_migrations')")
      .toArray();
    if (!ledgerColumns.some((column) => column.name === "contracts")) {
      this.sql.exec("ALTER TABLE _owner_migrations ADD COLUMN contracts INTEGER NOT NULL DEFAULT 0");
    }
    const jobColumns = this.sql.exec<{ name: string }>("SELECT name FROM pragma_table_info('owner_jobs')").toArray();
    if (!jobColumns.some((column) => column.name === "stamp")) {
      this.sql.exec("ALTER TABLE owner_jobs ADD COLUMN stamp TEXT");
    }
    for (const statement of OWNER_JOB_STAMP_DDL) this.sql.exec(statement);
    const ledger = this.sql
      .exec<{ id: string; contracts: number }>("SELECT id, contracts FROM _owner_migrations")
      .toArray();
    const checked = this.checkLedger(ledger);
    let floor = checked.floor;
    const applied = checked.applied;
    for (const migration of this.registry.migrations) {
      if (applied.has(migration.id)) continue;
      const contracts = migration.statements.some((statement) => CONTRACTING_STATEMENT.test(statement));
      const needs = migrationWriterFloor(migration);
      if (needs > OWNER_WRITER_GENERATION) {
        throw new Error(`Owner migration ${migration.id} needs writer ${needs}; this code is writer ${OWNER_WRITER_GENERATION}.`);
      }
      this.transaction(() => {
        // The floor goes up in the same commit as the first data that needs it, never after.
        for (let generation = floor + 1; generation <= needs; generation++) {
          this.sql.exec(
            "INSERT OR IGNORE INTO _owner_migrations (id, applied_at, contracts) VALUES (?, ?, 1)",
            writerFloorLedgerId(generation),
            Date.now(),
          );
        }
        for (const statement of migration.statements) this.sql.exec(statement);
        this.forgetSchema();
        this.sql.exec(
          "INSERT INTO _owner_migrations (id, applied_at, contracts) VALUES (?, ?, ?)",
          migration.id,
          Date.now(),
          contracts ? 1 : 0,
        );
      });
      if (needs > floor) floor = needs;
      // A migration may queue a job (raw INSERT INTO owner_jobs, unseen by noteWrite): re-arm the alarm for it.
      this.deadlinesDirty = true;
    }
    this.raiseWriterFloor(floor);
    const maxRowid =
      this.sql.exec<{ max_rowid: number | null }>("SELECT MAX(rowid) AS max_rowid FROM _owner_migrations").toArray()[0]
        ?.max_rowid ?? 0;
    this.sql.exec(
      `INSERT INTO owner_schema_stamp (id, max_rowid, sig) VALUES (1, ?, ?)
       ON CONFLICT (id) DO UPDATE SET max_rowid = excluded.max_rowid, sig = excluded.sig`,
      maxRowid,
      schemaInfo.signature,
    );
    this.knownTables ??= new Set(schemaInfo.tables);
    this.schemaReady = true;
  }

  private checkLedger(ledger: ReadonlyArray<{ id: string; contracts: number }>): {
    floor: number;
    applied: Set<string>;
  } {
    const known = new Set(this.registry.migrations.map((migration) => migration.id));
    let floor = 0;
    let floorRaisedBy: string | null = null;
    for (const row of ledger) {
      const generation = writerFloorOfLedgerId(row.id);
      if (generation !== null && generation > floor) {
        floor = generation;
        floorRaisedBy = row.id;
      }
    }
    if (floor > OWNER_WRITER_GENERATION) {
      this.log("error", "owner_writer_floor_refused", { floor, generation: OWNER_WRITER_GENERATION });
      throw new OwnerWriterFloorError(floor, floorRaisedBy);
    }
    const unknownContractions = ledger
      .filter((row) => row.contracts === 1 && !known.has(row.id) && writerFloorOfLedgerId(row.id) === null)
      .map((row) => row.id);
    if (unknownContractions.length > 0) {
      throw new Error(
        `This Worker predates owner schema migrations that dropped or renamed what it reads (${unknownContractions.join(", ")}); deploy a version that includes them.`,
      );
    }
    return { floor, applied: new Set(ledger.map((row) => row.id)) };
  }

  private maxMigrationWriterFloor(): number {
    return this.registry.migrations.reduce((max, migration) => Math.max(max, migrationWriterFloor(migration)), 0);
  }

  /**
   * Migrations applied before they declared a floor (and owners created before the floor existed)
   * still need it: raise it to the highest floor any applied migration needs.
   */
  private raiseWriterFloor(current: number): void {
    const needs = this.maxMigrationWriterFloor();
    if (needs <= current) return;
    this.transaction(() => {
      for (let generation = current + 1; generation <= needs; generation++) {
        this.sql.exec(
          "INSERT OR IGNORE INTO _owner_migrations (id, applied_at, contracts) VALUES (?, ?, 1)",
          writerFloorLedgerId(generation),
          Date.now(),
        );
      }
    });
  }

  private transaction<T>(fn: () => T): T {
    const storage = this.ctx.storage as DurableObjectStorage & {
      transactionSync?: <R>(closure: () => R) => R;
    };
    return typeof storage.transactionSync === "function"
      ? storage.transactionSync(fn)
      : fn();
  }

  private readonly nearLimitLogged = new Set<string>();

  /** Names the statement instead of SQLite's bare "too many SQL variables", and warns while there is still room. */
  private checkBinds(query: string, count: number): void {
    if (count < SQL_BINDS_NEAR_LIMIT) return;
    const statement = sqlHead(query);
    if (count > SQL_BIND_LIMIT) {
      throw new Error(
        `SQL statement binds ${count} values, over the ${SQL_BIND_LIMIT} Durable Object SQLite allows; bind a list as one JSON value (IN (SELECT value FROM json_each(?))) or batch it: ${statement}`,
      );
    }
    if (this.nearLimitLogged.has(statement) || this.nearLimitLogged.size >= QUERY_TABLES_CACHE_MAX) return;
    this.nearLimitLogged.add(statement);
    this.log("info", "sql_binds_near_limit", { count, limit: SQL_BIND_LIMIT, statement });
  }

  private reader(): OwnerDb {
    const sql = this.sql;
    return {
      all: <T extends Record<string, SqlValue>>(query: string, ...params: SqlValue[]) => {
        this.checkBinds(query, params.length);
        return sql.exec<T>(query, ...params).toArray();
      },
      one: <T extends Record<string, SqlValue>>(query: string, ...params: SqlValue[]) => {
        this.checkBinds(query, params.length);
        return sql.exec<T>(query, ...params).toArray()[0] ?? null;
      },
      run: (query: string, ...params: SqlValue[]) => {
        this.checkBinds(query, params.length);
        sql.exec(query, ...params);
        this.noteWrite(query);
      },
      transaction: <T>(fn: () => T): T => this.transaction(fn),
      memory: this.memory,
    };
  }

  private noteWrite(query: string): void {
    let targets = this.writeTables.get(query);
    if (targets === undefined) {
      targets = writeTargets(query);
      if (this.writeTables.size >= QUERY_TABLES_CACHE_MAX) this.writeTables.clear();
      this.writeTables.set(query, targets);
    }
    if (targets === null) {
      this.deadlinesDirty = true;
      this.dirty = true;
      this.forgetSchema();
      this.dirtyTables = null;
      this.dirtyTableScopes.clear();
      return;
    }
    if (
      targets.includes("owner_jobs") ||
      targets.includes("dispatches") ||
      targets.includes("device_presence")
    ) {
      this.deadlinesDirty = true;
    }
    if (targets.every((table) => this.nonViewTables.has(table))) return;
    this.dirty = true;
    if (this.dirtyTables === null) return;
    const known = this.tables();
    if (targets.some((table) => !known.has(table))) {
      this.forgetSchema();
      this.dirtyTables = null;
      this.dirtyTableScopes.clear();
      return;
    }
    for (const table of targets) {
      if (this.nonViewTables.has(table)) continue;
      this.dirtyTables.add(table);
      this.noteTableScope(table);
    }
  }

  private noteTableScope(table: string): void {
    if (this.dirtyTableScopes.get(table) === null) return;
    // Collect keys from the innermost active write scope matching `table`; if none covers `table`,
    // mark it table-wide wildcard (`null`) so no view on `table` is ever missed.
    let matched: readonly string[] | null = null;
    for (let i = this.activeWriteScopes.length - 1; i >= 0; i--) {
      for (const hint of this.activeWriteScopes[i]!) {
        if (hint.table === table) {
          matched = matched ? [...matched, ...hint.keys] : hint.keys;
        }
      }
      if (matched !== null) break;
    }
    if (matched === null) {
      this.dirtyTableScopes.set(table, null);
      return;
    }
    let set = this.dirtyTableScopes.get(table);
    if (!set) {
      set = new Set();
      this.dirtyTableScopes.set(table, set);
    }
    for (const key of matched) set.add(key);
  }

  /** Whether a call asked for its due jobs to run at once (`jobs.soon()`); asking resets it. */
  consumeJobsWantedSoon(): boolean {
    const wanted = this.jobsWantedSoon;
    this.jobsWantedSoon = false;
    return wanted;
  }

  consumeDeadlinesDirty(): boolean {
    const dirty = this.deadlinesDirty;
    this.deadlinesDirty = false;
    return dirty;
  }

  private forgetSchema(): void {
    this.knownTables = null;
    this.queryTables.clear();
  }

  private tables(): Set<string> {
    this.knownTables ??= new Set(
      this.sql
        .exec<{ name: string }>(
          "SELECT name FROM sqlite_master WHERE type IN ('table', 'view')",
        )
        .toArray()
        .map((row) => row.name.toLowerCase()),
    );
    return this.knownTables;
  }

  private readTables(query: string): string[] {
    let tables = this.queryTables.get(query);
    if (tables === undefined) {
      const known = this.tables();
      const found = new Set<string>();
      for (const word of query.match(IDENTIFIER) ?? []) {
        const name = word.toLowerCase();
        if (known.has(name)) found.add(name);
      }
      tables = [...found];
      if (this.queryTables.size >= QUERY_TABLES_CACHE_MAX) this.queryTables.clear();
      this.queryTables.set(query, tables);
    }
    return tables;
  }

  private trackingReader(
    tables: Set<string>,
    stats: { rowsRead: number },
  ): OwnerDb {
    const sql = this.sql;
    const exec = <T extends Record<string, SqlValue>>(query: string, params: SqlValue[]) => {
      for (const table of this.readTables(query)) {
        tables.add(table);
        this.nonViewTables.delete(table);
      }
      this.checkBinds(query, params.length);
      const cursor = sql.exec<T>(query, ...params);
      const rows = cursor.toArray();
      stats.rowsRead += cursor.rowsRead;
      return rows;
    };
    return {
      all: <T extends Record<string, SqlValue>>(query: string, ...params: SqlValue[]) =>
        exec<T>(query, params),
      one: <T extends Record<string, SqlValue>>(query: string, ...params: SqlValue[]) =>
        exec<T>(query, params)[0] ?? null,
      run: (query: string, ...params: SqlValue[]) => {
        this.checkBinds(query, params.length);
        sql.exec(query, ...params);
        this.noteWrite(query);
      },
      transaction: <T>(fn: () => T): T => this.transaction(fn),
      memory: this.memory,
    };
  }

  private jobs(): OwnerJobs {
    return {
      schedule: (kind, runAt, payload, options) => {
        if (!this.registry.jobs.has(kind)) {
          throw new Error(`Unknown owner job kind ${kind}.`);
        }
        const id = options?.id ?? crypto.randomUUID();
        this.sql.exec(
          `INSERT INTO owner_jobs (id, kind, run_at, payload, attempts, stamp)
             VALUES (?, ?, ?, ?, 0, ?)
           ON CONFLICT (id) DO UPDATE SET
             kind = excluded.kind, run_at = excluded.run_at,
             payload = excluded.payload, attempts = 0, stamp = excluded.stamp`,
          id,
          kind,
          Math.max(0, Math.floor(runAt)),
          encodeJson(payload),
          crypto.randomUUID(),
        );
        this.deadlinesDirty = true;
        return id;
      },
      cancel: (id) => {
        this.sql.exec("DELETE FROM owner_jobs WHERE id = ?", id);
        this.deadlinesDirty = true;
      },
      soon: () => {
        this.jobsWantedSoon = true;
      },
    };
  }

  context(caller: OwnerCaller | null, now = Date.now(), client?: OwnerClient): OwnerContext {
    this.ensureSchema();
    return {
      ...(client ? { client } : {}),
      ownerId: this.ownerIdOf(),
      host: this.host,
      caller,
      db: this.reader(),
      jobs: this.jobs(),
      env: this.env,
      storage: this.ctx.storage,
      now,
    };
  }

  async call(
    name: string,
    args: unknown,
    caller: OwnerCaller | null,
    client?: OwnerClient,
  ): Promise<RpcResponse> {
    const def = this.registry.calls.get(name);
    if (!def || def.scope !== "owner") {
      return {
        ok: false,
        error: toBackendError(new RpcError("NOT_FOUND", `Unknown function ${name}.`)),
      };
    }
    try {
      if (caller && caller.ownerId !== this.ownerIdOf()) {
        throw new RpcError("FORBIDDEN", "This request belongs to another account.");
      }
      const parsed = def.parse(args ?? {});
      const value = await def.handler(this.context(caller, Date.now(), client), parsed as never);
      return { ok: true, value: value ?? null };
    } catch (error) {
      if (!(error instanceof RpcError)) {
        this.log("error", "owner_call_failed", {
          name,
          message: error instanceof Error ? error.message : String(error),
        });
      }
      return { ok: false, error: toBackendError(error) };
    } finally {
      this.flush();
    }
  }

  async internalCall(name: string, args: unknown, crew?: OwnerCrewScope): Promise<RpcResponse> {
    return await this.runInternal(this.registry.internal.get(name), name, args, crew);
  }

  async credentialCall(kind: OwnerCredentialKind, args: unknown): Promise<RpcResponse> {
    return await this.runInternal(this.registry.credentials.get(kind), `credential:${kind}`, args);
  }

  private async runInternal(
    def: InternalDef | undefined,
    name: string,
    args: unknown,
    crew?: OwnerCrewScope,
  ): Promise<RpcResponse> {
    if (!def) {
      return {
        ok: false,
        error: toBackendError(unknownOperation(name)),
      };
    }
    try {
      const value = await def({ ...this.context(null), ...(crew ? { crew } : {}) }, args ?? {});
      return { ok: true, value: value ?? null };
    } catch (error) {
      if (!(error instanceof RpcError)) {
        this.log("error", "owner_internal_failed", {
          name,
          message: error instanceof Error ? error.message : String(error),
        });
      }
      return { ok: false, error: toBackendError(error) };
    } finally {
      this.flush();
    }
  }

  changed(): void {
    this.dirty = true;
    this.dirtyTables = null;
    this.dirtyTableScopes.clear();
    if (this.flushQueued) return;
    this.flushQueued = true;
    queueMicrotask(() => {
      this.flushQueued = false;
      this.flush();
    });
  }

  wrote(tables: readonly string[]): void {
    this.dirty = true;
    const known = this.tables();
    if (tables.some((table) => !known.has(table))) {
      this.forgetSchema();
      this.dirtyTables = null;
      this.dirtyTableScopes.clear();
    } else if (this.dirtyTables !== null) {
      for (const table of tables) {
        this.dirtyTables.add(table);
        this.dirtyTableScopes.set(table, null);
      }
    }
    if (this.flushQueued) return;
    this.flushQueued = true;
    queueMicrotask(() => {
      this.flushQueued = false;
      this.flush();
    });
  }

  private loadLiveSubs(): Map<string, Map<string, LiveSubRow>> {
    if (this.liveSubsCache !== null) return this.liveSubsCache;
    const byConn = new Map<string, Map<string, LiveSubRow>>();
    for (const row of this.sql
      .exec<LiveSubRow>("SELECT * FROM owner_live_subs ORDER BY conn_id")
      .toArray()) {
      let subs = byConn.get(row.conn_id);
      if (!subs) {
        subs = new Map();
        byConn.set(row.conn_id, subs);
      }
      subs.set(row.sub_id, row);
    }
    this.liveSubsCache = byConn;
    return byConn;
  }

  watching(view: string): boolean {
    const sockets = this.liveSockets();
    if (sockets.length === 0) return false;
    this.ensureSchema();
    const byConn = this.loadLiveSubs();
    for (const socket of sockets) {
      const attachment = this.liveAttachment(socket);
      if (!attachment) continue;
      const subs = byConn.get(attachment.connId);
      if (!subs) continue;
      for (const row of subs.values()) {
        if (row.view === view) return true;
      }
    }
    return false;
  }

  /** `getWebSockets()` keeps a socket this side closed until its peer answers the close, which a vanished peer never does. */
  liveSockets(): WebSocket[] {
    let sockets: WebSocket[];
    try {
      sockets = this.ctx.getWebSockets(LIVE_SOCKET_TAG);
    } catch {
      return [];
    }
    return sockets.filter(
      (socket) =>
        socket.readyState === WEBSOCKET_OPEN &&
        this.liveAttachment(socket)?.closed !== true,
    );
  }

  isLiveSocket(socket: WebSocket): boolean {
    return this.liveAttachment(socket) !== null;
  }

  private liveAttachment(socket: WebSocket): LiveAttachment | null {
    try {
      const value = socket.deserializeAttachment() as LiveAttachment | null;
      return value && value.kind === "live" ? value : null;
    } catch {
      return null;
    }
  }

  acceptLive(caller: OwnerCaller): Response {
    this.ensureSchema();
    if (caller.ownerId !== this.ownerIdOf()) {
      return Response.json({ error: "Owner mismatch." }, { status: 403 });
    }
    const pair = new WebSocketPair();
    const server = pair[1]!;
    const attachment: LiveAttachment = {
      kind: "live",
      connId: crypto.randomUUID(),
      caller,
    };
    this.ctx.acceptWebSocket(server, [LIVE_SOCKET_TAG]);
    server.serializeAttachment(attachment);
    return new Response(null, {
      status: 101,
      webSocket: pair[0]!,
      headers: { "sec-websocket-protocol": LIVE_SUBPROTOCOL },
    });
  }

  async onLiveMessage(socket: WebSocket, message: string | ArrayBuffer): Promise<boolean> {
    const attachment = this.liveAttachment(socket);
    if (!attachment) {
      this.closeLive(socket, LIVE_CLOSE.unauthenticated, "unauthenticated");
      return true;
    }
    const text =
      typeof message === "string"
        ? message
        : new TextDecoder().decode(new Uint8Array(message));
    if (text.length > LIVE_MAX_FRAME_BYTES) {
      this.closeLive(socket, LIVE_CLOSE.protocol, "frame_too_large");
      return true;
    }
    let frame: LiveClientFrame;
    try {
      frame = JSON.parse(text) as LiveClientFrame;
    } catch {
      this.closeLive(socket, LIVE_CLOSE.protocol, "bad_frame");
      return true;
    }
    const now = Date.now();
    if (attachment.caller.expiresAtMs <= now && frame.t !== "auth") {
      this.closeLive(socket, LIVE_CLOSE.unauthenticated, "token_expired");
      return true;
    }
    this.ensureSchema();
    switch (frame.t) {
      case "ping":
        this.send(socket, { t: "pong" });
        return false;
      case "auth": {
        const caller =
          typeof frame.token === "string" && frame.token.length > 0
            ? await this.verifyToken(frame.token).catch(() => null)
            : null;
        if (
          !caller ||
          caller.ownerId !== attachment.caller.ownerId ||
          caller.subject !== attachment.caller.subject
        ) {
          this.closeLive(socket, LIVE_CLOSE.unauthenticated, "token_rejected");
          return true;
        }
        if (caller.expiresAtMs <= attachment.caller.expiresAtMs) {
          const attempt =
            attachment.auth?.phase === "reauth_requested" ? attachment.auth.attempt + 1 : 1;
          this.writeLiveAttachment(socket, attachment, {
            kind: "live",
            connId: attachment.connId,
            caller: attachment.caller,
            auth: {
              phase: "reauth_requested",
              attempt,
              askAgainAtMs: this.liveReauthRetryAt(attempt, now),
            },
            ...(attachment.patch ? { patch: true } : {}),
          });
          return true;
        }
        this.writeLiveAttachment(socket, attachment, {
          kind: "live",
          connId: attachment.connId,
          caller,
          auth: { phase: "authenticated" },
          ...(attachment.patch ? { patch: true } : {}),
        });
        return true;
      }
      case "sub": {
        if (typeof frame.id !== "string" || frame.id.length > 64 || typeof frame.view !== "string") {
          this.closeLive(socket, LIVE_CLOSE.protocol, "bad_frame");
          return true;
        }
        const byConn = this.loadLiveSubs();
        let connSubs = byConn.get(attachment.connId);
        const existing = connSubs?.get(frame.id);
        const count = connSubs?.size ?? 0;
        if (!existing && count >= LIVE_MAX_SUBSCRIPTIONS) {
          this.send(socket, {
            t: "error",
            id: frame.id,
            error: toBackendError(
              new RpcError("RATE_LIMITED", "Too many live subscriptions."),
            ),
          });
          return true;
        }
        const argsJson = encodeJson(frame.args);
        const prevEvalKey =
          existing && (existing.view !== frame.view || existing.args !== argsJson)
            ? evalKeyOf(existing.view, existing.args, attachment.caller.subject)
            : null;
        const evaluated = this.evaluateView(frame.view, argsJson, attachment.caller, now);
        const sk = subKey(attachment.connId, frame.id);
        this.viewDeps.set(sk, {
          tables: evaluated.tables,
          clock: evaluated.clock,
          at: now,
        });
        this.subScopes.delete(sk);
        const patchable = frame.patch === 1 || attachment.patch === true;
        const { hashes: _prevHashes, hashesSpilled: _prevSpilled, ...baseAttachment } = attachment;
        const nextBase: Omit<LiveAttachment, "hashes" | "hashesSpilled"> = {
          ...baseAttachment,
          ...(patchable ? { patch: true } : {}),
        };
        let storedInAttachment = false;
        let hashes: Record<string, string> | null = null;
        if (!attachment.hashesSpilled) {
          hashes = parseAttachmentHashes(attachment.hashes);
          hashes[frame.id] = evaluated.hash;
          storedInAttachment = trySerializeAttachment(socket, {
            ...nextBase,
            hashes: JSON.stringify(hashes),
          });
        } else if (patchable && !attachment.patch) {
          socket.serializeAttachment({ ...nextBase, hashesSpilled: true } satisfies LiveAttachment);
        }
        const sqlHash = storedInAttachment ? null : evaluated.hash;
        const needsUpsert =
          !existing ||
          existing.view !== frame.view ||
          existing.args !== argsJson ||
          existing.hash !== sqlHash;
        if (!attachment.hashesSpilled && !storedInAttachment) {
          this.transaction(() => {
            if (needsUpsert) {
              this.sql.exec(
                `INSERT INTO owner_live_subs (conn_id, sub_id, view, args, hash)
                   VALUES (?, ?, ?, ?, ?)
                 ON CONFLICT (conn_id, sub_id) DO UPDATE SET
                   view = excluded.view, args = excluded.args, hash = excluded.hash`,
                attachment.connId,
                frame.id,
                frame.view,
                argsJson,
                sqlHash,
              );
            }
            if (connSubs) {
              for (const row of connSubs.values()) {
                if (row.sub_id === frame.id) continue;
                const hash = row.hash ?? hashes![row.sub_id] ?? null;
                if (row.hash !== hash) {
                  row.hash = hash;
                  this.sql.exec(
                    "UPDATE owner_live_subs SET hash = ? WHERE conn_id = ? AND sub_id = ?",
                    hash,
                    attachment.connId,
                    row.sub_id,
                  );
                }
              }
            }
          });
          socket.serializeAttachment({ ...nextBase, hashesSpilled: true } satisfies LiveAttachment);
        } else if (needsUpsert) {
          this.sql.exec(
            `INSERT INTO owner_live_subs (conn_id, sub_id, view, args, hash)
               VALUES (?, ?, ?, ?, ?)
             ON CONFLICT (conn_id, sub_id) DO UPDATE SET
               view = excluded.view, args = excluded.args, hash = excluded.hash`,
            attachment.connId,
            frame.id,
            frame.view,
            argsJson,
            sqlHash,
          );
        }
        if (!connSubs) {
          connSubs = new Map();
          byConn.set(attachment.connId, connSubs);
        }
        connSubs.set(frame.id, {
          conn_id: attachment.connId,
          sub_id: frame.id,
          view: frame.view,
          args: argsJson,
          hash: sqlHash,
        });
        if (prevEvalKey) this.forgetUnwatchedSnapshots([prevEvalKey]);
        if (evaluated.ok) {
          this.sendValueFrame(socket, frame.id, evaluated.jsonText);
        } else {
          this.send(socket, { t: "error", id: frame.id, error: evaluated.error });
        }
        const key = patchable ? this.registry.views.get(frame.view)?.key : undefined;
        if (key && evaluated.ok) {
          const evalKey = evalKeyOf(frame.view, argsJson, attachment.caller.subject);
          // Skip row-level hashing when the kept snapshot already matches this hash.
          if (this.viewSnapshot(evalKey)?.hash !== evaluated.hash) {
            const rows = rowsSnapshot(evaluated.rawValue, key);
            if (rows) {
              this.keepViewSnapshot(evalKey, frame.view, { hash: evaluated.hash, rows });
            }
          }
        }
        return frame.view === "devices.list";
      }
      case "unsub": {
        const subId = String(frame.id);
        const connSubs = this.loadLiveSubs().get(attachment.connId);
        const removed = connSubs?.get(subId);
        if (connSubs?.delete(subId)) {
          if (connSubs.size === 0) this.liveSubsCache?.delete(attachment.connId);
          this.sql.exec(
            "DELETE FROM owner_live_subs WHERE conn_id = ? AND sub_id = ?",
            attachment.connId,
            subId,
          );
        }
        const sk = subKey(attachment.connId, subId);
        this.viewDeps.delete(sk);
        this.subScopes.delete(sk);
        if (!attachment.hashesSpilled && attachment.hashes) {
          const hashes = parseAttachmentHashes(attachment.hashes);
          if (subId in hashes) {
            delete hashes[subId];
            const encoded = Object.keys(hashes).length > 0 ? JSON.stringify(hashes) : undefined;
            const { hashes: _prevHashes, hashesSpilled: _prevSpilled, ...nextBase } = attachment;
            const next: LiveAttachment = encoded ? { ...nextBase, hashes: encoded } : nextBase;
            if (!trySerializeAttachment(socket, next)) {
              this.spillSocketHashesToSql(socket, nextBase, attachment.connId, hashes);
            }
          }
        }
        if (removed) {
          this.forgetUnwatchedSnapshots([
            evalKeyOf(removed.view, removed.args, attachment.caller.subject),
          ]);
        }
        return removed?.view === "devices.list";
      }
      default:
        this.closeLive(socket, LIVE_CLOSE.protocol, "bad_frame");
        return true;
    }
  }

  onLiveClose(socket: WebSocket): void {
    const attachment = this.liveAttachment(socket);
    if (attachment) {
      this.ensureSchema();
      this.dropConnection(attachment.connId, attachment.caller.subject);
      markLiveClosed(socket, attachment);
    }
    try {
      socket.close(1000, "");
    } catch {
    }
  }

  private writeLiveAttachment(
    socket: WebSocket,
    current: LiveAttachment,
    nextBase: Omit<LiveAttachment, "hashes" | "hashesSpilled">,
  ): void {
    if (current.hashesSpilled) {
      socket.serializeAttachment({ ...nextBase, hashesSpilled: true } satisfies LiveAttachment);
      return;
    }
    const withHashes: LiveAttachment = {
      ...nextBase,
      ...(current.hashes ? { hashes: current.hashes } : {}),
    };
    if (!trySerializeAttachment(socket, withHashes)) {
      this.spillSocketHashesToSql(
        socket,
        nextBase,
        current.connId,
        parseAttachmentHashes(current.hashes),
      );
    }
  }

  /**
   * Transitions a socket out of attachment-hash mode into SQL-authoritative mode: persists the
   * latest hash for every subscription of `connId` in one transaction, then strips `hashes` from
   * the WebSocket attachment and marks `hashesSpilled: true` so stale attachment hashes can never
   * mask subsequent updates or reversals.
   */
  private spillSocketHashesToSql(
    socket: WebSocket,
    nextBase: Omit<LiveAttachment, "hashes" | "hashesSpilled">,
    connId: string,
    latestHashes: Readonly<Record<string, string>>,
    updatedSubIds?: ReadonlySet<string>,
  ): void {
    const connSubs = this.loadLiveSubs().get(connId);
    if (connSubs && connSubs.size > 0) {
      this.transaction(() => {
        for (const row of connSubs.values()) {
          const hash = updatedSubIds?.has(row.sub_id)
            ? (latestHashes[row.sub_id] ?? row.hash)
            : (row.hash ?? latestHashes[row.sub_id] ?? null);
          if (row.hash !== hash) {
            row.hash = hash;
            this.sql.exec(
              "UPDATE owner_live_subs SET hash = ? WHERE conn_id = ? AND sub_id = ?",
              hash,
              connId,
              row.sub_id,
            );
          }
        }
      });
    }
    socket.serializeAttachment({ ...nextBase, hashesSpilled: true } satisfies LiveAttachment);
  }

  private dropConnection(connId: string, subject?: string): void {
    const cachedSubs = this.liveSubsCache?.get(connId);
    const removedEvalKeys =
      cachedSubs && subject !== undefined
        ? [...cachedSubs.values()].map((row) => evalKeyOf(row.view, row.args, subject))
        : undefined;
    const hadRows = this.liveSubsCache === null || this.liveSubsCache.delete(connId);
    if (hadRows) {
      this.sql.exec("DELETE FROM owner_live_subs WHERE conn_id = ?", connId);
    }
    const prefix = subKey(connId, "");
    for (const key of this.viewDeps.keys()) {
      if (key.startsWith(prefix)) this.viewDeps.delete(key);
    }
    for (const key of this.subScopes.keys()) {
      if (key.startsWith(prefix)) this.subScopes.delete(key);
    }
    if (hadRows) this.forgetUnwatchedSnapshots(removedEvalKeys);
  }

  private setCachedViewSnapshot(evalKey: string, snapshot: ViewSnapshot | null): void {
    if (this.viewSnapshots.has(evalKey)) this.viewSnapshots.delete(evalKey);
    this.viewSnapshots.set(evalKey, snapshot);
    while (this.viewSnapshots.size > LIVE_SNAPSHOTS_MAX) {
      const oldest = this.viewSnapshots.keys().next().value;
      if (oldest === undefined) break;
      this.viewSnapshots.delete(oldest);
    }
  }

  /** What a keyed list view last went out with to patch-taking clients, or null when nothing is kept. */
  private viewSnapshot(evalKey: string): ViewSnapshot | null {
    const cached = this.viewSnapshots.get(evalKey);
    if (cached !== undefined) {
      this.setCachedViewSnapshot(evalKey, cached);
      return cached;
    }
    const row = this.sql
      .exec<{ hash: string; rows: string }>("SELECT hash, rows FROM owner_live_snapshots WHERE eval_key = ?", evalKey)
      .toArray()[0];
    let snapshot: ViewSnapshot | null = null;
    if (row) {
      try {
        snapshot = { hash: row.hash, rows: JSON.parse(row.rows) as LiveRowsSnapshot };
      } catch {
        snapshot = null;
      }
    }
    this.setCachedViewSnapshot(evalKey, snapshot);
    return snapshot;
  }

  private keepViewSnapshot(evalKey: string, view: string, snapshot: ViewSnapshot): void {
    if (this.viewSnapshot(evalKey)?.hash === snapshot.hash) return;
    this.setCachedViewSnapshot(evalKey, snapshot);
    this.sql.exec(
      `INSERT INTO owner_live_snapshots (eval_key, view, hash, rows) VALUES (?, ?, ?, ?)
       ON CONFLICT (eval_key) DO UPDATE SET view = excluded.view, hash = excluded.hash, rows = excluded.rows`,
      evalKey,
      view,
      snapshot.hash,
      JSON.stringify(snapshot.rows),
    );
    this.snapshotWrites += 1;
    if (this.snapshotWrites >= LIVE_SNAPSHOTS_PRUNE_INTERVAL) {
      this.snapshotWrites = 0;
      this.pruneSnapshotTable();
    }
  }

  private activeEvalKeys(): Set<string> {
    const subjectByConn = new Map<string, string>();
    for (const socket of this.liveSockets()) {
      const attachment = this.liveAttachment(socket);
      if (attachment?.patch) subjectByConn.set(attachment.connId, attachment.caller.subject);
    }
    const watched = new Set<string>();
    const subsByConn = this.loadLiveSubs();
    for (const [connId, subs] of subsByConn) {
      const subject = subjectByConn.get(connId);
      if (!subject) continue;
      for (const row of subs.values()) {
        if (this.registry.views.get(row.view)?.key) {
          watched.add(evalKeyOf(row.view, row.args, subject));
        }
      }
    }
    return watched;
  }

  private pruneSnapshotTable(): void {
    const countRow = this.sql
      .exec<{ count: number }>("SELECT COUNT(*) AS count FROM owner_live_snapshots")
      .toArray()[0];
    if (!countRow || countRow.count <= LIVE_SNAPSHOTS_MAX) return;
    const watched = this.activeEvalKeys();
    const rows = this.sql
      .exec<{ eval_key: string }>("SELECT eval_key FROM owner_live_snapshots ORDER BY rowid ASC")
      .toArray();
    let remaining = rows.length;
    const liveKeys: string[] = [];
    for (const row of rows) {
      if (!watched.has(row.eval_key)) {
        this.viewSnapshots.delete(row.eval_key);
        this.sql.exec("DELETE FROM owner_live_snapshots WHERE eval_key = ?", row.eval_key);
        remaining -= 1;
      } else {
        liveKeys.push(row.eval_key);
      }
    }
    if (remaining > LIVE_SNAPSHOTS_MAX) {
      const excess = remaining - LIVE_SNAPSHOTS_MAX;
      for (let i = 0; i < excess; i += 1) {
        const evictKey = liveKeys[i]!;
        this.viewSnapshots.delete(evictKey);
        this.sql.exec("DELETE FROM owner_live_snapshots WHERE eval_key = ?", evictKey);
      }
    }
  }

  private forgetUnwatchedSnapshots(candidateEvalKeys?: Iterable<string>): void {
    if (candidateEvalKeys !== undefined) {
      const candidates = new Set<string>();
      for (const evalKey of candidateEvalKeys) {
        const sep = evalKey.indexOf("\u0000");
        const view = sep >= 0 ? evalKey.slice(0, sep) : evalKey;
        if (this.registry.views.get(view)?.key) candidates.add(evalKey);
      }
      if (candidates.size === 0) return;
      const watched = this.activeEvalKeys();
      for (const evalKey of candidates) {
        if (watched.has(evalKey)) continue;
        this.viewSnapshots.delete(evalKey);
        this.sql.exec("DELETE FROM owner_live_snapshots WHERE eval_key = ?", evalKey);
      }
      return;
    }
    const watched = this.activeEvalKeys();
    const rows = this.sql
      .exec<{ eval_key: string }>("SELECT eval_key FROM owner_live_snapshots")
      .toArray();
    for (const row of rows) {
      if (watched.has(row.eval_key)) continue;
      this.viewSnapshots.delete(row.eval_key);
      this.sql.exec("DELETE FROM owner_live_snapshots WHERE eval_key = ?", row.eval_key);
    }
    for (const key of this.viewSnapshots.keys()) {
      if (!watched.has(key)) this.viewSnapshots.delete(key);
    }
  }

  private staticViewTables(view: string, tables: readonly string[]): ReadonlySet<string> {
    let set = this.staticTableSets.get(view);
    if (!set) {
      set = new Set(tables.map((table) => table.toLowerCase()));
      this.staticTableSets.set(view, set);
    }
    return set;
  }

  private scopesForSub(key: string, view: string, argsJson: string): Map<string, Set<string>> | null {
    const cached = this.subScopes.get(key);
    if (cached !== undefined) return cached;
    const def = this.registry.views.get(view);
    if (!def?.scopes) {
      this.subScopes.set(key, null);
      return null;
    }
    let result: Map<string, Set<string>> | null = null;
    try {
      const parsed = def.parse(JSON.parse(argsJson));
      const entries = def.scopes(parsed as never);
      if (entries.length > 0) {
        result = new Map();
        for (const entry of entries) {
          const table = entry.table.toLowerCase();
          let set = result.get(table);
          if (!set) {
            set = new Set();
            result.set(table, set);
          }
          set.add(entry.key);
        }
      }
    } catch {
      result = null;
    }
    this.subScopes.set(key, result);
    return result;
  }

  private isSubStale(
    key: string,
    row: LiveSubRow,
    written: ReadonlySet<string> | null,
    writtenScopes: ReadonlyMap<string, Set<string> | null>,
    now: number,
  ): boolean {
    const deps = this.viewDeps.get(key);
    let depTables: ReadonlySet<string> | null;
    if (deps) {
      if (deps.clock && now - deps.at >= CLOCK_VIEW_REFRESH_MS) return true;
      depTables = deps.tables;
    } else {
      const def = this.registry.views.get(row.view);
      if (!def?.tables || def.clock) return true;
      depTables = this.staticViewTables(row.view, def.tables);
    }
    if (written === null || depTables === null) return true;
    let scopes: Map<string, Set<string>> | null | undefined;
    for (const table of written) {
      if (!depTables.has(table)) continue;
      const dirtyKeys = writtenScopes.get(table);
      if (!dirtyKeys) return true;
      if (scopes === undefined) scopes = this.scopesForSub(key, row.view, row.args);
      const wanted = scopes?.get(table);
      if (!wanted) return true;
      for (const scopeKey of wanted) {
        if (dirtyKeys.has(scopeKey)) return true;
      }
    }
    return false;
  }

  flush(): void {
    if (!this.dirty) return;
    const wait = this.lastFlushAt + FLUSH_COALESCE_MS - Date.now();
    if (wait <= 0) {
      this.flushNow();
      return;
    }
    this.cancelFlush ??= forkAbortTimer(wait, () => {
      this.cancelFlush = null;
      try {
        this.flushNow();
      } catch (error) {
        this.log("error", "owner_views_flush_failed", {
          message: error instanceof Error ? error.message : String(error),
        });
      }
    });
  }

  private flushNow(): void {
    if (this.cancelFlush) {
      this.cancelFlush();
      this.cancelFlush = null;
    }
    if (!this.dirty) return;
    const written = this.dirtyTables;
    const writtenScopes = this.dirtyTableScopes;
    this.dirty = false;
    this.dirtyTables = new Set();
    this.dirtyTableScopes = new Map();
    const sockets = this.liveSockets();
    if (sockets.length === 0) return;
    this.ensureSchema();
    const now = Date.now();
    this.lastFlushAt = now;
    const byConn = new Map<
      string,
      {
        socket: WebSocket;
        attachment: LiveAttachment;
        hashes: Record<string, string>;
        pendingHashUpdates: Array<{ row: LiveSubRow; hash: string }>;
      }
    >();
    for (const socket of sockets) {
      const attachment = this.liveAttachment(socket);
      if (attachment) {
        byConn.set(attachment.connId, {
          socket,
          attachment,
          hashes: attachment.hashesSpilled ? {} : parseAttachmentHashes(attachment.hashes),
          pendingHashUpdates: [],
        });
      }
    }
    const subsByConn = this.loadLiveSubs();
    const orphaned: string[] = [];
    const stats = { rowsRead: 0 };
    const evaluatedCache = new Map<string, EvaluatedView>();
    // Per eval key: the change from what patch-taking clients last got, worked out once and kept once sent.
    const keyedChanges = new Map<
      string,
      { view: string; hash: string; before: string | null; rows: LiveRowsSnapshot; patch: LivePatch | null; sent: boolean } | null
    >();
    let totalSubs = 0;
    let rerun = 0;
    for (const [connId, subs] of subsByConn) {
      totalSubs += subs.size;
      const live = byConn.get(connId);
      if (!live) {
        orphaned.push(connId);
        continue;
      }
      for (const row of subs.values()) {
        const key = subKey(row.conn_id, row.sub_id);
        if (!this.isSubStale(key, row, written, writtenScopes, now)) continue;
        rerun += 1;
        const evalKey = evalKeyOf(row.view, row.args, live.attachment.caller.subject);
        let evaluated = evaluatedCache.get(evalKey);
        if (!evaluated) {
          evaluated = this.evaluateView(row.view, row.args, live.attachment.caller, now, stats);
          evaluatedCache.set(evalKey, evaluated);
        }
        this.viewDeps.set(key, {
          tables: evaluated.tables,
          clock: evaluated.clock,
          at: now,
        });
        const previousHash = live.attachment.hashesSpilled
          ? row.hash
          : (row.hash ?? live.hashes[row.sub_id] ?? null);
        if (evaluated.hash === previousHash) continue;
        if (!live.attachment.hashesSpilled) {
          live.hashes[row.sub_id] = evaluated.hash;
        }
        live.pendingHashUpdates.push({ row, hash: evaluated.hash });
        if (!evaluated.ok) {
          this.send(live.socket, { t: "error", id: row.sub_id, error: evaluated.error });
          continue;
        }
        if (live.attachment.patch) {
          let change = keyedChanges.get(evalKey);
          if (change === undefined) {
            const viewKey = this.registry.views.get(row.view)?.key;
            const rows = viewKey ? rowsSnapshot(evaluated.rawValue, viewKey) : null;
            const before = rows ? this.viewSnapshot(evalKey) : null;
            change = rows
              ? {
                  view: row.view,
                  hash: evaluated.hash,
                  before: before?.hash ?? null,
                  rows,
                  patch: before ? diffLiveRows(before.rows, evaluated.rawValue as unknown[], rows, viewKey!) : null,
                  sent: false,
                }
              : null;
            keyedChanges.set(evalKey, change);
          }
          if (change) {
            change.sent = true;
            if (change.patch && previousHash !== null && previousHash === change.before) {
              this.send(live.socket, { t: "patch", id: row.sub_id, patch: change.patch });
              continue;
            }
          }
        }
        this.sendValueFrame(live.socket, row.sub_id, evaluated.jsonText);
      }
    }
    for (const [evalKey, change] of keyedChanges) {
      if (change?.sent) this.keepViewSnapshot(evalKey, change.view, { hash: change.hash, rows: change.rows });
    }
    for (const live of byConn.values()) {
      if (live.pendingHashUpdates.length === 0) continue;
      if (live.attachment.hashesSpilled) {
        this.transaction(() => {
          for (const { row, hash } of live.pendingHashUpdates) {
            row.hash = hash;
            this.sql.exec(
              "UPDATE owner_live_subs SET hash = ? WHERE conn_id = ? AND sub_id = ?",
              hash,
              row.conn_id,
              row.sub_id,
            );
          }
        });
        continue;
      }
      const saved = trySerializeAttachment(live.socket, {
        ...live.attachment,
        hashes: JSON.stringify(live.hashes),
      });
      if (!saved) {
        const { hashes: _dropped, hashesSpilled: _spilled, ...nextBase } = live.attachment;
        const updatedSubIds = new Set(live.pendingHashUpdates.map((u) => u.row.sub_id));
        this.spillSocketHashesToSql(
          live.socket,
          nextBase,
          live.attachment.connId,
          live.hashes,
          updatedSubIds,
        );
      }
    }
    for (const connId of orphaned) this.dropConnection(connId);
    if (stats.rowsRead >= FLUSH_LOG_ROWS) {
      this.log("info", "owner_views_flushed", {
        subscriptions: totalSubs,
        rerun,
        rowsRead: stats.rowsRead,
        written: written === null ? "*" : [...written].slice(0, 12),
      });
    }
  }

  private evaluateView(
    view: string,
    argsJson: string,
    caller: OwnerCaller,
    now: number,
    stats: { rowsRead: number } = { rowsRead: 0 },
  ): EvaluatedView {
    const tables = new Set<string>();
    let clock = false;
    try {
      const def = this.registry.views.get(view);
      if (!def) throw new RpcError("NOT_FOUND", `Unknown view ${view}.`);
      const args = def.parse(JSON.parse(argsJson));
      const viewContext: OwnerViewContext = {
        ownerId: this.ownerIdOf(),
        caller,
        db: this.trackingReader(tables, stats),
        env: this.env,
        get now() {
          clock = true;
          return now;
        },
      };
      const value = def.read(viewContext, args as never);
      const jsonText = encodeJson(value);
      return {
        ok: true,
        hash: valueHash(jsonText),
        jsonText,
        rawValue: value,
        tables,
        clock,
      };
    } catch (error) {
      if (!(error instanceof RpcError)) {
        this.log("error", "owner_view_failed", {
          view,
          message: error instanceof Error ? error.message : String(error),
        });
      }
      const backendError = toBackendError(error);
      return {
        ok: false,
        hash: `error:${backendError.code}`,
        error: backendError,
        tables: null,
        clock,
      };
    }
  }

  private sendValueFrame(socket: WebSocket, id: string, jsonText: string): void {
    try {
      socket.send(`{"t":"value","id":${JSON.stringify(id)},"value":${jsonText}}`);
    } catch {
    }
  }

  private send(socket: WebSocket, frame: LiveServerFrame): void {
    try {
      socket.send(JSON.stringify(frame));
    } catch {
    }
  }

  closeLiveIfRevoked(socket: WebSocket, revocations: SessionRevocations): boolean {
    const attachment = this.liveAttachment(socket);
    if (!attachment || !sessionRevokedBy(revocations, attachment.caller)) return false;
    this.closeLive(socket, LIVE_CLOSE.unauthenticated, "session_revoked");
    return true;
  }

  private closeLive(socket: WebSocket, code: number, reason: string): void {
    const attachment = this.liveAttachment(socket);
    if (attachment) {
      this.dropConnection(attachment.connId, attachment.caller.subject);
      markLiveClosed(socket, attachment);
    }
    try {
      socket.close(code, reason);
    } catch {
    }
  }

  private liveReauthRetryAt(attempt: number, now: number): number {
    return (
      now +
      Math.min(LIVE_REAUTH_RETRY_MAX_MS, LIVE_REAUTH_RETRY_BASE_MS * 2 ** Math.max(0, attempt - 1))
    );
  }

  nextDeadline(): number {
    this.ensureSchema();
    let next = Number.POSITIVE_INFINITY;
    // A job running right now (started outside the alarm, by `jobs.soon()`) is not due again: the alarm would find
    // nothing to do and re-arm at once. It is looked at again after a while, in case its run never ends.
    const first = this.sql
      .exec<{ id: string; run_at: number }>("SELECT id, run_at FROM owner_jobs ORDER BY run_at LIMIT ?", this.runningJobs.size + 1)
      .toArray()
      .find((job) => !this.runningJobs.has(job.id));
    if (first) next = Math.min(next, first.run_at);
    if (this.runningJobs.size > 0) next = Math.min(next, Date.now() + RUNNING_JOB_RECHECK_MS);
    for (const socket of this.liveSockets()) {
      const attachment = this.liveAttachment(socket);
      if (attachment) next = Math.min(next, liveAuthDeadline(attachment));
    }
    return next;
  }

  async onAlarm(now = Date.now()): Promise<void> {
    this.ensureSchema();
    for (const socket of this.liveSockets()) {
      const attachment = this.liveAttachment(socket);
      if (!attachment) continue;
      const { expiresAtMs } = attachment.caller;
      if (expiresAtMs <= now) {
        this.closeLive(socket, LIVE_CLOSE.unauthenticated, "token_expired");
      } else if (liveAuthDeadline(attachment) <= now) {
        const { hashes: _dropped, hashesSpilled: _spilled, ...base } = attachment;
        this.writeLiveAttachment(socket, attachment, {
          ...base,
          auth: {
            phase: "reauth_requested",
            attempt: attachment.auth?.phase === "reauth_requested" ? attachment.auth.attempt : 0,
            askAgainAtMs: expiresAtMs,
          },
        });
        this.send(socket, { t: "reauth", expiresAtMs });
      }
    }
    await this.runDueJobs(now);
  }

  async runDueJobs(now = Date.now()): Promise<number> {
    this.ensureSchema();
    const ran = new Set<string>();
    for (let pass = 0; pass < JOB_MAX_PASSES; pass += 1) {
      const due = this.sql
        .exec<JobRow>(
          "SELECT * FROM owner_jobs WHERE run_at <= ? ORDER BY run_at LIMIT ?",
          now,
          JOB_BATCH + ran.size,
        )
        .toArray()
        .filter((job) => !ran.has(job.id) && !this.runningJobs.has(job.id))
        .slice(0, JOB_BATCH);
      if (due.length === 0) break;
      for (const job of due) ran.add(job.id);
      await this.runJobs(due, now);
    }
    this.flush();
    return ran.size;
  }

  private readonly runningJobs = new Set<string>();

  private async runJobs(due: JobRow[], now: number): Promise<void> {
    for (const job of due) {
      if (this.runningJobs.has(job.id)) continue;
      this.runningJobs.add(job.id);
      try {
        await this.runJob(job, now);
      } finally {
        this.runningJobs.delete(job.id);
      }
    }
  }

  private async runJob(job: JobRow, now: number): Promise<void> {
    const def = this.registry.jobs.get(job.kind);
    if (!def) {
      this.log("error", "owner_job_unknown", { id: job.id, kind: job.kind });
      this.sql.exec("DELETE FROM owner_jobs WHERE id = ?", job.id);
      return;
    }
    try {
      await def.run(this.context(null, now), JSON.parse(job.payload));
      this.sql.exec(
        "DELETE FROM owner_jobs WHERE id = ? AND run_at = ? AND attempts = ? AND stamp IS ?",
        job.id,
        job.run_at,
        job.attempts,
        job.stamp,
      );
    } catch (error) {
      const attempts = job.attempts + 1;
      const message = error instanceof Error ? error.message : String(error);
      if (attempts >= (def.maxAttempts ?? JOB_DEFAULT_MAX_ATTEMPTS)) {
        this.log("error", "owner_job_dropped", { id: job.id, kind: job.kind, attempts, message });
        this.sql.exec("DELETE FROM owner_jobs WHERE id = ? AND run_at = ? AND stamp IS ?", job.id, job.run_at, job.stamp);
      } else {
        const backoff = Math.min(JOB_MAX_BACKOFF_MS, JOB_RETRY_BASE_MS * 2 ** (attempts - 1));
        this.log("error", "owner_job_failed", { id: job.id, kind: job.kind, attempts, message });
        this.sql.exec(
          "UPDATE owner_jobs SET attempts = ?, run_at = ? WHERE id = ? AND run_at = ? AND stamp IS ?",
          attempts,
          now + backoff,
          job.id,
          job.run_at,
          job.stamp,
        );
      }
    }
  }
}
