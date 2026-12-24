// Where Rune test-copy runs (session.ts, perf.ts) keep their folders, and the sweep that stops dead ones piling up.
//
// A run folder holds the copy's whole Stella data dir (hundreds of MB once an agent has run), so it must sit on
// disk: on Linux /tmp is usually tmpfs, i.e. RAM and swap, and dozens of stopped runs there once filled enough
// memory for systemd-oomd to kill the user's own Stella. Linux uses /var/tmp (on disk, and like /tmp it gives
// short paths: the runtime, bridge and Wayland sockets live under the run folder and Unix socket paths stop at
// 108 bytes, which a run under ~/.cache would overshoot). macOS's /tmp and Windows' temp folder are on disk.
//
// Runs live in a folder of this user's own inside that temp root (srr-<uid>, mode 0700, kept short for the socket
// limit), and each run folder carries a marker naming it, which says `test: true` when a Stella task started it. The
// sweep looks only there and deletes only folders with that mark: a copy a person opened and keeps, one from before
// the mark and any other folder stay however old they are, and are listed instead. Remove those by hand.

import { createHash } from "node:crypto";
import { chmodSync, closeSync, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync, constants } from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { installedAppSharingGit } from "./isolation.mjs";
import { releaseRunSink, type RunSink } from "./run-sink";

const LINUX = process.platform === "linux";
const WIN = process.platform === "win32";

const DEAD_RUN_MS = 2 * 60 * 60 * 1000;
const KEPT_RUN_MS = 24 * 60 * 60 * 1000;

const MARKER = ".stella-rune-run";
const MARKER_KIND = "stella-rune-run/2"; // /1 had no test mark, and scripts from then swept every /1 folder
const RUN_NAME = /^sr-[a-z0-9-]{1,22}$/i;

const uid = () => process.getuid?.();

const tempRoot = () => (LINUX && existsSync("/var/tmp") ? "/var/tmp" : "/tmp");

/**
 * STELLA_RUNE_RUNS_DIR, or this user's private folder in the temp root. On Windows it is outside the user's profile
 * (the temporary folder is inside it): a copy runs as another account there (win-jail.ts), which must reach its own
 * run folder and nothing of the profile.
 */
export const runsRoot = () => {
  const configured = process.env.STELLA_RUNE_RUNS_DIR?.trim();
  if (configured) return configured;
  if (WIN) return path.join(process.env.ProgramData || "C:\\ProgramData", "stella-test-copies", os.userInfo().username);
  return path.join(tempRoot(), `srr-${uid() ?? "u"}`);
};

/**
 * Windows: the runs folder is this user's and SYSTEM's alone (ProgramData lets every account read the folders made in
 * it); win-jail.ts `grant` then opens each run folder to the test account, and only it.
 */
export const closeToOthers = (root: string) => {
  const me = os.userInfo().username.toLowerCase();
  // Entries other than this user's and SYSTEM's (Administrators may hold one too), or inherited ones. A listing that
  // fails or shows no entry at all is not a private folder: it refuses.
  const strangers = () => {
    const r = spawnSync("icacls", [root], { encoding: "utf8", windowsHide: true });
    const listed = (r.stdout ?? "").split(/\r?\n/).map((line) => line.replace(root, "").trim()).filter((line) => line.includes(":("));
    if (r.status !== 0 || !listed.length) fail(`Could not read who may use the runs folder ${root}: ${((r.stdout ?? "") + (r.stderr ?? "")).trim() || r.error?.message || `icacls exit ${r.status}`}`);
    return listed.filter((line) => line.includes("(I)") || (!/^(NT AUTHORITY\\SYSTEM|BUILTIN\\Administrators):/i.test(line) && !line.toLowerCase().includes(`\\${me}:`)));
  };
  if (!strangers().length) return;
  const r = spawnSync("icacls", [root, "/inheritance:r", "/grant:r", `${os.userInfo().username}:(OI)(CI)F`, "*S-1-5-18:(OI)(CI)F", "/Q"], { encoding: "utf8", windowsHide: true });
  if (r.status !== 0) fail(`Could not make the runs folder ${root} private: ${((r.stdout ?? "") + (r.stderr ?? "")).trim() || r.error?.message || `icacls exit ${r.status}`}`);
  const left = strangers();
  if (left.length) fail(`The runs folder ${root} is still open to others: ${left.join("; ")}`);
};

export const runDirFor = (name: string) => path.join(runsRoot(), `sr-${name}`);

const isDraftCheckout = (repo: string): boolean => {
  const installed = installedAppSharingGit(repo);
  if (!installed) return false;
  const gitPath = (which: string) => {
    const out = spawnSync("git", ["rev-parse", "--path-format=absolute", which], { cwd: repo, encoding: "utf8", windowsHide: true }).stdout?.trim() ?? "";
    try { return realpathSync(out); } catch { return out; }
  };
  const real = (entry: string) => { try { return realpathSync(entry); } catch { return path.resolve(entry); } };
  return gitPath("--absolute-git-dir") !== gitPath("--git-common-dir") && real(installed) !== real(repo);
};

export const defaultRunName = (repo: string) => `${isDraftCheckout(repo) ? "d" : "c"}${createHash("sha256").update(repo).digest("hex").slice(0, 7)}`;

const fail = (message: string): never => {
  throw new Error(message);
};

export function ensureRunsRoot(): string {
  const root = runsRoot();
  try { mkdirSync(root, { recursive: true, mode: 0o700 }); } catch {}
  let info;
  try { info = lstatSync(root); } catch (error) { return fail(`Could not create the runs folder ${root}: ${(error as Error).message}`); }
  if (info.isSymbolicLink() || !info.isDirectory()) fail(`The runs folder ${root} is not a folder of its own (a link or a file); remove it or set STELLA_RUNE_RUNS_DIR.`);
  const me = uid();
  if (me !== undefined && info.uid !== me) fail(`The runs folder ${root} belongs to another user; set STELLA_RUNE_RUNS_DIR to a folder of yours.`);
  if (!WIN && (info.mode & 0o022) !== 0) fail(`Others can write to the runs folder ${root}; make it 0700 or set STELLA_RUNE_RUNS_DIR.`);
  if (WIN && !process.env.STELLA_RUNE_RUNS_DIR?.trim()) closeToOthers(root);
  return root;
}

/** `test`: a Stella task starts it. A folder that was there before keeps what it was: a test start never makes one sweepable. */
export function markRunDir(dir: string, { test, existing }: { test: boolean; existing: boolean }) {
  ensureRunsRoot();
  const sweepable = existing ? markedTest(dir) : test;
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const info = lstatSync(dir);
  if (info.isSymbolicLink() || !info.isDirectory()) fail(`${dir} is not a folder.`);
  writeFileSync(path.join(dir, MARKER), JSON.stringify({ kind: MARKER_KIND, name: path.basename(dir), uid: uid() ?? null, test: sweepable, at: new Date().toISOString() }) + "\n", { mode: 0o600 });
}

export function markedTest(dir: string): boolean {
  const file = path.join(dir, MARKER);
  let fd: number | undefined;
  try {
    const info = lstatSync(file);
    if (!info.isFile() || (uid() !== undefined && info.uid !== uid()) || info.size > 4096) return false;
    fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    const opened = fstatSync(fd);
    if (opened.ino !== info.ino || opened.dev !== info.dev) return false;
    const marker = JSON.parse(readFileSync(fd, "utf8"));
    return marker?.kind === MARKER_KIND && marker.test === true && marker.name === path.basename(dir) && (marker.uid ?? null) === (uid() ?? null);
  } catch {
    return false;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code === "EPERM"; } };

const readRecord = (file: string): { pids?: Record<string, number>; keptData?: boolean; sink?: RunSink } | null => {
  try { return JSON.parse(readFileSync(file, "utf8")); } catch { return null; }
};

const mtime = (file: string) => { try { return statSync(file).mtimeMs; } catch { return 0; } };

/** Deletes dead test runs. `left`: folders as old that no test's mark names, left alone. */
export function sweepDeadRuns(keep: string): { swept: string[]; left: string[] } {
  const root = ensureRunsRoot();
  const me = uid();
  const now = Date.now();
  const swept: string[] = [];
  const left: string[] = [];
  let entries: string[];
  try { entries = readdirSync(root).filter((name) => RUN_NAME.test(name)); } catch { return { swept, left }; }
  for (const name of entries) {
    const dir = path.join(root, name);
    if (path.resolve(dir) === path.resolve(keep)) continue;
    let info;
    try { info = lstatSync(dir); } catch { continue; }
    if (info.isSymbolicLink() || !info.isDirectory() || (me !== undefined && info.uid !== me)) continue;
    const pointer = readRecord(path.join(dir, "run.json"));
    const last = readRecord(path.join(dir, "last-run.json"));
    if (Object.values({ ...last?.pids, ...pointer?.pids }).some((pid) => typeof pid === "number" && pid > 0 && alive(pid))) continue;
    const touched = Math.max(info.mtimeMs, ...[MARKER, "run.json", "last-run.json", "host.log", "metrics.jsonl", "desktop.log"].map((f) => mtime(path.join(dir, f))));
    if (now - touched < (last?.keptData ? KEPT_RUN_MS : DEAD_RUN_MS)) continue;
    if (!markedTest(dir)) { left.push(dir); continue; }
    if (!releaseRunSink(dir, pointer?.sink ?? last?.sink)) continue;
    try { forceRemove(dir); swept.push(dir); } catch {}
  }
  return { swept, left };
}

const unlockFolders = (dir: string): void => {
  let info;
  try { info = lstatSync(dir); } catch { return; }
  if (info.isSymbolicLink() || !info.isDirectory()) return;
  if ((info.mode & 0o700) !== 0o700) try { chmodSync(dir, (info.mode & 0o7777) | 0o700); } catch {}
  let names: string[] = [];
  try { names = readdirSync(dir); } catch {}
  for (const name of names) unlockFolders(path.join(dir, name));
};

/**
 * Removes a run folder, or part of one, even where the Linux home jail's overlays (session.ts) left folders this
 * user can't enter: the kernel makes each overlay's `work/work` mode 000, and folders copied up from a read-only
 * tree keep their read-only modes. A plain recursive rm fails there and the folder then blocks the next start.
 */
export function forceRemove(dir: string): void {
  try { rmSync(dir, { recursive: true, force: true }); return; } catch {}
  unlockFolders(dir);
  rmSync(dir, { recursive: true, force: true });
}
