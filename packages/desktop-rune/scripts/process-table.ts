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
// No Job Object on Windows: Node and Bun cannot start a process suspended, so a child could escape before it is
// assigned, and the job would need a resident holder once session.ts exits. Birth order is what Windows' own
// process tools use to read its parent links.

import { readdirSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { launcherRoot } from "../host/services/stella-bun";

const WIN = process.platform === "win32";
const MAC = process.platform === "darwin";

export type Proc = { pid: number; ppid: number; /** ms since the epoch; 0 when unknown */ born: number; command: string };

const WIN_TABLE = [
  "[Console]::OutputEncoding = [Text.Encoding]::UTF8",
  "$rows = @(Get-CimInstance Win32_Process | ForEach-Object { [pscustomobject]@{ p = $_.ProcessId; pp = $_.ParentProcessId; b = $(if ($_.CreationDate) { $_.CreationDate.ToFileTimeUtc() } else { 0 }); c = \"$($_.ExecutablePath) $($_.CommandLine)\" } })",
  "ConvertTo-Json -InputObject $rows -Compress",
].join("; ");
/** FILETIME (100 ns since 1601) → ms since 1970. */
const fileTimeMs = (ticks: number) => (ticks > 0 ? ticks / 10_000 - 11_644_473_600_000 : 0);

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** Every live process now. Throws when the system will not list them (stop must not guess). */
export function processTable(): Map<number, Proc> {
  const table = new Map<number, Proc>();
  if (WIN) {
    const ps = spawnSync("powershell", ["-NoProfile", "-NonInteractive", "-Command", WIN_TABLE], { encoding: "utf8", maxBuffer: 1 << 28, timeout: 60_000 });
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
        const ticks = Number(fields[19]);
        const command = readFileSync(`/proc/${entry}/cmdline`, "utf8").split("\0").join(" ").trim();
        table.set(Number(entry), { pid: Number(entry), ppid: Number(fields[1]), born: bootMs && Number.isFinite(ticks) ? bootMs + ticks * 10 : 0, command });
      } catch {}
    }
  }
  return table;
}

const norm = (text: string) => (WIN ? text.replaceAll("/", "\\").toLowerCase() : text);

/** Whether `p`'s command line (and, on Windows, executable) names `text`; Windows paths match in any case and slash. */
export const mentions = (p: Proc, text: string) => norm(p.command).includes(norm(text));

/** Folders only the user's installed Stella runs from (never a test copy: the engine and Bun it borrows live in runtimes/). */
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

/** This script and every process above it (the agent's shell, its Stella…): never ours to stop. */
const ancestry = (table: Map<number, Proc>) => {
  const out = new Set<number>();
  for (let pid = process.pid; pid > 0 && !out.has(pid); pid = table.get(pid)?.ppid ?? 0) out.add(pid);
  return out;
};

/** Whether `p` must never be signalled by a test copy's stop, whatever its parent links say. */
export const protectedFrom = (table: Map<number, Proc>) => {
  const mine = ancestry(table);
  const installed = installedStellaPaths();
  return (p: Proc) => p.pid <= 4 || mine.has(p.pid) || installed.some((dir) => norm(p.command).includes(dir));
};

/**
 * Linux: every process of this user whose environment holds `entry` (`KEY=value`), whoever its parent is now.
 * A test copy marks its environment with a value of its own, and everything it starts inherits it, so this finds
 * what a helper or an agent's shell left running after its parent died (re-parented to init, out of the tree
 * `descendants` walks). Never protected processes. Elsewhere: none (no other process's environment to read).
 */
export function carrying(entry: string, table: Map<number, Proc>): Proc[] {
  if (WIN || MAC) return [];
  const isProtected = protectedFrom(table);
  const out: Proc[] = [];
  for (const p of table.values()) {
    if (isProtected(p)) continue;
    let environ: string;
    try { environ = readFileSync(`/proc/${p.pid}/environ`, "utf8"); } catch { continue; }
    if (`\0${environ}`.includes(`\0${entry}\0`)) out.push(p);
  }
  return out;
}

/** The same process as `p` (same id, same birth), still running in `table`. */
export const same = (table: Map<number, Proc>, p: Proc) => {
  const now = table.get(p.pid);
  return !!now && p.born > 0 && Math.abs(now.born - p.born) < 1;
};

/**
 * Every live process started under `root`: children whose parent link points at a process born no later than
 * them, and born no earlier than `root`. Stops at protected processes (and whatever they started).
 */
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
