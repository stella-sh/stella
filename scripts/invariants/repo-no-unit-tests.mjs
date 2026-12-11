import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";

const SKIP_DIRS = new Set([
  ".git",
  "node_modules",
  "vendor",
  "dist",
  ".cache",
  ".next",
  ".wrangler",
  "target",
  "out",
  "build",
  "release",
]);
const TEST_FILE_RE = /\.(test|spec)\.[cm]?[jt]sx?$/;
const TEST_IMPORT_RE =
  /(?:^|[^\w$])(?:import\s+[^'"]*?from\s*|require\s*\(\s*)["'](vitest|jest|bun:test|node:test)["']/m;
const SOURCE_EXT_RE = /\.[cm]?[jt]sx?$/;

function isVendored(rel) {
  return rel.startsWith("vendor/") || rel.includes("/vendor/");
}

function listRepoFiles(root) {
  try {
    const out = execFileSync("git", ["ls-files", "-co", "--exclude-standard", "-z"], {
      cwd: root,
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
      stdio: ["ignore", "pipe", "ignore"],
    });
    return out.split("\0").filter(Boolean);
  } catch {
    const files = [];
    const walk = (dir, relBase) => {
      let entries;
      try {
        entries = readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        if (SKIP_DIRS.has(entry.name)) continue;
        const abs = path.join(dir, entry.name);
        const rel = relBase ? `${relBase}/${entry.name}` : entry.name;
        if (entry.isDirectory()) walk(abs, rel);
        else if (entry.isFile()) files.push(rel);
      }
    };
    walk(root, "");
    return files;
  }
}

export async function check(root) {
  const problems = [];
  for (const rel of listRepoFiles(root)) {
    if (isVendored(rel)) continue;
    const abs = path.join(root, rel);
    if (!existsSync(abs)) continue;
    try {
      if (!statSync(abs).isFile()) continue;
    } catch {
      continue;
    }
    const name = path.basename(rel);
    if (TEST_FILE_RE.test(name)) {
      problems.push(`${rel}: unit test files are banned in this repo; prove changes via typecheck, lint, invariants, and real-product verification`);
      continue;
    }
    if (SOURCE_EXT_RE.test(name) && !rel.startsWith("scripts/invariants/")) {
      const source = readFileSync(abs, "utf8");
      const match = source.match(TEST_IMPORT_RE);
      if (match) {
        problems.push(`${rel}: imports banned unit-test runner "${match[1]}"`);
      }
    }
  }
  return problems;
}
