import { createHash } from "node:crypto";
import {
  closeSync,
  existsSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  realpathSync,
  renameSync,
  statSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { isPrebuiltReleaseDir } from "@stella/node-shared/shared/prebuilt-release";
import {
  computeRuntimeSourceStamp,
  computeRuntimeSourceStampAsync,
} from "../../../node-shared/shared/runtime-source-stamp.js";

export { computeRuntimeSourceStamp, computeRuntimeSourceStampAsync };

export const RUNTIME_BYTECODE_DIR_PARTS = [
  "packages",
  "desktop",
  "dist",
  "runtime-bytecode",
] as const;

export const RUNTIME_BYTECODE_FORMAT = 2;

export const runtimeBytecodeDir = (stellaRoot: string): string =>
  path.join(stellaRoot, ...RUNTIME_BYTECODE_DIR_PARTS);

export const runtimeBytecodeLoaderPath = (stellaRoot: string): string =>
  path.join(runtimeBytecodeDir(stellaRoot), "entry.js");

export const runtimeSourceEntryPath = (stellaRoot: string): string =>
  path.join(stellaRoot, "packages", "runtime", "worker", "entry.ts");

export const runtimeWorkerEntryVariants = (workerEntryPath: string): string[] => {
  const root = stellaRootOfWorkerEntry(workerEntryPath);
  if (!root) return [workerEntryPath];
  const variants = [
    workerEntryPath,
    runtimeSourceEntryPath(root),
    runtimeBytecodeLoaderPath(root),
    path.join(root, "packages", "desktop", "dist", "runtime-aot", "worker-"),
  ];
  return variants.filter((entry, index) => variants.indexOf(entry) === index);
};

export const stellaRootOfWorkerEntry = (workerEntryPath: string): string | null => {
  const resolved = path.resolve(workerEntryPath);
  const sourceRoot = path.resolve(resolved, "..", "..", "..", "..");
  if (resolved === runtimeSourceEntryPath(sourceRoot)) return sourceRoot;
  const loaderRoot = path.resolve(resolved, "..", "..", "..", "..", "..");
  if (resolved === runtimeBytecodeLoaderPath(loaderRoot)) return loaderRoot;
  return null;
};

export type RuntimeBytecodeBuild = {
  readonly format: number;
  readonly stamp: string;
  readonly file: string;
  readonly chunksDir?: string;
  readonly platform: string;
  readonly arch: string;
  readonly bunVersion: string;
  readonly bunPath: string;
  readonly bunSize: number;
  readonly bunMtimeMs: number;
  readonly builtAt: string;
  readonly portable?: { readonly bunSha256: string };
};

export const readRuntimeBytecodeBuild = (
  stellaRoot: string,
): RuntimeBytecodeBuild | null => {
  try {
    const parsed = JSON.parse(
      readFileSync(path.join(runtimeBytecodeDir(stellaRoot), "current.json"), "utf8"),
    ) as Partial<RuntimeBytecodeBuild>;
    if (
      parsed?.format === RUNTIME_BYTECODE_FORMAT &&
      typeof parsed.stamp === "string" &&
      typeof parsed.file === "string" &&
      /^entry-[0-9a-f]+\.js$/.test(parsed.file) &&
      typeof parsed.platform === "string" &&
      typeof parsed.arch === "string" &&
      typeof parsed.bunPath === "string"
    ) {
      return parsed as RuntimeBytecodeBuild;
    }
  } catch {
    // None yet, or unreadable: the source runs.
  }
  return null;
};

export type RuntimeBytecodeVerdict =
  | { readonly usable: true; readonly loaderPath: string; readonly stamp: string }
  | { readonly usable: false; readonly reason: string; readonly stamp: string | null };

const fileSha256 = (file: string): string => {
  const hash = createHash("sha256");
  const fd = openSync(file, "r");
  try {
    const chunk = Buffer.allocUnsafe(4 * 1024 * 1024);
    for (let read; (read = readSync(fd, chunk, 0, chunk.length, null)) > 0; ) {
      hash.update(chunk.subarray(0, read));
    }
  } finally {
    closeSync(fd);
  }
  return hash.digest("hex");
};

const adoptPortableBuild = (
  stellaRoot: string,
  build: RuntimeBytecodeBuild,
  bunPath: string,
): RuntimeBytecodeBuild | null => {
  if (!build.portable) return null;
  try {
    if (fileSha256(bunPath) !== build.portable.bunSha256) return null;
    const stat = statSync(bunPath);
    const { portable: _portable, ...rest } = build;
    const adopted: RuntimeBytecodeBuild = {
      ...rest,
      bunPath: path.resolve(bunPath),
      bunSize: stat.size,
      bunMtimeMs: Math.round(stat.mtimeMs),
    };
    // A finished release's slot is never written to (it stays exactly as unpacked and verified): the adopted record is
    // used for this start only.
    if (isPrebuiltReleaseDir(stellaRoot)) return adopted;
    const file = path.join(runtimeBytecodeDir(stellaRoot), "current.json");
    const temp = `${file}.${process.pid}.tmp`;
    writeFileSync(temp, `${JSON.stringify(adopted, null, 2)}\n`);
    renameSync(temp, file);
    return adopted;
  } catch {
    return null;
  }
};

/**
 * Whether two paths name the same file, compared by file identity rather
 * than spelling: macOS and Windows volumes are usually case-insensitive (the
 * app spells its data folder `Stella` while the OS reports the Bun it ran as
 * `stella`), and a path may run through a symlink. Two paths that stat to the
 * same device and inode are one file; a filesystem that reports no inode
 * (some Windows volumes give 0) falls back to the canonical real paths.
 */
const sameFile = (a: string, b: string): boolean => {
  const left = path.resolve(a);
  const right = path.resolve(b);
  if (left === right) return true;
  try {
    const leftStat = statSync(left, { bigint: true });
    const rightStat = statSync(right, { bigint: true });
    if (leftStat.ino !== 0n && rightStat.ino !== 0n) {
      return leftStat.dev === rightStat.dev && leftStat.ino === rightStat.ino;
    }
    return realpathSync.native(left) === realpathSync.native(right);
  } catch {
    return false;
  }
};

/**
 * Whether a worker spawned now may run the bytecode build. `bunBinaryPath`
 * is the Bun that will run it: bytecode is only valid for the exact Bun
 * build that wrote it (Bun silently re-parses the bundle's source when it
 * is not, which is correct but slow, so a different Bun counts as stale).
 */
export const checkRuntimeBytecode = (
  stellaRoot: string,
  bunBinaryPath?: string,
  sourceStamp?: string,
): RuntimeBytecodeVerdict => {
  if (process.env.STELLA_RUNTIME_FROM_SOURCE === "1") {
    return { usable: false, reason: "disabled", stamp: null };
  }
  let build = readRuntimeBytecodeBuild(stellaRoot);
  if (!build) return { usable: false, reason: "missing", stamp: null };
  if (build.platform !== process.platform || build.arch !== process.arch) {
    return { usable: false, reason: "platform", stamp: build.stamp };
  }
  const dir = runtimeBytecodeDir(stellaRoot);
  const loaderPath = runtimeBytecodeLoaderPath(stellaRoot);
  if (
    !existsSync(loaderPath) ||
    !existsSync(path.join(dir, build.file)) ||
    !existsSync(path.join(dir, `${build.file}.jsc`)) ||
    (typeof build.chunksDir === "string" &&
      (!/^chunks-[0-9a-f]+$/.test(build.chunksDir) ||
        !existsSync(path.join(dir, build.chunksDir))))
  ) {
    return { usable: false, reason: "files", stamp: build.stamp };
  }
  const bun = bunBinaryPath?.trim();
  if (bun && bun !== "bun" && !sameFile(bun, build.bunPath)) {
    const adopted = adoptPortableBuild(stellaRoot, build, bun);
    if (!adopted) return { usable: false, reason: "bun-path", stamp: build.stamp };
    build = adopted;
  }
  try {
    const stat = statSync(build.bunPath);
    if (stat.size !== build.bunSize || Math.round(stat.mtimeMs) !== build.bunMtimeMs) {
      return { usable: false, reason: "bun-changed", stamp: build.stamp };
    }
  } catch {
    return { usable: false, reason: "bun-missing", stamp: build.stamp };
  }
  if (build.stamp !== (sourceStamp ?? computeRuntimeSourceStamp(stellaRoot))) {
    return { usable: false, reason: "source-changed", stamp: build.stamp };
  }
  return { usable: true, loaderPath, stamp: build.stamp };
};

export const runningRuntimeBytecodeStamp = (): string | null => {
  const marker = (globalThis as { __stellaRuntimeBytecode?: { stamp?: unknown } })
    .__stellaRuntimeBytecode;
  return typeof marker?.stamp === "string" ? marker.stamp : null;
};
