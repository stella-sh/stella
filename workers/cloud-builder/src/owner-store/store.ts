import { fenceSavedWrite } from "./saved-write.js";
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
import { prepareDormant, mayHaveDormant } from './dormant-threads.js';
import { RpcError, toBackendError, unknownOperation } from "./errors.js";
import { sessionRevokedBy, type SessionRevocations } from "../session-revocation.js";
import {
  OWNER_BASELINE_DDL,
  OWNER_BASELINE_LEDGER_ID,
  PLATFORM_DDL,
  SCHEMA_CHANGE,
  decodeBaseline,
  encodeBaseline,
  ensurePlatformSchema,
  migrationContracts,
  schemaSnapshotPlan,
  valueHash,
  type LedgerRow,
  type SchemaExec,
} from "./owner-schema.js";
import {
  BASELINE_WRITER_FLOOR,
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
/** The gate's ALARM_HOT_REARM_MS: a job that brings its own kind back sooner keeps that kind hot. */
const JOB_SOON_MS = 2_000;
export type JobOutcome = "progress" | "loop" | "done";
const JOB_OUTCOME_RANK: Record<JobOutcome, number> = { done: 0, loop: 1, progress: 2 };
/** What one job run did, watched through its own context. */
type JobRunWatch = { kind: string; id: string; now: number; rows: number; jobs: boolean; soon: boolean };
// A dispatch can re-enter this gate through a session and its sandbox. A long
// serial drain can inherit that nested Workers request chain, even in waitUntil.
// Leave burst overflow in owner_jobs for a fresh invocation (normally the alarm).
export const DISPATCHES_PER_DRAIN = 3;
const RUNNING_JOB_RECHECK_MS = 30_000;
const JOB_MAX_PASSES = 16;
const FLUSH_COALESCE_MS = 250;
const FAST_FLUSH_COALESCE_MS = 50;
const IMMEDIATE_FLUSH_TABLES = new Set(["agent_report_outbox"]);
const FAST_FLUSH_TABLES = new Set(["drive_files", "drive_deletions", "catalog_routes"]);
const CLOCK_VIEW_REFRESH_MS = 30_000;
const FLUSH_LOG_ROWS = 1_000;
const READS_LOG_EVERY_MS = 60_000;
const READS_LOG_ROWS = 100_000;
const READS_LOG_NAMES = 12;
const QUERY_TABLES_CACHE_MAX = 4_096;
/** Durable Object SQLite refuses a statement with more than 100 bound values ("too many SQL variables"). */
const SQL_BIND_LIMIT = 100;
const SQL_BINDS_NEAR_LIMIT = 80;
const sqlHead = (query: string): string => query.replace(/\s+/gu, " ").trim().slice(0, 160);
const JOB_DEFAULT_MAX_ATTEMPTS = 20;
/** Owner job kinds that act for the account; a closed account drops them (see dropJobsOfClosedAccount). */
const ACTING_JOBS = [
  ...["agentReports.", "agentThreads.", "schedules.", "email."].map((prefix) => `kind LIKE '${prefix}%'`),
  `kind IN (${[
    "devices.pushDigest",
    "devices.noteKey",
    "device-offline.check",
    "presence.returned",
    "alwaysOn.reflection",
    "home.memoryUpkeep",
    "home.repeatedAsks",
    "conversations.welcome",
    "media.poll",
  ].map((kind) => `'${kind}'`).join(", ")})`,
].join(" OR ");
const PLATFORM_READY_MARKER = "platform.ready-v1";
const JOB_MAX_BACKOFF_MS = 60 * 60_000;
const JOB_RETRY_BASE_MS = 5_000;
// Cloudflare WebSocket Hibernation caps serialized attachments at 2,048 bytes.
// Keep generous headroom for V8 structured-clone framing and auth updates.
const LIVE_ATTACHMENT_MAX_JSON_CHARS = 1_350;
const LIVE_SNAPSHOTS_MAX = 256;
const THREAD_CONV_CACHE_MAX = 2_048;

export type FlushDelta = {
  written: ReadonlySet<string> | null;
  scopes: ReadonlyMap<string, ReadonlySet<string> | null>;
  flushCache: Map<string, unknown>;
};

export type IncrementalViewImpl<A = unknown, R = unknown, S = unknown> = {
  init: (ctx: OwnerViewContext, args: A) => { value: R; state: S };
  apply: (
    ctx: OwnerViewContext,
    args: A,
    prev: S,
    delta: FlushDelta,
  ) => { value: R; state: S } | null;
};

const incrementalViews = new Map<string, IncrementalViewImpl>();

export const registerIncrementalView = <A, R, S>(
  viewName: string,
  impl: IncrementalViewImpl<A, R, S>,
): void => {
  incrementalViews.set(viewName, impl as IncrementalViewImpl);
};

type CachedViewState = {
  state: unknown;
  tables: ReadonlySet<string>;
  clock: boolean;
  at: number;
  scopes: Map<string, Set<string>> | null;
};

type ThreadConvEntry = {
  conversationId: string;
  originConversationId: string | null;
};

const stripSqlLiteralsAndComments = (sql: string): string =>
  sql
    .replace(/--[^\n]*/g, " ")
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/'(?:''|[^'])*'/g, "''");

const countPlaceholders = (sql: string): number => {
  let n = 0;
  for (let i = 0; i < sql.length; i++) if (sql.charCodeAt(i) === 63) n++;
  return n;
};

const splitTopLevelCommas = (text: string): string[] => {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text.charCodeAt(i);
    if (ch === 40) depth++;
    else if (ch === 41) depth--;
    else if (ch === 44 && depth === 0) {
      parts.push(text.slice(start, i).trim());
      start = i + 1;
    }
  }
  const tail = text.slice(start).trim();
  if (tail.length > 0) parts.push(tail);
  return parts;
};

const INITIAL_NON_VIEW_TABLES = [
  "owner_rate_limits",
  "agent_log_records",
  "agent_log_holders",
  "history_routes",
  "history_deletions",
  "history_copy",
  "history_edits",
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
  "storage_stages",
  "catalog_enabled",
  "catalog_grants",
  "catalog_copy",
  "catalog_edits",
  "catalog_retired",
] as const;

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

type LiveAuth =
  | { phase: "authenticated" }
  | { phase: "reauth_requested"; attempt: number; askAgainAtMs: number };

type LiveAttachment = {
  kind: "live";
  connId: string;
  caller: OwnerCaller;
  auth?: LiveAuth;
  closed?: true;
  hashes?: string;
  hashesSpilled?: true;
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

const encodeJson = (value: unknown): string => JSON.stringify(value ?? null);

const IDENTIFIER = /[A-Za-z_][A-Za-z0-9_]*/g;
const WRITE_TARGET =
  /\b(?:INSERT(?:\s+OR\s+[A-Za-z]+)?\s+INTO|REPLACE\s+INTO|UPDATE(?:\s+OR\s+[A-Za-z]+)?|DELETE\s+FROM)\s+["`[]?([A-Za-z_][A-Za-z0-9_]*)/gi;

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

export const addWriteScope = (db: OwnerDb, table: string, keys: readonly string[]): void => {
  const store = db.memory ? storeByMemory.get(db.memory) : undefined;
  if (!store || keys.length === 0) return;
  store.addDirtyScopeKeys(table, keys);
};

export const markDirtyTable = (db: OwnerDb, table: string, keys?: readonly string[]): void => {
  const store = db.memory ? storeByMemory.get(db.memory) : undefined;
  store?.markTableDirty(table, keys);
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
  private dirtyTableScopes = new Map<string, Set<string> | null>();
  private readonly activeWriteScopes: Array<readonly WriteScopeHint[]> = [];
  private deadlinesDirty = false;
  private jobsWantedSoon = false;
  private ownerJobsTouched = false;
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
  private readonly viewSnapshots = new Map<string, ViewSnapshot | null>();
  private readonly viewStates = new Map<string, CachedViewState>();
  private readonly threadConvCache = new Map<string, ThreadConvEntry>();
  private readonly memory = new Map<string, unknown>();
  private rowReads = { since: Date.now(), rows: 0, byName: new Map<string, { runs: number; rows: number }>() };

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
    try {
      const stamp = this.sql
        .exec<{ max_rowid: number; sig: string }>("SELECT max_rowid, sig FROM owner_schema_stamp WHERE id = 1")
        .toArray()[0];
      if (stamp && stamp.sig === schemaInfo.signature) {
        const latest = this.sql
          .exec<{ max_rowid: number | null }>("SELECT MAX(rowid) AS max_rowid FROM _owner_migrations")
          .toArray()[0];
        if (latest && latest.max_rowid === stamp.max_rowid) {
          this.clearLegacyLiveSnapshots();
          this.knownTables ??= new Set(schemaInfo.tables);
          this.schemaReady = true;
          return;
        }
      }
    } catch {
      // Table does not exist yet on a fresh or pre-stamp owner; fall through to full check.
    }
    const startedAt = Date.now();
    let rowsWritten = 0;
    const exec: SchemaExec = (query, ...params) => {
      const cursor = this.sql.exec<Record<string, SqlValue>>(query, ...params);
      const rows = cursor.toArray();
      rowsWritten += cursor.rowsWritten;
      return rows;
    };
    ensurePlatformSchema(exec);
    const readLedger = () => exec("SELECT id, contracts FROM _owner_migrations") as LedgerRow[];
    let ledger = readLedger();
    let source: "snapshot" | "migrations" = "migrations";
    if (ledger.length === 0 && this.applySchemaSnapshot(exec)) {
      source = "snapshot";
      ledger = readLedger();
    }
    const checked = this.checkLedger(ledger, exec);
    let floor = checked.floor;
    const applied = checked.applied;
    let migrated = 0;
    for (const migration of this.registry.migrations) {
      if (applied.has(migration.id)) continue;
      const contracts = migrationContracts(migration);
      const needs = migrationWriterFloor(migration);
      if (needs > OWNER_WRITER_GENERATION) {
        throw new Error(`Owner migration ${migration.id} needs writer ${needs}; this code is writer ${OWNER_WRITER_GENERATION}.`);
      }
      this.transaction(() => {
        for (let generation = floor + 1; generation <= needs; generation++) {
          exec(
            "INSERT OR IGNORE INTO _owner_migrations (id, applied_at, contracts) VALUES (?, ?, 1)",
            writerFloorLedgerId(generation),
            Date.now(),
          );
        }
        for (const statement of migration.statements) exec(statement);
        this.forgetSchema();
        exec(
          "INSERT INTO _owner_migrations (id, applied_at, contracts) VALUES (?, ?, ?)",
          migration.id,
          Date.now(),
          contracts ? 1 : 0,
        );
      });
      if (needs > floor) floor = needs;
      migrated += 1;
      this.deadlinesDirty = true;
    }
    this.raiseWriterFloor(floor, exec);
    const maxRowid =
      (exec("SELECT MAX(rowid) AS max_rowid FROM _owner_migrations")[0]?.max_rowid as number | null | undefined) ?? 0;
    exec(
      `INSERT INTO owner_schema_stamp (id, max_rowid, sig) VALUES (1, ?, ?)
       ON CONFLICT (id) DO UPDATE SET max_rowid = excluded.max_rowid, sig = excluded.sig`,
      maxRowid,
      schemaInfo.signature,
    );
    this.clearLegacyLiveSnapshots();
    this.knownTables ??= new Set(schemaInfo.tables);
    this.schemaReady = true;
    if (source === "snapshot" || migrated > 0) {
      this.log("info", "owner_schema_migrated", { source, migrations: migrated, rowsWritten, ms: Date.now() - startedAt });
    }
  }

  private applySchemaSnapshot(exec: SchemaExec): boolean {
    const plan = schemaSnapshotPlan(this.registry);
    if (!plan.ok) {
      this.log("error", "owner_schema_snapshot_unusable", { reason: plan.reason });
      return false;
    }
    const present = exec(
      "SELECT COUNT(*) AS count FROM sqlite_master WHERE lower(name) IN (SELECT value FROM json_each(?))",
      JSON.stringify(plan.relations),
    )[0]?.count;
    const jobs = exec("SELECT 1 AS found FROM owner_jobs LIMIT 1").length;
    if (present || jobs) {
      this.log("error", "owner_schema_snapshot_skipped", { relations: Number(present ?? 0), jobs });
      return false;
    }
    const needs = plan.covered.reduce(
      (max, migration) => Math.max(max, migrationWriterFloor(migration)),
      BASELINE_WRITER_FLOOR,
    );
    if (needs > OWNER_WRITER_GENERATION) {
      throw new Error(`Owner schema snapshot needs writer ${needs}; this code is writer ${OWNER_WRITER_GENERATION}.`);
    }
    const now = Date.now();
    this.transaction(() => {
      for (const statement of plan.ddl) exec(statement);
      for (const statement of plan.seeds) exec(statement);
      exec(OWNER_BASELINE_DDL);
      exec("INSERT INTO owner_schema_baseline (id, migrations) VALUES (1, ?)", encodeBaseline(plan.covered));
      for (let generation = 1; generation <= needs; generation++) {
        exec(
          "INSERT OR IGNORE INTO _owner_migrations (id, applied_at, contracts) VALUES (?, ?, 1)",
          writerFloorLedgerId(generation),
          now,
        );
      }
      exec(
        "INSERT INTO _owner_migrations (id, applied_at, contracts) VALUES (?, ?, 1)",
        OWNER_BASELINE_LEDGER_ID,
        now,
      );
      this.forgetSchema();
    });
    this.deadlinesDirty = true;
    return true;
  }

  private checkLedger(
    ledgerRows: readonly LedgerRow[],
    exec: SchemaExec,
  ): {
    floor: number;
    applied: Set<string>;
  } {
    const hasBaseline = ledgerRows.some((row) => row.id === OWNER_BASELINE_LEDGER_ID);
    const ledger = hasBaseline
      ? [
          ...ledgerRows.filter((row) => row.id !== OWNER_BASELINE_LEDGER_ID),
          ...decodeBaseline(exec("SELECT migrations FROM owner_schema_baseline WHERE id = 1")[0]?.migrations),
        ]
      : ledgerRows;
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

  private raiseWriterFloor(current: number, exec: SchemaExec): void {
    const needs = this.maxMigrationWriterFloor();
    if (needs <= current) return;
    this.transaction(() => {
      for (let generation = current + 1; generation <= needs; generation++) {
        exec(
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
    try {
      return typeof storage.transactionSync === "function"
        ? storage.transactionSync(fn)
        : fn();
    } catch (error) {
      this.viewStates.clear();
      this.threadConvCache.clear();
      throw error;
    }
  }

  private readonly nearLimitLogged = new Set<string>();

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

  /** What reads this account's database, by the name of the call, view or job: one line a minute, only while it is a lot. */
  private noteReads(name: string, rows: number, runs = 0): void {
    const reads = this.rowReads;
    const entry = reads.byName.get(name) ?? { runs: 0, rows: 0 };
    entry.runs += runs;
    entry.rows += rows;
    reads.byName.set(name, entry);
    reads.rows += rows;
    const now = Date.now();
    if (now - reads.since < READS_LOG_EVERY_MS) return;
    this.rowReads = { since: now, rows: 0, byName: new Map() };
    if (reads.rows < READS_LOG_ROWS) return;
    this.log("info", "owner_rows_read", {
      seconds: Math.round((now - reads.since) / 1_000),
      rows: reads.rows,
      by: [...reads.byName]
        .sort((a, b) => b[1].rows - a[1].rows)
        .slice(0, READS_LOG_NAMES)
        .map(([by, entry]) => `${by} ${entry.rows}/${entry.runs}`),
    });
  }

  private reader(name: string, written?: JobRunWatch): OwnerDb {
    const sql = this.sql;
    this.noteReads(name, 0, 1);
    const read = <T extends Record<string, SqlValue>>(query: string, params: SqlValue[]) => {
      this.checkBinds(query, params.length);
      const cursor = sql.exec<T>(query, ...params);
      const rows = cursor.toArray();
      this.noteReads(name, cursor.rowsRead);
      return rows;
    };
    return {
      all: <T extends Record<string, SqlValue>>(query: string, ...params: SqlValue[]) => read<T>(query, params),
      one: <T extends Record<string, SqlValue>>(query: string, ...params: SqlValue[]) => read<T>(query, params)[0] ?? null,
      run: (query: string, ...params: SqlValue[]) => {
        this.checkBinds(query, params.length);
        const cursor = sql.exec(query, ...params);
        const rows = cursor.rowsWritten;
        this.noteReads(name, cursor.rowsRead);
        this.noteWrite(query, params);
        if (written) {
          if (rows > 0 && !this.writesOnlyJobs(query)) written.rows += rows;
          const targets = this.writeTables.get(query);
          if (targets === null || targets?.includes("owner_jobs")) written.jobs = true;
        }
      },
      transaction: <T>(fn: () => T): T => this.transaction(fn),
      memory: this.memory,
    };
  }

  /** A job rescheduling itself is not progress by itself; anything else it writes is. */
  private writesOnlyJobs(query: string): boolean {
    const targets = this.writeTables.get(query);
    return Array.isArray(targets) && targets.length > 0 && targets.every((table) => table === "owner_jobs");
  }

  markTableDirty(table: string, keys?: readonly string[]): void {
    const normalized = table.toLowerCase();
    if (this.nonViewTables.has(normalized)) return;
    this.dirty = true;
    if (this.dirtyTables === null) return;
    this.dirtyTables.add(normalized);
    if (!keys || keys.length === 0) {
      this.dirtyTableScopes.set(normalized, null);
      return;
    }
    const existing = this.dirtyTableScopes.get(normalized);
    if (existing === null) return;
    if (existing === undefined) {
      this.dirtyTableScopes.set(normalized, new Set(keys));
    } else {
      for (const k of keys) existing.add(k);
    }
  }

  private noteWrite(query: string, params: readonly SqlValue[] = []): void {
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
      this.viewStates.clear();
      this.threadConvCache.clear();
      return;
    }
    if (
      targets.includes("owner_jobs") ||
      targets.includes("dispatches") ||
      targets.includes("device_presence")
    ) {
      this.deadlinesDirty = true;
      if (targets.includes("owner_jobs")) {
        this.ownerJobsTouched = true;
      }
    }
    if (targets.every((table) => this.nonViewTables.has(table))) return;
    this.dirty = true;
    if (this.dirtyTables === null) return;
    const known = this.tables();
    if (targets.some((table) => !known.has(table))) {
      this.forgetSchema();
      this.dirtyTables = null;
      this.dirtyTableScopes.clear();
      this.viewStates.clear();
      return;
    }
    for (const table of targets) {
      if (this.nonViewTables.has(table)) continue;
      this.dirtyTables.add(table);
      this.noteTableScope(table, query, params);
    }
  }

  private rememberThreadConv(threadId: string, entry: ThreadConvEntry): void {
    if (this.threadConvCache.has(threadId)) this.threadConvCache.delete(threadId);
    this.threadConvCache.set(threadId, entry);
    while (this.threadConvCache.size > THREAD_CONV_CACHE_MAX) {
      const oldest = this.threadConvCache.keys().next().value;
      if (oldest === undefined) break;
      this.threadConvCache.delete(oldest);
    }
  }

  private autoScopeAgentThreadsWrite(
    query: string,
    params: readonly SqlValue[],
  ): readonly string[] | null {
    const clean = stripSqlLiteralsAndComments(query);
    if (/^\s*UPDATE\b/i.test(clean)) {
      const whereMatch = /\bWHERE\b([\s\S]*)$/i.exec(clean);
      if (!whereMatch) return null;
      const whereClause = whereMatch[1]!;
      if (/\bOR\b/i.test(whereClause)) return null;
      const tidMatch = /\bthread_id\s*=\s*\?/i.exec(whereClause);
      if (!tidMatch) return null;
      const prefix = clean.slice(0, whereMatch.index + whereMatch[0].indexOf(tidMatch[0]) + tidMatch[0].indexOf("?"));
      const bindIdx = countPlaceholders(prefix);
      const threadId = params[bindIdx];
      if (typeof threadId !== "string" || threadId.length === 0) return null;
      const setClause = clean.slice(0, whereMatch.index);
      const mutatesConv = /\b(?:conversation_id|origin_conversation_id)\s*=/i.test(setClause);
      const cached = this.threadConvCache.get(threadId);
      if (cached && !mutatesConv) {
        return cached.originConversationId && cached.originConversationId !== cached.conversationId
          ? [`thread:${threadId}`, `conv:${cached.conversationId}`, `conv:${cached.originConversationId}`]
          : [`thread:${threadId}`, `conv:${cached.conversationId}`];
      }
      const row = this.sql
        .exec<{ conversation_id: string; origin_conversation_id: string | null }>(
          "SELECT conversation_id, origin_conversation_id FROM agent_threads WHERE thread_id = ?",
          threadId,
        )
        .toArray()[0];
      if (!row) {
        if (!cached) return null;
        this.threadConvCache.delete(threadId);
        return cached.originConversationId && cached.originConversationId !== cached.conversationId
          ? [`thread:${threadId}`, `conv:${cached.conversationId}`, `conv:${cached.originConversationId}`]
          : [`thread:${threadId}`, `conv:${cached.conversationId}`];
      }
      const next: ThreadConvEntry = {
        conversationId: row.conversation_id,
        originConversationId: row.origin_conversation_id,
      };
      this.rememberThreadConv(threadId, next);
      const keys = new Set<string>([`thread:${threadId}`, `conv:${next.conversationId}`]);
      if (next.originConversationId) keys.add(`conv:${next.originConversationId}`);
      if (cached) {
        keys.add(`conv:${cached.conversationId}`);
        if (cached.originConversationId) keys.add(`conv:${cached.originConversationId}`);
      }
      return [...keys];
    }
    if (/^\s*INSERT\b/i.test(clean)) {
      const m = /\bINTO\s+agent_threads\s*\(([^)]+)\)\s*VALUES\s*\(([\s\S]+)\)\s*(?:ON\s+CONFLICT[\s\S]*)?$/i.exec(clean);
      if (!m) return null;
      const cols = m[1]!.split(",").map((c) => c.trim().replace(/^["`]|["`]$/g, "").toLowerCase());
      // Reject multi-row VALUES (...), (...)
      let depth = 0;
      let valEnd = -1;
      const rest = m[2]!;
      for (let i = 0; i < rest.length; i++) {
        const ch = rest.charCodeAt(i);
        if (ch === 40) depth++;
        else if (ch === 41) {
          if (depth === 0) {
            valEnd = i;
            break;
          }
          depth--;
        }
      }
      const valuesBody = valEnd >= 0 ? rest.slice(0, valEnd) : rest;
      if (valEnd >= 0 && /^\s*,/.test(rest.slice(valEnd + 1))) return null;
      const exprs = splitTopLevelCommas(valuesBody);
      if (exprs.length !== cols.length) return null;
      const tidIdx = cols.indexOf("thread_id");
      const convIdx = cols.indexOf("conversation_id");
      const originIdx = cols.indexOf("origin_conversation_id");
      if (tidIdx < 0 || convIdx < 0) return null;
      let bindPos = 0;
      let threadId: string | null = null;
      let conversationId: string | null = null;
      let originConversationId: string | null = null;
      for (let i = 0; i < exprs.length; i++) {
        const expr = exprs[i]!;
        const qCount = countPlaceholders(expr);
        if (i === tidIdx && expr === "?") {
          const v = params[bindPos];
          if (typeof v === "string") threadId = v;
        } else if (i === convIdx && expr === "?") {
          const v = params[bindPos];
          if (typeof v === "string") conversationId = v;
        } else if (i === originIdx) {
          if (expr === "?") {
            const v = params[bindPos];
            if (typeof v === "string") originConversationId = v;
          } else if (!/^NULL$/i.test(expr)) {
            return null;
          }
        }
        bindPos += qCount;
      }
      if (!threadId || !conversationId) return null;
      this.rememberThreadConv(threadId, { conversationId, originConversationId });
      return originConversationId && originConversationId !== conversationId
        ? [`thread:${threadId}`, `conv:${conversationId}`, `conv:${originConversationId}`]
        : [`thread:${threadId}`, `conv:${conversationId}`];
    }
    if (/^\s*DELETE\b/i.test(clean)) {
      const whereMatch = /\bWHERE\b([\s\S]*)$/i.exec(clean);
      if (!whereMatch) return null;
      const whereClause = whereMatch[1]!;
      if (/\bOR\b/i.test(whereClause)) return null;
      const tidMatch = /\bthread_id\s*=\s*\?/i.exec(whereClause);
      if (!tidMatch) return null;
      const prefix = clean.slice(0, whereMatch.index + whereMatch[0].indexOf(tidMatch[0]) + tidMatch[0].indexOf("?"));
      const bindIdx = countPlaceholders(prefix);
      const threadId = params[bindIdx];
      if (typeof threadId !== "string") return null;
      const cached = this.threadConvCache.get(threadId);
      if (!cached) return null;
      this.threadConvCache.delete(threadId);
      return cached.originConversationId && cached.originConversationId !== cached.conversationId
        ? [`thread:${threadId}`, `conv:${cached.conversationId}`, `conv:${cached.originConversationId}`]
        : [`thread:${threadId}`, `conv:${cached.conversationId}`];
    }
    return null;
  }

  private noteTableScope(table: string, query?: string, params?: readonly SqlValue[]): void {
    if (this.dirtyTableScopes.get(table) === null) return;
    let matched: readonly string[] | null = null;
    for (let i = this.activeWriteScopes.length - 1; i >= 0; i--) {
      for (const hint of this.activeWriteScopes[i]!) {
        if (hint.table === table) {
          matched = matched ? [...matched, ...hint.keys] : hint.keys;
        }
      }
      if (matched !== null) break;
    }
    if (matched === null && table === "agent_threads" && query && params) {
      matched = this.autoScopeAgentThreadsWrite(query, params);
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

  hasDueJob(now = Date.now()): boolean {
    this.ensureSchema();
    const held = this.heldJobKinds(now);
    if (held === null) return false;
    if (held.size > 0) {
      for (const [kind, at] of this.kindDeadlines()) {
        if (at <= now && !held.has(kind)) return true;
      }
      return false;
    }
    const first = this.sql
      .exec<{ id: string }>(
        "SELECT id FROM owner_jobs WHERE run_at <= ? ORDER BY run_at LIMIT ?",
        now,
        this.runningJobs.size + 1,
      )
      .toArray()
      .find((job) => !this.runningJobs.has(job.id));
    return first !== undefined;
  }

  consumeJobsWantedSoon(now = Date.now()): boolean {
    const wanted = this.jobsWantedSoon;
    const touched = this.ownerJobsTouched;
    this.jobsWantedSoon = false;
    this.ownerJobsTouched = false;
    if (wanted) return true;
    if (!touched) return false;
    return this.hasDueJob(now);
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
    name: string,
    tables: Set<string>,
    stats: { rowsRead: number },
  ): OwnerDb {
    const sql = this.sql;
    this.noteReads(name, 0, 1);
    const exec = <T extends Record<string, SqlValue>>(query: string, params: SqlValue[]) => {
      for (const table of this.readTables(query)) {
        tables.add(table);
        this.nonViewTables.delete(table);
      }
      this.checkBinds(query, params.length);
      const cursor = sql.exec<T>(query, ...params);
      const rows = cursor.toArray();
      stats.rowsRead += cursor.rowsRead;
      this.noteReads(name, cursor.rowsRead);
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
        this.noteWrite(query, params);
      },
      transaction: <T>(fn: () => T): T => this.transaction(fn),
      memory: this.memory,
    };
  }

  private jobs(watch?: JobRunWatch): OwnerJobs {
    return {
      schedule: (kind, runAt, payload, options) => {
        if (!this.registry.jobs.has(kind)) {
          throw new Error(`Unknown owner job kind ${kind}.`);
        }
        if (
          watch &&
          kind === watch.kind &&
          options?.id !== watch.id &&
          Math.floor(runAt) < watch.now + JOB_SOON_MS
        ) {
          watch.soon = true;
        }
        const id = options?.id ?? crypto.randomUUID();
        const scheduledAt = Math.max(0, Math.floor(runAt));
        this.sql.exec(
          `INSERT INTO owner_jobs (id, kind, run_at, payload, attempts, stamp)
             VALUES (?, ?, ?, ?, 0, ?)
           ON CONFLICT (id) DO UPDATE SET
             kind = excluded.kind, run_at = excluded.run_at,
             payload = excluded.payload, attempts = 0, stamp = excluded.stamp`,
          id,
          kind,
          scheduledAt,
          encodeJson(payload),
          crypto.randomUUID(),
        );
        this.deadlinesDirty = true;
        if (scheduledAt <= Date.now()) {
          this.jobsWantedSoon = true;
        }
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

  context(
    caller: OwnerCaller | null,
    now = Date.now(),
    client?: OwnerClient,
    written?: JobRunWatch,
    name = "gate",
  ): OwnerContext {
    this.ensureSchema();
    return {
      ...(client ? { client } : {}),
      ownerId: this.ownerIdOf(),
      host: this.host,
      caller,
      db: this.reader(name, written),
      jobs: this.jobs(written),
      env: this.env,
      storage: this.ctx.storage,
      waitUntil: (promise) => this.ctx.waitUntil(promise),
      now,
    };
  }

  async call(
    name: string,
    args: unknown,
    caller: OwnerCaller | null,
    client?: OwnerClient,
    expectedGeneration?: string,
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
      const ctx = fenceSavedWrite(this.context(caller, Date.now(), client, undefined, name), name, parsed, expectedGeneration);
      const wake = prepareDormant(ctx, name, parsed);
      if (wake) await wake;
      const value = await def.handler(ctx, parsed as never);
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
      const ctx = fenceSavedWrite(this.context(null, Date.now(), undefined, undefined, `internal:${name}`), name, args);
      const wake = prepareDormant(ctx, name, args);
      if (wake) await wake;
      const value = await def({ ...ctx, ...(crew ? { crew } : {}) }, args ?? {});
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
        const sk = subKey(attachment.connId, frame.id);
        this.pendingReads.delete(sk);
        const deferred = this.deferredView(socket, {
          conn_id: attachment.connId, sub_id: frame.id, view: frame.view, args: argsJson, hash: null,
        }, attachment.caller, now);
        // A sentinel forces a full refresh rather than patching an older sync
        // snapshot if a cutover or purge takes this subscription back to hot.
        const evaluated: EvaluatedView = deferred
          ? { ok: true, hash: "@async", jsonText: "", rawValue: null, tables: new Set(this.registry.views.get(frame.view)?.tables), clock: false }
          : this.evaluateView(frame.view, argsJson, attachment.caller, now);
        if (!deferred) this.viewDeps.set(sk, {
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
        if (deferred) return false;
        if (evaluated.ok) {
          this.sendValueFrame(socket, frame.id, evaluated.jsonText);
        } else {
          this.send(socket, { t: "error", id: frame.id, error: evaluated.error });
        }
        const key = patchable ? this.registry.views.get(frame.view)?.key : undefined;
        if (key && evaluated.ok) {
          const evalKey = evalKeyOf(frame.view, argsJson, attachment.caller.subject);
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
        this.pendingReads.delete(sk);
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
    for (const key of this.pendingReads.keys()) if (key.startsWith(prefix)) this.pendingReads.delete(key);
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

  private viewSnapshot(evalKey: string): ViewSnapshot | null {
    const cached = this.viewSnapshots.get(evalKey);
    if (cached !== undefined) {
      this.setCachedViewSnapshot(evalKey, cached);
      return cached;
    }
    return null;
  }

  private keepViewSnapshot(evalKey: string, _view: string, snapshot: ViewSnapshot): void {
    if (this.viewSnapshot(evalKey)?.hash === snapshot.hash) return;
    this.setCachedViewSnapshot(evalKey, snapshot);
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

  private clearLegacyLiveSnapshots(): void {
    try {
      const hasRow = this.sql.exec("SELECT 1 FROM owner_live_snapshots LIMIT 1").toArray().length > 0;
      if (hasRow) this.sql.exec("DELETE FROM owner_live_snapshots");
    } catch {
      // Table may not exist on fresh pre-schema owners.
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
        if (!watched.has(evalKey)) this.viewSnapshots.delete(evalKey);
      }
      return;
    }
    const watched = this.activeEvalKeys();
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

  private flushCoalesceMs(): number {
    if (this.dirtyTables === null) return FLUSH_COALESCE_MS;
    let coalesce = FLUSH_COALESCE_MS;
    for (const table of this.dirtyTables) {
      if (IMMEDIATE_FLUSH_TABLES.has(table)) return 0;
      if (FAST_FLUSH_TABLES.has(table)) coalesce = Math.min(coalesce, FAST_FLUSH_COALESCE_MS);
    }
    return coalesce;
  }

  flush(): void {
    if (!this.dirty) return;
    const coalesceMs = this.flushCoalesceMs();
    const wait = coalesceMs === 0 ? 0 : this.lastFlushAt + coalesceMs - Date.now();
    if (wait <= 0) {
      if (this.cancelFlush) {
        this.cancelFlush();
        this.cancelFlush = null;
      }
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
    if (sockets.length === 0) {
      this.viewStates.clear();
      return;
    }
    this.ensureSchema();
    const now = Date.now();
    this.lastFlushAt = now;
    const flushDelta: FlushDelta = {
      written,
      scopes: writtenScopes,
      flushCache: new Map(),
    };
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
        if (this.deferredView(live.socket, row, live.attachment.caller, now)) continue;
        const evalKey = evalKeyOf(row.view, row.args, live.attachment.caller.subject);
        let evaluated = evaluatedCache.get(evalKey);
        if (!evaluated) {
          evaluated = this.evaluateView(row.view, row.args, live.attachment.caller, now, stats, flushDelta);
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
    this.evictStaleViewStates(evaluatedCache, written, writtenScopes);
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

  private setCachedViewState(evalKey: string, entry: CachedViewState): void {
    if (this.viewStates.has(evalKey)) this.viewStates.delete(evalKey);
    this.viewStates.set(evalKey, entry);
    while (this.viewStates.size > LIVE_SNAPSHOTS_MAX) {
      const oldest = this.viewStates.keys().next().value;
      if (oldest === undefined) break;
      this.viewStates.delete(oldest);
    }
  }

  private evictStaleViewStates(
    evaluatedCache: ReadonlyMap<string, EvaluatedView>,
    written: ReadonlySet<string> | null,
    writtenScopes: ReadonlyMap<string, Set<string> | null>,
  ): void {
    if (this.viewStates.size === 0) return;
    if (written === null) {
      for (const evalKey of [...this.viewStates.keys()]) {
        if (!evaluatedCache.has(evalKey)) this.viewStates.delete(evalKey);
      }
      return;
    }
    for (const [evalKey, entry] of [...this.viewStates]) {
      if (evaluatedCache.has(evalKey)) continue;
      let hit = false;
      for (const table of written) {
        if (!entry.tables.has(table)) continue;
        const dirtyKeys = writtenScopes.get(table);
        if (!dirtyKeys || !entry.scopes) {
          hit = true;
          break;
        }
        const wanted = entry.scopes.get(table);
        if (!wanted) {
          hit = true;
          break;
        }
        for (const k of wanted) {
          if (dirtyKeys.has(k)) {
            hit = true;
            break;
          }
        }
        if (hit) break;
      }
      if (hit) this.viewStates.delete(evalKey);
    }
  }

  // One in-flight read and one dirty bit per subscription. A busy subscription
  // never fans out reads or publishes an obsolete generation. On hibernation
  // its normal durable (view, args, deps) subscription still drives refresh.
  private readonly pendingReads = new Map<string, { again: boolean }>();

  private deferredView(socket: WebSocket, row: LiveSubRow, caller: OwnerCaller, now: number): boolean {
    const def = this.registry.views.get(row.view);
    if (!def || (!def.readAsync && !mayHaveDormant(row.view))) return false;
    const key = subKey(row.conn_id, row.sub_id);
    const running = this.pendingReads.get(key);
    if (running) {
      running.again = true;
      return true;
    }
    const read = (at: number): Promise<unknown> | undefined => {
      try {
        const args = def.parse(JSON.parse(row.args));
        const ctx = { ownerId: this.ownerIdOf(), caller, db: this.reader(`view:${row.view}`), env: this.env, now: at };
        const wake = prepareDormant(this.context(caller, at, undefined, undefined, `view:${row.view}`),row.view,args);
        if(wake) return wake.then(()=>def.readAsync?.(ctx,args as never) ?? def.read(ctx,args as never));
        return def.readAsync?.(ctx, args as never);
      } catch (error) {
        return Promise.reject(error);
      }
    };
    const first = read(now);
    if (!first) return false;
    const tables = def.tables ? new Set(this.staticViewTables(row.view, def.tables)) : null;
    this.viewDeps.set(key, { tables, clock: !!def.clock, at: now });
    const state = { again: false };
    this.pendingReads.set(key, state);
    const work = async () => {
      let result: Promise<unknown> | undefined = first;
      try {
        for (;;) {
          const value = result ? await result.then(
            (data) => ({ ok: true as const, jsonText: encodeJson(data) }),
            (error) => ({ ok: false as const, error: toBackendError(error) }),
          ) : this.evaluateView(row.view, row.args, caller, Date.now());
          if (this.pendingReads.get(key) !== state) return;
          const attachment = this.liveAttachment(socket);
          if (!attachment || attachment.connId !== row.conn_id || attachment.caller.expiresAtMs <= Date.now()) return;
          if (state.again) {
            state.again = false;
            result = read(Date.now());
            continue;
          }
          // The subscription can be replaced while awaiting I/O. Compare with
          // the most recently *sent* hash (including the last hot frame),
          // not the first invalidation's snapshot. Keep the async tag so a
          // return to hot cannot patch against an obsolete row cache.
          const current = this.loadLiveSubs().get(row.conn_id)?.get(row.sub_id);
          if (!current) return;
          const hashes = parseAttachmentHashes(attachment.hashes);
          const previous = current.hash ?? hashes[row.sub_id];
          const plain = value.ok ? valueHash(value.jsonText) : null;
          const hash = plain === null ? "@async" : `@async:${plain}`;
          if (previous !== hash) {
            if (attachment.hashesSpilled || current.hash !== null) {
              this.sql.exec("UPDATE owner_live_subs SET hash = ? WHERE conn_id = ? AND sub_id = ?", hash, row.conn_id, row.sub_id);
              current.hash = hash;
            } else {
              hashes[row.sub_id] = hash;
              if (!trySerializeAttachment(socket, { ...attachment, hashes: JSON.stringify(hashes) })) {
                const { hashes: _dropped, ...base } = attachment;
                this.spillSocketHashesToSql(socket, base, row.conn_id, hashes, new Set([row.sub_id]));
              }
            }
          }
          if (value.ok) {
            if (previous !== hash && previous !== plain) this.sendValueFrame(socket, row.sub_id, value.jsonText);
          } else this.send(socket, { t: "error", id: row.sub_id, error: value.error });
          return;
        }
      } finally {
        if (this.pendingReads.get(key) === state) this.pendingReads.delete(key);
      }
    };
    this.ctx.waitUntil(work());
    return true;
  }
  private evaluateView(
    view: string,
    argsJson: string,
    caller: OwnerCaller,
    now: number,
    stats: { rowsRead: number } = { rowsRead: 0 },
    delta?: FlushDelta,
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
        db: this.trackingReader(`view:${view}`, tables, stats),
        env: this.env,
        get now() {
          clock = true;
          return now;
        },
      };
      const inc = incrementalViews.get(view);
      let value: unknown;
      if (inc) {
        const evalKey = evalKeyOf(view, argsJson, caller.subject);
        const cached = delta ? this.viewStates.get(evalKey) : undefined;
        let next: { value: unknown; state: unknown } | null = null;
        if (cached && delta) {
          next = inc.apply(viewContext, args, cached.state, delta);
          if (next) {
            for (const t of cached.tables) tables.add(t);
            if (cached.clock) clock = true;
          }
        }
        if (!next) {
          tables.clear();
          clock = false;
          next = inc.init(viewContext, args);
        }
        if (def.tables) {
          for (const t of this.staticViewTables(view, def.tables)) tables.add(t);
        }
        value = next.value;
        let scopesMap: Map<string, Set<string>> | null = null;
        if (def.scopes) {
          const entries = def.scopes(args as never);
          if (entries.length > 0) {
            scopesMap = new Map();
            for (const entry of entries) {
              const t = entry.table.toLowerCase();
              let set = scopesMap.get(t);
              if (!set) {
                set = new Set();
                scopesMap.set(t, set);
              }
              set.add(entry.key);
            }
          }
        }
        this.setCachedViewState(evalKey, {
          state: next.state,
          tables: new Set(tables),
          clock,
          at: now,
          scopes: scopesMap,
        });
      } else {
        value = def.read(viewContext, args as never);
        if (def.tables) {
          for (const t of this.staticViewTables(view, def.tables)) tables.add(t);
        }
      }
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
      if (incrementalViews.has(view)) {
        this.viewStates.delete(evalKeyOf(view, argsJson, caller.subject));
      }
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

  /**
   * The earliest run time of each job kind (the gate's alarm guard judges each kind by itself),
   * and `live`: the running-job recheck and live socket auth deadlines.
   */
  nextDeadlines(): { live: number; kinds: Map<string, number> } {
    this.ensureSchema();
    const kinds = this.kindDeadlines();
    let live = Number.POSITIVE_INFINITY;
    if (this.runningJobs.size > 0) live = Date.now() + RUNNING_JOB_RECHECK_MS;
    for (const socket of this.liveSockets()) {
      const attachment = this.liveAttachment(socket);
      if (attachment) live = Math.min(live, liveAuthDeadline(attachment));
    }
    return { live, kinds };
  }

  /** Kinds the gate's alarm guard has backed off. They wait while every other kind keeps running. */
  holdJobKinds(kinds: ReadonlyMap<string, number>, all: number): void {
    this.jobHolds = kinds;
    this.jobHoldAll = all;
  }

  /**
   * How each kind's runs since the last call ended: `progress` (wrote rows or moved its payload
   * cursor), `done` (finished without bringing its kind back within JOB_SOON_MS), or `loop` (anything
   * else). One run of a kind that progressed or looped outweighs its runs that were done.
   */
  takeJobOutcomes(): Map<string, JobOutcome> {
    const outcomes = this.jobOutcomes;
    this.jobOutcomes = new Map();
    return outcomes;
  }

  /**
   * Each kind's earliest job that is not running, one step per kind along owner_jobs_kind_run_at:
   * the cost follows the number of kinds, not the number of jobs.
   */
  private kindDeadlines(): Map<string, number> {
    const kinds = new Map<string, number>();
    const running = JSON.stringify([...this.runningJobs]);
    let after = "";
    for (;;) {
      const row = this.sql
        .exec<{ kind: string; at: number | null }>(
          `SELECT o.kind AS kind,
                  (SELECT j.run_at FROM owner_jobs AS j
                    WHERE j.kind = o.kind AND j.id NOT IN (SELECT value FROM json_each(?))
                    ORDER BY j.run_at LIMIT 1) AS at
             FROM owner_jobs AS o WHERE o.kind > ? ORDER BY o.kind LIMIT 1`,
          running,
          after,
        )
        .toArray()[0];
      if (!row) break;
      if (row.at !== null) kinds.set(row.kind, row.at);
      after = row.kind;
    }
    return kinds;
  }

  /** Kinds held now, or null while every kind is held. */
  private heldJobKinds(now: number): Set<string> | null {
    if (this.jobHoldAll > now) return null;
    const held = new Set<string>();
    for (const [kind, until] of this.jobHolds) if (until > now) held.add(kind);
    return held;
  }

  /** Due jobs in run order. With kinds held, read each other due kind by index instead of skipping held rows. */
  private dueJobs(now: number, held: Set<string>, limit: number): JobRow[] {
    if (held.size === 0) {
      return this.sql
        .exec<JobRow>("SELECT * FROM owner_jobs WHERE run_at <= ? ORDER BY run_at LIMIT ?", now, limit)
        .toArray();
    }
    const due: JobRow[] = [];
    for (const [kind, at] of this.kindDeadlines()) {
      if (at > now || held.has(kind)) continue;
      due.push(
        ...this.sql
          .exec<JobRow>(
            "SELECT * FROM owner_jobs WHERE kind = ? AND run_at <= ? ORDER BY run_at LIMIT ?",
            kind,
            now,
            limit,
          )
          .toArray(),
      );
    }
    return due.sort((a, b) => a.run_at - b.run_at).slice(0, limit);
  }

  private jobHolds: ReadonlyMap<string, number> = new Map();
  private jobHoldAll = 0;
  private jobOutcomes = new Map<string, JobOutcome>();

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

  async runDueJobs(now = Date.now(), dispatchesLeft = DISPATCHES_PER_DRAIN): Promise<number> {
    this.ensureSchema();
    this.dropJobsOfClosedAccount();
    const ran = new Set<string>();
    for (let pass = 0; pass < JOB_MAX_PASSES && dispatchesLeft > 0; pass += 1) {
      const passNow = Math.max(now, Date.now());
      const held = this.heldJobKinds(passNow);
      if (held === null) break;
      const due = this.dueJobs(passNow, held, JOB_BATCH + ran.size)
        .filter((job) => !ran.has(job.id) && !this.runningJobs.has(job.id))
        .slice(0, JOB_BATCH);
      if (due.length === 0) break;
      for (const job of due) {
        if (this.runningJobs.has(job.id)) continue;
        ran.add(job.id);
        this.runningJobs.add(job.id);
        try {
          await this.runJob(job, passNow);
        } finally {
          this.runningJobs.delete(job.id);
        }
        if (job.kind === "agentThreads.dispatch" && --dispatchesLeft === 0) break;
      }
    }
    this.flush();
    return dispatchesLeft;
  }

  private readonly runningJobs = new Set<string>();

  /** A closed (deleted) account stops acting: jobs that deliver, dispatch, wake or notify on its behalf (helper reports,
   *  helper runs and their liveness checks, schedules, email, pushes) are dropped, since each would only be refused, again
   *  and again. Erase and cleanup jobs keep running: the purge itself queues some of them. */
  private dropJobsOfClosedAccount(): void {
    const closed = this.sql.exec<{ closed: number }>("SELECT closed FROM owner_state WHERE id = 1").toArray()[0];
    if (closed?.closed !== 1) return;
    const kinds = this.sql
      .exec<{ kind: string; n: number }>(`SELECT kind, count(*) AS n FROM owner_jobs WHERE ${ACTING_JOBS} GROUP BY kind`)
      .toArray();
    if (kinds.length === 0) return;
    this.sql.exec(`DELETE FROM owner_jobs WHERE ${ACTING_JOBS}`);
    this.deadlinesDirty = true;
    this.log("info", "owner_jobs_dropped_closed", { kinds: Object.fromEntries(kinds.map(({ kind, n }) => [kind, n])) });
  }

  /** Progress: rows written besides job rows, or the cursor in its own payload moved. Done: its own
   *  row is left as it was (deleted after this), and it scheduled nothing of its kind due soon. */
  private noteJobOutcome(job: JobRow, watch: JobRunWatch, now: number): void {
    const after = this.sql
      .exec<{ payload: string; run_at: number; stamp: string | null }>(
        "SELECT payload, run_at, stamp FROM owner_jobs WHERE id = ?",
        job.id,
      )
      .toArray()[0];
    const moved = watch.rows > 0 || (after !== undefined && after.payload !== job.payload);
    const rearmedSoon =
      after !== undefined &&
      (after.run_at !== job.run_at || after.stamp !== job.stamp) &&
      after.run_at < now + JOB_SOON_MS;
    const outcome: JobOutcome = moved ? "progress" : rearmedSoon || watch.soon || watch.jobs ? "loop" : "done";
    const prior = this.jobOutcomes.get(job.kind);
    if (prior === undefined || JOB_OUTCOME_RANK[outcome] > JOB_OUTCOME_RANK[prior]) {
      this.jobOutcomes.set(job.kind, outcome);
    }
  }

  private async runJob(job: JobRow, now: number): Promise<void> {
    const def = this.registry.jobs.get(job.kind);
    if (!def) {
      this.log("error", "owner_job_unknown", { id: job.id, kind: job.kind });
      this.sql.exec("DELETE FROM owner_jobs WHERE id = ?", job.id);
      return;
    }
    // A job deleted or rescheduled since this drain listed it (an account erase, a cancel) no longer runs.
    if (
      this.sql
        .exec("SELECT 1 AS found FROM owner_jobs WHERE id = ? AND run_at = ? AND stamp IS ?", job.id, job.run_at, job.stamp)
        .toArray().length === 0
    ) {
      return;
    }
    try {
      const watch: JobRunWatch = { kind: job.kind, id: job.id, now, rows: 0, jobs: false, soon: false };
      const ctx = this.context(null, now, undefined, watch, `job:${job.kind}`), payload = JSON.parse(job.payload);
      const wake = prepareDormant(ctx,job.kind,payload);
      if(wake) await wake;
      await def.run(ctx,payload);
      this.noteJobOutcome(job, watch, now);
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
