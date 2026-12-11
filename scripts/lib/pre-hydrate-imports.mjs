// The pre-hydrate import graph of the Rune host: host/main.tsx's static imports and every literal dynamic import()
// (but main's own `./app`, which a fresh install loads from its prebuilt host bundle), followed through the app tree.
// A fresh app bundle has no workspace node_modules until hydrate (only the early packages it carries), so a bare
// specifier here that doesn't resolve inside the tree is a first launch that crashes or waits for hydrate.
// Runs on Bun (Bun.Transpiler).
import { existsSync, readFileSync, statSync } from "node:fs";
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
 * @param {string} root the app tree (a fresh install's app folder: tracked files and the bundle's outputs, no hydrate)
 * @returns {{ files: number, unresolved: Array<{ from: string, specifier: string, chain: string[] }> }}
 */
export function preHydrateImportProblems(root) {
  root = path.resolve(root);
  const entry = path.join(root, "packages", "desktop-rune", "host", "main.tsx");
  if (!isFile(entry)) return { files: 0, unresolved: [{ from: "packages/desktop-rune/host/main.tsx", specifier: "(missing)", chain: [] }] };
  const rel = (file) => path.relative(root, file).split(path.sep).join("/");
  const parent = new Map([[entry, null]]);
  const queue = [entry];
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
      if (file === entry && kind === "dynamic-import" && specifier === "./app") continue;
      if (specifier.startsWith("node:") || specifier === "bun" || specifier.startsWith("bun:")) continue;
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

if (import.meta.main) {
  const root = process.argv[2] || process.cwd();
  const { files, unresolved } = preHydrateImportProblems(root);
  for (const { from, specifier, chain } of unresolved) console.log(`${from} -> ${specifier}\n    via ${chain.join(" -> ")}`);
  console.log(`${files} files, ${unresolved.length} unresolved`);
  process.exit(unresolved.length ? 1 : 0);
}