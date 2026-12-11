import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

const ROOT_DIR = "packages/desktop-rune";
const ALLOWED_FILES = new Set([
  "packages/desktop-rune/main/app-identity.ts",
  "packages/desktop-rune/host/platform/app.ts",
]);
const SKIP_DIRS = new Set(["node_modules", "dist", ".cache", "engine", "target"]);
const PASS_THROUGH_RE = /\bisPackaged\s*:\s*(?:app|options)\.isPackaged\b/;
const READ_IS_PACKAGED_RE = /\b(?:app|options)\.isPackaged\b/;

function walk(dir, relBase, problems) {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (SKIP_DIRS.has(entry.name)) continue;
    const abs = path.join(dir, entry.name);
    const rel = `${relBase}/${entry.name}`;
    if (entry.isDirectory()) {
      walk(abs, rel, problems);
      continue;
    }
    if (!entry.isFile() || !/\.[cm]?[jt]sx?$/.test(entry.name)) continue;
    if (ALLOWED_FILES.has(rel)) continue;
    const lines = readFileSync(abs, "utf8").split("\n");
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i];
      if (!READ_IS_PACKAGED_RE.test(line)) continue;
      if (!PASS_THROUGH_RE.test(line)) {
        problems.push(
          `${rel}:${i + 1}: do not read app.isPackaged directly (always false in source-run installs); pass { isPackaged: app.isPackaged } to resolveAppInstall / isProductInstance / isDevHarness from packages/desktop-rune/main/app-identity.ts`,
        );
      }
    }
  }
}

export async function check(root) {
  const problems = [];
  walk(path.join(root, ROOT_DIR), ROOT_DIR, problems);
  return problems;
}
