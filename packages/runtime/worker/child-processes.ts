import { shellOwners } from "../kernel/shared/shell-owners.js";
import { isTaskScopeKeeper } from "../kernel/shared/linux-task-groups.js";
import { isIdleLinuxSlot } from "../kernel/shared/linux-launch-slot.js";
import { readdirSync, readFileSync } from "node:fs";
import { CODE_RUNTIME_PROCESS_ARG, isCodeRuntimeProcess } from "../kernel/shared/sleep-holds.js";

const isCodeRuntime = (pid: string): boolean => {
  try {
    return readFileSync(`/proc/${pid}/cmdline`, "utf8").includes(CODE_RUNTIME_PROCESS_ARG);
  } catch {
    return false;
  }
};

const hasLiveLinuxChildProcesses = (): boolean => {
  let tasks: string[];
  try {
    tasks = readdirSync("/proc/self/task");
  } catch {
    return false;
  }
  for (const task of tasks) {
    let children: string[];
    try {
      children = readFileSync(`/proc/self/task/${task}/children`, "utf8").trim().split(/\s+/).filter(Boolean);
    } catch {
      continue;
    }
    if (children.some((pid) => !isTaskScopeKeeper(Number(pid)) && !isIdleLinuxSlot(Number(pid)) && !shellOwners.owns(Number(pid)) && !isCodeRuntime(pid))) return true;
  }
  return false;
};

type Kernel32 = {
  CreateToolhelp32Snapshot: (flags: number, pid: number) => unknown;
  Process32FirstW: (snapshot: unknown, entry: unknown) => number;
  Process32NextW: (snapshot: unknown, entry: unknown) => number;
  OpenProcess: (access: number, inherit: number, pid: number) => unknown;
  GetProcessTimes: (process: unknown, creation: unknown, exit: unknown, kernel: unknown, user: unknown) => number;
  CloseHandle: (handle: unknown) => number;
};

type Toolhelp = {
  kernel32: Kernel32;
  entry: DataView;
  entryPtr: unknown;
  times: BigUint64Array;
  timesPtrs: [unknown, unknown, unknown, unknown];
  selfCreated: bigint;
};

const TH32CS_SNAPPROCESS = 0x2;
const PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;
// PROCESSENTRY32W on 64-bit Windows: th32ProcessID at 8, th32ParentProcessID at 32,
// szExeFile (WCHAR[260]) at 44; sizeof is 568.
const ENTRY_SIZE = 568;
const PID_OFFSET = 8;
const PARENT_PID_OFFSET = 32;
const EXE_OFFSET = 44;
const EXE_CHARS = 260;
const INVALID_HANDLE_VALUE = 0xffff_ffff_ffff_ffffn;

let toolhelp: Toolhelp | null | undefined;

const processCreated = (lib: Toolhelp, pid: number): bigint | null => {
  const handle = lib.kernel32.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
  if (!handle) return null;
  try {
    const [creation, exit, kernel, user] = lib.timesPtrs;
    return lib.kernel32.GetProcessTimes(handle, creation, exit, kernel, user) ? (lib.times[0] ?? null) : null;
  } finally {
    lib.kernel32.CloseHandle(handle);
  }
};

const loadToolhelp = (): Toolhelp | null => {
  if (toolhelp !== undefined) return toolhelp;
  toolhelp = null;
  if (process.arch !== "x64" && process.arch !== "arm64") return null;
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const ffi = require("bun:ffi") as typeof import("bun:ffi");
    const { FFIType } = ffi;
    const { symbols } = ffi.dlopen("kernel32.dll", {
      CreateToolhelp32Snapshot: { args: [FFIType.u32, FFIType.u32], returns: FFIType.ptr },
      Process32FirstW: { args: [FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
      Process32NextW: { args: [FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
      OpenProcess: { args: [FFIType.u32, FFIType.i32, FFIType.u32], returns: FFIType.ptr },
      GetProcessTimes: {
        args: [FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.ptr],
        returns: FFIType.i32,
      },
      CloseHandle: { args: [FFIType.ptr], returns: FFIType.i32 },
    });
    const entry = new Uint8Array(ENTRY_SIZE);
    const times = new BigUint64Array(4);
    const lib: Omit<Toolhelp, "selfCreated"> = {
      kernel32: symbols as unknown as Kernel32,
      entry: new DataView(entry.buffer),
      entryPtr: ffi.ptr(entry),
      times,
      timesPtrs: [ffi.ptr(times, 0), ffi.ptr(times, 8), ffi.ptr(times, 16), ffi.ptr(times, 24)],
    };
    const selfCreated = processCreated({ ...lib, selfCreated: 0n }, process.pid);
    if (selfCreated === null) return null;
    toolhelp = { ...lib, selfCreated };
  } catch {
    toolhelp = null;
  }
  return toolhelp;
};

const snapshotInvalid = (snapshot: unknown): boolean =>
  !snapshot || (typeof snapshot === "number" ? BigInt(snapshot) : (snapshot as bigint)) === INVALID_HANDLE_VALUE;

const exeName = (entry: DataView): string => {
  const chars = new Uint16Array(entry.buffer, EXE_OFFSET, EXE_CHARS);
  const end = chars.indexOf(0);
  return String.fromCharCode(...chars.subarray(0, end < 0 ? EXE_CHARS : end)).toLowerCase();
};

const hasLiveWindowsChildProcesses = (): boolean => {
  const lib = loadToolhelp();
  if (!lib) return false;
  const { kernel32, entry, entryPtr } = lib;
  const snapshot = kernel32.CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
  if (snapshotInvalid(snapshot)) return false;
  const candidates: { pid: number; exe: string }[] = [];
  try {
    entry.setUint32(0, ENTRY_SIZE, true);
    for (let more = kernel32.Process32FirstW(snapshot, entryPtr); more; more = kernel32.Process32NextW(snapshot, entryPtr)) {
      if (entry.getUint32(PARENT_PID_OFFSET, true) !== process.pid) continue;
      const pid = entry.getUint32(PID_OFFSET, true);
      if (pid !== process.pid && !shellOwners.owns(pid) && !isCodeRuntimeProcess(pid)) candidates.push({ pid, exe: exeName(entry) });
    }
  } finally {
    kernel32.CloseHandle(snapshot);
  }
  // Windows keeps a dead parent's pid in its children's entries, and pids are reused: a process
  // created before this one names an earlier owner of this pid, not this worker.
  return candidates.some(({ pid }) => {
    const created = processCreated(lib, pid);
    return created === null || created >= lib.selfCreated;
  });
};

type Libproc = { listChildPids: (ppid: number, buffer: Int32Array, bytes: number) => number; children: Int32Array };

let libproc: Libproc | null | undefined;

const loadLibproc = (): Libproc | null => {
  if (libproc !== undefined) return libproc;
  libproc = null;
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { dlopen, FFIType } = require("bun:ffi") as typeof import("bun:ffi");
    const { symbols } = dlopen("/usr/lib/libproc.dylib", {
      proc_listchildpids: { args: [FFIType.i32, FFIType.ptr, FFIType.i32], returns: FFIType.i32 },
    });
    libproc = {
      listChildPids: symbols.proc_listchildpids as unknown as Libproc["listChildPids"],
      children: new Int32Array(512),
    };
  } catch (error) {
    console.warn("[runtime-sleep] Child processes cannot be listed on this Mac:", error instanceof Error ? error.message : error);
  }
  return libproc;
};

const hasLiveDarwinChildProcesses = (): boolean => {
  const lib = loadLibproc();
  if (!lib) return false;
  // proc_listchildpids returns a pid count (not bytes), truncated to the buffer.
  const count = lib.listChildPids(process.pid, lib.children, lib.children.byteLength);
  if (count <= 0) return false;
  return Array.from(lib.children.subarray(0, Math.min(count, lib.children.length))).some(
    (pid) => pid > 0 && !shellOwners.owns(pid) && !isCodeRuntimeProcess(pid),
  );
};

export const hasLiveChildProcesses = (): boolean => {
  if (process.platform === "linux") return hasLiveLinuxChildProcesses();
  if (process.platform === "win32") return hasLiveWindowsChildProcesses();
  if (process.platform === "darwin") return hasLiveDarwinChildProcesses();
  return false;
};