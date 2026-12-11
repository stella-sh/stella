// Isolated Bun child process that builds the reloadable Host+Main generation (`host-runtime.ts`)
// as a CommonJS factory string. Running `Bun.build` in a short-lived, recycled child keeps native
// bundler allocations completely out of the long-lived host process.

import { readFileSync } from "node:fs";
import path from "node:path";
import { hostRuntimeBundlePlugin } from "./host-bundle-plugin";
import { HOST_HANDOVER_SCHEMA } from "../kernel/handover";

export type HostSwapBuildRequest = {
  id: number;
  entry: string;
  repoRoot?: string;
  lazyHostChunks?: boolean;
};

export type HostSwapBuildReply =
  | {
      id: number;
      ok: true;
      code: string;
      handoverSchema: number;
      buildMs: number;
      inputsCount: number;
      rssMb: number;
    }
  | {
      id: number;
      ok: false;
      error: string;
      rssMb: number;
    };

const rssMb = () => Math.round((process.memoryUsage().rss / 1048576) * 10) / 10;

const REQUIRED_HOST_RUNTIME_EXPORTS = [
  "HANDOVER_SCHEMA",
  "canAdoptHandover",
  "getZodNamespace",
  "start",
  "teardown",
  "healthCheck",
  "checkCanTeardown",
  "commitHandover",
  "commitRollback",
  "finishHotSwappedApply",
  "handleControl",
] as const;

const tsTranspiler = new Bun.Transpiler({ loader: "ts" });

/** Statically checks that the target `host-runtime.ts` exports the required lifecycle contract before Gen N is ever torn down. */
function missingRequiredExports(entryFile: string): string[] {
  try {
    const src = readFileSync(entryFile, "utf8");
    const exported = new Set(tsTranspiler.scan(src).exports);
    return REQUIRED_HOST_RUNTIME_EXPORTS.filter((name) => !exported.has(name));
  } catch {
    return [...REQUIRED_HOST_RUNTIME_EXPORTS];
  }
}

/** Reads the target tree's declared `HANDOVER_SCHEMA` / `HOST_HANDOVER_SCHEMA` before touching live Gen N. */
function detectTargetHandoverSchema(repoRoot: string, entryFile: string): number {
  try {
    const runtimeSrc = readFileSync(entryFile, "utf8");
    const m = /export\s+const\s+HANDOVER_SCHEMA\s*=\s*(\d+)/.exec(runtimeSrc);
    if (m) return Number(m[1]);
  } catch {}
  const handoverFile = path.join(repoRoot, "packages", "desktop-rune", "host", "kernel", "handover.ts");
  try {
    const src = readFileSync(handoverFile, "utf8");
    const m = /export\s+const\s+HOST_HANDOVER_SCHEMA\s*=\s*(\d+)/.exec(src);
    if (m) return Number(m[1]);
  } catch {}
  return HOST_HANDOVER_SCHEMA;
}

const BUN_CJS_WRAPPER =
  /^(?:\/\/[^\n]*\n)*\s*\(function\s*\(\s*exports\s*,\s*require\s*,\s*module\s*,\s*__filename\s*,\s*__dirname\s*\)\s*\{/;

/** Rewrites Bun's CJS bundle output into a 10-arg lexical factory scoped to a HostGenerationScope. */
export function wrapHostRuntimeFactory(cjsBody: string): string {
  if (BUN_CJS_WRAPPER.test(cjsBody)) {
    return cjsBody.replace(
      BUN_CJS_WRAPPER,
      "(function(exports, require, module, __filename, __dirname, setTimeout, setInterval, clearTimeout, clearInterval, process) {",
    );
  }
  return `(function(exports, require, module, __filename, __dirname, setTimeout, setInterval, clearTimeout, clearInterval, process) {\n${cjsBody}\n})`;
}

async function buildOnce(req: HostSwapBuildRequest): Promise<HostSwapBuildReply> {
  const started = performance.now();
  try {
    const missing = missingRequiredExports(req.entry);
    if (missing.length > 0) {
      return {
        id: req.id,
        ok: false,
        error: `Candidate host-runtime is missing required exports: ${missing.join(", ")}`,
        rssMb: rssMb(),
      };
    }

    const repoRoot = req.repoRoot ?? path.resolve(import.meta.dir, "../../../..");
    const externals = new Set<string>();
    const pageInputs = new Set<string>();
    const plugin = await hostRuntimeBundlePlugin({
      externals,
      pageInputs,
      lazyHostChunks: Boolean(req.lazyHostChunks),
      repoRoot,
    });
    const result = await Bun.build({
      entrypoints: [req.entry],
      target: "bun",
      format: "cjs",
      minify: { whitespace: true, syntax: true, identifiers: false },
      sourcemap: "none",
      external: ["react", "react/*", "*.node"],
      plugins: [plugin],
      metafile: true,
    } as Parameters<typeof Bun.build>[0]);

    if (!result.success) {
      return {
        id: req.id,
        ok: false,
        error: result.logs.map(String).join("\n") || "Host runtime build failed.",
        rssMb: rssMb(),
      };
    }
    const output = result.outputs[0];
    if (!output) {
      return { id: req.id, ok: false, error: "Host runtime build produced no output.", rssMb: rssMb() };
    }
    const text = await output.text();
    const inputsCount = Object.keys((result as { metafile?: { inputs: Record<string, unknown> } }).metafile?.inputs ?? {}).length;
    return {
      id: req.id,
      ok: true,
      code: wrapHostRuntimeFactory(text),
      handoverSchema: detectTargetHandoverSchema(repoRoot, req.entry),
      buildMs: Math.round(performance.now() - started),
      inputsCount,
      rssMb: rssMb(),
    };
  } catch (error) {
    return {
      id: req.id,
      ok: false,
      error: error instanceof Error ? `${error.message}\n${error.stack ?? ""}` : String(error),
      rssMb: rssMb(),
    };
  }
}

process.on("message", (req: HostSwapBuildRequest) => {
  void buildOnce(req).then((reply) => {
    process.send?.(reply);
  });
});

// Signal readiness to parent `host-swapper.ts`.
process.send?.({ id: 0, ok: true, code: "", handoverSchema: HOST_HANDOVER_SCHEMA, buildMs: 0, inputsCount: 0, rssMb: rssMb() } satisfies HostSwapBuildReply);
