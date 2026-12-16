import { OWNER_FENCE_KEY } from "../owner-fence.js";
import {
  ALARM_BACKOFF_KEY,
  ALARM_BACKOFF_BY_SOURCE_KEY,
  ALARM_HOT_STREAK_KEY,
  ALARM_HOT_STREAK_BY_SOURCE_KEY,
  ALARM_RECENT_FIRES_KEY,
  WORLD_MEMORY_EMPTY_KEY,
} from "./constants.js";
import { ACCOUNT_PURGE_JOB_ID } from "../owner-store/domains/account.js";

/**
 * Account deletion's last step. Every table and storage key in the owner's object is erased unless it is listed
 * here, so a table or key added later is erased by default. What stays holds no user content: it is the deletion
 * marker, schema and migration state, and the fence that refuses late writes.
 */
export const KEPT_AFTER_DELETION: Readonly<Record<string, string>> = {
  _owner_migrations: "applied migration ids and writer-floor rows; a Worker below the floor must keep refusing this owner",
  owner_schema_baseline: "which migrations the schema snapshot covered (migration ids)",
  gate_schema_state: "the gate's schema version",
  owner_fence_schema_migrations: "the purge fence's schema version",
  owner_model_grant_schema_migrations: "the model-grant store's schema version",
  owner_state: "the deletion marker: closed and not writable, so late calls, events and completions are refused",
  owner_fence_leases: "purge fence leases (lease, turn and session ids; empty once the purge has drained turns)",
  owner_model_grant_fence_barrier: "a pending fence begin to replay (fence ids only)",
};

/**
 * Storage keys kept after deletion: the permanent purge fence (generation and state), and flags the object writes
 * for itself whenever it wakes (alarm pacing timestamps, an empty-memory flag), which hold no user content.
 */
export const KEPT_KEYS_AFTER_DELETION: ReadonlySet<string> = new Set([
  OWNER_FENCE_KEY,
  WORLD_MEMORY_EMPTY_KEY,
  ALARM_RECENT_FIRES_KEY,
  ALARM_HOT_STREAK_KEY,
  ALARM_HOT_STREAK_BY_SOURCE_KEY,
  ALARM_BACKOFF_KEY,
  ALARM_BACKOFF_BY_SOURCE_KEY,
]);

const CHUNK_ROWS = 500;
const PASS_BUDGET_MS = 2_000;

export type EraseProgress = { done: boolean; rows: number; keys: number; tables: string[] };

const quoted = (name: string): string => `"${name.replaceAll('"', '""')}"`;

const yieldToOthers = (): Promise<void> => scheduler.wait(0);

/**
 * The erase checks for itself, before its first delete and again after every yield, that this account is being
 * deleted. A live account, one being reset, or one whose deletion was cleared meanwhile is never touched.
 */
const assertDeleting = (sql: SqlStorage): void => {
  const state = sql
    .exec<{ closed: number; purge_mode: string | null }>("SELECT closed, purge_mode FROM owner_state WHERE id = 1")
    .toArray()[0];
  if (state?.closed !== 1 || state.purge_mode !== "delete") {
    throw new Error("Refusing to erase the account database: this account is not being deleted.");
  }
};

/** What one chunk deletes by: rowid, or a WITHOUT ROWID table's primary key columns. */
const chunkKey = (sql: SqlStorage, name: string, ddl: string | null): string => {
  if (!/\bWITHOUT\s+ROWID\b/iu.test(ddl ?? "")) return "rowid";
  const columns = sql
    .exec<{ name: string; pk: number }>(`PRAGMA table_info(${quoted(name)})`)
    .toArray()
    .filter((column) => column.pk > 0)
    .sort((left, right) => left.pk - right.pk)
    .map((column) => quoted(column.name));
  if (columns.length === 0) throw new Error(`${name} has no primary key to erase by.`);
  return columns.length === 1 ? columns[0]! : `(${columns.join(", ")})`;
};
/**
 * Erases up to PASS_BUDGET_MS of rows in chunks of CHUNK_ROWS, letting other requests in between chunks. Safe to
 * interrupt and repeat: each chunk is a plain DELETE, and a later pass carries on from whatever is left. Returns
 * done once nothing but the kept tables and keys remains.
 */
export const eraseClosedOwner = async (storage: DurableObjectStorage): Promise<EraseProgress> => {
  const startedAt = Date.now();
  const sql = storage.sql;
  assertDeleting(sql);
  const progress: EraseProgress = { done: false, rows: 0, keys: 0, tables: [] };
  const over = () => Date.now() - startedAt > PASS_BUDGET_MS;
  const tables = sql
    .exec<{ name: string; sql: string | null }>(
      "SELECT name, sql FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' ORDER BY name",
    )
    .toArray();
  const virtual = tables.filter((table) => /^CREATE\s+VIRTUAL\s+TABLE/iu.test(table.sql ?? "")).map(({ name }) => name);
  const shadow = (name: string) => virtual.some((owner) => name.startsWith(`${owner}_`));
  for (const { name, sql: ddl } of tables) {
    if (name in KEPT_AFTER_DELETION || shadow(name)) continue;
    const keep = name === "owner_jobs" ? ` WHERE id <> '${ACCOUNT_PURGE_JOB_ID}'` : "";
    const remaining = () =>
      sql.exec<{ n: number }>(`SELECT COUNT(*) AS n FROM (SELECT 1 FROM ${quoted(name)}${keep} LIMIT 1)`).one().n;
    if (remaining() === 0) continue;
    progress.tables.push(name);
    // Every table goes in bounded chunks, WITHOUT ROWID and virtual ones included: one statement over millions of
    // rows would hold the object and could hit the CPU limit, roll back and never finish.
    const key = chunkKey(sql, name, ddl);
    const columns = key.startsWith("(") ? key.slice(1, -1) : key;
    while (remaining() > 0) {
      const before = sql.exec<{ n: number }>(`SELECT total_changes() AS n`).one().n;
      sql.exec(
        `DELETE FROM ${quoted(name)} WHERE ${key} IN (SELECT ${columns} FROM ${quoted(name)}${keep} LIMIT ${CHUNK_ROWS})`,
      );
      progress.rows += sql.exec<{ n: number }>(`SELECT total_changes() AS n`).one().n - before;
      if (over()) return progress;
      await yieldToOthers();
      assertDeleting(sql);
    }
  }
  for (;;) {
    const keys: string[] = [];
    for (const [key] of storage.kv.list()) {
      if (!KEPT_KEYS_AFTER_DELETION.has(key)) keys.push(key);
      if (keys.length >= CHUNK_ROWS) break;
    }
    if (keys.length === 0) break;
    for (const key of keys) storage.kv.delete(key);
    progress.keys += keys.length;
    if (over()) return progress;
    await yieldToOthers();
    assertDeleting(sql);
  }
  // Rows written between chunks (a late writer that got in while this pass yielded) keep the erase pending.
  for (const { name } of tables) {
    if (name in KEPT_AFTER_DELETION || shadow(name)) continue;
    const keep = name === "owner_jobs" ? ` WHERE id <> '${ACCOUNT_PURGE_JOB_ID}'` : "";
    if (sql.exec(`SELECT 1 AS found FROM ${quoted(name)}${keep} LIMIT 1`).toArray().length > 0) return progress;
  }
  if ([...storage.kv.list()].some(([key]) => !KEPT_KEYS_AFTER_DELETION.has(key))) return progress;
  assertDeleting(sql);
  sql.exec("UPDATE owner_state SET is_anonymous = 0, identity_level = 1, deletion_hold = 0 WHERE id = 1");
  progress.done = true;
  return progress;
};