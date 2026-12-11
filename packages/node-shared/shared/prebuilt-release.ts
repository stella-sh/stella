import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

/**
 * A finished release (scripts/build-app-bundle.mjs) runs from an immutable slot, `<install root>/releases/<commit>`:
 * its boot bundles, runtime bytecode, packages and helpers are built in, so nothing in it is built, installed or
 * hydrated on the user's machine. The slot carries this marker at its root; the launcher also says so with
 * `STELLA_PREBUILT_RELEASE=1`. A slot has no `.git`: the editable source (what `modify-stella` drafts branch from)
 * is a separate checkout, `STELLA_SOURCE_DIR` or `<install root>/app`.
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

/**
 * Whether `appDir` is a finished release's slot. The environment flag counts only for a folder without `.git`: it is
 * inherited by everything Stella starts, and a draft copy or a source checkout always has one.
 */
export const isPrebuiltReleaseDir = (appDir: string): boolean => {
  const dir = path.resolve(appDir);
  let verdict = verdicts.get(dir);
  if (verdict === undefined) {
    verdict =
      existsSync(path.join(dir, PREBUILT_RELEASE_MARKER)) ||
      (process.env[PREBUILT_RELEASE_ENV] === "1" && !existsSync(path.join(dir, ".git")));
    verdicts.set(dir, verdict);
  }
  return verdict;
};

/**
 * The editable source checkout behind the app running from `runningAppDir`: the folder itself unless it is a release
 * slot, else `STELLA_SOURCE_DIR`, else `<root>/app` beside `<root>/releases/<commit>`, else the slot itself.
 */
export const resolveSourceAppDir = (runningAppDir: string): string => {
  const running = path.resolve(runningAppDir);
  if (!isPrebuiltReleaseDir(running)) return running;
  const fromEnv = process.env[SOURCE_DIR_ENV]?.trim();
  if (fromEnv) return path.resolve(fromEnv);
  const releases = path.dirname(running);
  if (path.basename(releases) === "releases") {
    const beside = path.join(path.dirname(releases), "app");
    if (existsSync(beside)) return beside;
  }
  const root = process.env.STELLA_APP_ROOT?.trim();
  if (root && existsSync(path.join(root, "app")) && running.startsWith(path.resolve(root, "releases") + path.sep)) {
    return path.join(root, "app");
  }
  return running;
};