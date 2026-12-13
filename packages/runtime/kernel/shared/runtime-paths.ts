import { existsSync } from "node:fs";
import path from "node:path";
import {
  checkRuntimeBytecode,
  readRuntimeBytecodeBuild,
  runtimeBytecodeLoaderPath,
  runtimeSourceEntryPath,
  computeRuntimeSourceStamp,
  computeRuntimeSourceStampAsync,
  type RuntimeBytecodeVerdict,
} from "./runtime-bytecode.js";
import { checkRuntimeAot, readRuntimeAotBuild, runtimeAotDisabled, type RuntimeAotVerdict } from "./runtime-aot.js";

const moduleDir = import.meta.dirname;

let cachedRoot: string | null = null;

export function getStellaAppDir(): string {
  if (cachedRoot) return cachedRoot;

  const fromEnv = process.env.STELLA_APP_DIR?.trim();
  if (fromEnv) {
    cachedRoot = fromEnv;
    return cachedRoot;
  }

  let dir = moduleDir;
  for (let i = 0; i < 16; i += 1) {
    if (
      existsSync(path.join(dir, "package.json")) &&
      existsSync(path.join(dir, "packages", "runtime"))
    ) {
      cachedRoot = dir;
      return cachedRoot;
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }

  cachedRoot = path.resolve(moduleDir, "..", "..", "..", "..");
  return cachedRoot;
}

export function resolveRuntimeSourceAsset(...segments: string[]): string {
  const root = getStellaAppDir();
  const resourcesPath = process.env.STELLA_APP_RESOURCES_PATH?.trim();
  const candidates = [
    ...(resourcesPath
      ? [path.join(resourcesPath, "runtime", ...segments)]
      : []),
    path.join(root, "packages", "runtime", ...segments),
    path.join(root, "packages", "desktop", "dist", "runtime", ...segments),
  ];
  return candidates.find((candidate) => existsSync(candidate)) ?? candidates[0]!;
}

/**
 * Anchored on STELLA_APP_DIR rather than this module's `import.meta`, which
 * moves when esbuild inlines it.
 */
export function resolveBundledRuntimeFile(relativeToRuntimeRoot: string): string {
  const root = getStellaAppDir();
  const resourcesPath = process.env.STELLA_APP_RESOURCES_PATH?.trim();
  const segments = relativeToRuntimeRoot.replace(/\\/g, "/").split("/");
  const sourceSegments = segments.map((segment, index) =>
    index === segments.length - 1 ? segment.replace(/\.js$/, ".ts") : segment,
  );
  const candidates = [
    path.join(root, "packages", "runtime", ...sourceSegments),
    ...(resourcesPath
      ? [path.join(resourcesPath, "runtime", ...segments)]
      : []),
    path.join(root, "packages", "desktop", "dist", "runtime", ...segments),
  ];
  return candidates.find((candidate) => existsSync(candidate)) ?? candidates[0]!;
}

export function resolveRuntimeWorkerEntry(options?: {
  root?: string;
  bunBinaryPath?: string;
  /** The runtime sources' stamp when the caller has it (`resolveRuntimeWorkerEntryAsync`); else made here on demand. */
  sourceStamp?: string;
}): {
  path: string;
  executable?: { path: string; stamp: string };
  aot: RuntimeAotVerdict | null;
  bytecode: RuntimeBytecodeVerdict | null;
} {
  const root = options?.root ?? getStellaAppDir();
  const source = runtimeSourceEntryPath(root);
  if (!existsSync(source)) {
    return { path: options?.root ? source : resolveBundledRuntimeFile("worker/entry.js"), aot: null, bytecode: null };
  }
  let cachedStamp = options?.sourceStamp;
  const sourceStamp = () => (cachedStamp ??= computeRuntimeSourceStamp(root));
  const aot =
    !runtimeAotDisabled() && readRuntimeAotBuild(root)
      ? checkRuntimeAot(root, sourceStamp())
      : checkRuntimeAot(root, "");
  if (aot.usable) {
    return { path: source, executable: { path: aot.exePath, stamp: aot.stamp }, aot, bytecode: null };
  }
  const bytecode =
    process.env.STELLA_RUNTIME_FROM_SOURCE !== "1" && readRuntimeBytecodeBuild(root)
      ? checkRuntimeBytecode(root, options?.bunBinaryPath, sourceStamp())
      : checkRuntimeBytecode(root, options?.bunBinaryPath, "");
  if (bytecode.usable) return { path: bytecode.loaderPath, aot, bytecode };
  if (
    !["disabled", "missing", "files"].includes(bytecode.reason) &&
    !existsSync(path.join(root, "node_modules"))
  ) {
    return { path: runtimeBytecodeLoaderPath(root), aot, bytecode };
  }
  return { path: source, aot, bytecode };
}

/**
 * `resolveRuntimeWorkerEntry` with the sources' stamp (when a build needs judging) made on the file system's threads
 * first, so the JS thread isn't held while every runtime source file is stat-ed.
 */
export async function resolveRuntimeWorkerEntryAsync(options?: {
  root?: string;
  requireStamp?: boolean;
  bunBinaryPath?: string;
}): Promise<ReturnType<typeof resolveRuntimeWorkerEntry> & { sourceStamp?: string }> {
  const root = options?.root ?? getStellaAppDir();
  const judgesBuild =
    existsSync(runtimeSourceEntryPath(root)) &&
    ((!runtimeAotDisabled() && Boolean(readRuntimeAotBuild(root))) ||
      (process.env.STELLA_RUNTIME_FROM_SOURCE !== "1" && Boolean(readRuntimeBytecodeBuild(root))));
  const sourceStamp = options?.requireStamp || judgesBuild ? await computeRuntimeSourceStampAsync(root) : undefined;
  const entry = resolveRuntimeWorkerEntry({ ...options, ...(sourceStamp ? { sourceStamp } : {}) });
  return sourceStamp ? { ...entry, sourceStamp } : entry;
}
