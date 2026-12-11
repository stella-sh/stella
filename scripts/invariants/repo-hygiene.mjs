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
const BANNED_LOCKFILES = new Set(["package-lock.json", "pnpm-lock.yaml", "yarn.lock"]);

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
    const dir = path.dirname(abs);
    if (BANNED_LOCKFILES.has(name)) {
      problems.push(`${rel}: banned non-Bun lockfile (this repo uses bun exclusively)`);
    }
    if (name === "CLAUDE.md") {
      const trimmed = readFileSync(abs, "utf8").trim();
      if (trimmed !== "@AGENTS.md") {
        problems.push(`${rel}: CLAUDE.md must be "@AGENTS.md" to avoid duplicated or drifting root instructions`);
      } else if (!existsSync(path.join(dir, "AGENTS.md"))) {
        problems.push(`${rel}: references "@AGENTS.md" but sibling AGENTS.md does not exist`);
      }
    }
    if (rel.startsWith(".agents/skills/") && name.endsWith(".md")) {
      const text = readFileSync(abs, "utf8");
      for (const m of text.matchAll(/\[[^\]]+\]\(([^)]+)\)/g)) {
        const raw = m[1].trim();
        if (!raw || raw.startsWith("http://") || raw.startsWith("https://") || raw.startsWith("#") || raw.startsWith("mailto:")) continue;
        const target = raw.split("#")[0];
        if (!target) continue;
        if (!existsSync(path.resolve(dir, target))) {
          problems.push(`${rel}: broken relative markdown link "${raw}"`);
        }
      }
    }
  }
  return problems;
}
