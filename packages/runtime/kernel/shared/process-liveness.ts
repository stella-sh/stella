import { execFile } from "node:child_process";
import { promises as fs } from "node:fs";

/**
 * What the operating system says a command's process tree (the process and every descendant) is doing: CPU time,
 * bytes read and written (disk, pipes and sockets), GPU engine time, whether any of it is running or in I/O wait right
 * now, and whether one is blocked reading its stdin. Linux reads /proc; macOS asks `ps` (CPU and state only); elsewhere
 * nothing is known, so a command there is never judged idle.
 */
export type ProcessTreeSample = {
  at: number;
  pids: number[];
  cpuMs: number;
  ioBytes?: number;
  gpuNs?: number;
  busy: boolean;
  stdinWait: boolean;
};

const LINUX_CLOCK_TICKS_PER_SECOND = 100;
const LINUX_READ_SYSCALL: Partial<Record<NodeJS.Architecture, number>> = { x64: 0, arm64: 63, riscv64: 63, ia32: 3, arm: 3 };
const MAX_TREE_PROCESSES = 2_000;
const PS_TIMEOUT_MS = 10_000;

const readText = async (file: string): Promise<string | undefined> => {
  try {
    return await fs.readFile(file, "utf8");
  } catch {
    return undefined;
  }
};

const linuxChildren = async (pid: number): Promise<number[]> => {
  let tasks: string[];
  try {
    tasks = await fs.readdir(`/proc/${pid}/task`);
  } catch {
    return [];
  }
  const children: number[] = [];
  for (const task of tasks) {
    const text = await readText(`/proc/${pid}/task/${task}/children`);
    for (const word of text?.split(/\s+/u) ?? []) {
      const child = Number(word);
      if (Number.isSafeInteger(child) && child > 0) children.push(child);
    }
  }
  return children;
};

const linuxTree = async (root: number): Promise<number[]> => {
  const seen = new Set<number>([root]);
  const queue = [root];
  while (queue.length > 0 && seen.size < MAX_TREE_PROCESSES) {
    const pid = queue.shift()!;
    for (const child of await linuxChildren(pid)) {
      if (seen.has(child)) continue;
      seen.add(child);
      queue.push(child);
    }
  }
  return [...seen];
};

/** user + system time of the process and of the children it already reaped, so short-lived compiler steps count. */
const linuxStat = (text: string): { state: string; cpuTicks: number } | undefined => {
  const close = text.lastIndexOf(")");
  if (close < 0) return undefined;
  const fields = text.slice(close + 2).split(" ");
  const ticks = [11, 12, 13, 14].reduce((sum, index) => sum + (Number(fields[index]) || 0), 0);
  return { state: fields[0] ?? "", cpuTicks: ticks };
};

const linuxIoBytes = (text: string | undefined): number | undefined => {
  if (!text) return undefined;
  let total = 0;
  for (const line of text.split("\n")) {
    const [key, value] = line.split(":");
    if (key === "rchar" || key === "wchar") total += Number(value?.trim()) || 0;
  }
  return total;
};

const linuxReadsStdin = (text: string | undefined): boolean => {
  if (!text) return false;
  const [call, fd] = text.trim().split(/\s+/u);
  const read = LINUX_READ_SYSCALL[process.arch];
  return read !== undefined && Number(call) === read && fd !== undefined && Number(fd) === 0;
};

type GpuUse = { ns: number; nvidia: boolean };

const linuxGpu = async (pid: number): Promise<GpuUse> => {
  const use: GpuUse = { ns: 0, nvidia: false };
  let fds: string[];
  try {
    fds = await fs.readdir(`/proc/${pid}/fd`);
  } catch {
    return use;
  }
  for (const fd of fds) {
    let target: string;
    try {
      target = await fs.readlink(`/proc/${pid}/fd/${fd}`);
    } catch {
      continue;
    }
    if (target.startsWith("/dev/nvidia")) use.nvidia = true;
    if (!target.startsWith("/dev/dri/")) continue;
    const info = await readText(`/proc/${pid}/fdinfo/${fd}`);
    for (const line of info?.split("\n") ?? []) {
      const match = /^drm-engine-[^:]+:\s+(\d+)\s+ns/u.exec(line);
      if (match) use.ns += Number(match[1]);
    }
  }
  return use;
};

const run = (file: string, args: string[]): Promise<string | undefined> =>
  new Promise((resolve) => {
    execFile(file, args, { timeout: PS_TIMEOUT_MS, maxBuffer: 8 * 1024 * 1024 }, (error, stdout) => {
      resolve(error ? undefined : String(stdout));
    });
  });

/** Per-process GPU use from `nvidia-smi pmon`, whose driver keeps no engine time in fdinfo: pid -> busy. */
const nvidiaBusyPids = async (): Promise<Set<number> | undefined> => {
  const text = await run("nvidia-smi", ["pmon", "-c", "1", "-s", "u"]);
  if (text === undefined) return undefined;
  const busy = new Set<number>();
  for (const line of text.split("\n")) {
    if (line.startsWith("#")) continue;
    const [, pid, , sm, mem, enc, dec] = line.trim().split(/\s+/u);
    const used = [sm, mem, enc, dec].some((value) => Number(value) > 0);
    if (used && Number(pid) > 0) busy.add(Number(pid));
  }
  return busy;
};

const sampleLinux = async (root: number): Promise<ProcessTreeSample | undefined> => {
  const at = Date.now();
  const pids = await linuxTree(root);
  let cpuTicks = 0;
  let ioBytes = 0;
  let gpuNs = 0;
  let busy = false;
  let stdinWait = false;
  let nvidia = false;
  const alive: number[] = [];
  for (const pid of pids) {
    const stat = linuxStat((await readText(`/proc/${pid}/stat`)) ?? "");
    if (!stat || stat.state === "Z" || stat.state === "X") continue;
    alive.push(pid);
    cpuTicks += stat.cpuTicks;
    if (stat.state === "R" || stat.state === "D") busy = true;
    ioBytes += linuxIoBytes(await readText(`/proc/${pid}/io`)) ?? 0;
    if (stat.state === "S" && linuxReadsStdin(await readText(`/proc/${pid}/syscall`))) stdinWait = true;
    const gpu = await linuxGpu(pid);
    gpuNs += gpu.ns;
    if (gpu.nvidia) nvidia = true;
  }
  if (alive.length === 0) return undefined;
  if (nvidia) {
    const busyPids = await nvidiaBusyPids();
    // Without nvidia-smi a process holding the GPU can't be read: count it as working rather than wake on a guess.
    if (busyPids === undefined || alive.some((pid) => busyPids.has(pid))) busy = true;
  }
  return { at, pids: alive, cpuMs: (cpuTicks * 1000) / LINUX_CLOCK_TICKS_PER_SECOND, ioBytes, gpuNs, busy, stdinWait };
};

const psCpuMs = (text: string): number => {
  const [clock, days] = text.includes("-") ? text.split("-").reverse() : [text, "0"];
  const parts = (clock ?? "").split(":").map(Number);
  const seconds = parts.reduce((total, part) => total * 60 + (Number.isFinite(part) ? part : 0), 0);
  return (seconds + Number(days) * 86_400) * 1000;
};

const sampleDarwin = async (root: number): Promise<ProcessTreeSample | undefined> => {
  const at = Date.now();
  const text = await run("/bin/ps", ["-A", "-o", "pid=,ppid=,stat=,time="]);
  if (text === undefined) return undefined;
  const rows = new Map<number, { ppid: number; state: string; cpuMs: number }>();
  const children = new Map<number, number[]>();
  for (const line of text.split("\n")) {
    const [pid, ppid, state, time] = line.trim().split(/\s+/u);
    if (!pid || !ppid || !state || !time) continue;
    const row = { ppid: Number(ppid), state, cpuMs: psCpuMs(time) };
    rows.set(Number(pid), row);
    children.set(row.ppid, [...(children.get(row.ppid) ?? []), Number(pid)]);
  }
  if (!rows.has(root)) return undefined;
  const pids: number[] = [];
  const queue = [root];
  let cpuMs = 0;
  let busy = false;
  while (queue.length > 0 && pids.length < MAX_TREE_PROCESSES) {
    const pid = queue.shift()!;
    const row = rows.get(pid);
    if (!row || row.state.startsWith("Z")) continue;
    pids.push(pid);
    cpuMs += row.cpuMs;
    if (row.state.startsWith("R") || row.state.startsWith("U")) busy = true;
    queue.push(...(children.get(pid) ?? []));
  }
  return pids.length === 0 ? undefined : { at, pids, cpuMs, busy, stdinWait: false };
};

export const sampleProcessTree = async (root: number): Promise<ProcessTreeSample | undefined> => {
  if (!(Number.isSafeInteger(root) && root > 0)) return undefined;
  if (process.platform === "linux") return await sampleLinux(root);
  if (process.platform === "darwin") return await sampleDarwin(root);
  return undefined;
};

/** Below this share of one core, with no I/O, GPU time or new processes, the tree is doing nothing. */
const IDLE_CPU_SHARE = 0.01;
const IDLE_IO_BYTES_PER_SECOND = 2_048;

export const processTreeWorked = (before: ProcessTreeSample, after: ProcessTreeSample): boolean => {
  const seconds = Math.max(1, (after.at - before.at) / 1000);
  if (after.busy) return true;
  if (after.cpuMs - before.cpuMs > seconds * 1000 * IDLE_CPU_SHARE) return true;
  if (after.ioBytes !== undefined && before.ioBytes !== undefined && after.ioBytes - before.ioBytes > seconds * IDLE_IO_BYTES_PER_SECOND) {
    return true;
  }
  if (after.gpuNs !== undefined && before.gpuNs !== undefined && after.gpuNs > before.gpuNs) return true;
  const known = new Set(before.pids);
  return after.pids.some((pid) => !known.has(pid));
};

/**
 * The process under `root` whose stdout is a file ending in `suffix` (how Claude Code points a background command at
 * its output file), with that file's full path. Linux reads /proc; macOS asks `lsof`.
 */
export const findProcessWritingTo = async (
  root: number,
  suffix: string,
): Promise<{ pid: number; path: string } | undefined> => {
  if (!(Number.isSafeInteger(root) && root > 0)) return undefined;
  if (process.platform === "linux") {
    for (const pid of await linuxTree(root)) {
      if (pid === root) continue;
      const target = await fs.readlink(`/proc/${pid}/fd/1`).catch(() => undefined);
      if (target?.endsWith(suffix)) return { pid, path: target };
    }
    return undefined;
  }
  if (process.platform === "darwin") {
    const tree = await sampleDarwin(root);
    const pids = tree?.pids.filter((pid) => pid !== root) ?? [];
    if (pids.length === 0) return undefined;
    const text = await run("/usr/sbin/lsof", ["-a", "-p", pids.join(","), "-d", "1", "-Fpn"]);
    let pid: number | undefined;
    for (const line of text?.split("\n") ?? []) {
      if (line.startsWith("p")) pid = Number(line.slice(1));
      else if (line.startsWith("n") && pid !== undefined && line.slice(1).endsWith(suffix)) {
        return { pid, path: line.slice(1) };
      }
    }
  }
  return undefined;
};
