import { execFile } from "node:child_process";
import { promises as fs } from "node:fs";
import path from "node:path";
import { oldestGitWriteStartedAt } from "./git.js";

/**
 * A ref lock (`packed-refs.lock`, `HEAD.lock`, `refs/…/<name>.lock`) lives only for one ref transaction: git
 * takes it, writes the new value, renames it over the ref, all in milliseconds and never across anyone's input.
 * One older than this was left by a git that was killed mid-transaction (see `writesGitState` in git.ts), and
 * nothing will ever remove it: every later write to that ref fails until someone deletes it.
 */
export const STALE_GIT_LOCK_MS = 5 * 60_000;

export type GitLock = { name: string; ageMs: number; bytes: number };

const walkLocks = async (dir: string, found: string[]) => {
  let entries;
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT" || (error as NodeJS.ErrnoException).code === "ENOTDIR") return;
    throw error;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) await walkLocks(full, found);
    else if (entry.isFile() && entry.name.endsWith(".lock")) found.push(full);
  }
};

/** `[[dd-]hh:]mm:ss`, as `ps -o etime` prints how long a process has run. */
const parseElapsed = (text: string): number | null => {
  const match = /^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+)$/.exec(text.trim());
  if (!match) return null;
  const [, days = "0", hours = "0", minutes = "0", seconds = "0"] = match;
  return (((Number(days) * 24 + Number(hours)) * 60 + Number(minutes)) * 60 + Number(seconds)) * 1000;
};

/**
 * How long the longest-running git on this computer has been running (ms), or null when ps can't say (Windows,
 * or ps missing). Daemons (`git credential-cache--daemon`, `git fsmonitor--daemon`) hold no ref locks and are left out.
 */
export const longestRunningGitMs = (): Promise<number | null> => {
  if (process.platform === "win32") return Promise.resolve(null);
  return new Promise((resolve) => {
    execFile("ps", ["-A", "-o", "etime=,args="], { timeout: 10_000, maxBuffer: 8 * 1024 * 1024, windowsHide: true }, (error, stdout) => {
      if (error) {
        resolve(null);
        return;
      }
      let longest = 0;
      for (const line of String(stdout).split("\n")) {
        const match = /^\s*(\S+)\s+(\S+)(.*)$/.exec(line);
        if (!match) continue;
        const program = path.basename(match[2]!);
        if (program !== "git" && !program.startsWith("git-")) continue;
        if (`${program}${match[3]}`.includes("--daemon")) continue;
        const elapsed = parseElapsed(match[1]!);
        if (elapsed !== null && elapsed > longest) longest = elapsed;
      }
      resolve(longest);
    });
  });
};

/**
 * Removes ref lock files under a repository's common git dir (`packed-refs.lock`, `HEAD.lock`, `refs/**.lock`)
 * that a killed git left behind: older than `olderThanMs` and not possibly held by a git still running, whether
 * one this process started or any git on the computer that has been running at least as long as the lock existed.
 * `removed` are gone; `held` were old enough but might belong to such a git, so they stay for the next look.
 */
export const clearStaleGitLocks = async (
  commonDir: string,
  options: { olderThanMs?: number; now?: number } = {},
): Promise<{ removed: GitLock[]; held: GitLock[] }> => {
  const olderThanMs = options.olderThanMs ?? STALE_GIT_LOCK_MS;
  const candidates: string[] = [];
  for (const name of ["packed-refs.lock", "HEAD.lock"]) {
    const full = path.join(commonDir, name);
    if (await fs.stat(full).then((stat) => stat.isFile(), () => false)) candidates.push(full);
  }
  await walkLocks(path.join(commonDir, "refs"), candidates);
  const removed: GitLock[] = [];
  const held: GitLock[] = [];
  if (candidates.length === 0) return { removed, held };
  const now = options.now ?? Date.now();
  const old: Array<{ full: string; lock: GitLock; mtimeMs: number; ino: number }> = [];
  for (const full of candidates) {
    const stat = await fs.stat(full).catch(() => null);
    if (!stat) continue;
    const ageMs = Math.max(0, now - stat.mtimeMs);
    if (ageMs < olderThanMs) continue;
    old.push({ full, mtimeMs: stat.mtimeMs, ino: stat.ino, lock: { name: path.relative(commonDir, full).split(path.sep).join("/"), ageMs: Math.round(ageMs), bytes: stat.size } });
  }
  if (old.length === 0) return { removed, held };
  const ownOldest = oldestGitWriteStartedAt();
  const longestGit = await longestRunningGitMs();
  for (const { full, lock, mtimeMs, ino } of old) {
    const ownMightHold = ownOldest !== null && ownOldest <= mtimeMs;
    const otherMightHold = longestGit !== null && longestGit >= lock.ageMs;
    if (ownMightHold || otherMightHold) {
      held.push(lock);
      continue;
    }
    // Only the lock that was judged: one a git renamed away and another took meanwhile is a new file.
    const again = await fs.stat(full).catch(() => null);
    if (!again || again.ino !== ino || again.mtimeMs !== mtimeMs) continue;
    try {
      await fs.unlink(full);
      removed.push(lock);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") held.push(lock);
    }
  }
  return { removed, held };
};