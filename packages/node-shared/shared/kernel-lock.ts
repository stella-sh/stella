import { createRequire } from "node:module";

/**
 * An exclusive claim the operating system releases with its holder: a SQLite
 * write transaction (`BEGIN IMMEDIATE`) on a lock database that never holds
 * data. SQLite keeps it with POSIX byte-range locks on macOS and Linux and
 * LockFileEx on Windows, which the kernel drops when the process exits or is
 * killed, so no contender ever has to decide that a holder is gone and move
 * its claim aside. Within one process a second connection is refused the same
 * way, so two holders in one process are excluded too.
 */
type LockDatabase = {
  exec(sql: string): void;
  close(): void;
};

type LockDatabaseCtor = new (filePath: string) => LockDatabase;

const requireRuntime = createRequire(import.meta.url);

let databaseCtor: LockDatabaseCtor | null = null;

const loadDatabaseCtor = (): LockDatabaseCtor => {
  if (databaseCtor) return databaseCtor;
  const ctor = process.versions.bun
    ? (requireRuntime("bun:sqlite") as { Database?: LockDatabaseCtor }).Database
    : (requireRuntime("node:sqlite") as { DatabaseSync?: LockDatabaseCtor }).DatabaseSync;
  if (typeof ctor !== "function") {
    throw new Error("Exclusive locks need Bun (bun:sqlite) or Node >= 22.5 (node:sqlite).");
  }
  databaseCtor = ctor;
  return ctor;
};

const isBusy = (error: unknown): boolean => {
  const failure = error as {
    code?: unknown;
    errno?: unknown;
    errcode?: unknown;
    message?: unknown;
  } | null;
  if (!failure) return false;
  if (failure.code === "SQLITE_BUSY" || failure.code === "SQLITE_LOCKED") return true;
  if (failure.errcode === 5 || failure.errcode === 6) return true;
  if (failure.errno === 5 || failure.errno === 6) return true;
  return typeof failure.message === "string" && /database (table )?is locked/i.test(failure.message);
};

export type KernelLockHold = {
  readonly release: () => void;
};

/** The lock database kept beside `lockFile`; it never holds rows. */
export const kernelLockPath = (lockFile: string) => `${lockFile}.sqlite`;

const closeQuietly = (database: LockDatabase) => {
  try {
    database.close();
  } catch {}
};

/**
 * Takes the exclusive claim on `lockFile` without waiting, or returns null
 * while another holder (in this or any other process) has it.
 */
export const tryHoldKernelLock = (lockFile: string): KernelLockHold | null => {
  const Database = loadDatabaseCtor();
  const database = new Database(kernelLockPath(lockFile));
  try {
    database.exec("PRAGMA busy_timeout = 0");
    database.exec("BEGIN IMMEDIATE");
  } catch (error) {
    closeQuietly(database);
    if (isBusy(error)) return null;
    throw error;
  }
  let released = false;
  return {
    release: () => {
      if (released) return;
      released = true;
      try {
        database.exec("ROLLBACK");
      } catch {}
      closeQuietly(database);
    },
  };
};
