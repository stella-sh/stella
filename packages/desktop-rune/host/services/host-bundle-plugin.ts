// The host bundle's build plugin (host-bundle-build.ts): packages inlined by their real path,
// native addons and React left external, zod and sucrase split out to load on first use, the
// browser pages (browser-pages.ts) prebuilt into the bundle, and every path a module names made
// an expression on the app folder the bundle runs from.

import type { BunPlugin } from "bun";
import { readFileSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import { atAppRoot, relocateModulePaths, MODULE_PATHS } from "../../../../scripts/lib/module-paths.mjs";
import { BROWSER_PAGES, browserPageFile, buildBrowserPage, type BrowserPageName } from "./browser-pages";
import { kernelModuleIdForAbsolute } from "../kernel/kernel-files";
import { getWorkspaceMap, resolveWorkspaceIn, WORKSPACE_SPECIFIER } from "./workspace-packages";

const REPO_ROOT = path.resolve(import.meta.dir, "../../../..");
const BROWSER_PAGES_MODULE = path.resolve(import.meta.dir, "browser-pages.ts");

/**
 * In the host bundle a path is an expression on the app folder the bundle runs from
 * (`globalThis.__stellaAppPath`, set by host/main.tsx), not the folder it was built in: a first
 * install's app bundle carries a host bundle built elsewhere (scripts/build-app-bundle.mjs).
 */
const AT_APP = atAppRoot(REPO_ROOT);

/** React is one instance for the host's reconciler and the UI bundle, which requires it too. */
const SHARED_WITH_UI = /^(react|react-dom|react-reconciler|scheduler)(\/|$)/;
/**
 * zod's locale catalogs (~370 KB), which the host bundle would hold because it keeps all of zod's
 * API for the UI (services/host-modules.ts): each loads from the app's node_modules on first use.
 */
const ZOD_LOCALES = /[\\/]node_modules[\\/]zod[\\/]v4[\\/]locales[\\/]index\.js$/;
const ZOD_LOCALE = /^zod\/v4\/locales\/[\w-]+\.cjs$/;
const SUCRASE_LOADER = /[\\/]packages[\\/]views[\\/]src[\\/]sucrase-loader\.ts$/;
const LAZY_SUCRASE_SOURCE = `let _fn; export const loadSucraseTransform = () => (_fn ??= require(require("node:path").join(globalThis.__stellaHostBundleDir, "lazy-sucrase.js")).transform);`;
/** Lazy CJS facade for sibling `lazy-zod.js`: keeps ~300 KB of zod out of app.js + app.js.jsc and unparsed at boot. */
const LAZY_ZOD_SOURCE = `const _path = require("node:path");
let _z;
const _load = () => (_z ??= require(_path.join(globalThis.__stellaHostBundleDir, "lazy-zod.js")));
const _proxy = new Proxy({}, {
  get(_t, p, r) { return Reflect.get(_load(), p, r); },
  has(_t, p) { return Reflect.has(_load(), p); },
  ownKeys() { return Reflect.ownKeys(_load()); },
  // A proxy may only report a property it lacks as configurable (zod's __esModule isn't).
  getOwnPropertyDescriptor(_t, p) { const d = Reflect.getOwnPropertyDescriptor(_load(), p); if (d) d.configurable = true; return d; },
});
Object.defineProperty(exports, "__esModule", { value: true });
Object.defineProperty(exports, "z", { enumerable: true, get: () => _load().z });
Object.defineProperty(exports, "default", { enumerable: true, get: () => _load().default ?? _load() });
Object.defineProperty(exports, "__stellaLazyZod", { enumerable: false, value: _proxy });
`;
const lazyZodLocales = (file: string) =>
  [...readFileSync(file, "utf8").matchAll(/export \{ default as (\w+) \} from "\.\/([\w-]+)\.js";/g)]
    .map(([, name, locale]) => `export const ${name} = (...args) => require(${JSON.stringify(`zod/v4/locales/${locale}.cjs`)}).default(...args);`)
    .join("\n");

export function zodLazyLocalesPlugin(): BunPlugin {
  return {
    name: "stella-zod-lazy-locales",
    setup(build) {
      build.onResolve({ filter: ZOD_LOCALE }, (args) => ({ path: args.path, external: true }));
      build.onLoad({ filter: ZOD_LOCALES }, (args) => ({ contents: lazyZodLocales(args.path), loader: "js" }));
    },
  };
}
/**
 * A package as the importer's folder finds it, else from Bun's store hoist (`node_modules/.bun/
 * node_modules`, which holds every installed package). An update's check builds the new version
 * against the installed version's links (update-gate.ts), where a package the new version moved to
 * another workspace package is installed but not yet linked under it.
 */
const STORE_HOIST = path.join(REPO_ROOT, "node_modules", ".bun");
const resolvePackage = (specifier: string, from: string): string | undefined => {
  for (const dir of [from, STORE_HOIST]) {
    try {
      return Bun.resolveSync(specifier, dir);
    } catch {}
  }
  return undefined;
};
const LOADERS: Record<string, "ts" | "tsx" | "js" | "jsx"> = { ".ts": "ts", ".mts": "ts", ".cts": "ts", ".tsx": "tsx", ".js": "js", ".mjs": "js", ".cjs": "js", ".jsx": "jsx" };

type CachedBrowserPages = {
  pages: Record<string, string>;
  inputs: string[];
  stamps: Map<string, string>;
};
let cachedPages: CachedBrowserPages | null = null;
const pageStamp = (file: string) => {
  try {
    const s = statSync(file);
    return `${s.mtimeMs}:${s.size}`;
  } catch {
    return "";
  }
};
async function loadBrowserPages(pageInputs: Set<string>): Promise<Record<string, string>> {
  if (cachedPages) {
    let valid = true;
    for (const [file, stamp] of cachedPages.stamps) {
      if (pageStamp(file) !== stamp) { valid = false; break; }
    }
    if (valid) {
      for (const file of cachedPages.inputs) pageInputs.add(file);
      return cachedPages.pages;
    }
  }
  const collected = new Set<string>();
  const pages: Record<string, string> = {};
  const names = Object.keys(BROWSER_PAGES) as BrowserPageName[];
  const built = await Promise.all(names.map((name) => buildBrowserPage(browserPageFile(name), collected)));
  for (let i = 0; i < names.length; i++) pages[names[i]!] = built[i]!;
  const stamps = new Map<string, string>();
  for (const file of collected) {
    stamps.set(file, pageStamp(file));
    pageInputs.add(file);
  }
  cachedPages = { pages, inputs: [...collected], stamps };
  return pages;
}

const realpathCache = new Map<string, string>();
const cachedRealpath = (p: string): string => {
  let real = realpathCache.get(p);
  if (real === undefined) {
    real = realpathSync(p);
    realpathCache.set(p, real);
  }
  return real;
};

/**
 * The host as one Bun bundle (host-bundle-build.ts). `pageInputs` collects the browser pages'
 * sources, `externals` the native addons and React. Every inlined file keeps its own
 * `import.meta` and `__dirname`, and no `import.meta` is left, since CJS bytecode refuses it.
 */
export async function hostBundlePlugin(externals: Set<string>, pageInputs: Set<string>): Promise<BunPlugin> {
  const pages = await loadBrowserPages(pageInputs);
  const workspaceMap = getWorkspaceMap(REPO_ROOT);
  const pkgCache = new Map<string, { path: string; external?: boolean } | null>();
  return {
    name: "stella-rune-host-bundle",
    setup(build) {
      build.onLoad({ filter: /[\\/]browser-pages\.ts$/ }, (args) => {
        if (path.resolve(args.path) !== BROWSER_PAGES_MODULE) return undefined;
        return {
          contents: `const TEXT = ${JSON.stringify(pages)};\nexport const BROWSER_PAGES = ${JSON.stringify(BROWSER_PAGES)};\nexport const browserPage = async (name) => TEXT[name];\n`,
          loader: "js",
        };
      });
      build.onResolve({ filter: /^zod$/ }, () => ({ path: "zod", namespace: "rune-lazy-zod" }));
      build.onLoad({ filter: /.*/, namespace: "rune-lazy-zod" }, () => ({ contents: LAZY_ZOD_SOURCE, loader: "js" }));
      build.onResolve({ filter: ZOD_LOCALE }, (args) => ({ path: args.path, external: true }));
      build.onLoad({ filter: ZOD_LOCALES }, (args) => ({ contents: lazyZodLocales(args.path), loader: "js" }));
      build.onLoad({ filter: SUCRASE_LOADER }, () => ({ contents: LAZY_SUCRASE_SOURCE, loader: "js" }));
      build.onResolve({ filter: WORKSPACE_SPECIFIER }, (args) => {
        const resolved = resolveWorkspaceIn(workspaceMap, args.path);
        return resolved ? { path: resolved } : undefined;
      });
      build.onResolve({ filter: /^[^./]/ }, (args) => {
        if (/^(bun|node):/.test(args.path) || !args.importer) return undefined;
        const dir = path.dirname(args.importer);
        const key = `${dir}\0${args.path}`;
        const hit = pkgCache.get(key);
        if (hit !== undefined) return hit ?? undefined;
        const resolved = resolvePackage(args.path, dir);
        if (!resolved || !path.isAbsolute(resolved)) {
          pkgCache.set(key, null);
          return undefined;
        }
        const real = cachedRealpath(resolved);
        if (!/[\\/]node_modules[\\/]/.test(real)) {
          pkgCache.set(key, null);
          return undefined;
        }
        if (!/\.node$/.test(real) && !SHARED_WITH_UI.test(args.path)) {
          const out = { path: real };
          pkgCache.set(key, out);
          return out;
        }
        externals.add(real);
        // By name: it resolves from the bundle's folder to the app's node_modules, wherever that is.
        const out = { path: args.path, external: true };
        pkgCache.set(key, out);
        return out;
      });
      build.onLoad({ filter: /\.([cm]?[jt]sx?)$/ }, (args) => {
        const file = args.path;
        let source = readFileSync(file, "utf8");
        if (!MODULE_PATHS.test(source)) return undefined;
        source = relocateModulePaths(source, file, REPO_ROOT, AT_APP, { wrapImportMeta: true });
        return { contents: source, loader: LOADERS[path.extname(file)] ?? "js" };
      });
    },
  };
}

/**
 * Plugin for building the reloadable Host+Main generation (`host/services/host-runtime.ts`).
 * Externalizes all immutable Kernel modules as canonical `@stella-kernel/<rel>` IDs (so both
 * source boots and bytecode `.cache/host/app.js` boots share the exact live Kernel singletons),
 * externalizes React and `.node` native addons, and inlines all reloadable `host/`, `main/`,
 * `@stella/*` workspace packages, and pure-JS npm dependencies.
 */
export async function hostRuntimeBundlePlugin(options: {
  externals: Set<string>;
  pageInputs: Set<string>;
  lazyHostChunks?: boolean;
  repoRoot?: string;
}): Promise<BunPlugin> {
  const root = options.repoRoot ?? REPO_ROOT;
  const atApp = atAppRoot(root);
  const lazyChunks = options.lazyHostChunks ?? false;
  const pages = await loadBrowserPages(options.pageInputs);
  const storeHoist = path.join(root, "node_modules", ".bun");
  const resolvePkg = (specifier: string, from: string): string | undefined => {
    for (const dir of [from, storeHoist]) {
      try {
        return Bun.resolveSync(specifier, dir);
      } catch {}
    }
    return undefined;
  };
  // Stamp-checked workspace manifest cache so subpath edits in packages/*/package.json are always picked up on warm children.
  const workspaceMap = getWorkspaceMap(root);
  const resolveWs = (specifier: string): string | undefined => resolveWorkspaceIn(workspaceMap, specifier);

  const runeRootPrefix = path.join(root, "packages", "desktop-rune") + path.sep;
  const relKernelCache = new Map<string, string | null>();
  const pkgCache = new Map<string, { path: string; external?: boolean } | null>();

  return {
    name: "stella-rune-host-runtime-bundle",
    setup(build) {
      build.onLoad({ filter: /[\\/]browser-pages\.ts$/ }, (args) => {
        if (path.resolve(args.path) !== BROWSER_PAGES_MODULE) return undefined;
        return {
          contents: `const TEXT = ${JSON.stringify(pages)};\nexport const BROWSER_PAGES = ${JSON.stringify(BROWSER_PAGES)};\nexport const browserPage = async (name) => TEXT[name];\n`,
          loader: "js",
        };
      });

      if (lazyChunks) {
        build.onResolve({ filter: /^zod$/ }, () => ({ path: "zod", namespace: "rune-lazy-zod" }));
        build.onLoad({ filter: /.*/, namespace: "rune-lazy-zod" }, () => ({ contents: LAZY_ZOD_SOURCE, loader: "js" }));
        build.onLoad({ filter: SUCRASE_LOADER }, () => ({ contents: LAZY_SUCRASE_SOURCE, loader: "js" }));
      }
      build.onResolve({ filter: ZOD_LOCALE }, (args) => ({ path: args.path, external: true }));
      build.onLoad({ filter: ZOD_LOCALES }, (args) => ({ contents: lazyZodLocales(args.path), loader: "js" }));

      // Externalize any relative import that resolves to an immutable Kernel module!
      // Only files inside `packages/desktop-rune/` (outside node_modules) can relative-import a Kernel module.
      build.onResolve({ filter: /^\./ }, (args) => {
        if (!args.importer) return undefined;
        if (!args.importer.startsWith(runeRootPrefix) || args.importer.includes(`${path.sep}node_modules${path.sep}`)) return undefined;
        const dir = path.dirname(args.importer);
        const key = `${dir}\0${args.path}`;
        const hit = relKernelCache.get(key);
        if (hit !== undefined) return hit ? { path: hit, external: true } : undefined;
        let resolved: string;
        try {
          resolved = Bun.resolveSync(args.path, dir);
        } catch {
          relKernelCache.set(key, null);
          return undefined;
        }
        const kernelId = kernelModuleIdForAbsolute(resolved, root);
        relKernelCache.set(key, kernelId);
        if (kernelId) return { path: kernelId, external: true };
        return undefined;
      });

      build.onResolve({ filter: WORKSPACE_SPECIFIER }, (args) => {
        const resolved = resolveWs(args.path);
        if (!resolved) return undefined;
        const kernelId = kernelModuleIdForAbsolute(resolved, root);
        if (kernelId) return { path: kernelId, external: true };
        return { path: resolved };
      });

      build.onResolve({ filter: /^[^./]/ }, (args) => {
        if (/^(bun|node):/.test(args.path) || args.path.startsWith("@stella-kernel/") || !args.importer) return undefined;
        const dir = path.dirname(args.importer);
        const key = `${dir}\0${args.path}`;
        const hit = pkgCache.get(key);
        if (hit !== undefined) return hit ?? undefined;
        const resolved = resolvePkg(args.path, dir);
        if (!resolved || !path.isAbsolute(resolved)) {
          pkgCache.set(key, null);
          return undefined;
        }
        const real = cachedRealpath(resolved);
        if (!/[\\/]node_modules[\\/]/.test(real)) {
          pkgCache.set(key, null);
          return undefined;
        }
        if (!/\.node$/.test(real) && !SHARED_WITH_UI.test(args.path)) {
          const out = { path: real };
          pkgCache.set(key, out);
          return out;
        }
        options.externals.add(real);
        const out = { path: args.path, external: true };
        pkgCache.set(key, out);
        return out;
      });

      build.onLoad({ filter: /\.([cm]?[jt]sx?)$/ }, (args) => {
        const file = args.path;
        let source = readFileSync(file, "utf8");
        if (!MODULE_PATHS.test(source)) return undefined;
        source = relocateModulePaths(source, file, root, atApp, { wrapImportMeta: true });
        return { contents: source, loader: LOADERS[path.extname(file)] ?? "js" };
      });
    },
  };
}
