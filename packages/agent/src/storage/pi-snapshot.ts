import { Database } from "bun:sqlite";
import { constants } from "node:fs";
import { copyFile, open, rename, rm, stat } from "node:fs/promises";
import { CURRENT_SQLITE_SCHEMA_VERSION } from "@earendil-works/pi-durable/storage/sqlite";
import { LiveDoc } from "@earendil-works/pi-durable";
import { PI_PLAIN_TEXT_SCHEMA, piLiveWayBack, piWayBackStatements } from "./pi-way-back.ts";

/**
 * pi-durable 1.4 and later migrate a conversation's SQLite file from schema
 * version 1 (what 1.1.0 wrote) to 2 the first time they open it, and 1.1.0
 * refuses a version 2 file.
 */

export const PI_SNAPSHOT_SUFFIX = ".pi-1.1.0";
const PRE_UPGRADE_SCHEMA = 1;
const SQLITE_HEADER_BYTES = 100;
const SQLITE_MAGIC = Buffer.from("SQLite format 3\0", "ascii");
const SQLITE_USER_VERSION_OFFSET = 60;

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

const readHeaderUserVersion = async (path: string): Promise<number | "missing" | undefined> => {
  let handle;
  try {
    handle = await open(path, "r");
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return "missing";
    return undefined;
  }
  try {
    const header = Buffer.allocUnsafe(SQLITE_HEADER_BYTES);
    const { bytesRead } = await handle.read(header, 0, SQLITE_HEADER_BYTES, 0);
    if (bytesRead < SQLITE_HEADER_BYTES) return undefined;
    if (header.compare(SQLITE_MAGIC, 0, SQLITE_MAGIC.length, 0, SQLITE_MAGIC.length) !== 0) return undefined;
    return header.readUInt32BE(SQLITE_USER_VERSION_OFFSET);
  } catch {
    return undefined;
  } finally {
    await handle.close();
  }
};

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

export async function stepBackPiSchema(path: string): Promise<"stepped-back" | "none"> {
  const live = piLiveWayBack(LiveDoc.definition.version);
  if (piWayBackStatements(PI_PLAIN_TEXT_SCHEMA, CURRENT_SQLITE_SCHEMA_VERSION) === undefined && live === undefined) return "none";
  if (path === ":memory:" || !(await exists(path))) return "none";
  const database = new Database(path, { readwrite: true, create: false });
  try {
    const stored = schemaVersion(database);
    if (stored === undefined) return "none";
    const schema = piWayBackStatements(stored, CURRENT_SQLITE_SCHEMA_VERSION);
    const liveStatements = live !== undefined && database.query(live.pending).get() !== null ? live.statements : undefined;
    if (!schema && !liveStatements) return "none";
    database.transaction(() => {
      for (const statement of schema ?? []) database.run(statement);
      for (const statement of liveStatements ?? []) database.run(statement);
      if (schema) database.run(`PRAGMA user_version = ${CURRENT_SQLITE_SCHEMA_VERSION}`);
    }).immediate();
    return "stepped-back";
  } finally {
    database.close();
  }
}
export async function snapshotBeforePiUpgrade(path: string): Promise<"taken" | "kept" | "none"> {
  if (path === ":memory:") return "none";
  const headerVersion = await readHeaderUserVersion(path);
  if (headerVersion === "missing") return "none";
  const snapshot = `${path}${PI_SNAPSHOT_SUFFIX}`;
  if (await exists(snapshot)) return "kept";
  if (typeof headerVersion === "number" && headerVersion > PRE_UPGRADE_SCHEMA && !(await nonEmpty(`${path}-wal`))) {
    return "none";
  }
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

