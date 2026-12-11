import { execFile, execFileSync } from "node:child_process";
import {
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { readProcessParent } from "@stella/node-shared/shared/process-identity";
import {
  captureProcessIdentity,
  pidCommandLine,
  pidIsAlive,
  processIdentityIsLive,
  terminateOwnedProcess,
  type ProcessIdentity,
} from "./process-identity.js";

const execFileAsync = promisify(execFile);

export type OwnedProcessKind = "stella-browser-daemon";

type OwnedProcessRecord = Readonly<{
  version: 1;
  kind: OwnedProcessKind;
  pid: number;
  startedAtMs: number | null;
  executable: string;
  commandFragments: readonly string[];
  owner: ProcessIdentity;
  ownerAppDir: string | null;
  recordedAtMs: number;
}>;

type LegacyBrowserDaemon = Readonly<{
  pid: number;
  executable: string;
  session: string;
}>;

const realHomeDir = () => {
  try {
    return os.userInfo().homedir || os.homedir();
  } catch {
    return os.homedir();
  }
};

const uid = () => (typeof process.getuid === "function" ? process.getuid() : 0);

export const ownedProcessRegistryDir = (): string => {
  const override = process.env.STELLA_OWNED_PROCESS_DIR?.trim();
  if (override) return override;
  if (process.platform === "linux") {
    // Runtime dirs are cleared at logout and boot, like the processes.
    const runtimeDir = process.env.XDG_RUNTIME_DIR?.trim();
    return runtimeDir && path.isAbsolute(runtimeDir)
      ? path.join(runtimeDir, "stella", "owned-processes")
      : path.join("/tmp", `stella-owned-processes-${uid()}`);
  }
  if (process.platform === "darwin") {
    return path.join(
      realHomeDir(),
      "Library",
      "Caches",
      "Stella",
      "owned-processes",
    );
  }
  return path.join(
    process.env.LOCALAPPDATA?.trim() || path.join(realHomeDir(), "AppData", "Local"),
    "Stella",
    "owned-processes",
  );
};

const recordPath = (pid: number) =>
  path.join(ownedProcessRegistryDir(), `${pid}.json`);

let ownIdentity: ProcessIdentity | undefined;
const ownerIdentity = () =>
  (ownIdentity ??= captureProcessIdentity(process.pid));

export const registerOwnedProcess = (
  input: Readonly<{
    kind: OwnedProcessKind;
    pid: number | undefined;
    executable: string;
    commandFragments: readonly string[];
    ownerAppDir?: string;
  }>,
): void => {
  if (!input.pid || process.platform === "win32") return;
  const record: OwnedProcessRecord = {
    version: 1,
    kind: input.kind,
    pid: input.pid,
    startedAtMs: captureProcessIdentity(input.pid).startedAtMs,
    executable: input.executable,
    commandFragments: input.commandFragments,
    owner: ownerIdentity(),
    ownerAppDir: input.ownerAppDir ?? null,
    recordedAtMs: Date.now(),
  };
  try {
    mkdirSync(ownedProcessRegistryDir(), { recursive: true, mode: 0o700 });
    const target = recordPath(input.pid);
    const temp = `${target}.${process.pid}.tmp`;
    writeFileSync(temp, JSON.stringify(record), { mode: 0o600 });
    renameSync(temp, target);
  } catch (error) {
    console.warn(
      "[owned-processes] Could not record helper:",
      error instanceof Error ? error.message : error,
    );
  }
};

export const forgetOwnedProcess = (pid: number | undefined): void => {
  if (!pid) return;
  const record = readRecord(recordPath(pid));
  if (
    record &&
    record.owner.pid === ownerIdentity().pid &&
    record.owner.startedAtMs === ownerIdentity().startedAtMs
  ) {
    rmSync(recordPath(pid), { force: true });
  }
};

const readRecord = (file: string): OwnedProcessRecord | null => {
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as OwnedProcessRecord;
    return parsed?.version === 1 &&
      Number.isInteger(parsed.pid) &&
      parsed.owner &&
      Number.isInteger(parsed.owner.pid) &&
      typeof parsed.executable === "string" &&
      Array.isArray(parsed.commandFragments)
      ? parsed
      : null;
  } catch {
    return null;
  }
};

const stillTheRecordedProcess = (record: OwnedProcessRecord) => {
  if (!processIdentityIsLive({ pid: record.pid, startedAtMs: record.startedAtMs })) {
    return false;
  }
  if (record.startedAtMs === null) return false;
  const command = pidCommandLine(record.pid);
  return Boolean(
    command?.includes(record.executable) &&
      record.commandFragments.every((fragment) => command.includes(fragment)),
  );
};

export type OwnedProcessReapResult = Readonly<{
  reaped: number[];
  keptLive: number[];
  dropped: number[];
}>;

const STALE_TEMP_PATTERN = /^\d+\.json\.(\d+)\.tmp$/;

export const reapOrphanedOwnedProcesses = async (
  graceMs = 2_000,
): Promise<OwnedProcessReapResult> => {
  const reaped: number[] = [];
  const keptLive: number[] = [];
  const dropped: number[] = [];
  if (process.platform === "win32") return { reaped, keptLive, dropped };
  const dir = ownedProcessRegistryDir();
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return { reaped, keptLive, dropped };
  }
  const toReap: Array<{ file: string; record: OwnedProcessRecord }> = [];
  for (const entry of entries) {
    const file = path.join(dir, entry);
    if (!entry.endsWith(".json")) {
      const tmpMatch = STALE_TEMP_PATTERN.exec(entry);
      if (tmpMatch && !pidIsAlive(Number(tmpMatch[1]))) {
        rmSync(file, { force: true });
      }
      continue;
    }
    const record = readRecord(file);
    if (!record) {
      rmSync(file, { force: true });
      continue;
    }
    if (!stillTheRecordedProcess(record)) {
      rmSync(file, { force: true });
      dropped.push(record.pid);
      continue;
    }
    if (processIdentityIsLive(record.owner)) {
      keptLive.push(record.pid);
      continue;
    }
    toReap.push({ file, record });
  }
  if (toReap.length > 0) {
    await Promise.all(
      toReap.map(async ({ file, record }) => {
        const stopped = await terminateOwnedProcess(
          record.pid,
          () => stillTheRecordedProcess(record),
          graceMs,
          "reaping an owned process whose owning Stella is gone",
        );
        if (stopped) {
          reaped.push(record.pid);
          rmSync(file, { force: true });
          console.warn(
            `[owned-processes] Stopped orphaned ${record.kind} ${record.pid} (owner ${record.owner.pid} is gone; app ${record.ownerAppDir ?? "unknown"}).`,
          );
        }
      }),
    );
  }
  return { reaped, keptLive, dropped };
};

const registeredPids = (): Set<number> => {
  try {
    return new Set(
      readdirSync(ownedProcessRegistryDir())
        .filter((entry) => entry.endsWith(".json"))
        .map((entry) => Number.parseInt(entry, 10))
        .filter((pid) => Number.isInteger(pid) && pid > 0),
    );
  } catch {
    return new Set();
  }
};

const LEGACY_DAEMON_PATTERN =
  /(?:^|\s)(\S*\/stella-browser(?:-[a-z0-9-]+)?)\s+service\s+run\s+--session\s+(stella-app-bridge|agent-[0-9a-f]{32})(?:\s|$)/;

/** A Stella app that spawns browser daemons: Electron's main process, or the Rune host (bun running
 *  `packages/desktop-rune/host/` or its compiled `host-bundle`). A daemon under one is that
 *  instance's, whatever registry it wrote to: a test copy or preview with its own runtime dir
 *  can't see another install's registry. */
const STELLA_APP_PARENT_PATTERN = /electron|\/packages\/desktop-rune\/host\/|host-bundle/i;
const SUBREAPER_PARENT_PATTERN = /(^|\/)systemd(\s|$)/;

/** Positive orphan check for a legacy daemon's parent: returns true ONLY when adopted by PID 1,
 *  the parent is confirmed dead, or the parent is positively read as a systemd subreaper (never
 *  when PPID or a live parent's command line is unreadable). */
const isOrphanedParent = (
  ppid: number | null,
  readParentCmd: (pid: number) => string | null,
): boolean => {
  if (ppid === null || !Number.isInteger(ppid) || ppid <= 0) return false;
  if (ppid === 1) return true;
  if (!pidIsAlive(ppid)) return true;
  const parentCommand = readParentCmd(ppid);
  if (parentCommand === null) return false;
  if (STELLA_APP_PARENT_PATTERN.test(parentCommand)) return false;
  return process.platform === "linux" && SUBREAPER_PARENT_PATTERN.test(parentCommand);
};

const parseLegacyDaemonsFromPs = (
  output: string,
  registered: ReadonlySet<number>,
): LegacyBrowserDaemon[] => {
  const rows = output
    .split("\n")
    .map((line) => line.trim().match(/^(\d+)\s+(\d+)\s+(.+)$/))
    .filter((match): match is RegExpMatchArray => Boolean(match))
    .map((match) => ({
      pid: Number(match[1]),
      ppid: Number(match[2]),
      command: match[3]!,
    }));
  const commandByPid = new Map(rows.map((row) => [row.pid, row.command]));
  const found: LegacyBrowserDaemon[] = [];
  for (const row of rows) {
    if (row.pid === process.pid || registered.has(row.pid)) continue;
    const match = LEGACY_DAEMON_PATTERN.exec(row.command);
    if (!match) continue;
    if (!isOrphanedParent(row.ppid, (pid) => commandByPid.get(pid) ?? null)) continue;
    found.push({ pid: row.pid, executable: match[1]!, session: match[2]! });
  }
  return found;
};

/** Fast Linux /proc scan: checks /proc/<pid>/stat comm first and only reads cmdline for stella-browser processes. */
const findLegacyDaemonsLinux = (
  registered: ReadonlySet<number>,
): LegacyBrowserDaemon[] => {
  let entries: string[];
  try {
    entries = readdirSync("/proc");
  } catch {
    return [];
  }
  const found: LegacyBrowserDaemon[] = [];
  for (const name of entries) {
    const first = name.charCodeAt(0);
    if (first < 48 || first > 57) continue;
    const pid = Number(name);
    if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid || registered.has(pid)) {
      continue;
    }
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
      const openParen = stat.indexOf("(");
      const closeParen = stat.lastIndexOf(")");
      if (openParen < 0 || closeParen <= openParen) continue;
      const comm = stat.slice(openParen + 1, closeParen);
      // Linux comm is truncated to 15 chars ("stella-browser" is 14 chars).
      if (!comm.startsWith("stella-browser")) continue;
      const command = pidCommandLine(pid);
      if (!command) continue;
      const match = LEGACY_DAEMON_PATTERN.exec(command);
      if (!match) continue;
      const ppid = Number(stat.slice(closeParen + 2).split(" ")[1]);
      if (!isOrphanedParent(Number.isInteger(ppid) ? ppid : null, pidCommandLine)) continue;
      found.push({ pid, executable: match[1]!, session: match[2]! });
    } catch {
      // Process exited during scan.
    }
  }
  return found;
};

export const findLegacyOrphanedBrowserDaemons = (): LegacyBrowserDaemon[] => {
  if (process.platform === "win32") return [];
  const registered = registeredPids();
  if (process.platform === "linux") {
    return findLegacyDaemonsLinux(registered);
  }
  let output: string;
  try {
    output = execFileSync("ps", ["-axo", "pid=,ppid=,command="], {
      encoding: "utf8",
      maxBuffer: 4 * 1024 * 1024,
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 3_000,
    });
  } catch {
    return [];
  }
  return parseLegacyDaemonsFromPs(output, registered);
};

const PROC_SCAN_BATCH = 64;

/** Non-blocking batched Linux /proc scan for async callers (`reapLegacyOrphanedBrowserDaemons`). */
const findLegacyDaemonsLinuxAsync = async (
  registered: ReadonlySet<number>,
): Promise<LegacyBrowserDaemon[]> => {
  let entries: string[];
  try {
    entries = await readdir("/proc");
  } catch {
    return [];
  }
  const pids: number[] = [];
  for (const name of entries) {
    const first = name.charCodeAt(0);
    if (first < 48 || first > 57) continue;
    const pid = Number(name);
    if (Number.isInteger(pid) && pid > 0 && pid !== process.pid && !registered.has(pid)) {
      pids.push(pid);
    }
  }
  const found: LegacyBrowserDaemon[] = [];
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
      if (!comm.startsWith("stella-browser")) continue;
      const pid = batch[j]!;
      const command = pidCommandLine(pid);
      if (!command) continue;
      const match = LEGACY_DAEMON_PATTERN.exec(command);
      if (!match) continue;
      const ppid = Number(stat.slice(closeParen + 2).split(" ")[1]);
      if (!isOrphanedParent(Number.isInteger(ppid) ? ppid : null, pidCommandLine)) continue;
      found.push({ pid, executable: match[1]!, session: match[2]! });
    }
  }
  return found;
};

const findLegacyOrphanedBrowserDaemonsAsync = async (): Promise<
  LegacyBrowserDaemon[]
> => {
  if (process.platform === "win32") return [];
  const registered = registeredPids();
  if (process.platform === "linux") {
    return findLegacyDaemonsLinuxAsync(registered);
  }
  try {
    const { stdout } = await execFileAsync("ps", ["-axo", "pid=,ppid=,command="], {
      encoding: "utf8",
      maxBuffer: 4 * 1024 * 1024,
      timeout: 3_000,
    });
    return parseLegacyDaemonsFromPs(stdout, registered);
  } catch {
    return [];
  }
};

/** Targeted single-PID ownership check (avoids re-scanning the entire process table before each
 *  signal, and requires positive evidence of orphanhood — never signaling when PPID or a live
 *  parent's command line is unreadable). */
const isStillLegacyOrphanedDaemon = (
  pid: number,
  identity: ProcessIdentity,
): boolean => {
  if (!processIdentityIsLive(identity)) return false;
  if (registeredPids().has(pid)) return false;
  const command = pidCommandLine(pid);
  if (!command || !LEGACY_DAEMON_PATTERN.test(command)) return false;
  const ppid = readProcessParent(pid);
  return isOrphanedParent(ppid, pidCommandLine);
};

export const reapLegacyOrphanedBrowserDaemons = async (
  graceMs = 2_000,
): Promise<number[]> => {
  const daemons = await findLegacyOrphanedBrowserDaemonsAsync();
  if (daemons.length === 0) return [];
  const reaped: number[] = [];
  await Promise.all(
    daemons.map(async (daemon) => {
      const identity = captureProcessIdentity(daemon.pid);
      const stillOrphaned = () =>
        isStillLegacyOrphanedDaemon(daemon.pid, identity);
      if (
        await terminateOwnedProcess(
          daemon.pid,
          stillOrphaned,
          graceMs,
          "reaping a legacy orphaned browser daemon",
        )
      ) {
        reaped.push(daemon.pid);
        console.warn(
          `[owned-processes] Stopped orphaned browser daemon ${daemon.pid} (${daemon.session}, ${daemon.executable}).`,
        );
      }
    }),
  );
  return reaped;
};
