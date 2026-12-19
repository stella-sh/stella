import { plugin } from "bun";
import { Database } from "bun:sqlite";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

// Bun has no cloudflare:* modules; the owner registry only needs them to resolve.
plugin({
  name: "cloudflare-modules",
  setup(build) {
    build.module("cloudflare:workers", () => ({
      loader: "object",
      exports: { DurableObject: class {}, WorkerEntrypoint: class {}, RpcTarget: class {}, env: {}, waitUntil: () => {} },
    }));
  },
});

const { ownerRegistry } = await import("../src/owner-store/domains.ts");
const { SCHEMA_CHANGE, ensurePlatformSchema, migrationHash } = await import("../src/owner-store/owner-schema.ts");
type SchemaExec = import("../src/owner-store/owner-schema.ts").SchemaExec;
type OwnerSchemaSnapshot = import("../src/owner-store/owner-schema.ts").OwnerSchemaSnapshot;

const outputPath = path.resolve(import.meta.dirname, "../src/owner-store/schema-snapshot.generated.ts");
const drivePath = path.resolve(import.meta.dirname, "../src/owner-store/drive-schema.generated.ts");
const OBJECT_ORDER: Record<string, number> = { table: 0, index: 1, view: 2, trigger: 3 };

type MasterRow = { type: string; name: string; tbl_name: string; sql: string | null };

const execOf = (db: Database): SchemaExec => (query, ...params) =>
  db.query(query).all(...(params as Array<string | number | null>)) as ReturnType<SchemaExec>;

const masterRows = (db: Database): MasterRow[] =>
  db.query("SELECT type, name, tbl_name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY rowid").all() as MasterRow[];

const platformDb = (): { db: Database; platform: Set<string> } => {
  const db = new Database(":memory:");
  ensurePlatformSchema(execOf(db));
  return { db, platform: new Set(masterRows(db).map((row) => row.name)) };
};

const replay = () => {
  const { db, platform } = platformDb();
  const seeds: string[] = [];
  for (const migration of ownerRegistry.migrations) {
    for (const statement of migration.statements) {
      const { changes } = db.run(statement);
      if (!SCHEMA_CHANGE.test(statement) && changes > 0) seeds.push(statement);
    }
  }
  return { db, platform, seeds };
};

const build = (snapshot: OwnerSchemaSnapshot): Database => {
  const { db } = platformDb();
  for (const statement of [...snapshot.ddl, ...snapshot.seeds]) db.run(statement);
  return db;
};

const tableRows = (db: Database): Map<string, string[]> => {
  const tables = new Map<string, string[]>();
  for (const { name } of db.query("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all() as Array<{ name: string }>) {
    const rows = db.query(`SELECT * FROM "${name}"`).all() as Array<Record<string, unknown>>;
    tables.set(name, rows.map((row) => JSON.stringify(row)).sort());
  }
  return tables;
};

const sameRows = (a: string[], b: string[]): boolean => a.length === b.length && a.every((row, index) => row === b[index]);

const columnValues = (rows: string[], column: string): string[] =>
  rows.map((row) => JSON.stringify((JSON.parse(row) as Record<string, unknown>)[column])).sort();

const volatileColumns = (a: string[], b: string[]): Set<string> =>
  new Set(
    Object.keys(JSON.parse(a[0] ?? "{}") as Record<string, unknown>).filter(
      (column) => !sameRows(columnValues(a, column), columnValues(b, column)),
    ),
  );

const masked = (rows: string[], volatile: Set<string>): string[] =>
  rows
    .map((row) => {
      const value = JSON.parse(row) as Record<string, unknown>;
      for (const column of volatile) value[column] = value[column] === null ? null : `<${typeof value[column]}>`;
      return JSON.stringify(value);
    })
    .sort();

const first = replay();
const second = replay();
const objects = masterRows(first.db)
  .filter((row) => row.sql !== null && !first.platform.has(row.name))
  .map((row, index) => ({ ...row, index }))
  .sort((a, b) => (OBJECT_ORDER[a.type] ?? 9) - (OBJECT_ORDER[b.type] ?? 9) || a.index - b.index);

const snapshot: OwnerSchemaSnapshot = {
  migrations: ownerRegistry.migrations.map((migration) => [migration.id, migrationHash(migration)] as const),
  tables: objects.filter((row) => row.type === "table").map((row) => row.name),
  ddl: objects.map((row) => row.sql as string),
  seeds: first.seeds,
};

const problems: string[] = [];
const built = build(snapshot);
const schemaOf = (db: Database) =>
  masterRows(db)
    .map((row) => JSON.stringify(row))
    .sort();
if (!sameRows(schemaOf(first.db), schemaOf(built))) problems.push("the snapshot schema differs from the replayed one");
for (const table of snapshot.tables) {
  const info = (db: Database) => JSON.stringify(db.query(`SELECT * FROM pragma_table_xinfo('${table}')`).all());
  if (info(first.db) !== info(built)) problems.push(`${table}: columns differ`);
}
const replayed = tableRows(first.db);
const repeated = tableRows(second.db);
const fromSnapshot = tableRows(built);
for (const [table, rows] of replayed) {
  const volatile = volatileColumns(rows, repeated.get(table) ?? []);
  if (!sameRows(masked(rows, volatile), masked(fromSnapshot.get(table) ?? [], volatile))) {
    problems.push(`${table}: snapshot rows differ from replayed rows`);
  }
}
for (const table of fromSnapshot.keys()) {
  if (!replayed.has(table)) problems.push(`${table}: exists only in the snapshot`);
}
if (problems.length > 0) {
  console.error(`[owner-schema-snapshot] The snapshot would not match a replay:\n- ${problems.join("\n- ")}`);
  process.exit(1);
}

const list = (values: readonly unknown[]) =>
  values.length === 0 ? "[]" : `[\n${values.map((value) => `    ${JSON.stringify(value)},`).join("\n")}\n  ]`;
const output = `/* Generated by scripts/owner-schema-snapshot.ts. Do not edit. */
import type { OwnerSchemaSnapshot } from "./owner-schema.js";

export const OWNER_SCHEMA_SNAPSHOT: OwnerSchemaSnapshot = {
  migrations: ${list(snapshot.migrations)},
  tables: ${list(snapshot.tables)},
  ddl: ${list(snapshot.ddl)},
  seeds: ${list(snapshot.seeds)},
};
`;

// A moved Drive keeps the same tables in a Worker where every kilobyte adds to the time a sleeping store takes to wake.
const driveOutput = `/* Generated by scripts/owner-schema-snapshot.ts. Do not edit. */
/** Drive's own tables, indexes and triggers. */
export const DRIVE_DDL: readonly string[] = ${list(snapshot.ddl.filter((sql) => /^CREATE (TABLE|(?:UNIQUE )?INDEX|TRIGGER) "?drive_/.test(sql)))};
`;

if (process.argv.includes("--check")) {
  const current = readFileSync(outputPath, "utf8");
  if (current !== output || readFileSync(drivePath, "utf8") !== driveOutput) {
    console.error("[owner-schema-snapshot] a generated schema is stale. Run: bun workers/cloud-builder/scripts/owner-schema-snapshot.ts");
    process.exit(1);
  }
  console.log(`[owner-schema-snapshot] up to date (${snapshot.migrations.length} migrations, ${snapshot.ddl.length} objects)`);
} else {
  writeFileSync(outputPath, output);
  writeFileSync(drivePath, driveOutput);
  console.log(`[owner-schema-snapshot] wrote ${snapshot.migrations.length} migrations, ${snapshot.ddl.length} objects, ${snapshot.seeds.length} seeds`);
}
