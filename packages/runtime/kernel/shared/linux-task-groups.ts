import { existsSync, mkdirSync, readFileSync, rmdirSync, statSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { forkEvery } from "@stella/node-shared/shared/effect-timers.js";
import {
  linuxTaskBudget,
  openLinuxTaskScope,
  TASK_CGROUP_ENV,
  validateTaskRoot,
} from "@stella/node-shared/shared/linux-task-scope.js";

export type TaskContainmentLabel = "shell" | "code" | "claude-code" | "antigravity";
export type LinuxScope = { kind: "linux-scope"; unit: string; cgroupDir: string };
export type LinuxTaskHost = {
  root: string;
  runtimeDir: string;
  memory: number;
  swap?: number;
  alive: () => boolean;
  pid?: number;
};

const byteOverride = (name: string) => {
  const raw = process.env[name]?.trim();
  if (!raw || !/^\d+$/.test(raw)) return undefined;
  const value = Number(raw);
  return Number.isSafeInteger(value) ? value : undefined;
};

// Decide from host capabilities at worker startup, never from a failed
// scope request. A slow manager, lost keeper or invalid supplied root must
// not turn a protected desktop into an unprotected one.
const unsupportedReason = (): string | undefined => {
  if (process.platform !== "linux" || process.env[TASK_CGROUP_ENV] !== undefined) return;
  try {
    const controllers = "/sys/fs/cgroup/cgroup.controllers";
    const present = (file: string) => Boolean(statSync(file, { throwIfNoEntry: false }));
    if (!present(controllers) || !readFileSync(controllers, "utf8").split(/\s+/).includes("memory")) {
      return "no cgroup v2 memory controller";
    }
    // A jailed session may have a private D-Bus but no systemd user manager.
    // Check the host path as well, even when XDG_RUNTIME_DIR was overridden.
    const dirs = new Set([`/run/user/${process.getuid!()}`, process.env.XDG_RUNTIME_DIR]);
    const systemd = present("/run/systemd/system");
    for (const dir of dirs) {
      if (dir && (present(`${dir}/systemd/private`) || (systemd && present(`${dir}/bus`)))) return;
    }
    return "no systemd user manager";
  } catch {
    // Inconclusive (e.g. a filesystem error) is not evidence of absence.
    return;
  }
};

const unsupported = unsupportedReason();
let warned = false;

let host: LinuxTaskHost | undefined;
let connecting: Promise<void> | undefined;
let failure = "";
let retryAt = 0;

const connect = async (): Promise<LinuxTaskHost> => {
  const budget = linuxTaskBudget();
  const configured = process.env[TASK_CGROUP_ENV]?.trim();
  const scope = configured
    ? { root: validateTaskRoot(configured), alive: () => existsSync(configured) }
    : await openLinuxTaskScope(budget);
  return {
    ...scope,
    runtimeDir: process.env.XDG_RUNTIME_DIR?.trim() || `/run/user/${process.getuid!()}`,
    memory: byteOverride("STELLA_TASK_MEMORY_MAX") ?? budget.memory,
    swap: byteOverride("STELLA_TASK_SWAP_MAX") ?? budget.swap,
  };
};

// Warm during worker startup. Only a cold launch ever waits, and a failed
// acquisition never turns into permission to spawn in the desktop's unit.
export const prepareLinuxTasks = (ready: (host: LinuxTaskHost) => void): Promise<void> | undefined => {
  if (process.platform !== "linux" || unsupported || host?.alive() || performance.now() < retryAt) return;
  host = undefined;
  connecting ??= connect().then((value) => {
    host = value;
    failure = "";
    ready(value);
  }, (error) => {
    failure = error instanceof Error ? error.message : String(error);
    retryAt = performance.now() + 1_000;
  }).finally(() => { connecting = undefined; });
  return connecting;
};

export const isTaskScopeKeeper = (pid: number) => host?.pid === pid && host.alive();

export const linuxTaskHost = () => {
  if (unsupported) {
    if (!warned) {
      warned = true;
      console.warn(`[task-containment] ${unsupported}; local commands and code helpers will run without separate memory limits. Set ${TASK_CGROUP_ENV} to a delegated sibling cgroup to enable limits.`);
    }
    return undefined;
  }
  if (!host?.alive()) {
    throw new Error([
      "Local execution stopped: Stella needs a separate Linux memory group.",
      `Enable cgroup v2 memory delegation in the systemd user session or set ${TASK_CGROUP_ENV} to a delegated sibling cgroup.`,
      failure,
    ].join(" ").trim());
  }
  return host;
};

const abandoned = new Set<string>();
let cancelReaper: (() => void) | undefined;

// rmdir is the kernel's atomic empty check. A successful shell may leave
// daemons behind; never kill them just to reclaim a directory.
export const releaseLinuxScope = ({ cgroupDir }: LinuxScope) => {
  try {
    rmdirSync(cgroupDir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EBUSY") return;
    abandoned.add(cgroupDir);
    cancelReaper ??= forkEvery(15_000, () => {
      for (const dir of abandoned) {
        try {
          rmdirSync(dir);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "EBUSY") continue;
        }
        abandoned.delete(dir);
      }
      if (!abandoned.size) {
        cancelReaper?.();
        cancelReaper = undefined;
      }
    });
  }
};

export const createLinuxScope = (label: TaskContainmentLabel, parent: LinuxTaskHost): LinuxScope => {
  const unit = `${label}-${randomUUID()}`;
  const cgroupDir = path.join(parent.root, unit);
  const scope: LinuxScope = { kind: "linux-scope", unit, cgroupDir };
  mkdirSync(cgroupDir);
  try {
    writeFileSync(`${cgroupDir}/memory.max`, String(parent.memory));
    if (parent.swap !== undefined) writeFileSync(`${cgroupDir}/memory.swap.max`, String(parent.swap));
    writeFileSync(`${cgroupDir}/memory.oom.group`, "1");
    return scope;
  } catch (error) {
    releaseLinuxScope(scope);
    throw error;
  }
};

// Only builtins before exec. Writing 0 migrates the caller, even inside a
// PID namespace. Failure (including a vanished scope) exits before exec.
const ENTER = `
echo 0 > "$1/cgroup.procs" || { echo 'Stella could not enter the task memory group.' >&2; exit 126; }
{ echo 500 > /proc/self/oom_score_adj; } 2>/dev/null || :
shift
exec "$@"`;

export const enterLinuxScope = (scope: LinuxScope, command: string, args: readonly string[]) => ({
  command: "/bin/sh",
  args: ["-p", "-c", ENTER, "stella-task", scope.cgroupDir, command, ...args],
});
