import path from "node:path";
import { realpathSync, statSync } from "node:fs";
import { buildFolder, currentBuild, discardFolder, pathOf, recordBuild, stampAll, stampOf } from "./source-stamps";
import { SERVER_ENV } from "../vite-compat";
import { uiBuildMode } from "./ui-mode";
import { transpilerBinary, uiTranspiler } from "./ui-modules-oxc";

export const UI_CACHE_DIR = path.resolve(import.meta.dir, "../../.cache/ui");
const BUILD_TOOLS = ["../vite-compat.ts", "workspace-packages.ts", "ui-build-child.ts", "ui-modules-build.ts", "ui-modules-format.ts", "ui-modules-oxc.ts", "ui-cache.ts", "source-stamps.ts", "ui-env.ts", "ui-mode.ts", "../../tsconfig.build.json", "../../../../scripts/lib/module-paths.mjs"].map((f) => path.resolve(import.meta.dir, f));
/** What made a boot file besides its inputs: the oxc transpiler is the engine binary, for modules it built. */
const buildTools = (spec: UiCacheSpec) => (spec.modules && uiTranspiler() === "oxc" ? BUILD_TOOLS.concat([transpilerBinary()].filter((f): f is string => !!f)) : BUILD_TOOLS);

export type UiCacheSpec = { entry: string; tsconfig: string; external: string[]; modules?: boolean };

const REPO_ROOT = path.resolve(import.meta.dir, "../../../..");
const fromRoot = (file: string, root = REPO_ROOT) => path.relative(root, file).split(path.sep).join("/");

const real = (dir: string) => {
  try {
    return realpathSync.native(dir);
  } catch {
    return dir;
  }
};

/** This tree's root and package folder as the oxc transpiler names them (real paths, ending in a separator). */
export const treeRoots = (repoRoot = REPO_ROOT): { root: string; packages: string } => {
  const root = real(repoRoot);
  return { root: root + path.sep, packages: real(path.join(root, "node_modules")) + path.sep };
};

/** Who makes a boot file and whether it holds in any tree. The single bundle is always Bun.build's, whatever transpiler
 * builds modules, and reaches app files only through `__stellaAppPath`/`__stellaAppUrl` (main.tsx's defineAppRoot), so
 * it holds in any tree: an app bundle's, built elsewhere, boots a fresh install before hydrate. A modules boot file is
 * the transpiler's: oxc's names app files relative to its root (the loader moves it to this tree), Bun's names this
 * tree's paths, so it holds for this tree only. */
const bootFileOrigin = (spec: UiCacheSpec, root: string): { transpiler?: "bun" | "oxc"; root?: string } => {
  if (!spec.modules) return {};
  const transpiler = uiTranspiler();
  return transpiler === "oxc" ? { transpiler } : { transpiler, root: treeRoots(root).root };
};

export function uiCacheKey(spec: UiCacheSpec, root = REPO_ROOT): string {
  const env = Object.entries(process.env).filter(([k]) => (k.startsWith("VITE_") && !SERVER_ENV.includes(k)) || k === "STELLA_UI_BASE_URL").sort(([a], [b]) => (a < b ? -1 : 1));
  return JSON.stringify({ v: 3, bun: `${Bun.version}+${Bun.revision}`, platform: process.platform, arch: process.arch, mode: uiBuildMode(), entry: fromRoot(spec.entry, root), tsconfig: fromRoot(spec.tsconfig, root), external: spec.external, modules: !!spec.modules, env, ...bootFileOrigin(spec, root) });
}

export async function validUiCache(dir: string = UI_CACHE_DIR): Promise<{ file: string; key: string } | null> {
  // Another release's build (<slot>/packages/desktop-rune/.cache/ui) is checked against that release's own files.
  const build = await currentBuild(dir, dir === UI_CACHE_DIR ? REPO_ROOT : path.resolve(dir, "../../../.."));
  if (!build || !(await stampOf(build.file)) || !(await stampOf(`${build.file}.jsc`))) return null;
  return { file: build.file, key: build.key };
}

export async function writeUiCache(spec: UiCacheSpec, inputs: string[], build: (outdir: string, footer: string) => Promise<{ inputs: string[]; file: string } | null>): Promise<boolean> {
  const startedAt = Date.now();
  const before = await stampAll(inputs, buildTools(spec));
  if (!before) return false;
  const folder = await buildFolder(UI_CACHE_DIR);
  // Tagged with its build folder, not a generation: a release's boot file can be evaluated as any generation (the first
  // at boot, a later one when it replaces an open window's interface), and the loader maps the tag to that generation.
  const built = await build(folder.path, `//# sourceURL=${spec.entry}?swapbundle=${folder.name}`).catch(() => null);
  const after = built ? await stampAll(built.inputs, buildTools(spec)) : null;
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
