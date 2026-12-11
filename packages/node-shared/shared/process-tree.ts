/**
 * Windows has no process groups. While the root is alive, `taskkill /T` walks
 * its tree; once the root has exited its children are orphaned and are found
 * by their recorded parent pid.
 */

import { execFile } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { sleep } from "./effect-timers.js";
import { logProcessSignal, readProcessCommand, readProcessIdentity } from "./process-identity.js";

export type TerminateProcessTreeOptions = {
  isRootRunning: () => boolean;
  reason?: string;
  graceSignal?: NodeJS.Signals;
  forceAfterMs?: number;
};

type ProcessRow = { pid: number; ppid: number; pgid: number };

const WAIT_POLL_DELAYS_MS = [2, 5, 10, 20, 50] as const;
const SIGKILL_CONFIRM_MS = 500;
const LIST_TIMEOUT_MS = 2_000;
const WINDOWS_LIST_TIMEOUT_MS = 4_000;
const TASKKILL_TIMEOUT_MS = 3_000;

const signalTarget = (target: number, signal: NodeJS.Signals | 0) => {
  try {
    process.kill(target, signal);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException)?.code === "EPERM";
  }
};

const isPidAlive = (pid: number) => signalTarget(pid, 0);

const isGroupAlive = (pgid: number) =>
  process.platform !== "win32" && signalTarget(-pgid, 0);

const execText = (
  file: string,
  args: string[],
  timeoutMs: number,
): Promise<{ ok: boolean; stdout: string }> =>
  new Promise((resolve) => {
    // Bun throws a failed posix_spawn (EPERM in a sandbox, EAGAIN at the process limit) instead of
    // reporting it to the callback.
    try {
      execFile(
        file,
        args,
        {
          timeout: timeoutMs,
          windowsHide: true,
          maxBuffer: 32 * 1024 * 1024,
        },
        (error, stdout) => {
          resolve({ ok: !error, stdout: String(stdout ?? "") });
        },
      );
    } catch {
      resolve({ ok: false, stdout: "" });
    }
  });

const parseRows = (stdout: string, columns: number): number[][] =>
  stdout
    .split(/\r?\n/)
    .map((line) => line.trim().split(/\s+/).map(Number))
    .filter(
      (fields) =>
        fields.length >= columns &&
        fields.slice(0, columns).every((value) => Number.isInteger(value)),
    );

const listLinuxProcesses = (): ProcessRow[] | null => {
  let entries: string[];
  try {
    entries = readdirSync("/proc");
  } catch {
    return null;
  }
  const rows: ProcessRow[] = [];
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i]!;
    const first = entry.charCodeAt(0);
    if (first < 48 || first > 57) continue;
    const pid = Number(entry);
    if (!Number.isInteger(pid) || pid <= 0) continue;
    try {
      const stat = readFileSync(`/proc/${entry}/stat`, "utf8");
      const close = stat.lastIndexOf(")");
      if (close < 0) continue;
      // After ") ": field[0]=state, field[1]=ppid, field[2]=pgid
      let pos = close + 2;
      const sp1 = stat.indexOf(" ", pos);
      if (sp1 < 0) continue;
      pos = sp1 + 1;
      const sp2 = stat.indexOf(" ", pos);
      if (sp2 < 0) continue;
      const ppid = Number(stat.slice(pos, sp2));
      pos = sp2 + 1;
      const sp3 = stat.indexOf(" ", pos);
      const pgid = Number(sp3 < 0 ? stat.slice(pos) : stat.slice(pos, sp3));
      if (Number.isInteger(ppid) && Number.isInteger(pgid)) {
        rows.push({ pid, ppid, pgid });
      }
    } catch {
      // Process exited while scanning /proc
    }
  }
  return rows;
};

const listPosixProcesses = async (): Promise<ProcessRow[] | null> => {
  if (process.platform === "linux") {
    const linuxRows = listLinuxProcesses();
    if (linuxRows !== null) return linuxRows;
  }
  const result = await execText(
    "ps",
    ["-A", "-o", "pid=", "-o", "ppid=", "-o", "pgid="],
    LIST_TIMEOUT_MS,
  );
  if (!result.ok) return null;
  return parseRows(result.stdout, 3).map(([pid, ppid, pgid]) => ({
    pid: pid!,
    ppid: ppid!,
    pgid: pgid!,
  }));
};

const listWindowsProcesses = async (): Promise<ProcessRow[] | null> => {
  const result = await execText(
    "powershell.exe",
    [
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      'Get-CimInstance Win32_Process | ForEach-Object { "$($_.ProcessId) $($_.ParentProcessId)" }',
    ],
    WINDOWS_LIST_TIMEOUT_MS,
  );
  if (!result.ok) return null;
  return parseRows(result.stdout, 2).map(([pid, ppid]) => ({
    pid: pid!,
    ppid: ppid!,
    pgid: 0,
  }));
};

const childrenByParent = (rows: ProcessRow[]) => {
  const children = new Map<number, number[]>();
  for (const row of rows) {
    if (row.pid === row.ppid) continue;
    const siblings = children.get(row.ppid);
    if (siblings) siblings.push(row.pid);
    else children.set(row.ppid, [row.pid]);
  }
  return children;
};

const collectDescendants = (rows: ProcessRow[], parents: number[]) => {
  const children = childrenByParent(rows);
  const found = new Set<number>();
  const queue = [...parents];
  while (queue.length > 0) {
    const parent = queue.shift()!;
    for (const child of children.get(parent) ?? []) {
      if (found.has(child)) continue;
      found.add(child);
      queue.push(child);
    }
  }
  return found;
};

const terminatePosixTree = async (
  rootPid: number,
  options: Required<TerminateProcessTreeOptions>,
) => {
  if (!options.isRootRunning()) {
    if (isPidAlive(rootPid)) {
      logProcessSignal({
        pid: rootPid,
        signal: options.graceSignal,
        group: true,
        reason: options.reason,
        outcome: "mismatch",
        command: readProcessCommand(rootPid),
        identity: readProcessIdentity(rootPid),
        detail: "pid no longer belongs to the process tree being stopped",
      });
      return;
    }
    if (!isGroupAlive(rootPid)) return;
  }

  const targets = new Set<number>();
  const collectTargets = async () => {
    const rows = await listPosixProcesses();
    if (!rows) return;
    const parents = [...targets].filter(isPidAlive);
    if (options.isRootRunning()) parents.push(rootPid);
    for (const pid of collectDescendants(rows, parents)) targets.add(pid);
    const groups = new Set([rootPid, ...targets]);
    for (const row of rows) {
      if (groups.has(row.pgid)) targets.add(row.pid);
    }
    targets.delete(rootPid);
    targets.delete(process.pid);
  };

  const logged = new Set<string>();
  const logOnce = (pid: number, signal: NodeJS.Signals, group = false) => {
    if (signal === "SIGSTOP" || signal === "SIGCONT") return;
    const key = `${group ? -pid : pid}:${signal}`;
    if (logged.has(key)) return;
    logged.add(key);
    logProcessSignal({
      pid,
      signal,
      group,
      reason: options.reason,
      outcome: "sent",
      command: readProcessCommand(pid),
      identity: readProcessIdentity(pid),
      ...(pid === rootPid || group ? {} : { detail: `in the tree of ${rootPid}` }),
    });
  };
  const signalAll = (signal: NodeJS.Signals) => {
    if (isGroupAlive(rootPid)) {
      logOnce(rootPid, signal, true);
      signalTarget(-rootPid, signal);
    }
    if (options.isRootRunning()) {
      logOnce(rootPid, signal);
      signalTarget(rootPid, signal);
    }
    for (const pid of targets) {
      if (isPidAlive(pid)) {
        logOnce(pid, signal);
        signalTarget(pid, signal);
      }
    }
  };
  const anyAlive = () =>
    options.isRootRunning() ||
    isGroupAlive(rootPid) ||
    [...targets].some(isPidAlive);

  const waitUntilGone = async (timeoutMs: number) => {
    const deadline = performance.now() + timeoutMs;
    let pollStep = 0;
    while (anyAlive()) {
      const remaining = deadline - performance.now();
      if (remaining <= 0) return false;
      const delay = WAIT_POLL_DELAYS_MS[Math.min(pollStep, WAIT_POLL_DELAYS_MS.length - 1)]!;
      pollStep += 1;
      await sleep(Math.min(delay, remaining));
    }
    return true;
  };

  // Freeze the group before reading the process table, so nothing in it can
  signalTarget(-rootPid, "SIGSTOP");
  await collectTargets();
  signalAll("SIGSTOP");

  if (options.graceSignal !== "SIGKILL") {
    signalAll(options.graceSignal);
    signalAll("SIGCONT");
    if (await waitUntilGone(options.forceAfterMs)) return;
    await collectTargets();
  }
  signalAll("SIGKILL");
  await waitUntilGone(SIGKILL_CONFIRM_MS);
};

const taskkillTree = async (pid: number, force: boolean) => {
  const args = ["/pid", String(pid), "/T"];
  if (force) args.push("/F");
  const result = await execText("taskkill", args, TASKKILL_TIMEOUT_MS);
  return result.ok;
};

const killWindowsOrphans = async (rootPid: number) => {
  const rows = await listWindowsProcesses();
  if (!rows) return;
  if (rows.some((row) => row.pid === rootPid)) return;
  const orphans = rows.filter((row) => row.ppid === rootPid);
  await Promise.all(orphans.map((row) => taskkillTree(row.pid, true)));
};

const terminateWindowsTree = async (
  rootPid: number,
  options: Required<TerminateProcessTreeOptions>,
) => {
  const waitForRootExit = async (timeoutMs: number) => {
    const deadline = performance.now() + timeoutMs;
    let pollStep = 0;
    while (options.isRootRunning()) {
      const remaining = deadline - performance.now();
      if (remaining <= 0) return false;
      const delay = WAIT_POLL_DELAYS_MS[Math.min(pollStep, WAIT_POLL_DELAYS_MS.length - 1)]!;
      pollStep += 1;
      await sleep(Math.min(delay, remaining));
    }
    return true;
  };

  if (options.isRootRunning()) {
    if (options.graceSignal !== "SIGKILL") {
      const delivered = await taskkillTree(rootPid, false);
      if (delivered && (await waitForRootExit(options.forceAfterMs))) {
        await killWindowsOrphans(rootPid);
        return;
      }
    }
    if (options.isRootRunning()) {
      if (!(await taskkillTree(rootPid, true))) {
        signalTarget(rootPid, "SIGKILL");
      }
      if (await waitForRootExit(SIGKILL_CONFIRM_MS)) return;
    }
  }
  await killWindowsOrphans(rootPid);
};

export const terminateProcessTree = async (
  rootPid: number | undefined | null,
  options: TerminateProcessTreeOptions,
): Promise<void> => {
  if (!rootPid || rootPid <= 0 || rootPid === process.pid) return;
  const resolved: Required<TerminateProcessTreeOptions> = {
    reason: options.reason ?? "stopping a process tree",
    graceSignal: options.graceSignal ?? "SIGTERM",
    forceAfterMs: options.forceAfterMs ?? 1_500,
    isRootRunning: options.isRootRunning,
  };
  try {
    if (process.platform === "win32") {
      await terminateWindowsTree(rootPid, resolved);
    } else {
      await terminatePosixTree(rootPid, resolved);
    }
  } catch {}
};
