import { execFileSync } from "node:child_process";

const MARKER = String.raw`(//|/\*|^[[:space:]]*\*|^[[:space:]]*#)[[:space:]]*(TODO|FIXME|HACK|XXX)\b`;
const PATHSPECS = [
  "*.ts", "*.tsx", "*.js", "*.jsx", "*.mjs", "*.cjs", "*.rs", "*.swift", "*.c", "*.cpp", "*.h", "*.m", "*.mm",
  "*.go", "*.py", "*.sh", "*.css", "*.sql", "*.toml", "*.yml", "*.yaml",
  ":!**/vendor/**", ":!packages/home-seed/**", ":!packages/stella-browser/skills/**",
  ":!**/*.gen.*", ":!**/worker-configuration.d.ts",
];

export async function check(root) {
  let out;
  try {
    out = execFileSync("git", ["grep", "-nE", MARKER, "--", ...PATHSPECS], {
      cwd: root,
      encoding: "utf8",
      maxBuffer: 1 << 26,
      stdio: ["ignore", "pipe", "ignore"],
    });
  } catch (error) {
    if (error.status === 1) return [];
    throw error;
  }
  return out
    .split("\n")
    .filter(Boolean)
    .map((line) => `${line.slice(0, 160)} (fix it or drop the marker; comments are exceptions, see AGENTS.md)`);
}