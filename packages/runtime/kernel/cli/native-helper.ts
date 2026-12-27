import { spawn } from "node:child_process";
import {
  closeSync,
  existsSync,
  mkdtempSync,
  openSync,
  readFileSync,
  rmSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  getComputerExecutionCliPath,
  getComputerExecutionSignal,
} from "../computer-use/execution-context.js";
import { forkTimeoutFiber } from "./effect-runtime.js";
import { signalOwnChild } from "@stella/node-shared/shared/process-identity.js";

const moduleDirname = import.meta.dirname;

const platformDir =
  process.platform === "win32"
    ? "win32"
    : process.platform === "darwin"
      ? "darwin"
      : process.platform;

const DEFAULT_TIMEOUT_MS = 15_000;

export const resolveNativeHelperPath = (baseName: string): string | null => {
  const ext = process.platform === "win32" ? ".exe" : "";
  const fileName = `${baseName}${ext}`;
  const cliPath = getComputerExecutionCliPath();
  const cliDir = cliPath ? path.dirname(path.resolve(cliPath)) : null;
  const resourcesPath = (process as { resourcesPath?: unknown }).resourcesPath;
  const hostDir = process.env.STELLA_NATIVE_HOST_DIR?.trim();
  const sourceDir = process.env.STELLA_SOURCE_DIR?.trim();
  const candidates = [
    typeof resourcesPath === "string"
      ? path.join(resourcesPath, "native", "out", platformDir, fileName)
      : null,
    cliDir
      ? path.resolve(cliDir, "../../../native/out", platformDir, fileName)
      : null,
    cliDir
      ? path.resolve(cliDir, "../../../../native/out", platformDir, fileName)
      : null,
    path.resolve(process.cwd(), "packages/native/out", platformDir, fileName),
    path.resolve(
      moduleDirname,
      "../../../native/out",
      platformDir,
      fileName,
    ),
    path.resolve(
      moduleDirname,
      "../../../../native/out",
      platformDir,
      fileName,
    ),
    // Live worker trees contain tracked source, not the installed native binaries.
    hostDir ? path.join(hostDir, "packages/native/out", platformDir, fileName) : null,
    sourceDir ? path.join(sourceDir, "packages/native/out", platformDir, fileName) : null,
  ];

  for (const candidate of candidates) {
    if (candidate && existsSync(candidate)) {
      return candidate;
    }
  }

  return null;
};

type NativeHelperResult = {
  helperPath: string;
  status: number;
  stdout: string;
  stderr: string;
  error?: Error;
  timedOut?: boolean;
};

const readTrimmedFile = (filePath: string) => {
  try {
    return readFileSync(filePath, "utf8").trim();
  } catch {
    return "";
  }
};

const cleanupTempDir = (tempDir: string) => {
  try {
    rmSync(tempDir, { recursive: true, force: true });
  } catch {
  }
};

const killDetachedProcess = (pid: number | undefined, reason: string) => {
  signalOwnChild(pid, "SIGKILL", { reason, group: true });
};

export const runNativeHelper = async (args: {
  helperName: string;
  helperArgs: string[];
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
}): Promise<NativeHelperResult> => {
  const helperPath = resolveNativeHelperPath(args.helperName);
  if (!helperPath) {
    throw new Error(
      `Native helper "${args.helperName}" was not found. Build packages/native first.`,
    );
  }

  const tempDir = mkdtempSync(path.join(os.tmpdir(), "stella-native-helper-"));
  const stdoutPath = path.join(tempDir, "stdout.txt");
  const stderrPath = path.join(tempDir, "stderr.txt");
  const stdoutFd = openSync(stdoutPath, "w");
  const stderrFd = openSync(stderrPath, "w");

  try {
    const child = spawn(helperPath, args.helperArgs, {
      detached: process.platform !== "win32",
      stdio: ["ignore", stdoutFd, stderrFd],
      windowsHide: true,
      env: args.env,
    });
    child.unref();

    const result = await new Promise<NativeHelperResult>((resolve) => {
      let settled = false;
      const signal = getComputerExecutionSignal();
      const finish = (result: NativeHelperResult) => {
        if (settled) return;
        settled = true;
        cancelTimeout();
        signal?.removeEventListener("abort", onAbort);
        resolve(result);
      };
      const onAbort = () => {
        killDetachedProcess(child.pid, "native helper cancelled");
        const reason = signal?.reason;
        const error =
          reason instanceof Error
            ? reason
            : new Error("Native helper command aborted.");
        finish({
          helperPath,
          status: 1,
          stdout: readTrimmedFile(stdoutPath),
          stderr: error.message,
          error,
        });
      };
      child.once("error", (error) => {
        finish({
          helperPath,
          status: 1,
          stdout: readTrimmedFile(stdoutPath),
          stderr: readTrimmedFile(stderrPath),
          error,
        });
      });

      child.once("exit", (code) => {
        finish({
          helperPath,
          status: code ?? 1,
          stdout: readTrimmedFile(stdoutPath),
          stderr: readTrimmedFile(stderrPath),
        });
      });

      const timeoutMs = args.timeoutMs ?? DEFAULT_TIMEOUT_MS;
      const cancelTimeout = forkTimeoutFiber(timeoutMs, () => {
        killDetachedProcess(child.pid, "native helper timed out");
        const stdout = readTrimmedFile(stdoutPath);
        const stderr = readTrimmedFile(stderrPath);
        const message =
          stderr ||
          `Native helper "${args.helperName}" timed out after ${timeoutMs}ms.`;
        finish({
          helperPath,
          status: 1,
          stdout,
          stderr: message,
          timedOut: true,
        });
      });
      signal?.addEventListener("abort", onAbort, { once: true });
      if (signal?.aborted) onAbort();
    });

    if (!result.timedOut) {
      cleanupTempDir(tempDir);
    }
    return result;
  } finally {
    closeSync(stdoutFd);
    closeSync(stderrFd);
  }
};
