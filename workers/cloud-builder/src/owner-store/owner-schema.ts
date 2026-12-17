import type { Migration, OwnerDbReader, OwnerRegistry, SqlValue } from "./registry.js";
import { OWNER_SCHEMA_SNAPSHOT } from "./schema-snapshot.generated.js";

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

export const CONTRACTING_STATEMENT = /\bDROP\s+(?:TABLE|COLUMN)\b|\bRENAME\b/i;

export const SCHEMA_CHANGE = /^\s*(?:CREATE|DROP|ALTER)\b/i;

export const PLATFORM_DDL = [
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

/**
 * Each kind's earliest job in one index step, so the alarm guard's per-kind deadlines cost the
 * number of kinds, not the number of jobs. Additive: older code never names it and keeps running.
 */
export const OWNER_JOBS_KIND_INDEX_MIGRATION = {
  id: "system.2-owner-jobs-kind-run-at",
  statements: [`CREATE INDEX IF NOT EXISTS owner_jobs_kind_run_at ON owner_jobs (kind, run_at)`],
};

export const OWNER_JOB_STAMP_DDL = [
  `UPDATE owner_jobs SET stamp = lower(hex(randomblob(16))) WHERE stamp IS NULL`,
  `CREATE TRIGGER IF NOT EXISTS owner_jobs_stamp_insert AFTER INSERT ON owner_jobs
     WHEN NEW.stamp IS NULL
     BEGIN UPDATE owner_jobs SET stamp = lower(hex(randomblob(16))) WHERE id = NEW.id; END`,
  `CREATE TRIGGER IF NOT EXISTS owner_jobs_stamp_update AFTER UPDATE OF kind, run_at, payload, attempts ON owner_jobs
     WHEN NEW.stamp IS OLD.stamp
     BEGIN UPDATE owner_jobs SET stamp = lower(hex(randomblob(16))) WHERE id = NEW.id; END`,
];

export type SchemaRow = Record<string, SqlValue>;

export type SchemaExec = (query: string, ...params: SqlValue[]) => SchemaRow[];

export const ensurePlatformSchema = (exec: SchemaExec): void => {
  for (const statement of PLATFORM_DDL) exec(statement);
  const ledgerColumns = exec("SELECT name FROM pragma_table_info('_owner_migrations')");
  if (!ledgerColumns.some((column) => column.name === "contracts")) {
    exec("ALTER TABLE _owner_migrations ADD COLUMN contracts INTEGER NOT NULL DEFAULT 0");
  }
  const jobColumns = exec("SELECT name FROM pragma_table_info('owner_jobs')");
  if (!jobColumns.some((column) => column.name === "stamp")) {
    exec("ALTER TABLE owner_jobs ADD COLUMN stamp TEXT");
  }
  for (const statement of OWNER_JOB_STAMP_DDL) exec(statement);
};

export const migrationContracts = (migration: Migration): boolean =>
  migration.statements.some((statement) => CONTRACTING_STATEMENT.test(statement));

export const migrationHash = (migration: Pick<Migration, "id" | "statements">): string =>
  valueHash(`${migration.id}\u0000${migration.statements.join("\u0000")}`);

export type OwnerSchemaSnapshot = {
  migrations: ReadonlyArray<readonly [id: string, hash: string]>;
  tables: readonly string[];
  ddl: readonly string[];
  seeds: readonly string[];
};

export type SchemaSnapshotPlan =
  | { ok: true; covered: Migration[]; relations: readonly string[]; ddl: readonly string[]; seeds: readonly string[] }
  | { ok: false; reason: string };

const MIGRATION_RELATION =
  /\b(?:CREATE\s+(?:TEMP\s+|TEMPORARY\s+)?(?:TABLE|VIEW)\s+(?:IF\s+NOT\s+EXISTS\s+)?|DROP\s+(?:TABLE|VIEW)\s+(?:IF\s+EXISTS\s+)?|ALTER\s+TABLE\s+["`[]?[A-Za-z_][A-Za-z0-9_]*["`\]]?\s+RENAME\s+TO\s+)["`[]?([A-Za-z_][A-Za-z0-9_]*)/gi;

const planCache = new WeakMap<OwnerRegistry, SchemaSnapshotPlan>();

export const schemaSnapshotPlan = (
  registry: OwnerRegistry,
  snapshot: OwnerSchemaSnapshot = OWNER_SCHEMA_SNAPSHOT,
): SchemaSnapshotPlan => {
  const cached = snapshot === OWNER_SCHEMA_SNAPSHOT ? planCache.get(registry) : undefined;
  if (cached) return cached;
  const plan = buildPlan(registry, snapshot);
  if (snapshot === OWNER_SCHEMA_SNAPSHOT) planCache.set(registry, plan);
  return plan;
};

const buildPlan = (registry: OwnerRegistry, snapshot: OwnerSchemaSnapshot): SchemaSnapshotPlan => {
  if (snapshot.migrations.length === 0) return { ok: false, reason: "the snapshot covers no migrations" };
  const byId = new Map(registry.migrations.map((migration) => [migration.id, migration]));
  const covered = new Set<string>();
  for (const [id, hash] of snapshot.migrations) {
    const migration = byId.get(id);
    if (!migration) return { ok: false, reason: `the snapshot covers ${id}, which this Worker does not have` };
    if (migrationHash(migration) !== hash) return { ok: false, reason: `${id} changed after the snapshot was generated` };
    covered.add(id);
  }
  const coveredMigrations = registry.migrations.filter((migration) => covered.has(migration.id));
  const relations = new Set(snapshot.tables.map((name) => name.toLowerCase()));
  for (const migration of coveredMigrations) {
    for (const statement of migration.statements) {
      for (const match of statement.matchAll(MIGRATION_RELATION)) relations.add(match[1]!.toLowerCase());
    }
  }
  return {
    ok: true,
    covered: coveredMigrations,
    relations: [...relations],
    ddl: snapshot.ddl,
    seeds: snapshot.seeds,
  };
};

export const OWNER_BASELINE_LEDGER_ID = "owner.baseline";

export const OWNER_BASELINE_DDL = `CREATE TABLE owner_schema_baseline (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  migrations TEXT NOT NULL
)`;

export type LedgerRow = { id: string; contracts: number };

export const encodeBaseline = (migrations: readonly Migration[]): string =>
  JSON.stringify(migrations.map((migration) => [migration.id, migrationContracts(migration) ? 1 : 0]));

export const decodeBaseline = (raw: SqlValue | undefined): LedgerRow[] => {
  const parsed: unknown = typeof raw === "string" ? JSON.parse(raw) : null;
  if (!Array.isArray(parsed)) throw new Error(`Owner ledger has ${OWNER_BASELINE_LEDGER_ID} but no readable owner_schema_baseline row.`);
  return parsed.map((entry) => {
    if (!Array.isArray(entry) || typeof entry[0] !== "string" || (entry[1] !== 0 && entry[1] !== 1)) {
      throw new Error("owner_schema_baseline holds a malformed migration entry.");
    }
    return { id: entry[0], contracts: entry[1] };
  });
};

export const ownerMigrationAppliedAt = (db: OwnerDbReader, id: string): number | undefined => {
  const own = db.one<{ applied_at: number }>("SELECT applied_at FROM _owner_migrations WHERE id = ?", id);
  if (own) return own.applied_at;
  const baseline = db.one<{ applied_at: number }>(
    "SELECT applied_at FROM _owner_migrations WHERE id = ?",
    OWNER_BASELINE_LEDGER_ID,
  );
  if (!baseline) return undefined;
  const covered = db.one<{ found: number }>(
    "SELECT 1 AS found FROM owner_schema_baseline, json_each(owner_schema_baseline.migrations) WHERE json_extract(json_each.value, '$[0]') = ?",
    id,
  );
  return covered ? baseline.applied_at : undefined;
};
