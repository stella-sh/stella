// Which live processes a Rune test copy (session.ts) started, so `stop` ends them and nothing else.
//
// A process is known by its id *and* its birth time: ids are reused. Windows makes this sharp. It keeps a dead
// parent's id as an orphan's ParentProcessId, so once that id goes to a new process the orphan looks like the
// new process's child. That is how a test copy's stop once walked into the user's own Stella (its launcher had
// outlived the updater that started it; a test-copy process later got the updater's id) and killed all of it.
// So a child counts only when it was born no earlier than its parent, the walk never leaves the run's root or
// goes below anything older than it, never enters the installed Stella or this script's own ancestry, and a
// process is signalled only while its id still carries the birth time it was found with.
//
// On Windows every copy runs in a job object its broker (win-jail.ts) makes and holds: Bun can't start a process
// suspended, the broker can (CreateProcess, assigned before it runs), and it stays as long as anything in the job does.
// `stop` ends that job; this table only finds the run's recorded processes. Birth order is what Windows' own process
// tools use to read its parent links.

import { readdirSync, readFileSync, realpathSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { launcherRoot } from "../host/services/stella-bun";

const WIN = process.platform === "win32";
const MAC = process.platform === "darwin";

export type Proc = { pid: number; ppid: number; born: number; command: string };

const WIN_TABLE = [
  "[Console]::OutputEncoding = [Text.Encoding]::UTF8",
  "$rows = @(Get-CimInstance Win32_Process | ForEach-Object { [pscustomobject]@{ p = $_.ProcessId; pp = $_.ParentProcessId; b = $(if ($_.CreationDate) { $_.CreationDate.ToFileTimeUtc() } else { 0 }); c = \"$($_.ExecutablePath) $($_.CommandLine)\" } })",
  "ConvertTo-Json -InputObject $rows -Compress",
].join("; ");
/** FILETIME (100 ns since 1601) → ms since 1970. */
const fileTimeMs = (ticks: number) => (ticks > 0 ? ticks / 10_000 - 11_644_473_600_000 : 0);

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

export function processTable(): Map<number, Proc> {
  const table = new Map<number, Proc>();
  if (WIN) {
    const ps = spawnSync("powershell", ["-NoProfile", "-NonInteractive", "-Command", WIN_TABLE], { encoding: "utf8", maxBuffer: 1 << 28, timeout: 60_000, windowsHide: true });
    if (ps.status !== 0 || !ps.stdout.trim()) throw new Error(`Could not list processes: ${(ps.stderr || ps.error?.message || "").trim().slice(0, 400)}`);
    for (const row of JSON.parse(ps.stdout) as { p: number; pp: number; b: number; c: string }[]) {
      table.set(row.p, { pid: row.p, ppid: row.pp, born: fileTimeMs(Number(row.b)), command: (row.c ?? "").trim() });
    }
  } else if (MAC) {
    const ps = spawnSync("ps", ["-A", "-o", "pid=,ppid=,lstart=,command="], { encoding: "utf8", maxBuffer: 1 << 28, env: { ...process.env, LC_ALL: "C" } });
    if (ps.status !== 0) throw new Error(`Could not list processes: ${ps.stderr.trim().slice(0, 400)}`);
    for (const line of ps.stdout.split("\n")) {
      const m = line.match(/^\s*(\d+)\s+(\d+)\s+\w{3} (\w{3}) +(\d+) (\d\d):(\d\d):(\d\d) (\d{4})\s+(.*)$/);
      if (!m) continue;
      const born = new Date(Number(m[8]), MONTHS.indexOf(m[3]!), Number(m[4]), Number(m[5]), Number(m[6]), Number(m[7])).getTime();
      table.set(Number(m[1]), { pid: Number(m[1]), ppid: Number(m[2]), born: Number.isFinite(born) ? born : 0, command: m[9]! });
    }
  } else {
    const bootMs = Number(readFileSync("/proc/stat", "utf8").match(/^btime (\d+)/m)?.[1] ?? 0) * 1000;
    for (const entry of readdirSync("/proc")) {
      if (!/^\d+$/.test(entry)) continue;
      try {
        const stat = readFileSync(`/proc/${entry}/stat`, "utf8");
        // Fields after "(comm)", which may itself hold spaces and parentheses: state ppid … starttime (22nd overall).
        const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
        if (fields[0] === "Z" || fields[0] === "X") continue;
        const ticks = Number(fields[19]);
        const command = readFileSync(`/proc/${entry}/cmdline`, "utf8").split("\0").join(" ").trim();
        table.set(Number(entry), { pid: Number(entry), ppid: Number(fields[1]), born: bootMs && Number.isFinite(ticks) ? bootMs + ticks * 10 : 0, command });
      } catch {}
    }
  }
  return table;
}

const norm = (text: string) => (WIN ? text.replaceAll("/", "\\").toLowerCase() : text);

export const mentions = (p: Proc, text: string) => norm(p.command).includes(norm(text));

export const installedStellaPaths = (): string[] => {
  const root = launcherRoot();
  const local = process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local");
  return [
    process.env.STELLA_APP_DIR?.trim(),
    ...["app", "app.partial", "servers", "user-data", "stella-home", "webview"].map((dir) => path.join(root, dir)),
    WIN ? process.env.STELLA_LAUNCHER_INSTALL_DIR?.trim() || path.join(local, "Programs", "Stella") : undefined,
    MAC ? "/Applications/Stella.app" : undefined,
  ].filter((dir): dir is string => !!dir).map((dir) => norm(path.resolve(dir)) + (WIN ? "\\" : "/"));
};

const ancestry = (table: Map<number, Proc>) => {
  const out = new Set<number>();
  for (let pid = process.pid; pid > 0 && !out.has(pid); pid = table.get(pid)?.ppid ?? 0) out.add(pid);
  return out;
};

export const protectedFrom = (table: Map<number, Proc>) => {
  const mine = ancestry(table);
  const installed = installedStellaPaths();
  return (p: Proc) => p.pid <= 4 || mine.has(p.pid) || installed.some((dir) => norm(p.command).includes(dir));
};

/** A process's environment (NAME=value entries), on Linux; undefined elsewhere or when it can't be read. macOS (15) no
 * longer hands another process's environment to a non-root caller, not even the user's own (KERN_PROCARGS2 stops after argv). */
export function environOf(pid: number): string[] | undefined {
  if (WIN || MAC) return undefined;
  try { return readFileSync(`/proc/${pid}/environ`, "utf8").split("\0"); } catch { return undefined; }
}

/**
 * macOS: of these processes, those holding a file or socket open under `dir` (lsof), e.g. an engine a test copy relaunched
 * itself, whose host keeps the run's data, logs and runtime sockets open in the run folder.
 */
export function holdingFilesUnder(dir: string, procs: Proc[]): Proc[] {
  if (!MAC || !procs.length) return [];
  let root: string;
  try { root = realpathSync(dir); } catch { return []; }
  const r = spawnSync("/usr/sbin/lsof", ["-n", "-P", "-w", "-F", "pn", "-p", procs.map((p) => p.pid).join(",")], { encoding: "utf8", maxBuffer: 1 << 26, timeout: 30_000 });
  const holding = new Set<number>();
  let pid = 0;
  for (const line of (r.stdout ?? "").split("\n")) {
    if (line.startsWith("p")) pid = Number(line.slice(1));
    else if (line.startsWith("n") && pid && (line.slice(1) === root || line.slice(1).startsWith(`${root}/`))) holding.add(pid);
  }
  return procs.filter((p) => holding.has(p.pid));
}

/**
 * The live processes whose environment holds exactly `entry` (a run's STELLA_RUNE_RUN_MARK=<mark>), past every
 * protected one: what a test copy started that left its recorded tree (an engine the copy relaunched itself, whose
 * parent was a host that has since exited). Linux only: Windows copies are held in a job object, and macOS finds a
 * relaunched engine by the files it holds in the run folder (holdingFilesUnder).
 */
export function carrying(entry: string, table: Map<number, Proc>): Proc[] {
  if (WIN || MAC) return [];
  const isProtected = protectedFrom(table);
  const out: Proc[] = [];
  for (const p of table.values()) {
    if (isProtected(p)) continue;
    if (environOf(p.pid)?.includes(entry)) out.push(p);
  }
  return out;
}

export const same = (table: Map<number, Proc>, p: Proc) => {
  const now = table.get(p.pid);
  return !!now && p.born > 0 && Math.abs(now.born - p.born) < 1;
};

export function descendants(root: Proc, table: Map<number, Proc>): Proc[] {
  if (!(root.born > 0)) return [];
  const isProtected = protectedFrom(table);
  const children = new Map<number, Proc[]>();
  for (const p of table.values()) if (p.ppid > 0 && p.ppid !== p.pid) children.set(p.ppid, [...(children.get(p.ppid) ?? []), p]);
  const seen = new Set([root.pid]);
  const out: Proc[] = [];
  const walk = (parent: Proc) => {
    for (const child of children.get(parent.pid) ?? []) {
      if (seen.has(child.pid) || !(child.born > 0) || child.born < parent.born || child.born < root.born || isProtected(child)) continue;
      seen.add(child.pid);
      out.push(child);
      walk(child);
    }
  };
  walk(root);
  return out;
}
