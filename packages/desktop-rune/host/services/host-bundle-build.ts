// Builds the two-part host boot bundle (host-bundle.ts) from the sources as they are:
//   1. `app.js` (+ `.jsc`): immutable Kernel shell (reconciler, DOM, UI loader, platform anchors, swapper)
//   2. `host-runtime.js` (+ `.jsc`): reloadable Host+Main generation factory (all `main/**` + reloadable `host/**`)
//   3. `lazy-sucrase.js` and `lazy-zod.js`: on-demand chunks loaded on first use.

import { renameSync, rmSync } from "node:fs";
import path from "node:path";
import { hostBundlePlugin, hostRuntimeBundlePlugin, zodLazyLocalesPlugin } from "./host-bundle-plugin";
import { wrapHostRuntimeFactory } from "./host-swap-child";
import { buildFolder, discardFolder, recordBuild, stampAll } from "./source-stamps";
import { HOST_CACHE_DIR, hostBundleKey } from "./host-bundle";

const VLQ = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const VLQ_DIGIT = new Map([...VLQ].map((c, i) => [c, i]));

/** Must stay in sync with `TRANSPARENT_FRAME` in ui-scope.ts (excluding native frames). */
const TRANSPARENT_SOURCE = /[/\\]host[/\\](dom[/\\]|kernel[/\\]|services[/\\](ui-scope|desktop-api)\.|platform[/\\]ui-events\.)|[/\\]main[/\\]api[/\\]define\./;

function transparentColumnRanges(map: { sources?: string[]; mappings: string }): Record<number, Array<[number, number]>> {
  const transparentIdx = new Set<number>();
  (map.sources ?? []).forEach((s, i) => {
    if (TRANSPARENT_SOURCE.test(s)) transparentIdx.add(i);
  });
  const out: Record<number, Array<[number, number]>> = {};
  if (transparentIdx.size === 0) return out;
  let source = 0;
  const generatedLines = map.mappings.split(";");
  for (let lineIdx = 0; lineIdx < generatedLines.length; lineIdx++) {
    const generated = generatedLines[lineIdx]!;
    if (!generated) continue;
    let generatedColumn = 0;
    const segments: Array<{ col: number; isTrans: boolean }> = [];
    for (const segment of generated.split(",")) {
      if (!segment) continue;
      const fields: number[] = [];
      let value = 0, shift = 0;
      for (const char of segment) {
        const digit = VLQ_DIGIT.get(char)!;
        value += (digit & 31) << shift;
        if (digit & 32) shift += 5;
        else {
          fields.push(value & 1 ? -(value >>> 1) : value >>> 1);
          value = 0;
          shift = 0;
        }
      }
      generatedColumn += fields[0]!;
      if (fields.length >= 4) {
        source += fields[1]!;
        segments.push({ col: generatedColumn + 1, isTrans: transparentIdx.has(source) });
      } else {
        segments.push({ col: generatedColumn + 1, isTrans: false });
      }
    }
    const ranges: Array<[number, number]> = [];
    let openStart = -1;
    for (let i = 0; i < segments.length; i++) {
      const seg = segments[i]!;
      if (seg.isTrans) {
        if (openStart < 0) openStart = seg.col;
      } else if (openStart >= 0) {
        ranges.push([openStart, seg.col - 1]);
        openStart = -1;
      }
    }
    if (openStart >= 0) ranges.push([openStart, 1_000_000_000]);
    if (ranges.length > 0) out[lineIdx + 1] = ranges;
  }
  return out;
}

const ENTRY = path.resolve(import.meta.dir, "../app.tsx");
const RUNTIME_ENTRY = path.resolve(import.meta.dir, "./host-runtime.ts");
const BUILD_TOOLS = [
  "host-bundle-build.ts",
  "host-bundle.ts",
  "source-stamps.ts",
  "host-bundle-plugin.ts",
  "workspace-packages.ts",
  "host-swap-child.ts",
  "browser-pages.ts",
  "../main.tsx",
  "../../../../scripts/lib/module-paths.mjs",
].map((f) => path.resolve(import.meta.dir, f));

const REPO_ROOT = path.resolve(import.meta.dir, "../../../..");
const startedAt = Date.now();
const externals = new Set<string>();
const pageInputs = new Set<string>();
const folder = await buildFolder(HOST_CACHE_DIR);
const sucraseEntry = Bun.resolveSync("sucrase", path.join(REPO_ROOT, "packages/views"));
const zodEntry = Bun.resolveSync("zod", path.join(REPO_ROOT, "packages/desktop-rune"));

const runtimeFile = path.join(folder.path, "host-runtime.js");
const [kernelPlugin, runtimePlugin] = await Promise.all([
  hostBundlePlugin(externals, pageInputs),
  hostRuntimeBundlePlugin({ externals, pageInputs, lazyHostChunks: true }),
]);

const runtimeBuildAndBytecode = async () => {
  const runtimeRaw = await Bun.build({
    entrypoints: [RUNTIME_ENTRY],
    target: "bun",
    format: "cjs",
    minify: { whitespace: true, syntax: true, identifiers: false },
    sourcemap: "none",
    external: ["react", "react/*", "*.node"],
    plugins: [runtimePlugin],
    metafile: true,
  } as Parameters<typeof Bun.build>[0]);

  let runtimeBytecodeOk = false;
  if (runtimeRaw.success && runtimeRaw.outputs[0]) {
    const cjsBody = await runtimeRaw.outputs[0].text();
    const factorySource = wrapHostRuntimeFactory(cjsBody);
    const wrappedTmp = path.join(folder.path, ".host-runtime-wrapped.js");
    await Bun.write(wrappedTmp, `module.exports = ${factorySource};\n`);
    try {
      const compiled = await Bun.build({
        entrypoints: [wrappedTmp],
        target: "bun",
        format: "cjs",
        bytecode: true,
        sourcemap: "none",
        outdir: folder.path,
        naming: { entry: "host-runtime.js" },
        plugins: [
          {
            name: "stella-runtime-factory-external-all",
            setup(b) {
              b.onResolve({ filter: /.*/ }, (args) =>
                args.kind === "entry-point-build" || args.kind === "entry-point-run"
                  ? undefined
                  : { path: args.path, external: true },
              );
            },
          },
        ],
      } as Parameters<typeof Bun.build>[0]);
      runtimeBytecodeOk =
        compiled.success &&
        (await Bun.file(runtimeFile).exists()) &&
        (await Bun.file(`${runtimeFile}.jsc`).exists());
      if (!compiled.success) {
        console.error("[host] host-runtime bytecode compile failed:", compiled.logs.map(String).join("\n"));
      }
    } finally {
      rmSync(wrappedTmp, { force: true });
    }
  }
  return { runtimeRaw, runtimeBytecodeOk };
};

const [result, { runtimeRaw, runtimeBytecodeOk }, sucraseResult, zodResult] = await Promise.all([
  Bun.build({
    entrypoints: [ENTRY],
    target: "bun",
    format: "cjs",
    bytecode: true,
    minify: { whitespace: true, syntax: true, identifiers: false },
    sourcemap: "external",
    outdir: folder.path,
    external: ["react", "react/*", "*.node"],
    plugins: [kernelPlugin],
    metafile: true,
  } as Parameters<typeof Bun.build>[0]),
  runtimeBuildAndBytecode(),
  Bun.build({
    entrypoints: [sucraseEntry],
    target: "bun",
    format: "cjs",
    minify: { whitespace: true, syntax: true, identifiers: false },
    sourcemap: "none",
    outdir: folder.path,
    naming: { entry: "lazy-sucrase.js" },
  }),
  Bun.build({
    entrypoints: [zodEntry],
    target: "bun",
    format: "cjs",
    minify: { whitespace: true, syntax: true, identifiers: false },
    sourcemap: "none",
    outdir: folder.path,
    naming: { entry: "lazy-zod.js" },
    plugins: [zodLazyLocalesPlugin()],
  }),
]);

const file = result.outputs.find((o) => o.path.endsWith(".js"))?.path;
const kernelInputs = Object.keys((result as { metafile?: { inputs: Record<string, unknown> } }).metafile?.inputs ?? {})
  .filter((f) => !f.includes(":"))
  .map((f) => path.resolve(f));
const runtimeInputs = Object.keys((runtimeRaw as { metafile?: { inputs: Record<string, unknown> } }).metafile?.inputs ?? {})
  .filter((f) => !f.includes(":"))
  .map((f) => path.resolve(f));
const allInputs = [...new Set([...kernelInputs, ...runtimeInputs])];

const bytecode = file ? await Bun.file(`${file}.jsc`).exists() : false;
const lazyReady =
  sucraseResult.success &&
  zodResult.success &&
  (await Bun.file(path.join(folder.path, "lazy-sucrase.js")).exists()) &&
  (await Bun.file(path.join(folder.path, "lazy-zod.js")).exists());
const stamps =
  result.success && runtimeRaw.success && runtimeBytecodeOk && lazyReady && file
    ? await stampAll([...allInputs, ...pageInputs, ...externals], BUILD_TOOLS)
    : null;
const changedWhileBuilding = !stamps || Object.values(stamps).some((stamp) => Number(stamp.split(":")[0]) > startedAt);
if (!result.success || !runtimeRaw.success || !runtimeBytecodeOk || !lazyReady || !file || !bytecode || !stamps || changedWhileBuilding) {
  if (!result.success) console.error("[host] host bundle build failed:", result.logs.map(String).join("\n"));
  else if (!runtimeRaw.success) console.error("[host] host-runtime build failed:", runtimeRaw.logs.map(String).join("\n"));
  else if (!runtimeBytecodeOk) console.error("[host] host-runtime came out without bytecode");
  else if (!lazyReady) console.error("[host] host lazy chunk build failed:", [...sucraseResult.logs, ...zodResult.logs].map(String).join("\n"));
  else if (!bytecode) console.error("[host] the host bundle came out without bytecode");
  await discardFolder(folder.path);
  process.exit(1);
}
const mapFile = `${file}.map`;
const map = JSON.parse(await Bun.file(mapFile).text()) as { sources?: string[]; sourcesContent?: unknown[]; mappings: string; names?: string[] };
const transparent = transparentColumnRanges(map);
await Bun.write(`${file}.transparent.json`, JSON.stringify(transparent));
renameSync(mapFile, `${mapFile}.offline`);
// Record exact input fingerprint for lazy-sucrase.js and lazy-zod.js so host swaps only reuse them when unmodified.
const lazyChunkInputs = [
  path.join(REPO_ROOT, "bun.lock"),
  path.join(REPO_ROOT, "packages/views/src/sucrase-loader.ts"),
  path.join(REPO_ROOT, "packages/desktop-rune/host/services/host-bundle-plugin.ts"),
  sucraseEntry,
  zodEntry,
];
const lazyChunkStamps = await stampAll(lazyChunkInputs);
if (lazyChunkStamps) {
  await Bun.write(path.join(folder.path, "lazy-chunks.meta.json"), JSON.stringify({ stamps: lazyChunkStamps }));
}
await recordBuild(HOST_CACHE_DIR, folder.name, path.basename(file), hostBundleKey(), stamps);
console.error(`[host] host bundle built in ${Date.now() - startedAt} ms (${kernelInputs.length} kernel + ${runtimeInputs.length} runtime = ${allInputs.length} files)`);
