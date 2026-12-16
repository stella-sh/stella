import { OWNER_FENCE_KEY } from "../owner-fence.js";
import {
  ALARM_BACKOFF_KEY,
  ALARM_HOT_STREAK_KEY,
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
  ALARM_BACKOFF_KEY,
]);

const CHUNK_ROWS = 500;
const PASS_BUDGET_MS = 2_000;

export type EraseProgress = { done: boolean; rows: number; keys: number; tables: string[] };

const quoted = (name: string): string => `"${name.replaceAll('"', '""')}"`;

const yieldToOthers = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

/**
 * Erases up to PASS_BUDGET_MS of rows in chunks of CHUNK_ROWS, letting other requests in between chunks. Safe to
 * interrupt and repeat: each chunk is a plain DELETE, and a later pass carries on from whatever is left. Returns
 * done once nothing but the kept tables and keys remains.
 */
export const eraseClosedOwner = async (storage: DurableObjectStorage): Promise<EraseProgress> => {
  const startedAt = Date.now();
  const sql = storage.sql;
  const progress: EraseProgress = { done: false, rows: 0, keys: 0, tables: [] };
  const over = () => Date.now() - startedAt > PASS_BUDGET_MS;
  const tables = sql
    .exec<{ name: string; sql: string | null }>(
      "SELECT name, sql FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' ORDER BY name",
    )
    .toArray();
  const virtual = tables.filter((table) => /^CREATE\s+VIRTUAL\s+TABLE/iu.test(table.sql ?? "")).map(({ name }) => name);
  const shadow = (name: string) => virtual.some((owner) => name.startsWith(`${owner}_`));
  for (const { name } of tables) {
    if (name in KEPT_AFTER_DELETION || shadow(name)) continue;
    const keep = name === "owner_jobs" ? ` WHERE id <> '${ACCOUNT_PURGE_JOB_ID}'` : "";
    const remaining = () =>
      sql.exec<{ n: number }>(`SELECT COUNT(*) AS n FROM (SELECT 1 FROM ${quoted(name)}${keep} LIMIT 1)`).one().n;
    if (remaining() === 0) continue;
    progress.tables.push(name);
    if (virtual.includes(name)) {
      sql.exec(`DELETE FROM ${quoted(name)}`);
      continue;
    }
    let rowid = true;
    while (remaining() > 0) {
      const before = sql.exec<{ n: number }>(`SELECT total_changes() AS n`).one().n;
      if (rowid) {
        try {
          sql.exec(
            `DELETE FROM ${quoted(name)} WHERE rowid IN (SELECT rowid FROM ${quoted(name)}${keep} LIMIT ${CHUNK_ROWS})`,
          );
        } catch {
          rowid = false; // WITHOUT ROWID: one statement for the table.
        }
      }
      if (!rowid) sql.exec(`DELETE FROM ${quoted(name)}${keep}`);
      progress.rows += sql.exec<{ n: number }>(`SELECT total_changes() AS n`).one().n - before;
      if (over()) return progress;
      await yieldToOthers();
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
  }
  // Rows written between chunks (a late writer that got in while this pass yielded) keep the erase pending.
  for (const { name } of tables) {
    if (name in KEPT_AFTER_DELETION || shadow(name)) continue;
    const keep = name === "owner_jobs" ? ` WHERE id <> '${ACCOUNT_PURGE_JOB_ID}'` : "";
    if (sql.exec(`SELECT 1 AS found FROM ${quoted(name)}${keep} LIMIT 1`).toArray().length > 0) return progress;
  }
  if ([...storage.kv.list()].some(([key]) => !KEPT_KEYS_AFTER_DELETION.has(key))) return progress;
  sql.exec("UPDATE owner_state SET is_anonymous = 0, identity_level = 1, deletion_hold = 0 WHERE id = 1");
  progress.done = true;
  return progress;
};