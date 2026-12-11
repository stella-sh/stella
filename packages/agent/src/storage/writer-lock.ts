/**
 * One writer per conversation database.
 *
 * pi-durable keeps a database's state in memory (its next record ID, each loaded document, the streamed progress it
 * holds back for a moment) and assumes it is the only writer. Two runtimes writing one file break that: on 2026-12-02 a
 * headless runtime (Repair's Stella route) started on the data folder of a running Stella, ran its own crash recovery on the
 * chat that the running Stella was still streaming into and cleared the replies in flight, and the running Stella then
 * stored its held progress on top of them. Those deltas could never be replayed, so the chat's session failed on every
 * open and every task on the computer stopped.
 *
 * The lock is SQLite's own exclusive lock on a side file, held by one connection for as long as the database is open.
 * The operating system drops it with the process, so a crash never leaves it behind, and it works the same on macOS,
 * Linux and Windows. A second opener, in this process or another, waits for it and then gives up without touching the
 * database.
 */
import { Database } from "bun:sqlite";
import { writeFileSync } from "node:fs";

/** Long enough for this process's previous session of the database to finish closing. */
export const WRITER_LOCK_WAIT_MS = 30_000;
const RETRY_MS = 250;

export class ConversationStoreInUse extends Error {
  constructor(path: string, holder: string | undefined) {
    super(
      `Another Stella runtime has this conversation's storage open${holder ? ` (${holder})` : ""}, so it was not opened here: ${path}`,
    );
    this.name = "ConversationStoreInUse";
  }
}

const lockPathOf = (path: string) => `${path}.writer-lock`;
/** The connections holding a lock. Bun closes a collected `Database`, which would let go of its lock unseen. */
const held = new Set<Database>();
const holderPathOf = (path: string) => `${path}.writer`;

const busy = (error: unknown) => /SQLITE_BUSY|SQLITE_LOCKED|database is locked/i.test(String((error as { code?: unknown })?.code ?? "") + String(error));

const readHolder = async (path: string): Promise<string | undefined> => {
  try {
    const text = (await Bun.file(holderPathOf(path)).text()).trim();
    return text || undefined;
  } catch {
    return undefined;
  }
};

/**
 * Take the writer lock of the database at `path`, waiting up to `waitMs` for its holder to let go. Returns the release.
 */
export async function takeWriterLock(path: string, waitMs = WRITER_LOCK_WAIT_MS): Promise<() => void> {
  const lock = new Database(lockPathOf(path), { create: true });
  const deadline = performance.now() + waitMs;
  try {
    lock.exec("PRAGMA busy_timeout = 0");
    for (;;) {
      try {
        // In exclusive locking mode the connection keeps the lock its first write takes until it closes.
        lock.exec("PRAGMA locking_mode = EXCLUSIVE");
        lock.exec("BEGIN EXCLUSIVE");
        lock.exec("CREATE TABLE IF NOT EXISTS writer (pid INTEGER NOT NULL, at INTEGER NOT NULL)");
        lock.exec("DELETE FROM writer");
        lock.run("INSERT INTO writer (pid, at) VALUES (?, ?)", [process.pid, Date.now()]);
        lock.exec("COMMIT");
        break;
      } catch (error) {
        try {
          lock.exec("ROLLBACK");
        } catch {}
        if (!busy(error)) throw error;
        if (performance.now() >= deadline) throw new ConversationStoreInUse(path, await readHolder(path));
        await Bun.sleep(RETRY_MS);
      }
    }
  } catch (error) {
    lock.close();
    throw error;
  }
  // Only for the message a second opener shows: the lock file itself can't be read while it is held.
  try {
    writeFileSync(holderPathOf(path), `pid ${process.pid}, since ${new Date().toISOString()}\n`);
  } catch {}
  held.add(lock);
  return () => {
    if (!held.delete(lock)) return;
    lock.close();
  };
}
