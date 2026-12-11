// Folder watches for the views host that outlive the folder: one `fs.watch` per folder for the whole
// host, shared by everyone watching it, made again when the folder is deleted and made again.
//
// Why: an `fs.watch` follows the folder it was opened on, not its path, so after `rm -rf` and `mkdir` of
// a views folder it never fires again. Worse, Bun shares one watch per path within a process, so while
// any old watcher on that path is still open, a new `fs.watch` on it is just as deaf. A chat's views
// folder removed and made again by an agent left every view saved in it after that unseen until Stella
// restarted. Every views watcher on a folder goes through here, so letting go of the dead watch and
// opening a fresh one works.
import { statSync, watch, type FSWatcher } from "node:fs";
import { basename } from "node:path";

/**
 * A change in the folder: the name of what changed (relative to the folder, and for a recursive watch
 * possibly in a subfolder), or null when the folder itself went or was made again: anything in it may be gone or new.
 */
export type DirListener = (event: string, name: string | null) => void;

type Shared = {
  dir: string;
  recursive: boolean;
  listeners: Set<DirListener>;
  watcher: FSWatcher | null;
  /** The folder the watch is on (its inode), so a new folder at the same path is told from it. */
  ino: number | null;
};

/** How often a folder that is gone is looked for again, and every watched folder checked for being replaced. */
const CHECK_MS = 1_000;

const shared = new Map<string, Shared>();
let timer: ReturnType<typeof setInterval> | null = null;

const inodeOf = (dir: string): number | null => {
  try {
    const stat = statSync(dir);
    return stat.isDirectory() ? stat.ino : null;
  } catch {
    return null;
  }
};

const emit = (entry: Shared, event: string, name: string | null) => {
  for (const listener of [...entry.listeners]) {
    try {
      listener(event, name);
    } catch (error) {
      console.error(`[views] a watcher of ${entry.dir} failed:`, error);
    }
  }
};

const unarm = (entry: Shared) => {
  const watcher = entry.watcher;
  entry.watcher = null;
  entry.ino = null;
  try {
    watcher?.close();
  } catch {}
};

/** Opens the folder's watch, when the folder is there. */
const arm = (entry: Shared): boolean => {
  const ino = inodeOf(entry.dir);
  if (ino === null) return false;
  try {
    const watcher = watch(entry.dir, { recursive: entry.recursive }, (event, name) => {
      if (entry.watcher !== watcher) return;
      const changed = name === null || name === undefined ? null : String(name);
      // The folder itself went (deleted or moved away): its watch is dead from now on.
      if (changed === null || changed === basename(entry.dir)) check(entry);
      if (entry.watcher === watcher) emit(entry, event, changed);
    });
    // An errored or closed watch is dead even on the same folder: that exact one is let go, and the next
    // check (within CHECK_MS, so one that keeps failing can't spin) watches it afresh and has its listeners re-read.
    const lost = () => {
      if (shared.get(key(entry.dir, entry.recursive)) !== entry || entry.watcher !== watcher) return;
      unarm(entry);
    };
    watcher.on("error", lost);
    watcher.on("close", lost);
    entry.watcher = watcher;
    entry.ino = ino;
    return true;
  } catch (error) {
    console.error(`[views] can't watch ${entry.dir}:`, error);
    return false;
  }
};

/** Makes the watch follow the folder at the path now: a new one is watched afresh and its listeners told to read everything again. */
function check(entry: Shared) {
  if (shared.get(key(entry.dir, entry.recursive)) !== entry) return;
  const ino = inodeOf(entry.dir);
  if (entry.watcher && ino !== null && ino === entry.ino) return;
  const was = entry.watcher !== null;
  unarm(entry);
  if (ino === null) {
    // Just gone: its listeners find their files missing (an open view says so, a helper stops), once.
    if (was) emit(entry, "rename", null);
    return;
  }
  if (arm(entry)) emit(entry, "rename", null);
}

const key = (dir: string, recursive: boolean) => `${recursive ? "r" : "d"}:${dir}`;

const tick = () => {
  for (const entry of shared.values()) check(entry);
};

/**
 * Calls `listener` with each change in `dir` (and its subfolders with `recursive`), across the folder
 * being deleted and made again (then with name null). Works for a folder that isn't there yet too.
 * Returns the release.
 */
export function watchDir(dir: string, listener: DirListener, options: { recursive?: boolean } = {}): () => void {
  const recursive = options.recursive === true;
  const id = key(dir, recursive);
  let entry = shared.get(id);
  if (!entry) {
    entry = { dir, recursive, listeners: new Set(), watcher: null, ino: null };
    shared.set(id, entry);
    arm(entry);
  }
  entry.listeners.add(listener);
  if (!timer) {
    timer = setInterval(tick, CHECK_MS);
    (timer as { unref?: () => void }).unref?.();
  }
  const held = entry;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    held.listeners.delete(listener);
    if (held.listeners.size > 0) return;
    shared.delete(id);
    unarm(held);
    if (shared.size === 0 && timer) {
      clearInterval(timer);
      timer = null;
    }
  };
}
