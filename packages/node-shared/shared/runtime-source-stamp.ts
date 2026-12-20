import { createHash } from "node:crypto";
import { readdirSync, statSync } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import path from "node:path";

const RUNTIME_SOURCE_STAMP_FORMAT = 4;

/**
 * The runtime's extensions (tools, hooks, providers, prompts, agent definitions). The worker reads them from disk and
 * reloads them in place when they change; they are never compiled into its bytecode, so they are not part of the build
 * the stamp names, and a change to them alone leaves the running worker current.
 */
export const RUNTIME_EXTENSIONS_DIR = "packages/runtime/extensions";

export const isRuntimeExtensionPath = (file: string): boolean => file.startsWith(`${RUNTIME_EXTENSIONS_DIR}/`);

const STAMP_ROOTS = [
  "packages/runtime",
  "packages/agent",
  "packages/contracts",
  "packages/node-shared",
  "packages/mcp-server",
  "packages/provider-anthropic",
  "packages/provider-google-genai",
  "packages/provider-http",
  "packages/provider-openai",
  "packages/views",
];

const STAMP_EXTRA_FILES = [
  "bun.lock",
  "package.json",
  "packages/runtime/scripts/build-worker-bytecode.mjs",
  "packages/runtime/scripts/build-worker-aot.mjs",
  "scripts/lib/module-paths.mjs",
];

const STAMP_EXTRA_DIRS = ["patches"];

const SKIPPED_DIR_NAMES = new Set([
  "node_modules",
  ".git",
  "tests",
  "scripts",
  "dist",
  "browser-data",
  "bun-transpiler-cache",
]);

const STAMPED_SUFFIXES = new Set([
  ".ts",
  ".tsx",
  ".mts",
  ".cts",
  ".js",
  ".mjs",
  ".cjs",
  ".json",
]);

/**
 * Whether these checkout files (POSIX paths from the checkout root) change the runtime, and all of that is its extensions:
 * the running worker can take them in place.
 */
export const touchesOnlyRuntimeExtensions = (files: readonly string[]): boolean =>
  touchesRuntimeSource(files) &&
  files.every((file) => isRuntimeExtensionPath(file) || !touchesRuntimeSource([file]));

/** Whether changing these checkout files (POSIX paths from the checkout root) changes what the runtime worker runs. */
export const touchesRuntimeSource = (files: readonly string[]): boolean =>
  files.some(
    (file) =>
      STAMP_EXTRA_FILES.includes(file) ||
      STAMP_EXTRA_DIRS.some((dir) => file.startsWith(`${dir}/`)) ||
      STAMP_ROOTS.some((root) => file.startsWith(`${root}/`)),
  );

const toPosix = (value: string): string => value.split(path.sep).join("/");

const isStampedFile = (name: string): boolean =>
  STAMPED_SUFFIXES.has(path.extname(name).toLowerCase()) &&
  !name.includes(".test.");

// Lines carry each file's path relative to the root as the walk builds it (roots are relative POSIX paths, entry
// names have no separators), the same text `path.relative` gives without re-normalizing every path.
const stampLine = (relPath: string, size: number, mtimeMs: number): string => `${relPath}\n${size}\n${mtimeMs}`;

const digestStamp = (lines: string[]): string => {
  lines.sort();
  return createHash("sha256")
    .update(`format:${RUNTIME_SOURCE_STAMP_FORMAT}\0`)
    .update(lines.join("\0"))
    .digest("hex");
};

type StampFile = { full: string; rel: string };

const extraFiles = (stellaRoot: string): StampFile[] =>
  STAMP_EXTRA_FILES.map((rel) => ({ full: path.join(stellaRoot, rel), rel: toPosix(rel) }));

export const computeRuntimeSourceStamp = (stellaRoot: string): string => {
  const files: StampFile[] = [];
  const walk = (dir: string, rel: string, all: boolean): void => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = dir + path.sep + entry.name;
      const relPath = `${rel}/${entry.name}`;
      if (entry.isDirectory()) {
        if (!SKIPPED_DIR_NAMES.has(entry.name) && relPath !== RUNTIME_EXTENSIONS_DIR) walk(full, relPath, all);
      } else if (entry.isFile() && (all || isStampedFile(entry.name))) {
        files.push({ full, rel: relPath });
      }
    }
  };
  for (const rel of STAMP_ROOTS) walk(path.join(stellaRoot, rel), rel, false);
  for (const rel of STAMP_EXTRA_DIRS) walk(path.join(stellaRoot, rel), rel, true);
  files.push(...extraFiles(stellaRoot));
  const lines: string[] = [];
  for (const file of files) {
    let size = -1;
    let mtimeMs = -1;
    try {
      const stat = statSync(file.full);
      size = stat.size;
      mtimeMs = Math.round(stat.mtimeMs);
    } catch {
      // Missing (an optional extra) or removed mid-walk: presence only.
    }
    lines.push(stampLine(file.rel, size, mtimeMs));
  }
  return digestStamp(lines);
};

/**
 * The same stamp as `computeRuntimeSourceStamp`, with the directory walk and every stat on the file system's own
 * threads: a launch resolving the runtime's worker (right as its window takes the first key) keeps its JS thread free
 * for input instead of stat-ing every runtime source file in one synchronous run.
 */
export const computeRuntimeSourceStampAsync = async (stellaRoot: string): Promise<string> => {
  const lines: string[] = [];
  const statLine = async (file: StampFile): Promise<void> => {
    let size = -1;
    let mtimeMs = -1;
    try {
      const info = await stat(file.full);
      size = info.size;
      mtimeMs = Math.round(info.mtimeMs);
    } catch {
      // Missing (an optional extra) or removed mid-walk: presence only.
    }
    lines.push(stampLine(file.rel, size, mtimeMs));
  };
  const walk = async (dir: string, rel: string, all: boolean): Promise<void> => {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    const pending: Promise<void>[] = [];
    for (const entry of entries) {
      const full = dir + path.sep + entry.name;
      const relPath = `${rel}/${entry.name}`;
      if (entry.isDirectory()) {
        if (!SKIPPED_DIR_NAMES.has(entry.name) && relPath !== RUNTIME_EXTENSIONS_DIR) pending.push(walk(full, relPath, all));
      } else if (entry.isFile() && (all || isStampedFile(entry.name))) {
        pending.push(statLine({ full, rel: relPath }));
      }
    }
    await Promise.all(pending);
  };
  await Promise.all([
    ...STAMP_ROOTS.map((rel) => walk(path.join(stellaRoot, rel), rel, false)),
    ...STAMP_EXTRA_DIRS.map((rel) => walk(path.join(stellaRoot, rel), rel, true)),
    ...extraFiles(stellaRoot).map(statLine),
  ]);
  return digestStamp(lines);
};
