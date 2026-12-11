import { readFileSync } from "node:fs";
import path from "node:path";

// host/main.tsx must redirect console/stdout to stderr before anything writes to the binary bridge,
// and verify the Bun version before linking the rest of the host.
const EXPECTED_FIRST_IMPORTS = [
  'import "./services/stdio";',
  'import "./services/bun-guard";',
];

export async function check(root) {
  const file = "packages/desktop-rune/host/main.tsx";
  const source = readFileSync(path.join(root, file), "utf8");
  const staticImports = source
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => /^import\s/.test(line));
  const firstTwo = staticImports.slice(0, 2);
  if (JSON.stringify(firstTwo) !== JSON.stringify(EXPECTED_FIRST_IMPORTS)) {
    return [
      `${file}: first two static imports must be ${JSON.stringify(EXPECTED_FIRST_IMPORTS)} (stdout is the Rune binary bridge); found ${JSON.stringify(firstTwo)}`,
    ];
  }
  return [];
}
