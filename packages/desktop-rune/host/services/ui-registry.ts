import type * as ReactNS from "react";
import path from "node:path";
import { evaluateInScope, mapFileLines, resolveOwnersNow, type UiScope } from "./ui-scope";
import { declaredExports, DEPS_KEY, type DepsInfo, type ModuleNode } from "./ui-modules-format";
import { Ready } from "./ui-ready";

type React = typeof ReactNS;
type Factory = (exports: object, require: Require, module: { exports: any }, filename: string, dirname: string) => void;
type Require = ((id: string) => unknown) & { dynamic(id: string): PromiseLike<unknown>; component(value: unknown, name: string): unknown };
export type ModuleCode = string | Factory;
/** A module's hook calls, whole and per top-level declaration (`engine/transpile/src/hooks.rs`). */
export type ModuleHooks = { all: string; decls: Array<[string, string]> };
/** Code that lives only as bytecode in the engine's cache, loaded by the module's key. */
const CACHED: unique symbol = Symbol("cached unit");
type Code = ModuleCode | typeof CACHED;
const NO_HOOKS: ModuleHooks = { all: "", decls: [] };
export type RegistryBuild = {
  root?: string;
  packages?: string;
  entry: string;
  graph: { [file: string]: ModuleNode };
  delta?: boolean;
  edgesChanged?: boolean;
  removed?: string[];
  code: { [file: string]: ModuleCode };
  names: { [file: string]: string[] };
  exports?: { [file: string]: string[] };
  /** Modules whose top level only defines bindings: they evaluate on the first read of an export. */
  pure?: string[];
  hooks?: { [file: string]: ModuleHooks };
  helpers?: { hashes: { [name: string]: string }; code?: ModuleCode };
  deps: DepsInfo & { code?: ModuleCode; chunks?: Record<string, ModuleCode> };
};

type Instance = {
  gen: number;
  module: { exports: any };
  scope: UiScope | null;
  code: Code;
  hookInfo: ModuleHooks | undefined;
  hooks?: string;
  names: Set<string>;
  keys: string;
  require: Require;
  locals: Map<string, unknown>;
};

type Entry = {
  file: string;
  hash: string;
  imports: string[];
  code: Code | null;
  hookInfo: ModuleHooks | undefined;
  names: string[];
  exports: string[] | null;
  /** Its top level only defines bindings (the transform's `pure`), so it evaluates on the first read of an export. */
  pure: boolean;
  instance: Instance | null;
  pending: boolean;
  facade: { [key: string]: unknown };
  families: Map<string, Family>;
  plain: Map<string, unknown>;
  cjs: boolean;
};

type Family = {
  id: string;
  current: any;
  epoch: number;
  standIn: any;
  kind: "function" | "memo" | "forwardRef";
  version: number;
  listeners: Set<() => void>;
  subscribe: (listener: () => void) => () => void;
  getVersion: () => number;
};

export type SwapResult = { kind: "boot" | "refresh" | "remount"; evaluated: number; changed: number; reason?: string };

const MEMO = Symbol.for("react.memo");
const FORWARD_REF = Symbol.for("react.forward_ref");
const HOOK_CALL = /\buse[A-Z][\w$]*\s*\(/g;
const DEPS_HOOKS = ["useEffect", "useLayoutEffect", "useInsertionEffect", "useMemo", "useCallback"] as const;

export type UiRegistryOptions = {
  appRoot?: string;
  hostRequire: NodeRequire;
  globals?: () => { [name: string]: unknown };
  nextGeneration: () => number;
  lazy?: (file: string) => { code: { [file: string]: ModuleCode }; names: { [file: string]: string[] } } | null;
  onRender?: (component: string, ms: number) => void;
};

type UnitCache = {
  loadUnit?: (key: string | null, url: string, code: string | null) => unknown;
  hasUnit?: (key: string) => boolean;
  warmUnits?: (...keyUrlCode: string[]) => Promise<number>;
  writePack?: (name: string, ...keys: string[]) => Promise<number>;
};
/** The engine's bytecode cache when the UI runs inside the engine's VM (INTERFACES.md "T2a hermes-core"). */
const unitCache = (globalThis as { __stellaNative?: { core?: UnitCache } }).__stellaNative?.core;
const loadUnit = unitCache?.loadUnit as ((key: string | null, url: string, code: string | null) => unknown) | undefined;

/** Packs cached units into one mapped file (`core.writePack`, INTERFACES.md "T2a hermes-core"), in first-use order. */
export const writeUnitPack = async (name: string, keys: string[]): Promise<number> => {
  if (!unitCache?.writePack) throw new Error("this VM has no bytecode packs");
  return unitCache.writePack(name, ...keys);
};

/** Whether UI modules can load from the engine's bytecode cache by key alone. */
export const bytecodeUnits = () => !!(loadUnit && unitCache?.hasUnit);

type Roots = { root?: string; packages?: string };
/** A module id as unit code writes it, as the build's graph and packages key it: under the root it is relative, under the root's real node_modules it is `node_modules<sep><rest>`. */
const fullId = (roots: Roots, id: string) =>
  !roots.root || id[0] === "/" || id[0] === "\\" || /^[A-Za-z]:[\\/]/.test(id) ? id : /^node_modules[\\/]/.test(id) ? (roots.packages ?? "") + id.slice(13) : roots.root + id;

export function createUiRegistry(options: UiRegistryOptions) {
  const React = options.hostRequire("react") as React;
  const internals = (React as any).__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE as { H: any } | undefined;
  const entries = new Map<string, Entry>();
  let importers = new Map<string, Set<string>>();
  let entryFile = "";
  let roots: Roots = {};
  let deps: { info: DepsInfo; exports: any; scope: UiScope | null; gen: number } | null = null;
  let helpers: { hashes: { [name: string]: string }; value: object } | null = null;
  const depValues = new Map<string, unknown>();
  let remountEpoch = 0;
  let lastWrappedRemount = 0;
  const dirtyFamilies = new Set<Family>();
  let needsFullRefresh = false;
  let postRenderFlushQueued = false;
  let rendering: Family | null = null;
  const replaced: UiScope[] = [];
  const aliveReplaced = new Map<number, number>();
  const collected = new FinalizationRegistry<number>((gen) => {
    const left = (aliveReplaced.get(gen) ?? 1) - 1;
    if (left <= 0) aliveReplaced.delete(gen);
    else aliveReplaced.set(gen, left);
  });
  const fileOwners = new Map<string, { gens: Map<string, number>; unmap: () => void }>();

  const isRendering = () => {
    const H = internals?.H;
    return H != null && H.useState !== H.useEffect;
  };
  const withEpoch = (list: unknown) => (Array.isArray(list) ? [...list, rendering ? rendering.epoch : 0] : list);
  const uiReact: any = Object.assign(Object.create(null), React);
  for (const name of DEPS_HOOKS) {
    const hook = (React as any)[name];
    uiReact[name] = (fn: unknown, list?: unknown) => hook(fn, withEpoch(list));
  }
  const useImperativeHandle = React.useImperativeHandle as any;
  uiReact.useImperativeHandle = (ref: unknown, create: unknown, list?: unknown) => useImperativeHandle(ref, create, withEpoch(list));

  const standIns = new WeakSet<object>();
  const kinds = new WeakMap<object, Family["kind"] | null>();
  const families = new Map<string, Family>();
  const resets = new Set<string>();

  const notifyFamily = (family: Family) => {
    for (const listener of family.listeners) listener();
  };

  const markDirty = (family: Family) => {
    family.version++;
    dirtyFamilies.add(family);
    if (isRendering() && !postRenderFlushQueued) {
      postRenderFlushQueued = true;
      queueMicrotask(() => {
        postRenderFlushQueued = false;
        if (dirtyFamilies.size === 0) return;
        for (const f of [...dirtyFamilies]) {
          dirtyFamilies.delete(f);
          if (f.listeners.size > 0) notifyFamily(f);
        }
      });
    }
  };

  const flushDirty = () => {
    if (needsFullRefresh) {
      needsFullRefresh = false;
      dirtyFamilies.clear();
      for (const family of families.values()) {
        if (family.listeners.size === 0) continue;
        family.version++;
        notifyFamily(family);
      }
      return;
    }
    if (dirtyFamilies.size === 0) return;
    const toNotify = [...dirtyFamilies];
    dirtyFamilies.clear();
    for (const family of toNotify) {
      if (family.listeners.size > 0) notifyFamily(family);
    }
  };

  const createFamily = (id: string, current: any, kind: Family["kind"]): Family => {
    const listeners = new Set<() => void>();
    const family: Family = {
      id,
      current,
      epoch: 0,
      standIn: null,
      kind,
      version: 0,
      listeners,
      subscribe(listener: () => void) {
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      },
      getVersion() {
        return family.version;
      },
    };
    return family;
  };

  const onRender = options.onRender;
  const callAs = (family: Family, impl: () => unknown) => {
    if (isRendering()) {
      React.useSyncExternalStore(family.subscribe, family.getVersion);
    }
    const previous = rendering;
    rendering = family;
    const start = onRender ? performance.now() : 0;
    try {
      return impl();
    } finally {
      rendering = previous;
      if (onRender) onRender(family.id, performance.now() - start);
    }
  };

  const kindOf = (value: unknown, name: string): Family["kind"] | null => {
    if (typeof value === "function") {
      if (!/^[A-Z]/.test(value.name || name)) return null;
      const proto = (value as { prototype?: object }).prototype;
      if (proto && ((proto as any).isReactComponent || Object.getOwnPropertyNames(proto).length > 1)) return null;
      // A class's prototype is read-only (and toString would keep its source text alive).
      if (Object.getOwnPropertyDescriptor(value, "prototype")?.writable === false) return null;
      return "function";
    }
    const type = (value as { $$typeof?: symbol }).$$typeof;
    if (type === MEMO) return typeof (value as { type?: unknown }).type === "function" ? "memo" : null;
    if (type === FORWARD_REF) return "forwardRef";
    return null;
  };
  const componentKind = (value: unknown, name: string): Family["kind"] | null => {
    if (value === null || (typeof value !== "function" && typeof value !== "object")) return null;
    if (standIns.has(value as object)) return null;
    let kind = kinds.get(value as object);
    if (kind === undefined) kinds.set(value as object, (kind = kindOf(value, name)));
    return kind;
  };

  const forwardStatics = (standIn: any, family: Family) => {
    const impl = family.current;
    if (typeof impl !== "function") return;
    for (const key of Object.keys(impl)) {
      if (Object.prototype.hasOwnProperty.call(standIn, key)) continue;
      Object.defineProperty(standIn, key, { get: () => family.current?.[key], enumerable: true, configurable: true });
    }
  };

  const functionStandIn = (family: Family, name: string) => {
    const standIn = function (this: unknown, props: unknown, second: unknown) {
      return callAs(family, () => family.current.call(this, props, second));
    };
    Object.defineProperty(standIn, "name", { value: name });
    standIns.add(standIn);
    return standIn;
  };

  function familyFor(id: string, value: any, inner = false): Family | null {
    const kind = inner ? (typeof value === "function" ? "function" : null) : componentKind(value, id.slice(id.lastIndexOf("#") + 1));
    if (!kind) return null;
    const existing = families.get(id);
    const identityChanged = Boolean(existing && (existing.kind !== kind || (resets.has(id) && existing.current !== value)));
    let family = identityChanged ? undefined : existing;
    resets.delete(id);
    if (identityChanged) {
      needsFullRefresh = true;
    }
    if (!family) {
      family = createFamily(id, value, kind);
      if (kind === "function") {
        family.standIn = functionStandIn(family, value.name || id.slice(id.lastIndexOf("#") + 1));
        forwardStatics(family.standIn, family);
      } else if (kind === "memo") {
        const inner = familyFor(`${id}.type`, value.type, true)!;
        value.type = inner.standIn;
        family.standIn = value;
      } else {
        const inner = createFamily(`${id}.render`, value.render, "function");
        inner.standIn = function (props: unknown, ref: unknown) {
          return callAs(inner, () => inner.current(props, ref));
        };
        families.set(inner.id, inner);
        value.render = inner.standIn;
        family.standIn = value;
      }
      standIns.add(family.standIn);
      families.set(id, family);
      return family;
    }
    if (family.current === value) return family;
    const prevValue = family.current;
    family.current = value;
    if (kind === "function") {
      family.epoch++;
      forwardStatics(family.standIn, family);
      markDirty(family);
    } else if (kind === "memo") {
      const inner = familyFor(`${id}.type`, value.type, true)!;
      const compareChanged = family.standIn.compare !== value.compare;
      family.standIn.compare = value.compare;
      family.standIn.type = inner.standIn;
      if (compareChanged && prevValue?.type === value.type) markDirty(inner);
    } else {
      const inner = families.get(`${id}.render`)!;
      if (inner.current !== value.render) {
        inner.current = value.render;
        inner.epoch++;
        markDirty(inner);
      }
    }
    return family;
  }

  const exported = (entry: Entry, key: string) => {
    if (!entry.instance) ensure(entry);
    const value = entry.instance?.module.exports?.[key];
    const known = entry.families.get(key);
    if (known && known.current === value) return known.standIn;
    if (entry.plain.has(key) && entry.plain.get(key) === value) return value;
    if (value === null || (typeof value !== "function" && typeof value !== "object") || standIns.has(value)) {
      entry.families.delete(key);
      entry.plain.set(key, value);
      return value;
    }
    const local = typeof value === "function" && entry.instance?.names.has(value.name) ? value.name : key;
    const family = familyFor(`${entry.file}#${local}`, value);
    if (family) {
      entry.families.set(key, family);
      entry.plain.delete(key);
      return family.standIn;
    }
    entry.families.delete(key);
    entry.plain.set(key, value);
    return value;
  };

  const entryOf = (file: string): Entry => {
    let entry = entries.get(file);
    if (!entry) {
      const facade = {};
      Object.defineProperty(facade, "__esModule", { value: true });
      entry = { file, hash: "", imports: [], code: null, hookInfo: undefined, names: [], exports: null, pure: false, instance: null, pending: false, facade, families: new Map(), plain: new Map(), cjs: false };
      entries.set(file, entry);
    }
    return entry;
  };

  const defineKey = (entry: Entry, key: string) => {
    if (key === "__esModule" || Object.prototype.hasOwnProperty.call(entry.facade, key)) return;
    Object.defineProperty(entry.facade, key, { get: () => exported(entry, key), enumerable: true, configurable: true });
  };

  const syncFacade = (entry: Entry) => {
    const exports = entry.instance?.module.exports;
    entry.cjs = exports == null || (typeof exports !== "object" && typeof exports !== "function") || !exports.__esModule;
    if (entry.cjs) return;
    const keys = Object.getOwnPropertyNames(exports).filter((k) => k !== "__esModule");
    for (const key of Object.keys(entry.facade)) if (!keys.includes(key)) delete entry.facade[key];
    for (const key of keys) defineKey(entry, key);
  };

  const sourceOf = (code: Code) => {
    if (code === CACHED) throw new Error("a cached unit has no source");
    return typeof code === "function" ? `(${Function.prototype.toString.call(code)})` : code;
  };

  const hooksByDeclaration = (instance: Instance): Map<string, string> => {
    if (instance.hookInfo) return new Map(instance.hookInfo.decls);
    const source = sourceOf(instance.code);
    const body = source.indexOf("{") + 1;
    const indent = /\n?([ \t]*)\S/.exec(source.slice(body))?.[1] ?? "";
    const decl = new RegExp(`^${indent}(?:export )?(?:async )?(?:function\\*? |var |let |const |class )([\\w$]+)`, "gm");
    const starts: Array<{ name: string; at: number }> = [{ name: "", at: 0 }];
    for (const match of source.matchAll(decl)) starts.push({ name: match[1]!, at: match.index! });
    const out = new Map<string, string>();
    starts.forEach((start, n) => {
      const text = source.slice(start.at, starts[n + 1]?.at ?? source.length);
      const hooks = (text.match(HOOK_CALL) ?? []).join(",");
      out.set(start.name, out.has(start.name) ? `${out.get(start.name)};${hooks}` : hooks);
    });
    return out;
  };

  /** Hook calls per top-level declaration: moving a hook between two components changes it even when the module's whole list doesn't. */
  const hooksOf = (instance: Instance) => (instance.hooks ??= [...hooksByDeclaration(instance)].map(([name, calls]) => `${name}:${calls}`).join("|"));

  const changedHookFamilies = (file: string, was: Instance, now: Instance): string[] | null => {
    const before = hooksByDeclaration(was);
    const after = hooksByDeclaration(now);
    const names = new Set([...before.keys(), ...after.keys()]);
    const changed: string[] = [];
    for (const name of names) {
      if ((before.get(name) ?? "") === (after.get(name) ?? "")) continue;
      if (!now.names.has(name) && !was.names.has(name) && !componentKind(now.module.exports?.[name], name)) return null;
      changed.push(name);
    }
    const exports = now.module.exports ?? {};
    const ids: string[] = [];
    for (const key of Object.keys(exports)) {
      let value: any;
      try { value = exports[key]; } catch { continue; }
      const own = typeof value === "function" ? value.name : value?.type?.name ?? value?.render?.name;
      if (changed.includes(key) || (own && changed.includes(own))) ids.push(`${file}#${key}`);
    }
    for (const name of changed) ids.push(`${file}#${name}`);
    return ids;
  };

  /** Whether a unit's bytecode is in the engine's cache, loadable by key with no source. */
  const unitCached = (key: string) => !!loadUnit && !!unitCache?.hasUnit && !options.globals?.() && unitCache.hasUnit(key);
  /** Whether compiled source can be dropped: the unit then loads again by key. */
  const dropsSource = () => !!loadUnit && !options.globals?.();
  const loadCached = (key: string, url: string): Factory => loadUnit!(key, url, null) as Factory;

  const compile = (source: string, file: string, gen: number, key: string | null): Factory => {
    const globals = options.globals?.();
    const url = `//# sourceURL=${file}?swap=${gen}`;
    if (!globals && loadUnit) return loadUnit(key, `${file}?swap=${gen}`, source) as Factory;
    if (!globals) return (0, eval)(`${source}\n${url}`) as Factory;
    const names = Object.keys(globals).filter((name) => /^[A-Za-z_$][\w$]*$/.test(name));
    const outer = (0, eval)(`(function (__globals) { var ${names.map((n) => `${n} = __globals.${n}`).join(", ")}; return (${source}\n); })\n${url}`);
    return outer(globals) as Factory;
  };

  const requireFor = (entry: Entry, instance: () => Instance): Require =>
    Object.assign((id: string) => resolve(id), {
      dynamic,
      helpers: helpers?.value,
      component(value: unknown, name: string) {
        const own = instance();
        if (entry.instance !== own) return families.get(`${entry.file}#${name}`)?.standIn ?? value;
        const known = own.locals.get(name);
        if (known !== undefined && families.get(`${entry.file}#${name}`)?.current === value) return known;
        const family = familyFor(`${entry.file}#${name}`, value);
        const standIn = family ? family.standIn : value;
        own.locals.set(name, standIn);
        return standIn;
      },
    });

  const instantiate = (entry: Entry): Instance => {
    if (entry.code === null && entry.hash && unitCached(entry.hash)) entry.code = CACHED;
    if (entry.code === null) {
      const loaded = options.lazy?.(entry.file);
      for (const [file, code] of Object.entries(loaded?.code ?? {})) {
        const other = entries.get(file);
        if (!other || other.code !== null) continue;
        other.code = code;
        other.names = loaded!.names[file] ?? [];
      }
      if (entry.code === null) throw new Error(`UI module ${entry.file} has no code`);
    }
    const gen = options.nextGeneration();
    const module = { exports: {} as any };
    const code = entry.code;
    let factory: Factory;
    if (typeof code === "function" && !entry.instance && !booted.has(entry.file)) {
      factory = code;
      booted.add(entry.file);
      bootGen(entry.file, gen);
    } else if (code === CACHED) {
      factory = loadCached(entry.hash, `${entry.file}?swap=${gen}`);
    } else {
      factory = compile(sourceOf(code), entry.file, gen, entry.hash || null);
    }
    const kept = typeof code === "string" && entry.hash && entry.hookInfo && dropsSource() && unitCached(entry.hash) ? CACHED : code;
    const instance: Instance = { gen, module, scope: null, code: kept, hookInfo: entry.hookInfo, names: new Set(entry.names), keys: "", require: null!, locals: new Map() };
    instance.require = requireFor(entry, () => instance);
    const before = entry.instance;
    entry.instance = instance;
    entry.pending = false;
    // Never toString a boot factory here: JSC caches the text on the function for as long as it lives.
    for (const name of entry.exports ?? (typeof code === "string" ? declaredExports(code) : [])) defineKey(entry, name);
    if (kept === CACHED) entry.code = CACHED;
    try {
      if (entry.hash) noteUnit(entry.hash);
      const { scope } = evaluateInScope(gen, () => factory.call(module.exports, module.exports, instance.require, module, entry.file, path.dirname(entry.file)), options.appRoot);
      instance.scope = scope;
    } catch (error) {
      entry.instance = before;
      throw error;
    }
    syncFacade(entry);
    instance.keys = Object.keys(entry.facade).sort().join(",");
    return instance;
  };

  type Txn = { touched: Map<Entry, { instance: Instance | null; code: Code | null; hookInfo: ModuleHooks | undefined; names: string[]; exports: string[] | null; pure: boolean; hash: string; imports: string[]; pending: boolean }>; evaluated: Set<Entry> };
  let txn: Txn | null = null;
  type Staged = {
    t: Txn;
    removed: Entry[];
    delta: boolean;
    importersBefore: Map<string, Set<string>>;
    importsBefore: Map<Entry, string[]> | null;
    entryFileBefore: string;
    familiesBefore: Map<string, { family: Family; current: any; compare: unknown }>;
  };
  let staged: Staged | null = null;

  const commitStaged = () => {
    const s = staged;
    if (!s) return;
    staged = null;
    for (const [entry, old] of s.t.touched) if (old.instance && old.instance !== entry.instance) retireLater(old.instance);
    for (const entry of s.removed) {
      if (entries.get(entry.file) !== entry) continue;
      if (s.delta) updateImportersFor(entry.file, entry.imports, []);
      if (entry.instance) retireLater(entry.instance);
      dropFamiliesFor(entry.file);
      entries.delete(entry.file);
    }
  };

  const revertStaged = (): boolean => {
    const s = staged;
    if (!s) return false;
    staged = null;
    restore(s);
    remountEpoch++;
    return true;
  };

  const restore = (s: Staged) => {
    for (const id of [...families.keys()]) if (!s.familiesBefore.has(id)) families.delete(id);
    for (const [id, saved] of s.familiesBefore) {
      families.set(id, saved.family);
      saved.family.current = saved.current;
      if (saved.family.kind === "memo") saved.family.standIn.compare = saved.compare;
    }
    rollback(s.t);
    if (s.importsBefore) {
      for (const [entry, imports] of s.importsBefore) entry.imports = imports;
      importers = s.importersBefore;
    }
    entryFile = s.entryFileBefore;
  };

  const touch = (entry: Entry) => {
    if (txn && !txn.touched.has(entry)) txn.touched.set(entry, { instance: entry.instance, code: entry.code, hookInfo: entry.hookInfo, names: entry.names, exports: entry.exports, pure: entry.pure, hash: entry.hash, imports: entry.imports, pending: entry.pending });
  };

  /** Pure modules wait for a read of an export: the first window then evaluates about half the UI's modules. */
  const LAZY_EVAL = process.env.STELLA_UI_EAGER !== "1";

  /** Evaluates, in import order, every module the static graph reaches whose top level does more than define
   * bindings, as eager evaluation would have; the pure modules between them evaluate when first read. */
  const evaluateEffectful = (from: string) => {
    const seen = new Set<string>();
    const visit = (file: string) => {
      if (seen.has(file)) return;
      seen.add(file);
      const entry = entries.get(file);
      if (!entry || entry.instance) return;
      for (const id of entry.imports) if (id[0] === "m") visit(id.slice(2));
      if (!entry.pure && file !== from) ensure(entry);
    };
    visit(from);
  };

  const ensure = (entry: Entry) => {
    if (entry.instance && !entry.pending) return;
    touch(entry);
    instantiate(entry);
    txn?.evaluated.add(entry);
  };

  const depValue = (file: string, kind: "d" | "r"): unknown => {
    const key = `${kind}:${file}`;
    if (depValues.has(key)) return depValues.get(key);
    const info = deps?.info.entries[file];
    if (!deps || !info) throw new Error(`UI package ${file} isn't in the deps bundle`);
    const ns = deps.exports[info.name];
    let value: unknown = ns;
    if (kind === "r" && info.cjs) value = ns?.default;
    else if (ns && !ns.__esModule) {
      const facade = {};
      Object.defineProperty(facade, "__esModule", { value: true });
      for (const name of Object.getOwnPropertyNames(ns)) Object.defineProperty(facade, name, { get: () => ns[name], enumerable: true });
      value = facade;
    }
    depValues.set(key, value);
    return value;
  };

  const host = (spec: string) => (spec === "react" ? uiReact : options.hostRequire(spec));

  function resolve(id: string): unknown {
    const raw = id.charCodeAt(0) === 0 ? id.slice(1) : id;
    if (raw[1] !== ":") return host(raw);
    const tag = raw[0];
    if (tag === "x") return host(raw.slice(2));
    const target = fullId(roots, raw.slice(2));
    if (tag === "d" || tag === "r") return depValue(target, tag);
    const entry = entries.get(target);
    if (!entry) throw new Error(`UI module ${target} isn't in the build`);
    if (entry.pure && !entry.instance && entry.exports && LAZY_EVAL) {
      for (const name of entry.exports) defineKey(entry, name);
      return entry.facade;
    }
    ensure(entry);
    return entry.cjs ? entry.instance!.module.exports : entry.facade;
  }

  function dynamic(id: string): PromiseLike<unknown> {
    try {
      const value = resolve(id);
      if (value !== null && typeof value === "object" && (value as { __esModule?: unknown }).__esModule) return Ready.resolve(value);
      const named = value !== null && (typeof value === "object" || typeof value === "function") && !Array.isArray(value) ? { ...(value as object) } : {};
      return Ready.resolve({ ...named, default: value });
    } catch (error) {
      return Ready.reject(error);
    }
  }

  const booted = new Set<string>();
  function bootGen(file: string, gen: number) {
    for (const owner of fileOwners.values()) {
      if (owner.gens.has(file)) resolveOwnersNow();
      owner.gens.set(file, gen);
    }
  }

  function mapFile(url: string, starts: { [file: string]: number }) {
    const sorted = Object.entries(starts).sort((a, b) => a[1] - b[1]);
    const owner = { starts: sorted.map(([, line]) => line), files: sorted.map(([file]) => file), gens: new Map<string, number>() };
    fileOwners.get(url)?.unmap();
    const unmap = mapFileLines(url, (line) => {
      let lo = 0;
      let hi = owner.starts.length - 1;
      let at = -1;
      while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        if (owner.starts[mid]! <= line) { at = mid; lo = mid + 1; } else hi = mid - 1;
      }
      return at < 0 ? undefined : owner.gens.get(owner.files[at]!);
    });
    fileOwners.set(url, { gens: owner.gens, unmap });
  }

  const updateImportersFor = (file: string, prevImports: readonly string[], nextImports: readonly string[]) => {
    for (const id of prevImports) {
      if (id[0] !== "m" && id[0] !== "i") continue;
      const set = importers.get(id.slice(2));
      if (set) {
        set.delete(file);
        if (set.size === 0) importers.delete(id.slice(2));
      }
    }
    for (const id of nextImports) {
      if (id[0] !== "m" && id[0] !== "i") continue;
      const target = id.slice(2);
      let set = importers.get(target);
      if (!set) importers.set(target, (set = new Set()));
      set.add(file);
    }
  };

  const dropFamiliesFor = (file: string) => {
    const prefix = `${file}#`;
    for (const [id, family] of families) {
      if (id.startsWith(prefix)) {
        dirtyFamilies.delete(family);
        families.delete(id);
      }
    }
  };

  const setGraph = (graph: { [file: string]: ModuleNode }) => {
    const next = new Map<string, Set<string>>();
    for (const [file, node] of Object.entries(graph)) {
      const entry = entries.get(file);
      if (entry) entry.imports = node.imports;
      for (const id of node.imports) {
        if (id[0] !== "m" && id[0] !== "i") continue;
        const target = id.slice(2);
        let set = next.get(target);
        if (!set) next.set(target, (set = new Set()));
        set.add(file);
      }
    }
    importers = next;
  };

  const unitsSeen = new Set<string>();
  let helpersKey: string | null = null;
  const warmUncached = (build: RegistryBuild) => {
    if (!loadUnit || !unitCache?.warmUnits || !unitCache.hasUnit || options.globals?.()) return;
    const args: string[] = [];
    const add = (key: string, url: string, code: ModuleCode | undefined) => {
      if (typeof code === "string" && !unitCache.hasUnit!(key)) args.push(key, url, code);
    };
    const packages = path.join(path.dirname(build.entry), "ui-packages.js");
    for (const [name, chunk] of Object.entries(build.deps.chunks ?? {})) add(`deps~${build.deps.hash}:${name}`, `${packages}/${name}`, chunk);
    for (const [file, node] of Object.entries(build.graph)) add(node.hash, file, build.code[file]);
    if (args.length) void unitCache.warmUnits(...args).then(dropCompiledSource, () => {});
  };

  const dropCompiledSource = () => {
    for (const entry of entries.values()) {
      if (typeof entry.code !== "string" || !entry.hookInfo || !entry.hash || !unitCached(entry.hash)) continue;
      entry.code = CACHED;
      if (entry.instance) entry.instance.code = CACHED;
    }
    if (!depChunks || !deps) return;
    for (const [name, chunk] of Object.entries(depChunks)) {
      if (typeof chunk === "string" && unitCached(`deps~${deps.info.hash}:${name}`)) depChunks[name] = CACHED;
    }
  };

  const noteUnit = (key: string) => {
    unitsSeen.add(key);
  };

  let depChunks: Record<string, Code> | null = null;
  const loadDeps = (info: DepsInfo, code: Code, chunks: Record<string, ModuleCode> | undefined) => {
    const gen = options.nextGeneration();
    const module = { exports: {} as any };
    const file = path.join(path.dirname(entryFile), "ui-packages.js");
    const own: Record<string, Code> = { ...chunks };
    depChunks = own;
    const realRequire = Object.assign((spec: string) => options.hostRequire(spec), {
      chunk(name: string): Factory {
        const key = `deps~${info.hash}:${name}`;
        const chunk = own[name] ?? (unitCached(key) || dropsSource() ? CACHED : undefined);
        if (chunk === undefined) throw new Error(`UI packages chunk ${name} isn't in the deps bundle`);
        noteUnit(key);
        if (typeof chunk === "function") return chunk as Factory;
        if (chunk === CACHED) return loadCached(key, `${file}/${name}`);
        const factory = compile(chunk, `${file}/${name}`, gen, key);
        if (dropsSource() && unitCached(key)) own[name] = CACHED;
        return factory;
      },
    }) as unknown as Require;
    if (typeof code === "function") bootGen(DEPS_KEY, gen);
    const factory = typeof code === "function" ? code : code === CACHED ? loadCached(`deps~${info.hash}`, file) : compile(code, file, gen, `deps~${info.hash}`);
    noteUnit(`deps~${info.hash}`);
    const { scope } = evaluateInScope(gen, () => factory.call(module.exports, module.exports, realRequire, module, file, path.dirname(file)), options.appRoot);
    deps = { info, exports: module.exports, scope, gen };
    depValues.clear();
  };

  const isBoundary = (entry: Entry, keysBefore: string) => {
    if (entry.cjs) return false;
    const keys = Object.keys(entry.facade).sort();
    if (keys.length === 0 || keys.join(",") !== keysBefore) return false;
    const exports = entry.instance!.module.exports;
    return keys.every((key) => {
      const value = exports[key];
      return value !== null && (typeof value === "function" || typeof value === "object") && (standIns.has(value) || componentKind(value, key) !== null);
    });
  };

  function retireLater(instance: Instance) {
    if (instance.scope) replaced.push(instance.scope);
    let n = 0;
    const exports = instance.module.exports;
    if (exports && typeof exports === "object") {
      for (const key of Object.getOwnPropertyNames(exports)) {
        let value: unknown;
        try { value = exports[key]; } catch { continue; }
        if (typeof value === "function" && !standIns.has(value)) {
          collected.register(value, instance.gen);
          n++;
        }
      }
    }
    if (n > 0) aliveReplaced.set(instance.gen, n);
  }

  function rollback(t: NonNullable<typeof txn>) {
    resets.clear();
    for (const [entry, old] of t.touched) {
      const fresh = entry.instance;
      if (entry.imports !== old.imports) updateImportersFor(entry.file, entry.imports, old.imports);
      entry.instance = old.instance;
      entry.code = old.code;
      entry.hookInfo = old.hookInfo;
      entry.names = old.names;
      entry.exports = old.exports;
      entry.pure = old.pure;
      entry.hash = old.hash;
      entry.imports = old.imports;
      entry.pending = old.pending;
      if (fresh && fresh !== old.instance) fresh.scope?.dispose();
    }
    for (const entry of t.touched.keys()) {
      if (!entry.instance) continue;
      syncFacade(entry);
      for (const key of Object.keys(entry.facade)) exported(entry, key);
    }
    dirtyFamilies.clear();
    needsFullRefresh = false;
  }

  return {
    have() {
      const out: { [file: string]: string } = {};
      for (const [file, entry] of entries) if (entry.hash) out[file] = entry.hash;
      return { have: out, deps: deps?.info.hash ?? null, helpers: helpers?.hashes ?? null };
    },
    /**
     * Keys of the units the live UI runs (graph hash, `deps~<hash>`, `deps~<hash>:<chunk>`, `helpers~…`) in
     * first-evaluation order: the order of a bytecode pack. Units of replaced and removed modules are left out.
     */
    unitOrder(): string[] {
      const live = new Set<string>();
      for (const entry of entries.values()) if (entry.instance && entry.hash) live.add(entry.hash);
      const depsPrefix = deps ? `deps~${deps.info.hash}` : null;
      for (const key of unitsSeen) {
        const own = (depsPrefix !== null && (key === depsPrefix || key.startsWith(`${depsPrefix}:`))) || key === helpersKey;
        if (!own && !live.has(key)) unitsSeen.delete(key);
      }
      return [...unitsSeen];
    },
    depsHash(): string | null {
      return deps?.info.hash ?? null;
    },
    accepts(build: RegistryBuild) {
      return !deps || build.deps.hash === deps.info.hash;
    },
    mapFile,
    sharedHelpers: () => helpers,
    adoptHelpers(other: { sharedHelpers(): typeof helpers }) {
      helpers ??= other.sharedHelpers();
    },
    apply(build: RegistryBuild): SwapResult {
      roots = { root: build.root, packages: build.packages };
      const booting = !deps;
      if (booting) {
        const depsCode = build.deps.code ?? (unitCached(`deps~${build.deps.hash}`) ? CACHED : undefined);
        if (!depsCode) throw new Error("the first UI build has no packages bundle");
        entryFile = build.entry;
        loadDeps(build.deps, depsCode, build.deps.chunks);
        if (build.helpers) {
          const { code, hashes } = build.helpers;
          const key = `helpers~${Object.keys(hashes).sort().map((name) => hashes[name]).join(".")}`;
          const make = (typeof code === "function"
            ? code
            : typeof code === "string"
              ? loadUnit && !options.globals?.() ? loadUnit(key, "stella-ui-helpers.js", code) : (0, eval)(`${code}\n//# sourceURL=stella-ui-helpers.js`)
              : unitCached(key) ? loadCached(key, "stella-ui-helpers.js") : null) as (() => object) | null;
          if (make) {
            helpersKey = key;
            if (typeof code !== "function" && loadUnit) noteUnit(key);
            helpers = { hashes, value: make() };
          }
        }
      } else if (build.deps.hash !== deps!.info.hash) {
        throw new Error("the UI's packages changed; it needs a fresh registry");
      }
      commitStaged();
      const entryFileBefore = entryFile;
      const importersBefore = importers;
      const importsBefore = booting || build.delta ? null : new Map([...entries.values()].map((entry) => [entry, entry.imports] as const));
      const familiesBefore = new Map([...families].map(([id, family]) => [id, { family, current: family.current, compare: family.kind === "memo" ? family.standIn?.compare : undefined }] as const));
      txn = booting ? null : { touched: new Map(), evaluated: new Set() };
      const t = txn;
      const changed: Entry[] = [];
      const edgeUpdates: Array<{ entry: Entry; prev: string[]; next: string[] }> = [];
      const pure = build.pure ? new Set(build.pure) : null;
      for (const [file, node] of Object.entries(build.graph)) {
        const entry = entryOf(file);
        const code: Code | undefined = build.code[file] ?? (entry.hash !== node.hash && unitCached(node.hash) ? CACHED : undefined);
        if (code === undefined) {
          entry.hash ||= node.hash;
          if (entry.code === null && build.exports?.[file]) entry.exports = build.exports[file]!;
          if (entry.code === null && pure) entry.pure = pure.has(file);
          if (build.delta && build.edgesChanged && entry.imports !== node.imports) {
            touch(entry);
            edgeUpdates.push({ entry, prev: entry.imports, next: node.imports });
            entry.imports = node.imports;
          }
          continue;
        }
        if (entry.hash === node.hash && entry.code !== null) continue;
        touch(entry);
        if (build.delta && build.edgesChanged) {
          edgeUpdates.push({ entry, prev: entry.imports, next: node.imports });
          entry.imports = node.imports;
        }
        entry.hash = node.hash;
        entry.code = code;
        entry.hookInfo = build.hooks ? (build.hooks[file] ?? NO_HOOKS) : undefined;
        entry.names = build.names[file] ?? [];
        entry.exports = build.exports ? (build.exports[file] ?? []) : null;
        entry.pure = pure?.has(file) ?? false;
        if (entry.instance) {
          entry.pending = true;
          changed.push(entry);
        }
      }
      if (!build.delta) {
        setGraph(build.graph);
      } else if (build.edgesChanged) {
        for (const u of edgeUpdates) updateImportersFor(u.entry.file, u.prev, u.next);
      }
      entryFile = build.entry;
      if (booting) warmUncached(build);
      if (booting || !t) {
        if (LAZY_EVAL) evaluateEffectful(entryFile);
        ensure(entries.get(entryFile)!);
        return { kind: "boot", evaluated: entries.size, changed: 0 };
      }
      let remount: string | undefined;
      let hadResets = false;
      try {
        const queue = [...changed];
        const before = new Map<Entry, Instance>();
        for (const entry of changed) before.set(entry, entry.instance!);
        while (queue.length > 0) {
          const entry = queue.shift()!;
          ensure(entry);
          const was = before.get(entry)!;
          const boundary = isBoundary(entry, was.keys);
          if (hooksOf(was) !== hooksOf(entry.instance!)) {
            const ids = boundary ? changedHookFamilies(entry.file, was, entry.instance!) : null;
            if (ids) {
              for (const id of families.keys()) {
                if (ids.some((own) => id === own || id.startsWith(`${own}.`))) {
                  resets.add(id);
                  hadResets = true;
                }
              }
            } else {
              remount ??= `${path.basename(entry.file)} changed its hook calls`;
            }
          }
          if (boundary) continue;
          for (const file of importers.get(entry.file) ?? []) {
            const other = entries.get(file);
            if (!other?.instance || t.evaluated.has(other) || other.pending) continue;
            touch(other);
            before.set(other, other.instance);
            other.pending = true;
            queue.push(other);
          }
        }
        if (entries.get(entryFile)!.pending || !entries.get(entryFile)!.instance) ensure(entries.get(entryFile)!);
        for (const entry of t.evaluated) for (const key of Object.keys(entry.facade)) exported(entry, key);
      } catch (error) {
        restore({ t, removed: [], delta: !!build.delta, importersBefore, importsBefore, entryFileBefore, familiesBefore });
        txn = null;
        throw error;
      }
      const removed: Entry[] = [];
      if (build.delta) {
        for (const file of build.removed ?? []) {
          const entry = entries.get(file);
          if (entry) removed.push(entry);
        }
      } else {
        for (const [file, entry] of entries) if (!(file in build.graph)) removed.push(entry);
      }
      staged = { t, removed, delta: !!build.delta, importersBefore, importsBefore, entryFileBefore, familiesBefore };
      txn = null;
      if (hadResets) needsFullRefresh = true;
      if (remount) remountEpoch++;
      return { kind: remount ? "remount" : "refresh", evaluated: t.evaluated.size, changed: changed.length, reason: remount };
    },
    entry(): { [key: string]: any } {
      const entry = entries.get(entryFile);
      if (!entry) throw new Error("no UI entry");
      ensure(entry);
      return entry.cjs ? entry.instance!.module.exports : entry.facade;
    },
    wrap(node: ReactNS.ReactNode): ReactNS.ReactElement {
      if (remountEpoch !== lastWrappedRemount) {
        lastWrappedRemount = remountEpoch;
        dirtyFamilies.clear();
        needsFullRefresh = false;
      } else {
        flushDirty();
      }
      return React.createElement(React.Fragment, { key: `r${remountEpoch}` }, node);
    },
    /** Keeps the last swap: what it replaced is retired with the next `retireReplaced`. */
    commit() {
      commitStaged();
    },
    /** Takes the last swap back after its render failed: the modules, exports and component families it replaced come back, and the next render remounts. */
    revert(): boolean {
      return revertStaged();
    },
    /** Remounts the tree on the next `wrap`. */
    remount() {
      remountEpoch++;
    },
    retireReplaced() {
      commitStaged();
      for (const scope of replaced.splice(0)) scope.dispose();
    },
    retireAll() {
      staged = null;
      this.retireReplaced();
      for (const entry of entries.values()) entry.instance?.scope?.dispose();
      deps?.scope?.dispose();
      for (const owner of fileOwners.values()) owner.unmap();
      fileOwners.clear();
      entries.clear();
      importers.clear();
      families.clear();
      dirtyFamilies.clear();
      needsFullRefresh = false;
      deps = null;
    },
    leaked(): number[] {
      return [...aliveReplaced.keys()];
    },
    size: () => entries.size,
  };
}

export type UiRegistry = ReturnType<typeof createUiRegistry>;
