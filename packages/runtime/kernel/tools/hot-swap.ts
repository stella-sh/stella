import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";

const SOURCE_EXT = /\.(?:[cm]?[jt]sx?)$/;
const QUERY = "stella-hot";
const OPT_OUT = "@stella-no-hot-swap";

export type ToolHotSwapPlan =
  | { readonly swappable: true; readonly root: string; readonly reload: readonly string[] }
  | { readonly swappable: false; readonly reason: string };

type Graph = {
  readonly imports: Map<string, Set<string>>;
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

export const isExtensionSource = (relPath: string) =>
  toPosix(relPath).startsWith("packages/runtime/extensions/");

export const toolCatalogRoot = (appRoot: string) =>
  path.join(appRoot, "packages", "runtime", "kernel", "tools", "defs", "index.ts");

const workerEntry = (appRoot: string) =>
  path.join(appRoot, "packages", "runtime", "worker", "entry.ts");

export const workerKeepsModulesAtPaths = (): boolean =>
  !(globalThis as { __stellaRuntimeBytecode?: unknown }).__stellaRuntimeBytecode;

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

const generations = new Map<number, ReadonlySet<string>>();
let generation = 0;
let pluginInstalled = false;

const specifierUrl = (file: string, gen: number) =>
  `${toPosix(file)}?${QUERY}=${gen}`;

const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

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

export const loadToolCatalogGeneration = async <T>(
  plan: Extract<ToolHotSwapPlan, { swappable: true }>,
): Promise<{ generation: number; catalog: T }> => {
  installPlugin();
  const gen = ++generation;
  generations.set(gen, new Set(plan.reload));
  const catalog = (await import(/* @vite-ignore */ specifierUrl(plan.root, gen))) as T;
  return { generation: gen, catalog };
};
