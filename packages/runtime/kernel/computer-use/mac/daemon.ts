import fs from "node:fs";
import { spawn, type StdioOptions } from "node:child_process";
import net from "node:net";
import path from "node:path";
import {
  automationSocketsRootDir,
  maxAutomationSocketPathBytes,
  resolveAutomationSocketPath,
} from "@stella/node-shared/computer-use/automation-socket-paths.js";
import {
  resolveNativeHelperPath,
  runNativeHelper,
} from "../../cli/native-helper.js";
import {
  requestAutomationDaemonSpawnFromBridge,
  requestDesktopPermissionFromBridge,
  type DesktopPermissionRequestResult,
} from "../../connectors/cli-broker-client.js";
import { forkCancelableTimeout } from "../effect-runtime.js";
import {
  abortableComputerDelay,
  getComputerExecutionEnv,
  getComputerExecutionSignal,
  getComputerExecutionTimeoutMs,
} from "../execution-context.js";
import type { JsonObject } from "../contract.js";
import { ComputerUseResourceStaleError } from "../resource-arbiter.js";
import {
  computerStateDir,
  helperNewerThanDaemon,
  killProcessGroup,
  pidIsRunning,
  readPidFile,
} from "../session-fs.js";
import type { Rect } from "./ax-format.js";
import type { SessionPaths } from "./session-paths.js";
import { withoutTaskProcessOwnership } from "../../shared/task-processes.js";
import { signalRecordedProcess } from "@stella/node-shared/shared/process-identity.js";

type AutomationDaemonRequestPayload = {
  seq: number;
  argv: string[];
  env: Record<string, string>;
};

type AutomationDaemonResponsePayload = {
  seq: number;
  status: number;
  stdout: string;
  stderr: string;
};

export type TypedAutomationTarget = {
  pid?: number;
  appName?: string;
  bundleId?: string;
};

export type TypedAutomationState = {
  path: string;
  sessionId: string;
  screenshotPath?: string;
  windowId?: number;
  expandSurfaces?: boolean;
  screenshotPolicy?: "auto" | "always" | "never";
  inlineScreenshot?: boolean;
  raise?: boolean;
};

export type TypedAutomationAction = {
  kind: string;
  ref?: string;
  text?: string;
  name?: string;
  key?: string;
  direction?: string;
  selection?: string;
  prefix?: string;
  suffix?: string;
  mouseButton?: string;
  clickCount?: number;
  pages?: number;
  x?: number;
  y?: number;
  via?: number[][];
  fromX?: number;
  fromY?: number;
  toX?: number;
  toY?: number;
  options?: {
    allowHid?: boolean;
    coordinateFallback?: boolean;
    raise?: boolean;
    showOverlay?: boolean;
    deferObservation?: boolean;
    quickGlide?: boolean;
  };
};

export type TypedAutomationObservationPrecondition = {
  observedStateId: string;
  observedVisualStateId?: string;
  targetPid: number;
  targetBundleId?: string;
  windowId?: number;
  windowTitle?: string;
  windowFrame?: Rect;
  observerRevision?: number;
  materializedRevision?: number;
  visualTreeRevision?: number;
  screenshotWidthPx?: number;
  screenshotHeightPx?: number;
};

export type TypedAutomationOperation = {
  type: string;
  target?: TypedAutomationTarget;
  state?: TypedAutomationState;
  action?: TypedAutomationAction;
  precondition?: TypedAutomationObservationPrecondition;
  operations?: TypedAutomationOperation[];
  durationMs?: number;
};

type TypedAutomationDaemonResponsePayload = {
  schemaVersion: number;
  protocolVersion: number;
  seq: number;
  ok: boolean;
  status: number;
  result?: unknown;
  error?: { code: string; message: string; details?: JsonObject };
};

export class AutomationDaemonOperationError extends Error {
  constructor(
    message: string,
    readonly code: string | undefined,
  ) {
    super(message);
    this.name = "AutomationDaemonOperationError";
  }
}

const TYPED_AUTOMATION_SCHEMA_VERSION = 2;
const TYPED_AUTOMATION_PROTOCOL_VERSION = 2;

export type AutomationHelperResult = {
  status: number;
  stdout: string;
  stderr: string;
  error?: Error;
  timedOut?: boolean;
};

type AccessibilityPermissionPayload = {
  ok: boolean;
  granted: boolean;
  message: string;
  warnings: string[];
};

type AutomationDaemonReadyResult = { ok: true } | { ok: false; error: string };

const automationDaemonStartupBudgetMs = 7_500;
const parseNonNegativeIntegerEnv = (
  value: string | undefined,
  fallback: number,
) => {
  if (value === undefined || value.trim() === "") {
    return fallback;
  }
  const parsed = Number.parseInt(value, 10);
  if (!Number.isFinite(parsed)) {
    return fallback;
  }
  return Math.max(0, parsed);
};
const automationAccessibilityWaitMs = () =>
  parseNonNegativeIntegerEnv(
    getComputerExecutionEnv().STELLA_COMPUTER_ACCESSIBILITY_WAIT_MS,
    30_000,
  );
const automationAccessibilityPollIntervalMs = 500;
export const automationDaemonRequestTimeoutMs = 30_000;

const delayMs = abortableComputerDelay;

// Sockets live under a short home-anchored directory (not the state dir) so
// the path stays inside the 104-byte macOS sockaddr_un cap; see
// automation-socket-paths.ts for the layout and collision rationale.
export const automationSocketsDir = () => automationSocketsRootDir();

export const automationSocketPath = (sessionPaths: SessionPaths) =>
  resolveAutomationSocketPath(computerStateDir(), sessionPaths.sessionId);

export const automationPidPath = (sessionPaths: SessionPaths) =>
  path.join(sessionPaths.sessionDir, "automation.pid");

const automationLogPath = (sessionPaths: SessionPaths) =>
  path.join(sessionPaths.sessionDir, "automation-daemon.log");

const daemonTarget = (sessionPaths: SessionPaths) => ({
  commandIncludes: ["--pid-file", automationPidPath(sessionPaths)],
});

export const automationHostPidPath = (sessionPaths: SessionPaths) =>
  path.join(sessionPaths.sessionDir, "automation.host-pid");

const resetAutomationDaemonFiles = (sessionPaths: SessionPaths) => {
  fs.rmSync(automationPidPath(sessionPaths), { force: true });
  fs.rmSync(automationSocketPath(sessionPaths), { force: true });
  fs.rmSync(automationHostPidPath(sessionPaths), { force: true });
};

export const recoverAutomationDaemon = (sessionPaths: SessionPaths) => {
  const pid = readPidFile(automationPidPath(sessionPaths));
  killProcessGroup(pid, daemonTarget(sessionPaths), "recovering the desktop automation daemon");
  resetAutomationDaemonFiles(sessionPaths);
  return pid;
};

export const stopAutomationDaemon = (sessionPaths: SessionPaths) => {
  const pid = readPidFile(automationPidPath(sessionPaths));
  if (pid && pidIsRunning(pid)) {
    killProcessGroup(pid, daemonTarget(sessionPaths), "stopping the desktop automation daemon");
  }
  resetAutomationDaemonFiles(sessionPaths);
  return pid !== null;
};

export const stopAutomationDaemonGracefully = async (
  sessionPaths: SessionPaths,
  graceMs = 2_000,
) => {
  const pid = readPidFile(automationPidPath(sessionPaths));
  if (!pid || !pidIsRunning(pid)) {
    resetAutomationDaemonFiles(sessionPaths);
    return false;
  }
  const target = { pid, identity: null, commandIncludes: daemonTarget(sessionPaths).commandIncludes };
  if (signalRecordedProcess(target, "SIGTERM", { reason: "stopping the desktop automation daemon" }) === "sent") {
    for (let waited = 0; waited < graceMs && pidIsRunning(pid); waited += 50) {
      await delayMs(50);
    }
    if (pidIsRunning(pid)) {
      killProcessGroup(pid, daemonTarget(sessionPaths), "desktop automation daemon ignored SIGTERM");
    }
  }
  if (readPidFile(automationPidPath(sessionPaths)) === pid) {
    resetAutomationDaemonFiles(sessionPaths);
  }
  return true;
};

const writeAutomationHostPid = (sessionPaths: SessionPaths, pid: number) => {
  try {
    fs.writeFileSync(automationHostPidPath(sessionPaths), String(pid), "utf8");
  } catch {}
};

const automationDaemonSpawnedByDeadHost = (sessionPaths: SessionPaths) => {
  const hostPid = readPidFile(automationHostPidPath(sessionPaths));
  return hostPid !== null && !pidIsRunning(hostPid);
};

const automationLogTail = (sessionPaths: SessionPaths, maxChars = 700) => {
  try {
    const raw = fs.readFileSync(automationLogPath(sessionPaths), "utf8").trim();
    if (!raw) return "";
    return raw.length > maxChars ? `…${raw.slice(-maxChars)}` : raw;
  } catch {
    return "";
  }
};

const truncateAutomationLog = (sessionPaths: SessionPaths) => {
  try {
    fs.mkdirSync(sessionPaths.sessionDir, { recursive: true });
    fs.writeFileSync(automationLogPath(sessionPaths), "", "utf8");
  } catch {}
};

const accessibilityGuidance =
  'In System Settings → Privacy & Security → Accessibility, use the entry selected by the macOS alert (the running engine, not the launcher; both can be named Stella). If already enabled, fully quit and reopen Stella before retrying. Do not repeatedly toggle permissions or choose by icon.';

const describeDaemonStartupFailure = (
  sessionPaths: SessionPaths,
  fallback: string,
) => {
  const tail = automationLogTail(sessionPaths);
  if (!tail) {
    return fallback;
  }
  if (/accessibility permission/i.test(tail)) {
    return `desktop_automation daemon exited: macOS Accessibility is not granted for the process that runs Stella's automation. ${accessibilityGuidance} (daemon output: ${tail})`;
  }
  return `desktop_automation daemon failed to start: ${tail}`;
};

const filteredAutomationDaemonEnv = () =>
  Object.fromEntries(
    Object.entries(getComputerExecutionEnv()).filter(
      ([key, value]) =>
        key.startsWith("STELLA_COMPUTER_") && typeof value === "string",
    ),
  ) as Record<string, string>;

type AutomationAccessibilityState =
  | { ok: true; requiresHost: boolean }
  | { ok: false; error: string };

const promptForAutomationAccessibility = async (
  sessionPaths: SessionPaths,
): Promise<AutomationAccessibilityState> => {
  const accessibilityWaitMs = automationAccessibilityWaitMs();
  if (process.platform !== "darwin" || accessibilityWaitMs <= 0) {
    return { ok: true, requiresHost: false };
  }

  const checkAccessibility = async (
    openSettings: boolean,
  ): Promise<AutomationDaemonReadyResult> => {
    const helperArgs = [
      "accessibility-permission",
      ...(openSettings ? ["--open-settings"] : []),
      "--wait-ms",
      "0",
    ];
    const result = await runNativeHelper({
      helperName: "desktop_automation",
      helperArgs,
      env: {
        ...getComputerExecutionEnv(),
        STELLA_COMPUTER_SESSION: sessionPaths.sessionId,
        STELLA_COMPUTER_STATE_DIR: computerStateDir(),
      },
      timeoutMs: 5_000,
    });

    if (result.error) {
      return { ok: false, error: result.error.message };
    }
    if (!result.stdout) {
      return {
        ok: false,
        error:
          result.stderr ||
          "Accessibility permission is required for the desktop_automation daemon.",
      };
    }

    try {
      const payload = parseJson<AccessibilityPermissionPayload>(result.stdout);
      if (payload.granted) {
        return { ok: true };
      }
      return { ok: false, error: payload.message };
    } catch {
      return {
        ok: false,
        error:
          result.stderr ||
          "Accessibility permission is required for the desktop_automation daemon.",
      };
    }
  };

  // The live host spawns the daemon. A worker that outlived a restart can have
  // different TCC attribution, so neither its grant nor its denial answers for
  // the host. Ask once, then check the *host* silently until the user decides.
  const socketPath = getComputerExecutionEnv().STELLA_CLI_BRIDGE_SOCK;
  if (socketPath) {
    const deadline = performance.now() + accessibilityWaitMs;
    let kind: "accessibility" | "accessibility-status" = "accessibility";
    do {
      let result: DesktopPermissionRequestResult;
      try {
        result = await requestDesktopPermissionFromBridge({
          socketPath,
          kind,
          timeoutMs: Math.max(1, Math.ceil(deadline - performance.now())),
        });
      } catch (error) {
        result = { ok: false, reason: (error as Error).message || "bridge_failed" };
      }
      if (!result.ok) {
        return { ok: false, error: `Could not check Accessibility with the Stella app (${result.reason}). Fully quit and reopen Stella, then retry.` };
      }
      if (result.granted) {
        return { ok: true, requiresHost: true };
      }
      kind = "accessibility-status";
      await delayMs(Math.min(automationAccessibilityPollIntervalMs, Math.max(0, deadline - performance.now())));
    } while (performance.now() < deadline);
    return { ok: false, error: `macOS has not granted Accessibility to the running Stella app. ${accessibilityGuidance}` };
  }

  let lastResult = await checkAccessibility(true);
  if (lastResult.ok) {
    return { ok: true, requiresHost: false };
  }

  const deadline = performance.now() + accessibilityWaitMs;
  while (performance.now() < deadline) {
    await delayMs(automationAccessibilityPollIntervalMs);
    lastResult = await checkAccessibility(false);
    if (lastResult.ok) {
      return { ok: true, requiresHost: false };
    }
  }

  return {
    ok: false,
    error: `${
      lastResult.ok
        ? "Accessibility permission is required for the desktop_automation daemon."
        : lastResult.error
    } ${accessibilityGuidance}`,
  };
};

const spawnAutomationDaemonViaHost = async (
  sessionPaths: SessionPaths,
  socketPath: string,
  pidPath: string,
): Promise<{ ok: true } | { ok: false; reason: string } | null> => {
  if (process.platform !== "darwin") {
    return null;
  }
  const bridgeSocketPath = getComputerExecutionEnv().STELLA_CLI_BRIDGE_SOCK;
  if (!bridgeSocketPath) {
    return null;
  }
  const result = await requestAutomationDaemonSpawnFromBridge({
    socketPath: bridgeSocketPath,
    params: {
      daemonSocketPath: socketPath,
      pidPath,
      logPath: automationLogPath(sessionPaths),
      sessionId: sessionPaths.sessionId,
      stateDir: computerStateDir(),
      env: filteredAutomationDaemonEnv(),
    },
    timeoutMs: 15_000,
  });
  if (result.ok) {
    writeAutomationHostPid(sessionPaths, result.hostPid);
    return { ok: true };
  }
  if (result.reason === "unsupported") {
    return null;
  }
  return { ok: false, reason: result.reason };
};

const spawnAutomationDaemonLocally = (
  sessionPaths: SessionPaths,
  helperPath: string,
  socketPath: string,
  pidPath: string,
): { onSpawnError: () => Error | null; hasExited: () => boolean } => {
  let stdio: StdioOptions = "ignore";
  let logFd: number | null = null;
  try {
    logFd = fs.openSync(automationLogPath(sessionPaths), "a");
    stdio = ["ignore", logFd, logFd];
  } catch {}
  let child: ReturnType<typeof spawn>;
  try {
    child = spawn(
      helperPath,
      ["daemon", "--socket-path", socketPath, "--pid-file", pidPath],
      {
        detached: process.platform !== "win32",
        stdio,
        windowsHide: true,
        env: {
          ...withoutTaskProcessOwnership(getComputerExecutionEnv()),
          STELLA_COMPUTER_SESSION: sessionPaths.sessionId,
          STELLA_COMPUTER_STATE_DIR: computerStateDir(),
        },
      },
    );
  } finally {
    if (logFd !== null) {
      fs.closeSync(logFd);
    }
  }
  const startup: { error: Error | null; exited: boolean } = {
    error: null,
    exited: false,
  };
  child.once("error", (error) => {
    startup.error = error;
  });
  child.once("exit", () => {
    startup.exited = true;
  });
  child.unref();
  return {
    onSpawnError: () => startup.error,
    hasExited: () => startup.exited,
  };
};

const ensureAutomationDaemon = async (
  sessionPaths: SessionPaths,
): Promise<AutomationDaemonReadyResult> => {
  const pidPath = automationPidPath(sessionPaths);
  const socketPath = automationSocketPath(sessionPaths);
  const socketPathBytes = Buffer.byteLength(socketPath, "utf8");
  if (socketPathBytes > maxAutomationSocketPathBytes) {
    return {
      ok: false,
      error: `desktop_automation daemon socket path "${socketPath}" is ${socketPathBytes} bytes, above the ${maxAutomationSocketPathBytes}-byte limit imposed by the macOS 104-byte Unix socket path cap. Your home directory path is too long for desktop automation.`,
    };
  }
  const helperPath = resolveNativeHelperPath("desktop_automation");
  if (!helperPath) {
    return {
      ok: false,
      error:
        'Native helper "desktop_automation" was not found. Build desktop/native first.',
    };
  }
  const existingPid = readPidFile(pidPath);
  if (existingPid && pidIsRunning(existingPid) && fs.existsSync(socketPath)) {
    const staleHost =
      process.platform === "darwin" &&
      automationDaemonSpawnedByDeadHost(sessionPaths);
    if (!helperNewerThanDaemon(helperPath, pidPath) && !staleHost) {
      return { ok: true };
    }
    killProcessGroup(existingPid, daemonTarget(sessionPaths), "replacing an outdated desktop automation daemon");
    resetAutomationDaemonFiles(sessionPaths);
  }
  if (existingPid && pidIsRunning(existingPid) && !fs.existsSync(socketPath)) {
    killProcessGroup(existingPid, daemonTarget(sessionPaths), "desktop automation daemon lost its socket");
  }
  resetAutomationDaemonFiles(sessionPaths);
  fs.mkdirSync(automationSocketsDir(), { recursive: true });

  const permission = await promptForAutomationAccessibility(sessionPaths);
  if (!permission.ok) {
    return permission;
  }

  truncateAutomationLog(sessionPaths);
  let onSpawnError: (() => Error | null) | null = null;
  let hasExited: (() => boolean) | null = null;
  const hostSpawn = await spawnAutomationDaemonViaHost(
    sessionPaths,
    socketPath,
    pidPath,
  );
  if (hostSpawn && !hostSpawn.ok) {
    return {
      ok: false,
      error: `desktop_automation daemon could not be spawned by the Stella app process: ${hostSpawn.reason}`,
    };
  }
  if (!hostSpawn) {
    if (permission.requiresHost) {
      return {
        ok: false,
        error: `Stella has macOS Accessibility, but the connected app cannot launch its automation helper. Fully quit and reopen Stella, then retry.`,
      };
    }
    const local = spawnAutomationDaemonLocally(
      sessionPaths,
      helperPath,
      socketPath,
      pidPath,
    );
    onSpawnError = local.onSpawnError;
    hasExited = local.hasExited;
  }

  for (
    let attempt = 0;
    attempt < Math.ceil(automationDaemonStartupBudgetMs / 25);
    attempt += 1
  ) {
    await delayMs(25);
    const spawnError = onSpawnError?.();
    if (spawnError) {
      resetAutomationDaemonFiles(sessionPaths);
      return {
        ok: false,
        error: `desktop_automation daemon failed to start: ${spawnError.message}`,
      };
    }
    const pid = readPidFile(pidPath);
    if (pid && pidIsRunning(pid) && fs.existsSync(socketPath)) {
      return { ok: true };
    }
    if (hasExited?.() && (!pid || !pidIsRunning(pid))) {
      break;
    }
  }
  resetAutomationDaemonFiles(sessionPaths);
  return {
    ok: false,
    error: describeDaemonStartupFailure(
      sessionPaths,
      `desktop_automation daemon failed to start after ${automationDaemonStartupBudgetMs}ms`,
    ),
  };
};

export const runAutomationDaemonCommand = async (
  sessionPaths: SessionPaths,
  helperArgs: string[],
  timeoutMs = automationDaemonRequestTimeoutMs,
): Promise<AutomationHelperResult> => {
  const daemonReady = await ensureAutomationDaemon(sessionPaths);
  if (!daemonReady.ok) {
    resetAutomationDaemonFiles(sessionPaths);
    return {
      status: 1,
      stdout: "",
      stderr:
        daemonReady.error ||
        `desktop_automation daemon failed to start after ${automationDaemonStartupBudgetMs}ms`,
    };
  }

  const seq = Date.now() * 1000 + Math.floor(Math.random() * 1000);
  const payload = JSON.stringify({
    seq,
    argv: helperArgs,
    env: {
      ...filteredAutomationDaemonEnv(),
      STELLA_COMPUTER_SESSION: sessionPaths.sessionId,
      STELLA_COMPUTER_STATE_DIR: computerStateDir(),
    },
  } satisfies AutomationDaemonRequestPayload);

  return await new Promise<AutomationHelperResult>((resolve) => {
    let settled = false;
    const responseChunks: Buffer[] = [];
    const socket = net.createConnection({
      path: automationSocketPath(sessionPaths),
    });
    const signal = getComputerExecutionSignal();
    const settle = (result: AutomationHelperResult) => {
      if (settled) return;
      settled = true;
      cancelTimer();
      signal?.removeEventListener("abort", onAbort);
      socket.destroy();
      resolve(result);
    };
    const onAbort = () => {
      const reason = signal?.reason;
      recoverAutomationDaemon(sessionPaths);
      settle({
        status: 1,
        stdout: "",
        stderr:
          reason instanceof Error
            ? reason.message
            : "Computer command aborted.",
        error:
          reason instanceof Error
            ? reason
            : new Error("Computer command aborted."),
      });
    };
    const cancelTimer = forkCancelableTimeout(timeoutMs, () => {
      recoverAutomationDaemon(sessionPaths);
      settle({
        status: 1,
        stdout: "",
        stderr: `desktop_automation daemon timed out after ${timeoutMs}ms`,
        timedOut: true,
      });
    });

    socket.on("connect", () => {
      socket.write(`${payload}\n`);
    });
    socket.on("data", (chunk) => {
      responseChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    });
    socket.on("end", () => {
      try {
        const responseText = Buffer.concat(responseChunks).toString("utf8");
        const response =
          parseJson<AutomationDaemonResponsePayload>(responseText);
        if (response.seq !== seq) {
          settle({
            status: 1,
            stdout: "",
            stderr:
              "desktop_automation daemon returned a mismatched response sequence",
          });
          return;
        }
        settle({
          status: response.status,
          stdout: response.stdout,
          stderr: response.stderr,
        });
      } catch {
        settle({
          status: 1,
          stdout: "",
          stderr: "desktop_automation daemon returned an invalid response",
        });
      }
    });
    socket.on("error", (error) => {
      const pid = readPidFile(automationPidPath(sessionPaths));
      if (pid && !pidIsRunning(pid)) {
        resetAutomationDaemonFiles(sessionPaths);
      }
      settle({
        status: 1,
        stdout: "",
        stderr:
          error instanceof Error
            ? `desktop_automation daemon connection failed: ${error.message}`
            : "desktop_automation daemon connection failed",
      });
    });
    signal?.addEventListener("abort", onAbort, { once: true });
    if (signal?.aborted) onAbort();
  });
};

export const runAutomationDaemonTypedOperation = async (
  sessionPaths: SessionPaths,
  operation: TypedAutomationOperation,
  timeoutMs = getComputerExecutionTimeoutMs() ??
    automationDaemonRequestTimeoutMs,
): Promise<unknown> => {
  const daemonReady = await ensureAutomationDaemon(sessionPaths);
  if (!daemonReady.ok) {
    resetAutomationDaemonFiles(sessionPaths);
    throw new Error(
      daemonReady.error ||
        `desktop_automation daemon failed to start after ${automationDaemonStartupBudgetMs}ms`,
    );
  }

  const seq = Date.now() * 1000 + Math.floor(Math.random() * 1000);
  const payload = JSON.stringify({
    schemaVersion: TYPED_AUTOMATION_SCHEMA_VERSION,
    protocolVersion: TYPED_AUTOMATION_PROTOCOL_VERSION,
    seq,
    operation,
  });

  return await new Promise<unknown>((resolve, reject) => {
    let settled = false;
    const responseChunks: Buffer[] = [];
    const socket = net.createConnection({
      path: automationSocketPath(sessionPaths),
    });
    const signal = getComputerExecutionSignal();
    const settle = (error?: Error, value?: unknown) => {
      if (settled) return;
      settled = true;
      cancelTimer();
      signal?.removeEventListener("abort", onAbort);
      socket.destroy();
      if (error) reject(error);
      else resolve(value);
    };
    const onAbort = () => {
      const reason = signal?.reason;
      recoverAutomationDaemon(sessionPaths);
      settle(
        reason instanceof Error
          ? reason
          : new Error("Computer request aborted."),
      );
    };
    const cancelTimer = forkCancelableTimeout(timeoutMs, () => {
      recoverAutomationDaemon(sessionPaths);
      settle(
        new Error(`desktop_automation daemon timed out after ${timeoutMs}ms`),
      );
    });

    socket.on("connect", () => socket.write(`${payload}\n`));
    socket.on("data", (chunk) => {
      responseChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    });
    socket.on("end", () => {
      try {
        const response = parseJson<TypedAutomationDaemonResponsePayload>(
          Buffer.concat(responseChunks).toString("utf8"),
        );
        if (
          response.schemaVersion !== TYPED_AUTOMATION_SCHEMA_VERSION ||
          response.protocolVersion !== TYPED_AUTOMATION_PROTOCOL_VERSION ||
          response.seq !== seq
        ) {
          const pid = readPidFile(automationPidPath(sessionPaths));
          killProcessGroup(pid, daemonTarget(sessionPaths), "desktop automation daemon did not come up");
          resetAutomationDaemonFiles(sessionPaths);
          settle(
            new Error(
              "desktop_automation returned a mismatched typed response",
            ),
          );
          return;
        }
        if (!response.ok || response.status !== 0) {
          if (response.error?.code === "stale_observation") {
            const details = response.error.details;
            const observed = details?.observed;
            const current = details?.current;
            const observedObject =
              observed &&
              typeof observed === "object" &&
              !Array.isArray(observed)
                ? (observed as JsonObject)
                : undefined;
            const currentObject =
              current && typeof current === "object" && !Array.isArray(current)
                ? (current as JsonObject)
                : undefined;
            const observedStateId =
              typeof observedObject?.state_id === "string"
                ? observedObject.state_id
                : "state_observed";
            const currentStateId =
              typeof currentObject?.state_id === "string"
                ? currentObject.state_id
                : "native_state_changed";
            settle(
              new ComputerUseResourceStaleError(
                observedStateId,
                currentStateId,
                {
                  ...(observedObject ? { nativeObserved: observedObject } : {}),
                  ...(currentObject ? { nativeCurrent: currentObject } : {}),
                  ...(typeof details?.reason === "string"
                    ? { nativeReason: details.reason }
                    : {}),
                },
              ),
            );
            return;
          }
          settle(
            new AutomationDaemonOperationError(
              response.error?.message ||
                `desktop_automation typed request failed with status ${response.status}`,
              response.error?.code,
            ),
          );
          return;
        }
        settle(undefined, response.result);
      } catch (error) {
        const pid = readPidFile(automationPidPath(sessionPaths));
        killProcessGroup(pid, daemonTarget(sessionPaths), "desktop automation daemon did not come up");
        resetAutomationDaemonFiles(sessionPaths);
        settle(
          error instanceof Error
            ? new Error(
                `desktop_automation returned an invalid typed response: ${error.message}`,
              )
            : new Error(
                "desktop_automation returned an invalid typed response",
              ),
        );
      }
    });
    socket.on("error", (error) => {
      const pid = readPidFile(automationPidPath(sessionPaths));
      killProcessGroup(pid, daemonTarget(sessionPaths), "desktop automation daemon did not come up");
      resetAutomationDaemonFiles(sessionPaths);
      settle(
        new Error(
          `desktop_automation daemon connection failed: ${error.message}`,
        ),
      );
    });
    signal?.addEventListener("abort", onAbort, { once: true });
    if (signal?.aborted) onAbort();
  });
};

export const parseJson = <T>(text: string): T => {
  try {
    return JSON.parse(text) as T;
  } catch (error) {
    throw new Error(
      `Failed to parse desktop automation response: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
};
