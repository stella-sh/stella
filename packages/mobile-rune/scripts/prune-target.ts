// Drops what earlier builds left in a mobile engine's CARGO_TARGET_DIR. Cargo never removes an
// artifact a newer build stopped using: every Rune pin, toolchain or flag change gives each crate a
// new hash, and the old rlibs, objects and the ~1.2 GB engine archive stay beside the new ones (the
// iOS target reached 38 GB). After a build, scripts/build-ios.sh passes the JSON messages it printed
// (--message-format=json-render-diagnostics); every unit is in them, fresh ones too, so the hashes
// they name are exactly what this build used. Anything else carrying a cargo hash is removed from
// <target>/<triple>/<profile>, and from the host dir <target>/<profile> (build scripts, proc
// macros) whatever no build of that profile recorded in the last 30 days used.
//   bun scripts/prune-target.ts <target dir> <rust triple> <profile> <messages.jsonl>
// Nothing changed in the last hour is touched, so a build running beside this one keeps its files.
import fs from "node:fs";
import path from "node:path";

const [targetDir, triple, profile, messagesFile] = process.argv.slice(2);
if (!targetDir || !triple || !profile || !messagesFile) {
  console.error("usage: bun scripts/prune-target.ts <target dir> <rust triple> <profile> <messages.jsonl>");
  process.exit(2);
}

const HASH = /-([0-9a-f]{16})(?=[./"\\]|$)/g;
const RECENT_MS = 60 * 60_000;
const USED_FOR_MS = 30 * 24 * 60 * 60_000;
const INCREMENTAL_KEEP_MS = 3 * 24 * 60 * 60_000;
const now = Date.now();

const used = new Set<string>();
let units = 0;
for (const line of fs.readFileSync(messagesFile, "utf8").split("\n")) {
  if (!line.startsWith("{")) continue;
  let message: { reason?: string; success?: boolean };
  try {
    message = JSON.parse(line);
  } catch {
    continue;
  }
  if (message.reason === "compiler-artifact") units += 1;
  if (message.reason === "build-finished" && message.success === false) {
    console.error("[prune-target] the build failed: nothing pruned");
    process.exit(0);
  }
  if (message.reason === "compiler-artifact" || message.reason === "build-script-executed") {
    for (const match of line.matchAll(HASH)) used.add(match[1]!);
  }
}
if (units === 0) {
  console.error("[prune-target] no compiler artifacts in the build's messages: nothing pruned");
  process.exit(0);
}

// What each triple's last build of this profile used, so the shared host dir keeps them all.
const usedDir = path.join(targetDir, ".stella-used");
fs.mkdirSync(usedDir, { recursive: true });
fs.writeFileSync(path.join(usedDir, `${triple}.${profile}.json`), JSON.stringify({ at: now, hashes: [...used].sort() }));
const hostUsed = new Set(used);
for (const name of fs.readdirSync(usedDir)) {
  if (!name.endsWith(`.${profile}.json`)) continue;
  try {
    const record = JSON.parse(fs.readFileSync(path.join(usedDir, name), "utf8")) as { at: number; hashes: string[] };
    if (now - record.at <= USED_FOR_MS) for (const hash of record.hashes) hostUsed.add(hash);
  } catch {}
}

const sizeOf = (entry: string): number => {
  const stat = fs.lstatSync(entry, { throwIfNoEntry: false });
  if (!stat) return 0;
  // A hardlinked file (cargo uplifts deps/<lib>-<hash>.a to <lib>.a) frees nothing until its last name goes.
  if (!stat.isDirectory()) return stat.nlink > 1 ? 0 : stat.blocks * 512;
  let total = 0;
  for (const child of fs.readdirSync(entry)) total += sizeOf(path.join(entry, child));
  return total;
};

const newestChange = (entry: string): number => {
  const stat = fs.lstatSync(entry, { throwIfNoEntry: false });
  if (!stat) return 0;
  let newest = stat.mtimeMs;
  if (stat.isDirectory()) for (const child of fs.readdirSync(entry)) newest = Math.max(newest, newestChange(path.join(entry, child)));
  return newest;
};

let removed = 0;
let freed = 0;
const remove = (entry: string) => {
  if (now - newestChange(entry) < RECENT_MS) return;
  freed += sizeOf(entry);
  fs.rmSync(entry, { recursive: true, force: true });
  removed += 1;
};

const hashOf = (name: string): string | undefined => /-([0-9a-f]{16})(?:\.|$)/.exec(name)?.[1];

const pruneProfileDir = (dir: string, keep: Set<string>, checkFingerprints: boolean) => {
  const fingerprints = path.join(dir, ".fingerprint");
  if (!fs.existsSync(fingerprints)) return;
  // Cargo names a unit's fingerprint dir, its files and its build-script dirs by the same hash. Should a
  // cargo ever stop doing that, most of this build's own fingerprints would look unused: stop instead.
  if (checkFingerprints) {
    const kept = fs.readdirSync(fingerprints).filter((name) => keep.has(hashOf(name) ?? "")).length;
    if (kept < units * 0.5) {
      console.error(`[prune-target] only ${kept} of ${units} units' fingerprints carry this build's hashes in ${dir}: nothing pruned there`);
      return;
    }
  }
  for (const sub of [".fingerprint", "build", "deps"]) {
    const root = path.join(dir, sub);
    for (const name of fs.existsSync(root) ? fs.readdirSync(root) : []) {
      const hash = hashOf(name);
      if (hash && !keep.has(hash)) remove(path.join(root, name));
    }
  }
  // Incremental session dirs are named by another hash: keep each crate's newest and any used lately.
  const incremental = path.join(dir, "incremental");
  const byCrate = new Map<string, { name: string; at: number }[]>();
  for (const name of fs.existsSync(incremental) ? fs.readdirSync(incremental) : []) {
    const crate = name.replace(/-[0-9a-z]+$/, "");
    const list = byCrate.get(crate) ?? [];
    list.push({ name, at: newestChange(path.join(incremental, name)) });
    byCrate.set(crate, list);
  }
  for (const list of byCrate.values()) {
    list.sort((a, b) => b.at - a.at);
    for (const entry of list.slice(1)) if (now - entry.at > INCREMENTAL_KEEP_MS) remove(path.join(incremental, entry.name));
  }
};

pruneProfileDir(path.join(targetDir, triple, profile), used, true);
pruneProfileDir(path.join(targetDir, profile), hostUsed, false);
console.error(`[prune-target] removed ${removed} stale entries (${(freed / 2 ** 30).toFixed(2)} GiB) from ${targetDir}`);