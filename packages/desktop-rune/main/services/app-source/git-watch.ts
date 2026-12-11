import { readdirSync, watch, type FSWatcher } from "node:fs";
import path from "node:path";
import { DRAFT_AGENTS_DIR } from "./checkout-guard.js";

/**
 * Tells `onChange` when anything the app-source state reads from git may have moved: HEAD (this
 * checkout's and the repository's), any ref (loose or packed), worktrees coming and going, and the
 * draft → task records. Watching these few directories replaces re-reading git on a timer, so an idle
 * window spawns no git processes. Directories that don't exist yet (no draft so far, no worktrees)
 * are picked up when they appear. Changes land in a burst (`git commit` writes a lock, renames it,
 * appends a reflog), so `onChange` runs once, `settleMs` after the burst ends.
 */
export function watchGitState(
  gitDir: string,
  commonDir: string,
  onChange: () => void,
  options: { settleMs?: number; log?: (event: string, data: Record<string, unknown>) => void } = {},
): () => void {
  const settleMs = options.settleMs ?? 250;
  const watchers = new Map<string, FSWatcher>();
  let timer: ReturnType<typeof setTimeout> | null = null;
  let closed = false;
  const refs = path.join(commonDir, "refs");
  const worktrees = path.join(commonDir, "worktrees");
  const drafts = path.join(commonDir, DRAFT_AGENTS_DIR);

  const changed = () => {
    if (closed) return;
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      if (!closed) onChange();
    }, settleMs);
    timer.unref?.();
  };

  const add = (dir: string, accept: (name: string) => boolean, onEvent?: (name: string) => void) => {
    if (closed || watchers.has(dir)) return;
    let watcher: FSWatcher;
    try {
      watcher = watch(dir, { persistent: false }, (_event, file) => {
        const name = file == null ? "" : String(file);
        if (name.endsWith(".lock")) return;
        onEvent?.(name);
        if (!name || accept(name)) changed();
      });
    } catch {
      return;
    }
    watcher.on("error", () => {
      watcher.close();
      if (watchers.get(dir) === watcher) watchers.delete(dir);
    });
    watchers.set(dir, watcher);
  };

  // refs/ is a small tree (heads/draft/*, remotes/*, stella/*, notes/*): one watcher per directory,
  // and a directory event looks for subdirectories that appeared since. Transient `refs/stella/incoming`
  // scratch fetches are ignored so no-op fetches don't trigger a redundant post-sync refresh.
  const stellaRefs = path.join(refs, "stella");
  const addRefs = (dir: string) => {
    const isStellaRefs = dir === stellaRefs;
    add(
      dir,
      (name) => !(isStellaRefs && name === "incoming"),
      (name) => {
        if (isStellaRefs && name === "incoming") return;
        if (name && watchers.has(path.join(dir, name))) return;
        scanRefs(dir);
      },
    );
    scanRefs(dir);
  };
  const scanRefs = (dir: string) => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      const gone = watchers.get(dir);
      gone?.close();
      watchers.delete(dir);
      return;
    }
    for (const entry of entries) if (entry.isDirectory()) addRefs(path.join(dir, entry.name));
  };

  const root = new Set(["HEAD", "packed-refs", "refs", "worktrees", DRAFT_AGENTS_DIR]);
  add(commonDir, (name) => root.has(name), (name) => {
    if (name === "worktrees") add(worktrees, () => true);
    else if (name === DRAFT_AGENTS_DIR) add(drafts, () => true);
    else if (name === "refs") addRefs(refs);
  });
  if (path.resolve(gitDir) !== path.resolve(commonDir)) add(gitDir, (name) => name === "HEAD");
  add(worktrees, () => true);
  add(drafts, () => true);
  addRefs(refs);
  options.log?.("app-source.git-watch", { dirs: watchers.size });

  return () => {
    closed = true;
    if (timer) clearTimeout(timer);
    timer = null;
    for (const watcher of watchers.values()) watcher.close();
    watchers.clear();
  };
}
