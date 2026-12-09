import { readFileSync, statSync } from "node:fs";
import path from "node:path";
import type { ModulesBuild } from "./ui-modules-format";
import { envExpression, REPO_ROOT, UI_SRC } from "../vite-compat";
import { uiBuildMode } from "./ui-mode";
import { KERNEL_MODULE_REL_PATHS } from "../kernel/kernel-files";
import { detectTargetHandoverSchema, REQUIRED_HOST_RUNTIME_EXPORTS } from "../kernel/handover";

type Linker = {
  load(build: ModulesBuild): Linker;
  entry(): Record<string, unknown>;
  require(id: string): unknown;
  have(): Record<string, string>;
};
type LinkerOptions = { label: string; host(spec: string): unknown; factoryArgs?: unknown[] };
type Transpile = { buildAsync(pipeline: string, config: string, request: string): Promise<string>; build(pipeline: string, config: string, request: string): string; dispose(pipeline: string): void; target?(): string; quarantine?(pipeline: string): boolean };
type HermesGlobals = {
  __stellaNative?: { transpile?: Transpile; core?: { loadUnit?(key: string | null, url: string, code: string | null): unknown; hasUnit?(key: string): boolean } };
  __stellaLinker?: { createLinker(options: LinkerOptions): Linker };
  __stellaBuiltins?: Record<string, unknown>;
  __stellaCreateRequire?: (from: string) => HostRequire;
  __stellaKernelModule?: (spec: string) => unknown;
};
export type HostRequire = ((id: string) => any) & { cache: Record<string, { exports: unknown } | undefined>; resolve(id: string): string };

const g = globalThis as HermesGlobals;

/** Gives every engine worker VM the shims the kernel booted with: the linker plus the shims' module graph, evaluated before the worker's entry. */
export function installWorkerBoot(): void {
  const scope = globalThis as {
    __stellaWorkerBootBuild?: string | null;
    __stellaWorkerEntryBuild?: (file: string) => Promise<string>;
    __stellaNative?: { worker?: { setBoot?(source: string | null): void } };
  };
  const build = scope.__stellaWorkerBootBuild;
  delete scope.__stellaWorkerBootBuild;
  const setBoot = scope.__stellaNative?.worker?.setBoot;
  if (!build || !setBoot) return;
  const linker = readFileSync(path.join(REPO_ROOT, "packages/hermes-host/boot/linker.js"), "utf8");
  setBoot(`${linker}\n__stellaLinker.bootKernel(${JSON.stringify(build)});\n`);
  scope.__stellaWorkerEntryBuild = buildWorkerEntry;
}

/** A worker entry file and its imports as one module build for a worker VM: packages are bundled in, as the worker has no kernel to share them with. */
async function buildWorkerEntry(file: string): Promise<string> {
  const pipeline = `worker:${file}`;
  try {
    return await transpiler().buildAsync(pipeline, JSON.stringify({ ...hostGraphConfig(file), external: [] }), JSON.stringify({ have: {}, deps: null, omitCached: unitsByKey() }));
  } finally {
    transpiler().dispose(pipeline);
  }
}

/** True when this host runs inside the engine's JS VM rather than as a Bun process. */
export const inEngineVm = (): boolean => typeof g.__stellaLinker?.createLinker === "function" && typeof g.__stellaBuiltins === "object";

const packages: Record<string, unknown> = {};
/** Packages the kernel loaded that other module graphs (UI, host runtime) share by bare specifier. */
export function sharePackages(table: Record<string, unknown>): void {
  Object.assign(packages, table);
}

const builtin = (spec: string): unknown => {
  const table = g.__stellaBuiltins!;
  return table[spec] ?? table[`node:${spec}`];
};

const notFound = (spec: string, from: string) =>
  Object.assign(new Error(`Cannot find module '${spec}' from '${from}'`), { code: "MODULE_NOT_FOUND" });

const fileModules = new Map<string, unknown>();
const TYPESCRIPT = /\.(m|c)?tsx?$/;
function requireFile(file: string): unknown {
  if (TYPESCRIPT.test(file)) return requireTypeScript(file);
  if (fileModules.has(file)) return fileModules.get(file);
  if (file.endsWith(".json")) {
    const value = JSON.parse(readFileSync(file, "utf8"));
    fileModules.set(file, value);
    return value;
  }
  const stat = statSync(file);
  const code = readFileSync(file, "utf8");
  const key = `file:${file}:${stat.mtimeMs}:${stat.size}`;
  const wrapped = `(function (exports, require, module, __filename, __dirname) {${code}\n})`;
  const loadUnit = g.__stellaNative?.core?.loadUnit;
  const factory = (loadUnit ? loadUnit(key, file, wrapped) : (0, eval)(`${wrapped}\n//# sourceURL=${file}`)) as (...args: unknown[]) => void;
  const module = { exports: {} as unknown };
  fileModules.set(file, module.exports);
  factory.call(module.exports, module.exports, createHostRequire(file), module, file, path.dirname(file));
  fileModules.set(file, module.exports);
  return module.exports;
}

export function resolveHostModule(spec: string, from: string): unknown {
  const fromBuiltins = builtin(spec);
  if (fromBuiltins !== undefined) return fromBuiltins;
  if (spec in packages) return packages[spec];
  if (path.isAbsolute(spec)) return requireFile(spec);
  if (spec.startsWith("./") || spec.startsWith("../")) return requireFile(path.resolve(path.dirname(from), spec));
  throw notFound(spec, from);
}

export function createHostRequire(from: string): HostRequire {
  const cache: HostRequire["cache"] = {};
  const require = ((id: string) => {
    const hit = cache[id];
    if (hit) return hit.exports;
    return resolveHostModule(id, from);
  }) as HostRequire;
  require.cache = cache;
  require.resolve = (id: string) => (id.startsWith("./") || id.startsWith("../") ? path.resolve(path.dirname(from), id) : id);
  return require;
}

export function transpiler(): Transpile {
  const t = g.__stellaNative?.transpile;
  if (!t) throw new Error("this engine has no module pipeline (__stellaNative.transpile)");
  return t;
}

export function createLinker(options: LinkerOptions): Linker {
  return g.__stellaLinker!.createLinker(options);
}

/** Whether this VM loads units from the engine's bytecode cache, so builds for it can leave cached units' code out. */
const unitsByKey = (): boolean => typeof g.__stellaNative?.core?.hasUnit === "function";

export type GraphConfig = {
  root: string;
  entry: string;
  uiSrc: string;
  external: string[];
  hostFiles?: Record<string, string>;
  mode: "development" | "production";
  envExpr: string;
  lazyProse: Record<string, string[]>;
  target: string;
  factoryParams?: string[];
};

/** The language level the engine's VM needs (`hermes` lowers async; `esnext` for JSC). */
export const graphTarget = (): string => transpiler().target?.() ?? "hermes";

/** Builds one module graph with the engine's oxc pipeline; `pipeline` names the incremental state it reuses. */
export async function buildGraph(
  pipeline: string,
  config: GraphConfig,
  request: { have: Record<string, string>; deps: string | null; syncToken?: string | null; omitCached?: boolean } = { have: {}, deps: null },
): Promise<ModulesBuild> {
  const t = transpiler();
  const reply = await t.buildAsync(pipeline, JSON.stringify(config), JSON.stringify(request));
  try {
    return JSON.parse(reply) as ModulesBuild;
  } catch (error) {
    if (!t.quarantine?.(pipeline)) throw error;
    return JSON.parse(await t.buildAsync(pipeline, JSON.stringify(config), JSON.stringify(request))) as ModulesBuild;
  }
}

/** Installs `createRequire` and non-literal `import()` for code running in the engine's VM. */
export function installHostModuleLoader(importFile: (file: string) => Promise<unknown>): void {
  g.__stellaCreateRequire = createHostRequire;
  const setDynamicImport = (g as { __stellaSetDynamicImport?: (fn: (spec: string) => unknown) => void }).__stellaSetDynamicImport;
  setDynamicImport?.((spec: string) => {
    const known = builtin(spec) ?? packages[spec];
    if (known !== undefined) return moduleNamespace(known);
    const file = spec.startsWith("file://") ? filePathOf(spec) : spec;
    if (!path.isAbsolute(file)) throw notFound(spec, "import()");
    return /\.(m?[jt]sx?|cts|mts)$/.test(file) && !/\.(c?js|json)$/.test(file) ? importFile(file) : moduleNamespace(requireFile(file));
  });
}

/** What `import()` resolves to for a CommonJS or JSON value: its namespace, with the value as `default`. */
function moduleNamespace(value: unknown): unknown {
  if (value !== null && typeof value === "object" && (value as { __esModule?: unknown }).__esModule) return value;
  const named = value !== null && (typeof value === "object" || typeof value === "function") && !Array.isArray(value) ? { ...(value as object) } : {};
  return { ...named, default: value };
}

function filePathOf(url: string): string {
  const pathname = decodeURIComponent(new URL(url).pathname);
  return /^\/[A-Za-z]:\//.test(pathname) ? pathname.slice(1) : pathname;
}
const PINNED_PACKAGES = ["react", "react-dom", "react-reconciler", "scheduler"];

/** The oxc config for a host graph: Stella's TypeScript as module factories for the engine's VM. */
export function hostGraphConfig(entry: string, hostFiles?: Record<string, string>): GraphConfig {
  return {
    root: REPO_ROOT,
    entry,
    uiSrc: UI_SRC,
    external: PINNED_PACKAGES.flatMap((name) => [name, `${name}/*`]),
    hostFiles,
    mode: uiBuildMode(),
    envExpr: envExpression(),
    lazyProse: {},
    target: graphTarget(),
  };
}

const kernelHostFiles = (): Record<string, string> => {
  const rune = path.join(REPO_ROOT, "packages", "desktop-rune");
  const files: Record<string, string> = {};
  for (const rel of KERNEL_MODULE_REL_PATHS) files[path.join(rune, rel)] = `@stella-kernel/${rel.replace(/\.(tsx?|mjs|cjs|js)$/, "")}`;
  return files;
};

const HOST_GENERATION_PARAMS = ["setTimeout", "setInterval", "clearTimeout", "clearInterval", "process"];

export type HostRuntimeGraph = { build: ModulesBuild; handoverSchema: number; buildMs: number; inputsCount: number };

/** Builds the reloadable host runtime (host/services/host-runtime.ts and main/) against the kernel already loaded. */
export async function buildHostRuntimeGraph(entry: string): Promise<HostRuntimeGraph> {
  const started = performance.now();
  const build = await buildGraph("host-runtime", { ...hostGraphConfig(entry, kernelHostFiles()), factoryParams: HOST_GENERATION_PARAMS }, { have: {}, deps: null, omitCached: unitsByKey() });
  const exported = new Set(build.exports?.[entry] ?? []);
  const missing = REQUIRED_HOST_RUNTIME_EXPORTS.filter((name) => !exported.has(name));
  if (missing.length > 0) throw new Error(`Candidate host-runtime is missing required exports: ${missing.join(", ")}`);
  return { build, handoverSchema: detectTargetHandoverSchema(REPO_ROOT, entry), buildMs: Math.round(performance.now() - started), inputsCount: build.inputs.length };
}

/** Links one host-runtime generation; its modules see that generation's timers and process. */
export function linkHostRuntime(
  build: ModulesBuild,
  generation: number,
  scoped: { setTimeout: unknown; setInterval: unknown; clearTimeout: unknown; clearInterval: unknown; scopedProcess: unknown },
  kernelModule: (spec: string) => unknown,
): Record<string, unknown> {
  const linker = createLinker({
    label: `host-runtime-${generation}`,
    host: (spec) => kernelModule(spec) ?? resolveHostModule(spec, build.entry),
    factoryArgs: [scoped.setTimeout, scoped.setInterval, scoped.clearTimeout, scoped.clearInterval, scoped.scopedProcess],
  });
  return linker.load(build).entry();
}

/** A TypeScript file required at run time (lazy prose contracts, `createRequire`): built on the calling thread, evaluated again only once it changes. */
function requireTypeScript(file: string): unknown {
  const stat = statSync(file);
  const key = `${file}:${stat.mtimeMs}:${stat.size}`;
  if (fileModules.has(key)) return fileModules.get(key);
  const pipeline = `require:${file}`;
  const build = JSON.parse(transpiler().build(pipeline, JSON.stringify(hostGraphConfig(file, kernelHostFiles())), JSON.stringify({ have: {}, deps: null, omitCached: unitsByKey() }))) as ModulesBuild;
  transpiler().dispose(pipeline);
  const kernel = g.__stellaKernelModule;
  const exports = createLinker({ label: path.basename(file), host: (spec) => kernel?.(spec) ?? resolveHostModule(spec, file) }).load(build).entry();
  fileModules.set(key, exports);
  return exports;
}

/** Loads a TypeScript file (and what it imports that isn't loaded yet) for a non-literal `import()`. */
export async function importTypeScript(file: string): Promise<unknown> {
  const build = await buildGraph(`import:${file}`, hostGraphConfig(file, kernelHostFiles()), { have: {}, deps: null, omitCached: unitsByKey() });
  transpiler().dispose(`import:${file}`);
  const kernel = g.__stellaKernelModule;
  return createLinker({ label: path.basename(file), host: (spec) => kernel?.(spec) ?? resolveHostModule(spec, file) }).load(build).entry();
}