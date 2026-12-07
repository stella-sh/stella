import { spawn } from "child_process";
import type { ToolProcessIdentity } from "../types.js";
import { terminateProcessTree } from "@stella/node-shared/shared/process-tree.js";
import { isolateToolProcessLaunch } from "../process-isolation.js";
import {
  adoptContainedProcess,
  claimLinuxShellSlot,
  createTaskContainment,
  endContainedProcesses,
  gatedLaunch,
  releaseContainment,
  type TaskContainment,
} from "../../shared/task-containment.js";

export type SpawnedShell = ReturnType<typeof spawn>;

export type SpawnedPtyShell = {
  process: Bun.Subprocess;
  terminal: Bun.Terminal;
  write: (chars: string) => Promise<void>;
  resize: (cols: number, rows: number) => void;
  close: () => void;
};

const shellContainments = new WeakMap<object, TaskContainment>();

const prepareShellContainment = (
  shell: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  processIdentity: ToolProcessIdentity | undefined,
) => {
  const containment: TaskContainment = processIdentity
    ? { kind: "none" }
    : createTaskContainment("shell");
  return { containment, ...gatedLaunch(containment, shell, args, env) };
};

const adoptShell = (
  key: object,
  pid: number | undefined,
  containment: TaskContainment,
) => {
  adoptContainedProcess(containment, pid);
  shellContainments.set(key, containment);
};

export const spawnShellProcess = (
  shell: string,
  args: string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
  windowsVerbatimArguments = false,
  processIdentity?: ToolProcessIdentity,
) => {
  let preContainment: TaskContainment | undefined;
  if (
    process.platform === "linux" &&
    !processIdentity &&
    !windowsVerbatimArguments
  ) {
    preContainment = createTaskContainment("shell");
    const claimed = claimLinuxShellSlot(preContainment, shell, args, cwd, env);
    if (claimed) {
      adoptShell(claimed.child, claimed.child.pid, claimed.containment);
      claimed.child.once("exit", () => releaseContainment(claimed.containment));
      return claimed.child;
    }
  }
  const contained = preContainment
    ? { containment: preContainment, ...gatedLaunch(preContainment, shell, args, env) }
    : prepareShellContainment(shell, args, env, processIdentity);
  const launch = isolateToolProcessLaunch({
    command: contained.command,
    commandArgs: contained.args,
    identity: processIdentity,
  });
  const child = spawn(launch.command, launch.args, {
    cwd,
    env,
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
    windowsVerbatimArguments,
    detached: process.platform !== "win32",
    ...(launch.nativeIdentity
      ? {
          uid: launch.nativeIdentity.uid,
          gid: launch.nativeIdentity.gid,
        }
      : {}),
  });
  adoptShell(child, child.pid, contained.containment);
  child.once("exit", () => releaseContainment(contained.containment));
  return child;
};

const DEFAULT_PTY_COLUMNS = 80;
const DEFAULT_PTY_ROWS = 24;
export const PTY_OUTPUT_SETTLE_MS = 15;
export const PTY_OUTPUT_MAX_SETTLE_MS = 100;

type PtyShellCallbacks = {
  onData: (data: string) => void;
  onExit: (
    exitCode: number | null,
    signalCode: NodeJS.Signals | number | null,
    error?: Error,
  ) => void;
  onTerminalExit: (exitCode: number) => void;
};

/**
 * Spawn a shell through Bun's native terminal transport. Bun maps this to
 * openpty(3) on macOS/Linux and CreatePseudoConsole (ConPTY) on Windows.
 *
 * Bun may invoke spawn callbacks before `Bun.spawn` returns, so every callback
 * crosses a microtask boundary. That guarantees startShell has installed the
 * returned transport on its managed record before lifecycle events arrive.
 */
export const spawnPtyShellProcess = (
  shell: string,
  args: string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
  windowsVerbatimArguments: boolean,
  callbacks: PtyShellCallbacks,
  processIdentity?: ToolProcessIdentity,
): SpawnedPtyShell => {
  const bunRuntime = (globalThis as typeof globalThis & { Bun?: typeof Bun })
    .Bun;
  if (!bunRuntime || typeof bunRuntime.Terminal !== "function") {
    throw new Error(
      "PTY execution requires Stella's bundled Bun runtime with Bun.Terminal support.",
    );
  }

  const drainWaiters = new Set<() => void>();
  const outputDecoder = new TextDecoder();
  const terminal = new bunRuntime.Terminal({
    cols: DEFAULT_PTY_COLUMNS,
    rows: DEFAULT_PTY_ROWS,
    name: "xterm-256color",
    data: (_terminal, data) => {
      const chunk = outputDecoder.decode(data, { stream: true });
      if (chunk) queueMicrotask(() => callbacks.onData(chunk));
    },
    drain: () => {
      const waiters = [...drainWaiters];
      drainWaiters.clear();
      for (const waiter of waiters) waiter();
    },
    exit: (_terminal, exitCode) => {
      const finalChunk = outputDecoder.decode();
      queueMicrotask(() => {
        if (finalChunk) callbacks.onData(finalChunk);
        callbacks.onTerminalExit(exitCode);
      });
    },
  });

  const contained = prepareShellContainment(shell, args, env, processIdentity);
  const launch = isolateToolProcessLaunch({
    command: contained.command,
    commandArgs: contained.args,
    identity: processIdentity,
  });
  let subprocess: Bun.Subprocess;
  try {
    subprocess = bunRuntime.spawn([launch.command, ...launch.args], {
      cwd,
      env: {
        ...env,
        TERM: env.TERM?.trim() || "xterm-256color",
      },
      terminal,
      windowsHide: true,
      windowsVerbatimArguments,
      detached: process.platform !== "win32",
      ...(launch.nativeIdentity
        ? {
            uid: launch.nativeIdentity.uid,
            gid: launch.nativeIdentity.gid,
          }
        : {}),
      onExit: (_subprocess, exitCode, signalCode, error) => {
        releaseContainment(contained.containment);
        const normalizedError = error
          ? error instanceof Error
            ? error
            : new Error(String(error))
          : undefined;
        queueMicrotask(() =>
          callbacks.onExit(exitCode, signalCode, normalizedError),
        );
      },
    });
  } catch (error) {
    terminal.close();
    adoptContainedProcess(contained.containment, undefined);
    throw error;
  }
  adoptShell(subprocess, subprocess.pid, contained.containment);

  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    const waiters = [...drainWaiters];
    drainWaiters.clear();
    for (const waiter of waiters) waiter();
    if (!terminal.closed) terminal.close();
  };

  const write = async (chars: string): Promise<void> => {
    if (closed || terminal.closed) {
      throw new Error("PTY stdin is closed.");
    }
    const normalized =
      process.platform === "win32" ? chars.replace(/\r?\n/g, "\r") : chars;
    const bytes = new TextEncoder().encode(normalized);
    let offset = 0;
    while (offset < bytes.byteLength) {
      const written = terminal.write(bytes.subarray(offset));
      if (written > 0) {
        offset += Math.min(written, bytes.byteLength - offset);
        continue;
      }
      await new Promise<void>((resolve) => {
        drainWaiters.add(resolve);
      });
      if (closed || terminal.closed) {
        throw new Error("PTY stdin closed before all input was written.");
      }
    }
  };

  const resize = (cols: number, rows: number) => terminal.resize(cols, rows);

  return { process: subprocess, terminal, write, resize, close };
};

const shellTerminations = new WeakMap<object, Promise<void>>();

const terminateShellTree = (
  key: object,
  pid: number | undefined,
  isRootRunning: () => boolean,
): Promise<void> => {
  const existing = shellTerminations.get(key);
  if (existing) return existing;
  const reason = "ending a shell tool command (stop, abort or timeout)";
  const termination = terminateProcessTree(pid, {
    isRootRunning,
    forceAfterMs: 1_000,
    reason,
  })
    .then(() => {
      const containment = shellContainments.get(key);
      return containment ? endContainedProcesses(containment, reason) : undefined;
    })
    .finally(() => {
      shellTerminations.delete(key);
    });
  shellTerminations.set(key, termination);
  return termination;
};

export const terminateShellProcess = (child: SpawnedShell): Promise<void> =>
  terminateShellTree(
    child,
    child.pid,
    () => child.exitCode === null && child.signalCode === null,
  );

export const terminatePtyShellProcess = (
  pty: SpawnedPtyShell,
): Promise<void> => {
  const isRootRunning = () =>
    pty.process.exitCode === null && pty.process.signalCode === null;
  // On pre-24H2 Windows, ClosePseudoConsole can block while a live child is
  // flushing. Kill the process first and close the terminal only after exit.
  if (!isRootRunning()) pty.close();
  return terminateShellTree(pty.process, pty.process.pid, isRootRunning).then(
    () => {
      if (!isRootRunning()) pty.close();
    },
  );
};

