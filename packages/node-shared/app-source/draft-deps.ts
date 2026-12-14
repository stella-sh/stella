import { savedAgeMs } from "@stella/contracts/server-clock";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { isDirectoryLink, linkDirectorySync, linkedWorktree, removeDirectoryLinkSync, removeTree } from "./dir-links.js";
import { sleep } from "../shared/effect-timers.js";
import { git, run } from "./git.js";

export type DraftDependencies = { mode: "ready" | "linked" | "installed"; ms: number };

const lstat = (file: string) => fs.lstatSync(file, { throwIfNoEntry: false });

/**
 * `relative` as a path inside `root`, or null when it leaves it: absolute, climbing out with `..`, or
 * passing through a link at any component below `root` (a link can point anywhere).
 */
export const insideRoot = (root: string, relative: string): string | null => {
  if (!relative || path.isAbsolute(relative) || path.win32.isAbsolute(relative) || relative.includes("\0")) return null;
  const parts = path.normalize(relative).split(/[\\/]+/).filter((part) => part && part !== ".");
  if (parts.length === 0 || parts.some((part) => part === "..")) return null;
  let at = path.resolve(root);
  for (const part of parts) {
    at = path.join(at, part);
    const stat = lstat(at);
    if (!stat) break;
    if (stat.isSymbolicLink()) return null;
  }
  return at;
};

const inside = (root: string) => (relative: string) => insideRoot(root, relative) !== null;

const workspaceDirs = (root: string): string[] => {
  let patterns: string[] = [];
  try {
    const manifest = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8")) as {
      workspaces?: string[] | { packages?: string[] };
    };
    patterns = Array.isArray(manifest.workspaces) ? manifest.workspaces : (manifest.workspaces?.packages ?? []);
  } catch {
    return [];
  }
  const dirs: string[] = [];
  for (const pattern of patterns) {
    if (typeof pattern !== "string") continue;
    if (!pattern.endsWith("/*")) {
      dirs.push(pattern);
      continue;
    }
    const parent = pattern.slice(0, -2);
    if (!insideRoot(root, parent) || !fs.existsSync(path.join(root, parent))) continue;
    for (const entry of fs.readdirSync(path.join(root, parent), { withFileTypes: true, encoding: "utf8" })) {
      if (entry.isDirectory()) dirs.push(`${parent}/${entry.name}`);
    }
  }
  return dirs.filter((dir) => insideRoot(root, `${dir}/package.json`) && fs.existsSync(path.join(root, dir, "package.json"))).sort();
};

const patchFiles = (root: string): string[] => {
  try {
    const manifest = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8")) as {
      patchedDependencies?: Record<string, string>;
    };
    return Object.values(manifest.patchedDependencies ?? {}).sort();
  } catch {
    return [];
  }
};

const localPackageFiles = (root: string): string[] => {
  try {
    const manifest = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8")) as {
      overrides?: Record<string, unknown>;
    };
    return Object.values(manifest.overrides ?? {})
      .filter((spec): spec is string => typeof spec === "string" && spec.startsWith("file:"))
      .map((spec) => `${path.posix.normalize(spec.slice("file:".length))}/package.json`)
      .sort();
  } catch {
    return [];
  }
};

const readManifest = (file: string) => {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8")) as {
      name?: string;
      overrides?: Record<string, unknown>;
      dependencies?: Record<string, string>;
      optionalDependencies?: Record<string, string>;
      peerDependencies?: Record<string, string>;
    };
  } catch {
    return undefined;
  }
};

/** Workspace packages the root's overrides put in place of registry ones (and theirs): a package set holds their source. */
export const sharedWorkspaceDirs = (root: string): string[] => {
  const byName = new Map<string, string>();
  for (const dir of workspaceDirs(root)) {
    const name = readManifest(path.join(root, dir, "package.json"))?.name;
    if (name) byName.set(name, dir);
  }
  const overrides = readManifest(path.join(root, "package.json"))?.overrides ?? {};
  const pending = Object.entries(overrides)
    .filter(([, spec]) => typeof spec === "string" && spec.startsWith("workspace:"))
    .map(([name]) => name);
  const dirs = new Set<string>();
  for (let name = pending.pop(); name !== undefined; name = pending.pop()) {
    const dir = byName.get(name);
    if (!dir || dirs.has(dir)) continue;
    dirs.add(dir);
    const manifest = readManifest(path.join(root, dir, "package.json"));
    for (const deps of [manifest?.dependencies, manifest?.optionalDependencies, manifest?.peerDependencies]) {
      for (const [dep, spec] of Object.entries(deps ?? {})) if (spec.startsWith("workspace:")) pending.push(dep);
    }
  }
  return [...dirs].sort();
};

const sourceFiles = (root: string, dir: string): string[] => {
  const files: string[] = [];
  const walk = (relative: string) => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(path.join(root, relative), { withFileTypes: true, encoding: "utf8" });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.name === "node_modules") continue;
      const child = `${relative}/${entry.name}`;
      if (entry.isDirectory()) walk(child);
      else if (entry.isFile()) files.push(child);
    }
  };
  walk(dir);
  return files.sort();
};

const manifestPatterns = (root: string): string[] => {
  try {
    const manifest = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8")) as {
      workspaces?: string[] | { packages?: string[] };
    };
    const patterns = Array.isArray(manifest.workspaces) ? manifest.workspaces : (manifest.workspaces?.packages ?? []);
    return patterns.map((pattern) => (typeof pattern === "string" && pattern.endsWith("/*") ? pattern.slice(0, -2) : String(pattern)));
  } catch {
    return [];
  }
};

/**
 * Paths a checkout's package manifests name (workspaces, patches, local packages, the manifests and lockfile
 * themselves) that resolve outside it or through a link. Preparing packages from such a checkout is refused:
 * the installer reads and writes relative to those paths.
 */
export const manifestEscapes = (root: string): string[] =>
  [
    ...new Set([
      "bun.lock",
      "package.json",
      ...manifestPatterns(root),
      ...patchFiles(root),
      ...localPackageFiles(root),
    ]),
  ].filter((file) => !insideRoot(root, file));

const manifestFiles = (root: string) => [
  ...new Set([
    "bun.lock",
    "package.json",
    ...workspaceDirs(root).map((dir) => `${dir}/package.json`),
    ...patchFiles(root),
    ...localPackageFiles(root),
    ...sharedWorkspaceDirs(root).flatMap((dir) => sourceFiles(root, dir)),
  ]),
].filter(inside(root));

const refuseEscapes = (root: string) => {
  const escapes = manifestEscapes(root);
  if (escapes.length > 0) {
    throw new Error(`The package manifests in ${root} name paths outside it or through a link, so its packages weren't prepared: ${escapes.slice(0, 5).join(", ")}`);
  }
};

export const dependencyFingerprint = (root: string): string => {
  const hash = createHash("sha256");
  for (const file of manifestFiles(root)) {
    hash.update(`${file}\0`);
    try {
      hash.update(fs.readFileSync(path.join(root, file)));
    } catch {
      hash.update("missing");
    }
    hash.update("\0");
  }
  return hash.digest("hex");
};

/**
 * Package sets live beside the install they serve, never inside a worktree,
 * so removing a draft can't reach them. On Windows they sit right next to
 * the app with short names: bun's store paths are already long, and a set
 * inside the app's git folder pushed some past 260 characters. Elsewhere,
 * and for a developer checkout, in the app's git folder.
 */
export const packageSetsDir = (appRoot: string) => {
  const parent = path.dirname(path.resolve(appRoot));
  const launcherInstall = ["launcher-state.json", "launcher.lock"].some((name) => fs.existsSync(path.join(parent, name)));
  if (process.platform === "win32" && launcherInstall) return path.join(parent, "pkgs");
  const gitDir = path.join(appRoot, ".git");
  return lstat(gitDir)?.isDirectory()
    ? path.join(gitDir, "stella-packages")
    : path.join(os.homedir(), ".stella", "cache", "stella-packages");
};

const setName = (fingerprint: string) => fingerprint.slice(0, process.platform === "win32" ? 8 : 12);

const READY = ".stella-ready";

const intact = (store: string): boolean => {
  const bunStore = path.join(store, "node_modules", ".bun");
  let entries: string[];
  try {
    entries = fs.readdirSync(bunStore).filter((name) => name !== "node_modules" && !name.startsWith("."));
  } catch {
    return false;
  }
  if (entries.length === 0) return false;
  for (const entry of entries) {
    const at = entry.indexOf("@", entry.startsWith("@") ? 1 : 0);
    if (at <= 0) continue;
    const name = entry.slice(0, at).replace("+", "/");
    if (!fs.existsSync(path.join(bunStore, entry, "node_modules", name, "package.json"))) return false;
  }
  return true;
};

// Through git.ts's run, so a caller's child scope (an update check over its budget) ends the install with it.
const install = async (bun: string, cwd: string, timeoutMs: number, options: { background?: boolean; signal?: AbortSignal }) => {
  const result = await run(bun, ["install", "--frozen-lockfile", "--ignore-scripts", "--no-summary"], { cwd, timeoutMs, ...options });
  if (result.code !== 0) throw new Error(`Installing the packages failed. ${result.stderr.trim().slice(-400)}`);
};

const withLock = async <T>(lock: string, timeoutMs: number, work: () => Promise<T>): Promise<T> => {
  const until = performance.now() + timeoutMs;
  for (;;) {
    try {
      fs.mkdirSync(lock);
      fs.writeFileSync(path.join(lock, "pid"), String(process.pid));
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      let holder = 0;
      try {
        holder = Number(fs.readFileSync(path.join(lock, "pid"), "utf8"));
      } catch {}
      const alive = (() => {
        if (!holder) return true;
        try {
          process.kill(holder, 0);
          return true;
        } catch (probe) {
          return (probe as NodeJS.ErrnoException).code === "EPERM";
        }
      })();
      const age = savedAgeMs(lstat(lock)?.mtimeMs ?? Date.now());
      if (!alive || age > timeoutMs) {
        fs.rmSync(lock, { recursive: true, force: true });
        continue;
      }
      if (performance.now() > until) throw new Error("Timed out waiting for another install of the draft's packages.");
      await sleep(500);
    }
  }
  try {
    return await work();
  } finally {
    fs.rmSync(lock, { recursive: true, force: true });
  }
};

/**
 * The package set for `source`'s dependencies, built when missing or
 * damaged. Built where it stays: Windows junctions hold absolute paths, so a
 * set can't be built elsewhere and moved.
 */
export const ensurePackageSet = async (options: {
  source: string;
  appRoot: string;
  bun?: string;
  timeoutMs?: number;
  /** Install at low priority, as the update checks run. */
  background?: boolean;
  signal?: AbortSignal;
}): Promise<{ store: string; built: boolean; fingerprint: string }> => {
  refuseEscapes(options.source);
  const fingerprint = dependencyFingerprint(options.source);
  const sets = packageSetsDir(options.appRoot);
  const store = path.join(sets, setName(fingerprint));
  const ready = () => {
    try {
      return fs.readFileSync(path.join(store, READY), "utf8").trim() === fingerprint && intact(store);
    } catch {
      return false;
    }
  };
  if (ready()) return { store, built: false, fingerprint };
  fs.mkdirSync(sets, { recursive: true });
  const timeoutMs = options.timeoutMs ?? 300_000;
  return withLock(`${store}.lock`, timeoutMs + 60_000, async () => {
    if (ready()) return { store, built: false, fingerprint };
    await removeTree(store);
    for (const file of manifestFiles(options.source)) {
      const from = path.join(options.source, file);
      if (!fs.existsSync(from)) continue;
      fs.mkdirSync(path.dirname(path.join(store, file)), { recursive: true });
      fs.copyFileSync(from, path.join(store, file));
    }
    await install(options.bun ?? (process.env.STELLA_BUN_PATH?.trim() || "bun"), store, timeoutMs, {
      ...(options.background ? { background: true } : {}),
      ...(options.signal ? { signal: options.signal } : {}),
    });
    if (!intact(store)) throw new Error("The packages are incomplete after installing them.");
    fs.writeFileSync(path.join(store, READY), fingerprint);
    return { store, built: true, fingerprint };
  });
};

const linkTarget = (link: string) => {
  const raw = fs.readlinkSync(link).replace(/^\\\\\?\\/, "");
  return path.resolve(path.dirname(link), raw);
};

const isInside = (parent: string, child: string) => {
  const relative = path.relative(parent, child);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
};

const mirrorWorkspaceModules = (store: string, root: string, from: string, into: string) => {
  fs.mkdirSync(into, { recursive: true });
  for (const entry of fs.readdirSync(from, { withFileTypes: true, encoding: "utf8" })) {
    const source = path.join(from, entry.name);
    const target = path.join(into, entry.name);
    if (entry.isSymbolicLink()) {
      let pointsAt = linkTarget(source);
      if (isInside(store, pointsAt) && !isInside(path.join(store, "node_modules"), pointsAt)) {
        pointsAt = path.join(root, path.relative(store, pointsAt));
      }
      if (fs.statSync(pointsAt, { throwIfNoEntry: false })?.isDirectory()) linkDirectorySync(pointsAt, target);
      else if (process.platform === "win32") fs.copyFileSync(pointsAt, target);
      else fs.symlinkSync(pointsAt, target);
    } else if (entry.isDirectory()) {
      mirrorWorkspaceModules(store, root, source, target);
    } else {
      fs.copyFileSync(source, target);
    }
  }
};

const clearModules = async (modules: string) => {
  const stat = lstat(modules);
  if (!stat) return;
  if (stat.isSymbolicLink()) removeDirectoryLinkSync(modules);
  else await removeTree(modules);
};

const linkedTo = (root: string, store: string) => {
  const modules = path.join(root, "node_modules");
  if (!isDirectoryLink(modules)) return false;
  try {
    return fs.realpathSync(modules) === fs.realpathSync(path.join(store, "node_modules"));
  } catch {
    return false;
  }
};

export const linkPackageSet = async (root: string, store: string) => {
  const modules = path.join(root, "node_modules");
  if (!linkedTo(root, store)) {
    await clearModules(modules);
    linkDirectorySync(path.join(store, "node_modules"), modules);
  }
  for (const dir of workspaceDirs(root)) {
    const into = insideRoot(root, `${dir}/node_modules`);
    if (!into) throw new Error(`${path.join(root, dir)} leaves ${root} through a link, so its packages weren't linked.`);
    await clearModules(into);
    const from = path.join(store, dir, "node_modules");
    if (lstat(from)?.isDirectory()) mirrorWorkspaceModules(store, root, from, into);
  }
};

export const removeUnusedPackageSets = async (appRoot: string, keep: string[]) => {
  const sets = packageSetsDir(appRoot);
  let names: string[];
  try {
    names = fs.readdirSync(sets);
  } catch {
    return;
  }
  const kept = new Set([dependencyFingerprint(appRoot), ...keep].map(setName));
  for (const name of names) {
    if (name.endsWith(".lock") || kept.has(name)) continue;
    if (fs.existsSync(path.join(sets, `${name}.lock`))) continue;
    await removeTree(path.join(sets, name)).catch(() => undefined);
  }
};

const worktreeRoots = async (appRoot: string): Promise<string[]> => {
  const listing = await git(appRoot, ["worktree", "list", "--porcelain"]).catch(() => "");
  return listing
    .split("\n")
    .filter((line) => line.startsWith("worktree "))
    .map((line) => line.slice("worktree ".length).trim())
    .filter((dir) => path.resolve(dir) !== path.resolve(appRoot) && fs.existsSync(dir));
};

/**
 * The repo ignores `/node_modules/`, a folder; a draft's is a link, which git
 * sees as a file and would offer to commit. The app's exclude file covers
 * every worktree of it.
 */
export const ignoreLinkedModules = (appRoot: string) => {
  const exclude = path.join(appRoot, ".git", "info", "exclude");
  try {
    if (!fs.statSync(path.join(appRoot, ".git")).isDirectory()) return;
    const text = fs.existsSync(exclude) ? fs.readFileSync(exclude, "utf8") : "";
    if (text.split(/\r?\n/).includes("/node_modules")) return;
    fs.mkdirSync(path.dirname(exclude), { recursive: true });
    fs.appendFileSync(exclude, `${text && !text.endsWith("\n") ? "\n" : ""}/node_modules\n`);
  } catch {}
};

/** After a set was built: removes the sets nothing uses any more, keeping the app's, every worktree's and `keep`'s. */
export const pruneUnusedPackageSets = async (appRoot: string, keep: string[]) => {
  const others = await worktreeRoots(appRoot);
  await removeUnusedPackageSets(appRoot, [...keep, ...others.map(dependencyFingerprint)]).catch(() => undefined);
};

const appPackagesUsable = (appRoot: string) => {
  const modules = lstat(path.join(appRoot, "node_modules"));
  return modules?.isDirectory() === true && !modules.isSymbolicLink() && intact(appRoot);
};

export const prepareDraftDependencies = async (options: {
  draftRoot: string;
  appRoot: string;
  bun?: string;
  timeoutMs?: number;
}): Promise<DraftDependencies> => {
  const startedAt = Date.now();
  const appRoot = options.appRoot;
  const draftRoot = (await linkedWorktree(appRoot, options.draftRoot)).path;
  refuseEscapes(draftRoot);
  if (dependencyFingerprint(draftRoot) === dependencyFingerprint(appRoot) && appPackagesUsable(appRoot)) {
    const already = linkedTo(draftRoot, appRoot);
    await linkPackageSet(draftRoot, appRoot);
    ignoreLinkedModules(appRoot);
    return { mode: already ? "ready" : "linked", ms: Date.now() - startedAt };
  }
  const { store, built } = await ensurePackageSet({
    source: draftRoot,
    appRoot,
    ...(options.bun ? { bun: options.bun } : {}),
    ...(options.timeoutMs ? { timeoutMs: options.timeoutMs } : {}),
  });
  const already = linkedTo(draftRoot, store);
  await linkPackageSet(draftRoot, store);
  ignoreLinkedModules(appRoot);
  if (built) await pruneUnusedPackageSets(appRoot, [dependencyFingerprint(draftRoot)]);
  return { mode: built ? "installed" : already ? "ready" : "linked", ms: Date.now() - startedAt };
};
