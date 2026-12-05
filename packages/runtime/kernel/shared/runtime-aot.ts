import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { heldRuntimeAotExecutables, hostSharedExe, type RuntimeAotHostPart } from "../../../node-shared/shared/shared-exe.js";
import { computeRuntimeSourceStamp } from "./runtime-bytecode.js";

export const RUNTIME_AOT_DIR_PARTS = [
  "packages",
  "desktop",
  "dist",
  "runtime-aot",
] as const;

export const RUNTIME_AOT_FORMAT = 1;

export const RUNTIME_AOT_STAMP_ENV = "STELLA_RUNTIME_AOT_STAMP";

export const runtimeAotDir = (stellaRoot: string): string =>
  path.join(stellaRoot, ...RUNTIME_AOT_DIR_PARTS);

export const runtimeAotExeName = (id: string): string =>
  `worker-${id.slice(0, 16)}${process.platform === "win32" ? ".exe" : ""}`;

const EXE_NAME = /^worker-[0-9a-f]{16}(?:\.exe)?$/;

export type RuntimeAotBuild = {
  readonly format: number;
  readonly stamp: string;
  readonly file: string;
  readonly platform: string;
  readonly arch: string;
  readonly appRoot: string;
  readonly compilerVersion: string;
  readonly compilerPath: string;
  readonly modules: number;
  readonly builtAt: string;
  readonly host?: RuntimeAotHostPart;
};

export {
  currentHostBootFiles,
  HOST_BOOT_CACHE_DIRS,
  hostPartCurrent,
  hostSharedExe,
  SHARED_EXE_GLOBAL,
  type RuntimeAotHostPart,
} from "../../../node-shared/shared/shared-exe.js";

export const readRuntimeAotBuild = (stellaRoot: string): RuntimeAotBuild | null => {
  try {
    const parsed = JSON.parse(
      readFileSync(path.join(runtimeAotDir(stellaRoot), "current.json"), "utf8"),
    ) as Partial<RuntimeAotBuild>;
    if (
      parsed?.format === RUNTIME_AOT_FORMAT &&
      typeof parsed.stamp === "string" &&
      typeof parsed.file === "string" &&
      EXE_NAME.test(parsed.file) &&
      typeof parsed.platform === "string" &&
      typeof parsed.arch === "string" &&
      typeof parsed.appRoot === "string"
    ) {
      return parsed as RuntimeAotBuild;
    }
  } catch {
    // None yet, or unreadable.
  }
  return null;
};

export const runtimeAotDisabled = (): boolean =>
  process.env.STELLA_RUNTIME_AOT === "0" ||
  process.env.STELLA_RUNTIME_FROM_SOURCE === "1" ||
  process.env.STELLA_RUNTIME_BYTECODE === "0";

const failedMarker = (stellaRoot: string, stamp: string) =>
  path.join(runtimeAotDir(stellaRoot), `failed-${stamp.slice(0, 16)}`);

export const runtimeAotFailedMarkerPath = failedMarker;

export const markRuntimeAotFailed = (stellaRoot: string, stamp: string, why: string): void => {
  try {
    mkdirSync(runtimeAotDir(stellaRoot), { recursive: true });
    writeFileSync(failedMarker(stellaRoot, stamp), `${new Date().toISOString()} ${why}\n`);
  } catch {
    // Best effort: the next spawn tries it again.
  }
};

const realPath = (file: string): string => {
  try {
    return realpathSync.native(file);
  } catch {
    return path.resolve(file);
  }
};

export type RuntimeAotVerdict =
  | { readonly usable: true; readonly exePath: string; readonly stamp: string }
  | { readonly usable: false; readonly reason: string; readonly stamp: string | null };

export const checkRuntimeAot = (
  stellaRoot: string,
  sourceStamp?: string,
): RuntimeAotVerdict => {
  if (runtimeAotDisabled()) return { usable: false, reason: "disabled", stamp: null };
  const shared = hostSharedExe();
  if (
    shared &&
    isRuntimeAotExe(stellaRoot, shared.exePath) &&
    existsSync(shared.exePath) &&
    !existsSync(failedMarker(stellaRoot, shared.stamp)) &&
    shared.stamp === (sourceStamp ?? computeRuntimeSourceStamp(stellaRoot))
  ) {
    return { usable: true, exePath: shared.exePath, stamp: shared.stamp };
  }
  const build = readRuntimeAotBuild(stellaRoot);
  if (!build) return { usable: false, reason: "missing", stamp: null };
  if (build.platform !== process.platform || build.arch !== process.arch) {
    return { usable: false, reason: "platform", stamp: build.stamp };
  }
  if (realPath(build.appRoot) !== realPath(stellaRoot)) {
    return { usable: false, reason: "moved", stamp: build.stamp };
  }
  const exePath = path.join(runtimeAotDir(stellaRoot), build.file);
  if (!existsSync(exePath)) return { usable: false, reason: "files", stamp: build.stamp };
  if (existsSync(failedMarker(stellaRoot, build.stamp))) {
    return { usable: false, reason: "failed", stamp: build.stamp };
  }
  if (build.stamp !== (sourceStamp ?? computeRuntimeSourceStamp(stellaRoot))) {
    return { usable: false, reason: "source-changed", stamp: build.stamp };
  }
  return { usable: true, exePath, stamp: build.stamp };
};

export const isRuntimeAotExe = (stellaRoot: string, file: string): boolean =>
  path.dirname(path.resolve(file)) === runtimeAotDir(stellaRoot) &&
  EXE_NAME.test(path.basename(file));

export { heldRuntimeAotExecutables, runtimeAotHoldMarker } from "../../../node-shared/shared/shared-exe.js";

/**
 * Deletes worker executables other than `keep` and the published build. A
 * build replaces the executable while the old one runs, and Windows can't
 * delete a running file, so the next worker start finishes the job. Skipped
 * while a build runs, since it renames its executable in before publishing it.
 */
export const pruneRuntimeAotExecutables = (stellaRoot: string, keep: string): void => {
  const dir = runtimeAotDir(stellaRoot);
  if (existsSync(path.join(dir, ".build.lock"))) return;
  const keepNames = new Set([path.basename(keep), readRuntimeAotBuild(stellaRoot)?.file]);
  // The file the host runs stays too (Windows couldn't delete it anyway; elsewhere it would go on mapped).
  const shared = hostSharedExe();
  if (shared) keepNames.add(path.basename(shared.exePath));
  for (const name of heldRuntimeAotExecutables(dir)) keepNames.add(name);
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return;
  }
  for (const name of names) {
    if (!EXE_NAME.test(name) || keepNames.has(name)) continue;
    try {
      rmSync(path.join(dir, name), { force: true });
    } catch {
      // Still running (Windows): the next start tries again.
    }
  }
};

export const runningRuntimeAotStamp = (): string | null => {
  const stamp = process.env[RUNTIME_AOT_STAMP_ENV]?.trim();
  if (!stamp || !/^[0-9a-f]{64}$/.test(stamp)) return null;
  return isCompiledExecutable() ? stamp : null;
};

const AOT_WORKER_NAME = /^worker-[0-9a-f]{16}(?:\.exe)?$/;

/**
 * This process is the runtime worker compiled ahead of time, not Bun running a script.
 * bun-executable.ts keeps its own copy for the tools: boot loads this file, and a module
 * shared with the lazily loaded tools would become one more file to load at boot.
 */
export const isCompiledExecutable = (): boolean =>
  AOT_WORKER_NAME.test(path.basename(process.execPath).toLowerCase());

export type RuntimeAotPinAsset = {
  readonly url: string;
  readonly sha256: string;
  readonly member: string;
};

export type RuntimeAotPin = {
  readonly version: string;
  readonly assets: Readonly<Record<string, RuntimeAotPinAsset>>;
};

export const readRuntimeAotPin = (stellaRoot: string): RuntimeAotPin | null => {
  try {
    const pins = JSON.parse(
      readFileSync(path.join(stellaRoot, "packages", "desktop", "launcher.json"), "utf8"),
    ) as { bunAot?: Partial<RuntimeAotPin> };
    const pin = pins.bunAot;
    if (pin && typeof pin.version === "string" && pin.assets && typeof pin.assets === "object") {
      return pin as RuntimeAotPin;
    }
  } catch {
    // No launcher manifest beside this checkout.
  }
  return null;
};

export const launcherPlatformKey = (): string => {
  const os = process.platform === "win32" ? "win" : process.platform;
  return `${os}-${process.arch}`;
};

export const launcherRuntimesDir = (bunBinaryPath?: string): string => {
  const bun = bunBinaryPath?.trim();
  if (bun) {
    const dir = path.dirname(path.resolve(bun));
    if (/^bun-/.test(path.basename(dir)) && path.basename(path.dirname(dir)) === "runtimes") {
      return path.dirname(dir);
    }
  }
  const override = process.env.STELLA_LAUNCHER_ROOT?.trim();
  const root = override
    ? path.resolve(override.replace(/^~(?=$|[\\/])/, os.homedir()))
    : process.platform === "win32"
      ? path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local"), "Stella")
      : process.platform === "darwin"
        ? path.join(os.homedir(), "Library", "Application Support", "Stella")
        : process.env.XDG_DATA_HOME?.trim()
          ? path.join(process.env.XDG_DATA_HOME.trim(), "stella")
          : path.join(os.homedir(), ".local", "share", "stella");
  return path.join(root, "runtimes");
};

export const pinnedAotCompilerPath = (version: string, bunBinaryPath?: string): string =>
  path.join(
    launcherRuntimesDir(bunBinaryPath),
    `bun-aot-${version}`,
    process.platform === "win32" ? "bun.exe" : "bun",
  );

const supportCache = new Map<string, boolean>();

export const bunSupportsInPlaceAot = (bun: string): boolean => {
  let key = bun;
  try {
    const stat = statSync(bun);
    key = `${path.resolve(bun)}:${stat.size}:${stat.mtimeMs}`;
  } catch {
    return false;
  }
  const cached = supportCache.get(key);
  if (cached !== undefined) return cached;
  let supported = false;
  try {
    const probe = spawnSync(bun, ["build", "--help"], {
      encoding: "utf8",
      timeout: 15_000,
      windowsHide: true,
      env: { ...process.env, BUN_BE_BUN: "1" },
    });
    const help = `${probe.stdout ?? ""}${probe.stderr ?? ""}`;
    supported =
      help.includes("--aot") &&
      help.includes("--compile-in-place") &&
      help.includes("--aot-allow-code-from-disk");
  } catch {
    supported = false;
  }
  supportCache.set(key, supported);
  return supported;
};
