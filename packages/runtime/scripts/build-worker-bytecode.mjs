#!/usr/bin/env bun
/**
 * Build the runtime worker's bytecode bundle (see
 * packages/runtime/kernel/shared/runtime-bytecode.ts for the design).
 *
 *   bun packages/runtime/scripts/build-worker-bytecode.mjs [--force] [--check]
 *
 * Run by the host in the background when a spawn found no build matching
 * the source tree; safe to run by hand. Never touches the build a running
 * worker loaded: a new build is published by moving `current.json`.
 */
import {
  closeSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import path from "node:path";
import { appRootBanner, atAppRoot, MODULE_PATHS, relocateModulePaths } from "../../../scripts/lib/module-paths.mjs";
import {
  checkRuntimeBytecode,
  computeRuntimeSourceStamp,
  readRuntimeBytecodeBuild,
  RUNTIME_BYTECODE_FORMAT,
  runtimeBytecodeDir,
} from "../kernel/shared/runtime-bytecode.ts";

const repoRoot = path.resolve(import.meta.dirname, "..", "..", "..");
const outDir = runtimeBytecodeDir(repoRoot);
const lockPath = path.join(outDir, ".build.lock");
const LOCK_STALE_MS = 10 * 60_000;
const KEEP_PREVIOUS = 1;

// Native addons and modules resolved at runtime stay outside the bundle.
const EXTERNALS = [
  "electron",
  "undici",
  "esbuild",
  "@silvia-odwyer/photon-node",
  "mac-screen-capture-permissions",
  "uiohook-napi",
];

const LOADER = `"use strict";
// Fixed entry for the runtime worker's bytecode build: runs the build that
// current.json names. Written by packages/runtime/scripts/build-worker-bytecode.mjs.
const fs = require("node:fs");
const path = require("node:path");
const current = JSON.parse(fs.readFileSync(path.join(__dirname, "current.json"), "utf8"));
if (!/^entry-[0-9a-f]+\\.js$/.test(current.file)) throw new Error("runtime bytecode: bad current.json");
const chunksDir = typeof current.chunksDir === "string" ? path.join(__dirname, current.chunksDir) : undefined;
globalThis.__stellaRuntimeBytecode = { stamp: current.stamp, file: current.file, chunksDir };
globalThis.__stellaRuntimeChunk = (rel) => {
  if (!chunksDir) throw new Error(\`runtime bytecode: missing chunksDir for \${rel}\`);
  return path.join(chunksDir, rel);
};
require(path.join(__dirname, current.file));
`;

const writeAtomic = (file, contents) => {
  const temp = `${file}.${process.pid}.tmp`;
  writeFileSync(temp, contents);
  renameSync(temp, file);
};

const moveInto = (from, to) => {
  try {
    renameSync(from, to);
  } catch (error) {
    if (!existsSync(to)) throw error;
  }
};

const pidAlive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === "EPERM";
  }
};

const takeLock = () => {
  mkdirSync(outDir, { recursive: true });
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const fd = openSync(lockPath, "wx");
      writeSync(fd, JSON.stringify({ pid: process.pid, at: Date.now() }));
      closeSync(fd);
      return true;
    } catch (error) {
      if (error?.code !== "EEXIST") throw error;
      let holder = null;
      try {
        holder = JSON.parse(readFileSync(lockPath, "utf8"));
      } catch {
        // Half-written or unreadable: judge it by age.
      }
      const age = Date.now() - (holder?.at ?? statSync(lockPath).mtimeMs);
      if (holder?.pid && pidAlive(holder.pid) && age < LOCK_STALE_MS) return false;
      rmSync(lockPath, { force: true });
    }
  }
  return false;
};

const releaseLock = () => {
  try {
    const holder = JSON.parse(readFileSync(lockPath, "utf8"));
    if (holder?.pid === process.pid) unlinkSync(lockPath);
  } catch {
    // Already gone.
  }
};

/** Remove builds other than the current one and the newest previous one. */
const prune = (currentFile, currentChunksDir) => {
  let names = [];
  try {
    names = readdirSync(outDir);
  } catch {
    return;
  }
  const keptStamps = new Set([currentChunksDir]);
  const allBuilds = names
    .filter((name) => /^entry-[0-9a-f]+\.js$/.test(name) && name !== currentFile)
    .map((name) => ({ name, mtimeMs: statSync(path.join(outDir, name)).mtimeMs }))
    .sort((a, b) => b.mtimeMs - a.mtimeMs);
  for (const { name } of allBuilds.slice(0, KEEP_PREVIOUS)) {
    const m = name.match(/^entry-([0-9a-f]+)\.js$/);
    if (m) keptStamps.add(`chunks-${m[1]}`);
  }
  for (const { name } of allBuilds.slice(KEEP_PREVIOUS)) {
    for (const file of [name, `${name}.jsc`]) {
      try {
        rmSync(path.join(outDir, file), { force: true });
      } catch {
        // In use on Windows: the next build tries again.
      }
    }
  }
  for (const name of names) {
    if (name.startsWith("chunks-") && !keptStamps.has(name)) {
      try {
        rmSync(path.join(outDir, name), { recursive: true, force: true });
      } catch {
        // In use on Windows: the next build tries again.
      }
    }
    if (name.startsWith(".build-") && !name.includes(`-${process.pid}`)) {
      rmSync(path.join(outDir, name), { recursive: true, force: true });
    }
  }
};

// The bundle's own paths (a module's import.meta.url, dir, __dirname) are expressions on the app
// folder it runs from, which the banner finds from the bundle's real location: an app bundle's
// build was made in another folder (scripts/build-app-bundle.mjs, scripts/lib/module-paths.mjs).
const AT_APP = atAppRoot(repoRoot);
const APP_ROOT_BANNER = appRootBanner(outDir, repoRoot);
const SOURCE_FILE = /\.([cm]?[jt]sx?)$/;
const LOADERS = { ".ts": "ts", ".mts": "ts", ".cts": "ts", ".tsx": "tsx", ".jsx": "jsx" };

const BUNDLED_PROVIDER_DATA_IDS = [
  "anthropic",
  "cerebras",
  "github-copilot",
  "google",
  "huggingface",
  "kimi-coding",
  "meta",
  "minimax",
  "minimax-cn",
  "openai",
  "openai-codex",
  "opencode",
  "opencode-go",
  "openrouter",
  "vercel-ai-gateway",
  "xai",
  "xiaomi",
  "xiaomi-token-plan-ams",
  "xiaomi-token-plan-cn",
  "xiaomi-token-plan-sgp",
  "zai",
];

const CHUNK_LOAD_EXPR = (relPath) => `globalThis.__stellaRuntimeChunk(${JSON.stringify(relPath)})`;
// `import()` of an absolute path as a file URL: an ESM loader reads a bare Windows path's `C:` as a URL scheme.
const fileUrlOf = (pathExpr) => `require("node:url").pathToFileURL(${pathExpr}).href`;

/**
 * Builds cold sibling lazy chunks beside `entry-<stamp>.js`:
 * - `sucrase.js` (~376 KB): only loaded when compiling a Stella View
 * - `views-compile.js` (~25 KB): view compiler wrapper loaded on demand (loads
 *   `icons.ts` and `runtime.gen.ts` from the app tree so neither is duplicated
 *   in `entry.js`, `entry.js.jsc`, or the chunk)
 * - `ajv.js` (~170 KB): only loaded when validating `models-store.json` or connector actions
 * - `providers/*.js` (~1.33 MB across 44 providers): only loaded when a specific upstream provider runs
 * - `provider-data/*.json`: raw JSON read on demand by `bundled-models.ts` instead of duplicating in `.js` + `.jsc`
 * All sit inside `chunks-<stamp>/` so two-stage first-install app bundles carry them with zero `node_modules`.
 */
const buildLazyChunks = async (chunksDir) => {
  const sucraseEntry = Bun.resolveSync("sucrase", path.join(repoRoot, "packages", "views"));
  const viewsCompileEntry = path.join(repoRoot, "packages", "views", "src", "compile.ts");
  const ajvEntry = Bun.resolveSync("ajv", path.join(repoRoot, "packages", "runtime"));
  const piAiDistDir = path.dirname(
    Bun.resolveSync("@earendil-works/pi-ai/models", path.join(repoRoot, "packages", "agent")),
  );
  const providerDataSrc = path.join(piAiDistDir, "providers", "data");
  const providerDataDst = path.join(chunksDir, "provider-data");
  mkdirSync(providerDataDst, { recursive: true });
  for (const id of BUNDLED_PROVIDER_DATA_IDS) {
    copyFileSync(path.join(providerDataSrc, `${id}.json`), path.join(providerDataDst, `${id}.json`));
  }

  const lazyUpstreamPath = path.join(repoRoot, "packages", "agent", "src", "provider", "lazy-upstream.ts");
  const lazyUpstreamSource = readFileSync(lazyUpstreamPath, "utf8");
  const providerIds = [
    ...new Set(
      [...lazyUpstreamSource.matchAll(/import\("@earendil-works\/pi-ai\/providers\/([a-z0-9-]+)"\)/g)].map(
        (m) => m[1],
      ),
    ),
  ];
  const providerEntries = providerIds.map((id) =>
    Bun.resolveSync(`@earendil-works/pi-ai/providers/${id}`, path.join(repoRoot, "packages", "agent")),
  );

  const [sucraseRes, viewsCompileRes, ajvRes, providersRes] = await Promise.all([
    Bun.build({
      entrypoints: [sucraseEntry],
      outdir: chunksDir,
      naming: { entry: "sucrase.js" },
      target: "bun",
      format: "cjs",
      minify: { whitespace: true, syntax: true, identifiers: false },
      sourcemap: "none",
      throw: false,
    }),
    Bun.build({
      entrypoints: [viewsCompileEntry],
      outdir: chunksDir,
      naming: { entry: "views-compile.js" },
      target: "bun",
      format: "cjs",
      minify: { whitespace: true, syntax: true, identifiers: false },
      sourcemap: "none",
      throw: false,
      plugins: [
        {
          name: "stella-views-compile-chunk",
          setup(build) {
            build.onLoad({ filter: /packages[/\\]views[/\\]src[/\\]sucrase-loader\.ts$/ }, () => ({
              contents: `let _fn; export const loadSucraseTransform = () => (_fn ??= require(${CHUNK_LOAD_EXPR("sucrase.js")}).transform);`,
              loader: "js",
            }));
            build.onLoad({ filter: /packages[/\\]views[/\\]src[/\\]icons\.ts$/ }, () => ({
              contents: `module.exports = require(${AT_APP.path("packages/views/src/icons.ts")});`,
              loader: "js",
            }));
            build.onLoad({ filter: /packages[/\\]views[/\\]src[/\\]runtime\.gen\.ts$/ }, () => ({
              contents: `module.exports = require(${AT_APP.path("packages/views/src/runtime.gen.ts")});`,
              loader: "js",
            }));
          },
        },
      ],
    }),
    Bun.build({
      entrypoints: [ajvEntry],
      outdir: chunksDir,
      naming: { entry: "ajv.js" },
      target: "bun",
      format: "cjs",
      minify: { whitespace: true, syntax: true, identifiers: false },
      sourcemap: "none",
      throw: false,
    }),
    Bun.build({
      entrypoints: providerEntries,
      outdir: path.join(chunksDir, "providers"),
      naming: { entry: "[name].[ext]" },
      target: "bun",
      format: "esm",
      splitting: true,
      minify: { whitespace: true, syntax: true, identifiers: false },
      sourcemap: "none",
      external: EXTERNALS,
      throw: false,
    }),
  ]);
  for (const [label, res] of [
    ["sucrase", sucraseRes],
    ["views-compile", viewsCompileRes],
    ["ajv", ajvRes],
    ["providers", providersRes],
  ]) {
    if (!res.success) {
      throw new Error(
        `Bun.build (${label} lazy chunk) failed:\n${res.logs.map((log) => log.message ?? String(log)).join("\n")}`,
      );
    }
  }
};

const bundle = async (stagingDir) => {
  const chunksDir = path.join(stagingDir, "chunks");
  mkdirSync(chunksDir, { recursive: true });
  const [result] = await Promise.all([
    Bun.build({
      entrypoints: [path.join(repoRoot, "packages", "runtime", "worker", "entry.ts")],
      outdir: stagingDir,
      naming: { entry: "entry.js" },
      target: "bun",
      format: "cjs",
      bytecode: true,
      minify: { whitespace: true, syntax: true, identifiers: false },
      sourcemap: "none",
      external: EXTERNALS,
      banner: APP_ROOT_BANNER,
      throw: false,
      plugins: [
        {
          name: "stella-runtime-bytecode",
          setup(build) {
            // effect's ConfigProvider reads `import.meta?.env`, which is not
            // valid in a CommonJS bundle and makes Bun skip the bytecode. The
            // runtime reads configuration from process.env, never import.meta.
            build.onLoad({ filter: /effect[/\\]dist[/\\]ConfigProvider\.js$/ }, (args) => ({
              contents: readFileSync(args.path, "utf8").replaceAll("import.meta?.env", "undefined"),
              loader: "js",
            }));
            build.onLoad({ filter: /packages[/\\]views[/\\]src[/\\]sucrase-loader\.ts$/ }, () => ({
              contents: `let _fn; export const loadSucraseTransform = () => (_fn ??= require(${CHUNK_LOAD_EXPR("sucrase.js")}).transform);`,
              loader: "js",
            }));
            build.onLoad({ filter: /@earendil-works[/\\]pi-ai[/\\]dist[/\\]providers[/\\]([a-z0-9-]+)\.models\.js$/ }, (args) => {
              const source = readFileSync(args.path, "utf8");
              const match = args.path.match(/([a-z0-9-]+)\.models\.js$/);
              const providerId = match?.[1];
              if (!providerId || !BUNDLED_PROVIDER_DATA_IDS.includes(providerId)) return undefined;
              const exports = [...source.matchAll(/export const (\w+)\s*=\s*(flatten\w+ModelCatalog)\(/g)];
              if (exports.length === 0) return undefined;
              const lines = [
                `import { readFileSync } from "node:fs";`,
                `import { flattenChatModelCatalog, flattenClassifierModelCatalog, flattenImageModelCatalog } from "../model-catalog.js";`,
                `const __lazyCatalog = (fn) => {`,
                `  let target;`,
                `  const load = () => (target ??= fn(${JSON.stringify(providerId)}, JSON.parse(readFileSync(${CHUNK_LOAD_EXPR(`provider-data/${providerId}.json`)}, "utf8"))));`,
                `  return new Proxy({}, {`,
                `    get(_t, p, r) { return Reflect.get(load(), p, r); },`,
                `    has(_t, p) { return Reflect.has(load(), p); },`,
                `    ownKeys() { return Reflect.ownKeys(load()); },`,
                `    getOwnPropertyDescriptor(_t, p) { return Reflect.getOwnPropertyDescriptor(load(), p); },`,
                `  });`,
                `};`,
                ...exports.map(([, name, fn]) => `export const ${name} = __lazyCatalog(${fn});`),
              ];
              return { contents: lines.join("\n"), loader: "js" };
            });
            build.onLoad({ filter: /packages[/\\]agent[/\\]src[/\\]provider[/\\]lazy-upstream\.ts$/ }, (args) => {
              const source = readFileSync(args.path, "utf8").replace(
                /import\("@earendil-works\/pi-ai\/providers\/([a-z0-9-]+)"\)/g,
                (_m, id) => `import(${fileUrlOf(CHUNK_LOAD_EXPR(`providers/${id}.js`))})`,
              );
              return { contents: source, loader: "ts" };
            });
            build.onLoad({ filter: /packages[/\\]runtime[/\\]kernel[/\\]tools[/\\]defs[/\\]view\.ts$/ }, (args) => {
              let source = readFileSync(args.path, "utf8")
                .replace(
                  // Loaded from the sibling lazy chunk when a view is saved (zero node_modules needed in Stage 1).
                  /import\("@stella\/views\/compile"\)/g,
                  `Promise.resolve(require(${CHUNK_LOAD_EXPR("views-compile.js")}))`,
                )
                .replace(
                  // Loaded from the app's files when a view is saved: icons, and the prop check (TypeScript).
                  /import\("@stella\/views\/(icons|typecheck)"\)/g,
                  (_m, name) => `import(${fileUrlOf(`globalThis.__stellaAppPath("packages/views/src/${name}.ts")`)})`,
                );
              if (MODULE_PATHS.test(source)) {
                source = relocateModulePaths(source, args.path, repoRoot, AT_APP);
              }
              return { contents: source, loader: "ts" };
            });
            build.onLoad(
              {
                filter:
                  /packages[/\\]runtime[/\\](?:kernel[/\\]model-config|worker[/\\]backend-connector-action-broker)\.ts$/,
              },
              (args) => {
                let source = readFileSync(args.path, "utf8").replace(
                  /import\("ajv"\)/g,
                  `Promise.resolve(require(${CHUNK_LOAD_EXPR("ajv.js")}))`,
                );
                if (MODULE_PATHS.test(source)) {
                  source = relocateModulePaths(source, args.path, repoRoot, AT_APP);
                }
                return { contents: source, loader: "ts" };
              },
            );
            build.onLoad({ filter: SOURCE_FILE }, (args) => {
              const source = readFileSync(args.path, "utf8");
              if (!MODULE_PATHS.test(source)) return undefined;
              return {
                contents: relocateModulePaths(source, args.path, repoRoot, AT_APP),
                loader: LOADERS[path.extname(args.path)] ?? "js",
              };
            });
          },
        },
      ],
    }),
    buildLazyChunks(chunksDir),
  ]);
  if (!result.success) {
    throw new Error(
      `Bun.build failed:\n${result.logs.map((log) => log.message ?? String(log)).join("\n")}`,
    );
  }
  const js = path.join(stagingDir, "entry.js");
  if (!existsSync(js) || !existsSync(`${js}.jsc`)) {
    throw new Error("Bun.build wrote no bytecode for the worker bundle.");
  }
};

export const buildRuntimeWorkerBytecode = async ({ force = false, log = () => {} } = {}) => {
  const startedAt = Date.now();
  const bun = process.execPath;
  if (!force && checkRuntimeBytecode(repoRoot, bun).usable) {
    return { built: false, reason: "fresh" };
  }
  if (!takeLock()) return { built: false, reason: "busy" };
  const stagingDir = path.join(outDir, `.build-${process.pid}`);
  try {
    const stamp = computeRuntimeSourceStamp(repoRoot);
    rmSync(stagingDir, { recursive: true, force: true });
    await bundle(stagingDir);
    // Sources that moved while building make this build a mix: drop it.
    if (computeRuntimeSourceStamp(repoRoot) !== stamp) {
      return { built: false, reason: "source-changed-during-build" };
    }
    const shortStamp = stamp.slice(0, 16);
    const file = `entry-${shortStamp}.js`;
    const chunksDirName = `chunks-${shortStamp}`;
    // Lazy chunks and bytecode first, then the bundle: a bundle never sits beside
    // missing chunks or an older .jsc. A same-stamp build already in place is kept
    // (Windows refuses to replace a file a worker has open).
    moveInto(path.join(stagingDir, "chunks"), path.join(outDir, chunksDirName));
    moveInto(path.join(stagingDir, "entry.js.jsc"), path.join(outDir, `${file}.jsc`));
    moveInto(path.join(stagingDir, "entry.js"), path.join(outDir, file));
    const packageJson = path.join(outDir, "package.json");
    if (!existsSync(packageJson)) writeAtomic(packageJson, '{ "type": "commonjs" }\n');
    const loader = path.join(outDir, "entry.js");
    if (!existsSync(loader) || readFileSync(loader, "utf8") !== LOADER) {
      writeAtomic(loader, LOADER);
    }
    const bunStat = statSync(bun);
    writeAtomic(
      path.join(outDir, "current.json"),
      `${JSON.stringify(
        {
          format: RUNTIME_BYTECODE_FORMAT,
          stamp,
          file,
          chunksDir: chunksDirName,
          platform: process.platform,
          arch: process.arch,
          bunVersion: Bun.version,
          bunPath: bun,
          bunSize: bunStat.size,
          bunMtimeMs: Math.round(bunStat.mtimeMs),
          builtAt: new Date().toISOString(),
        },
        null,
        2,
      )}\n`,
    );
    prune(file, chunksDirName);
    const ms = Date.now() - startedAt;
    log(`built ${file} in ${ms}ms`);
    return { built: true, file, ms };
  } finally {
    rmSync(stagingDir, { recursive: true, force: true });
    releaseLock();
  }
};

if (import.meta.main) {
  if (process.argv.includes("--check")) {
    const verdict = checkRuntimeBytecode(repoRoot, process.execPath);
    console.log(
      verdict.usable
        ? `[runtime-bytecode] fresh (${readRuntimeBytecodeBuild(repoRoot)?.file})`
        : `[runtime-bytecode] not usable: ${verdict.reason}`,
    );
    process.exit(verdict.usable ? 0 : 1);
  }
  // The AOT executable first, where this computer has an AOT compiler; the
  // bytecode bundle when it has none or the AOT build fails. A worker runs
  // whichever is fresh, AOT first (kernel/shared/runtime-paths.ts).
  if (!process.argv.includes("--no-aot")) {
    try {
      const { buildRuntimeWorkerAot } = await import("./build-worker-aot.mjs");
      const aot = await buildRuntimeWorkerAot({
        force: process.argv.includes("--force"),
        log: (message) => console.log(`[runtime-aot] ${message}`),
      });
      if (aot.built || aot.reason === "fresh" || aot.reason === "busy") {
        if (!aot.built) console.log(`[runtime-aot] not built: ${aot.reason}`);
        process.exit(0);
      }
      console.log(`[runtime-aot] not built: ${aot.reason}; building bytecode instead`);
    } catch (error) {
      console.error("[runtime-aot] build failed; building bytecode instead:", error);
    }
  }
  try {
    const result = await buildRuntimeWorkerBytecode({
      force: process.argv.includes("--force"),
      log: (message) => console.log(`[runtime-bytecode] ${message}`),
    });
    if (!result.built) console.log(`[runtime-bytecode] not built: ${result.reason}`);
  } catch (error) {
    console.error("[runtime-bytecode] build failed:", error);
    process.exit(1);
  }
}
