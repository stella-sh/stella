// The UI boot bundle (source-stamps.ts): the last good build of the UI entry as Bun bytecode in
// packages/desktop-rune/.cache/ui. Boot loads it only while its stamps match, so an edit, an
// app-source update, an undo or a dependency change rebuilds through the builder child, which
// writes the next one after builds settle. Hot swaps never read it.

import path from "node:path";
import { statSync } from "node:fs";
import { buildFolder, currentBuild, discardFolder, pathOf, recordBuild, stampAll, stampOf } from "./source-stamps";
import { uiBuildMode } from "./ui-mode";

export const UI_CACHE_DIR = path.resolve(import.meta.dir, "../../.cache/ui");
const BUILD_TOOLS = ["../vite-compat.ts", "workspace-packages.ts", "ui-build-child.ts", "ui-modules-build.ts", "ui-modules-format.ts", "ui-cache.ts", "source-stamps.ts", "ui-env.ts", "ui-mode.ts", "../../tsconfig.build.json", "../../../../scripts/lib/module-paths.mjs"].map((f) => path.resolve(import.meta.dir, f));

/** `modules`: the boot file holds the UI as separate modules (ui-modules-build.ts), not one bundle. */
export type UiCacheSpec = { entry: string; tsconfig: string; external: string[]; modules?: boolean };

// Relative to the app folder, so a boot bundle built elsewhere (an app bundle's) holds here too.
const REPO_ROOT = path.resolve(import.meta.dir, "../../../..");
const fromRoot = (file: string) => path.relative(REPO_ROOT, file).split(path.sep).join("/");

export function uiCacheKey(spec: UiCacheSpec): string {
  const env = Object.entries(process.env).filter(([k]) => k.startsWith("VITE_") || k === "STELLA_UI_BASE_URL").sort(([a], [b]) => (a < b ? -1 : 1));
  return JSON.stringify({ bun: `${Bun.version}+${Bun.revision}`, platform: process.platform, arch: process.arch, mode: uiBuildMode(), entry: fromRoot(spec.entry), tsconfig: fromRoot(spec.tsconfig), external: spec.external, modules: !!spec.modules, env });
}

/** The boot bundle when it was built from exactly the files there now; its key is checked at load (the env settles during boot). */
export async function validUiCache(): Promise<{ file: string; key: string } | null> {
  const build = await currentBuild(UI_CACHE_DIR);
  if (!build || !(await stampOf(build.file)) || !(await stampOf(`${build.file}.jsc`))) return null;
  return { file: build.file, key: build.key };
}

/**
 * Builds the boot bundle from the files as they are and records it, unless a file changed while
 * it built (`inputs` are the last build's, stamped before this one starts). The last build may
 * have been the swaps' module build, whose inputs leave out what only the bundle reads (the
 * ready-import helper): such a file or folder counts as changed when it was written after the start.
 */
export async function writeUiCache(spec: UiCacheSpec, inputs: string[], build: (outdir: string, footer: string) => Promise<{ inputs: string[]; file: string } | null>): Promise<boolean> {
  const startedAt = Date.now();
  const before = await stampAll(inputs, BUILD_TOOLS);
  if (!before) return false;
  const folder = await buildFolder(UI_CACHE_DIR);
  const built = await build(folder.path, `//# sourceURL=${spec.entry}?swap=1`).catch(() => null);
  const after = built ? await stampAll(built.inputs, BUILD_TOOLS) : null;
  const writtenSince = (key: string) => {
    try { return !(statSync(pathOf(key)).mtimeMs < startedAt); } catch { return true; }
  };
  const changed = ([file, stamp]: [string, string]) => (file in before ? before[file] !== stamp : writtenSince(file));
  if (!built || !after || Object.entries(after).some(changed)) {
    await discardFolder(folder.path);
    return false;
  }
  await recordBuild(UI_CACHE_DIR, folder.name, path.basename(built.file), uiCacheKey(spec), after);
  return true;
}
