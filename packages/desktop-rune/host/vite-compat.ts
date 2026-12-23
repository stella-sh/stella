import type { BunPlugin } from "bun";
import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { atAppRoot, fromRoot, MODULE_PATHS, relocateModulePaths } from "../../../scripts/lib/module-paths.mjs";
import { uiBuildMode } from "./services/ui-mode";
import { getWorkspaceMap, resolveWorkspaceIn, WORKSPACE_SPECIFIER } from "./services/workspace-packages";

export const UI_SRC = resolve(import.meta.dir, "../ui");
export const REPO_ROOT = resolve(import.meta.dir, "../../..");
const STORE_HOIST = join(REPO_ROOT, "node_modules", ".bun");
const AT_APP = atAppRoot(REPO_ROOT);
const assetUrl = (path: string) => `export default ${AT_APP.url(fromRoot(REPO_ROOT, path))};`;
/**
 * A lazily imported JSON file, read from the app folder when it is imported. The path is a call Bun
 * can't resolve at build time, so the bundle doesn't carry every file a glob names: `AT_APP.path`'s
 * literal fallback put all 28 of desktop-ui's locale catalogs (5.5 MB of JSON, 7.3 MB once escaped to
 * ASCII) into the UI boot bundle and its bytecode, resident in the host for good.
 */
const appFileAtRuntime = (path: string) =>
  `(globalThis.__stellaAppPath ?? ((relative) => ${JSON.stringify(`${REPO_ROOT}/`)} + relative))(${JSON.stringify(fromRoot(REPO_ROOT, path))})`;

export const LAZY_PROSE_CONTRACTS: Readonly<Record<string, { eager?: readonly string[] }>> = {
  "packages/contracts/meet-stella-guide.ts": {},
  "packages/contracts/meet-stella-guide-view.ts": { eager: ["MEET_STELLA_GUIDE_VIEW_PATH"] },
  "packages/contracts/stella-releases.ts": {},
  "packages/contracts/legal-text.ts": {},
  "packages/contracts/email-page.ts": { eager: ["EMAIL_PAGE_CANVAS"] },
};

let proseScannerInstance: Bun.Transpiler | null = null;
const proseScanner = () => (proseScannerInstance ??= new Bun.Transpiler({ loader: "ts" }));

/**
 * The stub for a lazy prose module, or null to bundle it as usual (a default export, an
 * `export *`, or an eager name that isn't a plain string constant).
 *
 * The module is loaded with a `require` of its own (`createRequire`): the UI module registry's
 * `require` reads `C:` in a Windows path as one of its tags. It is loaded again when its file
 * changed since this process last loaded it, so a swapped-in UI shows an edited release note or
 * legal text rather than the copy an earlier generation cached.
 */
function lazyProseStub(filePath: string, src: string, eager: readonly string[]): string | null {
  if (/^\s*export\s*\*/m.test(src)) return null;
  const { exports } = proseScanner().scan(src);
  if (exports.includes("default")) return null;
  const inline: Record<string, string> = {};
  for (const name of eager) {
    const literal = src.match(new RegExp(`^export const ${name}\\s*=\\s*("(?:[^"\\\\\\n]|\\\\.)*")\\s*;?\\s*$`, "m"))?.[1];
    if (literal === undefined) return null;
    inline[name] = JSON.parse(literal) as string;
  }
  const lazy = exports.filter((name) => !(name in inline));
  return [
    `let _m;`,
    `const _l = () => (_m ??= (() => {`,
    `  const file = ${appFileAtRuntime(filePath)};`,
    `  const loaded = (globalThis.__stellaLazyAppModules ??= new Map());`,
    `  let stamp = "";`,
    `  try { const s = require("node:fs").statSync(file); stamp = s.mtimeMs + ":" + s.size; } catch {}`,
    `  const hit = loaded.get(file);`,
    `  if (hit && hit.stamp === stamp) return hit.exports;`,
    `  const load = require("node:module").createRequire(file);`,
    `  delete load.cache[load.resolve(file)];`,
    `  const mod = load(file);`,
    `  loaded.set(file, { stamp, exports: mod });`,
    `  return mod;`,
    `})());`,
    `Object.defineProperty(exports, "__esModule", { value: true });`,
    ...Object.entries(inline).map(([name, value]) => `exports[${JSON.stringify(name)}] = ${JSON.stringify(value)};`),
    `for (const _k of ${JSON.stringify(lazy)}) Object.defineProperty(exports, _k, { enumerable: true, get: () => _l()[_k] });`,
  ].join("\n");
}
const EXTENSIONS = [".ts", ".tsx", ".js", ".jsx", ".mjs", ".json"];
const ASSET = /\.(png|jpe?g|gif|webp|avif|svg|ico|bmp|woff2?|ttf|otf|mp3|wav|ogg|m4a|mp4|webm|mov|wasm|pdf|txt|md|html)$/i;
const SOURCE = /\.(m?[jt]sx?)$/;

function resolveFile(base: string): string | undefined {
  if (existsSync(base) && statSync(base).isFile()) return base;
  for (const ext of EXTENSIONS) if (existsSync(base + ext)) return base + ext;
  for (const ext of EXTENSIONS) {
    const index = join(base, `index${ext}`);
    if (existsSync(index)) return index;
  }
  return undefined;
}

export function resolveSpecifier(spec: string, importer: string): string | undefined {
  if (spec.startsWith("@/")) return resolveFile(join(UI_SRC, spec.slice(2)));
  if (spec.startsWith("./") || spec.startsWith("../")) return resolveFile(resolve(dirname(importer), spec));
  if (spec.startsWith("/")) return resolveFile(spec);
  return undefined;
}

/** What depends on the server Stella is on. The launcher names it at each start, so a built interface reads these as it
 * starts (ui-env.ts publishServerEnv): a release's holds on Stella's cloud and on someone's own server alike. */
export const SERVER_ENV = ["VITE_STELLA_BACKEND_URL", "VITE_STELLA_SELF_HOSTED", "VITE_STELLA_APPS_AUTH_HOST", "VITE_CANVAS_SHARE_BASE_URL"];
export const SERVER_ENV_GLOBAL = "__stellaServerEnv";

function viteEnv(): Record<string, unknown> {
  const mode = uiBuildMode();
  const env: Record<string, unknown> = { MODE: mode, DEV: mode === "development", PROD: mode === "production", SSR: false, BASE_URL: process.env.STELLA_UI_BASE_URL ?? "/" };
  for (const k of Object.keys(process.env).filter((k) => k.startsWith("VITE_")).sort()) env[k] = process.env[k];
  return env;
}

export function envExpression(): string {
  const literal = JSON.stringify(viteEnv());
  const global = process.env.STELLA_RUNE_ENV_GLOBAL;
  const own = `({...${literal},...globalThis.${SERVER_ENV_GLOBAL}})`;
  return global ? `(globalThis.${global} ?? ${own})` : own;
}

function closeOf(src: string, open: number): number {
  const pairs: Record<string, string> = { "(": ")", "<": ">", "[": "]", "{": "}" };
  const stack = [pairs[src[open]]];
  let quote = "";
  for (let i = open + 1; i < src.length; i++) {
    const c = src[i];
    if (quote) {
      if (c === "\\") i++;
      else if (c === quote) quote = "";
      continue;
    }
    if (c === '"' || c === "'" || c === "`") quote = c;
    else if (c in pairs && (c !== "<" || stack[0] === ">")) stack.unshift(pairs[c]);
    else if (c === stack[0]) {
      stack.shift();
      if (stack.length === 0) return i;
    }
  }
  return -1;
}

type GlobOptions = { eager?: boolean; import?: string; query?: string | Record<string, string>; as?: string };

const slashed = (path: string) => (sep === "\\" ? path.replaceAll("\\", "/") : path);

function expandGlob(file: string, patterns: string[]): Map<string, string> {
  const dir = dirname(file);
  const out = new Map<string, string>();
  const include = patterns.filter((p) => !p.startsWith("!"));
  const exclude = patterns.filter((p) => p.startsWith("!")).map((p) => new Bun.Glob(p.slice(1)));
  for (const pattern of include) {
    const absolute = slashed(pattern.startsWith("/") ? join(UI_SRC, "..", pattern) : resolve(dir, pattern.startsWith("@/") ? join(UI_SRC, pattern.slice(2)) : pattern));
    const wildcard = absolute.search(/[*{[?]/);
    const root = (wildcard < 0 ? absolute : absolute.slice(0, wildcard)).replace(/[^/]*$/, "");
    if (!existsSync(root)) continue;
    const glob = new Bun.Glob(absolute.slice(root.length));
    for (const found of glob.scanSync({ cwd: root, onlyFiles: true })) {
      const match = slashed(found);
      const path = root + match;
      const fromDir = slashed(relative(dir, path));
      const key = pattern.startsWith("./") || pattern.startsWith("../") ? (fromDir.startsWith(".") ? fromDir : `./${fromDir}`) : pattern.startsWith("@/") ? `@/${slashed(relative(UI_SRC, path))}` : `/${slashed(relative(join(UI_SRC, ".."), path))}`;
      if (exclude.some((g) => g.match(key) || g.match(match))) continue;
      out.set(key, path);
    }
  }
  return new Map([...out].sort(([a], [b]) => a.localeCompare(b)));
}

function querySuffix(o: GlobOptions): string {
  if (o.as === "raw" || o.as === "url") return `?${o.as}`;
  if (!o.query) return "";
  if (typeof o.query === "string") return o.query.startsWith("?") ? o.query : `?${o.query}`;
  return `?${new URLSearchParams(o.query)}`;
}

function rewriteGlobs(src: string, file: string, appPaths: boolean): string {
  const hoisted: string[] = [];
  let out = "";
  let at = 0;
  let n = 0;
  for (;;) {
    const hit = src.indexOf("import.meta.glob", at);
    if (hit < 0) break;
    let i = hit + "import.meta.glob".length;
    while (/\s/.test(src[i])) i++;
    if (src[i] === "<") i = closeOf(src, i) + 1;
    while (/\s/.test(src[i])) i++;
    if (src[i] !== "(") {
      out += src.slice(at, i);
      at = i;
      continue;
    }
    const end = closeOf(src, i);
    const [patterns, options = {}] = new Function(`return [${src.slice(i + 1, end)}]`)() as [string | string[], GlobOptions?];
    const files = expandGlob(file, Array.isArray(patterns) ? patterns : [patterns]);
    const suffix = querySuffix(options);
    const entries: string[] = [];
    let m = 0;
    for (const [key, path] of files) {
      const spec = JSON.stringify(path + suffix);
      if (options.eager) {
        const name = `__vite_glob_${n}_${m++}`;
        hoisted.push(options.import && options.import !== "*" ? `import { ${options.import} as ${name} } from ${spec};` : `import * as ${name} from ${spec};`);
        entries.push(`${JSON.stringify(key)}: ${name}`);
      } else {
        const pick = options.import && options.import !== "*" ? `.then((m) => m[${JSON.stringify(options.import)}])` : "";
        const target = path.endsWith(".json") && !suffix ? (appPaths ? appFileAtRuntime(path) : AT_APP.path(fromRoot(REPO_ROOT, path))) : spec;
        entries.push(`${JSON.stringify(key)}: () => import(${target})${pick}`);
      }
    }
    out += src.slice(at, hit) + `({${entries.join(", ")}})`;
    at = end + 1;
    n++;
  }
  return hoisted.join("\n") + (hoisted.length ? "\n" : "") + out + src.slice(at);
}

const READY = slashed(resolve(import.meta.dir, "services/ui-ready.ts"));
const DYNAMIC_IMPORT = /(?<![\w$.])import\(\s*(["'])((?:\.{1,2}|@)\/[^"'\n?]+?)\1\s*\)/g;
const loaderOf = (ext: string) => ext.replace(/^m/, "") as "ts" | "tsx" | "js" | "jsx";
const NOT_SOURCE = /\.(json|css)$|\.(png|jpe?g|gif|webp|avif|svg|ico|bmp|woff2?|ttf|otf|mp3|wav|ogg|m4a|mp4|webm|mov|wasm|pdf|txt|md|html)$/i;

/**
 * The desktop UI is one bundle that holds every module it can import, yet Bun answers its
 * `import()` a microtask later, and `React.lazy` suspends on that: each lazily imported viewer,
 * dialog or tab showed nothing on its first open for React's fallback throttle (300 ms). Here an
 * `import()` of a UI module takes the bundled module at once, as a settled thenable (ui-ready.ts)
 * that React's `lazy` reads within the render. Type positions (`typeof import("./x")`,
 * `import("./x").Name`) stay as they are. The helper's import goes last, keeping line numbers.
 */
function readyImports(src: string): string {
  let n = 0;
  const out = src.replace(DYNAMIC_IMPORT, (all: string, _quote: string, spec: string, at: number) => {
    if (NOT_SOURCE.test(spec) || /\btypeof\s*$/.test(src.slice(Math.max(0, at - 24), at))) return all;
    if (/^\s*\.\s*(?!(?:then|catch|finally)\b)[A-Za-z_$]/.test(src.slice(at + all.length, at + all.length + 40))) return all;
    n++;
    return `__stellaReadyImport(() => require(${JSON.stringify(spec)}))`;
  });
  return n ? `${out}\nimport { readyImport as __stellaReadyImport } from ${JSON.stringify(READY)};\n` : src;
}

export function viteCompatPlugin(options: { readyImports?: boolean; appPaths?: boolean; getSource?: (file: string) => string | undefined } = {}): BunPlugin {
  const appPaths = options.appPaths ?? true;
  const getSource = options.getSource;
  let cachedEnvExpr: string | null = null;
  const currentEnvExpr = () => (cachedEnvExpr ??= envExpression());
  return {
    name: "stella-vite-compat",
    setup(build) {
      build.onStart(() => {
        cachedEnvExpr = null;
      });

      build.onResolve({ filter: /^@\// }, (args) => {
        const path = resolveSpecifier(args.path, args.importer);
        return path ? { path } : undefined;
      });

      const external = (build.config?.external ?? []) as string[];
      const isExternal = (spec: string) =>
        external.some((e) => e === spec || (e.endsWith("/*") && spec.startsWith(e.slice(0, -1))));
      let workspace: ReturnType<typeof getWorkspaceMap> | null = null;
      build.onStart(() => {
        workspace = null;
      });
      build.onResolve({ filter: WORKSPACE_SPECIFIER }, (args) => {
        if (isExternal(args.path)) return undefined;
        const resolved = resolveWorkspaceIn((workspace ??= getWorkspaceMap(REPO_ROOT)), args.path);
        return resolved ? { path: resolved } : undefined;
      });

      // A package the importer's folder can't find comes from Bun's store hoist (node_modules/.bun/node_modules, which
      // holds every installed package), as host-bundle-plugin.ts resolves it: an update's check builds the new version
      // against the installed version's links, where a package the new version moved to another workspace package
      // (@noble/ciphers, from better-auth into packages/contracts) is installed but not yet linked under it.
      const hoisted = new Map<string, string | null>();
      build.onResolve({ filter: /^(?![./]|@\/)[^?]+$/ }, (args) => {
        if (/^(bun|node):/.test(args.path) || !args.importer || isExternal(args.path) || WORKSPACE_SPECIFIER.test(args.path)) return undefined;
        const from = dirname(args.importer);
        const key = `${from}\0${args.path}`;
        if (!hoisted.has(key)) {
          let found: string | null = null;
          try {
            Bun.resolveSync(args.path, from);
          } catch {
            try { found = Bun.resolveSync(args.path, STORE_HOIST); } catch {}
          }
          hoisted.set(key, found);
        }
        const path = hoisted.get(key);
        return path ? { path } : undefined;
      });

      build.onResolve({ filter: /\?(url|raw|inline|worker|worker&url)$/ }, (args) => {
        const [spec, query] = args.path.split("?");
        const path = resolveSpecifier(spec, args.importer) ?? (spec.startsWith("/") ? spec : undefined);
        return path ? { path, namespace: "vite-asset", pluginData: { query } } : undefined;
      });

      build.onLoad({ filter: /.*/, namespace: "vite-asset" }, (args) => {
        const query = (args as { pluginData?: { query?: string } }).pluginData?.query ?? "url";
        if (query === "raw") return { contents: `export default ${JSON.stringify(readFileSync(args.path, "utf8"))};`, loader: "js" };
        return { contents: assetUrl(args.path), loader: "js" };
      });

      build.onLoad({ filter: /\.css$/ }, () => ({ contents: "export default {};", loader: "js" }));

      build.onLoad({ filter: ASSET }, (args) => {
        if (args.path.includes("/node_modules/") && !/\.(png|jpe?g|gif|webp|svg)$/i.test(args.path)) return undefined;
        return { contents: assetUrl(args.path), loader: "js" };
      });

      build.onLoad({ filter: SOURCE }, (args) => {
        const isNodeModule = /[\\/]node_modules[\\/]/.test(args.path);
        if (isNodeModule && !appPaths) return undefined;
        const given = getSource?.(args.path);
        const src = given ?? readFileSync(args.path, "utf8");
        if (isNodeModule) {
          if (!MODULE_PATHS.test(src)) return undefined;
          const ext = args.path.match(SOURCE)![1];
          return { contents: relocateModulePaths(src, args.path, REPO_ROOT, AT_APP), loader: loaderOf(ext) };
        }
        const lazyProse = appPaths ? LAZY_PROSE_CONTRACTS[fromRoot(REPO_ROOT, args.path)] : undefined;
        const stub = lazyProse ? lazyProseStub(args.path, src, lazyProse.eager ?? []) : null;
        if (stub !== null) return { contents: stub, loader: "js" };
        const ownPaths = appPaths && MODULE_PATHS.test(src);
        const glob = src.includes("import.meta.glob");
        const env = src.includes("import.meta.env");
        const ready = !!options.readyImports && src.includes("import(");
        if (!glob && !env && !ownPaths && !ready && given === undefined) return undefined;
        let contents = glob ? rewriteGlobs(src, args.path, appPaths) : src;
        if (ready) contents = readyImports(contents);
        if (env) contents = contents.replace(/\bimport\.meta\.env\b/g, currentEnvExpr());
        if (ownPaths) contents = relocateModulePaths(contents, args.path, REPO_ROOT, AT_APP);
        const ext = args.path.match(SOURCE)![1];
        return { contents, loader: loaderOf(ext) };
      });
    },
  };
}

export const viteCompat: BunPlugin = viteCompatPlugin();
