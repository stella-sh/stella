// The UI as separate modules (ui-registry.ts runs them): one Bun build over the whole graph finds
// every module and what each import resolves to, then each source module the host doesn't already
// have is built on its own as a CommonJS factory whose imports all stay external, as tagged ids
// the registry resolves (`\0m:` a source module, `\0i:` one imported with `import()`, `\0d:`/`\0r:`
// a package from the deps bundle by import/require, `\0x:` a host module such as react). Packages
// are one deps bundle, rebuilt only when the set of package entries changes.

import { readdirSync, realpathSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { resolveSpecifier, viteCompat, viteCompatPlugin } from "../vite-compat";
import { uiBuildMode } from "./ui-mode";
import { declaredExports, DEPS_KEY, HELPERS_KEY, type HelpersInfo, MODULES_LINES, type DepsInfo, type ImportTag, type ModuleNode, type ModulesBuild, type ModulesLines, type ModulesRequest } from "./ui-modules-format";

export type UiBuildSpec = { entry: string; tsconfig: string; external: string[] };

/** A factory's top-level declarations of what may be a component (`function Foo(`, `var Foo =`). */
const TOP_LEVEL_COMPONENT = /^(?:function\*? |(?:var|let|const) )([A-Z][\w$]*)\b/gm;
const JSX_TYPE = /\b(jsxDEV|jsxs|jsx|createElement)(\)?)\(([A-Z][\w$]*)(\s*,)/g;

const isPackage = (file: string) => file.includes(`${path.sep}node_modules${path.sep}`);
const JS = /\.(m?[jt]sx?|cjs)$/;
const QUERY_OR_SPECIAL = /\?|\.(css|png|jpe?g|gif|webp|avif|svg|ico|bmp|woff2?|ttf|otf|mp3|wav|ogg|m4a|mp4|webm|mov|wasm|pdf|txt|md|html|json)$/i;
const LAZY_PROSE_SUFFIXES = [
  `${path.sep}contracts${path.sep}meet-stella-guide.ts`,
  `${path.sep}contracts${path.sep}meet-stella-guide-view.ts`,
  `${path.sep}contracts${path.sep}stella-releases.ts`,
  `${path.sep}contracts${path.sep}legal-text.ts`,
  `${path.sep}contracts${path.sep}email-page.ts`,
];

type Edge = { path: string; external: boolean; kind: string };
type Meta = { inputs: Record<string, { format?: string; imports: Array<{ path: string; kind: string; original?: string; external?: boolean }> }> };
type DirStamp = { mtimeMs: number; names: string };

const options = (spec: UiBuildSpec) => ({
  target: "bun",
  format: "cjs",
  tsconfig: spec.tsconfig,
  jsx: { development: uiBuildMode() === "development" },
}) as const;

const hashOf = (text: string) => Bun.hash(text).toString(36);
/** A source's key across the path forms Bun and the metafile give it (separators, and case on Windows). */
const sourceKey = (file: string) => (process.platform === "win32" ? path.resolve(file).toLowerCase() : path.resolve(file));

type Graph = {
  id: number;
  key: string;
  entry: string;
  edges: Map<string, Map<string, Edge>>;
  formats: Map<string, string>;
  inputs: string[];
  sources: string[];
  /** Size and mtime of every source file. */
  fileStamps: Map<string, string>;
  /** Mtime and sorted entry names of every folder holding a source. */
  dirStamps: Map<string, DirStamp>;
  lockStamp: string;
  /** Lazily computed per-file import signature (only populated when a file actually changes). */
  imports: Map<string, string>;
  text: Map<string, string>;
  depsHash: string;
  depList: string[];
  depEntries: DepsInfo["entries"];
  /** Cached per-source ModuleNode so unchanged files are never re-hashed across swaps. */
  nodes: Record<string, ModuleNode>;
};

type GraphPass = {
  graph: Graph;
  changed: string[];
  edgesChanged: boolean;
  removed: string[];
  fullRebuild: boolean;
};

type SyncState = {
  token: string;
  graphId: number;
  depsHash: string;
  hashes: Map<string, string>;
};

/** The last whole-graph pass, reused while only sources' contents or local imports change. */
let lastGraph: Graph | null = null;
let nextGraphId = 0;
let lastSync: SyncState | null = null;
let nextSyncId = 0;
const LOCKFILE = path.resolve(import.meta.dir, "../../../../bun.lock");
const transpilers = new Map<string, Bun.Transpiler>();
const linkTranspilers = new Map<string, Bun.Transpiler>();

const fileStampSync = (file: string): string => {
  try {
    const s = statSync(file);
    return `${s.mtimeMs}:${s.size}`;
  } catch {
    return "";
  }
};

const dirStampSync = (dir: string): DirStamp | null => {
  try {
    const s = statSync(dir);
    if (!s.isDirectory()) return null;
    return { mtimeMs: s.mtimeMs, names: readdirSync(dir).sort().join("\0") };
  } catch {
    return null;
  }
};

// A source that can't be read fails the build (the next save tries again): its text is what the module compiles from.
const textOf = (file: string) => (JS.test(file) ? Bun.file(file).text() : Promise.resolve(`asset:${fileStampSync(file)}:${file}`));

function loaderFor(file: string): "tsx" | "jsx" | "ts" | "js" {
  const ext = path.extname(file).slice(1);
  return ext === "tsx" || ext === "jsx" ? ext : ext === "ts" || ext === "mts" ? "ts" : "js";
}

function transpilerFor(file: string): Bun.Transpiler {
  const loader = loaderFor(file);
  let transpiler = transpilers.get(loader);
  if (!transpiler) transpilers.set(loader, (transpiler = new Bun.Transpiler({ loader })));
  return transpiler;
}

function linkTranspilerFor(file: string): Bun.Transpiler {
  const loader = loaderFor(file);
  let transpiler = linkTranspilers.get(loader);
  if (!transpiler) linkTranspilers.set(loader, (transpiler = new Bun.Transpiler({ loader, trimUnusedImports: false })));
  return transpiler;
}

const UNRESOLVED_EXPORTS = /\bexport\s*\*|\bmodule\.exports\b|\bexports\s*[.[]/;

/** Direct ES export names of a module, or null when star re-exports / CJS require the full linker. */
function directExportsOf(file: string, text: string): Set<string> | null {
  if (UNRESOLVED_EXPORTS.test(text)) return null;
  try {
    return new Set(transpilerFor(file).scan(text).exports);
  } catch {
    return null;
  }
}

const IMPORT_OR_REEXPORT = /^(import|export)\s*([\s\S]*?)\s*from\s*(["'])([^"']+)\3\s*;?$/gm;

function parseNamedList(list: string): string[] | null {
  const out: string[] = [];
  for (const rawPart of list.split(",")) {
    const part = rawPart.trim();
    if (!part) continue;
    const asMatch = /^(?:(["'])([^"']+)\1|([\w$]+))(?:\s+as\s+(?:(["'])([^"']+)\4|([\w$]+)))?$/.exec(part);
    if (!asMatch) return null;
    out.push(asMatch[2] ?? asMatch[3]!);
  }
  return out;
}

/**
 * Extracts required runtime named/default import symbols per specifier after stripping TS types & comments.
 * Returns null if any import/re-export clause cannot be parsed cleanly (falling back to the full linker).
 */
function requiredImportsBySpec(file: string, text: string): Map<string, Set<string>> | null {
  let js: string;
  try {
    js = linkTranspilerFor(file).transformSync(text);
  } catch {
    return null;
  }
  const bySpec = new Map<string, Set<string>>();
  const addReq = (spec: string, name: string) => {
    let set = bySpec.get(spec);
    if (!set) bySpec.set(spec, (set = new Set()));
    set.add(name);
  };
  IMPORT_OR_REEXPORT.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = IMPORT_OR_REEXPORT.exec(js)) !== null) {
    const kind = m[1]!;
    const clause = m[2]!.trim();
    const spec = m[4]!;
    if (!clause) continue;
    if (kind === "export") {
      if (clause === "*" || /^\*\s+as\s+(?:["'][^"']+["']|[\w$]+)$/.test(clause)) continue;
      if (clause.startsWith("{") && clause.endsWith("}")) {
        const names = parseNamedList(clause.slice(1, -1));
        if (!names) return null;
        for (const n of names) addReq(spec, n);
        continue;
      }
      return null;
    }
    // `import` statement
    if (/^\*\s+as\s+[\w$]+$/.test(clause)) continue;
    if (/^[\w$]+$/.test(clause)) {
      addReq(spec, "default");
      continue;
    }
    if (clause.startsWith("{") && clause.endsWith("}")) {
      const names = parseNamedList(clause.slice(1, -1));
      if (!names) return null;
      for (const n of names) addReq(spec, n);
      continue;
    }
    const comboNs = /^([\w$]+)\s*,\s*\*\s+as\s+[\w$]+$/.exec(clause);
    if (comboNs) {
      addReq(spec, "default");
      continue;
    }
    const comboNamed = /^([\w$]+)\s*,\s*\{([\s\S]*)\}$/.exec(clause);
    if (comboNamed) {
      addReq(spec, "default");
      const names = parseNamedList(comboNamed[2]!);
      if (!names) return null;
      for (const n of names) addReq(spec, n);
      continue;
    }
    return null;
  }
  return bySpec;
}

/**
 * Validates that every newly added or changed named/default import binding in `file` exists in its
 * local target module's direct exports. Unchanged bindings (already linked by the prior build) are
 * skipped so files importing `export *` barrels stay on the fast delta path; any newly added binding
 * targeting a missing export, star re-export, or CJS module returns false to fall back to the full linker.
 */
function validateNewBindings(
  file: string,
  prevText: string | undefined,
  newText: string,
  ownEdges: Map<string, Edge>,
  getTargetText: (target: string) => string | undefined,
  exportCache: Map<string, Set<string> | null>,
): boolean {
  const nextReq = requiredImportsBySpec(file, newText);
  if (!nextReq) return false;
  const prevReq = prevText !== undefined ? requiredImportsBySpec(file, prevText) : null;
  for (const [specifier, names] of nextReq) {
    const edge = ownEdges.get(specifier);
    if (!edge || edge.external || isPackage(edge.path)) continue;
    const prevNames = prevReq?.get(specifier);
    let targetExports: Set<string> | null | undefined;
    for (const name of names) {
      if (prevNames?.has(name)) continue;
      if (targetExports === undefined) {
        targetExports = exportCache.get(edge.path);
        if (targetExports === undefined) {
          const targetText = getTargetText(edge.path);
          targetExports = targetText !== undefined ? directExportsOf(edge.path, targetText) : null;
          exportCache.set(edge.path, targetExports);
        }
      }
      if (!targetExports || !targetExports.has(name)) return false;
    }
  }
  return true;
}

function removedAnyExport(file: string, oldText: string, newText: string): boolean {
  try {
    const tr = transpilerFor(file);
    const oldExports = tr.scan(oldText).exports;
    if (oldExports.length === 0) return false;
    const newExports = new Set(tr.scan(newText).exports);
    for (let i = 0; i < oldExports.length; i++) {
      if (!newExports.has(oldExports[i]!)) return true;
    }
    return false;
  } catch {
    return true;
  }
}

function importsOf(file: string, text: string): string {
  try {
    const globs = text.includes("import.meta.glob") ? (text.match(/import\.meta\.glob[^)]*\)/g) ?? []) : [];
    return JSON.stringify([transpilerFor(file).scanImports(text).map((i) => `${i.kind}:${i.path}`), globs]);
  } catch {
    return `unparsed:${Bun.hash(text)}`;
  }
}

const tagOf = (edge: Edge, kind: string): ImportTag => {
  if (edge.external) return "x";
  if (isPackage(edge.path)) return kind === "require-call" ? "r" : "d";
  return kind === "dynamic-import" ? "i" : "m";
};

function computeNode(graph: Graph, file: string): ModuleNode {
  const own = graph.edges.get(file);
  const imports: string[] = [];
  if (own) {
    for (const edge of own.values()) imports.push(`${tagOf(edge, edge.kind)}:${edge.path}`);
  }
  return { hash: hashOf(`${graph.text.get(file) ?? ""}\n${imports.join("\n")}\n${graph.depsHash}`), imports };
}

function isExternalSpec(specifier: string, externals: readonly string[]): boolean {
  if (/^(bun|node):/.test(specifier)) return true;
  for (const ext of externals) {
    if (specifier === ext || specifier.startsWith(`${ext}/`)) return true;
  }
  return false;
}

function isLazyProse(file: string): boolean {
  for (const suffix of LAZY_PROSE_SUFFIXES) if (file.endsWith(suffix)) return true;
  return false;
}

/**
 * Attempts to update import edges incrementally when a small set of known JS/TS files changed
 * their imports (without touching folders, lockfile, globs, assets, or adding new npm packages).
 * Returns null to fall back cleanly to a full `Bun.build` graph pass on any unusual case.
 */
async function tryIncrementalEdgeUpdate(
  last: Graph,
  changed: string[],
  texts: string[],
  stamps: string[],
  spec: UiBuildSpec,
): Promise<{ touched: string[]; removed: string[] } | null> {
  if (changed.length > 16) return null;
  const changedSet = new Set(changed);
  const newEdges = new Map<string, Map<string, Edge>>();
  const newTexts = new Map<string, string>();
  const newStamps = new Map<string, string>();
  const newImports = new Map<string, string>();
  const newDirStamps = new Map<string, DirStamp>();
  const added: string[] = [];

  const queue: Array<{ file: string; text: string; stamp: string }> = [];
  for (let i = 0; i < changed.length; i++) {
    const file = changed[i]!;
    const text = texts[i]!;
    const prevText = last.text.get(file) ?? "";
    if (text.includes("import.meta.glob") || prevText.includes("import.meta.glob")) return null;
    // If a changed file dropped any export, fall back to the full linker so stale importers fail cleanly.
    if (removedAnyExport(file, prevText, text)) return null;
    queue.push({ file, text, stamp: stamps[i]! });
    newTexts.set(file, text);
    newStamps.set(file, stamps[i]!);
  }

  while (queue.length > 0) {
    const { file, text } = queue.shift()!;
    let scanned: Array<{ path: string; kind: string }>;
    try {
      scanned = transpilerFor(file).scanImports(text);
    } catch {
      return null;
    }
    const existingEdges = last.edges.get(file);
    const own = new Map<string, Edge>();
    const impSig: string[] = [];
    for (const imp of scanned) {
      impSig.push(`${imp.kind}:${imp.path}`);
      if (isExternalSpec(imp.path, spec.external)) {
        own.set(imp.path, { path: imp.path, external: true, kind: imp.kind });
        continue;
      }
      const prev = existingEdges?.get(imp.path);
      if (prev) {
        own.set(imp.path, prev.kind === imp.kind ? prev : { ...prev, kind: imp.kind });
        continue;
      }
      if (QUERY_OR_SPECIAL.test(imp.path)) return null;
      let resolved = resolveSpecifier(imp.path, file);
      if (!resolved) {
        try {
          const raw = Bun.resolveSync(imp.path, path.dirname(file));
          if (!path.isAbsolute(raw)) return null;
          resolved = realpathSync(raw);
        } catch {
          return null;
        }
      }
      if (isPackage(resolved)) {
        if (!last.depEntries[resolved]) return null;
        own.set(imp.path, { path: resolved, external: false, kind: imp.kind });
        continue;
      }
      if (!JS.test(resolved) || isLazyProse(resolved)) return null;
      own.set(imp.path, { path: resolved, external: false, kind: imp.kind });
      if (!last.edges.has(resolved) && !newEdges.has(resolved) && !newTexts.has(resolved)) {
        if (added.length >= 16) return null;
        const targetStamp = fileStampSync(resolved);
        if (!targetStamp) return null;
        const targetText = await Bun.file(resolved).text().catch(() => null);
        if (targetText === null || targetText.includes("import.meta.glob")) return null;
        const dir = path.dirname(resolved);
        if (!last.dirStamps.has(dir) && !newDirStamps.has(dir)) {
          const ds = dirStampSync(dir);
          if (!ds) return null;
          newDirStamps.set(dir, ds);
        }
        added.push(resolved);
        newTexts.set(resolved, targetText);
        newStamps.set(resolved, targetStamp);
        queue.push({ file: resolved, text: targetText, stamp: targetStamp });
      }
    }
    newEdges.set(file, own);
    newImports.set(file, JSON.stringify([impSig, []]));
  }

  // Validate every newly added/changed named/default import binding against local target exports BEFORE mutating `last`.
  // Any missing export, star re-export, or CJS target falls back to the full Bun.build linker.
  const exportCache = new Map<string, Set<string> | null>();
  const getTargetText = (target: string) => newTexts.get(target) ?? last.text.get(target);
  for (const [file, own] of newEdges) {
    const prevText = last.text.get(file);
    if (!validateNewBindings(file, prevText, newTexts.get(file)!, own, getTargetText, exportCache)) return null;
  }

  const prevSources = new Set(last.sources);

  // Commit incremental graph updates
  for (const [file, own] of newEdges) last.edges.set(file, own);
  for (const [file, text] of newTexts) last.text.set(file, text);
  for (const [file, stamp] of newStamps) last.fileStamps.set(file, stamp);
  for (const [file, sig] of newImports) last.imports.set(file, sig);
  for (const [dir, ds] of newDirStamps) last.dirStamps.set(dir, ds);
  for (const file of added) last.formats.set(file, "esm");

  // Recompute reachability from entry and diff against ALL previous + candidate files so no orphan
  // entry remains indexed in any map (e.g. removing A->B while adding B->C in the same batch).
  const reachable = new Set<string>();
  const stack = [last.entry];
  while (stack.length > 0) {
    const f = stack.pop()!;
    if (reachable.has(f)) continue;
    const own = last.edges.get(f);
    if (!own) continue;
    reachable.add(f);
    for (const edge of own.values()) {
      if (!edge.external && !isPackage(edge.path) && !reachable.has(edge.path)) stack.push(edge.path);
    }
  }

  const removed: string[] = [];
  const allKnown = new Set<string>([...prevSources, ...added, ...newEdges.keys()]);
  for (const file of allKnown) {
    if (!reachable.has(file)) {
      if (prevSources.has(file)) removed.push(file);
      last.edges.delete(file);
      last.formats.delete(file);
      last.text.delete(file);
      last.fileStamps.delete(file);
      last.imports.delete(file);
      delete last.nodes[file];
    }
  }

  // Materialize every changed or newly reachable node, and keep dirStamps aligned with live sources.
  const touched: string[] = [];
  const liveDirs = new Set<string>();
  for (const file of reachable) {
    liveDirs.add(path.dirname(file));
    if (changedSet.has(file) || !prevSources.has(file) || !last.nodes[file]) {
      last.nodes[file] = computeNode(last, file);
      touched.push(file);
    }
  }
  for (const dir of [...last.dirStamps.keys()]) {
    if (!liveDirs.has(dir)) last.dirStamps.delete(dir);
  }

  if (added.length > 0 || removed.length > 0) {
    last.sources = [...reachable];
    const pkgInputs = last.inputs.filter((f) => isPackage(f));
    last.inputs = [...last.sources, ...pkgInputs];
  }

  return { touched, removed };
}

async function wholeGraph(spec: UiBuildSpec): Promise<GraphPass> {
  const key = JSON.stringify([spec, uiBuildMode()]);
  const last = lastGraph;
  if (last && last.key === key && fileStampSync(LOCKFILE) === last.lockStamp) {
    let reusable = true;
    const now = Date.now();
    for (const [dir, prev] of last.dirStamps) {
      try {
        const s = statSync(dir);
        if (!s.isDirectory()) { reusable = false; break; }
        // POSIX updates dir mtime on any create/delete/rename; also check recent dirs within 1s against coarse clocks.
        if (s.mtimeMs !== prev.mtimeMs || now - prev.mtimeMs < 1000) {
          const names = readdirSync(dir).sort().join("\0");
          if (names !== prev.names) { reusable = false; break; }
          prev.mtimeMs = s.mtimeMs;
        }
      } catch {
        reusable = false;
        break;
      }
    }
    const changed: string[] = [];
    if (reusable) {
      for (const [file, stamp] of last.fileStamps) {
        if (fileStampSync(file) === stamp) continue;
        if (!JS.test(file)) { reusable = false; break; }
        changed.push(file);
      }
    }
    if (reusable) {
      if (changed.length === 0) {
        return { graph: last, changed: [], edgesChanged: false, removed: [], fullRebuild: false };
      }
      // Stamped before reading: a write landing during the read shows as a change next time.
      const stamps = changed.map(fileStampSync);
      const texts = await Promise.all(changed.map(textOf));
      let anyImportChanged = false;
      const nextImports: string[] = new Array(changed.length);
      for (let i = 0; i < changed.length; i++) {
        const file = changed[i]!;
        let prevSig = last.imports.get(file);
        if (prevSig === undefined) {
          prevSig = importsOf(file, last.text.get(file) ?? "");
          last.imports.set(file, prevSig);
        }
        const sig = importsOf(file, texts[i]!);
        nextImports[i] = sig;
        if (sig !== prevSig) anyImportChanged = true;
      }
      if (!anyImportChanged) {
        let linkValid = true;
        const exportCache = new Map<string, Set<string> | null>();
        const changedTexts = new Map<string, string>();
        for (let i = 0; i < changed.length; i++) changedTexts.set(changed[i]!, texts[i]!);
        const getTargetText = (target: string) => changedTexts.get(target) ?? last.text.get(target);
        for (let i = 0; i < changed.length; i++) {
          const file = changed[i]!;
          const prevText = last.text.get(file) ?? "";
          const nextText = texts[i]!;
          if (removedAnyExport(file, prevText, nextText)) {
            linkValid = false;
            break;
          }
          const own = last.edges.get(file);
          if (own && !validateNewBindings(file, prevText, nextText, own, getTargetText, exportCache)) {
            linkValid = false;
            break;
          }
        }
        if (linkValid) {
          for (let i = 0; i < changed.length; i++) {
            const file = changed[i]!;
            last.text.set(file, texts[i]!);
            last.fileStamps.set(file, stamps[i]!);
            last.nodes[file] = computeNode(last, file);
          }
          return { graph: last, changed, edgesChanged: false, removed: [], fullRebuild: false };
        }
      } else {
        const inc = await tryIncrementalEdgeUpdate(last, changed, texts, stamps, spec);
        if (inc) {
          return { graph: last, changed: inc.touched, edgesChanged: true, removed: inc.removed, fullRebuild: false };
        }
      }
    }
  }

  const cwd = process.cwd();
  const abs = (p: string) => path.resolve(cwd, p);
  for (let attempt = 1; ; attempt++) {
    const pass = await readWholeGraph(spec, key, abs);
    // A source saved while the pass ran may have given Bun its old imports and the cache its new
    // text: those never agree again (the next pass compares imports with this text). Read it all again.
    if (pass.savedDuring && attempt < 3) continue;
    // Still moving after three passes: this build uses it, the next one reads the graph afresh.
    lastGraph = pass.savedDuring ? null : pass.graph;
    return { graph: pass.graph, changed: pass.graph.sources, edgesChanged: true, removed: [], fullRebuild: true };
  }
}

async function readWholeGraph(spec: UiBuildSpec, key: string, abs: (p: string) => string): Promise<{ graph: Graph; savedDuring: boolean }> {
  const startedAt = Date.now();
  const whole = await Bun.build({ ...options(spec), entrypoints: [spec.entry], external: spec.external, plugins: [viteCompat], metafile: true } as Parameters<typeof Bun.build>[0]);
  if (!whole.success) throw new AggregateError(whole.logs, whole.logs.map(String).join("\n"));
  const meta = (whole as unknown as { metafile: Meta }).metafile;
  const edges = new Map<string, Map<string, Edge>>();
  const formats = new Map<string, string>();
  for (const [file, input] of Object.entries(meta.inputs)) {
    const own = new Map<string, Edge>();
    for (const i of input.imports) {
      if (!i.original) continue;
      own.set(i.original, { path: i.external ? i.path : abs(i.path), external: !!i.external, kind: i.kind });
    }
    edges.set(abs(file), own);
    formats.set(abs(file), input.format ?? "esm");
  }
  const allInputs = [...edges.keys()];
  const sources = allInputs.filter((file) => !isPackage(file));
  const stamps = sources.map(fileStampSync);
  const texts = await Promise.all(sources.map(textOf));

  const packages = new Set<string>();
  for (const file of sources) for (const edge of edges.get(file)!.values()) if (!edge.external && isPackage(edge.path)) packages.add(edge.path);
  const depList = [...packages].sort();
  const lockStamp = fileStampSync(LOCKFILE);
  const depsHash = hashOf(`${uiBuildMode()}\n${lockStamp}\n${depList.join("\n")}`);
  const depEntries: DepsInfo["entries"] = {};
  depList.forEach((file, n) => (depEntries[file] = { name: `d${n}`, cjs: formats.get(file) === "cjs" }));

  const graph: Graph = {
    id: ++nextGraphId,
    key,
    entry: path.resolve(spec.entry),
    edges,
    formats,
    inputs: allInputs,
    sources,
    fileStamps: new Map(),
    dirStamps: new Map(),
    lockStamp,
    imports: new Map(),
    text: new Map(),
    depsHash,
    depList,
    depEntries,
    nodes: {},
  };
  const folders = new Set<string>();
  for (let n = 0; n < sources.length; n++) {
    const file = sources[n]!;
    graph.text.set(file, texts[n]!);
    graph.fileStamps.set(file, stamps[n]!);
    folders.add(path.dirname(file));
    graph.nodes[file] = computeNode(graph, file);
  }
  for (const folder of folders) {
    const ds = dirStampSync(folder);
    if (ds) graph.dirStamps.set(folder, ds);
  }
  // Stamped again after the texts: a save anywhere from Bun's read to the text's shows here.
  const savedDuring = sources.some((file) => Number.parseFloat(fileStampSync(file)) >= startedAt);
  return { graph, savedDuring };
}

/** Builds what the host lacks; throws the build's errors. */
export async function buildModules(spec: UiBuildSpec, request: ModulesRequest): Promise<ModulesBuild> {
  const pass = await wholeGraph(spec);
  const { graph: g, changed, edgesChanged, removed, fullRebuild } = pass;

  const canDelta =
    !fullRebuild &&
    Boolean(request.syncToken) &&
    lastSync !== null &&
    request.syncToken === lastSync.token &&
    g.id === lastSync.graphId &&
    request.deps === g.depsHash;

  let needed: string[];
  if (canDelta) {
    needed = changed.filter((file) => g.nodes[file] && lastSync!.hashes.get(file) !== g.nodes[file]!.hash);
  } else {
    needed = g.sources.filter((file) => request.have[file] !== g.nodes[file]!.hash);
  }

  const code: Record<string, string> = {};
  const names: Record<string, string[]> = {};
  const exports: Record<string, string[]> = {};

  const buildNeededTask = async () => {
    if (needed.length === 0) return;
    const externals = {
      name: "stella-registry-externals",
      setup(build: Bun.PluginBuilder) {
        build.onResolve({ filter: /.*/ }, (args) => {
          if (args.kind === "entry-point-build" || args.kind === "entry-point-run") return undefined;
          const edge = g.edges.get(args.importer)?.get(args.path);
          if (!edge) return { path: `\0x:${args.path}`, external: true };
          return { path: `\0${tagOf(edge, args.kind)}:${edge.path}`, external: true };
        });
      },
    };
    const root = commonRoot(needed);
    // Each module compiles from the text its hash was made of, never a second read of the file: a
    // save between the two would leave the host running one version while the next build, hashing
    // the file again, believes it has another (a revert to the hashed text then changes nothing).
    const texts = new Map(needed.map((file) => [sourceKey(file), g.text.get(file)]));
    const served = new Set<string>();
    const cachedVite = viteCompatPlugin({
      getSource: (f) => {
        const key = sourceKey(f);
        const text = texts.get(key);
        if (text !== undefined) served.add(key);
        return text;
      },
    });
    const built = await Bun.build({ ...options(spec), entrypoints: needed, plugins: [externals, cachedVite], root } as Parameters<typeof Bun.build>[0]);
    if (!built.success) throw new AggregateError(built.logs, built.logs.map(String).join("\n"));
    const unserved = needed.filter((file) => JS.test(file) && !served.has(sourceKey(file)));
    if (unserved.length > 0) console.error(`[ui] ${unserved.length} module${unserved.length === 1 ? "" : "s"} built from disk, not the hashed text (${path.basename(unserved[0]!)}…): a save during this build may not swap in`);
    const entryOutputs = built.outputs.filter((o) => o.kind === "entry-point");
    const outputTexts = await Promise.all(entryOutputs.map((o) => o.text()));
    const outputs = new Map<string, string>();
    for (let i = 0; i < entryOutputs.length; i++) outputs.set(path.normalize(entryOutputs[i]!.path), outputTexts[i]!);
    for (const file of needed) {
      const rel = path.relative(root, file).replace(/\.[^./\\]+$/, ".js");
      const text = outputs.get(path.normalize(rel));
      if (text === undefined) throw new Error(`no module output for ${file}`);
      const prepared = withLocalComponents(factoryOf(text));
      code[file] = prepared.source;
      if (prepared.names.length > 0) names[file] = prepared.names;
      const declared = declaredExports(prepared.source);
      if (declared.length > 0) exports[file] = declared;
    }
  };

  let depsCode: string | undefined;
  const buildDepsTask = async () => {
    if (request.deps === g.depsHash) return;
    const lines = g.depList.map((file) => `export * as ${g.depEntries[file]!.name} from ${JSON.stringify(file)};`);
    // Outside the sources: a file written among them would change their folders' stamps (ui-cache.ts).
    const entry = path.join(os.tmpdir(), `stella-ui-packages-${process.pid}.js`);
    await Bun.write(entry, lines.join("\n") + "\n");
    try {
      const built = await Bun.build({ ...options(spec), entrypoints: [entry], external: spec.external, plugins: [viteCompat] } as Parameters<typeof Bun.build>[0]);
      if (!built.success) throw new AggregateError(built.logs, built.logs.map(String).join("\n"));
      depsCode = factoryOf(await built.outputs[0]!.text());
    } finally {
      await Bun.file(entry).delete().catch(() => {});
    }
  };

  await Promise.all([buildNeededTask(), buildDepsTask()]);

  const helpers = shareHelpers(code, request.helpers ?? null);
  const syncToken = `s${++nextSyncId}`;

  if (canDelta) {
    const deltaGraph: Record<string, ModuleNode> = {};
    for (const file of changed) {
      const node = g.nodes[file];
      if (node) {
        deltaGraph[file] = node;
        lastSync!.hashes.set(file, node.hash);
      }
    }
    for (const file of removed) lastSync!.hashes.delete(file);
    lastSync!.token = syncToken;
    return {
      entry: g.entry,
      delta: true,
      edgesChanged,
      removed: removed.length > 0 ? removed : undefined,
      syncToken,
      graph: deltaGraph,
      code,
      names,
      exports,
      helpers,
      deps: { hash: g.depsHash, entries: edgesChanged ? g.depEntries : {} },
      inputs: edgesChanged ? g.inputs : [],
    };
  }

  const hashes = new Map<string, string>();
  for (const file of g.sources) hashes.set(file, g.nodes[file]!.hash);
  lastSync = { token: syncToken, graphId: g.id, depsHash: g.depsHash, hashes };

  return {
    entry: g.entry,
    syncToken,
    graph: g.nodes,
    code,
    names,
    exports,
    helpers,
    deps: { hash: g.depsHash, entries: g.depEntries, code: depsCode },
    inputs: g.inputs,
  };
}

const FACTORY_HEAD = "(function(exports, require, module, __filename, __dirname) {";
type PreludeStatement = { name: string; text: string; hash: string; bare: boolean };
type Prelude = { statements: PreludeStatement[]; rest: string };

const helperHashCache = new Map<string, string>();
const helperHash = (text: string) => {
  let h = helperHashCache.get(text);
  if (h === undefined) {
    h = Bun.hash(text).toString(36);
    if (helperHashCache.size < 2048) helperHashCache.set(text, h);
  }
  return h;
};

/** The helper declarations Bun opens every CJS output with, and what follows them (zero-copy for `rest`). */
function splitPrelude(source: string): Prelude | null {
  if (!source.startsWith(FACTORY_HEAD)) return null;
  const statements: PreludeStatement[] = [];
  let pos = FACTORY_HEAD.length;
  const len = source.length;
  while (pos < len) {
    let nl = source.indexOf("\n", pos);
    if (nl < 0) nl = len;
    const line = source.slice(pos, nl);
    const name = /^(?:var|function) (__[\w$]+)/.exec(line)?.[1];
    if (!name) break;
    const stmtStart = pos;
    pos = nl < len ? nl + 1 : len;
    let stmtEnd = nl;
    while (pos < len) {
      let nextNl = source.indexOf("\n", pos);
      if (nextNl < 0) nextNl = len;
      const ch = source.charCodeAt(pos);
      // Matches `/^(\s|[}\]);])/` without slicing the line unless needed.
      if (ch === 32 || ch === 9 || ch === 13 || ch === 125 || ch === 93 || ch === 41 || ch === 59) {
        stmtEnd = nextNl;
        pos = nextNl < len ? nextNl + 1 : len;
      } else {
        break;
      }
    }
    const text = source.slice(stmtStart, stmtEnd);
    statements.push({ name, text, hash: helperHash(text), bare: /^var __[\w$]+;$/.test(text) });
  }
  return statements.length > 0 ? { statements, rest: source.slice(pos) } : null;
}

/**
 * Takes the helper preludes out of `code`'s factories where every helper is one the host shares
 * (`known`; null: the ones these factories agree on, sent along as code). A factory then reads
 * them from `require.helpers`.
 */
function shareHelpers(code: Record<string, string>, known: Record<string, string> | null): HelpersInfo {
  const entries = Object.entries(code);
  if (entries.length === 0) return { hashes: known ?? {} };
  const preludes = new Map<string, Prelude>();
  for (let i = 0; i < entries.length; i++) {
    const [file, source] = entries[i]!;
    const prelude = splitPrelude(source);
    if (prelude) preludes.set(file, prelude);
  }
  let shared: Record<string, string>;
  let helpersCode: string | undefined;
  if (known) {
    shared = known;
  } else {
    const texts = new Map<string, { text: string; hash: string; bare: boolean }>();
    const differs = new Set<string>();
    for (const prelude of preludes.values()) {
      for (const { name, text, hash, bare } of prelude.statements) {
        const seen = texts.get(name);
        if (!seen) texts.set(name, { text, hash, bare });
        else if (seen.text !== text) differs.add(name);
      }
    }
    for (const name of differs) texts.delete(name);
    shared = Object.fromEntries([...texts].map(([name, { hash }]) => [name, hash]));
    const values = [...texts].filter(([, { bare }]) => !bare).map(([name]) => name);
    helpersCode = `(function() {\n${[...texts.values()].map(({ text }) => text).join("\n")}\nreturn { ${values.join(", ")} };\n})`;
  }
  for (const [file, { statements, rest }] of preludes) {
    let ok = true;
    let hasBare = false;
    for (let i = 0; i < statements.length; i++) {
      const s = statements[i]!;
      if (shared[s.name] !== s.hash) { ok = false; break; }
      if (s.bare) hasBare = true;
    }
    if (!ok) continue;
    if (hasBare && statements.some((s) => s.bare && rest.includes(s.name))) continue;
    const values = hasBare ? statements.filter((s) => !s.bare).map((s) => s.name) : statements.map((s) => s.name);
    code[file] = `${FACTORY_HEAD}var { ${values.join(", ")} } = require.helpers;\n${rest}`;
  }
  return { hashes: shared, code: helpersCode };
}

/** The `(function (exports, require, module, __filename, __dirname) {...})` of a Bun CJS output, its dynamic imports through the registry. */
function factoryOf(text: string): string {
  const start = text.indexOf("(function(");
  const body = start >= 0 ? text.slice(start) : `(function(exports, require, module, __filename, __dirname) {${text}\n})`;
  // A tagged id is an ES module's facade (ui-registry.ts), so its default import is its `default`, not Node's whole-module default.
  const dyn = body.includes('import("\\x00') ? body.replaceAll('import("\\x00', 'require.dynamic("\\x00') : body;
  return dyn.includes("__toESM(") ? dyn.replace(/__toESM\((require\("\\x00[mid]:[^"]*"\)), 1\)/g, "__toESM($1)") : dyn;
}

/** Its JSX of its own top-level components goes through `require.component` (ui-registry.ts), so they swap in place too. */
function withLocalComponents(source: string): { source: string; names: string[] } {
  const names = new Set([...source.matchAll(TOP_LEVEL_COMPONENT)].map((m) => m[1]!));
  if (names.size === 0) return { source, names: [] };
  if (!source.includes("jsx") && !source.includes("createElement")) return { source, names: [...names] };
  return { source: source.replace(JSX_TYPE, (all, fn, close, name, comma) => (names.has(name) ? `${fn}${close}(require.component(${name}, "${name}")${comma}` : all)), names: [...names] };
}

function commonRoot(files: string[]): string {
  let root = path.dirname(files[0]!);
  for (const file of files) while (!file.startsWith(root + path.sep)) root = path.dirname(root);
  return root;
}

/**
 * Writes `build` (every module) as bytecode files in `outdir`: `boot.js` with what the entry
 * reaches by static imports, and one file per `import()` target with what only it reaches.
 */
export async function writeModulesFiles(build: ModulesBuild, outdir: string): Promise<{ file: string } | null> {
  const reach = (from: string, seen: Set<string>, skip: Set<string>) => {
    const stack = [from];
    while (stack.length > 0) {
      const file = stack.pop()!;
      if (seen.has(file) || skip.has(file) || !build.graph[file]) continue;
      seen.add(file);
      for (const id of build.graph[file]!.imports) if (id[0] === "m") stack.push(id.slice(2));
    }
    return seen;
  };
  const boot = reach(build.entry, new Set(), new Set());
  const groups: string[][] = [];
  const assigned = new Set(boot);
  for (let grew = true; grew; ) {
    grew = false;
    for (const file of [...assigned]) {
      for (const id of build.graph[file]!.imports) {
        const target = id.slice(2);
        if (id[0] !== "i" || assigned.has(target) || !build.graph[target]) continue;
        const group = [...reach(target, new Set(), assigned)];
        for (const member of group) assigned.add(member);
        groups.push(group);
        grew = true;
      }
    }
  }
  const lazy: Record<string, string> = {};
  groups.forEach((group, n) => { for (const file of group) lazy[file] = `lazy-${n}.js`; });
  const object = (files: string[], extra: string[] = []) =>
    `{\n${[...extra, ...files.map((file) => `${JSON.stringify(file)}: ${build.code[file]}`)].join(",\n")}\n}`;
  const bootFiles = [...boot];
  const bootSource = [
    `module.exports = {`,
    `entry: ${JSON.stringify(build.entry)},`,
    `graph: ${JSON.stringify(build.graph)},`,
    `deps: ${JSON.stringify({ hash: build.deps.hash, entries: build.deps.entries })},`,
    `lazy: ${JSON.stringify(lazy)},`,
    `names: ${JSON.stringify(build.names)},`,
    `exports: ${JSON.stringify(build.exports ?? {})},`,
    `helpers: ${JSON.stringify(build.helpers?.hashes ?? {})},`,
    `factories: ${object(bootFiles, [`${JSON.stringify(DEPS_KEY)}: ${build.deps.code}`, ...(build.helpers?.code ? [`${JSON.stringify(HELPERS_KEY)}: ${build.helpers.code}`] : [])])}`,
    `};`,
  ].join("\n");
  const files: Array<{ name: string; source: string; modules: string[] }> = [{ name: "boot.js", source: bootSource, modules: [DEPS_KEY, HELPERS_KEY, ...bootFiles] }];
  groups.forEach((group, n) => files.push({ name: `lazy-${n}.js`, source: `module.exports = ${object(group)};`, modules: group }));

  const src = path.join(outdir, ".src");
  const lines: ModulesLines = {};
  try {
    for (const file of files) {
      const input = path.join(src, file.name);
      await Bun.write(input, file.source);
      const url = `${path.join(outdir, file.name)}?swapfile`;
      const built = await Bun.build({
        entrypoints: [input],
        outdir,
        target: "bun",
        format: "cjs",
        bytecode: true,
        footer: `//# sourceURL=${url}`,
        plugins: [{ name: "stella-registry-ids", setup(b: Bun.PluginBuilder) { b.onResolve({ filter: /^\0|^[a-z]:/ }, (args) => ({ path: args.path, external: true })); } }],
      } as Parameters<typeof Bun.build>[0]);
      if (!built.success) throw new AggregateError(built.logs, built.logs.map(String).join("\n"));
      const text = await Bun.file(path.join(outdir, file.name)).text();
      const starts: Record<string, number> = {};
      const lineAt = lineIndex(text);
      for (const module of file.modules) {
        const at = text.indexOf(`${JSON.stringify(module)}: `);
        if (at >= 0) starts[module] = lineAt(at);
      }
      lines[file.name] = { url, starts };
    }
  } finally {
    await import("node:fs/promises").then((fs) => fs.rm(src, { recursive: true, force: true })).catch(() => {});
  }
  await Bun.write(path.join(outdir, MODULES_LINES), JSON.stringify(lines));
  return { file: path.join(outdir, "boot.js") };
}

const lineIndex = (text: string) => {
  const breaks: number[] = [];
  for (let at = text.indexOf("\n"); at >= 0; at = text.indexOf("\n", at + 1)) breaks.push(at);
  return (offset: number) => {
    let lo = 0;
    let hi = breaks.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (breaks[mid]! < offset) lo = mid + 1;
      else hi = mid;
    }
    return lo + 1;
  };
};
