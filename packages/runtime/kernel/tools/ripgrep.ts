import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { existsSync, promises as fs } from "fs";
import path from "path";
import { getStellaAppDir } from "../shared/runtime-paths.js";
import { bunExecutable } from "../shared/bun-executable.js";
import { taskChildEnv } from "./identity-file-io.js";
import { isolateToolProcessLaunch } from "./process-isolation.js";
import type { ToolContext, ToolProcessIdentity } from "./types.js";

let cachedRipgrepPath: string | null = null;
let cachedRipgrepUntil = 0;
let pendingResolve: Promise<string | null> | null = null;
let repairStarted = false;
const unusable = new Set<string>();
const RIPGREP_CACHE_TTL_MS = 30_000;

const clearCachedPath = (): void => {
  cachedRipgrepPath = null;
  cachedRipgrepUntil = 0;
};

const starts = async (ripgrepPath: string, identity: ToolProcessIdentity | null): Promise<boolean> => {
  try {
    const launch = isolateToolProcessLaunch({ command: ripgrepPath, commandArgs: ["--version"], ...(identity ? { identity } : {}) });
    await promisify(execFile)(launch.command, launch.args, {
      windowsHide: true,
      timeout: 10_000,
      ...(identity ? { env: taskChildEnv(identity) } : {}),
      ...(launch.nativeIdentity ?? {}),
    });
    return true;
  } catch {
    return false;
  }
};

/**
 * After a search that didn't start: whether that is the copy's fault (blocked, damaged, built for another processor).
 * If so it isn't offered again and the next one is; a vanished folder or an outside kill leaves it in use.
 */
export const rejectUnlessItStarts = async (ripgrepPath: string, identity: ToolProcessIdentity | null): Promise<boolean> => {
  if (await starts(ripgrepPath, identity)) return false;
  unusable.add(ripgrepPath);
  clearCachedPath();
  return true;
};

const executableName = () => (process.platform === "win32" ? "rg.exe" : "rg");

const isExecutableFile = async (filePath: string): Promise<boolean> => {
  try {
    await fs.access(
      filePath,
      process.platform === "win32" ? fs.constants.F_OK : fs.constants.X_OK,
    );
    const stat = await fs.stat(filePath);
    return stat.isFile();
  } catch {
    return false;
  }
};

/**
 * Where packages/desktop/scripts/download-cli-tools.mjs puts the programs the desktop app carries. Never from a
 * context's stellaAppDir: in the cloud that is the task's own workspace, where it could plant a program of its own.
 */
export const stellaCliToolsDir = (context?: ToolContext): string | null =>
  context?.executionHost === "sandbox" || context?.toolProcessIdentity
    ? null
    : path.join(getStellaAppDir(), "packages", "native", "out", "bin");

const candidates = (context?: ToolContext): string[] => [
  ...[stellaCliToolsDir(context)].filter((dir) => dir !== null).map((dir) => path.join(dir, executableName())),
  ...(process.env.PATH ?? process.env.Path ?? "")
    .split(path.delimiter)
    .filter(Boolean)
    .map((entry) => path.join(entry, executableName())),
];

/** A Stella built from source fetches its programs at an update; one that couldn't then tries again here, once a start. */
export const fetchMissingRipgrep = (context?: ToolContext): void => {
  if (repairStarted) return;
  const binDir = stellaCliToolsDir(context);
  const script = path.join(getStellaAppDir(), "packages", "desktop", "scripts", "download-cli-tools.mjs");
  if (!binDir || existsSync(path.join(binDir, executableName())) || !existsSync(script)) return;
  repairStarted = true;
  try {
    const child = spawn(bunExecutable(), [script, "--best-effort"], {
      cwd: getStellaAppDir(),
      stdio: "ignore",
      windowsHide: true,
    });
    child.on("error", () => {});
    child.on("close", clearCachedPath);
    child.unref();
  } catch {}
};

export const resolveRipgrepPath = async (
  context?: ToolContext,
): Promise<string | null> => {
  const now = performance.now();
  if (cachedRipgrepPath) {
    if (now < cachedRipgrepUntil) return cachedRipgrepPath;
    if (await isExecutableFile(cachedRipgrepPath)) {
      cachedRipgrepUntil = now + RIPGREP_CACHE_TTL_MS;
      return cachedRipgrepPath;
    }
    clearCachedPath();
  }
  if (pendingResolve) return pendingResolve;

  pendingResolve = (async () => {
    fetchMissingRipgrep(context);
    for (const candidate of candidates(context)) {
      if (!unusable.has(candidate) && (await isExecutableFile(candidate))) return candidate;
    }
    return null;
  })();

  try {
    cachedRipgrepPath = await pendingResolve;
    cachedRipgrepUntil = cachedRipgrepPath ? performance.now() + RIPGREP_CACHE_TTL_MS : 0;
    return cachedRipgrepPath;
  } finally {
    pendingResolve = null;
  }
};
