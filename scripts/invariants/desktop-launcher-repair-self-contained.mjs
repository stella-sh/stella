import { readFileSync } from "node:fs";
import path from "node:path";

const FILE = "packages/desktop/scripts/launcher-repair.mjs";

export async function check(root) {
  const source = readFileSync(path.join(root, FILE), "utf8");
  const specifiers = [
    ...source.matchAll(/^\s*import\s[^"'`]*?from\s*["']([^"']+)["']/gm),
    ...source.matchAll(/^\s*import\s*["']([^"']+)["']/gm),
    ...source.matchAll(/^\s*export\s[^"'`;]*?from\s*["']([^"']+)["']/gm),
    ...source.matchAll(/\bimport\(\s*["'`]([^"'`]+)["'`]\s*\)/g),
    ...source.matchAll(/\brequire\(\s*["'`]([^"'`]+)["'`]\s*\)/g),
  ].map((match) => match[1]);
  const dynamic = /\bimport\(\s*[^"'`\s)]/.test(source) || /\brequire\(\s*[^"'`\s)]/.test(source);
  const problems = specifiers
    .filter((specifier) => !specifier.startsWith("node:"))
    .map((specifier) => `${FILE}: imports "${specifier}"; the launcher copies this one file out of the last version that started and runs it alone, so it may import only node: builtins`);
  if (dynamic) problems.push(`${FILE}: imports a computed module; it may import only node: builtins, by name`);
  return problems;
}