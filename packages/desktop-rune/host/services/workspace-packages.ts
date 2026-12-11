// `@stella/*` workspace packages of the tree being built, resolved through that tree's own
// package.json exports. Shared by the host bundle builder (host-bundle-plugin.ts) and the UI
// builder (vite-compat.ts).

import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";

/**
 * `@stella/*` packages of the tree being built, by name. An update's check builds the new version
 * on a scratch copy whose node_modules are links into the installed version, and the workspace
 * links inside them lead back to the installed (old) packages, so a new export there failed every
 * install's check ("This version of Stella would not start"). Resolving them here, through this
 * tree's own package.json exports, builds the version being checked; in the app itself it's the
 * same files the links lead to.
 */
export type WorkspacePackage = { dir: string; exports?: Record<string, string | null> };
type WorkspaceCacheEntry = {
  dirMtimeMs: number;
  pkgStamps: Map<string, string>;
  map: Map<string, WorkspacePackage>;
};
const workspaceCache = new Map<string, WorkspaceCacheEntry>();

const fileMtimeSize = (file: string): string => {
  try {
    const s = statSync(file);
    return `${s.mtimeMs}:${s.size}`;
  } catch {
    return "";
  }
};

export function getWorkspaceMap(root: string): Map<string, WorkspacePackage> {
  const packagesDir = path.join(root, "packages");
  let dirMtimeMs = -1;
  try {
    dirMtimeMs = statSync(packagesDir).mtimeMs;
  } catch {
    return new Map();
  }
  const cached = workspaceCache.get(root);
  if (cached && cached.dirMtimeMs === dirMtimeMs) {
    let valid = true;
    for (const [pkgJson, stamp] of cached.pkgStamps) {
      if (fileMtimeSize(pkgJson) !== stamp) {
        valid = false;
        break;
      }
    }
    if (valid) return cached.map;
  }
  const map = new Map<string, WorkspacePackage>();
  const pkgStamps = new Map<string, string>();
  for (const entry of readdirSync(packagesDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const dir = path.join(packagesDir, entry.name);
    const pkgJson = path.join(dir, "package.json");
    const stamp = fileMtimeSize(pkgJson);
    if (!stamp) continue;
    pkgStamps.set(pkgJson, stamp);
    try {
      const manifest = JSON.parse(readFileSync(pkgJson, "utf8")) as { name?: unknown; exports?: unknown };
      if (typeof manifest.name !== "string" || !manifest.name.startsWith("@stella/")) continue;
      const exports = manifest.exports && typeof manifest.exports === "object" ? (manifest.exports as Record<string, string | null>) : undefined;
      map.set(manifest.name, { dir, exports });
    } catch {}
  }
  workspaceCache.set(root, { dirMtimeMs, pkgStamps, map });
  return map;
}

export const WORKSPACE_SPECIFIER = /^(@stella\/[^/]+)(\/.*)?$/;
const exportTarget = (exports: Record<string, string | null>, subpath: string): string | null | undefined => {
  if (Object.hasOwn(exports, subpath)) return exports[subpath];
  let best: { key: string; target: string | null; star: string } | undefined;
  for (const [key, target] of Object.entries(exports)) {
    const star = key.indexOf("*");
    if (star < 0) continue;
    const prefix = key.slice(0, star);
    const suffix = key.slice(star + 1);
    if (!subpath.startsWith(prefix) || !subpath.endsWith(suffix) || subpath.length < prefix.length + suffix.length) continue;
    if (best && prefix.length <= best.key.indexOf("*")) continue;
    best = { key, target, star: subpath.slice(prefix.length, subpath.length - suffix.length) };
  }
  if (!best) return undefined;
  return typeof best.target === "string" ? best.target.split("*").join(best.star) : null;
};
export const resolveWorkspaceIn = (workspaceMap: Map<string, WorkspacePackage>, specifier: string): string | undefined => {
  const match = WORKSPACE_SPECIFIER.exec(specifier);
  const pkg = match ? workspaceMap.get(match[1]!) : undefined;
  if (!match || !pkg) return undefined;
  const subpath = `.${match[2] ?? ""}`;
  const target = pkg.exports ? exportTarget(pkg.exports, subpath) : subpath;
  if (typeof target !== "string") return undefined;
  try {
    return Bun.resolveSync(target.startsWith(".") ? target : `./${target}`, pkg.dir);
  } catch {
    return undefined;
  }
};

