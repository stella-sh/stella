import path from "node:path";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import { viteCompatPlugin } from "../../host/vite-compat";

const here = import.meta.dir;
const args = process.argv.slice(2);
const flag = (name: string) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
const outDir = flag("--out") ?? path.join(os.homedir(), ".stella/outputs/sub100mb-architecture/hermes-core/chatbench");
const hermesc = flag("--hermesc");
const BRIDGE_IO = path.resolve(here, "../../host/kernel/bridge-io.ts");
const NODE_BUILTIN = /^(node:.*|fs|fs\/promises|path|os|crypto|child_process|events|util|url|module|net|stream|stream\/promises|zlib|http|https|tls|dns|tty|worker_threads|perf_hooks|assert|buffer|string_decoder|readline|async_hooks|timers|timers\/promises|v8|vm|process)$/;
const OTHER_LOCALE = /[\\/]i18n[\\/]locales[\\/](?!en\.json$)[^\\/]+\.json$/;

const shims = {
  name: "chatbench-shims",
  setup(b: any) {
    b.onResolve({ filter: /^node:fs$/ }, (a: any) => (path.resolve(a.importer) === BRIDGE_IO ? { path: path.join(here, "transport.ts") } : undefined));
    b.onResolve({ filter: OTHER_LOCALE }, (a: any) => ({ path: a.path, namespace: "chatbench-empty" }));
    b.onResolve({ filter: NODE_BUILTIN }, (a: any) => ({ path: a.path.startsWith("node:") ? a.path : `node:${a.path}`, external: true }));
    b.onResolve({ filter: /^bun(:.*)?$/ }, (a: any) => ({ path: a.path, external: true }));
    b.onLoad({ filter: /.*/, namespace: "chatbench-empty" }, () => ({ contents: "export default {};", loader: "js" }));
    b.onLoad({ filter: /[\\/]ui[\\/]shared[\\/]i18n[\\/]catalogs\.ts$/ }, (a: any) => {
      const src = readFileSync(a.path, "utf8");
      const out = src.replace(/import\.meta\.glob<[^>]*>\(\s*"\.\/locales\/\*\.json",?\s*\)/, "({} as Record<string, () => Promise<{ default: Catalog }>>)");
      if (out === src) throw new Error("chatbench: locale glob in catalogs.ts not found");
      return { contents: out, loader: "ts" };
    });
    b.onLoad({ filter: /[\\/]host[\\/]kernel[\\/]bridge-io\.ts$/ }, (a: any) => ({
      contents: `const Bun = globalThis.__chatbench?.bun ?? globalThis.Bun;\n${readFileSync(a.path, "utf8")}`,
      loader: "ts",
    }));
  },
};

const build = (minify: boolean) =>
  Bun.build({
    entrypoints: [path.join(here, "entry.tsx")],
    target: "browser",
    format: "iife",
    minify,
    tsconfig: path.join(here, "../../tsconfig.build.json"),
    define: { "process.env.NODE_ENV": '"production"', "import.meta.dir": '"/chatbench"', "import.meta.dirname": '"/chatbench"', "import.meta.filename": '"/chatbench/chatbench.js"', "import.meta.url": '"file:///chatbench/chatbench.js"' },
    plugins: [shims, viteCompatPlugin({ readyImports: true, appPaths: false })],
    throw: false,
  } as Parameters<typeof Bun.build>[0]);

mkdirSync(outDir, { recursive: true });
const prelude = readFileSync(path.join(here, "prelude.js"), "utf8");
for (const minify of [false, true]) {
  const r = await build(minify);
  if (!r.success) {
    for (const log of r.logs) console.error(String(log));
    process.exit(1);
  }
  const code = await r.outputs[0]!.text();
  const dynamicImport = /(?<![\w$.])import\(/.exec(code);
  if (dynamicImport) throw new Error(`chatbench: dynamic import() left in the bundle near: ${code.slice(dynamicImport.index - 80, dynamicImport.index + 80)}`);
  const file = path.join(outDir, minify ? "chatbench.min.js" : "chatbench.js");
  writeFileSync(file, `${prelude}\ntry {\n${code}\n} catch (error) {\n  console.log("CHATBENCH " + JSON.stringify({ vm: globalThis.__chatbench.vm, mode: globalThis.__chatbench.mode, error: String(error && error.stack || error) }));\n  globalThis.__chatbench.exit(1);\n}\n`);
  console.log(file, ((prelude.length + code.length) / 1048576).toFixed(2), "MB");
}

if (hermesc) {
  const hbc = path.join(outDir, "chatbench.hbc");
  const compile = Bun.spawnSync([hermesc, "-O", "-emit-binary", "-out", hbc, path.join(outDir, "chatbench.js")], { stderr: "pipe" });
  const errors = compile.stderr.toString().split("\n").filter((line) => / error: /.test(line));
  if (compile.exitCode !== 0) {
    console.error(errors.join("\n"));
    process.exit(1);
  }
  console.log(hbc, "compiled by", hermesc);
}
