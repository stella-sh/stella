import { createHash } from "node:crypto";
import { readdirSync, statSync } from "node:fs";
import path from "node:path";

const RUNTIME_SOURCE_STAMP_FORMAT = 3;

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

const toPosix = (value: string): string => value.split(path.sep).join("/");

const isStampedFile = (name: string): boolean =>
  STAMPED_SUFFIXES.has(path.extname(name).toLowerCase()) &&
  !name.includes(".test.");

export const computeRuntimeSourceStamp = (stellaRoot: string): string => {
  const files: string[] = [];
  const walk = (dir: string, all: boolean): void => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!SKIPPED_DIR_NAMES.has(entry.name)) walk(full, all);
      } else if (entry.isFile() && (all || isStampedFile(entry.name))) {
        files.push(full);
      }
    }
  };
  for (const rel of STAMP_ROOTS) walk(path.join(stellaRoot, rel), false);
  for (const rel of STAMP_EXTRA_DIRS) walk(path.join(stellaRoot, rel), true);
  for (const rel of STAMP_EXTRA_FILES) files.push(path.join(stellaRoot, rel));
  const lines: string[] = [];
  for (const file of files) {
    let size = -1;
    let mtimeMs = -1;
    try {
      const stat = statSync(file);
      size = stat.size;
      mtimeMs = Math.round(stat.mtimeMs);
    } catch {
      // Missing (an optional extra) or removed mid-walk: presence only.
    }
    lines.push(`${toPosix(path.relative(stellaRoot, file))}\n${size}\n${mtimeMs}`);
  }
  lines.sort();
  return createHash("sha256")
    .update(`format:${RUNTIME_SOURCE_STAMP_FORMAT}\0`)
    .update(lines.join("\0"))
    .digest("hex");
};
