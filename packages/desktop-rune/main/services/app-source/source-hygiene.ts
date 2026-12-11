import { createHash, randomBytes } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import { clearStaleGitLocks, longestRunningGitMs, STALE_GIT_LOCK_MS, type GitLock } from "@stella/node-shared/app-source/git-locks.js";

/**
 * What the release slot switcher (release-bundle-fetcher.ts) and the background source syncer (source-syncer.ts)
 * both do to an install's checkout and downloads: find its git folders without git (it may be broken), clear the
 * lock files a killed git left, set the person's files aside instead of overwriting them, and download a file
 * whose size and sha256 are known before anything uses it.
 */

export type SyncLog = (event: string, data?: Record<string, unknown>) => void;

export const SET_ASIDE_DIR = "stella-set-aside";
export const TRUSTED_RELEASE_ORIGINS: readonly string[] = ["https://dl.stella.sh", "https://releases.stella.sh"];

const LOCAL_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);

/** An https URL on Stella's release origins, or with allowLocal (a local verification harness) one on this computer. */
export const isTrustedReleaseUrl = (raw: string, allowLocal = false): boolean => {
  try {
    const url = new URL(raw);
    if (url.username || url.password) return false;
    if (url.protocol === "https:" && TRUSTED_RELEASE_ORIGINS.includes(url.origin)) return true;
    return allowLocal && (url.protocol === "http:" || url.protocol === "https:") && LOCAL_HOSTS.has(url.hostname);
  } catch {
    return false;
  }
};

/** sourceAppDir's git folder and common git folder, read from the files (no git, so a broken repository still answers). */
export const gitDirsOf = async (sourceAppDir: string): Promise<{ gitDir: string; commonDir: string } | null> => {
  const dotGit = path.join(sourceAppDir, ".git");
  const stat = await fs.stat(dotGit).catch(() => null);
  if (!stat) return null;
  let gitDir = dotGit;
  if (stat.isFile()) {
    const pointer = /^gitdir:\s*(.+)$/m.exec(await fs.readFile(dotGit, "utf8").catch(() => ""))?.[1]?.trim();
    if (!pointer) return null;
    gitDir = path.resolve(sourceAppDir, pointer);
  }
  const common = (await fs.readFile(path.join(gitDir, "commondir"), "utf8").catch(() => "")).trim();
  return { gitDir, commonDir: common ? path.resolve(gitDir, common) : gitDir };
};

/** A ref of sourceAppDir's repository read from the files (the loose ref, then packed-refs), without running git. */
export const readRefFromFiles = async (sourceAppDir: string, ref: string): Promise<string | null> => {
  const dirs = await gitDirsOf(sourceAppDir);
  if (!dirs) return null;
  const sha = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;
  const loose = (await fs.readFile(path.join(dirs.commonDir, ref), "utf8").catch(() => "")).trim();
  if (sha.test(loose)) return loose;
  const packed = await fs.readFile(path.join(dirs.commonDir, "packed-refs"), "utf8").catch(() => "");
  for (const line of packed.split("\n")) {
    const [commit, name] = line.trim().split(" ");
    if (name === ref && commit && sha.test(commit)) return commit;
  }
  return null;
};

/** A lock no git can still be writing behind: an empty one after a minute, any other after five. */
const EMPTY_LOCK_STALE_MS = 60_000;

/**
 * Clears lock files a killed git left in sourceAppDir's repository: ref locks (clearStaleGitLocks) and the
 * top-level ones (index.lock, packed-refs.lock, HEAD.lock, shallow.lock, config.lock, Stella's incoming.lock…),
 * an empty one after 60 s and any other after 5 min, only while no git on this computer has run that long.
 */
export const sweepDeadGitLocks = async (sourceAppDir: string, log?: SyncLog): Promise<{ removed: string[]; held: string[] }> => {
  const dirs = await gitDirsOf(sourceAppDir);
  if (!dirs) return { removed: [], held: [] };
  const removed: string[] = [];
  const held: string[] = [];
  const refs = await clearStaleGitLocks(dirs.commonDir, { olderThanMs: EMPTY_LOCK_STALE_MS }).catch(() => ({ removed: [] as GitLock[], held: [] as GitLock[] }));
  for (const lock of refs.removed) removed.push(lock.name);
  for (const lock of refs.held) held.push(lock.name);
  const now = Date.now();
  let longestGit: number | null | undefined;
  for (const folder of new Set([dirs.gitDir, dirs.commonDir])) {
    const names = await fs.readdir(folder).catch(() => [] as string[]);
    for (const name of names) {
      if (!name.endsWith(".lock")) continue;
      // clearStaleGitLocks judged the common dir's ref locks already.
      if (folder === dirs.commonDir && (name === "packed-refs.lock" || name === "HEAD.lock")) continue;
      const full = path.join(folder, name);
      const stat = await fs.stat(full).catch(() => null);
      if (!stat?.isFile()) continue;
      const ageMs = Math.max(0, now - stat.mtimeMs);
      if (ageMs < (stat.size === 0 ? EMPTY_LOCK_STALE_MS : STALE_GIT_LOCK_MS)) continue;
      if (longestGit === undefined) longestGit = await longestRunningGitMs().catch(() => null);
      if (longestGit !== null && longestGit >= ageMs) {
        held.push(name);
        continue;
      }
      const again = await fs.stat(full).catch(() => null);
      if (!again || again.ino !== stat.ino || again.mtimeMs !== stat.mtimeMs) continue;
      if (await fs.unlink(full).then(() => true, () => false)) removed.push(path.relative(dirs.commonDir, full).split(path.sep).join("/") || name);
    }
  }
  if (removed.length || held.length) log?.("app-source.dead-locks", { removed: removed.join(", "), held: held.join(", ") });
  return { removed, held };
};

/** A new <common git dir>/stella-set-aside/<time>/ (kept 30 days by the app-source service's sweep). */
export const setAsideRoot = async (sourceAppDir: string): Promise<string> => {
  const dirs = await gitDirsOf(sourceAppDir);
  const base = dirs ? dirs.commonDir : path.join(sourceAppDir, ".git");
  let at = Date.now();
  for (;;) {
    const target = path.join(base, SET_ASIDE_DIR, String(at));
    try {
      await fs.mkdir(target, { recursive: false });
      return target;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT") {
        await fs.mkdir(path.join(base, SET_ASIDE_DIR), { recursive: true });
        continue;
      }
      if (code !== "EEXIST") throw error;
      at += 1;
    }
  }
};

/**
 * Keeps the person's copy of each file (relative to sourceAppDir) under target: moved with "move", copied with
 * "copy" (the caller overwrites it next). Returns what was kept; a file that can't be kept is left in place.
 */
export const setFilesAside = async (
  sourceAppDir: string,
  target: string,
  files: readonly string[],
  how: "move" | "copy",
): Promise<string[]> => {
  const kept: string[] = [];
  for (const file of files) {
    const from = path.join(sourceAppDir, file);
    const to = path.join(target, file);
    try {
      const stat = await fs.lstat(from);
      await fs.mkdir(path.dirname(to), { recursive: true });
      if (how === "move") await fs.rename(from, to);
      else if (stat.isSymbolicLink()) await fs.symlink(await fs.readlink(from), to);
      else await fs.copyFile(from, to);
      kept.push(file);
    } catch {}
  }
  return kept;
};

export const sha256OfFile = async (file: string): Promise<string> => {
  const hash = createHash("sha256");
  const handle = await fs.open(file, "r");
  try {
    const chunk = Buffer.alloc(1 << 20);
    for (;;) {
      const { bytesRead } = await handle.read(chunk, 0, chunk.length, null);
      if (bytesRead === 0) break;
      hash.update(chunk.subarray(0, bytesRead));
    }
  } finally {
    await handle.close();
  }
  return hash.digest("hex");
};

export class DownloadError extends Error {
  constructor(
    readonly why: "untrusted-url" | "http" | "size" | "digest" | "aborted" | "disk",
    message: string,
  ) {
    super(message);
  }
}

const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener("abort", () => {
      clearTimeout(timer);
      resolve();
    }, { once: true });
  });

/**
 * Downloads url to file, resuming a partial download (a Range request) across up to `attempts` tries, and keeps
 * it only when it is exactly `bytes` long (when given) with the given sha256; otherwise nothing is left at file.
 */
export const downloadVerified = async (options: {
  url: string;
  file: string;
  sha256: string;
  bytes?: number | null;
  allowLocal?: boolean;
  attempts?: number;
  signal?: AbortSignal;
  log?: SyncLog;
}): Promise<{ bytes: number; resumed: boolean }> => {
  const { url, file, signal, log } = options;
  const want = options.sha256.toLowerCase();
  if (!isTrustedReleaseUrl(url, options.allowLocal)) throw new DownloadError("untrusted-url", `${url} is not on a Stella release origin`);
  const partial = `${file}.${process.pid}-${randomBytes(4).toString("hex")}.partial`;
  const attempts = options.attempts ?? 4;
  let resumed = false;
  let lastProblem = "";
  try {
    for (let attempt = 1; attempt <= attempts; attempt++) {
      if (signal?.aborted) throw new DownloadError("aborted", "aborted");
      if (attempt > 1) await sleep(Math.min(250 * 2 ** (attempt - 2), 4_000), signal);
      const have = await fs.stat(partial).then((stat) => stat.size, () => 0);
      if (options.bytes && have === options.bytes) break;
      let response: Response;
      try {
        response = await fetch(url, {
          headers: have > 0 ? { Range: `bytes=${have}-` } : {},
          signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(10 * 60_000)]) : AbortSignal.timeout(10 * 60_000),
        });
      } catch (error) {
        lastProblem = error instanceof Error ? error.message : String(error);
        continue;
      }
      if (response.status === 404) throw new DownloadError("http", `${url}: HTTP 404`);
      if (!response.ok || !response.body) {
        lastProblem = `HTTP ${response.status}`;
        continue;
      }
      const appending = have > 0 && response.status === 206;
      if (appending) resumed = true;
      // A full (or read-only) disk is not a bad connection: trying again only fills it again.
      const diskError = (error: unknown) => {
        const code = (error as NodeJS.ErrnoException | null)?.code;
        return code === "ENOSPC" || code === "EDQUOT" || code === "EROFS"
          ? new DownloadError("disk", `${code === "EROFS" ? "the disk is read-only" : "there is no space left on the disk"} (${code}) for ${url}`)
          : null;
      };
      const handle = await fs.open(partial, appending ? "a" : "w").catch((error: unknown) => {
        throw diskError(error) ?? error;
      });
      let written = appending ? have : 0;
      try {
        for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
          await handle.write(chunk);
          written += chunk.length;
          if (options.bytes && written > options.bytes) throw new DownloadError("size", `${url} is longer than ${options.bytes} bytes`);
        }
      } catch (error) {
        if (error instanceof DownloadError) throw error;
        const disk = diskError(error);
        if (disk) throw disk;
        lastProblem = error instanceof Error ? error.message : String(error);
        log?.("app-source.download-interrupted", { url, at: written, attempt });
        continue;
      } finally {
        await handle.close();
      }
      if (!options.bytes || written === options.bytes) break;
      lastProblem = `got ${written} of ${options.bytes} bytes`;
    }
    const size = await fs.stat(partial).then((stat) => stat.size, () => -1);
    if (size < 0) throw new DownloadError("http", `${url} could not be downloaded (${lastProblem || "no answer"})`);
    if (options.bytes && size !== options.bytes) throw new DownloadError("size", `${url} is ${size} bytes, not ${options.bytes} (${lastProblem})`);
    const got = await sha256OfFile(partial);
    if (got !== want) throw new DownloadError("digest", `${url} has sha256 ${got.slice(0, 16)}…, not ${want.slice(0, 16)}…`);
    await fs.rename(partial, file);
    return { bytes: size, resumed };
  } finally {
    await fs.rm(partial, { force: true }).catch(() => undefined);
  }
};