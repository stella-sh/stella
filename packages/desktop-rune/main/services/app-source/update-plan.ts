import { readFile } from "node:fs/promises";
import path from "node:path";
import { BUILTIN_MERGE_CONFIG, git, gitRaw } from "@stella/node-shared/app-source/git.js";
import {
  isKernelSourcePath,
  isReloadableHostMainPath,
  normalizeRepoPath,
  REQUIRES_RESTART_MARKER,
} from "../../../host/kernel/kernel-files.ts";
import { hostLoadedPathsAt } from "./kernel-closure.js";

/** Package policy files: any change to them installs the packages again. */
const isPackagePolicyPath = (norm: string): boolean =>
  norm.startsWith("patches/") ||
  norm === "bunfig.toml" ||
  norm === ".npmrc" ||
  norm === "packages/desktop/scripts/postinstall-workspace.mjs";

export const isDepConfigPath = (file: string) => {
  const norm = file.replaceAll("\\", "/").replace(/^\.\//, "");
  return (
    norm === "bun.lock" ||
    norm === "package.json" ||
    norm.endsWith("/package.json") ||
    isPackagePolicyPath(norm)
  );
};

export const installs = (paths: string[]) => paths.some(isDepConfigPath);

const RUNTIME_PREFIXES = [
  "packages/runtime/",
  "packages/contracts/",
  "packages/agent/",
  "packages/node-shared/",
];

export const LAUNCHER_MANIFEST = "packages/desktop/launcher.json";

/** A new window engine doesn't require killing the worker. Default to shutdown on unreadable pins
 * or any other launcher change (in particular another Bun executable). */
export const sameWorkerLauncher = (before: string, after: string): boolean => {
  const worker = (manifest: string) => {
    const { stellaEngine: _engine, ...rest } = JSON.parse(manifest);
    if (!rest.bun?.version) throw new Error("Missing Bun pin");
    return JSON.stringify(rest);
  };
  return worker(before) === worker(after);
};

export const runtimeChange = (file: string) =>
  RUNTIME_PREFIXES.some((prefix) => file.startsWith(prefix));

export const restartsRuntime = (paths: string[]) =>
  paths.some((file) => file === LAUNCHER_MANIFEST || runtimeChange(file));

export const touchesKernel = (paths: string[]) =>
  paths.some((file) => file === LAUNCHER_MANIFEST || isKernelSourcePath(file));

export const touchesHostOrMain = (paths: string[]) =>
  paths.some((file) => isReloadableHostMainPath(file));

const INTERFACE_PREFIX = "packages/desktop-rune/ui/";
const PUBLIC_PREFIX = "packages/desktop-rune/public/";
/** Read by main's i18n service from disk (not bundled): main reloads its catalogs after a UI swap that changes them. */
export const LOCALE_CATALOG_PREFIX = "packages/desktop-rune/ui/shared/i18n/locales/";

export const touchesUi = (paths: string[]) =>
  paths.some((file) => file.startsWith(INTERFACE_PREFIX) || file.startsWith(PUBLIC_PREFIX));

export const relaunches = (paths: string[]) => touchesKernel(paths);

/** Every changed file is the window's interface (`ui/`). Not yet a swap: `classifyChangeSet` also checks the host loads none. */
export const interfaceOnly = (paths: string[]) =>
  paths.length > 0 && !installs(paths) && paths.every((file) => file.startsWith(INTERFACE_PREFIX));

const workerSource = (file: string) => file.startsWith("packages/runtime/") || file.startsWith("packages/agent/");

export type ChangeSetClassification =
  | {
      mode: "ui-swap";
      hasDeps: false;
      hasUi: boolean;
      hasHostMain: false;
      hasRuntime: false;
    }
  | {
      mode: "runtime";
      hasDeps: false;
      hasUi: boolean;
      hasHostMain: false;
      hasRuntime: true;
      runtimeItself: boolean;
    }
  | {
      mode: "restart";
      reason: string;
      hasDeps: boolean;
      hasUi: boolean;
      hasHostMain: boolean;
      hasRuntime: boolean;
      runtimeItself: boolean;
      transient?: boolean;
      retainable?: boolean;
    };

/** The runtime itself, as opposed to an extension for it (its prompts, tools and agents). */
const changesRuntimeItself = (paths: string[]) =>
  paths.some((file) => runtimeChange(file) && !file.startsWith("packages/runtime/extensions/"));

/**
 * What an update going in now would disturb, which decides when it goes in by itself (Rahul's rule, #156262, for the
 * user's own changes and Stella's releases alike): `unseen` (only the runtime's extensions change: they load again in
 * place) at once, even mid-reply. `nothing` (the window swaps in place, or the host is replaced under the window that
 * stays) and `runtime` (the runtime worker is replaced: running tasks carry on from their journal on the next one, and
 * no tool call is cut, see the worker's update-boundary.ts) once the chat has been quiet for 5 s: nothing sent or
 * received, nobody typing to Stella, and no reply on its way (for an interface swap, no text being written). `restart`
 * (Stella relaunches: the window goes) once nobody has touched the computer for 5 minutes; Update is offered only during
 * that wait.
 */
export type Disturbs = "unseen" | "nothing" | "runtime" | "restart";

/** Whether an update that disturbs this much waits for the computer to sit idle: only a relaunch does. */
export const waitsForIdle = (what: Disturbs): boolean => what === "restart";

/** `retained`: the host is replaced under a window that stays. */
export const disturbs = (cls: ChangeSetClassification, retained: boolean): Disturbs => {
  if (cls.mode === "ui-swap") return "nothing";
  if (cls.mode === "restart" && !retained) return "restart";
  if (cls.runtimeItself) return "runtime";
  return cls.mode === "runtime" && !cls.hasUi ? "unseen" : "nothing";
};

const FULL_SHA_RE = /^[0-9a-f]{40}([0-9a-f]{24})?$/;
const CHANGE_SET_CACHE_LIMIT = 64;
const changeSetCache = new Map<string, ChangeSetClassification>();

async function hasRequiresRestartMarker(
  cwd: string,
  from: string,
  to: string,
  paths: string[],
  signal?: AbortSignal,
): Promise<{ ok: true; found: boolean } | { ok: false; reason: string }> {
  if (paths.length === 0) return { ok: true, found: false };
  let res;
  try {
    res = await gitRaw(
      cwd,
      ["diff", "-U0", "--no-renames", from, to, "-S", REQUIRES_RESTART_MARKER, "--", ...paths],
      { signal },
    );
  } catch (error) {
    return { ok: false, reason: error instanceof Error ? error.message : String(error) };
  }
  if (res.code !== 0) {
    return { ok: false, reason: res.stderr.trim() || `git diff exited with code ${res.code}` };
  }
  if (!res.stdout) return { ok: true, found: false };
  for (const line of res.stdout.split("\n")) {
    if (line.startsWith("+") && !line.startsWith("+++") && line.includes(REQUIRES_RESTART_MARKER)) {
      return { ok: true, found: true };
    }
  }
  return { ok: true, found: false };
}

/** hasRequiresRestartMarker for two unpacked trees: a line with the marker in `to`'s copy that `from`'s doesn't have. */
async function addsRequiresRestartMarkerInTrees(
  fromDir: string,
  toDir: string,
  paths: string[],
): Promise<{ ok: true; found: boolean } | { ok: false; reason: string }> {
  const lines = async (dir: string, file: string) =>
    (await readFile(path.join(dir, ...file.split("/")), "utf8").catch(() => ""))
      .split("\n")
      .filter((line) => line.includes(REQUIRES_RESTART_MARKER));
  for (const file of paths) {
    const [before, after] = await Promise.all([lines(fromDir, file), lines(toDir, file)]);
    const had = new Set(before);
    if (after.some((line) => !had.has(line))) return { ok: true, found: true };
  }
  return { ok: true, found: false };
}

export async function classifyChangeSet(
  cwd: string,
  from: string,
  to: string,
  paths: string[],
  signal?: AbortSignal,
  options?: {
    canonical?: boolean;
    /**
     * Two unpacked trees to read instead of git (release slots, which have no .git): `from`'s host-loaded files are
     * walked in trees.from, and the restart marker is looked for in the files themselves.
     */
    trees?: { from: string; to: string };
  },
): Promise<ChangeSetClassification> {
  const cacheablePair = Boolean(options?.canonical) && FULL_SHA_RE.test(from) && FULL_SHA_RE.test(to);
  const cacheKey = cacheablePair ? `${options?.trees ? `${options.trees.from}\0${options.trees.to}` : cwd}\0${from}\0${to}` : "";
  if (cacheKey) {
    const cached = changeSetCache.get(cacheKey);
    if (cached) return cached;
  }
  const remember = (result: ChangeSetClassification): ChangeSetClassification => {
    if (!cacheKey || (result.mode === "restart" && result.transient)) return result;
    if (changeSetCache.size >= CHANGE_SET_CACHE_LIMIT) changeSetCache.clear();
    changeSetCache.set(cacheKey, result);
    return result;
  };
  const hasUi = touchesUi(paths);
  const restart = (reason: string, transient = false): ChangeSetClassification => ({
    mode: "restart",
    reason,
    hasDeps: installs(paths),
    hasUi,
    hasHostMain: touchesHostOrMain(paths),
    hasRuntime: restartsRuntime(paths),
    runtimeItself: changesRuntimeItself(paths),
    ...(transient ? { transient: true } : {}),
  });
  const swap: ChangeSetClassification = { mode: "ui-swap", hasDeps: false, hasUi, hasHostMain: false, hasRuntime: false };

  // A merge whose tree is the one already running changes nothing.
  if (paths.length === 0) return remember(swap);
  const classifyHost = async (reason: string) => {
    const cold = restart(reason);
    if (cold.mode !== "restart" || paths.some((file) =>
      file === LAUNCHER_MANIFEST || file.startsWith("packages/desktop-rune/engine/") || file.startsWith("launcher/") ||
      file.startsWith("packages/node-shared/storage-formats/") || file === "launcher.json")) return remember(cold);
    const marker = options?.trees
      ? await addsRequiresRestartMarkerInTrees(options.trees.from, options.trees.to, paths)
      : await hasRequiresRestartMarker(cwd, from, to, paths, signal);
    if (!marker.ok) return restart(marker.reason, true);
    if (marker.found) return remember(restart("requires-restart-marker"));
    return remember({ ...cold, retainable: true });
  };
  const outside = paths.find((file) => !file.startsWith(INTERFACE_PREFIX) && !workerSource(file));
  if (outside || installs(paths)) {
    return classifyHost(touchesKernel(paths) ? "kernel-or-engine-change" : installs(paths) ? "packages-change" : `${outside} is not private to the window or runtime`);
  }
  const worker = paths.some(workerSource);
  let hostLoaded: Set<string>;
  try {
    hostLoaded = await hostLoadedPathsAt(options?.trees?.from ?? cwd, from);
  } catch (error) {
    return restart(`Could not list the files the host loads: ${error instanceof Error ? error.message : String(error)}`, true);
  }
  const shared = paths.find((file) => hostLoaded.has(normalizeRepoPath(file)));
  if (shared) return classifyHost(`${shared} is also loaded by the host`);
  const marker = options?.trees
    ? await addsRequiresRestartMarkerInTrees(options.trees.from, options.trees.to, paths)
    : await hasRequiresRestartMarker(cwd, from, to, paths, signal);
  if (!marker.ok) return restart(`Could not inspect diff for restart markers: ${marker.reason}`, true);
  if (marker.found) return remember(restart("requires-restart-marker"));
  return remember(worker ? { mode: "runtime", hasDeps: false, hasUi, hasHostMain: false, hasRuntime: true, runtimeItself: changesRuntimeItself(paths) } : swap);
}
export type UpdatePlan =
  | { kind: "none" }
  | {
      kind: "fast-forward";
      tip: string;
      count: number;
      subject: string;
    }
  | {
      kind: "clean";
      tip: string;
      count: number;
      subject: string;
      base: string;
      tree: string;
      identical: boolean;
      localChanges: boolean;
    }
  | {
      kind: "conflict";
      tip: string;
      count: number;
      subject: string;
      base: string;
      conflicts: string[];
      localChanges: boolean;
    };

export const conflictedPaths = (stdout: string): string[] => {
  const [stages = ""] = stdout.split("\n\n");
  const paths: string[] = [];
  for (const line of stages.split("\n").slice(1)) {
    const p = line.split("\t")[1]?.trim();
    if (p && !paths.includes(p)) paths.push(p);
  }
  return paths;
};

export const classifyUpdate = async (
  cwd: string,
  head: string,
  ref: string,
): Promise<UpdatePlan> => {
  const found = await gitRaw(cwd, ["log", "-1", "--format=%H%x00%T%x00%s", `${ref}^{commit}`, "--"]);
  const [tip = "", upstreamTree = "", subject = ""] = found.code === 0 ? found.stdout.trim().split("\0") : [];
  if (!tip || tip === head) return { kind: "none" };
  const [ours = 0, count = 0] = (
    await git(cwd, ["rev-list", "--left-right", "--count", `${head}...${tip}`])
  )
    .split(/\s+/)
    .map(Number);
  if (count === 0) return { kind: "none" };
  if (ours === 0) return { kind: "fast-forward", tip, count, subject };
  const [base, merge] = await Promise.all([
    git(cwd, ["merge-base", head, tip]),
    gitRaw(cwd, [...BUILTIN_MERGE_CONFIG, "merge-tree", "--write-tree", head, tip]),
  ]);
  if (merge.code !== 0 && merge.code !== 1) {
    throw new Error(merge.stderr.trim() || "Could not work out the merge.");
  }
  const [baseTree = "", headTree = ""] = (
    await git(cwd, ["rev-parse", `${base}^{tree}`, `${head}^{tree}`])
  ).split("\n");
  const localChanges = baseTree !== headTree;
  if (merge.code === 1) {
    return {
      kind: "conflict",
      tip,
      count,
      subject,
      base,
      conflicts: conflictedPaths(merge.stdout),
      localChanges,
    };
  }
  const tree = merge.stdout.split("\n")[0]!.trim();
  return {
    kind: "clean",
    tip,
    count,
    subject,
    base,
    tree,
    identical: tree === upstreamTree,
    localChanges,
  };
};
