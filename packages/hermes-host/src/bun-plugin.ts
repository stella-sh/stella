import type { BunPlugin } from "bun";
import { fileURLToPath } from "node:url";

const BUILTIN = /^(node:)?(fs|fs\/promises|path|path\/posix|path\/win32|os|util|url|buffer|crypto|child_process|net|stream|stream\/promises|events|timers|timers\/promises|process|http|https|zlib|sqlite|async_hooks|dns|dns\/promises|readline|worker_threads|string_decoder|perf_hooks|console|module)$|^(bun|bun:sqlite|bun:ffi|ws|undici)$/;
const IDENT = /^[A-Za-z_$][\w$]*$/;

/**
 * Bun.build plugin that resolves every builtin specifier to the shims (src/modules.ts), so a bundle built with it
 * runs on the engine's natives. Bun refuses to override builtins at runtime, so redirection happens at bundle time,
 * and with `target: "bun"` builtins never reach plugins, so build with `target: "browser"`.
 * `keep` lists importer path fragments whose builtin imports stay external (the Bun test double).
 */
export function hermesHostPlugin(options: { keep?: string[] } = {}): BunPlugin {
  const modulesPath = fileURLToPath(new URL("./modules.ts", import.meta.url));
  return {
    name: "stella-hermes-host",
    setup(build) {
      build.onResolve({ filter: BUILTIN }, (args) => {
        if (options.keep?.some((k) => args.importer.includes(k))) return { path: args.path, external: true };
        return { path: args.path.startsWith("node:") || args.path.includes(":") || args.path === "bun" || args.path === "ws" || args.path === "undici" ? args.path : `node:${args.path}`, namespace: "stella-builtin" };
      });
      build.onLoad({ filter: /.*/, namespace: "stella-builtin" }, async (args) => {
        const real = (await import(args.path)) as Record<string, unknown>;
        const names = Object.keys(real).filter((n) => n !== "default" && IDENT.test(n));
        const lines = [`import { builtinModules as __m } from ${JSON.stringify(modulesPath)};`, `const __x = __m[${JSON.stringify(args.path)}] ?? {};`, "export default __x.default ?? __x;"];
        for (const n of names) lines.push(`export const ${n} = __x[${JSON.stringify(n)}];`);
        return { contents: lines.join("\n"), loader: "js" };
      });
    },
  };
}