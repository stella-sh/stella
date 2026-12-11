import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";

// Cloud agents get the skills Stella ships from workers/cloud-builder/src/bundled-skill-texts.js,
// a list of text imports of packages/home-seed/skills. This keeps that list equal to the folder, so
// a skill added or changed there reaches cloud tasks in the same release as desktop ones.
const SKILLS = "packages/home-seed/skills";
const LIST = "workers/cloud-builder/src/bundled-skill-texts.js";
// Need a desktop: its apps (computer use) or its app checkout (modify-stella).
const DESKTOP_ONLY = new Set([
  "modify-stella",
  "stella-computer-linux",
  "stella-computer-macos",
  "stella-computer-windows",
]);
// Pictures can't go in as text; a skill's instructions never depend on them.
const BINARY = /\.(?:png|jpe?g|gif|webp|ico|pdf|zip)$/iu;

const walk = (dir, base = dir) =>
  readdirSync(dir).flatMap((name) => {
    const full = path.join(dir, name);
    return statSync(full).isDirectory() ? walk(full, base) : [path.relative(base, full).split(path.sep).join("/")];
  });

export async function check(root) {
  const problems = [];
  const expected = new Set();
  for (const slug of readdirSync(path.join(root, SKILLS))) {
    if (DESKTOP_ONLY.has(slug) || !statSync(path.join(root, SKILLS, slug)).isDirectory()) continue;
    for (const file of walk(path.join(root, SKILLS, slug))) {
      if (!BINARY.test(file)) expected.add(`${slug}/${file}`);
    }
  }
  const source = readFileSync(path.join(root, LIST), "utf8");
  const imported = new Map();
  for (const match of source.matchAll(
    /^import (\w+) from "\.\.\/\.\.\/\.\.\/packages\/home-seed\/skills\/([^"]+)" with \{ type: "text" \};$/gmu,
  )) {
    imported.set(match[2], match[1]);
  }
  for (const file of expected) {
    if (!imported.has(file)) problems.push(`${LIST}: missing ${SKILLS}/${file}`);
  }
  for (const [file, name] of imported) {
    if (!expected.has(file)) problems.push(`${LIST}: imports ${SKILLS}/${file}, which isn't a cloud skill file`);
    const [slug, ...rest] = file.split("/");
    const section = source.match(new RegExp(`^  "${slug}": \\{\\n([\\s\\S]*?)^  \\},`, "mu"))?.[1] ?? "";
    if (!section.includes(`    "${rest.join("/")}": ${name},`)) {
      problems.push(`${LIST}: ${SKILLS}/${file} is imported but not listed under "${slug}"`);
    }
  }
  return problems;
}
