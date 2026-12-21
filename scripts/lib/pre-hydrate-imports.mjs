// The pre-hydrate import graph of the Rune host: host/main.tsx's static imports and every literal dynamic import()
// (but main's own `./app`, which a fresh install loads from its prebuilt host bundle), followed through the app tree.
// A fresh app bundle has no workspace node_modules until hydrate (only the early packages it carries), so a bare
// specifier here that doesn't resolve inside the tree is a first launch that crashes or waits for hydrate.
// Runs on Bun (Bun.Transpiler).
import { existsSync, mkdtempSync, readdirSync, readFileSync, statSync } from "node:fs";
import { builtinModules } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";

const SOURCE = /\.(?:[cm]?[jt]s|[jt]sx)$/;
const ASSET = /\.(?:css|json|svg|png|webp|ttf|txt|wasm)$/;
const isFile = (file) => {
  try {
    return statSync(file).isFile();
  } catch {
    return false;
  }
};

const resolveFile = (base) => {
  if (/\.[cm]?js$/.test(base)) {
    for (const ext of [".ts", ".tsx"]) {
      const file = base.replace(/\.[cm]?js$/, ext);
      if (isFile(file)) return file;
    }
  }
  for (const suffix of ["", ".ts", ".tsx", ".js", ".mjs", ".cjs", "/index.ts", "/index.tsx", "/index.js", "/index.mjs"]) {
    if (isFile(base + suffix)) return base + suffix;
  }
  return null;
};

const packageName = (specifier) => specifier.split("/").slice(0, specifier.startsWith("@") ? 2 : 1).join("/");

/** A bare specifier resolves only through a node_modules folder inside the tree: never one above it. */
const resolveBare = (root, specifier, fromDir) => {
  const name = packageName(specifier);
  for (let dir = fromDir; ; dir = path.dirname(dir)) {
    const pkg = path.join(dir, "node_modules", name);
    if (existsSync(path.join(pkg, "package.json"))) {
      try {
        return Bun.resolveSync(specifier, dir);
      } catch {
        return null;
      }
    }
    if (dir === root || path.dirname(dir) === dir) return null;
  }
};

/**
 * Follows the import graph of source files from `entries` (static imports and literal dynamic imports) through the
 * tree: a bare specifier that doesn't resolve to a package inside `root` is a load that fails without hydrate.
 *
 * @param {string} root
 * @param {string[]} entries absolute paths
 * @param {{ skip?: (file: string, specifier: string, kind: string) => boolean }} [options]
 * @returns {{ files: number, unresolved: Array<{ from: string, specifier: string, chain: string[] }> }}
 */
export function importGraphProblems(root, entries, options = {}) {
  root = path.resolve(root);
  const rel = (file) => path.relative(root, file).split(path.sep).join("/");
  const parent = new Map(entries.map((entry) => [entry, null]));
  const queue = [...entries];
  const unresolved = [];
  const chainOf = (file) => {
    const chain = [];
    for (let at = file; at; at = parent.get(at)) chain.unshift(rel(at));
    return chain;
  };
  while (queue.length) {
    const file = queue.shift();
    if (file.split(path.sep).includes("node_modules") || !SOURCE.test(file)) continue;
    const loader = file.endsWith(".tsx") ? "tsx" : file.endsWith(".jsx") ? "jsx" : /\.[cm]?ts$/.test(file) ? "ts" : "js";
    let imports;
    try {
      imports = new Bun.Transpiler({ loader }).scan(readFileSync(file, "utf8")).imports;
    } catch (error) {
      unresolved.push({ from: rel(file), specifier: `(unparsable: ${error instanceof Error ? error.message : error})`, chain: chainOf(file) });
      continue;
    }
    for (const { path: specifier, kind } of imports) {
      if (kind === "require-resolve") continue;
      if (options.skip?.(file, specifier, kind)) continue;
      if (isBuiltin(specifier)) continue;
      const relative = specifier.startsWith(".") || path.isAbsolute(specifier);
      const found = relative ? resolveFile(path.resolve(path.dirname(file), specifier)) : resolveBare(root, specifier, path.dirname(file));
      if (!found) {
        if (!(relative && ASSET.test(specifier))) unresolved.push({ from: rel(file), specifier, chain: chainOf(file) });
        continue;
      }
      if (!parent.has(found)) {
        parent.set(found, file);
        queue.push(found);
      }
    }
  }
  return { files: parent.size, unresolved };
}

/**
 * @param {string} root the app tree (a fresh install's app folder: tracked files and the bundle's outputs, no hydrate)
 * @returns {{ files: number, unresolved: Array<{ from: string, specifier: string, chain: string[] }> }}
 */
export function preHydrateImportProblems(root) {
  root = path.resolve(root);
  const entry = path.join(root, "packages", "desktop-rune", "host", "main.tsx");
  if (!isFile(entry)) return { files: 0, unresolved: [{ from: "packages/desktop-rune/host/main.tsx", specifier: "(missing)", chain: [] }] };
  return importGraphProblems(root, [entry], {
    skip: (file, specifier, kind) => file === entry && kind === "dynamic-import" && specifier === "./app",
  });
}

const BUILTINS = new Set(builtinModules.flatMap((name) => [name, `node:${name}`]));
let emptyDir = "";
/** Node's and Bun's own modules (Bun answers `ws`, `undici` and the like itself): never in a node_modules. */
const isBuiltin = (specifier) => {
  if (BUILTINS.has(specifier) || specifier.startsWith("node:") || specifier === "bun" || specifier.startsWith("bun:")) return true;
  emptyDir ||= mkdtempSync(path.join(tmpdir(), "stella-builtins-"));
  try {
    return !path.isAbsolute(Bun.resolveSync(specifier, emptyDir));
  } catch {
    return false;
  }
};

/** Literal imports and requires of a built (bundled) file: what it loads when it runs. */
const builtImports = (code) => {
  const transpiler = new Bun.Transpiler({ loader: "js" });
  const seen = new Map();
  for (const { path: specifier, kind } of [...transpiler.scan(code).imports, ...transpiler.scanImports(code)]) {
    if (kind !== "require-resolve" && !seen.has(specifier)) seen.set(specifier, kind);
  }
  return [...seen.keys()];
};

const walkFiles = (dir, out = []) => {
  let entries = [];
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walkFiles(full, out);
    else if (/\.[cm]?js$/.test(entry.name)) out.push(full);
  }
  return out;
};

/**
 * Sources a finished app loads from its tree at run time (not from a bundle) by a computed path, so no bundle names
 * them as an import: each one's import graph must resolve inside the app too.
 */
export const SOURCE_LOADED_ENTRIES = ["packages/views/src/runtime.gen.ts"];

/**
 * Whether a finished app (scripts/build-app-bundle.mjs: no hydrate, no install, no build on the user's machine) carries
 * everything its built files load: every import of the Rune host and UI boot bundles and of the runtime worker's build
 * and its chunks resolves inside `root` (a package in one of its node_modules folders, or a file), every chunk the
 * worker build names is there, and the sources it loads from the tree import only what the tree has.
 *
 * @param {string} root the unpacked app
 * @param {{ bytecodeDir: string }} options the worker build's folder, relative to root
 * @returns {{ files: number, problems: Array<{ from: string, specifier: string, chain?: string[] }> }}
 */
export function completeAppBundleProblems(root, { bytecodeDir }) {
  root = path.resolve(root);
  const rel = (file) => path.relative(root, file).split(path.sep).join("/");
  const problems = [];
  const sources = new Set();
  const built = [
    ...walkFiles(path.join(root, "packages", "desktop-rune", ".cache", "host")),
    ...walkFiles(path.join(root, "packages", "desktop-rune", ".cache", "ui")),
  ];
  const bytecode = path.join(root, bytecodeDir);
  let current = null;
  try {
    current = JSON.parse(readFileSync(path.join(bytecode, "current.json"), "utf8"));
  } catch {
    problems.push({ from: `${bytecodeDir}/current.json`, specifier: "(missing or unreadable)" });
  }
  const chunks = current?.chunksDir ? path.join(bytecode, current.chunksDir) : null;
  if (current) {
    if (!current.file || !isFile(path.join(bytecode, current.file))) problems.push({ from: `${bytecodeDir}/current.json`, specifier: `(no ${current.file})` });
    else built.push(path.join(bytecode, current.file));
    if (chunks) built.push(...walkFiles(chunks));
  }
  for (const file of built) {
    const code = readFileSync(file, "utf8").replace(/^#![^\n]*/, "");
    let specifiers;
    try {
      specifiers = builtImports(code);
    } catch (error) {
      problems.push({ from: rel(file), specifier: `(unparsable: ${error instanceof Error ? error.message : error})` });
      continue;
    }
    for (const specifier of specifiers) {
      // The Rune host's own module names (host/services/hermes-modules.ts), answered by its loader.
      if (specifier.startsWith("@stella-kernel/") || isBuiltin(specifier)) continue;
      const relative = specifier.startsWith(".") || path.isAbsolute(specifier);
      const found = relative ? resolveFile(path.resolve(path.dirname(file), specifier)) : resolveBare(root, specifier, path.dirname(file));
      if (!found) problems.push({ from: rel(file), specifier });
      else if (SOURCE.test(found) && !found.split(path.sep).includes("node_modules") && !found.startsWith(path.dirname(file))) sources.add(found);
    }
    if (chunks && file.startsWith(bytecode)) {
      for (const [, chunk] of code.matchAll(/__stellaRuntimeChunk\(\s*"([^"]+)"\s*\)/g)) {
        if (!existsSync(path.join(chunks, chunk))) problems.push({ from: rel(file), specifier: `chunk ${chunk}` });
      }
    }
  }
  // Files the host and UI look up in a package while they run (the PDF viewer's pdf.js), which no import names.
  for (const dir of ["ui", "host"]) {
    const home = path.join(root, "packages", "desktop-rune", dir);
    for (const name of existsSync(home) ? readdirSync(home, { recursive: true }) : []) {
      const file = path.join(home, name);
      if (!SOURCE.test(file) || !isFile(file)) continue;
      for (const [, specifier] of readFileSync(file, "utf8").matchAll(/\bBun\.resolveSync\(\s*"([^"./][^"]*)"/g)) {
        if (!resolveBare(root, specifier, path.dirname(file))) problems.push({ from: rel(file), specifier });
      }
    }
  }
  for (const entry of SOURCE_LOADED_ENTRIES) {
    const file = path.join(root, entry);
    if (isFile(file)) sources.add(file);
    else problems.push({ from: "(loaded from the tree)", specifier: entry });
  }
  const graph = importGraphProblems(root, [...sources]);
  problems.push(...graph.unresolved);
  return { files: built.length + graph.files, problems };
}
if (import.meta.main) {
  const root = process.argv[2] || process.cwd();
  const { files, unresolved } = preHydrateImportProblems(root);
  for (const { from, specifier, chain } of unresolved) console.log(`${from} -> ${specifier}\n    via ${chain.join(" -> ")}`);
  console.log(`${files} files, ${unresolved.length} unresolved`);
  process.exit(unresolved.length ? 1 : 0);
}