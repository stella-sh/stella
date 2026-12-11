// Takes over boot bundles an update built for this version in its scratch tree
// (host/services/boot-bundle-adopt.ts). The app runs it from the new version's checkout once the
// checkout has moved onto it, before the relaunch. Prints one JSON line: per bundle, whether it
// was taken over and why not.
//
//   bun packages/desktop-rune/scripts/adopt-boot-bundles.ts <folder holding host/ and ui/>

import { readFileSync } from "node:fs";
import path from "node:path";
import { adoptBuild, type AdoptResult } from "../host/services/boot-bundle-adopt";
import { HOST_CACHE_DIR } from "../host/services/host-bundle";
import { UI_CACHE_DIR } from "../host/services/ui-cache";

const REPO_ROOT = path.resolve(import.meta.dir, "../../..");
const kept = process.argv[2];
if (!kept) {
  console.error("usage: adopt-boot-bundles.ts <folder>");
  process.exit(2);
}

/**
 * The subtrees the scratch tree left out (update-gate.ts SCRATCH_SKIP_PREFIXES, written beside the
 * bundles), each a path prefix ending in "/". A build may only lack entries inside them: their
 * apps are never read by the desktop build, and their package.json was checked out.
 */
const leftOut = (() => {
  try {
    const list = JSON.parse(readFileSync(path.join(kept, "left-out.json"), "utf8")) as unknown;
    return Array.isArray(list) ? list.filter((p): p is string => typeof p === "string" && p.endsWith("/")) : [];
  } catch {
    return [];
  }
})();
const isLeftOut = (relative: string) =>
  leftOut.some((prefix) => `${relative}/`.startsWith(prefix) && relative !== `${prefix}package.json`);

/** Every file and folder of the checked-out commit, relative to the app folder; null when git can't say. */
const versionPaths = (): Set<string> | null => {
  const listed = Bun.spawnSync(["git", "ls-tree", "-r", "-z", "--name-only", "HEAD"], { cwd: REPO_ROOT, stdout: "pipe", stderr: "ignore" });
  if (listed.exitCode !== 0) return null;
  const paths = new Set<string>();
  for (const file of listed.stdout.toString().split("\0")) {
    if (!file) continue;
    paths.add(file);
    for (let at = file.lastIndexOf("/"); at > 0; at = file.lastIndexOf("/", at - 1)) paths.add(file.slice(0, at));
  }
  return paths;
};

let paths: Set<string> | null | undefined;
const inVersion = (relative: string) =>
  isLeftOut(relative) && ((paths === undefined ? (paths = versionPaths()) : paths)?.has(relative) ?? false);

/**
 * The sha256 and size of each of `keys` git vouches for: an ordinary regular file of the index
 * (stage 0, neither assume-unchanged nor skip-worktree, which make git stop checking the checkout's
 * copy) that `git diff-index` finds unchanged from HEAD in the index and the checkout (by each
 * file's recorded size and times; it opens none), hashed from git's own blob (`cat-file --batch`),
 * which the checkout and the scratch tree's checkout-index wrote as is (.gitattributes keeps text
 * at LF and sets no filters). The caller also wants the size on disk to match the blob's, and reads
 * any file without a matching answer (boot-bundle-adopt.ts).
 */
const vouched = async (keys: string[]): Promise<Map<string, { sha256: string; size: number }>> => {
  const out = new Map<string, { sha256: string; size: number }>();
  const spawn = (args: string[]) => Bun.spawnSync(["git", ...args], { cwd: REPO_ROOT, stdout: "pipe", stderr: "ignore" });
  const staged = spawn(["ls-files", "-v", "--stage", "-z"]);
  const changed = spawn(["diff-index", "-z", "--name-only", "HEAD", "--"]);
  if (staged.exitCode !== 0 || changed.exitCode !== 0) return out;
  const dirty = new Set(changed.stdout.toString().split("\0"));
  const blobs = new Map<string, string>();
  for (const entry of staged.stdout.toString().split("\0")) {
    // "<tag> <mode> <object> <stage>\t<path>"; tag H is a tracked file git checks in the checkout.
    const match = /^H (100644|100755) ([0-9a-f]+) 0\t(.+)$/s.exec(entry);
    if (match && !dirty.has(match[3]!)) blobs.set(match[3]!, match[2]!);
  }
  const asked = keys.filter((key) => blobs.has(key) && !/[\n\r]/.test(key));
  if (asked.length === 0) return out;
  const cat = Bun.spawn(["git", "cat-file", "--batch"], { cwd: REPO_ROOT, stdin: "pipe", stdout: "pipe", stderr: "ignore" });
  // Read while writing: git answers as it goes and would stall on a full pipe.
  const reading = new Response(cat.stdout).arrayBuffer();
  cat.stdin.write(asked.map((key) => `${blobs.get(key)}\n`).join(""));
  await cat.stdin.end();
  const bytes = new Uint8Array(await reading);
  if ((await cat.exited) !== 0) return out;
  const decoder = new TextDecoder();
  let at = 0;
  for (const key of asked) {
    const end = bytes.indexOf(10, at);
    if (end < 0) break;
    const header = decoder.decode(bytes.subarray(at, end)).split(" ");
    at = end + 1;
    if (header[0] !== blobs.get(key) || header[1] !== "blob") break;
    const size = Number(header[2]);
    if (!Number.isSafeInteger(size) || at + size > bytes.length) break;
    out.set(key, { sha256: new Bun.CryptoHasher("sha256").update(bytes.subarray(at, at + size)).digest("hex"), size });
    at += size + 1;
  }
  return out;
};
const result: Record<string, AdoptResult> = {};
for (const [name, dir] of [["host", HOST_CACHE_DIR], ["ui", UI_CACHE_DIR]] as const) {
  try {
    result[name] = await adoptBuild(path.join(kept, name), dir, { inVersion, vouched });
  } catch (error) {
    result[name] = { adopted: false, why: error instanceof Error ? error.message : String(error) };
  }
}
console.log(JSON.stringify(result));
