import { Database } from "bun:sqlite";
import { stat } from "node:fs/promises";
import { CURRENT_SQLITE_SCHEMA_VERSION } from "@earendil-works/pi-durable/storage/sqlite";
import { LiveDoc } from "@earendil-works/pi-durable";
import { PI_PLAIN_TEXT_SCHEMA, piLiveWayBack, piWayBackStatements } from "./pi-way-back.ts";

/**
 * The way back from a newer pi-durable's storage, run before Pi opens a store in a build whose Pi pin went back (see
 * pi-way-back.ts). Snapshots before an upgrade and restores of a store newer than any way back are format-guard.ts's.
 * (Builds up to #103 kept one `<store>.pi-1.1.0` copy from before Pi 1.4's schema 2; nothing reads it.)
 */

const exists = async (path: string): Promise<boolean> =>
  stat(path).then(
    () => true,
    () => false,
  );

const schemaVersion = (database: Database): number | undefined => {
  const table = database
    .query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'durable_schema'")
    .get();
  if (!table) return undefined;
  return database.query<{ version: number }, []>("SELECT version FROM durable_schema WHERE singleton = 1").get()?.version;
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