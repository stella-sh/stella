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

/**
 * Workers this process signalled to stop, by pid, so the host that spawned one
 * can tell a deliberate stop from a crash: a worker stopped while starting can
 * end with an exit code rather than a signal (always on Windows), and that
 * must not mark its AOT build broken. Kept briefly; pids are reused.
 */
const DELIBERATE_STOP_TTL_MS = 60_000;
const deliberateStops = new Map<number, number>();

const noteDeliberateStop = (pid: number): void => {
  const now = Date.now();
  for (const [stale, at] of deliberateStops) {
    if (now - at > DELIBERATE_STOP_TTL_MS) deliberateStops.delete(stale);
  }
  deliberateStops.set(pid, now);
};

/** Whether this process signalled `pid` to stop just now; answers once per stop. */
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

export const workerCommandTags = (workerEntryPath: string, stellaAppDir: string): string[] => [
  workerEntryPath,
  `--stella-root`,
  stellaAppDir,
];

/**
 * Workers of this Stella root, whichever entry they were started from: a
 * checkout's worker runs either its TypeScript source or the loader of its
 * bytecode build, and a spawn may pick the other one than the last did.
 */
export const findSameRootWorkerPids = async (
  workerEntryPath: string,
  stellaAppDir: string,
): Promise<RecordedProcess[]> => {
  const found = new Map<number, string>();
  for (const entry of runtimeWorkerEntryVariants(workerEntryPath)) {
    for (const pid of await listSameRootWorkerPids(entry, stellaAppDir)) {
      if (!found.has(pid)) found.set(pid, entry);
    }
  }
  return [...found].map(([pid, entry]) => ({
    pid,
    identity: readProcessIdentity(pid),
    commandIncludes: workerCommandTags(entry, stellaAppDir),
  }));
};

const listSameRootWorkerPids = async (
  workerEntryPath: string,
  stellaAppDir: string,
): Promise<number[]> => {
  if (process.platform === "win32") {
    const powerShellLiteral = (value: string) =>
      `'${value.replace(/'/g, "''")}'`;
    const uniquePathVariants = (value: string) =>
      [value, value.replace(/\//g, "\\"), value.replace(/\\/g, "/")].filter(
        (entry, index, list) => entry && list.indexOf(entry) === index,
      );
    const powerShellArray = (values: string[]) =>
      `@(${values.map(powerShellLiteral).join(",")})`;
    const script = [
      "$ErrorActionPreference = 'SilentlyContinue'",
      `$entries = ${powerShellArray(uniquePathVariants(workerEntryPath))}`,
      `$roots = ${powerShellArray(uniquePathVariants(stellaAppDir))}`,
      `$currentPid = ${process.pid}`,
      "$stellaPids = @()",
      "$processes = Get-CimInstance Win32_Process -Filter \"CommandLine LIKE '%--stella-root%'\"",
      "foreach ($proc in $processes) {",
      "  $line = [string]$proc.CommandLine",
      "  if (-not $line -or [int]$proc.ProcessId -eq $currentPid) { continue }",
      "  $entryMatch = $false",
      "  foreach ($entry in $entries) { if ($line.Contains($entry)) { $entryMatch = $true; break } }",
      "  if (-not $entryMatch) { continue }",
      "  $rootMatch = $false",
      "  foreach ($root in $roots) { if ($line.Contains('--stella-root') -and $line.Contains($root)) { $rootMatch = $true; break } }",
      "  if ($rootMatch) { $stellaPids += [int]$proc.ProcessId }",
      "}",
      "$stellaPids | ConvertTo-Json -Compress",
    ].join("; ");
    const output = await new Promise<string>((resolve) => {
      execFile(
        "powershell.exe",
        [
          "-NoProfile",
          "-NonInteractive",
          "-ExecutionPolicy",
          "Bypass",
          "-Command",
          script,
        ],
        { windowsHide: true, timeout: 5_000, maxBuffer: 1024 * 1024 },
        (error, stdout) => {
          resolve(error ? "" : stdout);
        },
      );
    });
    const raw = output.trim();
    if (!raw) return [];
    try {
      const parsed = JSON.parse(raw) as unknown;
      const values = Array.isArray(parsed) ? parsed : [parsed];
      return values
        .map((value) =>
          typeof value === "number"
            ? value
            : typeof value === "string"
              ? Number.parseInt(value, 10)
              : Number.NaN,
        )
        .filter(
          (pid) => Number.isInteger(pid) && pid > 0 && pid !== process.pid,
        );
    } catch {
      return [];
    }
  }
  const psOutput = await new Promise<string>((resolve) => {
    execFile("ps", ["-axo", "pid=,args="], (error, stdout) => {
      resolve(error ? "" : stdout);
    });
  });
  const pids: number[] = [];
  for (const line of psOutput.split("\n")) {
    const match = line.match(/^\s*(\d+)\s+(.*)$/);
    if (!match) continue;
    const pid = Number.parseInt(match[1] ?? "", 10);
    const args = match[2] ?? "";
    if (
      Number.isInteger(pid) &&
      pid > 0 &&
      pid !== process.pid &&
      args.includes(workerEntryPath) &&
      (args.includes(`--stella-root ${stellaAppDir}`) ||
        args.includes(`--stella-root=${stellaAppDir}`))
    ) {
      pids.push(pid);
    }
  }
  return pids;
};
