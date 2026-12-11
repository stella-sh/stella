/**
 * Keeps one task's processes from taking Stella down with them.
 *
 * Linux (systemd): each shell command and each engine CLI (Claude Code,
 * Antigravity) is moved into its own transient user scope, a sibling of
 * Stella's own scope in the same slice. When memory runs out, systemd-oomd
 * and the kernel act on cgroups and pick the biggest one. Without this, a
 * runaway command is counted inside Stella's scope and the whole app dies
 * with it (2026-11-28: a 55 GB Python script got systemd-oomd to kill
 * Stella's `app-stella-v2-<pid>.scope`).
 *
 * The scope's limits only stop a true runaway:
 * - MemoryMax = 80% of RAM: past it the command swaps its own pages instead
 *   of pushing everything else out. No MemoryHigh: it throttles legitimate
 *   heavy builds long before memory is actually short.
 * - MemorySwapMax = 50% of swap: a command that fills its RAM share and half
 *   the swap is OOM-killed inside its scope before system swap reaches
 *   systemd-oomd's 90% line, where oomd would kill a whole cgroup.
 * - OOMPolicy=continue: the kernel kills only the biggest process in the
 *   scope (the runaway), never the shell or Claude Code that started it.
 *   systemd's default for scopes (stop) would end the whole scope.
 * - No ManagedOOM* settings: the slice's own oomd policy already covers the
 *   scope, and a per-scope pressure kill would end a legitimately thrashing
 *   build after 20 s.
 * Plus oom_score_adj 500, inherited by everything the command starts: under
 * a global OOM the kernel takes task processes before Stella itself.
 *
 * Shell commands start inside their scope, so nothing they fork can be
 * left behind in Stella's. Stella keeps two empty "ready" scopes, each held
 * open by a tiny `sh` waiting on a pipe; a command is spawned through a
 * one-line `sh` that writes its own pid into a ready scope's cgroup.procs
 * (Delegate=yes makes that an unprivileged write) and then execs the real
 * command. When no ready scope is free, the `sh` waits on a gate file while
 * Stella creates a new scope for that pid over the user manager's private
 * socket. Either way the exec keeps the same pid, process group, stdio/TTY,
 * environment, cwd, signals and exit status. Measured on omarchy, `bash -c
 * true` from spawn to close: about +0.9 ms with a ready scope, +1.2–1.7 ms
 * through the gate (`bash -lc`, which Stella uses, costs ~3 ms by itself).
 * Engine CLIs are spawned unchanged and moved into a scope right after.
 * When there is no user manager, or it refuses, nothing else changes.
 *
 * Windows: the process is assigned to its own Job Object with
 * KILL_ON_JOB_CLOSE (and BREAKAWAY_OK, so tools that explicitly ask to
 * leave a job keep working). Stopping a command ends the whole job, which
 * also catches children whose parent already exited; if the runtime itself
 * dies, Windows ends every job it held. No job memory limit: Windows limits
 * jobs by commit charge, not RAM, and MSVC, the JVM and .NET commit far more
 * than they touch, so any limit low enough to matter breaks real builds.
 *
 * macOS: nothing changes (no cgroups; an address-space ulimit breaks
 * Mach/Bun/JVM reservations).
 */

import { accessSync, constants as fsConstants, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { spawn, type ChildProcess } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { forkDelayed, forkEvery, sleep } from "@stella/node-shared/shared/effect-timers.js";
import { logProcessSignal, readProcessCommand, readProcessIdentity } from "@stella/node-shared/shared/process-identity.js";
import {
  attachProcessesToScope,
  startTransientScope,
  stopScope,
  warmUpScopeConnection,
  type ScopeProperty,
} from "./systemd-user-scopes.js";

export type TaskContainmentLabel = "shell" | "claude-code" | "antigravity";

type LinuxScope = {
  kind: "linux-scope";
  label: TaskContainmentLabel;
  unit: string;
  cgroupDir: string;
  host: LinuxScopeHost;
  /** Resolves once the move settled (true: the command is in its scope). */
  moved?: Promise<boolean>;
  /** Gate file a gated launch waits on when the move fails or is slow. */
  gate?: string;
  /** The idle process holding a ready scope this command claimed. */
  holder?: ChildProcess;
};

export type TaskContainment =
  | { kind: "none" }
  | { kind: "linux-oom-score" }
  | LinuxScope
  | { kind: "windows-job"; job?: WindowsJob };

const DISABLE_ENV = "STELLA_TASK_CONTAINMENT";
// Byte overrides for the scope limits, read once (e.g. a 128 MB scope to
// watch a runaway get OOM-killed in it).
const MEMORY_MAX_ENV = "STELLA_TASK_MEMORY_MAX";
const SWAP_MAX_ENV = "STELLA_TASK_SWAP_MAX";
const TASK_OOM_SCORE_ADJ = 500;
const MEMORY_MAX_SHARE = 0.8;
const SWAP_MAX_SHARE = 0.5;
const CATCH_UP_ROUNDS = 3;
const GATE_RELEASE_MS = 50;
const GATE_CLEANUP_MS = 10_000;
const SCOPE_SWEEP_GRACE_MS = 500;
const SCOPE_POLL_MS = 50;

const disabled = () => {
  const value = process.env[DISABLE_ENV]?.trim().toLowerCase();
  return value === "0" || value === "off" || value === "false";
};

const byteOverride = (name: string): number | null => {
  const raw = process.env[name]?.trim();
  if (!raw || !/^\d+$/.test(raw)) return null;
  const value = Number(raw);
  return Number.isSafeInteger(value) ? value : null;
};

// ---------------------------------------------------------------------------
// Linux: transient systemd user scopes
// ---------------------------------------------------------------------------

type LinuxScopeHost = {
  runtimeDir: string;
  slice: string;
  sliceCgroup: string;
  memoryMax: number;
  swapMax: number | null;
};

const readMeminfoBytes = (field: string): number | null => {
  try {
    const match = readFileSync("/proc/meminfo", "utf8").match(new RegExp(`^${field}:\\s+(\\d+) kB$`, "m"));
    return match ? Number(match[1]) * 1024 : null;
  } catch {
    return null;
  }
};

const isSocket = (file: string) => {
  try {
    return statSync(file).isSocket();
  } catch {
    return false;
  }
};

const readCgroup = (pid: number | "self"): string | null => {
  try {
    return (
      readFileSync(`/proc/${pid}/cgroup`, "utf8")
        .split("\n")
        .find((line) => line.startsWith("0::"))
        ?.slice(3)
        .trim() ?? null
    );
  } catch {
    return null;
  }
};

/**
 * Stella must itself run under the user's systemd manager (its cgroup lives
 * under `user@<uid>.service`, in a slice) for a sibling scope to exist: from
 * an ssh login, a container or a non-systemd init there is none, and the
 * move would be refused anyway.
 */
const detectLinuxScopeHost = (): LinuxScopeHost | null => {
  if (process.platform !== "linux") return null;
  const uid = process.getuid?.();
  if (uid === undefined || uid === 0) return null;
  const cgroup = readCgroup("self");
  if (!cgroup) return null;
  const managerMarker = `/user@${uid}.service/`;
  const managerAt = cgroup.indexOf(managerMarker);
  if (managerAt < 0) return null;
  const sliceCgroup = path.posix.dirname(cgroup);
  const slice = path.posix.basename(sliceCgroup);
  if (!slice.endsWith(".slice")) return null;
  const managerCgroup = cgroup.slice(0, managerAt + managerMarker.length - 1);
  try {
    const controllers = readFileSync(`/sys/fs/cgroup${managerCgroup}/cgroup.controllers`, "utf8");
    if (!controllers.split(/\s+/).includes("memory")) return null;
  } catch {
    return null;
  }
  const runtimeDir = process.env.XDG_RUNTIME_DIR?.trim() || `/run/user/${uid}`;
  if (!isSocket(path.join(runtimeDir, "systemd", "private"))) return null;
  const totalMemory = os.totalmem();
  if (!Number.isFinite(totalMemory) || totalMemory <= 0) return null;
  const swapTotal = readMeminfoBytes("SwapTotal");
  return {
    runtimeDir,
    slice,
    sliceCgroup,
    memoryMax: byteOverride(MEMORY_MAX_ENV) ?? Math.floor(totalMemory * MEMORY_MAX_SHARE),
    swapMax: byteOverride(SWAP_MAX_ENV) ?? (swapTotal && swapTotal > 0 ? Math.floor(swapTotal * SWAP_MAX_SHARE) : null),
  };
};

let linuxHost: LinuxScopeHost | null | undefined;
const linuxScopeHost = () => {
  if (linuxHost === undefined) {
    linuxHost = detectLinuxScopeHost();
    if (linuxHost) {
      warmUpScopeConnection(linuxHost.runtimeDir);
      fillReadyScopes(linuxHost);
    }
  }
  return linuxHost;
};

let scopeCounter = 0;
const nextScopeUnit = (label: TaskContainmentLabel) => {
  scopeCounter += 1;
  const nonce = Math.random().toString(36).slice(2, 8);
  return `stella-${label}-${process.pid}-${scopeCounter}-${nonce}.scope`;
};

const raiseOomScore = (pid: number) => {
  try {
    writeFileSync(`/proc/${pid}/oom_score_adj`, String(TASK_OOM_SCORE_ADJ));
  } catch {}
};

const childPids = (pid: number): number[] => {
  const children: number[] = [];
  try {
    for (const thread of readdirSync(`/proc/${pid}/task`)) {
      try {
        for (const child of readFileSync(`/proc/${pid}/task/${thread}/children`, "utf8").split(/\s+/)) {
          const value = Number(child);
          if (Number.isInteger(value) && value > 0) children.push(value);
        }
      } catch {}
    }
  } catch {}
  return children;
};

const descendantPids = (root: number): number[] => {
  const found = new Set<number>();
  const queue = [root];
  while (queue.length > 0) {
    for (const child of childPids(queue.shift()!)) {
      if (found.has(child)) continue;
      found.add(child);
      queue.push(child);
    }
  }
  return [...found];
};

const scopeProperties = (
  host: LinuxScopeHost,
  label: TaskContainmentLabel,
  pid: number,
  withOomPolicy: boolean,
): ScopeProperty[] => [
  { name: "PIDs", type: "au", value: [pid] },
  { name: "Slice", type: "s", value: host.slice },
  { name: "Description", type: "s", value: `Stella ${label} task` },
  { name: "MemoryMax", type: "t", value: host.memoryMax },
  ...(host.swapMax !== null ? [{ name: "MemorySwapMax", type: "t", value: host.swapMax } as const] : []),
  // Older systemd rejects OOMPolicy on scopes; it has no stop-on-OOM for
  // them either, so the retry drops it.
  ...(withOomPolicy ? [{ name: "OOMPolicy", type: "s", value: "continue" } as const] : []),
  { name: "CollectMode", type: "s", value: "inactive-or-failed" },
  // systemd only moves more processes into a delegated unit (the catch-up
  // below); it also lets rootless containers nest cgroups under it.
  { name: "Delegate", type: "b", value: true },
];

/**
 * Resolves once systemd's job has moved the pid (or failed); a gated launch
 * is released right then. An ungated one (an engine CLI) may have forked
 * already: those children are moved after it.
 */
const moveIntoScope = async (
  scope: LinuxScope,
  pid: number,
  originCgroup: string | null,
  onSettled: (moved: boolean) => void,
): Promise<boolean> => {
  const created =
    (await startTransientScope(scope.host.runtimeDir, scope.unit, scopeProperties(scope.host, scope.label, pid, true))) ||
    (await startTransientScope(scope.host.runtimeDir, scope.unit, scopeProperties(scope.host, scope.label, pid, false)));
  onSettled(created);
  if (!created) return false;
  collectIfEmpty(scope.host, scope.unit);
  // Only children still where the command was spawned (Stella's own
  // cgroup) are moved: one that entered a scope of its own (systemd-run,
  // a nested Stella) stays there.
  for (let round = 0; round < CATCH_UP_ROUNDS; round++) {
    if (!originCgroup) break;
    const outside = descendantPids(pid).filter((child) => readCgroup(child) === originCgroup);
    if (outside.length === 0) break;
    for (const child of outside) raiseOomScore(child);
    await attachProcessesToScope(scope.host.runtimeDir, scope.unit, outside);
  }
  return true;
};

/**
 * Ready scopes. Most shell commands enter a scope made ahead of time, so
 * the launch path has no D-Bus round trip at all. A scope can't exist
 * empty, so each is held by an idle `sh` that exits when its stdin (a pipe
 * from Stella) closes, which also happens when Stella dies. The command's
 * own `sh` writes its pid into the scope's cgroup.procs and execs (one
 * write, same pid). The kernel allows it: the scope is delegated to the
 * user, and its common ancestor with Stella's own cgroup (the slice) is
 * user-owned under user@<uid>.service.
 */
type ReadyScope = { unit: string; cgroupDir: string; holder: ChildProcess };

const READY_SCOPES = 2;
const READY_SCOPES_RETRY_MS = 30_000;
const CLAIM_CHECK_DELAYS_MS = [2, 5, 10, 25, 50, 100, 200];
const readyScopes: ReadyScope[] = [];
let readyScopesFilling = 0;
let readyScopesFailedAt = 0;

const ENTER_SCOPE_SCRIPT = [`{ echo $$ >"$1"; } 2>/dev/null`, `shift`, `exec "$@"`].join("\n");

const holderAlive = (holder: ChildProcess) => holder.exitCode === null && holder.signalCode === null;

const releaseHolder = (holder: ChildProcess) => {
  try {
    holder.stdin?.end();
  } catch {}
};

const makeReadyScope = async (host: LinuxScopeHost): Promise<ReadyScope | null> => {
  let holder: ChildProcess;
  try {
    holder = spawn("/bin/sh", ["-c", "read -r _stella_hold"], {
      cwd: "/",
      env: { PATH: "/usr/bin:/bin" },
      stdio: ["pipe", "ignore", "ignore"],
    });
  } catch {
    return null;
  }
  holder.on("error", () => {});
  holder.stdin?.on("error", () => {});
  holder.unref();
  (holder.stdin as unknown as { unref?: () => void } | null)?.unref?.();
  const pid = holder.pid;
  if (!pid) return null;
  const unit = nextScopeUnit("shell");
  const created =
    (await startTransientScope(host.runtimeDir, unit, scopeProperties(host, "shell", pid, true))) ||
    (await startTransientScope(host.runtimeDir, unit, scopeProperties(host, "shell", pid, false)));
  if (!created || !holderAlive(holder)) {
    releaseHolder(holder);
    if (created) collectIfEmpty(host, unit);
    return null;
  }
  return { unit, cgroupDir: `/sys/fs/cgroup${host.sliceCgroup}/${unit}`, holder };
};

const fillReadyScopes = (host: LinuxScopeHost) => {
  if (readyScopesFailedAt && Date.now() - readyScopesFailedAt < READY_SCOPES_RETRY_MS) return;
  while (readyScopes.length + readyScopesFilling < READY_SCOPES) {
    readyScopesFilling += 1;
    void makeReadyScope(host)
      .catch(() => null)
      .then((ready) => {
        readyScopesFilling -= 1;
        if (!ready) {
          readyScopesFailedAt = Date.now();
          return;
        }
        readyScopesFailedAt = 0;
        readyScopes.push(ready);
        ready.holder.once("exit", () => {
          const index = readyScopes.indexOf(ready);
          if (index >= 0) readyScopes.splice(index, 1);
        });
      });
  }
};

const takeReadyScope = (): ReadyScope | null => {
  while (readyScopes.length > 0) {
    const ready = readyScopes.shift()!;
    if (holderAlive(ready.holder)) return ready;
  }
  return null;
};

/**
 * The claimed scope's holder goes once the command is in (or gone). If the
 * command's write didn't land (the scope vanished), it is moved the slow way.
 */
const settleClaimedScope = async (scope: LinuxScope, pid: number, originCgroup: string | null): Promise<boolean> => {
  const target = `${scope.host.sliceCgroup}/${scope.unit}`;
  for (const delay of CLAIM_CHECK_DELAYS_MS) {
    await sleep(delay);
    const current = readCgroup(pid);
    if (current === target || current === null) {
      if (scope.holder) releaseHolder(scope.holder);
      return current === target;
    }
  }
  if (scope.holder) releaseHolder(scope.holder);
  scope.unit = nextScopeUnit(scope.label);
  scope.cgroupDir = `/sys/fs/cgroup${scope.host.sliceCgroup}/${scope.unit}`;
  return moveIntoScope(scope, pid, originCgroup, () => {});
};

/**
 * A shell command must not fork before it is in its scope, or a child that
 * double-forks in that instant (`nohup big-job &` as the whole command)
 * would stay in Stella's cgroup. The gate: a POSIX sh that waits for a gate
 * file, then execs the command (same pid). Stella creates the file once
 * systemd reports the move done (about 1 ms), or after 50 ms / on failure,
 * when the command simply starts where it is. The wait is a stat of one
 * missing tmpfs path, which takes no lock (re-reading /proc/self/cgroup
 * instead would contend on the kernel's global cgroup mutex the move itself
 * needs). The iteration cap is a last resort if Stella died meanwhile.
 * Nothing in the script is interpolated: gate and command are arguments.
 */
const GATED_LAUNCH_SCRIPT = [
  `_stella_g=$1 _stella_n=0`,
  `shift`,
  `while [ ! -e "$_stella_g" ] && [ "$_stella_n" -lt 5000000 ]; do _stella_n=$((_stella_n + 1)); done`,
  `unset _stella_g _stella_n`,
  `exec "$@"`,
].join("\n");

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

/** Whether `exec` will find `command` the way spawn would (env PATH). */
const resolvesToExecutable = (command: string, env: NodeJS.ProcessEnv) => {
  if (command.includes("/")) return path.isAbsolute(command) && isExecutableFile(command);
  return (env.PATH ?? "").split(path.delimiter).some((dir) => dir && isExecutableFile(path.join(dir, command)));
};

let gateDirReady: string | null = null;
const gateDirectory = (runtimeDir: string): string | null => {
  const dir = path.join(runtimeDir, "stella-task-gates");
  if (gateDirReady === dir) return dir;
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    gateDirReady = dir;
    return dir;
  } catch {
    return null;
  }
};

const openGate = (gate: string) => {
  try {
    writeFileSync(gate, "");
  } catch {}
  forkDelayed(GATE_CLEANUP_MS, () => removeGate(gate));
};

const removeGate = (gate: string) => {
  try {
    rmSync(gate, { force: true });
  } catch {}
};

const scopePopulated = (cgroupDir: string): boolean | null => {
  try {
    const match = readFileSync(path.join(cgroupDir, "cgroup.events"), "utf8").match(/^populated (\d)$/m);
    return match ? match[1] === "1" : null;
  } catch {
    return null;
  }
};

/**
 * A process that exits while systemd is still starting its scope can leave
 * the scope empty but "running" for good (systemd misses that emptiness).
 * Once the start settled, an empty scope is stopped; nothing can enter it
 * any more, so stopping it can't touch a process.
 */
const collectIfEmpty = (host: LinuxScopeHost, unit: string) => {
  if (scopePopulated(`/sys/fs/cgroup${host.sliceCgroup}/${unit}`) === false) void stopScope(host.runtimeDir, unit);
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
  if (scope.moved) await scope.moved;
  const holder = scope.holder?.pid;
  if (scope.holder) releaseHolder(scope.holder);
  const liveMembers = () => scopeMembers(scope.cgroupDir).filter((pid) => pid !== holder);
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

// ---------------------------------------------------------------------------
// Windows: Job Objects through Bun FFI
// ---------------------------------------------------------------------------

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

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Where the task's next process will be contained. Spawn it as usual, then
 * pass its pid to `adoptContainedProcess` right away.
 */
export const createTaskContainment = (label: TaskContainmentLabel): TaskContainment => {
  if (disabled()) return { kind: "none" };
  if (process.platform === "win32") return windowsFfiLoad ? { kind: "windows-job" } : { kind: "none" };
  if (process.platform !== "linux") return { kind: "none" };
  const host = linuxScopeHost();
  if (!host) return { kind: "linux-oom-score" };
  const unit = nextScopeUnit(label);
  return { kind: "linux-scope", label, unit, host, cgroupDir: `/sys/fs/cgroup${host.sliceCgroup}/${unit}` };
};

/**
 * The argv to spawn for a shell command: through the gate when the command
 * gets a scope, unchanged otherwise (and when the command can't be found,
 * so that still fails as a spawn error naming it).
 */
export const gatedLaunch = (
  containment: TaskContainment,
  command: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv,
): { command: string; args: string[] } => {
  if (containment.kind !== "linux-scope" || !isExecutableFile("/bin/sh") || !resolvesToExecutable(command, env)) {
    return { command, args: [...args] };
  }
  const ready = takeReadyScope();
  fillReadyScopes(containment.host);
  if (ready) {
    containment.unit = ready.unit;
    containment.cgroupDir = ready.cgroupDir;
    containment.holder = ready.holder;
    return {
      command: "/bin/sh",
      args: ["-c", ENTER_SCOPE_SCRIPT, "stella-task-scope", path.join(ready.cgroupDir, "cgroup.procs"), command, ...args],
    };
  }
  // No ready scope (a burst of commands): create one for this command and
  // hold it at the gate until it is in.
  const dir = gateDirectory(containment.host.runtimeDir);
  if (!dir) return { command, args: [...args] };
  containment.gate = path.join(dir, containment.unit);
  removeGate(containment.gate);
  return {
    command: "/bin/sh",
    args: ["-c", GATED_LAUNCH_SCRIPT, "stella-task-scope", containment.gate, command, ...args],
  };
};

export const adoptContainedProcess = (containment: TaskContainment, pid: number | undefined): void => {
  if (!pid || pid <= 0) {
    if (containment.kind === "linux-scope" && containment.gate) removeGate(containment.gate);
    if (containment.kind === "linux-scope" && containment.holder) {
      // The ready scope was never used; hand it back.
      if (holderAlive(containment.holder)) {
        readyScopes.unshift({ unit: containment.unit, cgroupDir: containment.cgroupDir, holder: containment.holder });
      }
      containment.holder = undefined;
    }
    return;
  }
  if (containment.kind === "linux-oom-score") {
    raiseOomScore(pid);
    return;
  }
  if (containment.kind === "linux-scope" && containment.holder) {
    raiseOomScore(pid);
    containment.moved = settleClaimedScope(containment, pid, readCgroup("self")).catch(() => false);
    return;
  }
  if (containment.kind === "linux-scope") {
    raiseOomScore(pid);
    const gate = containment.gate;
    let released = false;
    const release = () => {
      if (released || !gate) return;
      released = true;
      cancelReleaseTimer?.();
      openGate(gate);
    };
    const cancelReleaseTimer = gate ? forkDelayed(GATE_RELEASE_MS, release) : undefined;
    containment.moved = moveIntoScope(containment, pid, readCgroup("self"), release).catch(() => {
      release();
      return false;
    });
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

/**
 * After the command's tree was stopped: end whatever it left behind outside
 * its process group (Linux scope members, Windows job members).
 */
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
  if (containment.kind === "linux-scope" && containment.gate) removeGate(containment.gate);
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
