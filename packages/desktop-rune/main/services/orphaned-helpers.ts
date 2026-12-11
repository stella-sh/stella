import { execFile } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { app } from "../../host/platform/index.ts";
import { terminateProcessTree } from "@stella/node-shared/shared/process-tree";
import {
  pidIsAlive,
  readProcessIdentity,
  recordedProcessIsLive,
  type RecordedProcess,
} from "@stella/node-shared/shared/process-identity";
import { nativeHelperDirectories } from "../native-helper-path.js";
import { getMainLogger } from "../observability/main-logger.js";

const execFileAsync = promisify(execFile);

type ProcessRow = { pid: number; ppid: number; command: string; etime?: string };
type LinuxProcStat = { pid: number; ppid: number; comm: string; startTicks: number };

const LIST_TIMEOUT_MS = 3_000;
const SUBREAPER_COMMAND = /(^|\/)systemd(\s|$)/;
const LINUX_USER_HZ = 100;
const PROC_SCAN_BATCH = 64;

const readLinuxArgvAsync = async (pid: number): Promise<string[] | null> => {
  try {
    const raw = await readFile(`/proc/${pid}/cmdline`, "utf8");
    const argv = raw.split("\0").filter(Boolean);
    return argv.length > 0 ? argv : null;
  } catch {
    return null;
  }
};

const readLinuxCmdlineSync = (pid: number): string | null => {
  try {
    const raw = readFileSync(`/proc/${pid}/cmdline`, "utf8");
    const cmd = raw.split("\0").filter(Boolean).join(" ");
    return cmd || null;
  } catch {
    return null;
  }
};

const readLinuxStatSync = (pid: number): LinuxProcStat | null => {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    const openParen = stat.indexOf("(");
    const closeParen = stat.lastIndexOf(")");
    if (openParen < 0 || closeParen <= openParen) return null;
    const comm = stat.slice(openParen + 1, closeParen);
    const fields = stat.slice(closeParen + 2).split(" ");
    const ppid = Number(fields[1]);
    const startTicks = Number(fields[19]);
    if (!Number.isInteger(ppid)) return null;
    return {
      pid,
      ppid,
      comm,
      startTicks: Number.isFinite(startTicks) ? startTicks : 0,
    };
  } catch {
    return null;
  }
};

const readLinuxUptimeSecondsAsync = async (): Promise<number | null> => {
  try {
    const raw = await readFile("/proc/uptime", "utf8");
    const secs = Number(raw.split(" ")[0]);
    return Number.isFinite(secs) ? secs : null;
  } catch {
    return null;
  }
};

/** Non-blocking batched /proc stat scan on Linux (0 subprocess spawns, <0.1 ms main-thread lag). */
const scanLinuxStatsAsync = async (): Promise<Map<number, LinuxProcStat>> => {
  const byPid = new Map<number, LinuxProcStat>();
  let entries: string[];
  try {
    entries = await readdir("/proc");
  } catch {
    return byPid;
  }
  const pids: number[] = [];
  for (const name of entries) {
    const first = name.charCodeAt(0);
    if (first < 48 || first > 57) continue;
    const pid = Number(name);
    if (Number.isInteger(pid) && pid > 0) pids.push(pid);
  }
  for (let i = 0; i < pids.length; i += PROC_SCAN_BATCH) {
    const batch = pids.slice(i, i + PROC_SCAN_BATCH);
    const stats = await Promise.all(
      batch.map((pid) => readFile(`/proc/${pid}/stat`, "utf8").catch(() => null)),
    );
    for (let j = 0; j < batch.length; j++) {
      const stat = stats[j];
      if (!stat) continue;
      const openParen = stat.indexOf("(");
      const closeParen = stat.lastIndexOf(")");
      if (openParen < 0 || closeParen <= openParen) continue;
      const comm = stat.slice(openParen + 1, closeParen);
      const fields = stat.slice(closeParen + 2).split(" ");
      const ppid = Number(fields[1]);
      const startTicks = Number(fields[19]);
      if (!Number.isInteger(ppid)) continue;
      const pid = batch[j]!;
      byPid.set(pid, {
        pid,
        ppid,
        comm,
        startTicks: Number.isFinite(startTicks) ? startTicks : 0,
      });
    }
  }
  return byPid;
};

const isLinuxSubreaperAsync = async (
  parent: LinuxProcStat,
  parentCmdCache: Map<number, string | null>,
): Promise<boolean> => {
  if (parent.comm === "systemd") return true;
  if (!parentCmdCache.has(parent.pid)) {
    const argv = await readLinuxArgvAsync(parent.pid);
    parentCmdCache.set(parent.pid, argv ? argv.join(" ") : null);
  }
  const cmd = parentCmdCache.get(parent.pid);
  return Boolean(cmd && SUBREAPER_COMMAND.test(cmd));
};

/** Requires positive evidence of orphanhood (PID 1, confirmed-dead parent, or systemd subreaper);
 *  an unreadable live parent is never treated as proof of orphanhood. */
const isOrphanedLinuxStatAsync = async (
  stat: LinuxProcStat,
  byPid: Map<number, LinuxProcStat>,
  parentCmdCache: Map<number, string | null>,
): Promise<boolean> => {
  if (stat.ppid === 1) return true;
  if (stat.ppid <= 0) return false;
  const parent = byPid.get(stat.ppid);
  if (!parent) {
    // Missing from snapshot could mean an unreadable/concurrently-started live parent.
    return !pidIsAlive(stat.ppid) && !existsSync(`/proc/${stat.ppid}`);
  }
  return isLinuxSubreaperAsync(parent, parentCmdCache);
};

/** Synchronous point-in-time orphan recheck immediately before signaling on Linux. */
const isLinuxPidStillOrphaned = (pid: number): boolean => {
  const stat = readLinuxStatSync(pid);
  if (!stat) return false;
  if (stat.ppid === 1) return true;
  if (stat.ppid <= 0) return false;
  if (!pidIsAlive(stat.ppid) && !existsSync(`/proc/${stat.ppid}`)) return true;
  const parentStat = readLinuxStatSync(stat.ppid);
  if (parentStat?.comm === "systemd") return true;
  const parentCmd = readLinuxCmdlineSync(stat.ppid);
  return Boolean(parentCmd && SUBREAPER_COMMAND.test(parentCmd));
};

const listPosixProcesses = async (withEtime = false): Promise<ProcessRow[]> => {
  const format = withEtime ? "pid=,ppid=,etime=,command=" : "pid=,ppid=,command=";
  const { stdout } = await execFileAsync("ps", ["-axo", format], {
    encoding: "utf8",
    maxBuffer: 32 * 1024 * 1024,
    timeout: LIST_TIMEOUT_MS,
  });
  const rows: ProcessRow[] = [];
  for (const line of stdout.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const match = withEtime
      ? trimmed.match(/^(\d+)\s+(\d+)\s+(\S+)\s+(.+)$/)
      : trimmed.match(/^(\d+)\s+(\d+)\s+(.+)$/);
    if (!match) continue;
    if (withEtime) {
      rows.push({
        pid: Number(match[1]),
        ppid: Number(match[2]),
        etime: match[3]!,
        command: match[4]!,
      });
    } else {
      rows.push({
        pid: Number(match[1]),
        ppid: Number(match[2]),
        command: match[3]!,
      });
    }
  }
  return rows;
};

/** Positive evidence of orphanhood on POSIX (PID 1, or systemd subreaper / confirmed dead parent on Linux). */
const isOrphanedPosix = (row: ProcessRow, byPid: Map<number, ProcessRow>) => {
  if (row.ppid === 1) return true;
  if (process.platform !== "linux") return false;
  const parent = byPid.get(row.ppid);
  if (!parent) return !pidIsAlive(row.ppid);
  return SUBREAPER_COMMAND.test(parent.command);
};

const startsWithDirectory = (command: string, directory: string) =>
  command.startsWith(`${directory}${path.sep}`);

const quotePowerShell = (value: string) => `'${value.replace(/'/g, "''")}'`;

const record = (pid: number, tag: string, linuxIdentity?: string): RecordedProcess => ({
  pid,
  identity: linuxIdentity ?? readProcessIdentity(pid),
  commandIncludes: [tag],
});

const findOrphanedLinuxInAsync = async (
  roots: readonly string[],
  byPid: Map<number, LinuxProcStat>,
): Promise<RecordedProcess[]> => {
  const parentCmdCache = new Map<number, string | null>();
  const candidates: LinuxProcStat[] = [];
  for (const stat of byPid.values()) {
    if (stat.pid === process.pid) continue;
    if (await isOrphanedLinuxStatAsync(stat, byPid, parentCmdCache)) {
      candidates.push(stat);
    }
  }
  const found: RecordedProcess[] = [];
  for (let i = 0; i < candidates.length; i += PROC_SCAN_BATCH) {
    const batch = candidates.slice(i, i + PROC_SCAN_BATCH);
    const argvs = await Promise.all(batch.map((s) => readLinuxArgvAsync(s.pid)));
    for (let j = 0; j < batch.length; j++) {
      const argv = argvs[j];
      if (!argv) continue;
      const command = argv.join(" ");
      const matchedRoot = roots.find((root) => startsWithDirectory(command, root));
      if (!matchedRoot) continue;
      const stat = batch[j]!;
      found.push(record(stat.pid, matchedRoot, String(stat.startTicks)));
    }
  }
  return found;
};

const findOrphanedInPosixRows = (
  roots: readonly string[],
  rows: readonly ProcessRow[],
): RecordedProcess[] => {
  const byPid = new Map(rows.map((row) => [row.pid, row]));
  return rows
    .filter(
      (row) =>
        row.pid !== process.pid &&
        roots.some((root) => startsWithDirectory(row.command, root)) &&
        isOrphanedPosix(row, byPid),
    )
    .map((row) =>
      record(row.pid, roots.find((root) => startsWithDirectory(row.command, root))!),
    );
};

export const findOrphanedProcessesIn = async (
  directories: readonly string[],
): Promise<RecordedProcess[]> => {
  const roots = [...new Set(directories.map((directory) => path.resolve(directory)))].filter(
    (directory) => existsSync(directory),
  );
  if (roots.length === 0) return [];
  try {
    if (process.platform === "win32") {
      const query = [
        `$roots = @(${roots.map(quotePowerShell).join(", ")})`,
        [
          "Get-CimInstance Win32_Process",
          "| Where-Object { $path = $_.ExecutablePath; $path -and $_.ProcessId -ne $PID -and ($roots | Where-Object { $path.StartsWith($_ + '\\', [System.StringComparison]::OrdinalIgnoreCase) }) }",
          "| Where-Object { $_.CommandLine -notlike '*chrome-extension://*' }",
          "| Where-Object { -not (Get-Process -Id $_.ParentProcessId -ErrorAction SilentlyContinue) }",
          "| Select-Object -ExpandProperty ProcessId -Unique",
        ].join(" "),
      ].join("; ");
      const { stdout } = await execFileAsync(
        "powershell",
        ["-NoProfile", "-NonInteractive", "-Command", query],
        { encoding: "utf8", windowsHide: true, timeout: 5_000, maxBuffer: 1024 * 1024 },
      );
      return stdout
        .split(/\r?\n/)
        .map((value) => Number.parseInt(value.trim(), 10))
        .filter((pid) => Number.isInteger(pid) && pid > 0 && pid !== process.pid)
        .map((pid) => ({ pid, identity: null }));
    }
    if (process.platform === "linux") {
      const byPid = await scanLinuxStatsAsync();
      return await findOrphanedLinuxInAsync(roots, byPid);
    }
    const rows = await listPosixProcesses(false);
    return findOrphanedInPosixRows(roots, rows);
  } catch {
    return [];
  }
};

export const terminateOrphans = async (orphans: readonly RecordedProcess[]) => {
  await Promise.all(
    orphans.map((orphan) =>
      terminateProcessTree(orphan.pid, {
        isRootRunning: () =>
          recordedProcessIsLive(orphan) &&
          (process.platform !== "linux" || isLinuxPidStillOrphaned(orphan.pid)),
        reason: "startup sweep: helper left running by an earlier Stella",
      }),
    ),
  );
};

const parseElapsedSeconds = (value: string): number | null => {
  const match = value.trim().match(/^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+)$/);
  if (!match) return null;
  const [, days, hours, minutes, seconds] = match;
  return (
    Number(days ?? 0) * 86_400 +
    Number(hours ?? 0) * 3_600 +
    Number(minutes) * 60 +
    Number(seconds)
  );
};

const crashDumpsDatabase = (): string | null => {
  try {
    return app.getPath("crashDumps");
  } catch {
    return null;
  }
};

const findStaleCrashpadLinuxAsync = async (
  byPid: Map<number, LinuxProcStat>,
): Promise<RecordedProcess[]> => {
  const database = crashDumpsDatabase();
  if (!database) return [];
  const uptimeSeconds = await readLinuxUptimeSecondsAsync();
  if (uptimeSeconds === null) return [];
  const flag = `--database=${database}`;
  const ownAgeSeconds = process.uptime();
  const parentCmdCache = new Map<number, string | null>();
  const stale: RecordedProcess[] = [];
  for (const stat of byPid.values()) {
    // Linux truncates /proc/<pid>/stat comm to 15 chars ("chrome_crashpad").
    if (!stat.comm.startsWith("chrome_crashpad")) continue;
    // Require positive orphanhood so a handler serving another live Stella instance is never killed.
    if (!(await isOrphanedLinuxStatAsync(stat, byPid, parentCmdCache))) continue;
    const argv = await readLinuxArgvAsync(stat.pid);
    if (!argv) continue;
    if (!argv[0]?.includes("chrome_crashpad_handler")) continue;
    if (!argv.includes(flag)) continue;
    const age = uptimeSeconds - stat.startTicks / LINUX_USER_HZ;
    if (!Number.isFinite(age) || age <= ownAgeSeconds + 2) continue;
    stale.push(record(stat.pid, flag, String(stat.startTicks)));
  }
  return stale;
};

const findStaleCrashpadInPosixRows = (
  rows: readonly ProcessRow[],
): RecordedProcess[] => {
  const database = crashDumpsDatabase();
  if (!database) return [];
  const byPid = new Map(rows.map((row) => [row.pid, row]));
  const fold = (value: string) =>
    process.platform === "darwin" ? value.toLowerCase() : value;
  const flag = fold(`--database=${database}`);
  const ownAgeSeconds = process.uptime();
  const stale: RecordedProcess[] = [];
  for (const row of rows) {
    if (!row.etime) continue;
    // Require positive orphanhood (adopted by PID 1 / launchd) so another live instance's handler is untouched.
    if (!isOrphanedPosix(row, byPid)) continue;
    const command = fold(row.command);
    if (!command.includes("chrome_crashpad_handler")) continue;
    const at = command.indexOf(flag);
    if (at < 0) continue;
    const next = command.charAt(at + flag.length);
    if (next !== "" && next !== " ") continue;
    const age = parseElapsedSeconds(row.etime);
    if (age === null || age <= ownAgeSeconds + 2) continue;
    stale.push(record(row.pid, `--database=${database}`));
  }
  return stale;
};

export const sweepOrphanedHelpers = async (options: {
  browserBinaryDirectories: readonly string[];
}) => {
  const directories = [
    ...nativeHelperDirectories(),
    ...options.browserBinaryDirectories,
  ];
  let helpers: RecordedProcess[] = [];
  let crashpad: RecordedProcess[] = [];

  if (process.platform === "win32") {
    helpers = await findOrphanedProcessesIn(directories);
  } else if (process.platform === "linux") {
    const roots = [...new Set(directories.map((d) => path.resolve(d)))].filter((d) =>
      existsSync(d),
    );
    const byPid = await scanLinuxStatsAsync();
    [helpers, crashpad] = await Promise.all([
      roots.length > 0 ? findOrphanedLinuxInAsync(roots, byPid) : Promise.resolve([]),
      findStaleCrashpadLinuxAsync(byPid),
    ]);
  } else {
    // Single `ps` invocation on macOS/other POSIX instead of two 32 MiB scans.
    const roots = [...new Set(directories.map((d) => path.resolve(d)))].filter((d) =>
      existsSync(d),
    );
    try {
      const rows = await listPosixProcesses(true);
      helpers = roots.length > 0 ? findOrphanedInPosixRows(roots, rows) : [];
      crashpad = findStaleCrashpadInPosixRows(rows);
    } catch {
      helpers = [];
      crashpad = [];
    }
  }

  const seen = new Set<number>();
  const orphans = [...helpers, ...crashpad].filter((orphan) => {
    if (seen.has(orphan.pid)) return false;
    seen.add(orphan.pid);
    return true;
  });
  if (orphans.length === 0) return;
  await terminateOrphans(orphans);
  getMainLogger()?.process("startup.orphaned-helpers-stopped", {
    helpers: helpers.length,
    crashpadHandlers: crashpad.length,
  });
};
