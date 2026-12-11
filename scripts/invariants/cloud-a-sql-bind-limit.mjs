import { readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import path from "node:path";

// Durable Object SQLite and D1 refuse a statement with more than 100 bound values ("too many SQL variables").
// Any SQL whose placeholder count is generated from data must say what bounds it, so a list that grows with
// a user's mail, files or events can't ship unnoticed. Pass such lists as one JSON value
// (`IN (SELECT value FROM json_each(?))`) or batch them, and mark the site:
//   // sql-binds: <what keeps this statement at or under 100 values>
// on the line itself or up to 6 lines above it (above the statement, not inside its SQL text).
// A placeholder "?" is followed by ",", ")" or the end of its string; a ternary's "?" is not.
const Q = String.raw`\?(?=\s*[,)]|["'\`])`;
const ROOTS = ["workers", "packages/owner-store/src"];
const MARK = /sql-binds:\s*\S/;
const LOOP = /\bfor\s*\(|\bwhile\s*\(|\.forEach\(|\.map\(|\.flatMap\(/;
const PATTERNS = [
  // ids.map(() => "?") / rows.map(() => "(?, ?)") / .map((_, i) => `?${i}`)
  { re: new RegExp(String.raw`\.map\(\s*(?:\([^()]*\)|[A-Za-z_$][\w$]*)\s*=>\s*["'\`][^"'\`\n]*` + Q), what: "placeholders generated per element" },
  { re: new RegExp(String.raw`Array\.from\([^\n]*=>\s*["'\`][^"'\`\n]*` + Q), what: "placeholders generated with Array.from" },
  { re: new RegExp(String.raw`\.fill\(\s*["'\`][^"'\`\n]*` + Q), what: "placeholders generated with fill" },
  { re: new RegExp(String.raw`["'\`][^"'\`\n]*` + Q + String.raw`[^"'\`\n]*["'\`]\s*\.repeat\(`), what: "placeholders generated with repeat" },
  // where.push("x = ?") inside a loop builds one value per element just the same
  { re: /\.push\(\s*["'`][^"'`\n]*(?:=|<|>|IN|LIKE|IS)\s*\(?\?/i, what: "SQL condition pushed per element", inLoop: true },
  // tuples.push("(?, ?, ?)") inside a loop builds a multi-row VALUES list
  { re: /\.push\(\s*["'`]\s*\(\s*\?/, what: "VALUES tuple pushed per element", inLoop: true },
];

const sources = (root) =>
  execFileSync("git", ["-C", root, "ls-files", "-z", "--", ...ROOTS], { encoding: "utf8" })
    .split("\0")
    .filter((file) => /\.(?:ts|mts|js|mjs)$/.test(file) && !file.endsWith(".d.ts") && !/\/(?:node_modules|dist|test|tests|__tests__)\//.test(file) && !/\/(?:scripts|fixtures)\//.test(file));

export async function check(root) {
  const problems = [];
  for (const file of sources(root)) {
    let text;
    try {
      text = readFileSync(path.join(root, file), "utf8");
    } catch {
      continue;
    }
    if (!text.includes("?")) continue;
    const lines = text.split("\n");
    lines.forEach((raw, index) => {
      // A call split after its "(" (`.map(\n  () => "?")`) is read as one line.
      const line = /\(\s*$/.test(raw) && index + 1 < lines.length ? raw + lines[index + 1].trim() : raw;
      const hit = PATTERNS.find(({ re }) => re.test(line));
      if (!hit) return;
      const above = lines.slice(Math.max(0, index - 6), index + 1);
      if (hit.inLoop && !above.some((entry) => LOOP.test(entry))) return;
      if (above.some((entry) => MARK.test(entry))) return;
      problems.push(
        `${file}:${index + 1}: ${hit.what}; a statement over 100 bound values fails on Durable Object SQLite and D1. Bind the list as one JSON value (IN (SELECT value FROM json_each(?))) or batch it, then mark the line "// sql-binds: <what bounds it>"`,
      );
    });
  }
  return problems;
}