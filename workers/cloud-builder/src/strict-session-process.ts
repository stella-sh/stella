import type {
  ExecOptions,
  ExecResult,
  ExecutionSession,
  Process,
} from "./sandbox-client.js";
import { Effect } from "effect";
import {
  runToolEffect,
  sleepWithAbortEffect,
} from "@stella/runtime/kernel/tools/effect-runtime.js";

export const CLOUD_MODEL_UID = 42_424;
export const CLOUD_MODEL_GID = 42_424;

const quoteShellArg = (value: string): string => {
  if (value.includes("\0")) {
    throw new Error("Strict session argv contains a NUL byte.");
  }
  return `'${value.replace(/'/g, `'"'"'`)}'`;
};

const strictSessionCommand = (argv: readonly string[]): string => {
  if (argv.length === 0 || !argv[0]) {
    throw new Error("Strict session execution requires a command.");
  }
  return [
    "/usr/bin/setpriv",
    `--reuid=${CLOUD_MODEL_UID}`,
    `--regid=${CLOUD_MODEL_GID}`,
    "--clear-groups",
    "--no-new-privs",
    "--bounding-set=-all",
    "--inh-caps=-all",
    "--ambient-caps=-all",
    "--",
    ...argv.map(quoteShellArg),
  ].join(" ");
};

type StrictExecSession = Pick<ExecutionSession, "exec">;
type CapturedSession = Pick<ExecutionSession, "startProcess"> &
  Partial<Pick<ExecutionSession, "getProcess">>;

export type CapturedSessionAbandonDisposition =
  "session_quiesced" | "compute_released";

export class CapturedSessionAbandonedError extends Error {
  readonly disposition: CapturedSessionAbandonDisposition;
  readonly phase: "start_uncertain" | "process_unsettled";

  constructor(args: {
    cause: unknown;
    disposition: CapturedSessionAbandonDisposition;
    phase: "start_uncertain" | "process_unsettled";
  }) {
    super(
      args.phase === "start_uncertain"
        ? "Captured session process start could not be confirmed."
        : "Captured session process did not reach a terminal state.",
      { cause: args.cause },
    );
    this.name = "CapturedSessionAbandonedError";
    this.disposition = args.disposition;
    this.phase = args.phase;
  }
}

export type CapturedSessionExecOptions = Readonly<{
  onStarted?: () => void | Promise<void>;
  onAbandon?: (input: {
    phase: "start_uncertain" | "process_unsettled";
    processId: string;
  }) =>
    | CapturedSessionAbandonDisposition
    | Promise<CapturedSessionAbandonDisposition>;
  processId?: string;
  signal?: AbortSignal;
  abandonTimeoutMs?: number;
  startTimeoutMs?: number;
  startedTimeoutMs?: number;
  resultTimeoutMs?: number;
  cwd?: string;
  env?: Record<string, string | undefined>;
}>;

const CAPTURE_START_TIMEOUT_MS = 10_000;
const CAPTURE_STARTED_TIMEOUT_MS = 10_000;
const CAPTURE_ABANDON_TIMEOUT_MS = 90_000;
const CAPTURE_RESULT_TIMEOUT_MS = 60_000;
const CAPTURE_STATUS_RPC_TIMEOUT_MS = 10_000;
const UNBOUNDED_STATUS_FAILURES_MAX = 12;

const terminalProcessStatus = (
  status: Process["status"],
): status is "completed" | "failed" | "killed" | "error" =>
  status === "completed" ||
  status === "failed" ||
  status === "killed" ||
  status === "error";

class LocalCaptureDeadlineError extends Error {}

const positiveDuration = (
  value: number | undefined,
  fallback: number,
): number =>
  typeof value === "number" && Number.isFinite(value) && value > 0
    ? value
    : fallback;

const withAbort = <T>(
  operation: () => Promise<T>,
  signal?: AbortSignal,
): Promise<T> =>
  runToolEffect(
    Effect.tryPromise({
      try: (effectSignal) =>
        Promise.resolve().then(() => {
          if (signal?.aborted) {
            throw signal.reason instanceof Error
              ? signal.reason
              : new Error("Captured session process was canceled.");
          }
          effectSignal.throwIfAborted();
          return operation();
        }),
      catch: (error) => error,
    }).pipe(
      Effect.raceFirst(
        Effect.forever(
          sleepWithAbortEffect(60 * 60_000, signal, (activeSignal) =>
            activeSignal.reason instanceof Error
              ? activeSignal.reason
              : new Error("Captured session process was canceled."),
          ),
        ),
      ),
    ),
  );

const withLocalDeadline = <T>(
  operation: () => Promise<T>,
  timeoutMs: number,
  message: string,
  signal?: AbortSignal,
): Promise<T> =>
  runToolEffect(
    Effect.raceFirst(
      Effect.tryPromise({
        try: (effectSignal) =>
          Promise.resolve().then(() => {
            if (signal?.aborted) {
              throw signal.reason instanceof Error
                ? signal.reason
                : new Error("Captured session process was canceled.");
            }
            effectSignal.throwIfAborted();
            return operation();
          }),
        catch: (error) => error,
      }),
      sleepWithAbortEffect(timeoutMs, signal, (activeSignal) =>
        activeSignal.reason instanceof Error
          ? activeSignal.reason
          : new Error("Captured session process was canceled."),
      ).pipe(
        Effect.flatMap(() =>
          Effect.fail(new LocalCaptureDeadlineError(message)),
        ),
      ),
    ),
  );

export const strictSessionExec = (
  session: StrictExecSession,
  argv: readonly string[],
  options?: ExecOptions,
): Promise<ExecResult> =>
  session.exec(strictSessionCommand(argv), options);

const trustedProcessCommand = (argv: readonly string[]): string => {
  if (argv.length === 0 || !argv[0]) {
    throw new Error("Captured process execution requires a command.");
  }
  return argv.map(quoteShellArg).join(" ");
};

export const capturedSessionExec = async (
  session: CapturedSession,
  argv: readonly string[],
  timeoutMs: number | null,
  options: CapturedSessionExecOptions = {},
): Promise<Pick<ExecResult, "success" | "exitCode" | "stdout" | "stderr">> => {
  const startTimeoutMs = positiveDuration(
    options.startTimeoutMs,
    CAPTURE_START_TIMEOUT_MS,
  );
  const resultTimeoutMs = positiveDuration(
    options.resultTimeoutMs,
    CAPTURE_RESULT_TIMEOUT_MS,
  );
  const startedTimeoutMs = positiveDuration(
    options.startedTimeoutMs,
    CAPTURE_STARTED_TIMEOUT_MS,
  );
  const abandonTimeoutMs = positiveDuration(
    options.abandonTimeoutMs,
    CAPTURE_ABANDON_TIMEOUT_MS,
  );
  const commandTimeoutMs =
    timeoutMs === null ? null : positiveDuration(timeoutMs, 1);
  const processId =
    options.processId?.trim() || `stella-captured-${crypto.randomUUID()}`;

  const abandon = async (
    phase: "start_uncertain" | "process_unsettled",
    cause: unknown,
  ): Promise<never> => {
    if (!options.onAbandon) {
      throw new Error("Captured session process could not be safely joined.", {
        cause,
      });
    }
    let disposition: CapturedSessionAbandonDisposition;
    try {
      disposition = await withLocalDeadline(
        async () => await options.onAbandon!({ phase, processId }),
        abandonTimeoutMs,
        "Captured session process teardown exceeded its local deadline.",
      );
    } catch (abandonError) {
      throw new Error(
        "Captured session process could not be safely quiesced.",
        {
          cause: abandonError,
        },
      );
    }
    throw new CapturedSessionAbandonedError({
      cause,
      disposition,
      phase,
    });
  };

  let process: Process;
  try {
    process = await withLocalDeadline(
      () =>
        session.startProcess(trustedProcessCommand(argv), {
          processId,
          ...(commandTimeoutMs === null ? {} : { timeout: commandTimeoutMs }),
          ...(options.cwd ? { cwd: options.cwd } : {}),
          ...(options.env ? { env: options.env } : {}),
        }),
      startTimeoutMs,
      "Captured session process start exceeded its local deadline.",
      options.signal,
    );
  } catch (error) {
    return await abandon("start_uncertain", error);
  }
  if (process.id !== processId) {
    return await abandon(
      "process_unsettled",
      new Error("Captured session process acknowledgement changed identity."),
    );
  }

  try {
    if (options.onStarted) {
      await withLocalDeadline(
        async () => await options.onStarted!(),
        startedTimeoutMs,
        "Captured session process durable admission exceeded its local deadline.",
        options.signal,
      );
    }
  } catch (error) {
    return await abandon("process_unsettled", error);
  }

  type TerminalObservation = {
    exitCode: number;
    process: Process;
  };
  let terminal: TerminalObservation;
  try {
    const statusObservation = session.getProcess
      ? (async (): Promise<TerminalObservation> => {
          const deadlineAt =
            commandTimeoutMs === null
              ? Number.POSITIVE_INFINITY
              : Date.now() + commandTimeoutMs;
          let pollDelayMs = 100;
          let statusFailures = 0;
          while (true) {
            const remainingMs = deadlineAt - Date.now();
            if (remainingMs <= 0) {
              throw new LocalCaptureDeadlineError(
                "Captured session process exceeded its local command deadline.",
              );
            }
            // Cloudflare's process-info RPC can stay pending for the lifetime of a running process.
            let observed: Process | null | undefined;
            try {
              observed = await withLocalDeadline(
                () => session.getProcess!(processId),
                Math.min(CAPTURE_STATUS_RPC_TIMEOUT_MS, remainingMs),
                "Captured session process status did not settle.",
                options.signal,
              );
              statusFailures = 0;
            } catch (error) {
              if (
                commandTimeoutMs !== null ||
                options.signal?.aborted ||
                ++statusFailures >= UNBOUNDED_STATUS_FAILURES_MAX
              ) {
                throw error;
              }
            }
            if (observed && terminalProcessStatus(observed.status)) {
              return {
                process: observed,
                exitCode: Number.isSafeInteger(observed.exitCode)
                  ? observed.exitCode!
                  : observed.status === "completed"
                    ? 0
                    : 1,
              };
            }
            const delayMs = Math.min(pollDelayMs, deadlineAt - Date.now());
            if (delayMs <= 0) continue;
            await runToolEffect(
              sleepWithAbortEffect(delayMs, options.signal, (activeSignal) =>
                activeSignal.reason instanceof Error
                  ? activeSignal.reason
                  : new Error("Captured session process was canceled."),
              ),
            );
            pollDelayMs = Math.min(5_000, Math.ceil(pollDelayMs * 2.5));
          }
        })()
      : Promise.reject(
          new Error("Durable process status observation is unavailable."),
        );
    const exitStreamObservation = process
      .waitForExit(commandTimeoutMs ?? undefined)
      .then<TerminalObservation>((exit) => ({
        process,
        exitCode: exit.exitCode,
      }));
    terminal =
      commandTimeoutMs === null
        ? await withAbort(
            () => Promise.any([statusObservation, exitStreamObservation]),
            options.signal,
          )
        : await withLocalDeadline(
            () => Promise.any([statusObservation, exitStreamObservation]),
            commandTimeoutMs,
            "Captured session process exceeded its local command deadline.",
            options.signal,
          );
  } catch (error) {
    return await abandon("process_unsettled", error);
  }

  const logs = await withLocalDeadline(
    () => terminal.process.getLogs(),
    resultTimeoutMs,
    "Captured session process output exceeded its transfer deadline.",
    options.signal,
  );
  return {
    success: terminal.exitCode === 0,
    exitCode: terminal.exitCode,
    stdout: logs.stdout,
    stderr: logs.stderr,
  };
};
