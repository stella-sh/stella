import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * Where Node and Bun keep compiled bytecode for the scripts Stella's shells and agents run.
 *
 * Left alone, `module.enableCompileCache()` (TypeScript, ESLint and most modern CLIs call it) writes to
 * `<tmpdir>/node-compile-cache`, which on Linux is RAM: every worktree's typecheck adds its own entries, gigabytes a
 * day, never pruned. Stella points `NODE_COMPILE_CACHE` at a folder in the OS cache directory instead, so every Bun
 * and Node it starts keeps the startup speed of cached bytecode on disk, and trims that folder itself.
 */

/** Stella's per-user cache directory: the OS's own place for caches, never synced or backed up. */
export const stellaCacheRoot = (
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  home: string = os.homedir(),
): string => {
  if (platform === "win32") {
    return path.win32.join(env.LOCALAPPDATA?.trim() || path.win32.join(home, "AppData", "Local"), "Stella", "Cache");
  }
  if (platform === "darwin") return path.posix.join(home, "Library", "Caches", "Stella");
  const xdg = env.XDG_CACHE_HOME?.trim();
  return path.posix.join(xdg && path.posix.isAbsolute(xdg) ? xdg : path.posix.join(home, ".cache"), "stella");
};

export const stellaNodeCompileCacheDir = (env: NodeJS.ProcessEnv = process.env): string =>
  path.join(stellaCacheRoot(env), "node-compile-cache");

/** Node's and Bun's own default when nothing names a folder. */
export const tmpNodeCompileCacheDir = (): string => path.join(os.tmpdir(), "node-compile-cache");

const TMP_ROOTS = ["/tmp", "/var/tmp", "/dev/shm", "/run/user"];

const isInside = (child: string, parent: string): boolean => {
  const relative = path.relative(parent, child);
  return relative === "" || (!!relative && !relative.startsWith("..") && !path.isAbsolute(relative));
};

const isTemporaryLocation = (dir: string): boolean => {
  const resolved = path.resolve(dir);
  return [os.tmpdir(), ...(process.platform === "win32" ? [] : TMP_ROOTS)].some((root) => isInside(resolved, root));
};

/**
 * Points `NODE_COMPILE_CACHE` at Stella's disk cache in `env`, unless the person already chose a folder that isn't a
 * temporary one (or turned the cache off with `NODE_DISABLE_COMPILE_CACHE`). Returns the folder in use, if any.
 */
export const applyStellaNodeCompileCache = (env: NodeJS.ProcessEnv = process.env): string | undefined => {
  if (env.NODE_DISABLE_COMPILE_CACHE) return undefined;
  const chosen = env.NODE_COMPILE_CACHE?.trim();
  if (chosen && !isTemporaryLocation(chosen)) return chosen;
  const dir = stellaNodeCompileCacheDir(env);
  env.NODE_COMPILE_CACHE = dir;
  return dir;
};

export type CompileCachePruneLimits = {
  /** Entries neither written nor read for this long are removed. */
  maxIdleMs: number;
  /** Past this many bytes, the least recently used entries go until the folder is back under {@link targetBytes}. */
  maxBytes: number;
  targetBytes: number;
  /** Anything touched this recently is never removed, whatever the size. */
  keepRecentMs: number;
};

export const COMPILE_CACHE_PRUNE_LIMITS: Readonly<CompileCachePruneLimits> = {
  maxIdleMs: 48 * 60 * 60_000,
  maxBytes: 1024 * 1024 * 1024,
  targetBytes: 768 * 1024 * 1024,
  keepRecentMs: 15 * 60_000,
};

export type CompileCachePruneResult = {
  dir: string;
  files: number;
  bytes: number;
  removedFiles: number;
  removedBytes: number;
};

type Entry = { file: string; size: number; usedAt: number };

/** Bun and Node keep entries one or two levels down (`<version>/<hash>`); a little slack covers both. */
const MAX_DEPTH = 3;

const collect = async (dir: string, depth: number, entries: Entry[], dirs: string[]): Promise<void> => {
  const children = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
  for (const child of children) {
    const full = path.join(dir, child.name);
    if (child.isDirectory()) {
      if (depth < MAX_DEPTH) {
        dirs.push(full);
        await collect(full, depth + 1, entries, dirs);
      }
      continue;
    }
    if (!child.isFile()) continue;
    const stat = await fs.lstat(full).catch(() => undefined);
    // A read refreshes atime at least daily on relatime mounts, so an entry in use stays younger than maxIdleMs.
    if (stat) entries.push({ file: full, size: stat.size, usedAt: Math.max(stat.mtimeMs, stat.atimeMs) });
  }
};

/**
 * Trims one compile or transpiler cache folder: drops entries idle past `maxIdleMs`, then the least recently used
 * ones while it is over `maxBytes`, never anything touched within `keepRecentMs`. Empty version folders left behind
 * by an older Node or Bun go too. Caches rebuild themselves, so a removed entry only costs one recompile.
 */
export const pruneCompileCache = async (
  dir: string,
  limits: CompileCachePruneLimits = COMPILE_CACHE_PRUNE_LIMITS,
  now: number = Date.now(),
): Promise<CompileCachePruneResult> => {
  const entries: Entry[] = [];
  const dirs: string[] = [];
  await collect(dir, 1, entries, dirs);
  const result: CompileCachePruneResult = { dir, files: entries.length, bytes: 0, removedFiles: 0, removedBytes: 0 };
  for (const entry of entries) result.bytes += entry.size;

  const remove = async (entry: Entry): Promise<boolean> => {
    try {
      await fs.unlink(entry.file);
    } catch {
      return false;
    }
    result.removedFiles += 1;
    result.removedBytes += entry.size;
    return true;
  };

  entries.sort((a, b) => a.usedAt - b.usedAt);
  let remaining = result.bytes;
  const kept: Entry[] = [];
  for (const entry of entries) {
    if (now - entry.usedAt >= limits.maxIdleMs && (await remove(entry))) remaining -= entry.size;
    else kept.push(entry);
  }
  if (remaining > limits.maxBytes) {
    for (const entry of kept) {
      if (remaining <= limits.targetBytes) break;
      if (now - entry.usedAt < limits.keepRecentMs) break;
      if (await remove(entry)) remaining -= entry.size;
    }
  }

  for (const sub of dirs.reverse()) {
    const stat = await fs.lstat(sub).catch(() => undefined);
    if (!stat || now - stat.mtimeMs < limits.keepRecentMs) continue;
    await fs.rmdir(sub).catch(() => undefined);
  }
  return result;
};
