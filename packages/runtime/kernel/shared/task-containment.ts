import { accessSync, constants as fsConstants, readFileSync, statSync, writeFileSync } from "node:fs";
import { spawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import path from "node:path";
import { forkEvery, sleep } from "@stella/node-shared/shared/effect-timers.js";
import { logProcessSignal, readProcessCommand, readProcessIdentity } from "@stella/node-shared/shared/process-identity.js";
import {
  createLinuxScope, enterLinuxScope, linuxTaskHost, prepareLinuxTasks, releaseLinuxScope,
  type LinuxScope, type TaskContainmentLabel,
} from "./linux-task-groups.js";
import { claimLinuxLaunchSlot, fillLinuxLaunchSlots } from "./linux-launch-slot.js";

export type TaskContainment =
  | { kind: "none" }
  | LinuxScope
  | { kind: "windows-job"; job?: WindowsJob };

const SCOPE_SWEEP_GRACE_MS = 500;
const SCOPE_POLL_MS = 50;

export const prepareTaskContainment = () => prepareLinuxTasks(fillLinuxLaunchSlots);

const EXEC_CACHE_TTL_MS = 5_000;
const executableFileCache = new Map<string, number>();

const isExecutableFile = (file: string) => {
  const now = performance.now();
  const cachedUntil = executableFileCache.get(file);
  if (cachedUntil !== undefined && now < cachedUntil) return true;
  try {
    accessSync(file, fsConstants.X_OK);
    if (!statSync(file).isFile()) return false;
    if (executableFileCache.size >= 64) executableFileCache.clear();
    executableFileCache.set(file, now + EXEC_CACHE_TTL_MS);
    return true;
  } catch {
    return false;
  }
};

const resolveExecutablePath = (command: string, env: NodeJS.ProcessEnv): string | null => {
  if (command.includes("/")) return path.isAbsolute(command) && isExecutableFile(command) ? command : null;
  for (const dir of (env.PATH ?? "").split(path.delimiter)) {
    if (!dir) continue;
    const candidate = path.join(dir, command);
    if (isExecutableFile(candidate)) return candidate;
  }
  return null;
};

export const claimLinuxShellSlot = (
  command: string,
  args: readonly string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
) => {
  try {
    if (!statSync(cwd).isDirectory()) return null;
  } catch {
    return null;
  }
  const executablePath = resolveExecutablePath(command, env);
  if (!executablePath) return null;
  const host = linuxTaskHost();
  if (!host) return null;
  return claimLinuxLaunchSlot(host, { cwd, executablePath, argv: [command, ...args], env });
};
const scopeMembers = (cgroupDir: string): number[] => {
  try {
    return readFileSync(path.join(cgroupDir, "cgroup.procs"), "utf8")
      .split("\n")
      .map((line) => Number(line.trim()))
      .filter((pid) => Number.isInteger(pid) && pid > 1 && pid !== process.pid);
  } catch {
    return [];
  }
};

const signalScopeMembers = (pids: readonly number[], signal: NodeJS.Signals, reason: string, unit: string) => {
  for (const pid of pids) {
    let outcome: "sent" | "gone" | "failed" = "sent";
    try {
      process.kill(pid, signal);
    } catch (error) {
      outcome = (error as NodeJS.ErrnoException)?.code === "ESRCH" ? "gone" : "failed";
    }
    if (outcome === "gone") continue;
    logProcessSignal({
      pid,
      signal,
      reason,
      outcome,
      command: readProcessCommand(pid),
      identity: readProcessIdentity(pid),
      detail: `left in the command's scope ${unit}`,
    });
  }
};

/**
 * Everything still in the scope after its tree was stopped: children that
 * left the process group and lost their parent (setsid daemons, double
 * forks). Each pid read from the scope's cgroup is, by construction, one
 * this command started.
 */
const sweepLinuxScope = async (scope: LinuxScope, reason: string) => {
  const liveMembers = () => scopeMembers(scope.cgroupDir);
  let members = liveMembers();
  if (members.length === 0) return;
  signalScopeMembers(members, "SIGTERM", reason, scope.unit);
  const deadline = performance.now() + SCOPE_SWEEP_GRACE_MS;
  while (performance.now() < deadline) {
    await sleep(SCOPE_POLL_MS);
    members = liveMembers();
    if (members.length === 0) return;
  }
  signalScopeMembers(members, "SIGKILL", reason, scope.unit);
  try {
    writeFileSync(path.join(scope.cgroupDir, "cgroup.kill"), "1");
  } catch {}
};

type WindowsJob = { handle: unknown; closed: boolean; stopWatch?: () => void };

type Kernel32 = {
  CreateJobObjectW: (attributes: null, name: null) => unknown;
  SetInformationJobObject: (job: unknown, infoClass: number, info: unknown, length: number) => number;
  QueryInformationJobObject: (job: unknown, infoClass: number, info: unknown, length: number, returned: null) => number;
  AssignProcessToJobObject: (job: unknown, process: unknown) => number;
  TerminateJobObject: (job: unknown, exitCode: number) => number;
  OpenProcess: (access: number, inherit: number, pid: number) => unknown;
  CloseHandle: (handle: unknown) => number;
};

type WindowsFfi = { kernel32: Kernel32; ptr: (buffer: ArrayBufferView) => unknown };

const JOB_OBJECT_BASIC_ACCOUNTING_INFORMATION = 1;
const JOB_OBJECT_EXTENDED_LIMIT_INFORMATION = 9;
const JOB_OBJECT_LIMIT_BREAKAWAY_OK = 0x0800;
const JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x2000;
const PROCESS_TERMINATE = 0x0001;
const PROCESS_SET_QUOTA = 0x0100;
// JOBOBJECT_EXTENDED_LIMIT_INFORMATION on 64-bit Windows: LimitFlags sits at
// offset 16 of the 64-byte basic block; the whole struct is 144 bytes.
const EXTENDED_LIMIT_SIZE = 144;
const LIMIT_FLAGS_OFFSET = 16;
// JOBOBJECT_BASIC_ACCOUNTING_INFORMATION: ActiveProcesses at offset 40 of 48.
const BASIC_ACCOUNTING_SIZE = 48;
const ACTIVE_PROCESSES_OFFSET = 40;
const JOB_EMPTY_POLL_MS = 15_000;

let windowsFfi: WindowsFfi | null = null;
const windowsFfiLoad: Promise<WindowsFfi | null> | null =
  process.platform === "win32" &&
  (process.arch === "x64" || process.arch === "arm64") &&
  typeof (globalThis as { Bun?: unknown }).Bun !== "undefined"
    ? import("bun:ffi")
        .then(({ dlopen, FFIType, ptr }) => {
          const { symbols } = dlopen("kernel32.dll", {
            CreateJobObjectW: { args: [FFIType.ptr, FFIType.ptr], returns: FFIType.ptr },
            SetInformationJobObject: { args: [FFIType.ptr, FFIType.i32, FFIType.ptr, FFIType.u32], returns: FFIType.i32 },
            QueryInformationJobObject: {
              args: [FFIType.ptr, FFIType.i32, FFIType.ptr, FFIType.u32, FFIType.ptr],
              returns: FFIType.i32,
            },
            AssignProcessToJobObject: { args: [FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
            TerminateJobObject: { args: [FFIType.ptr, FFIType.u32], returns: FFIType.i32 },
            OpenProcess: { args: [FFIType.u32, FFIType.i32, FFIType.u32], returns: FFIType.ptr },
            CloseHandle: { args: [FFIType.ptr], returns: FFIType.i32 },
          });
          windowsFfi = { kernel32: symbols as unknown as Kernel32, ptr: ptr as WindowsFfi["ptr"] };
          return windowsFfi;
        })
        .catch(() => null)
    : null;

const closeWindowsJob = (job: WindowsJob) => {
  if (job.closed || !windowsFfi) return;
  job.closed = true;
  job.stopWatch?.();
  windowsFfi.kernel32.CloseHandle(job.handle);
};

const createWindowsJob = (ffi: WindowsFfi, pid: number): WindowsJob | undefined => {
  const { kernel32 } = ffi;
  const handle = kernel32.CreateJobObjectW(null, null);
  if (!handle) return undefined;
  const job: WindowsJob = { handle, closed: false };
  const limits = new Uint8Array(EXTENDED_LIMIT_SIZE);
  new DataView(limits.buffer).setUint32(
    LIMIT_FLAGS_OFFSET,
    JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE | JOB_OBJECT_LIMIT_BREAKAWAY_OK,
    true,
  );
  if (!kernel32.SetInformationJobObject(handle, JOB_OBJECT_EXTENDED_LIMIT_INFORMATION, ffi.ptr(limits), EXTENDED_LIMIT_SIZE)) {
    closeWindowsJob(job);
    return undefined;
  }
  const processHandle = kernel32.OpenProcess(PROCESS_SET_QUOTA | PROCESS_TERMINATE, 0, pid);
  if (!processHandle) {
    closeWindowsJob(job);
    return undefined;
  }
  const assigned = kernel32.AssignProcessToJobObject(handle, processHandle);
  kernel32.CloseHandle(processHandle);
  if (!assigned) {
    closeWindowsJob(job);
    return undefined;
  }
  return job;
};

const windowsJobActiveProcesses = (job: WindowsJob): number | null => {
  if (job.closed || !windowsFfi) return null;
  const info = new Uint8Array(BASIC_ACCOUNTING_SIZE);
  if (
    !windowsFfi.kernel32.QueryInformationJobObject(
      job.handle,
      JOB_OBJECT_BASIC_ACCOUNTING_INFORMATION,
      windowsFfi.ptr(info),
      BASIC_ACCOUNTING_SIZE,
      null,
    )
  ) {
    return null;
  }
  return new DataView(info.buffer).getUint32(ACTIVE_PROCESSES_OFFSET, true);
};

export const prepareContainedLaunch = (
  label: TaskContainmentLabel | undefined,
  command: string,
  args: readonly string[],
) => {
  if (label && process.platform === "linux") {
    const host = linuxTaskHost();
    if (!host) return { containment: { kind: "none" } as const, command, args: [...args] };
    const containment = createLinuxScope(label, host);
    return { containment, ...enterLinuxScope(containment, command, args) };
  }
  const containment: TaskContainment = label && label !== "code" && windowsFfiLoad &&
    !["0", "off", "false"].includes(process.env.STELLA_TASK_CONTAINMENT?.trim().toLowerCase() ?? "")
    ? { kind: "windows-job" }
    : { kind: "none" };
  return { containment, command, args: [...args] };
};

export const spawnContained = (
  label: TaskContainmentLabel | undefined,
  command: string,
  args: readonly string[],
  options: SpawnOptions,
  start: typeof spawn = spawn,
): { child: ChildProcess; containment: TaskContainment } => {
  const launch = prepareContainedLaunch(label, command, args);
  const { containment } = launch;
  try {
    const child = start(launch.command, launch.args, options);
    adoptContainedProcess(containment, child.pid);
    child.once("exit", () => releaseContainment(containment));
    return { child, containment };
  } catch (error) {
    releaseContainment(containment);
    throw error;
  }
};

export const adoptContainedProcess = (containment: TaskContainment, pid: number | undefined): void => {
  if (!pid || pid <= 0) {
    releaseContainment(containment);
    return;
  }
  if (containment.kind !== "windows-job") return;
  if (windowsFfi) {
    containment.job = createWindowsJob(windowsFfi, pid);
    return;
  }
  void windowsFfiLoad?.then((ffi) => {
    if (ffi && !containment.job) containment.job = createWindowsJob(ffi, pid);
  });
};

export const endContainedProcesses = async (containment: TaskContainment, reason: string): Promise<void> => {
  try {
    if (containment.kind === "linux-scope") {
      await sweepLinuxScope(containment, reason);
      return;
    }
    if (containment.kind === "windows-job" && containment.job && !containment.job.closed && windowsFfi) {
      windowsFfi.kernel32.TerminateJobObject(containment.job.handle, 1);
      closeWindowsJob(containment.job);
    }
  } catch {}
};

/**
 * The command's root exited on its own. Anything it left running keeps
 * running; a Windows job handle is closed once the job is empty (closing it
 * earlier would end those processes).
 */
export const releaseContainment = (containment: TaskContainment): void => {
  if (containment.kind === "linux-scope") {
    releaseLinuxScope(containment);
    return;
  }
  if (containment.kind !== "windows-job" || !containment.job || containment.job.closed) return;
  const job = containment.job;
  const check = () => {
    const active = windowsJobActiveProcesses(job);
    if (active === null || active === 0) closeWindowsJob(job);
  };
  check();
  if (job.closed) return;
  job.stopWatch = forkEvery(JOB_EMPTY_POLL_MS, check);
};
