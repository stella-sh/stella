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

export type DirListener = (event: string, name: string | null) => void;

type Shared = {
  dir: string;
  recursive: boolean;
  listeners: Set<DirListener>;
  watcher: FSWatcher | null;
  ino: number | null;
};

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

const arm = (entry: Shared): boolean => {
  const ino = inodeOf(entry.dir);
  if (ino === null) return false;
  try {
    const watcher = watch(entry.dir, { recursive: entry.recursive }, (event, name) => {
      if (entry.watcher !== watcher) return;
      const changed = name === null || name === undefined ? null : String(name);
      if (changed === null || changed === basename(entry.dir)) check(entry);
      if (entry.watcher === watcher) emit(entry, event, changed);
    });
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

function check(entry: Shared) {
  if (shared.get(key(entry.dir, entry.recursive)) !== entry) return;
  const ino = inodeOf(entry.dir);
  if (entry.watcher && ino !== null && ino === entry.ino) return;
  const was = entry.watcher !== null;
  unarm(entry);
  if (ino === null) {
    if (was) emit(entry, "rename", null);
    return;
  }
  if (arm(entry)) emit(entry, "rename", null);
}

const key = (dir: string, recursive: boolean) => `${recursive ? "r" : "d"}:${dir}`;

const tick = () => {
  for (const entry of shared.values()) check(entry);
};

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
