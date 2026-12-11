import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";

/**
 * Live edits to built-in tools, without restarting the worker.
 *
 * The tool catalog (`defs/index.ts`) is built once by the tool host. When an
 * update changes files under it, the changed files and every module between
 * them and the catalog load again as new instances, and the host rebuilds its
 * built-in tools from the new catalog. Everything else (SQLite, the Effect
 * runtimes, shells, the `code` kernels, running tasks) is the same live
 * instance: the reloaded modules import it as before.
 *
 * How: each reload is one generation, `?stella-hot=<n>`. A loader plugin
 * serves a reloaded file's own source with its imports of other reloaded
 * files pointed at their `?stella-hot=<n>` copies; every other import keeps
 * resolving to the module already loaded at that path. This is the same in a
 * source worker and in an AOT worker built in place with every module as an
 * entry point (disk code links to the compiled instances there). A bytecode
 * bundle keeps no modules at their paths, so it never swaps.
 *
 * A change swaps only when every module it reloads is used by the catalog
 * alone: if anything outside the catalog imports one of them, that importer
 * would keep the old instance, so the worker restarts instead.
 */

const SOURCE_EXT = /\.(?:[cm]?[jt]sx?)$/;
const QUERY = "stella-hot";
/** A file can opt out (module state that must not reset): it always restarts. */
const OPT_OUT = "@stella-no-hot-swap";

export type ToolHotSwapPlan =
  | { readonly swappable: true; readonly root: string; readonly reload: readonly string[] }
  | { readonly swappable: false; readonly reason: string };

type Graph = {
  /** module → modules it imports (absolute paths under the app root) */
  readonly imports: Map<string, Set<string>>;
  /** module → modules that import it */
  readonly importers: Map<string, Set<string>>;
};

const loaderFor = (file: string): "ts" | "tsx" | "js" | "jsx" => {
  if (file.endsWith(".tsx")) return "tsx";
  if (file.endsWith(".jsx")) return "jsx";
  return /\.[cm]?ts$/.test(file) ? "ts" : "js";
};

const toPosix = (value: string) => value.split(path.sep).join("/");

const transpilers = new Map<string, Bun.Transpiler>();
const transpilerFor = (file: string): Bun.Transpiler => {
  const loader = loaderFor(file);
  let transpiler = transpilers.get(loader);
  if (!transpiler) {
    transpiler = new Bun.Transpiler({ loader });
    transpilers.set(loader, transpiler);
  }
  return transpiler;
};

type Scanned = { readonly key: string; readonly specs: readonly string[] };
const scanCache = new Map<string, Scanned>();

/** Import specifiers of a file (static, re-exports and dynamic with a literal). */
const scanSpecs = (file: string): readonly string[] => {
  let key: string;
  try {
    const stat = statSync(file);
    key = `${stat.size}:${stat.mtimeMs}`;
  } catch {
    return [];
  }
  const cached = scanCache.get(file);
  if (cached?.key === key) return cached.specs;
  let specs: string[] = [];
  try {
    specs = transpilerFor(file)
      .scanImports(readFileSync(file, "utf8"))
      .map((entry) => entry.path);
  } catch {
    specs = [];
  }
  scanCache.set(file, { key, specs });
  return specs;
};

const resolveFrom = (spec: string, file: string): string | null => {
  try {
    return path.resolve(Bun.resolveSync(spec, path.dirname(file)));
  } catch {
    return null;
  }
};

const isAppSource = (file: string, appRoot: string) =>
  file.startsWith(appRoot + path.sep) &&
  !file.split(path.sep).includes("node_modules") &&
  SOURCE_EXT.test(file);

/** The worker's static module graph among the app's own files, from disk now. */
const buildGraph = (entry: string, appRoot: string): Graph => {
  const imports = new Map<string, Set<string>>();
  const importers = new Map<string, Set<string>>();
  const queue = [entry];
  while (queue.length > 0) {
    const file = queue.pop()!;
    if (imports.has(file)) continue;
    const out = new Set<string>();
    imports.set(file, out);
    for (const spec of scanSpecs(file)) {
      const target = resolveFrom(spec, file);
      if (!target || !isAppSource(target, appRoot)) continue;
      out.add(target);
      let into = importers.get(target);
      if (!into) importers.set(target, (into = new Set()));
      into.add(file);
      if (!imports.has(target)) queue.push(target);
    }
  }
  return { imports, importers };
};

/** A file of the runtime's extensions folder (loaded from disk and reloaded by its watcher). */
export const isExtensionSource = (relPath: string) =>
  toPosix(relPath).startsWith("packages/runtime/extensions/");

export const toolCatalogRoot = (appRoot: string) =>
  path.join(appRoot, "packages", "runtime", "kernel", "tools", "defs", "index.ts");

const workerEntry = (appRoot: string) =>
  path.join(appRoot, "packages", "runtime", "worker", "entry.ts");

/** Whether this worker keeps its modules at their paths (source or in-place AOT). */
export const workerKeepsModulesAtPaths = (): boolean =>
  !(globalThis as { __stellaRuntimeBytecode?: unknown }).__stellaRuntimeBytecode;

/**
 * Which modules to reload for these changed files (paths relative to the app
 * root, as git reports them), or why the worker has to restart instead.
 */
export const planToolHotSwap = (
  appRootInput: string,
  changedPaths: readonly string[],
): ToolHotSwapPlan => {
  if (!workerKeepsModulesAtPaths()) {
    return { swappable: false, reason: "this worker runs a bytecode bundle" };
  }
  if (typeof Bun === "undefined" || typeof Bun.plugin !== "function") {
    return { swappable: false, reason: "this worker has no module loader plugins" };
  }
  const appRoot = path.resolve(appRootInput);
  const root = toolCatalogRoot(appRoot);
  if (changedPaths.length === 0) return { swappable: false, reason: "nothing changed" };
  const graph = buildGraph(workerEntry(appRoot), appRoot);
  const catalog = new Set<string>();
  {
    const queue = [root];
    while (queue.length > 0) {
      const file = queue.pop()!;
      if (catalog.has(file)) continue;
      catalog.add(file);
      for (const next of graph.imports.get(file) ?? []) queue.push(next);
    }
  }
  const reload = new Set<string>();
  const queue: string[] = [];
  for (const rel of changedPaths) {
    const file = path.resolve(appRoot, rel);
    if (!SOURCE_EXT.test(file)) return { swappable: false, reason: `${rel} is not a module` };
    if (!existsSync(file)) return { swappable: false, reason: `${rel} was removed` };
    if (!graph.imports.has(file)) {
      return { swappable: false, reason: `${rel} is not part of the running worker` };
    }
    if (!catalog.has(file)) return { swappable: false, reason: `${rel} is outside the tool catalog` };
    queue.push(file);
  }
  while (queue.length > 0) {
    const file = queue.pop()!;
    if (reload.has(file)) continue;
    reload.add(file);
    if (file === root) continue;
    for (const importer of graph.importers.get(file) ?? []) {
      if (!catalog.has(importer)) {
        return {
          swappable: false,
          reason: `${toPosix(path.relative(appRoot, file))} is also used by ${toPosix(path.relative(appRoot, importer))}`,
        };
      }
      queue.push(importer);
    }
  }
  if (!reload.has(root)) return { swappable: false, reason: "the change does not reach the tool catalog" };
  for (const file of reload) {
    try {
      if (readFileSync(file, "utf8").includes(OPT_OUT)) {
        return { swappable: false, reason: `${toPosix(path.relative(appRoot, file))} opts out of live swaps` };
      }
    } catch {
      return { swappable: false, reason: `${toPosix(path.relative(appRoot, file))} is unreadable` };
    }
  }
  return { swappable: true, root, reload: [...reload] };
};

// One loader plugin for the process; each generation registers what it reloads.
const generations = new Map<number, ReadonlySet<string>>();
let generation = 0;
let pluginInstalled = false;

const specifierUrl = (file: string, gen: number) =>
  `${toPosix(file)}?${QUERY}=${gen}`;

const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** A reloaded file's source, with its imports of other reloaded files moved to this generation. */
const rewriteSource = (file: string, gen: number, members: ReadonlySet<string>): string => {
  let source = readFileSync(file, "utf8");
  for (const spec of new Set(scanSpecs(file))) {
    const target = resolveFrom(spec, file);
    if (!target || !members.has(target)) continue;
    const quoted = new RegExp(
      `(\\bfrom\\s*|\\bimport\\s*\\(\\s*|\\bimport\\s+)(["'])${escapeRegExp(spec)}\\2`,
      "g",
    );
    source = source.replace(quoted, (_m, lead: string) => `${lead}${JSON.stringify(specifierUrl(target, gen))}`);
  }
  return source;
};

const installPlugin = () => {
  if (pluginInstalled) return;
  pluginInstalled = true;
  Bun.plugin({
    name: "stella-tool-hot-swap",
    setup(build) {
      build.onLoad({ filter: new RegExp(`[?&]${QUERY}=\\d+`) }, (args) => {
        const match = new RegExp(`^(.*?)\\?(?:.*&)?${QUERY}=(\\d+)`).exec(args.path);
        const file = path.resolve(match?.[1] ?? args.path);
        const gen = Number(match?.[2] ?? Number.NaN);
        const members = generations.get(gen);
        if (!members) return { contents: readFileSync(file, "utf8"), loader: loaderFor(file) };
        return { contents: rewriteSource(file, gen, members), loader: loaderFor(file) };
      });
    },
  });
};

/** Loads a new instance of the catalog and of every module the plan reloads. */
export const loadToolCatalogGeneration = async <T>(
  plan: Extract<ToolHotSwapPlan, { swappable: true }>,
): Promise<{ generation: number; catalog: T }> => {
  installPlugin();
  const gen = ++generation;
  generations.set(gen, new Set(plan.reload));
  // The generation stays registered: lazy imports inside reloaded modules
  // still resolve to their own generation later.
  const catalog = (await import(/* @vite-ignore */ specifierUrl(plan.root, gen))) as T;
  return { generation: gen, catalog };
};
