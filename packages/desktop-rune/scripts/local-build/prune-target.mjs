// Drops from a cargo target directory whatever the build that just ran didn't use, so it holds one engine's files
// instead of every engine's since it was made (cargo itself never deletes: 17 GB in eight days on the Mac).
//   node prune-target.mjs <target dir> <profile> <cargo messages> <engine version> <triple>...
// <cargo messages> is that build's --message-format=json output: it names every unit, the unchanged ones too, by the hash
// cargo puts in its file names. A triple that wasn't built stays only while it is of the same engine.
import { existsSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";

const [target, profile, messages, version, ...triples] = process.argv.slice(2);
const HASH = /-([0-9a-f]{16})(?=[./]|$)/g;
const used = new Set();
const unmatched = new Set(); // crates with a file whose hash isn't known (a .dylib has none, in deps either): all of theirs stays
const crateOf = (name) => name.replace(HASH, "").replace(/\..*$/, "").replace(/^lib/, "").replaceAll("-", "_");
let finished = false;
for (const line of readFileSync(messages, "utf8").split("\n")) {
  if (!line.startsWith("{")) continue;
  const m = JSON.parse(line);
  if (m.reason === "build-finished") finished = m.success;
  for (const file of [...(m.filenames ?? []), ...(m.out_dir ? [m.out_dir] : [])]) {
    const hashes = [...path.relative(target, file).matchAll(HASH)].map((m) => m[1]);
    for (const hash of hashes) used.add(hash);
    // The finished program is a copy, named without the hash, of the file in deps that has it (there with _ for -).
    if (!hashes.length && existsSync(file)) {
      const deps = path.join(path.dirname(file), "deps");
      const { name, ext } = path.parse(file);
      const { size } = statSync(file);
      let found = false;
      for (const entry of existsSync(deps) ? readdirSync(deps) : []) {
        const [match] = entry.matchAll(HASH);
        if (!match || entry.replaceAll("-", "_") !== `${name}-${match[1]}${ext}`.replaceAll("-", "_")) continue;
        const same = path.join(deps, entry);
        if (statSync(same).size === size && readFileSync(same).equals(readFileSync(file))) found = !!used.add(match[1]);
      }
      if (!found) unmatched.add(crateOf(name));
    }
  }
}
// Without the whole list everything would look unused.
if (!finished || !used.size || !triples.length) {
  console.error("[engines] no complete record of the build: old build files stay");
  process.exit(1);
}
let dropped = 0;
const drop = (p) => { rmSync(p, { recursive: true, force: true }); dropped++; };
for (const triple of triples) writeFileSync(path.join(target, triple, ".engine-version"), version);
for (const entry of readdirSync(target)) {
  const mark = path.join(target, entry, ".engine-version");
  if (/-apple-darwin$/.test(entry) && !triples.includes(entry) && !(existsSync(mark) && readFileSync(mark, "utf8") === version)) drop(path.join(target, entry));
}
for (const dir of ["", ...triples]) {
  for (const kind of ["deps", ".fingerprint", "build"]) {
    const at = path.join(target, dir, profile, kind);
    if (!existsSync(at)) continue;
    for (const name of readdirSync(at)) {
      const hashes = [...name.matchAll(HASH)].map((m) => m[1]);
      if (hashes.length && !hashes.some((h) => used.has(h)) && !unmatched.has(crateOf(name))) drop(path.join(at, name));
    }
  }
}
console.log(`[engines] kept engine ${version}'s build files, dropped ${dropped} older ones`);