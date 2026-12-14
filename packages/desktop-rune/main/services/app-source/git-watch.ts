import { readdirSync, readFileSync, watch, type FSWatcher } from "node:fs";
import path from "node:path";
import { wakeHostOnChange, type WakeFilter } from "@stella/node-shared/shared/hibernate-holds";
import { DRAFT_REF_PREFIX } from "@stella/node-shared/app-source/git.js";
import { DRAFT_AGENTS_DIR } from "./checkout-guard.js";

/** Refs whose change the app-source service acts on besides the checked-out branch; others (other people's branches and remotes in a shared repository) never wake a hibernated host. */
const WAKE_REFS = [DRAFT_REF_PREFIX.replace(/\/$/, ""), "refs/stella", "refs/tags", "refs/remotes/stella-upstream", "refs/remotes/stella-fork"];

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
  const stellaRefs = path.join(refs, "stella");

  const changed = () => {
    if (closed) return;
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      if (closed) return;
      rewake();
      onChange();
    }, settleMs);
    timer.unref?.();
  };

  const checkedOut = () => {
    try {
      const head = readFileSync(path.join(gitDir, "HEAD"), "utf8").trim();
      return head.startsWith("ref: ") ? [head.slice(5)] : [];
    } catch {
      return [];
    }
  };
  const refsWake = (dir: string): WakeFilter | null => {
    if (dir === stellaRefs) return { skipSuffixes: [".lock", "incoming"] };
    const rel = path.relative(commonDir, dir).split(path.sep).join("/");
    const names = new Set<string>();
    for (const ref of [...WAKE_REFS, ...checkedOut()]) {
      if (rel === ref || rel.startsWith(`${ref}/`)) return { skipSuffixes: [".lock"] };
      if (ref.startsWith(`${rel}/`)) names.add(ref.slice(rel.length + 1).split("/")[0]!);
    }
    return names.size > 0 ? { names: [...names] } : null;
  };
  const draftWorktrees = () => {
    try {
      return readdirSync(worktrees).filter((name) => {
        try {
          return readFileSync(path.join(worktrees, name, "HEAD"), "utf8").startsWith(`ref: ${DRAFT_REF_PREFIX}`);
        } catch {
          return false;
        }
      });
    } catch {
      return [];
    }
  };
  const rewake = () => {
    for (const [dir, watcher] of watchers) {
      const wake = dir === worktrees ? worktreesWake() : dir.startsWith(refs) ? refsWake(dir) : undefined;
      if (wake) wakeHostOnChange(watcher, wake);
    }
  };
  const worktreesWake = (): WakeFilter | null => {
    const names = draftWorktrees();
    return names.length > 0 ? { names } : null;
  };

  const add = (dir: string, accept: (name: string) => boolean, onEvent?: (name: string) => void, wake: WakeFilter | null = { skipSuffixes: [".lock"] }) => {
    if (closed || watchers.has(dir)) return;
    let watcher: FSWatcher;
    const detach = () => {
      if (watchers.get(dir) === watcher) watchers.delete(dir);
      watcher.close();
    };
    try {
      watcher = watch(dir, { persistent: false }, (_event, file) => {
        if (closed || watchers.get(dir) !== watcher) return;
        const name = file == null ? "" : String(file);
        // On Windows a deleted directory can emit its own absolute path forever,
        // starving the debounce. Its parent watches for the next draft directory.
        if (process.platform === "win32" && _event === "rename" && path.isAbsolute(name) && path.relative(dir, name) === "") {
          detach();
          changed();
          return;
        }
        if (name.endsWith(".lock")) return;
        onEvent?.(name);
        if (!name || accept(name)) changed();
      });
    } catch {
      return;
    }
    watcher.on("error", detach);
    watchers.set(dir, wake ? wakeHostOnChange(watcher, wake) : watcher);
  };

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
      refsWake(dir),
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
    if (name === "worktrees") add(worktrees, () => true, undefined, worktreesWake());
    else if (name === DRAFT_AGENTS_DIR) add(drafts, () => true);
    else if (name === "refs") addRefs(refs);
  }, { names: [...root] });
  if (path.resolve(gitDir) !== path.resolve(commonDir)) add(gitDir, (name) => name === "HEAD", undefined, { names: ["HEAD"] });
  add(worktrees, () => true, undefined, worktreesWake());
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
