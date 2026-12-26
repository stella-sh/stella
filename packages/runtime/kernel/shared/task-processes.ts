/**
 * The processes a task (an agent thread) started, and ending them when it is
 * stopped.
 *
 * Ownership is recorded two ways, both inherited by everything a task's
 * shells and tools start:
 *
 * - `STELLA_TASK_PROCESS_OWNER` in the environment. Linux exposes every
 *   same-user process's environment in /proc; macOS exposes it except for
 *   Apple platform binaries (/bin/bash, /bin/sleep, …). Windows exposes none.
 * - A ledger of the process groups the task's shells and Claude Code lead,
 *   one `<pgid>` file per group (mtime: when it started) beside a
 *   `<pgid>.end` file (mtime: when its leader ended). Each shell writes its
 *   own entry through `BASH_ENV` / `CLAUDE_ENV_FILE`; Stella writes the CLI's.
 *   A child left behind by `nohup … &` stays in its shell's group after the
 *   shell exits, so the ledger finds it even when its environment is hidden.
 *
 * A group is only taken while it provably is the one recorded: its leader
 * is alive and started no later than the entry, or the leader is gone and a
 * member is older than the leader's end. A group id is reused only after the
 * group emptied, so either proves it never did.
 */

import { execFile } from "node:child_process";
import {
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import * as Effect from "effect/Effect";
import { readProcessIdentity, type RecordedProcess, signalRecordedProcess } from "@stella/node-shared/shared/process-identity.js";
import {
  LEDGER_DIRECTORY,
  TASK_ACCOUNT_NOTE,
  TASK_ENDED_MARK,
  TASK_PROCESS_LEDGER_ENV,
  TASK_PROCESS_OWNER_ENV,
  taskProcessLedgerDir,
  taskProcessOwnerName as ownerName,
} from "@stella/node-shared/shared/task-process-ledger.js";

export { TASK_ENDED_MARK, TASK_PROCESS_LEDGER_ENV, TASK_PROCESS_OWNER_ENV, taskProcessLedgerDir };
export const taskProcessOwnerName = ownerName;

const USER_BASH_ENV = "STELLA_USER_BASH_ENV";
const USER_CLAUDE_ENV_FILE = "STELLA_USER_CLAUDE_ENV_FILE";

const BASH_HOOK_FILE = "bash-env.sh";
const CLAUDE_HOOK_FILE = "claude-env.sh";
/** Stella's git guard for agent shells (tools/shell/git-guard.ts), kept beside the hooks that source it. */
const GIT_GUARD_FILE = "git-guard.sh";
const END_SUFFIX = ".end";
const TIME_SLACK_MS = 1_000;
const WINDOWS_TIME_SLACK_MS = 20;
const GRACE_MS = 1_500;
const KILL_CONFIRM_MS = 1_000;
const POLL_MS = 50;
const LIST_TIMEOUT_MS = 4_000;
const EMPTY_LEDGER_KEEP_MS = 7 * 24 * 60 * 60 * 1000;


// Redirections apply left to right, so `2>/dev/null` comes first to keep a
// failed write quiet.
const RECORD_GROUP = `if [ -n "$${TASK_PROCESS_LEDGER_ENV}" ]; then
  [ -d "$${TASK_PROCESS_LEDGER_ENV}" ] || mkdir -p "$${TASK_PROCESS_LEDGER_ENV}" 2>/dev/null
  if true 2>/dev/null >|"$${TASK_PROCESS_LEDGER_ENV}/$$"; then
    true 2>/dev/null >|"$${TASK_PROCESS_LEDGER_ENV}/$$${END_SUFFIX}"
    trap 'true 2>/dev/null >|"$${TASK_PROCESS_LEDGER_ENV}/'"$$"'${END_SUFFIX}"' EXIT
  fi
fi
`;

const SOURCE_GIT_GUARD = `if [ -n "\${STELLA_GIT_GUARD:-}" ] && [ -r "$STELLA_GIT_GUARD" ]; then . "$STELLA_GIT_GUARD"; fi
`;

const BASH_HOOK = `if [ -n "${USER_BASH_ENV}" ]; then BASH_ENV="${USER_BASH_ENV}"; else unset BASH_ENV; fi
${RECORD_GROUP}${SOURCE_GIT_GUARD}if [ -n "$BASH_ENV" ] && [ -r "$BASH_ENV" ]; then . "$BASH_ENV"; fi
`;

const CLAUDE_HOOK = `${RECORD_GROUP}${SOURCE_GIT_GUARD}if [ -n "$${USER_CLAUDE_ENV_FILE}" ] && [ -r "$${USER_CLAUDE_ENV_FILE}" ]; then . "$${USER_CLAUDE_ENV_FILE}"; fi
`;

const writeHook = (stellaDataDir: string, name: string, contents: string) => {
  const file = path.join(path.resolve(stellaDataDir), LEDGER_DIRECTORY, name);
  let current: string | undefined;
  try {
    current = readFileSync(file, "utf8");
  } catch {
    current = undefined;
  }
  if (current !== contents) {
    mkdirSync(path.dirname(file), { recursive: true });
    const temp = `${file}.${process.pid}.tmp`;
    writeFileSync(temp, contents, { mode: 0o644 });
    renameSync(temp, file);
  }
  return file;
};

type TaskAccount = { account: string; agentId: string };
const noteTaskAccount = (ledger: string, account: string, agentId: string) => {
  try {
    if (taskAccount(ledger)?.account === account) return;
    mkdirSync(ledger, { recursive: true });
    writeFileSync(path.join(ledger, TASK_ACCOUNT_NOTE), JSON.stringify({ account, agentId } satisfies TaskAccount), { mode: 0o600 });
  } catch (error) {
    console.warn("[task-processes] whose a task is could not be noted:", (error as Error).message);
  }
};
const taskAccount = (ledger: string): TaskAccount | undefined => {
  try {
    const note = JSON.parse(readFileSync(path.join(ledger, TASK_ACCOUNT_NOTE), "utf8")) as Partial<TaskAccount> | null;
    return typeof note?.account === "string" && typeof note.agentId === "string" ? { account: note.account, agentId: note.agentId } : undefined;
  } catch {
    return undefined;
  }
};

/** `account`: whose work it is. For nobody's, an earlier note stays: what ran before may still. */
export const taskProcessEnvironment = (
  stellaDataDir: string,
  owner: string,
  inherited: NodeJS.ProcessEnv = process.env,
  account?: string | null,
): Record<string, string> => {
  const name = ownerName(owner);
  const env: Record<string, string> = { [TASK_PROCESS_OWNER_ENV]: name };
  if (account) noteTaskAccount(taskProcessLedgerDir(stellaDataDir, owner), account, owner);
  if (process.platform === "win32") return env;
  try {
    const ledger = taskProcessLedgerDir(stellaDataDir, owner);
    mkdirSync(ledger, { recursive: true });
    const bashHook = writeHook(stellaDataDir, BASH_HOOK_FILE, BASH_HOOK);
    const claudeHook = writeHook(stellaDataDir, CLAUDE_HOOK_FILE, CLAUDE_HOOK);
    env[TASK_PROCESS_LEDGER_ENV] = ledger;
    env.BASH_ENV = bashHook;
    env.CLAUDE_ENV_FILE = claudeHook;
    const userBashEnv = inherited[USER_BASH_ENV] ?? inherited.BASH_ENV;
    if (userBashEnv && userBashEnv !== bashHook) env[USER_BASH_ENV] = userBashEnv;
    const userClaudeEnv = inherited[USER_CLAUDE_ENV_FILE] ?? inherited.CLAUDE_ENV_FILE;
    if (userClaudeEnv && userClaudeEnv !== claudeHook) env[USER_CLAUDE_ENV_FILE] = userClaudeEnv;
  } catch {}
  return env;
};

export const withoutTaskProcessOwnership = (env: NodeJS.ProcessEnv): NodeJS.ProcessEnv => {
  if (env[TASK_PROCESS_OWNER_ENV] === undefined && env[TASK_PROCESS_LEDGER_ENV] === undefined) return env;
  const next: NodeJS.ProcessEnv = { ...env };
  delete next[TASK_PROCESS_OWNER_ENV];
  delete next[TASK_PROCESS_LEDGER_ENV];
  if (next[USER_BASH_ENV]) next.BASH_ENV = next[USER_BASH_ENV];
  else delete next.BASH_ENV;
  if (next[USER_CLAUDE_ENV_FILE]) next.CLAUDE_ENV_FILE = next[USER_CLAUDE_ENV_FILE];
  else delete next.CLAUDE_ENV_FILE;
  delete next[USER_BASH_ENV];
  delete next[USER_CLAUDE_ENV_FILE];
  return next;
};

export const recordTaskProcess = (
  env: NodeJS.ProcessEnv,
  pid: number | undefined,
  stellaDataDir?: string,
): (() => void) => {
  const owner = env[TASK_PROCESS_OWNER_ENV];
  const ledger =
    env[TASK_PROCESS_LEDGER_ENV] ?? (owner && stellaDataDir ? taskProcessLedgerDir(stellaDataDir, owner) : undefined);
  if (!ledger || !pid || pid <= 0) return () => undefined;
  const touch = (name: string) => {
    try {
      writeFileSync(path.join(ledger, name), "");
    } catch {}
  };
  try {
    mkdirSync(ledger, { recursive: true });
  } catch {
    return () => undefined;
  }
  touch(String(pid));
  touch(`${pid}${END_SUFFIX}`);
  return () => touch(`${pid}${END_SUFFIX}`);
};

type ProcessRow = { pid: number; ppid: number; pgid: number; startedMs: number; name?: string };
type GroupEntry = { pgid: number; startedMs: number; endedMs: number };

const run = (file: string, args: string[]): Promise<string | null> =>
  new Promise((resolve) => {
    // Bun throws a failed posix_spawn instead of reporting it to the callback.
    try {
      execFile(
        file,
        args,
        {
          timeout: LIST_TIMEOUT_MS,
          windowsHide: true,
          maxBuffer: 256 * 1024 * 1024,
          env: { ...process.env, LC_ALL: "C", LANG: "C" },
        },
        (error, stdout) => resolve(error ? null : String(stdout ?? "")),
      );
    } catch {
      resolve(null);
    }
  });

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** `ps -o lstart` in the C locale: "Thu Nov 12 23:42:23 2026", local time. */
const parseLstart = (text: string): number => {
  const match = /^\w{3}\s+(\w{3})\s+(\d{1,2})\s+(\d{1,2}):(\d{2}):(\d{2})\s+(\d{4})$/.exec(text.trim());
  if (!match) return Number.NaN;
  const month = MONTHS.indexOf(match[1]!);
  if (month < 0) return Number.NaN;
  return new Date(
    Number(match[6]),
    month,
    Number(match[2]),
    Number(match[3]),
    Number(match[4]),
    Number(match[5]),
  ).getTime();
};

const listPosix = async (): Promise<ProcessRow[] | null> => {
  const stdout = await run("ps", ["-A", "-o", "pid=", "-o", "ppid=", "-o", "pgid=", "-o", "lstart="]);
  if (stdout === null) return null;
  const rows: ProcessRow[] = [];
  for (const line of stdout.split("\n")) {
    const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(.+)$/.exec(line);
    if (!match) continue;
    rows.push({
      pid: Number(match[1]),
      ppid: Number(match[2]),
      pgid: Number(match[3]),
      startedMs: parseLstart(match[4]!),
    });
  }
  return rows;
};

const listWindows = async (): Promise<ProcessRow[] | null> => {
  const stdout = await run("powershell.exe", [
    "-NoProfile",
    "-NonInteractive",
    "-Command",
    "Get-CimInstance Win32_Process | ForEach-Object { \"$($_.ProcessId) $($_.ParentProcessId) $([DateTimeOffset]::new($_.CreationDate).ToUnixTimeMilliseconds()) $($_.Name)\" }",
  ]);
  if (stdout === null) return null;
  const rows: ProcessRow[] = [];
  for (const line of stdout.split(/\r?\n/)) {
    const match = /^\s*(\d+)\s+(\d+)\s+(\d+)(?:\s+(.+?))?\s*$/.exec(line);
    if (!match) continue;
    rows.push({
      pid: Number(match[1]),
      ppid: Number(match[2]),
      pgid: 0,
      startedMs: Number(match[3]),
      ...(match[4] ? { name: match[4].toLowerCase() } : {}),
    });
  }
  return rows;
};

const markerToken = (owner: string) => `${TASK_PROCESS_OWNER_ENV}=${ownerName(owner)}`;

const markedPids = async (owner: string, rows: readonly ProcessRow[]): Promise<Set<number>> => {
  const token = markerToken(owner);
  const marked = new Set<number>();
  if (process.platform === "linux") {
    const needle = Buffer.from(`\0${token}\0`);
    for (const row of rows) {
      try {
        const environ = readFileSync(`/proc/${row.pid}/environ`);
        if (environ.subarray(0, needle.length - 1).equals(needle.subarray(1)) || environ.includes(needle)) {
          marked.add(row.pid);
        }
      } catch {}
    }
    return marked;
  }
  if (process.platform !== "darwin") return marked;
  const [withEnv, plain] = await Promise.all([
    run("ps", ["-E", "-ww", "-A", "-o", "pid=", "-o", "command="]),
    run("ps", ["-ww", "-A", "-o", "pid=", "-o", "command="]),
  ]);
  if (withEnv === null || plain === null) return marked;
  const commands = new Map<number, string>();
  for (const line of plain.split("\n")) {
    const match = /^\s*(\d+) (.*)$/.exec(line);
    if (match) commands.set(Number(match[1]), match[2]!);
  }
  for (const line of withEnv.split("\n")) {
    const match = /^\s*(\d+) (.*)$/.exec(line);
    if (!match) continue;
    const pid = Number(match[1]);
    const command = commands.get(pid);
    const full = match[2]!;
    if (command === undefined || !full.startsWith(command)) continue;
    const environment = ` ${full.slice(command.length)} `;
    if (environment.includes(` ${token} `)) marked.add(pid);
  }
  return marked;
};

const readLedger = (ledger: string): GroupEntry[] => {
  let names: string[];
  try {
    names = readdirSync(ledger);
  } catch {
    return [];
  }
  const entries: GroupEntry[] = [];
  for (const name of names) {
    if (!/^\d+$/.test(name)) continue;
    try {
      const startedMs = statSync(path.join(ledger, name)).mtimeMs;
      let endedMs = startedMs;
      try {
        endedMs = Math.max(startedMs, statSync(path.join(ledger, `${name}${END_SUFFIX}`)).mtimeMs);
      } catch {}
      entries.push({ pgid: Number(name), startedMs, endedMs });
    } catch {}
  }
  return entries;
};

const forgetEntry = (ledger: string, pgid: number) => {
  rmSync(path.join(ledger, String(pgid)), { force: true });
  rmSync(path.join(ledger, `${pgid}${END_SUFFIX}`), { force: true });
};

const entryHolds = (entry: GroupEntry, rows: readonly ProcessRow[], groupKeyed: boolean): ProcessRow[] => {
  const leader = rows.find((row) => row.pid === entry.pgid);
  if (leader && Number.isFinite(leader.startedMs)) {
    // Windows gives creation times to the millisecond and Stella writes the entry after the process exists, so a
    // process that reused the id is later than the entry; `ps` elsewhere counts whole seconds.
    const slack = process.platform === "win32" ? WINDOWS_TIME_SLACK_MS : TIME_SLACK_MS;
    return leader.startedMs <= entry.startedMs + slack ? [leader] : [];
  }
  if (!groupKeyed) return [];
  const members = rows.filter((row) => row.pgid === entry.pgid);
  const continuous = members.some(
    (row) => Number.isFinite(row.startedMs) && row.startedMs <= entry.endedMs + TIME_SLACK_MS,
  );
  return continuous ? members : [];
};

const protectedPids = (rows: readonly ProcessRow[]) => {
  const byPid = new Map(rows.map((row) => [row.pid, row]));
  const kept = new Set<number>([0, 1, process.pid]);
  let current = byPid.get(process.pid);
  while (current && !kept.has(current.ppid)) {
    kept.add(current.ppid);
    current = byPid.get(current.ppid);
  }
  return kept;
};

const descendantsOf = (rows: readonly ProcessRow[], roots: Iterable<number>) => {
  const children = new Map<number, ProcessRow[]>();
  for (const row of rows) {
    if (row.pid === row.ppid) continue;
    const list = children.get(row.ppid);
    if (list) list.push(row);
    else children.set(row.ppid, [row]);
  }
  const byPid = new Map(rows.map((row) => [row.pid, row]));
  const found = new Set<number>();
  const queue = [...roots];
  while (queue.length > 0) {
    const parent = queue.shift()!;
    const parentStarted = byPid.get(parent)?.startedMs ?? Number.NaN;
    for (const child of children.get(parent) ?? []) {
      if (found.has(child.pid)) continue;
      if (Number.isFinite(parentStarted) && Number.isFinite(child.startedMs) && child.startedMs + TIME_SLACK_MS < parentStarted) {
        continue;
      }
      found.add(child.pid);
      queue.push(child.pid);
    }
  }
  return found;
};

type Targets = { pids: Map<number, string | null>; groups: Map<number, string | null> };

/**
 * Those of `pids` that have a window open: a browser or an editor a task started, which people go on using. Linux: a
 * connection to the display. macOS: an app in the foreground list. Windows: a window of its own, not a console's.
 */
const withWindow = async (rows: readonly ProcessRow[], pids: Iterable<number>): Promise<Set<number>> => {
  const asked = new Set(pids);
  const found = new Set<number>();
  if (asked.size === 0) return found;
  if (process.platform === "linux") {
    const clients = new Set<string>();
    for (const line of ((await run("ss", ["-xH"])) ?? "").split("\n")) {
      const match = /(\S+)\s+\d+\s+\S+\s+(\d+)\s*$/.exec(line);
      if (match && /(?:\/wayland-[^/]*|\.X11-unix\/X\d+)$/.test(match[1]!)) clients.add(`socket:[${match[2]}]`);
    }
    if (clients.size === 0) return found;
    for (const pid of asked) {
      try {
        for (const fd of readdirSync(`/proc/${pid}/fd`)) {
          let target = "";
          try {
            target = readlinkSync(`/proc/${pid}/fd/${fd}`);
          } catch {}
          if (!clients.has(target)) continue;
          found.add(pid);
          break;
        }
      } catch {}
    }
    return found;
  }
  const listed =
    process.platform === "darwin"
      ? [...((await run("lsappinfo", ["list"])) ?? "").matchAll(/\bpid\s*=\s*(\d+)\s+type="Foreground"/g)].map((match) => Number(match[1]))
      : ((await run("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", "Get-Process | Where-Object { $_.MainWindowHandle -ne 0 } | ForEach-Object { $_.Id }"])) ?? "")
          .split(/\s+/)
          .map(Number)
          .filter((pid) => !rows.some((row) => row.ppid === pid && row.name !== undefined && CONSOLE_HOSTS.has(row.name)));
  for (const pid of listed) {
    const name = rows.find((row) => row.pid === pid)?.name;
    if (asked.has(pid) && !(name !== undefined && CONSOLES.has(name))) found.add(pid);
  }
  return found;
};
const CONSOLE_HOSTS = new Set(["conhost.exe", "openconsole.exe"]);
const CONSOLES = new Set(["cmd.exe", "powershell.exe", "pwsh.exe", ...CONSOLE_HOSTS]);
/** With everything they started themselves. */
const windowed = async (rows: readonly ProcessRow[], pids: Iterable<number>): Promise<Set<number>> => {
  const roots = await withWindow(rows, pids);
  return new Set([...roots, ...descendantsOf(rows, roots)]);
};

const collectPosix = async (owner: string, ledger: string | undefined, goesOn = false): Promise<Targets | null> => {
  const rows = await listPosix();
  if (!rows) return null;
  const kept = protectedPids(rows);
  const marked = await markedPids(owner, rows);
  if (goesOn) {
    const mine = new Set(marked);
    for (const entry of ledger ? readLedger(ledger) : []) {
      if (entryHolds(entry, rows, true).length === 0) continue;
      for (const row of rows) if (row.pgid === entry.pgid) mine.add(row.pid);
    }
    for (const pid of descendantsOf(rows, [...mine])) mine.add(pid);
    for (const pid of await windowed(rows, mine)) kept.add(pid);
  }
  const ownGroup = rows.find((row) => row.pid === process.pid)?.pgid;
  const pids = new Map<number, string | null>();
  const groups = new Map<number, string | null>();
  const addPid = (pid: number) => {
    if (!pids.has(pid)) pids.set(pid, readProcessIdentity(pid));
  };
  const addGroup = (pgid: number) => {
    if (pgid <= 1 || pgid === ownGroup || kept.has(pgid) || groups.has(pgid)) return;
    if (goesOn && rows.some((row) => row.pgid === pgid && kept.has(row.pid))) {
      // Shared with something that stays: the others one by one.
      for (const row of rows) if (row.pgid === pgid && !kept.has(row.pid)) addPid(row.pid);
      return;
    }
    groups.set(pgid, rows.some((row) => row.pid === pgid) ? readProcessIdentity(pgid) : null);
  };
  for (const pid of marked) {
    if (kept.has(pid)) continue;
    addPid(pid);
    const row = rows.find((candidate) => candidate.pid === pid);
    if (row) addGroup(row.pgid);
  }
  if (ledger) {
    for (const entry of readLedger(ledger)) {
      const holds = entryHolds(entry, rows, true);
      if (holds.length === 0) {
        if (!rows.some((row) => row.pgid === entry.pgid || row.pid === entry.pgid)) forgetEntry(ledger, entry.pgid);
        continue;
      }
      addGroup(entry.pgid);
    }
  }
  for (const row of rows) {
    if (groups.has(row.pgid) && !kept.has(row.pid)) addPid(row.pid);
  }
  for (const pid of descendantsOf(rows, pids.keys())) {
    if (!kept.has(pid)) addPid(pid);
  }
  return { pids, groups };
};


const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException)?.code === "EPERM";
  }
};

const groupAlive = (pgid: number) => {
  try {
    process.kill(-pgid, 0);
    return true;
  } catch {
    return false;
  }
};

const sleep = (ms: number) => Effect.runPromise(Effect.sleep(ms));

const waitGone = async (targets: Targets, ms: number) => {
  const deadline = performance.now() + ms;
  for (;;) {
    const remaining =
      [...targets.pids].some(([pid, identity]) => alive(pid) && readProcessIdentity(pid) === identity) ||
      [...targets.groups.keys()].some(groupAlive);
    if (!remaining) return true;
    if (performance.now() >= deadline) return false;
    await sleep(POLL_MS);
  }
};

const merge = (into: Targets, from: Targets | null) => {
  if (!from) return;
  for (const [pid, identity] of from.pids) if (!into.pids.has(pid)) into.pids.set(pid, identity);
  for (const [pgid, identity] of from.groups) if (!into.groups.has(pgid)) into.groups.set(pgid, identity);
};

const endPosix = async (owner: string, ledger: string | undefined, goesOn = false): Promise<number> => {
  const targets = await collectPosix(owner, ledger, goesOn);
  if (!targets || (targets.pids.size === 0 && targets.groups.size === 0)) return 0;
  const reason = `stopping task ${owner}: a process it started`;
  const all = (name: NodeJS.Signals) => {
    for (const [pgid, identity] of targets.groups) {
      if (identity === null) continue;
      const leader: RecordedProcess = { pid: pgid, identity };
      signalRecordedProcess(leader, name, { reason, group: true });
    }
    for (const [pid, identity] of targets.pids) {
      signalRecordedProcess({ pid, identity }, name, { reason });
    }
  };
  // Frozen first, so nothing forks (and escapes with setsid) between the
  // snapshot and the signal; a second snapshot takes what forked before.
  all("SIGSTOP");
  merge(targets, await collectPosix(owner, ledger, goesOn));
  all("SIGSTOP");
  all("SIGTERM");
  all("SIGCONT");
  if (!(await waitGone(targets, GRACE_MS))) {
    merge(targets, await collectPosix(owner, ledger, goesOn));
    all("SIGKILL");
    await waitGone(targets, KILL_CONFIRM_MS);
  }
  if (ledger) {
    for (const pgid of targets.groups.keys()) if (!groupAlive(pgid)) forgetEntry(ledger, pgid);
  }
  return targets.pids.size;
};

/** What a task's ledger proves is its own, by process id, with when each started. Null when it can't be told. */
const collectWindows = async (ledger: string, goesOn = false): Promise<Map<number, ProcessRow> | null> => {
  const rows = await listWindows();
  if (!rows) return null;
  const kept = protectedPids(rows);
  const roots = new Set<number>();
  const orphans = new Set<number>();
  for (const entry of readLedger(ledger)) {
    const leader = entryHolds(entry, rows, false);
    if (leader.length > 0) {
      roots.add(entry.pgid);
      continue;
    }
    if (rows.some((row) => row.pid === entry.pgid)) continue;
    for (const row of rows) {
      if (row.ppid === entry.pgid && row.startedMs >= entry.startedMs - TIME_SLACK_MS && row.startedMs <= entry.endedMs + TIME_SLACK_MS) {
        orphans.add(row.pid);
      }
    }
    if (!rows.some((row) => row.ppid === entry.pgid)) forgetEntry(ledger, entry.pgid);
  }
  const targets = new Set<number>([...roots, ...orphans, ...descendantsOf(rows, [...roots, ...orphans])]);
  for (const pid of kept) targets.delete(pid);
  if (goesOn) for (const pid of await windowed(rows, targets)) targets.delete(pid);
  return new Map(rows.filter((row) => targets.has(row.pid)).map((row) => [row.pid, row]));
};

/**
 * Windows: ends a process that was running when it was noted, with what it started. One that began later only has its
 * number. Returns whether it still runs.
 */
export const endNotedWindows = async (pid: number, notedAt: number): Promise<boolean> => {
  const holds = (rows: readonly ProcessRow[]) => rows.find((row) => row.pid === pid && row.startedMs <= notedAt);
  const rows = await listWindows();
  if (!rows) return true;
  if (!holds(rows)) return false;
  const pids = new Set([pid, ...descendantsOf(rows, [pid])]);
  await endChosenWindows(new Map(rows.filter((row) => pids.has(row.pid)).map((row) => [row.pid, row])));
  const now = await listWindows();
  return !now || holds(now) !== undefined;
};

const endWindows = async (ledger: string | undefined, goesOn = false): Promise<number> => {
  const chosen = ledger ? await collectWindows(ledger, goesOn) : null;
  return chosen ? await endChosenWindows(chosen) : 0;
};

const endChosenWindows = async (chosen: ReadonlyMap<number, ProcessRow>): Promise<number> => {
  if (chosen.size === 0) return 0;
  // taskkill names a process only by id: kill only those still the process that was chosen (same creation time).
  const now = await listWindows();
  if (!now) return 0;
  const still = now.filter((row) => chosen.get(row.pid)?.startedMs === row.startedMs).map((row) => row.pid);
  await Promise.all(still.map((pid) => run("taskkill", ["/F", "/PID", String(pid)])));
  return still.length;
};

/** The tasks that started something for another account than `here`, by the name of their ledger. */
export const othersTasks = (stellaDataDir: string, here: string): Array<TaskAccount & { ledger: string }> => {
  const root = path.join(path.resolve(stellaDataDir), LEDGER_DIRECTORY);
  try {
    return readdirSync(root).flatMap((name) => {
      const ledger = path.join(root, name);
      const note = taskAccount(ledger);
      return note && note.account !== here ? [{ ...note, ledger }] : [];
    });
  } catch {
    return [];
  }
};

/**
 * Those of them that may still have something running, from one look at all processes (an account has hundreds of
 * tasks). The note of the others goes. Without that look there is no telling, now or later: none.
 */
const othersRunning = async (stellaDataDir: string, here: string): Promise<Array<TaskAccount & { ledger: string }>> => {
  const tasks = othersTasks(stellaDataDir, here);
  if (tasks.length === 0) return [];
  const rows = await (process.platform === "win32" ? listWindows() : listPosix());
  if (!rows) console.warn("[task-processes] what another account's tasks left running can't be looked up here");
  const marked = new Set(ownerEnvironments(rows ?? []).values());
  return tasks.filter(({ ledger }) => {
    const runs =
      rows !== null &&
      (marked.has(path.basename(ledger)) ||
        readLedger(ledger).some((entry) =>
          process.platform === "win32" ? rows.some((row) => row.pid === entry.pgid || row.ppid === entry.pgid) : entryHolds(entry, rows, true).length > 0,
        ));
    if (!runs) rmSync(path.join(ledger, TASK_ACCOUNT_NOTE), { force: true });
    return runs;
  });
};

export type OthersProcess = TaskAccount & { pid: number; command: string; startedAt: number };

/** What those tasks left running on its own (`nohup … &`, a server), without what it started itself in turn. */
export const othersProcesses = async (stellaDataDir: string, here: string): Promise<OthersProcess[]> => {
  const found: OthersProcess[] = [];
  for (const { ledger, account, agentId } of await othersRunning(stellaDataDir, here)) {
    if (process.platform === "win32") {
      const mine = await collectWindows(ledger, true);
      for (const row of mine?.values() ?? []) {
        if (!mine!.has(row.ppid)) found.push({ account, agentId, pid: row.pid, command: row.name ?? "unknown", startedAt: row.startedMs });
      }
      continue;
    }
    const pids = [...((await collectPosix(agentId, ledger, true))?.pids.keys() ?? [])];
    if (pids.length === 0) continue;
    const [rows, commands] = await Promise.all([listPosix(), run("ps", ["-ww", "-o", "pid=", "-o", "command=", "-p", pids.join(",")])]);
    const mine = (rows ?? []).filter((row) => pids.includes(row.pid));
    for (const line of (commands ?? "").split("\n")) {
      const match = /^\s*(\d+) (.*)$/.exec(line);
      const row = match ? mine.find((one) => one.pid === Number(match[1])) : undefined;
      if (row && !pids.includes(row.ppid)) found.push({ account, agentId, pid: row.pid, command: match![2]!.trim().slice(0, 300), startedAt: row.startedMs });
    }
  }
  return found;
};

/** Ends it. The note of whose a task is goes once nothing of it runs any more; returns how many tasks still have some. */
export const endOthersProcesses = async (stellaDataDir: string, here: string): Promise<number> => {
  let left = 0;
  for (const { ledger, agentId } of await othersRunning(stellaDataDir, here)) {
    await endTaskProcesses({ owner: agentId, stellaDataDir, goesOn: true });
    const still = await (process.platform === "win32" ? collectWindows(ledger, true) : collectPosix(agentId, ledger, true).then((targets) => targets?.pids)).catch(() => null);
    if (still?.size === 0) rmSync(path.join(ledger, TASK_ACCOUNT_NOTE), { force: true });
    else left += 1;
  }
  return left;
};

/** `goesOn`: the task itself isn't over, only what it left running. A program with windows of its own stays then. */
export const endTaskProcesses = async (args: { owner: string; stellaDataDir?: string; goesOn?: boolean }): Promise<number> => {
  const ledger = args.stellaDataDir ? taskProcessLedgerDir(args.stellaDataDir, args.owner) : undefined;
  if (ledger && !args.goesOn) {
    try {
      mkdirSync(ledger, { recursive: true });
      writeFileSync(path.join(ledger, TASK_ENDED_MARK), "");
    } catch {}
  }
  try {
    return process.platform === "win32" ? await endWindows(ledger, args.goesOn) : await endPosix(args.owner, ledger, args.goesOn);
  } catch {
    return 0;
  }
};

/**
 * The console host Windows gives every console program started without a window (each claude.exe and code runtime
 * has one for its whole life): part of the program itself, not work it started.
 */
const isConsoleHost = (row: ProcessRow) => row.name === "conhost.exe";

export const hasChildProcesses = async (pid: number): Promise<boolean | null> => {
  try {
    const rows = process.platform === "win32" ? await listWindows() : await listPosix();
    if (rows === null) return null;
    // A process that is gone holds nothing; Windows keeps a dead parent's id on its orphans and reuses ids, so only
    // children started after this process count.
    const self = rows.find((row) => row.pid === pid);
    if (!self) return false;
    return rows.some(
      (row) =>
        row.ppid === pid &&
        row.pid !== pid &&
        !isConsoleHost(row) &&
        !(Number.isFinite(self.startedMs) && Number.isFinite(row.startedMs) && row.startedMs + TIME_SLACK_MS < self.startedMs),
    );
  } catch {
    return null;
  }
};

export const pruneTaskProcessLedgers = async (stellaDataDir: string): Promise<void> => {
  const root = path.join(path.resolve(stellaDataDir), LEDGER_DIRECTORY);
  let owners: string[];
  try {
    owners = readdirSync(root).filter(
      (name) => name !== BASH_HOOK_FILE && name !== CLAUDE_HOOK_FILE && name !== GIT_GUARD_FILE && !name.endsWith(".tmp"),
    );
  } catch {
    return;
  }
  const rows = process.platform === "win32" ? await listWindows() : await listPosix();
  if (!rows) return;
  const live = new Set<number>();
  for (const row of rows) {
    live.add(row.pid);
    live.add(row.pgid);
    live.add(row.ppid);
  }
  for (const owner of owners) {
    const ledger = path.join(root, owner);
    for (const entry of readLedger(ledger)) {
      if (!live.has(entry.pgid)) forgetEntry(ledger, entry.pgid);
    }
    try {
      if (readdirSync(ledger).every((name) => name === TASK_ENDED_MARK || name === TASK_ACCOUNT_NOTE) && Date.now() - statSync(ledger).mtimeMs > EMPTY_LEDGER_KEEP_MS) {
        rmSync(ledger, { recursive: true, force: true });
      }
    } catch {}
  }
};

/**
 * A process a task left running, identified without its arguments: they can hold credentials, private URLs or file
 * names, and this goes into a model's prompt.
 */
export type LeftoverTaskProcess = { pid: number; startedAt: number; program: string };

const programName = (comm: string): string =>
  path.posix
    .basename(comm.trim())
    .replace(/[^\w.+@-]/g, "_")
    .slice(0, 64);

const ownerEnvironments = (rows: readonly ProcessRow[]): Map<number, string> => {
  const owners = new Map<number, string>();
  if (process.platform !== "linux") return owners;
  const prefix = `${TASK_PROCESS_OWNER_ENV}=`;
  for (const row of rows) {
    try {
      const environ = `\0${readFileSync(`/proc/${row.pid}/environ`, "utf8")}`;
      const at = environ.indexOf(`\0${prefix}`);
      if (at < 0) continue;
      const start = at + 1 + prefix.length;
      const end = environ.indexOf("\0", start);
      owners.set(row.pid, environ.slice(start, end < 0 ? undefined : end));
    } catch {}
  }
  return owners;
};

export const leftoverTaskProcesses = async (stellaDataDir: string): Promise<Map<string, LeftoverTaskProcess[]>> => {
  const found = new Map<string, LeftoverTaskProcess[]>();
  if (process.platform === "win32") return found;
  const root = path.join(path.resolve(stellaDataDir), LEDGER_DIRECTORY);
  const [rows, programList] = await Promise.all([listPosix(), run("ps", ["-A", "-o", "pid=", "-o", "comm="])]);
  if (!rows) return found;
  const programs = new Map<number, string>();
  for (const line of (programList ?? "").split("\n")) {
    const match = /^\s*(\d+) (.*)$/.exec(line);
    if (match) programs.set(Number(match[1]), programName(match[2]!));
  }
  const kept = protectedPids(rows);
  const ownGroup = rows.find((row) => row.pid === process.pid)?.pgid;
  const add = (owner: string, row: ProcessRow) => {
    if (kept.has(row.pid) || row.pgid === ownGroup) return;
    const list = found.get(owner) ?? [];
    if (list.some((item) => item.pid === row.pid)) return;
    list.push({ pid: row.pid, startedAt: row.startedMs, program: programs.get(row.pid) || "unknown" });
    found.set(owner, list);
  };
  let owners: string[] = [];
  try {
    owners = readdirSync(root).filter((name) => name !== BASH_HOOK_FILE && name !== CLAUDE_HOOK_FILE && !name.endsWith(".tmp"));
  } catch {}
  for (const owner of owners) {
    for (const entry of readLedger(path.join(root, owner))) {
      for (const row of entryHolds(entry, rows, true)) {
        if (row.pid === entry.pgid) {
          for (const member of rows) if (member.pgid === entry.pgid) add(owner, member);
        } else add(owner, row);
      }
    }
  }
  const ownersHere = new Set(owners);
  for (const [pid, owner] of ownerEnvironments(rows)) {
    const row = ownersHere.has(owner) ? rows.find((candidate) => candidate.pid === pid) : undefined;
    if (row) add(owner, row);
  }
  return found;
};
