import { existsSync, readFileSync, realpathSync } from "node:fs";
import path from "node:path";

/**
 * A finished release (scripts/build-app-bundle.mjs) runs from an immutable slot, `<install root>/releases/<commit>`:
 * its boot bundles, runtime bytecode, packages and helpers are built in, so nothing in it is built, installed or
 * hydrated on the user's machine. The slot carries this marker at its root; the launcher also says so with
 * `STELLA_PREBUILT_RELEASE=1` for the folder it started. A slot has no `.git`: the editable source (what
 * `modify-stella` drafts branch from) is a separate checkout, `STELLA_SOURCE_DIR` or `<install root>/app`.
 */
export const PREBUILT_RELEASE_MARKER = ".stella-prebuilt-release.json";
export const PREBUILT_RELEASE_ENV = "STELLA_PREBUILT_RELEASE";
export const SOURCE_DIR_ENV = "STELLA_SOURCE_DIR";
export const RUNNING_APP_DIR_ENV = "STELLA_RUNNING_APP_DIR";

export type PrebuiltReleaseMarker = {
  format: 1;
  complete: true;
  commit: string;
  platform: string;
  backend: string;
  bunSha256: string;
};

export const readPrebuiltRelease = (appDir: string): PrebuiltReleaseMarker | null => {
  try {
    const marker = JSON.parse(readFileSync(path.join(appDir, PREBUILT_RELEASE_MARKER), "utf8")) as PrebuiltReleaseMarker;
    return marker?.complete === true && typeof marker.commit === "string" ? marker : null;
  } catch {
    return null;
  }
};

const verdicts = new Map<string, boolean>();

const realOrResolved = (dir: string) => {
  try {
    return realpathSync(dir);
  } catch {
    return path.resolve(dir);
  }
};

/** The folder the launcher started (STELLA_RUNE_ROOT is its packages/desktop-rune), or null. */
const launchedAppDir = (): string | null => {
  const rune = process.env.STELLA_RUNE_ROOT?.trim();
  return rune ? realOrResolved(path.resolve(rune, "..", "..")) : null;
};

/**
 * Whether `appDir` is a finished release's slot: it has no `.git` and carries the marker, or is the very folder the
 * launcher started with the environment flag. The flag is inherited by everything Stella starts, so it never speaks
 * for another folder: a draft copy, a source checkout, or a scratch copy of a version being checked before it goes in
 * (which has no `.git` either) is never a release slot. A folder with a `.git` (a checkout, or a draft worktree whose
 * `.git` is a file) is never one, whatever marker it carries.
 */
export const isPrebuiltReleaseDir = (appDir: string): boolean => {
  const dir = path.resolve(appDir);
  let verdict = verdicts.get(dir);
  if (verdict === undefined) {
    verdict =
      !existsSync(path.join(dir, ".git")) &&
      (existsSync(path.join(dir, PREBUILT_RELEASE_MARKER)) || (process.env[PREBUILT_RELEASE_ENV] === "1" && launchedAppDir() === realOrResolved(dir)));
    verdicts.set(dir, verdict);
  }
  return verdict;
};

/**
 * The editable source checkout behind the app running from `runningAppDir`: the folder itself unless it is a release
 * slot, else `STELLA_SOURCE_DIR`, else `<root>/app` beside `<root>/releases/<commit>`, else the slot itself. `<root>/app`
 * counts before it exists when `<root>` is an install (its slots.json is there): a fresh install starting from a slot
 * has no checkout until the source syncer makes it, and it is still where that checkout goes.
 */
export const resolveSourceAppDir = (runningAppDir: string): string => {
  const running = path.resolve(runningAppDir);
  if (!isPrebuiltReleaseDir(running)) return running;
  const fromEnv = process.env[SOURCE_DIR_ENV]?.trim();
  if (fromEnv) return path.resolve(fromEnv);
  const releases = path.dirname(running);
  if (path.basename(releases) === "releases") {
    const beside = path.join(path.dirname(releases), "app");
    if (existsSync(beside) || existsSync(path.join(path.dirname(releases), "slots.json"))) return beside;
  }
  const root = process.env.STELLA_APP_ROOT?.trim();
  if (root && running.startsWith(path.resolve(root, "releases") + path.sep) && (existsSync(path.join(root, "app")) || existsSync(path.join(root, "slots.json")))) {
    return path.join(path.resolve(root), "app");
  }
  return running;
};