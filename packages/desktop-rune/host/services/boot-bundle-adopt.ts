// Boot bundles (.cache/host, .cache/ui; source-stamps.ts) built in another copy of the same
// version and taken over by this app folder. An update that relaunches Stella builds the new
// version's boot bundles in its scratch tree while it is prepared, in the background
// (main/services/app-source/update-gate.ts), and the checkout takes them over once it has moved
// onto that version, so the first start after the update opens from them like any other start
// instead of building the UI from source on the way to its first frame. On Windows that build is
// also the first read of package files an app bundle unpacked with tar.exe, which Defender scans
// on first read: the #82 -> #83 update's first start took 23 s on a test laptop.
//
// Stamps are a file's mtime and size, which differ between the two copies, so the build records
// what each stamp was taken from (`recordBuildInputs`: a file's sha256, a folder's names) and the
// copy taking it over checks those against its own files before stamping them afresh
// (`adoptBuild`). A folder of the scratch tree may lack entries the version has inside the subtrees
// the scratch tree left out, apps the desktop build never reads (update-gate.ts
// SCRATCH_SKIP_PREFIXES); any other difference, a missing entry or an extra one, keeps the build out.

import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { cp, mkdir, rename, rm } from "node:fs/promises";
import path from "node:path";
import { pathOf, recordBuild, stampedNamesSync, stampOfSync, type BuildManifest } from "./source-stamps";

/** What a build's stamps were taken from: a file's sha256 or a folder's names, by stamp key. */
export type BuildInputs = Record<string, { sha256: string } | { names: string[] }>;

const INPUTS = "inputs.json";

const sha256Of = (file: string) => createHash("sha256").update(readFileSync(file)).digest("hex");

const readJson = <T>(file: string): T | null => {
  try {
    return JSON.parse(readFileSync(file, "utf8")) as T;
  } catch {
    return null;
  }
};

const manifestIn = (dir: string): BuildManifest | null => {
  const manifest = readJson<BuildManifest>(path.join(dir, "current.json"));
  return manifest && typeof manifest.file === "string" && manifest.stamps && typeof manifest.stamps === "object" ? manifest : null;
};

/** Writes beside the build recorded in `dir` what its stamps were taken from; false when a stamped file can't be read. */
export function recordBuildInputs(dir: string): boolean {
  const manifest = manifestIn(dir);
  if (!manifest) return false;
  const inputs: BuildInputs = {};
  for (const [key, stamp] of Object.entries(manifest.stamps)) {
    const file = pathOf(key);
    if (stamp.startsWith("d:")) {
      const names = stampedNamesSync(file);
      if (!names) return false;
      inputs[key] = { names };
    } else {
      try {
        inputs[key] = { sha256: sha256Of(file) };
      } catch {
        return false;
      }
    }
  }
  writeFileSync(path.join(dir, INPUTS), JSON.stringify(inputs));
  return true;
}

export type AdoptResult =
  | { adopted: true; detail?: AdoptDetail }
  | { adopted: false; why: string; detail?: AdoptDetail };

/** Where an adoption's time went, and how many files it read itself rather than taking git's word. */
export type AdoptDetail = { checkMs: number; moveMs: number; recordMs: number; read: number; vouched: number; moved: boolean };

export type AdoptOptions = {
  /** Whether the version has `relative` (a path relative to the app folder) though the build's folder lacked it. */
  inVersion: (relative: string) => boolean;
  /**
   * The sha256 of the files (keys relative to the app folder) whose content git vouches for: tracked,
   * unchanged since the checkout wrote them by git's own record, hashed from git's copy. Asked after
   * every file is stamped; a file without a matching answer, or whose size differs, is read. Reading each file instead is the cold read on Windows that Defender scans
   * file by file, the cost adoption exists to keep off the first start.
   */
  vouched?: (keys: string[]) => Promise<Map<string, { sha256: string; size: number }>>;
};

/**
 * Takes over the build recorded in `from` as this app folder's build in `to` when every file it
 * was built from is here with the same content and every folder holds the same names (plus, at
 * most, entries `inVersion` says the version has).
 */
export async function adoptBuild(from: string, to: string, options: AdoptOptions): Promise<AdoptResult> {
  const startedAt = performance.now();
  const detail: AdoptDetail = { checkMs: 0, moveMs: 0, recordMs: 0, read: 0, vouched: 0, moved: false };
  const lap = (since: number) => Math.round(performance.now() - since);
  const no = (why: string): AdoptResult => {
    if (!detail.checkMs) detail.checkMs = lap(startedAt);
    return { adopted: false, why, detail };
  };
  const manifest = manifestIn(from);
  const inputs = readJson<BuildInputs>(path.join(from, INPUTS));
  if (!manifest || !inputs) return no("no recorded build");
  // Every stamp is taken before any content is checked and checked again after, so a file replaced
  // meanwhile can't get the stamp of content this build wasn't made from.
  const stamps: Record<string, string> = {};
  const files: { key: string; file: string; sha256: string }[] = [];
  for (const key of Object.keys(manifest.stamps)) {
    const input = inputs[key];
    if (!input) return no(`${key} was not recorded`);
    const file = pathOf(key);
    const stamp = stampOfSync(file);
    if (!stamp) return no(`${key} is missing`);
    stamps[key] = stamp;
    if ("names" in input) {
      const names = stampedNamesSync(file);
      if (!names) return no(`${key} is missing`);
      const here = new Set(names);
      const missing = input.names.find((name) => !here.has(name));
      if (missing !== undefined) return no(`${key}/${missing} is missing`);
      const had = new Set(input.names);
      const extra = names.find((name) => !had.has(name) && (path.isAbsolute(key) || !options.inVersion(`${key}/${name}`)));
      if (extra !== undefined) return no(`${key}/${extra} is not part of the version`);
    } else {
      files.push({ key, file, sha256: input.sha256 });
    }
  }
  let vouched = new Map<string, { sha256: string; size: number }>();
  if (options.vouched) {
    try {
      vouched = await options.vouched(files.filter((f) => !path.isAbsolute(f.key)).map((f) => f.key));
    } catch {}
  }
  for (const { key, file, sha256 } of files) {
    const git = vouched.get(key);
    // The size on disk (in the stamp) must be the blob's too: git's word covers what it checks.
    if (git && git.sha256 === sha256 && stamps[key]!.endsWith(`:${git.size}`)) {
      detail.vouched++;
      continue;
    }
    let sha: string;
    try {
      sha = sha256Of(file);
      detail.read++;
    } catch {
      return no(`${key} is missing`);
    }
    if (sha !== sha256) return no(`${key} differs`);
  }
  for (const key of Object.keys(stamps)) if (stampOfSync(pathOf(key)) !== stamps[key]) return no(`${key} changed while it was checked`);
  detail.checkMs = lap(startedAt);

  const [folder, ...rest] = manifest.file.split("/");
  if (!folder || rest.length === 0) return no("unexpected build record");
  const moveStarted = performance.now();
  await mkdir(to, { recursive: true });
  const target = path.join(to, folder);
  // A folder of that name that is already there is not this adoption's, to fill or to remove.
  if (existsSync(target)) return no(`${target} is already there`);
  try {
    // Moved, not copied: the update's own folder, on the same disk, and new files written here
    // would be scanned again on Windows.
    await rename(path.join(from, folder), target);
    detail.moved = true;
  } catch {
    try {
      await cp(path.join(from, folder), target, { recursive: true, errorOnExist: true, force: false });
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ERR_FS_CP_EEXIST" && code !== "EEXIST") await rm(target, { recursive: true, force: true }).catch(() => {});
      return no(`copying the build failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  detail.moveMs = lap(moveStarted);
  const recordStarted = performance.now();
  await recordBuild(to, folder, rest.join("/"), manifest.key, stamps);
  detail.recordMs = lap(recordStarted);
  return { adopted: true, detail };
}