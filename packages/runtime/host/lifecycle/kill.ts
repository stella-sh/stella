import { execFile } from "node:child_process";
import * as Effect from "effect/Effect";
import { pollWithDeadline } from "./poll.js";
import {
  readProcessIdentity,
  type RecordedProcess,
  signalRecordedProcess,
} from "@stella/node-shared/shared/process-identity.js";
import { runtimeWorkerEntryVariants } from "../../kernel/shared/runtime-bytecode.js";

const ALIVE_POLL_INTERVAL_MS = 50;
const ALIVE_POLL_RAMP_MS = [5, 10, 20, 50] as const;
const SIGKILL_CONFIRM_BUDGET_MS = 1_000;

export type KillResult = { stopped: boolean; escalatedToSigkill: boolean };

class StillAliveError {
  readonly _tag = "StillAliveError";
}

class ExitConfirmDeadlineError {
  readonly _tag = "ExitConfirmDeadlineError";
}

const pidIsAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

const waitForPidExit = (
  pid: number,
  budgetMs: number,
): Effect.Effect<boolean> =>
  pollWithDeadline({
    timeoutMs: budgetMs,
    intervalMs: ALIVE_POLL_INTERVAL_MS,
    intervalsMs: ALIVE_POLL_RAMP_MS,
    attempt: Effect.suspend(() =>
      pidIsAlive(pid)
        ? Effect.fail(new StillAliveError())
        : Effect.succeed(true),
    ),
    retryWhile: (error) => error instanceof StillAliveError,
    onDeadline: () => new ExitConfirmDeadlineError(),
  }).pipe(Effect.catch(() => Effect.succeed(false)));

const DELIBERATE_STOP_TTL_MS = 60_000;
const deliberateStops = new Map<number, number>();

const noteDeliberateStop = (pid: number): void => {
  const now = Date.now();
  for (const [stale, at] of deliberateStops) {
    if (now - at > DELIBERATE_STOP_TTL_MS) deliberateStops.delete(stale);
  }
  deliberateStops.set(pid, now);
};

export const takeDeliberateStop = (pid: number | undefined): boolean => {
  if (!pid) return false;
  const at = deliberateStops.get(pid);
  deliberateStops.delete(pid);
  return at !== undefined && Date.now() - at <= DELIBERATE_STOP_TTL_MS;
};

export const killWorkerProcess = (
  recorded: RecordedProcess,
  graceMs: number,
  reason: string,
): Effect.Effect<KillResult> =>
  Effect.gen(function* () {
    const pid = recorded.pid;
    const first = signalRecordedProcess(recorded, "SIGTERM", { reason });
    if (first === "gone") return { stopped: true, escalatedToSigkill: false };
    if (first !== "sent") return { stopped: false, escalatedToSigkill: false };
    noteDeliberateStop(pid);
    if (yield* waitForPidExit(pid, graceMs)) {
      return { stopped: true, escalatedToSigkill: false };
    }
    const second = signalRecordedProcess(recorded, "SIGKILL", {
      reason: `${reason}; still running ${graceMs}ms after SIGTERM`,
    });
    if (second === "gone") return { stopped: true, escalatedToSigkill: false };
    if (second !== "sent") return { stopped: true, escalatedToSigkill: false };
    noteDeliberateStop(pid);
    if (yield* waitForPidExit(pid, SIGKILL_CONFIRM_BUDGET_MS)) {
      return { stopped: true, escalatedToSigkill: true };
    }
    return { stopped: false, escalatedToSigkill: true };
  });

export const stopPids = (
  processes: readonly RecordedProcess[],
  reason: string,
  graceMs = 750,
): Effect.Effect<void> =>
  processes.length === 0
    ? Effect.void
    : Effect.forEach(processes, (recorded) => killWorkerProcess(recorded, graceMs, reason), {
        concurrency: "unbounded",
        discard: true,
      });

export const workerCommandTags = (workerEntryPath: string, stellaAppDir: string, listenUrl?: string): string[] => [
  workerEntryPath,
  `--stella-root`,
  stellaAppDir,
  ...(listenUrl ? [listenUrl] : []),
];

/**
 * Workers of this Stella root, whichever entry they were started from: a
 * checkout's worker runs either its TypeScript source or the loader of its
 * bytecode build, and a spawn may pick the other one than the last did.
 */
export const findSameRootWorkerPids = async (
  workerEntryPath: string,
  stellaAppDir: string,
  listenUrl: string,
): Promise<RecordedProcess[]> => {
  const found = await listSameRootWorkerPids(runtimeWorkerEntryVariants(workerEntryPath), stellaAppDir, listenUrl);
  return [...found].map(([pid, entry]) => ({
    pid,
    identity: readProcessIdentity(pid),
    commandIncludes: workerCommandTags(entry, stellaAppDir, listenUrl),
  }));
};

const listWindowsSameRootWorkerPids = async (
  entries: readonly string[],
  stellaAppDir: string,
  listenUrl: string,
): Promise<Map<number, string>> => {
  const powerShellLiteral = (value: string) => `'${value.replace(/'/g, "''")}'`;
  const uniquePathVariants = (value: string) =>
    [value, value.replace(/\//g, "\\"), value.replace(/\\/g, "/")].filter(
      (entry, index, list) => entry && list.indexOf(entry) === index,
    );
  const powerShellArray = (values: readonly string[]) => `@(${values.map(powerShellLiteral).join(",")})`;
  const variants = entries.flatMap((entry, index) => uniquePathVariants(entry).map((variant) => ({ variant, index })));
  const script = [
    "$ErrorActionPreference = 'SilentlyContinue'",
    `$variants = ${powerShellArray(variants.map(({ variant }) => variant))}`,
    `$owners = @(${variants.map(({ index }) => index).join(",")})`,
    `$roots = ${powerShellArray(uniquePathVariants(stellaAppDir))}`,
    `$listen = ${powerShellLiteral(listenUrl)}`,
    `$currentPid = ${process.pid}`,
    "$found = @()",
    // This script's own command line carries every needle below, so PowerShell itself must be skipped.
    "$processes = Get-CimInstance Win32_Process -Filter \"CommandLine LIKE '%--stella-root%' AND ProcessId <> $PID\"",
    "foreach ($proc in $processes) {",
    "  $line = [string]$proc.CommandLine",
    "  if (-not $line -or [int]$proc.ProcessId -eq $currentPid) { continue }",
    "  $owner = -1",
    "  for ($i = 0; $i -lt $variants.Count; $i++) { if ($line.Contains($variants[$i])) { $owner = $owners[$i]; break } }",
    "  if ($owner -lt 0 -or -not $line.Contains($listen)) { continue }",
    "  $rootMatch = $false",
    "  foreach ($root in $roots) { if ($line.Contains($root)) { $rootMatch = $true; break } }",
    "  if ($rootMatch) { $found += ('{0}:{1}' -f $proc.ProcessId, $owner) }",
    "}",
    "$found -join ','",
  ].join("; ");
  const output = await new Promise<string>((resolve) => {
    execFile(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", script],
      { windowsHide: true, timeout: 5_000, maxBuffer: 1024 * 1024 },
      (error, stdout) => {
        resolve(error ? "" : stdout);
      },
    );
  });
  const found = new Map<number, string>();
  for (const pair of output.trim().split(",")) {
    const [pidText, ownerText] = pair.split(":");
    const pid = Number.parseInt(pidText ?? "", 10);
    const entry = entries[Number.parseInt(ownerText ?? "", 10)];
    if (Number.isInteger(pid) && pid > 0 && pid !== process.pid && entry && !found.has(pid)) found.set(pid, entry);
  }
  return found;
};

const listSameRootWorkerPids = async (
  entries: readonly string[],
  stellaAppDir: string,
  listenUrl: string,
): Promise<Map<number, string>> => {
  if (process.platform === "win32") return listWindowsSameRootWorkerPids(entries, stellaAppDir, listenUrl);
  const psOutput = await new Promise<string>((resolve) => {
    execFile("ps", ["-axo", "pid=,args="], (error, stdout) => {
      resolve(error ? "" : stdout);
    });
  });
  const found = new Map<number, string>();
  for (const line of psOutput.split("\n")) {
    const match = line.match(/^\s*(\d+)\s+(.*)$/);
    if (!match) continue;
    const pid = Number.parseInt(match[1] ?? "", 10);
    const args = match[2] ?? "";
    if (
      !Number.isInteger(pid) ||
      pid <= 0 ||
      pid === process.pid ||
      found.has(pid) ||
      !args.includes(listenUrl) ||
      !(args.includes(`--stella-root ${stellaAppDir}`) || args.includes(`--stella-root=${stellaAppDir}`))
    ) {
      continue;
    }
    const entry = entries.find((candidate) => args.includes(candidate));
    if (entry) found.set(pid, entry);
  }
  return found;
};
