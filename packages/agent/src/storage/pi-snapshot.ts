import { Database } from "bun:sqlite";
import { constants } from "node:fs";
import { copyFile, rename, rm, stat } from "node:fs/promises";
import { CURRENT_SQLITE_SCHEMA_VERSION } from "@earendil-works/pi-durable/storage/sqlite";
import { PI_PLAIN_TEXT_SCHEMA, piWayBackStatements } from "./pi-way-back.ts";

/**
 * pi-durable 1.4 and later migrate a conversation's SQLite file from schema
 * version 1 (what 1.1.0 wrote) to 2 the first time they open it, and 1.1.0
 * refuses a version 2 file.
 */

export const PI_SNAPSHOT_SUFFIX = ".pi-1.1.0";
const PRE_UPGRADE_SCHEMA = 1;

const exists = async (path: string): Promise<boolean> =>
  stat(path).then(
    () => true,
    () => false,
  );

const nonEmpty = async (path: string): Promise<boolean> =>
  stat(path).then(
    (info) => info.size > 0,
    () => false,
  );

const schemaVersion = (database: Database): number | undefined => {
  const table = database
    .query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'durable_schema'")
    .get();
  if (!table) return undefined;
  return database.query<{ version: number }, []>("SELECT version FROM durable_schema WHERE singleton = 1").get()?.version;
};

const cloneFile = async (from: string, to: string): Promise<void> => {
  const partial = `${to}.partial`;
  await rm(partial, { force: true });
  await copyFile(from, partial, constants.COPYFILE_FICLONE);
  await rename(partial, to);
};

/** Take a store pi-durable 1.8 upgraded back to what this build's pi-durable opens (`pi-way-back.ts`), before it opens it. */
export async function stepBackPiSchema(path: string): Promise<"stepped-back" | "none"> {
  if (piWayBackStatements(PI_PLAIN_TEXT_SCHEMA, CURRENT_SQLITE_SCHEMA_VERSION) === undefined) return "none";
  if (path === ":memory:" || !(await exists(path))) return "none";
  const database = new Database(path, { readwrite: true, create: false });
  try {
    const statements = piWayBackStatements(schemaVersion(database), CURRENT_SQLITE_SCHEMA_VERSION);
    if (!statements) return "none";
    database.transaction(() => {
      for (const statement of statements) database.run(statement);
    }).immediate();
    return "stepped-back";
  } finally {
    database.close();
  }
}

export async function snapshotBeforePiUpgrade(path: string): Promise<"taken" | "kept" | "none"> {
  if (path === ":memory:" || !(await exists(path))) return "none";
  const snapshot = `${path}${PI_SNAPSHOT_SUFFIX}`;
  if (await exists(snapshot)) return "kept";
  let version: number | undefined;
  const reader = new Database(path, { readonly: true, create: false });
  try {
    version = schemaVersion(reader);
  } finally {
    reader.close();
  }
  if (version !== PRE_UPGRADE_SCHEMA) return "none";
  const database = new Database(path, { readwrite: true, create: false });
  try {
    if (schemaVersion(database) !== PRE_UPGRADE_SCHEMA) return "none";
    database.run("PRAGMA wal_checkpoint(TRUNCATE)");
  } finally {
    database.close();
  }
  if (await nonEmpty(`${path}-wal`)) await cloneFile(`${path}-wal`, `${snapshot}-wal`);
  await cloneFile(path, snapshot);
  return "taken";
}

