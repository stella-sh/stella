import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";

// An older install's update check (buildOnScratch) runs these scripts from the NEW version's tree but with the OLD
// version's node_modules linked in: Bun resolves a bare @stella/* import in their own module graph through the old
// node_modules/@stella/* links before any build plugin runs, so a module the new version added there (one the old
// version doesn't have) makes the check fail and the install never updates. Their graph imports workspace code by
// relative path only.
export const DESKTOP_BUILD_SCRIPT_ENTRIES = [
  "packages/desktop-rune/host/services/host-bundle-build.ts",
  "packages/desktop-rune/scripts/build-boot-bundles.ts",
  "packages/desktop-rune/host/services/ui-build-child.ts",
  "packages/desktop-rune/scripts/adopt-boot-bundles.ts",
];
const EXTS = ["", ".ts", ".tsx", ".mts", ".js", ".mjs", "/index.ts", "/index.js"];

const specifiersOf = (source) => [
  ...source.matchAll(/^\s*import\s[^"'`]*?from\s*["']([^"']+)["']/gm),
  ...source.matchAll(/^\s*import\s*["']([^"']+)["']/gm),
  ...source.matchAll(/^\s*export\s[^"'`;]*?from\s*["']([^"']+)["']/gm),
  ...source.matchAll(/\bimport\(\s*["'`]([^"'`$]+)["'`]\s*\)/g),
].map((match) => match[1]);

const resolveRelative = (from, specifier) => {
  const base = path.resolve(path.dirname(from), specifier);
  for (const candidate of [...EXTS.map((ext) => base + ext), base.replace(/\.js$/, ".ts")]) {
    try {
      if (statSync(candidate).isFile()) return candidate;
    } catch {}
  }
  return null;
};

export async function check(root) {
  const problems = [];
  const seen = new Set();
  const walk = (file) => {
    if (seen.has(file)) return;
    seen.add(file);
    let source;
    try {
      source = readFileSync(file, "utf8");
    } catch {
      return;
    }
    for (const specifier of specifiersOf(source)) {
      if (specifier.startsWith("@stella/")) {
        problems.push(`${path.relative(root, file)}: imports "${specifier}"; it loads before any build plugin in an update check that runs with the installed version's node_modules, so it must import workspace code by relative path`);
      } else if (specifier.startsWith(".")) {
        const next = resolveRelative(file, specifier);
        if (next) walk(next);
      }
    }
  };
  for (const entry of DESKTOP_BUILD_SCRIPT_ENTRIES) {
    const file = path.join(root, entry);
    if (existsSync(file)) walk(file);
    else problems.push(`${entry}: missing (the update check runs it)`);
  }
  return problems;
}
