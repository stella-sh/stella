/**
 * Frees disk on this computer by itself: no task, no model, the same rules every time.
 *
 * What fills a computer Stella works on is what her tasks leave behind, and Cargo and the other
 * build tools never take back: finished tasks' scratch folders, old Rune checkouts in
 * ~/.cargo/git/checkouts, the phone engine's target dirs, and caches a build regenerates (Xcode
 * DerivedData, Bun's package cache). It runs once a day, and every half hour while the disk has
 * under LOW_DISK_BYTES free, with shorter ages then. It never touches the user's own files, a
 * running or waiting task's scratch, the Trash (only its size is logged), or a checkout any
 * Cargo.lock in a checkout or worktree on this computer still pins. Each run is logged to
 * <dataDir>/state/upkeep/disk-cleanup.log (one JSON line: what it removed, sizes, free before and after).
 */
import { execFile } from "node:child_process";
import { promises as fs, statfsSync, type Dirent } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";

import type { BackgroundUpkeepChoice } from "@stella/contracts/upkeep";
import { forkDelayed, forkEvery } from "@stella/node-shared/shared/effect-timers.js";
import { readPrivateJsonValueSync, writePrivateFileSync } from "@stella/node-shared/shared/private-fs.js";
import { registerSleepHold } from "../shared/sleep-holds.js";
import { leftoverTaskProcesses } from "../shared/task-processes.js";

const GiB = 2 ** 30;
const HOUR = 60 * 60_000;
const DAY = 24 * HOUR;
export const LOW_DISK_BYTES = 25 * GiB;
export const ROUTINE_EVERY_MS = DAY;
export const LOW_DISK_EVERY_MS = 30 * 60_000;
export const CHECK_EVERY_MS = 10 * 60_000;
const FIRST_CHECK_MS = 3 * 60_000;
const LOG_LINES_KEPT = 200;
const SAMPLED_CHILDREN = 400;
const GIT_TIMEOUT_MS = 20_000;

export type DiskCleanupMode = "routine" | "low-disk";

/** How long something has to sit unused before it goes, by mode. */
const AGES: Record<DiskCleanupMode, Record<"finishedScratch" | "unknownScratch" | "cargoCheckout" | "buildOutput" | "derivedData", number>> = {
  routine: { finishedScratch: 12 * HOUR, unknownScratch: 3 * DAY, cargoCheckout: 7 * DAY, buildOutput: 14 * DAY, derivedData: 14 * DAY },
  "low-disk": { finishedScratch: HOUR, unknownScratch: DAY, cargoCheckout: 2 * DAY, buildOutput: 3 * DAY, derivedData: 2 * DAY },
};
/** Caches taken only when the disk is low: removing them costs a download or a rebuild later. */
const LOW_DISK_CACHE_AGE = 7 * DAY;

export type TaskStatus = "running" | "waiting" | "finished";

export type DiskCleanupHost = {
  dataDir: string;
  home: string;
  /** The installed app's checkout, whose Cargo.lock pins checkouts too. */
  appDir?: string | null;
  now(): number;
  choice(): BackgroundUpkeepChoice | null;
  /** Each thread's status where this computer knows it; a thread missing from the map isn't known here. */
  taskStatuses(threadIds: readonly string[]): Promise<Map<string, TaskStatus>>;
  log(event: string, data?: Record<string, unknown>): void;
};

export type RemovedItem = { kind: string; path: string; bytes: number };
export type DiskCleanupReport = {
  mode: DiskCleanupMode;
  dryRun: boolean;
  at: string;
  freeBefore: number;
  freeAfter: number;
  freed: number;
  removed: RemovedItem[];
  kept: Record<string, number>;
  notes: string[];
  trashBytes?: number;
};

type State = { ranAt: number | null };
const statePath = (dataDir: string) => path.join(dataDir, "state", "upkeep", "disk-cleanup.json");
const logPath = (dataDir: string) => path.join(dataDir, "state", "upkeep", "disk-cleanup.log");

const readState = (dataDir: string): State => {
  const value = readPrivateJsonValueSync(statePath(dataDir), "disk cleanup state") as Partial<State> | undefined;
  return { ranAt: typeof value?.ranAt === "number" && Number.isFinite(value.ranAt) ? value.ranAt : null };
};

export const freeBytes = (dir: string): number | null => {
  try {
    const stat = statfsSync(dir);
    return Number(stat.bavail) * Number(stat.bsize);
  } catch {
    return null;
  }
};

/** The cleanup due now, if any: low disk wins over the daily run. */
export const diskCleanupDue = (host: DiskCleanupHost): DiskCleanupMode | null => {
  const choice = host.choice();
  if (choice === "off") return null;
  const since = host.now() - (readState(host.dataDir).ranAt ?? 0);
  const free = freeBytes(host.home);
  // The daily run is the "tidy up" the user turned on; a disk about to fill is cleared unless they turned it off.
  if (free !== null && free < LOW_DISK_BYTES && since >= LOW_DISK_EVERY_MS) return "low-disk";
  if (choice === "on" && since >= ROUTINE_EVERY_MS) return "routine";
  return null;
};

let queue: Promise<unknown> = Promise.resolve();

/** Runs the cleanup when one is due. Calls queue behind each other, so two never run at once. */
export const maybeCleanDisk = (host: DiskCleanupHost): Promise<void> => {
  const next = queue
    .then(async () => {
      const mode = diskCleanupDue(host);
      if (mode) await cleanDisk(host, mode);
    })
    .catch((error: unknown) => host.log("upkeep.disk_cleanup_failed", { message: error instanceof Error ? error.message : String(error) }));
  queue = next;
  return next;
};

/**
 * Checks every CHECK_EVERY_MS while the worker is up (the first a few minutes after start), and once more as it
 * goes to sleep: the worker sleeps soon after its last task ends, so a cleanup due then runs before it does,
 * holding the sleep until it's done. Returns the stop.
 */
export const watchDisk = (host: DiskCleanupHost): (() => void) => {
  let running = 0;
  let triedBeforeSleep = false;
  const check = () => {
    running += 1;
    void maybeCleanDisk(host).finally(() => {
      running -= 1;
    });
  };
  const stopFirst = forkDelayed(FIRST_CHECK_MS, check);
  const stopEvery = forkEvery(CHECK_EVERY_MS, check);
  const releaseSleepHold = registerSleepHold({
    key: "disk-cleanup",
    blocker: (purpose) => {
      if (running > 0) return "upkeep";
      if (purpose === "update") return null;
      if (triedBeforeSleep || diskCleanupDue(host) === null) return null;
      triedBeforeSleep = true;
      check();
      return "upkeep";
    },
  });
  return () => {
    stopFirst();
    stopEvery();
    releaseSleepHold();
  };
};

// ── Measuring ────────────────────────────────────────────────────────────────────────────────

const lstat = (entry: string) => fs.lstat(entry).catch(() => undefined);
const readdir = (dir: string): Promise<Dirent[]> => fs.readdir(dir, { withFileTypes: true }).catch(() => []);

/** The newest mtime of an entry and what's in it, `depth` levels down (a sample: enough to tell a live folder). */
const newestChange = async (entry: string, depth = 2): Promise<number> => {
  const stat = await lstat(entry);
  if (!stat) return 0;
  let newest = stat.mtimeMs;
  if (depth === 0 || !stat.isDirectory()) return newest;
  for (const child of (await readdir(entry)).slice(0, SAMPLED_CHILDREN)) {
    newest = Math.max(newest, await newestChange(path.join(entry, child.name), child.isDirectory() ? depth - 1 : 0));
  }
  return newest;
};

/** Bytes on disk, without following links. */
const sizeOf = async (entry: string): Promise<number> => {
  const stat = await lstat(entry);
  if (!stat) return 0;
  const own = process.platform === "win32" ? stat.size : stat.blocks * 512;
  if (!stat.isDirectory()) return stat.isFile() && stat.nlink > 1 ? 0 : own;
  let total = own;
  for (const child of await readdir(entry)) total += await sizeOf(path.join(entry, child.name));
  return total;
};

const run = (command: string, args: string[], timeout = GIT_TIMEOUT_MS): Promise<string | null> =>
  new Promise((resolve) => {
    execFile(command, args, { timeout, maxBuffer: 1 << 26, windowsHide: true }, (error, stdout) => resolve(error ? null : stdout));
  });

// ── The run ──────────────────────────────────────────────────────────────────────────────────

type Run = {
  host: DiskCleanupHost;
  mode: DiskCleanupMode;
  dryRun: boolean;
  now: number;
  report: DiskCleanupReport;
};

const remove = async (ctx: Run, kind: string, entry: string): Promise<void> => {
  const bytes = await sizeOf(entry);
  if (!ctx.dryRun) await fs.rm(entry, { recursive: true, force: true, maxRetries: 2 });
  ctx.report.removed.push({ kind, path: entry, bytes });
};

const keep = (ctx: Run, why: string) => {
  ctx.report.kept[why] = (ctx.report.kept[why] ?? 0) + 1;
};

export const cleanDisk = async (
  host: DiskCleanupHost,
  mode: DiskCleanupMode,
  options: { dryRun?: boolean } = {},
): Promise<DiskCleanupReport> => {
  const now = host.now();
  const dryRun = options.dryRun === true;
  const freeBefore = freeBytes(host.home) ?? 0;
  const report: DiskCleanupReport = {
    mode,
    dryRun,
    at: new Date(now).toISOString(),
    freeBefore,
    freeAfter: freeBefore,
    freed: 0,
    removed: [],
    kept: {},
    notes: [],
  };
  const ctx: Run = { host, mode, dryRun, now, report };
  if (!dryRun) writePrivateFileSync(statePath(host.dataDir), `${JSON.stringify({ ranAt: now })}\n`);
  const steps: [string, () => Promise<void>][] = [
    ["scratch", () => finishedScratch(ctx)],
    ["cargo checkouts", () => cargoCheckouts(ctx)],
    ["build output", () => buildOutputs(ctx)],
    ["caches", () => caches(ctx)],
  ];
  for (const [name, step] of steps) {
    try {
      await step();
    } catch (error) {
      report.notes.push(`${name}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  report.trashBytes = await trashBytes(host.home);
  report.freeAfter = freeBytes(host.home) ?? freeBefore;
  report.freed = dryRun ? report.removed.reduce((sum, item) => sum + item.bytes, 0) : Math.max(0, report.freeAfter - freeBefore);
  if (!dryRun) await appendLog(host.dataDir, report);
  host.log(dryRun ? "upkeep.disk_cleanup_dry_run" : "upkeep.disk_cleaned", {
    mode,
    freedGiB: +(report.freed / GiB).toFixed(2),
    freeGiB: +(report.freeAfter / GiB).toFixed(1),
    removed: report.removed.length,
    ...(report.notes.length ? { notes: report.notes } : {}),
  });
  return report;
};

const appendLog = async (dataDir: string, report: DiskCleanupReport) => {
  const file = logPath(dataDir);
  const earlier = (await fs.readFile(file, "utf8").catch(() => "")).split("\n").filter(Boolean);
  const lines = [...earlier, JSON.stringify(report)].slice(-LOG_LINES_KEPT);
  writePrivateFileSync(file, `${lines.join("\n")}\n`);
};

// ── Finished tasks' scratch: <dataDir>/tmp/<thread id> ───────────────────────────────────────

/** Text that names folders a schedule still runs from: its prompts and saved scripts. */
const scheduleText = async (dataDir: string): Promise<string> => {
  const parts = [await fs.readFile(path.join(dataDir, "local-scheduler.json"), "utf8").catch(() => "")];
  const scripts = path.join(dataDir, "schedule-scripts");
  for (const entry of await readdir(scripts)) {
    if (!entry.isFile() || entry.name.endsWith(".state.json")) continue;
    const stat = await lstat(path.join(scripts, entry.name));
    if (stat && stat.size < 1 << 20) parts.push(await fs.readFile(path.join(scripts, entry.name), "utf8").catch(() => ""));
  }
  return parts.join("\n");
};

/** The repositories of git worktrees inside a folder (a `.git` file names its repository's worktree entry). */
const worktreeRepos = async (folder: string, depth = 2): Promise<string[]> => {
  const found: string[] = [];
  const gitFile = path.join(folder, ".git");
  const stat = await lstat(gitFile);
  if (stat?.isFile()) {
    const pointer = /^gitdir:\s*(.+)$/m.exec(await fs.readFile(gitFile, "utf8").catch(() => ""))?.[1]?.trim();
    if (pointer) {
      const gitdir = path.resolve(folder, pointer);
      // <repo>/.git/worktrees/<name>: the repository's git dir is two up.
      if (path.basename(path.dirname(gitdir)) === "worktrees") found.push(path.dirname(path.dirname(gitdir)));
    }
  }
  if (depth > 0 && !stat?.isDirectory()) {
    for (const child of (await readdir(folder)).slice(0, SAMPLED_CHILDREN)) {
      if (child.isDirectory() && child.name !== "node_modules" && child.name !== ".git") {
        found.push(...(await worktreeRepos(path.join(folder, child.name), depth - 1)));
      }
    }
  }
  return found;
};

const finishedScratch = async (ctx: Run) => {
  const root = path.join(ctx.host.dataDir, "tmp");
  const entries = await readdir(root);
  if (entries.length === 0) return;
  const names = entries.map((entry) => entry.name);
  const [statuses, processes, schedules] = await Promise.all([
    ctx.host.taskStatuses(names),
    leftoverTaskProcesses(ctx.host.dataDir).catch(() => new Map<string, unknown>()),
    scheduleText(ctx.host.dataDir),
  ]);
  const ages = AGES[ctx.mode];
  for (const name of names) {
    const status = statuses.get(name);
    if (status === "running" || status === "waiting") {
      keep(ctx, "scratch: task live");
      continue;
    }
    if (processes.has(name)) {
      keep(ctx, "scratch: task's processes still running");
      continue;
    }
    if ([`tmp/${name}`, `tmp\\${name}`, `tmp\\\\${name}`].some((needle) => schedules.includes(needle))) {
      keep(ctx, "scratch: a schedule names it");
      continue;
    }
    const folder = path.join(root, name);
    const age = ctx.now - (await newestChange(folder));
    if (age < (status === "finished" ? ages.finishedScratch : ages.unknownScratch)) {
      keep(ctx, "scratch: changed lately");
      continue;
    }
    const repos = await worktreeRepos(folder);
    await remove(ctx, status === "finished" ? "scratch of a finished task" : "scratch of a task not known here", folder);
    // The repository forgets the worktrees that were in it.
    if (!ctx.dryRun) for (const repo of new Set(repos)) await run("git", ["--git-dir", repo, "worktree", "prune"]);
  }
};

// ── Cargo's git checkouts no Cargo.lock here pins ───────────────────────────────────────────

const LOCK_GIT_SOURCE = /^source = "git\+[^"#]*#([0-9a-f]{40})"/gm;
const SKIPPED_DIRS = new Set(["node_modules", "target", ".git", "build", "dist", ".cache", "Library"]);

/** Folders that hold checkouts: the usual project folders in the home, Stella's own, and the app's checkout. */
const projectRoots = (host: DiskCleanupHost): string[] => [
  ...["projects", "Projects", "code", "Code", "src", "dev", "Developer", "repos", "git", "work", "workspace"].map((name) => path.join(host.home, name)),
  ...["tmp", "projects", "drafts", "worktrees", "workspaces", "agents"].map((name) => path.join(host.dataDir, name)),
  ...(host.appDir ? [host.appDir] : []),
];

/** Every Cargo.lock in the checkouts and worktrees on this computer, by the full commits of the git sources it pins. */
const pinnedCommits = async (host: DiskCleanupHost): Promise<{ commits: Set<string>; locks: number; unread: number }> => {
  const candidates = new Set<string>();
  const visit = async (dir: string, depth: number) => {
    const real = await fs.realpath(dir).catch(() => null);
    if (!real || candidates.has(real)) return;
    candidates.add(real);
    if (depth === 0) return;
    for (const child of (await readdir(real)).slice(0, SAMPLED_CHILDREN)) {
      if (child.isDirectory() && !SKIPPED_DIRS.has(child.name)) await visit(path.join(real, child.name), depth - 1);
    }
  };
  for (const root of projectRoots(host)) await visit(root, root.startsWith(host.dataDir) ? 3 : 2);
  // Worktrees live anywhere: each repository lists its own.
  const worktrees = new Set<string>();
  for (const dir of candidates) {
    const git = await lstat(path.join(dir, ".git"));
    if (!git) continue;
    worktrees.add(dir);
    if (!git.isDirectory()) continue;
    const listed = await run("git", ["-C", dir, "worktree", "list", "--porcelain"]);
    for (const match of (listed ?? "").matchAll(/^worktree (.+)$/gm)) worktrees.add(match[1]!);
  }
  const lockFiles = new Set<string>();
  let unread = 0;
  for (const dir of candidates) if (await lstat(path.join(dir, "Cargo.lock"))) lockFiles.add(path.join(dir, "Cargo.lock"));
  for (const tree of worktrees) {
    const files = await run("git", ["-C", tree, "ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", "*Cargo.lock"]);
    if (files === null && (await lstat(tree))) unread += 1;
    for (const file of (files ?? "").split("\0")) if (file) lockFiles.add(path.join(tree, file));
  }
  const commits = new Set<string>();
  let locks = 0;
  for (const file of lockFiles) {
    const text = await fs.readFile(file, "utf8").catch(() => null);
    if (text === null) continue;
    locks += 1;
    for (const match of text.matchAll(LOCK_GIT_SOURCE)) commits.add(match[1]!);
  }
  return { commits, locks, unread };
};

/** When Cargo last used each checkout (`<repo dir>/<short id>`), from its own tracker (Cargo 1.78+). */
const checkoutLastUse = (cargoHome: string): Map<string, number> => {
  const used = new Map<string, number>();
  const file = path.join(cargoHome, ".global-cache");
  try {
    const requireRuntime = createRequire(import.meta.url);
    type Row = { repo: string; rev: string; at: number };
    const query = "SELECT git_db.name AS repo, git_checkout.name AS rev, git_checkout.timestamp AS at FROM git_checkout JOIN git_db ON git_checkout.git_id = git_db.id";
    let rows: Row[];
    if (process.versions.bun) {
      const { Database } = requireRuntime("bun:sqlite") as { Database: new (file: string, options: { readonly: boolean }) => { query(sql: string): { all(): Row[] }; close(): void } };
      const db = new Database(file, { readonly: true });
      try {
        rows = db.query(query).all();
      } finally {
        db.close();
      }
    } else {
      const { DatabaseSync } = requireRuntime("node:sqlite") as { DatabaseSync: new (file: string, options: { readOnly: boolean }) => { prepare(sql: string): { all(): Row[] }; close(): void } };
      const db = new DatabaseSync(file, { readOnly: true });
      try {
        rows = db.prepare(query).all();
      } finally {
        db.close();
      }
    }
    for (const row of rows) used.set(`${row.repo}/${row.rev}`, row.at * 1000);
  } catch {
    // No tracker (an older Cargo) or it is busy: the checkout's own times stand in.
  }
  return used;
};

const cargoCheckouts = async (ctx: Run) => {
  const cargoHome = process.env.CARGO_HOME || path.join(ctx.host.home, ".cargo");
  const root = path.join(cargoHome, "git", "checkouts");
  const repos = (await readdir(root)).filter((entry) => entry.isDirectory());
  if (repos.length === 0) return;
  const { commits, locks, unread } = await pinnedCommits(ctx.host);
  // Removing a pinned checkout is never worth it: when any checkout couldn't be read, none goes.
  if (locks === 0 || unread > 0) {
    ctx.report.notes.push(locks === 0 ? "cargo checkouts: no Cargo.lock found here, so none removed" : `cargo checkouts: ${unread} checkouts couldn't be read, so none removed`);
    return;
  }
  const pinned = [...commits];
  const lastUse = checkoutLastUse(cargoHome);
  const maxAge = AGES[ctx.mode].cargoCheckout;
  for (const repo of repos) {
    const repoDir = path.join(root, repo.name);
    const revs = (await readdir(repoDir)).filter((entry) => entry.isDirectory());
    for (const rev of revs) {
      if (pinned.some((commit) => commit.startsWith(rev.name))) {
        keep(ctx, "cargo checkout: a Cargo.lock pins it");
        continue;
      }
      const dir = path.join(repoDir, rev.name);
      const used = lastUse.get(`${repo.name}/${rev.name}`) ?? (await newestChange(dir, 1));
      if (ctx.now - used < maxAge) {
        keep(ctx, "cargo checkout: used lately");
        continue;
      }
      await remove(ctx, "cargo checkout no Cargo.lock pins", dir);
    }
    // A repository's folder with no checkout left goes too (its clone stays in git/db, so any rev checks out again offline).
    if (!ctx.dryRun && (await readdir(repoDir)).length === 0) await fs.rmdir(repoDir).catch(() => undefined);
  }
};

// ── Stella's own build output ───────────────────────────────────────────────────────────────

/** Target dirs Stella's scripts build into outside any checkout (packages/mobile-rune/scripts, packages/desktop-rune/p2p). */
const buildOutputDirs = (home: string): string[] => {
  const dirs = [
    process.env.STELLA_MOBILE_TARGET_DIR || path.join(home, "projects", ".rune-target-mobile"),
    path.join(home, "Projects", ".rune-target-android"),
  ];
  if (process.platform === "darwin") dirs.push(path.join(home, "Library", "Caches", "stella-p2p"));
  else if (process.platform === "win32") dirs.push(path.join(process.env.LOCALAPPDATA || path.join(home, "AppData", "Local"), "stella-p2p"));
  else dirs.push(path.join(process.env.XDG_CACHE_HOME || path.join(home, ".cache"), "stella-p2p"));
  return dirs;
};

const buildOutputs = async (ctx: Run) => {
  const seen = new Set<string>();
  for (const dir of buildOutputDirs(ctx.host.home)) {
    const real = await fs.realpath(dir).catch(() => null);
    if (!real || seen.has(real)) continue;
    seen.add(real);
    if (ctx.now - (await newestChange(real, 3)) < AGES[ctx.mode].buildOutput) {
      keep(ctx, "build output: built lately");
      continue;
    }
    await remove(ctx, "build output not built into lately", real);
  }
};

// ── Caches a build regenerates ─────────────────────────────────────────────────────────────

const removeChildrenOlderThan = async (ctx: Run, kind: string, dir: string, maxAge: number, depth = 1) => {
  for (const child of await readdir(dir)) {
    const entry = path.join(dir, child.name);
    if (ctx.now - (await newestChange(entry, depth)) >= maxAge) await remove(ctx, kind, entry);
    else keep(ctx, `${kind}: used lately`);
  }
};

const caches = async (ctx: Run) => {
  const home = ctx.host.home;
  if (process.platform === "darwin") {
    // One folder per Xcode project's build; Xcode rebuilds it on the next build.
    await removeChildrenOlderThan(ctx, "Xcode DerivedData", path.join(home, "Library", "Developer", "Xcode", "DerivedData"), AGES[ctx.mode].derivedData);
  }
  if (ctx.mode !== "low-disk") return;
  if (process.platform === "darwin") {
    await removeChildrenOlderThan(ctx, "Xcode cache", path.join(home, "Library", "Caches", "com.apple.dt.Xcode"), LOW_DISK_CACHE_AGE);
    await removeChildrenOlderThan(ctx, "Simulator cache", path.join(home, "Library", "Developer", "CoreSimulator", "Caches"), LOW_DISK_CACHE_AGE);
    // Simulators whose iOS runtime is gone can't boot again.
    if (!ctx.dryRun) {
      const before = freeBytes(home);
      if ((await run("xcrun", ["simctl", "delete", "unavailable"], 120_000)) !== null) {
        const after = freeBytes(home);
        if (before !== null && after !== null && after > before) ctx.report.removed.push({ kind: "unavailable simulators", path: "xcrun simctl delete unavailable", bytes: after - before });
      }
    }
  }
  // Bun's package cache: an entry left unused costs a download when a lockfile asks for it again.
  const bunCache = process.env.BUN_INSTALL_CACHE_DIR || path.join(process.env.BUN_INSTALL || path.join(home, ".bun"), "install", "cache");
  await removeChildrenOlderThan(ctx, "Bun package cache", bunCache, LOW_DISK_CACHE_AGE, 0);
};

/** The Trash's size, for the log: emptying it is the user's call, never this cleanup's. */
const trashBytes = async (home: string): Promise<number | undefined> => {
  const trash =
    process.platform === "darwin"
      ? path.join(home, ".Trash")
      : process.platform === "win32"
        ? null
        : path.join(process.env.XDG_DATA_HOME || path.join(home, ".local", "share"), "Trash");
  if (!trash || !(await lstat(trash))) return undefined;
  return await sizeOf(trash).catch(() => undefined);
};

