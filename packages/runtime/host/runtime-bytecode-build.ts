import { spawn } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync } from "node:fs";
import { setPriority } from "node:os";
import path from "node:path";
import { waitForAppHydration } from "@stella/node-shared/integrations/app-hydration.js";
import { getFileLogger } from "@stella/node-shared/observability/file-logger.js";
import {
  checkRuntimeBytecode,
  computeRuntimeSourceStamp,
  runtimeBytecodeDir,
} from "../kernel/shared/runtime-bytecode.js";
import {
  bunSupportsInPlaceAot,
  checkRuntimeAot,
  hostPartCurrent,
  launcherPlatformKey,
  readRuntimeAotBuild,
  readRuntimeAotPin,
} from "../kernel/shared/runtime-aot.js";
import { isPrebuiltReleaseDir } from "@stella/node-shared/shared/prebuilt-release.js";
import { forkDelayed } from "./effect-runtime.js";
import { BASH, CLOSE_INHERITED_THEN_EXEC, onPath } from "./lifecycle/spawn.js";

const BUILD_AFTER_STARTUP_MS = 45_000;
const BUILD_TIMEOUT_MS = 25 * 60_000;

let pending: { stellaRoot: string } | null = null;
let running = false;
const failedStamps = new Set<string>();

const builderScript = (stellaRoot: string) =>
  path.join(stellaRoot, "packages", "runtime", "scripts", "build-worker-bytecode.mjs");

const enabled = (): boolean => process.env.STELLA_RUNTIME_BYTECODE?.trim() !== "0";

const upToDate = (stellaRoot: string, bunBinaryPath: string): boolean => {
  const aot = checkRuntimeAot(stellaRoot);
  if (aot.usable && hostPartCurrent(stellaRoot, readRuntimeAotBuild(stellaRoot))) return true;
  const aotPossible =
    (aot.usable || !["disabled", "failed"].includes(aot.reason)) &&
    (Boolean(readRuntimeAotPin(stellaRoot)?.assets[launcherPlatformKey()]) || bunSupportsInPlaceAot(bunBinaryPath));
  if (aotPossible) return false;
  const bytecode = checkRuntimeBytecode(stellaRoot, bunBinaryPath);
  return bytecode.usable || bytecode.reason === "disabled";
};

const runBuild = (stellaRoot: string, bunBinaryPath: string): void => {
  if (upToDate(stellaRoot, bunBinaryPath)) return;
  const script = builderScript(stellaRoot);
  if (!existsSync(script)) return;
  const dir = runtimeBytecodeDir(stellaRoot);
  mkdirSync(dir, { recursive: true });
  const logFd = openSync(path.join(dir, "build.log"), "w");
  const startedAt = Date.now();
  running = true;
  let child;
  try {
    const found = process.platform !== "win32" && existsSync(BASH) ? onPath(bunBinaryPath) : null;
    const [command, args] = found
      ? [BASH, ["-c", CLOSE_INHERITED_THEN_EXEC, "stella-runtime-bytecode", found, script]]
      : [bunBinaryPath, [script]];
    child = spawn(command, args, {
      cwd: stellaRoot,
      detached: process.platform !== "win32",
      stdio: ["ignore", logFd, logFd],
      env: { ...process.env, STELLA_BUN_PATH: bunBinaryPath },
      windowsHide: true,
    });
  } catch (error) {
    running = false;
    getFileLogger()?.process("runtime-bytecode.build-failed", {
      message: error instanceof Error ? error.message : String(error),
    });
    return;
  } finally {
    closeSync(logFd);
  }
  child.unref();
  if (child.pid) {
    try {
      setPriority(child.pid, 10);
    } catch {
      // Best effort: build at normal priority.
    }
  }
  const timeout = forkDelayed(BUILD_TIMEOUT_MS, () => {
    child.kill();
  });
  const sourceStamp = computeRuntimeSourceStamp(stellaRoot);
  child.once("exit", (code, signal) => {
    timeout.cancel();
    running = false;
    const aot = checkRuntimeAot(stellaRoot);
    const after = aot.usable ? aot : checkRuntimeBytecode(stellaRoot, bunBinaryPath);
    if (code !== 0) failedStamps.add(sourceStamp);
    getFileLogger()?.process(code === 0 ? "runtime-bytecode.built" : "runtime-bytecode.build-failed", {
      code,
      signal,
      ms: Date.now() - startedAt,
      kind: aot.usable ? "aot" : "bytecode",
      usable: after.usable,
      ...(after.usable ? {} : { reason: after.reason }),
    });
  });
  child.once("error", () => {
    timeout.cancel();
    running = false;
  });
};

export const requestRuntimeBytecodeBuild = (args: {
  stellaRoot: string;
  bunBinaryPath: string;
  reason: string;
}): void => {
  if (!enabled() || args.reason === "disabled") return;
  // A release slot is immutable and ships its worker build: nothing is built into it.
  if (isPrebuiltReleaseDir(args.stellaRoot)) {
    getFileLogger()?.process("runtime-bytecode.build-skipped", { reason: args.reason, why: "prebuilt-release" });
    return;
  }
  if (pending || running) return;
  pending = { stellaRoot: args.stellaRoot };
  getFileLogger()?.process("runtime-bytecode.build-requested", { reason: args.reason });
  forkDelayed(BUILD_AFTER_STARTUP_MS, () => {
    const request = pending;
    pending = null;
    if (!request || running) return;
    void waitForAppHydration()
      .then(() => {
        if (running || failedStamps.has(computeRuntimeSourceStamp(request.stellaRoot))) return;
        runBuild(request.stellaRoot, args.bunBinaryPath);
      })
      .catch(() => undefined);
  });
};
