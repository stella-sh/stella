import crypto from "node:crypto";
import { copyFile, cp, mkdir, readdir, rm, stat } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { ANTIGRAVITY_APP_DATA_DIR, antigravityTokenFile } from "./antigravity-cli-status.js";

const FORKS_DIR = path.join("stella", "forks");
const STALE_FORK_MS = 6 * 60 * 60_000;
const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9_-]*$/u;

type SnapshotDatabase = { exec(sql: string): unknown; prepare(sql: string): { all(): unknown[] }; close(): unknown };
type SnapshotDatabaseCtor = new (file: string, options: Record<string, boolean>) => SnapshotDatabase;

const requireRuntime = createRequire(import.meta.url);

/** The worker runs on Bun or on Node (Electron); each has its own SQLite builtin and spells "read-only" its own way. */
const openDatabase = (file: string, readOnly: boolean): SnapshotDatabase => {
  if (process.versions.bun) {
    const { Database } = requireRuntime("bun:sqlite") as { Database: SnapshotDatabaseCtor };
    return new Database(file, readOnly ? { readonly: true } : { readwrite: true, create: false });
  }
  const { DatabaseSync } = requireRuntime("node:sqlite") as { DatabaseSync: SnapshotDatabaseCtor };
  return new DatabaseSync(file, { readOnly });
};
const openReadOnly = (file: string): SnapshotDatabase => openDatabase(file, true);

const conversationFile = (home: string, sessionId: string) =>
  path.join(home, ANTIGRAVITY_APP_DATA_DIR, "conversations", `${sessionId}.db`);

const sqlString = (value: string) => `'${value.replaceAll("'", "''")}'`;

const removeQuietly = async (directory: string) => {
  // Windows can hold a file a moment after the process that had it open exits.
  await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch((error: unknown) => {
    console.warn("[antigravity-cli] couldn't remove a conversation copy", { directory, error: String(error) });
  });
};

const sweepStale = async (home: string) => {
  const root = path.join(home, FORKS_DIR);
  const names = await readdir(root).catch(() => [] as string[]);
  await Promise.all(
    names.map(async (name) => {
      const directory = path.join(root, name);
      const info = await stat(directory).catch(() => undefined);
      if (info && Date.now() - info.mtimeMs > STALE_FORK_MS) await removeQuietly(directory);
    }),
  );
};

export const antigravitySessionOnDisk = async (home: string, sessionId: string): Promise<boolean> =>
  SESSION_ID.test(sessionId) && (await stat(conversationFile(home, sessionId)).then((info) => info.isFile(), () => false));

/** What the CLI recorded in a conversation's last steps, as text. */
export const antigravityRecentSteps = (home: string, sessionId: string): string => {
  if (!SESSION_ID.test(sessionId)) return "";
  const db = openReadOnly(conversationFile(home, sessionId));
  try {
    db.exec("PRAGMA busy_timeout = 2000");
    const rows = db.prepare("SELECT step_payload FROM steps ORDER BY idx DESC LIMIT 3").all() as { step_payload: Uint8Array | null }[];
    return rows.reverse().map((row) => (row.step_payload ? Buffer.from(row.step_payload).toString("utf8") : "")).join("\n");
  } finally {
    db.close();
  }
};

/** Deletes a conversation Stella started, with what it worked on and its line in the list. */
export const removeAntigravitySession = async (home: string, sessionId: string): Promise<void> => {
  if (!SESSION_ID.test(sessionId)) return;
  const file = conversationFile(home, sessionId);
  const root = path.join(home, ANTIGRAVITY_APP_DATA_DIR);
  for (const gone of [file, `${file}-wal`, `${file}-shm`, path.join(root, "brain", sessionId)]) await removeQuietly(gone);
  const list = path.join(root, "conversation_summaries.db");
  if (!(await stat(list).then((info) => info.isFile(), () => false))) return;
  const db = openDatabase(list, false);
  try {
    db.exec("PRAGMA busy_timeout = 5000; PRAGMA secure_delete = ON");
    db.exec(`DELETE FROM conversation_summaries WHERE conversation_id = ${sqlString(sessionId)}`);
  } finally {
    db.close();
  }
};

export const forkAntigravitySession = async (home: string, sessionId: string): Promise<string | undefined> => {
  if (!(await antigravitySessionOnDisk(home, sessionId))) return undefined;
  void sweepStale(home);
  const fork = path.join(home, FORKS_DIR, crypto.randomUUID());
  try {
    const conversations = path.join(fork, ANTIGRAVITY_APP_DATA_DIR, "conversations");
    await mkdir(conversations, { recursive: true, mode: 0o700 });
    const source = openReadOnly(conversationFile(home, sessionId));
    try {
      source.exec("PRAGMA busy_timeout = 5000");
      source.exec(`VACUUM INTO ${sqlString(path.join(conversations, `${sessionId}.db`))}`);
    } finally {
      source.close();
    }
    await copyFile(antigravityTokenFile(home), antigravityTokenFile(fork)).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
    });
    return fork;
  } catch (error) {
    console.warn("[antigravity-cli] couldn't copy the conversation; writing it out instead", { sessionId, error: String(error) });
    await removeQuietly(fork);
    return undefined;
  }
};

export const antigravityForkConfig = async (home: string, fork: string): Promise<void> => {
  await cp(path.join(home, "config"), path.join(fork, "config"), { recursive: true, force: true });
};

export const removeAntigravityFork = (fork: string): Promise<void> => removeQuietly(fork);
