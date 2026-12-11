import { readFileSync } from "node:fs";
import path from "node:path";

// Imports evaluate in order: the Windows hidden-spawn patch, then the fetch proxy, then everything
// main-process.js imports, so nothing starts a process or a request before both are in place.
const EXPECTED_STATIC_IMPORTS = [
  'import "./bootstrap/windows-hidden-spawns.js";',
  'import "@stella/node-shared/shared/http-proxy.js";',
  'import "./main-process.js";',
];

export async function check(root) {
  const file = "packages/desktop-rune/main/main.ts";
  const source = readFileSync(path.join(root, file), "utf8");
  const lines = source
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith("//"));
  const problems = [];
  const staticImports = lines.filter((line) => /^import\b/.test(line));
  if (JSON.stringify(staticImports) !== JSON.stringify(EXPECTED_STATIC_IMPORTS)) {
    problems.push(
      `${file} must import only the Windows hidden-spawn patch, then the fetch proxy, then main-process, in that order; found ${JSON.stringify(staticImports)}`,
    );
  }
  return problems;
}
