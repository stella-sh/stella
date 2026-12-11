import crypto from "node:crypto";
import { readdirSync, statSync } from "node:fs";
import path from "node:path";
import {
  computeRuntimeSourceStamp,
  runningRuntimeBytecodeStamp,
  stellaRootOfWorkerEntry,
} from "../kernel/shared/runtime-bytecode.js";
import { runningRuntimeAotStamp } from "../kernel/shared/runtime-aot.js";

export const RUNTIME_BUILD_STAMP_UNAVAILABLE = "unavailable";

const STAMPED_FILE_SUFFIXES = [".js", ".mjs", ".cjs", ".ts", ".mts", ".cts"];

const SKIPPED_DIR_NAMES = new Set([
  "node_modules",
  ".git",
  "browser-data",
  "bun-transpiler-cache",
  "tests",
  "scripts",
]);

const hasStampedSuffix = (name: string): boolean => {
  const lower = name.toLowerCase();
  return (
    STAMPED_FILE_SUFFIXES.some((suffix) => lower.endsWith(suffix)) &&
    !lower.includes(".test.")
  );
};

export const resolveRuntimeBundleRoot = (workerEntryPath: string): string =>
  path.resolve(path.dirname(workerEntryPath), "..");

export const resolveRuntimeCodeRoots = (workerEntryPath: string): string[] => {
  const runtimeRoot = resolveRuntimeBundleRoot(workerEntryPath);
  return workerEntryPath.endsWith(".ts")
    ? [runtimeRoot, path.join(runtimeRoot, "..", "contracts")]
    : [runtimeRoot];
};

const collectStampLines = (
  rootDir: string,
  currentDir: string,
  lines: string[],
): void => {
  const entries = readdirSync(currentDir, { withFileTypes: true });
  for (const entry of entries) {
    const name = entry.name;
    if (entry.isDirectory()) {
      if (SKIPPED_DIR_NAMES.has(name)) continue;
      collectStampLines(rootDir, path.join(currentDir, name), lines);
      continue;
    }
    if (!entry.isFile() || !hasStampedSuffix(name)) continue;
    const absPath = path.join(currentDir, name);
    const relPath = path
      .relative(path.dirname(rootDir), absPath)
      .replace(/\\/g, "/");
    let size = 0;
    let mtimeMs = 0;
    try {
      const stats = statSync(absPath);
      size = stats.size;
      mtimeMs = Math.round(stats.mtimeMs);
    } catch {
    }
    lines.push(`${relPath}\n${size}\n${mtimeMs}`);
  }
};

/** Stamp of the runtime code on disk now, for the worker at this entry. */
export const computeRuntimeBuildStamp = (workerEntryPath: string): string => {
  const trimmedEntry = workerEntryPath?.trim();
  if (!trimmedEntry) return RUNTIME_BUILD_STAMP_UNAVAILABLE;
  try {
    const stellaRoot = stellaRootOfWorkerEntry(trimmedEntry);
    if (stellaRoot) return computeRuntimeSourceStamp(stellaRoot).slice(0, 32);
    const lines: string[] = [];
    for (const rootDir of resolveRuntimeCodeRoots(trimmedEntry)) {
      collectStampLines(rootDir, rootDir, lines);
    }
    if (lines.length === 0) return RUNTIME_BUILD_STAMP_UNAVAILABLE;
    lines.sort();
    return crypto
      .createHash("sha256")
      .update(lines.join("\0"))
      .digest("hex")
      .slice(0, 32);
  } catch {
    return RUNTIME_BUILD_STAMP_UNAVAILABLE;
  }
};

/**
 * Stamp of the code this worker process loaded: an AOT or bytecode worker
 * reports the build it runs (the tree may have moved on since it was built); a
 * source worker stamps the tree as it boots.
 */
export const computeLoadedRuntimeBuildStamp = (workerEntryPath: string): string =>
  (runningRuntimeAotStamp() ?? runningRuntimeBytecodeStamp())?.slice(0, 32) ??
  computeRuntimeBuildStamp(workerEntryPath);
