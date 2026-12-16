import type { ExecutionSession, Process } from "./sandbox-client.js";
import { Effect } from "effect";
import { runToolEffect } from "@stella/runtime/kernel/tools/effect-runtime.js";
import {
  ATTACHED_TOOL_PROTOCOL_VERSION,
  ATTACHED_TOOL_RESPONSE_MAX_BYTES,
  attachedToolExchangePaths,
  attachedToolPathsForDirectory,
  attachedToolResponseMatches,
  decodeAttachedToolFrame,
  encodeAttachedToolFrame,
  parseAttachedToolControlResponse,
  parseAttachedToolResponse,
  type AttachedToolControlRequest,
  type AttachedToolControlResponse,
  type AttachedToolRequest,
  type AttachedToolResponse,
} from "@stella/executor-cloud/attached-tool-protocol";
import { containerBudgetMessage } from "./container-meter.js";
import { SANDBOX_EXECUTOR } from "./sandbox-code.js";
import { BridgeLaneRefusedError, createBridgeLane } from "./bridge-lane.js";
import type { TurnExecutionContext } from "./turn-cancellation.js";
import type { InstanceSize } from "./instance-size.js";

export type AttachBoot = Readonly<{
  coldStartMs: number;
  restoreMs: number;
  dirMs?: number;
  brokerMs?: number;
  inputMs?: number;
  daemonStartMs?: number;
  daemonWaitMs?: number;
  daemonWaitAttempts?: number;
  httpBridge?: boolean;
}>;

class BridgeNotDispatched extends Error {}

export type SandboxAttachment = Readonly<{
  readonly stale: boolean;
  readonly lost: boolean;
  boot(args: {
    sandboxId: string;
    instanceSize: InstanceSize;
    sessionId: string;
    daemonDirectory: string;
  }): Promise<AttachBoot>;
  callTool(args: {
    sandboxId: string;
    request: AttachedToolRequest;
  }): Promise<AttachedToolResponse | "not_dispatched">;
  control(args: {
    sandboxId: string;
    control: "boot_report" | "quiesce" | "code_status";
    turnId: string;
    attemptGeneration: number;
    linkedPaths?: readonly string[];
  }): Promise<AttachedToolControlResponse>;
  release(args: {
    sandboxId: string;
    instanceSize: InstanceSize;
    sessionId: string;
    daemonDirectory: string;
  }): Promise<void>;
  destroy(args: {
    sandboxId: string;
    instanceSize: InstanceSize;
  }): Promise<void>;
}>;

const DAEMON_ARGV = [SANDBOX_EXECUTOR, "--attached-tool-host"] as const;

const CLIENT_ARGV = [SANDBOX_EXECUTOR, "--attached-tool-client"] as const;

const EXECUTOR_ROOT = "/opt/stella";

const READINESS_WINDOW_ATTEMPTS = 12;
const INLINE_RESULT_PREFIX = "STELLA_INLINE_RESULT:";
const INLINE_RESULT_LIMIT_BYTES = 262_144;


const DAEMON_STDERR_EXCERPT_CHARS = 400;

const BRIDGE_PARALLEL_EXCHANGES = 8;
const BRIDGE_QUEUED_EXCHANGES = 64;
const BRIDGE_QUEUE_WAIT_MS = 10 * 60_000;
const BRIDGE_FENCE_WAIT_MS = 60_000;
const BRIDGE_SETTLE_WAIT_MS = 10_000;

const EXCHANGE_RECOVERY_WAITS_MS = [250, 1_000, 2_000, 4_000, 8_000, 15_000, 30_000] as const;

const EXCHANGE_PROBE_TIMEOUT_MS = 15_000;
const EXCHANGE_TIMEOUT_MS = 16 * 60_000; // One command timeout plus bridge overhead.

const OUTCOME_UNKNOWN =
  "The workspace did not return a verified result for that call, so whether it ran is unknown. It was not run again; check its effects before repeating it.";

const DAEMON_TERMINAL_STATUSES: ReadonlySet<string> = new Set([
  "completed",
  "failed",
  "killed",
  "error",
]);

const DAEMON_RPC_DEADLINE_MS = 5_000;
const bounded = async <T>(
  work: Promise<T> | undefined,
  fallback: T,
): Promise<T> => {
  if (!work) return fallback;
  const settled = work.then(
    (value) => value,
    () => fallback,
  );
  return await runToolEffect(
    Effect.raceFirst(
      Effect.tryPromise({ try: () => settled, catch: () => fallback }),
      Effect.sleep(DAEMON_RPC_DEADLINE_MS).pipe(Effect.map(() => fallback)),
    ),
  );
};

const describeDaemon = async (
  daemon: Process | undefined,
  daemonStderrPath: string | undefined,
  session?: ExecutionSession,
  knownStatus?: string,
): Promise<{ status: string; stderr: string }> => {
  if (!daemon) return { status: "unknown", stderr: "" };
  const [status, logs] = await Promise.all([
    knownStatus
      ? Promise.resolve(knownStatus)
      : bounded(daemon.getStatus?.(), "unknown"),
    bounded(daemon.getLogs?.(), null),
  ]);
  let stderr = (logs?.stderr ?? "").replace(/\s+/gu, " ").trim();
  if (!stderr && session && daemonStderrPath) {
    const persisted = await session
      .exec(
        `tail -c ${DAEMON_STDERR_EXCERPT_CHARS} ${quoted([daemonStderrPath])}`,
      )
      .catch(() => null);
    if (persisted?.success) {
      stderr = persisted.stdout.replace(/\s+/gu, " ").trim();
    }
  }
  return { status, stderr: stderr.slice(-DAEMON_STDERR_EXCERPT_CHARS) };
};

export class AttachedToolHostUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AttachedToolHostUnavailableError";
  }
}

export type AttachedToolHostHandoff = Readonly<{
  turnId: string;
  attemptGeneration: number;
  threadId: string;
  turnBroker: Readonly<{ credentialsPath: string }>;
  world: Readonly<{
    origin: string;
    name: string;
    capability: string;
  }>;
}>;

export type PreparedBrokerHandoff =
  | AttachedToolHostHandoff
  | Readonly<{
      handoff: AttachedToolHostHandoff;
      credentialsFile: Readonly<{ path: string; content: string }>;
    }>;

export type AgentSandboxAttachmentDeps = Readonly<{
  context: TurnExecutionContext;
  attachWorld(args: {
    sandboxId: string;
    instanceSize: InstanceSize;
    sessionId: string;
  }): Promise<
    Readonly<{
      session: ExecutionSession;
      coldContainerStartMs: number;
      restoreMs: number;
    }>
  >;
  prepareBrokerHandoff(args?: {
    session?: ExecutionSession;
  }): Promise<PreparedBrokerHandoff>;
  startDaemon: (
    command: string,
    options: Readonly<{ cwd: string; processId: string }>,
  ) => Promise<Process>;
  release(args: {
    sandboxId: string;
    instanceSize: InstanceSize;
    sessionId: string;
    daemonDirectory: string;
  }): Promise<void>;
  destroy(args: {
    sandboxId: string;
    instanceSize: InstanceSize;
  }): Promise<void>;
  emitEvent?: (kind: string, payload: unknown) => void;
}>;

const quoted = (argv: readonly string[]): string =>
  argv
    .map((token) => {
      if (token.includes("\0")) {
        throw new Error("Attached tool argv contains a NUL byte.");
      }
      return `'${token.replace(/'/gu, `'"'"'`)}'`;
    })
    .join(" ");

const readBoundedFrame = async (
  session: ExecutionSession,
  path: string,
): Promise<unknown> => {
  const size = await session.exec(`wc -c < ${quoted([path])}`);
  if (!size.success) {
    throw new AttachedToolHostUnavailableError(
      "The workspace did not return a result for that call.",
    );
  }
  const bytes = Number.parseInt(size.stdout.trim(), 10);
  if (!Number.isSafeInteger(bytes) || bytes < 0) {
    throw new AttachedToolHostUnavailableError(
      "The workspace returned an unreadable result for that call.",
    );
  }
  if (bytes > ATTACHED_TOOL_RESPONSE_MAX_BYTES) {
    throw new AttachedToolHostUnavailableError(
      "That call produced more output than the workspace bridge can carry.",
    );
  }
  const read = await session.readFile(path, { encoding: "base64" });
  return decodeAttachedToolFrame(
    new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(
      Uint8Array.from(atob(read.content), (character) =>
        character.charCodeAt(0),
      ),
    ),
    ATTACHED_TOOL_RESPONSE_MAX_BYTES,
  );
};

const DAEMON_UNREACHABLE =
  /ECONNREFUSED|ENOENT|EPIPE|ECONNRESET|unreachable|socket closed/iu;

export const createAgentSandboxAttachment = (
  deps: AgentSandboxAttachmentDeps,
): SandboxAttachment => {
  let attached: ExecutionSession | undefined;
  let daemon: Process | undefined;
  let daemonDirectory: string | undefined;
  let httpBridge: Readonly<{ port: number; token: string }> | undefined;
  let daemonLossReported = false;
  let daemonLost = false;
  let unverified = false;

  const requireSession = (): ExecutionSession => {
    if (!attached) {
      throw new AttachedToolHostUnavailableError(
        "This turn has no workspace attached.",
      );
    }
    return attached;
  };

  const lane = createBridgeLane({
    parallel: BRIDGE_PARALLEL_EXCHANGES,
    queued: BRIDGE_QUEUED_EXCHANGES,
    waitMs: BRIDGE_QUEUE_WAIT_MS,
  });

  const roundTrip = async (
    frame: AttachedToolRequest | AttachedToolControlRequest,
    options: { timeoutMs?: number } = {},
  ): Promise<unknown> => {
    const session = requireSession();
    if (!daemonDirectory) {
      throw new AttachedToolHostUnavailableError(
        "This turn has no workspace bridge directory.",
      );
    }
    deps.context.assertActive();
    if (httpBridge && session.fetchPort) {
      const response = await session.fetchPort({
        port: httpBridge.port,
        path: "/rpc",
        processId: daemon?.id,
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-stella-attached-token": httpBridge.token,
        },
        body: encodeAttachedToolFrame(frame),
        ...("control" in frame && frame.control === "quiesce" ? { saving: true } : {}),
        timeoutMs: options.timeoutMs ?? EXCHANGE_TIMEOUT_MS,
      });
      if (response.notDispatched) {
        daemonLost = true;
        throw new BridgeNotDispatched("The workspace daemon is gone.");
      }
      if (!response.ok) {
        throw new AttachedToolHostUnavailableError(
          `The workspace HTTP bridge returned ${response.status}.`,
        );
      }
      return decodeAttachedToolFrame(
        response.text.trim(),
        ATTACHED_TOOL_RESPONSE_MAX_BYTES,
      );
    }
    const paths = attachedToolPathsForDirectory(daemonDirectory);
    const exchange = attachedToolExchangePaths(paths, crypto.randomUUID());
    let needsCleanup = true;
    try {
      await session.prepareFiles({
        files: [
          {
            path: exchange.request,
            content: encodeAttachedToolFrame(frame),
            mode: "600",
          },
        ],
      });
      deps.context.assertActive();
      const call = await session.exec(
        quoted([
          ...CLIENT_ARGV,
          "--socket",
          paths.socket,
          "--request",
          exchange.request,
          "--result",
          exchange.result,
          "--unlink-request",
          "--inline-limit",
          String(INLINE_RESULT_LIMIT_BYTES),
        ]),
        {
          cwd: EXECUTOR_ROOT,
          ...("control" in frame && frame.control === "quiesce" ? { saving: true } : {}),
        },
      );
      if (!call.success) {
        throw new AttachedToolHostUnavailableError(
          "The workspace could not run that call.",
        );
      }
      const inlineLine = call.stdout
        .split("\n")
        .find((line) => line.startsWith(INLINE_RESULT_PREFIX));
      if (inlineLine !== undefined) {
        needsCleanup = false;
        return decodeAttachedToolFrame(
          inlineLine.slice(INLINE_RESULT_PREFIX.length),
          ATTACHED_TOOL_RESPONSE_MAX_BYTES,
        );
      }
      return await readBoundedFrame(session, exchange.result);
    } finally {
      if (needsCleanup) {
        await session
          .exec(`rm -f ${quoted([exchange.request, exchange.result])}`)
          .catch(() => undefined);
      }
    }
  };

  const reportDaemonLoss = async (
    response: AttachedToolResponse | AttachedToolControlResponse,
  ): Promise<void> => {
    if (
      daemonLost ||
      response.status !== "failed" ||
      !DAEMON_UNREACHABLE.test(response.error)
    ) {
      return;
    }
    const paths = daemonDirectory
      ? attachedToolPathsForDirectory(daemonDirectory)
      : undefined;
    const status = await bounded(daemon?.getStatus?.(), "unknown");
    const socketGone = paths
      ? await (attached?.exec(`test -S ${quoted([paths.socket])}`) ??
          Promise.resolve({ success: false })).then(
          (probe) => !probe.success,
          () => false,
        )
      : false;
    if (!DAEMON_TERMINAL_STATUSES.has(status) && !socketGone) return;
    daemonLost = true;
    if (daemonLossReported) return;
    daemonLossReported = true;
    const described = await describeDaemon(
      daemon,
      paths?.daemonStderr,
      attached,
      status,
    );
    const inspect = async (command: string): Promise<string> => {
      const result = await attached?.exec(command).catch(() => null);
      return (result?.success ? result.stdout : (result?.stderr ?? ""))
        .replace(/\s+/gu, " ")
        .trim()
        .slice(0, 1_500);
    };
    deps.emitEvent?.("attached_daemon_failed", {
      reason: "The workspace bridge stopped answering",
      status: described.status,
      stderr: described.stderr,
      error: response.error,
      socketDir: await inspect(
        paths
          ? `ls -la --time-style=full-iso ${quoted([paths.directory])}`
          : "true",
      ),
      processes: await inspect("ps -eo pid,ppid,stat,etime,args"),
      memory: await inspect("free -m 2>&1 | head -2"),
      processRecords: await inspect(
        'for f in /tmp/sandbox-processes/*.json; do echo "== $f"; head -c 700 "$f"; echo; done 2>&1 | tail -c 1400',
      ),
      exitCode: String(
        (daemon as { exitCode?: unknown } | undefined)?.exitCode ?? "",
      ),
    });
  };

  const daemonFailure = async (
    daemon: Process | undefined,
    reason: string,
    knownStatus?: string,
  ): Promise<AttachedToolHostUnavailableError> => {
    const described = await describeDaemon(
      daemon,
      daemonDirectory
        ? attachedToolPathsForDirectory(daemonDirectory).daemonStderr
        : undefined,
      attached,
      knownStatus,
    );
    deps.emitEvent?.("attached_daemon_failed", {
      reason,
      status: described.status,
      stderr: described.stderr,
    });
    return new AttachedToolHostUnavailableError(
      described.stderr
        ? `${reason} (${described.status}): ${described.stderr}`
        : `${reason} (${described.status}).`,
    );
  };

  const waitForHttpBridge = async (
    session: ExecutionSession,
    daemon: Process | undefined,
    bridge: { port: number; token: string },
  ): Promise<{ ok: boolean; attempts: number }> => {
    if (!session.fetchPort) return { ok: false, attempts: 0 };
    const deadline = Date.now() + 4_000;
    let delayMs = 5;
    let attempts = 0;
    while (Date.now() < deadline) {
      deps.context.assertActive();
      attempts += 1;
      const probe = await session
        .fetchPort({
          port: bridge.port,
          path: "/healthz",
          headers: { "x-stella-attached-token": bridge.token },
          timeoutMs: 250,
        })
        .catch(() => null);
      if (probe?.ok) return { ok: true, attempts };
      if (attempts % 4 === 0) {
        const status = await bounded(daemon?.getStatus?.(), "running");
        if (DAEMON_TERMINAL_STATUSES.has(status)) {
          throw await daemonFailure(
            daemon,
            "The workspace bridge exited before it could listen",
            status,
          );
        }
      }
      await Effect.runPromise(Effect.sleep(delayMs));
      delayMs = Math.min(40, delayMs * 2);
    }
    return { ok: false, attempts };
  };

  const waitForDaemon = async (
    session: ExecutionSession,
    daemon: Process | undefined,
    socketPath: string,
    processId: string,
  ): Promise<number> => {
    const exitMarker = `/run/stella-processes/${processId}/exit-code`;
    const waitCommand = `i=0; while [ "$i" -lt 250 ]; do [ -S ${quoted([socketPath])} ] && exit 0; [ -e ${quoted([exitMarker])} ] && exit 2; sleep 0.02; i=$((i+1)); done; exit 1`;
    for (let attempt = 0; attempt < READINESS_WINDOW_ATTEMPTS; attempt += 1) {
      deps.context.assertActive();
      const waited = await session.exec(waitCommand, { timeout: 10_000 });
      if (waited.success) return attempt + 1;
      const status = await bounded(daemon?.getStatus?.(), "running");
      if (waited.exitCode === 2 || DAEMON_TERMINAL_STATUSES.has(status)) {
        throw await daemonFailure(
          daemon,
          "The workspace bridge exited before it could listen",
          status,
        );
      }
    }
    throw await daemonFailure(
      daemon,
      "The workspace did not finish starting up",
    );
  };

  const unsettled = (
    running: number,
    error: string,
  ): AttachedToolControlResponse => ({
    version: ATTACHED_TOOL_PROTOCOL_VERSION,
    status: "unsettled",
    running: Math.max(1, running),
    error,
  });

  const quiesce = async (args: {
    turnId: string;
    attemptGeneration: number;
    linkedPaths?: readonly string[];
  }): Promise<AttachedToolControlResponse> => {
    const fenced = await lane.fence(BRIDGE_FENCE_WAIT_MS);
    if (fenced === "busy") {
      deps.emitEvent?.("attached_quiesce_canceling", {
        running: lane.running,
        waitedMs: BRIDGE_FENCE_WAIT_MS,
      });
    }
    let response: AttachedToolControlResponse;
    try {
      response = parseAttachedToolControlResponse(
        await roundTrip({
          version: ATTACHED_TOOL_PROTOCOL_VERSION,
          turnId: args.turnId,
          attemptGeneration: args.attemptGeneration,
          control: "quiesce",
          linkedPaths: args.linkedPaths ?? [],
        }, unverified ? { timeoutMs: EXCHANGE_PROBE_TIMEOUT_MS } : {}),
      );
    } catch (error) {
      if (fenced === "drained") throw error;
      response = unsettled(
        lane.running,
        `The workspace did not confirm that its running calls settled: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    if (
      response.status === "quiesced" &&
      (await lane.fence(BRIDGE_SETTLE_WAIT_MS)) === "busy"
    ) {
      response = unsettled(
        lane.running,
        "Workspace calls were still in flight after the workspace synced back.",
      );
    }
    if (response.status === "failed") {
      deps.emitEvent?.("attached_control_failed", {
        control: "quiesce",
        error: response.error,
      });
    }
    if (response.status === "unsettled") {
      deps.emitEvent?.("attached_quiesce_unsettled", {
        running: response.running,
        error: response.error,
      });
    }
    if (response.status === "quiesced" && response.worldSync) {
      deps.emitEvent?.("world_sync_timing", response.worldSync);
    }
    await reportDaemonLoss(response);
    return response;
  };

  return {
    get stale() { return daemonLost || unverified; },
    get lost() { return daemonLost; },
    boot: async (args): Promise<AttachBoot> => {
      deps.context.assertActive();
      const paths = attachedToolPathsForDirectory(args.daemonDirectory);
      const brokerStarted = performance.now();
      let brokerMs = 0;
      const [world, preparedBroker] = await Promise.all([
        deps.attachWorld(args),
        deps.prepareBrokerHandoff({}).then((value) => {
          brokerMs = Math.round(performance.now() - brokerStarted);
          return value;
        }),
      ]);
      attached = world.session;
      daemonDirectory = args.daemonDirectory;
      deps.context.assertActive();
      const handoff =
        "handoff" in preparedBroker ? preparedBroker.handoff : preparedBroker;
      const credentialsFile =
        "credentialsFile" in preparedBroker
          ? preparedBroker.credentialsFile
          : undefined;
      deps.context.assertActive();
      const inputStarted = performance.now();
      const candidateHttpBridge = world.session.fetchPort
        ? {
            port: 41_000 + Math.floor(Math.random() * 10_000),
            token: `${crypto.randomUUID().replaceAll("-", "")}${crypto.randomUUID().replaceAll("-", "")}`,
          }
        : undefined;
      httpBridge = undefined;
      await world.session.prepareFiles({
        dirs: [{ path: paths.directory, owner: "0:0", mode: "0700" }],
        files: [
          ...(credentialsFile
            ? [{ ...credentialsFile, mode: "600" }]
            : []),
          {
            path: paths.hostInput,
            content: JSON.stringify({
              ...handoff,
              ...(candidateHttpBridge
                ? {
                    httpPort: candidateHttpBridge.port,
                    httpToken: candidateHttpBridge.token,
                  }
                : {}),
            }),
            mode: "600",
          },
        ],
      });
      const dirMs = 0;
      const inputMs = Math.round(performance.now() - inputStarted);
      deps.context.assertActive();
      const daemonStarted = performance.now();
      const daemonCommand = `exec setsid --fork --wait ${quoted([
        ...DAEMON_ARGV,
        "--dir",
        paths.directory,
      ])} 2>>${quoted([paths.daemonStderr])}`;
      const processId = `attached-daemon-${args.sessionId}`.slice(0, 64);
      daemon = await deps.startDaemon(daemonCommand, {
        cwd: EXECUTOR_ROOT,
        processId,
      });
      const daemonStartMs = Math.round(performance.now() - daemonStarted);
      daemonLossReported = false;
      daemonLost = false;
      const waitStarted = performance.now();
      let daemonWaitAttempts = 0;
      if (candidateHttpBridge && world.session.fetchPort) {
        const direct = await waitForHttpBridge(
          world.session,
          daemon,
          candidateHttpBridge,
        );
        daemonWaitAttempts = direct.attempts;
        if (direct.ok) {
          httpBridge = candidateHttpBridge;
        }
      }
      if (!httpBridge) {
        daemonWaitAttempts += await waitForDaemon(
          world.session,
          daemon,
          paths.socket,
          processId,
        );
        if (candidateHttpBridge && world.session.fetchPort) {
          const probe = await world.session
            .fetchPort({
              port: candidateHttpBridge.port,
              path: "/healthz",
              headers: { "x-stella-attached-token": candidateHttpBridge.token },
              timeoutMs: 2_000,
            })
            .catch(() => null);
          if (probe?.ok) {
            httpBridge = candidateHttpBridge;
          }
        }
      }
      const daemonWaitMs = Math.round(performance.now() - waitStarted);
      return {
        coldStartMs: world.coldContainerStartMs,
        restoreMs: world.restoreMs,
        dirMs,
        brokerMs,
        inputMs,
        daemonStartMs,
        daemonWaitMs,
        daemonWaitAttempts,
        httpBridge: Boolean(httpBridge),
      };
    },

    callTool: async (args) => {
      const recoverExchange = async (
        request: AttachedToolRequest,
      ): Promise<AttachedToolResponse | null> => {
        const resumed: AttachedToolRequest = { ...request, resume: true };
        let missedHealthChecks = 0;
        for (const wait of EXCHANGE_RECOVERY_WAITS_MS) {
          if (daemonLost) return null;
          const status = await bounded(daemon?.getStatus(), "unknown");
          if (DAEMON_TERMINAL_STATUSES.has(status)) {
            daemonLost = true;
            return null;
          }
          // A live process can still have a wedged event loop. Probe the
          // authenticated listener before waiting on another long resume RPC.
          if (httpBridge && attached?.fetchPort) {
            const health = await attached.fetchPort({
              port: httpBridge.port,
              processId: daemon?.id,
              path: "/healthz",
              headers: { "x-stella-attached-token": httpBridge.token },
              timeoutMs: 2_000,
            }).catch(() => undefined);
            if (health?.notDispatched) daemonLost = true;
            missedHealthChecks = health?.ok ? 0 : missedHealthChecks + 1;
            if (daemonLost || missedHealthChecks >= 2) return null;
            if (!health?.ok) {
              await deps.context.cancellation.sleep(wait);
              continue;
            }
          }
          await deps.context.cancellation.sleep(wait);
          deps.context.assertActive();
          if (daemonLost) return null;
          try {
            const response = parseAttachedToolResponse(
              await roundTrip(resumed, { timeoutMs: EXCHANGE_PROBE_TIMEOUT_MS }),
            );
            return attachedToolResponseMatches(request, response) ? response : null;
          } catch {
            // Still unreachable; wait longer and ask again.
          }
        }
        return null;
      };
      const { request } = args;
      const failed = (error: string): AttachedToolResponse => ({
        version: ATTACHED_TOOL_PROTOCOL_VERSION,
        status: "failed",
        toolCallId: request.toolCallId,
        fingerprint: request.fingerprint,
        error,
      });
      if (daemonLost || unverified) return "not_dispatched";
      let leave: () => void;
      try {
        leave = await lane.enter();
      } catch (error) {
        if (error instanceof BridgeLaneRefusedError) return failed(error.message);
        throw error;
      }
      try {
        if (daemonLost || unverified) return "not_dispatched";
        let response: AttachedToolResponse;
        try {
          const terminating = request.toolName === "code" && request.params.terminate === true;
          response = parseAttachedToolResponse(
            await roundTrip(request, terminating ? { timeoutMs: EXCHANGE_PROBE_TIMEOUT_MS } : {}),
          );
        } catch (error) {
          deps.context.assertActive();
          if (error instanceof BridgeNotDispatched) {
            deps.emitEvent?.("attached_daemon_replaced", { toolCallId: request.toolCallId });
            return "not_dispatched";
          }
          if (containerBudgetMessage(error)) throw error;
          const recovered = await recoverExchange(request);
          if (recovered) {
            deps.emitEvent?.("attached_exchange_recovered", {
              toolCallId: request.toolCallId,
              status: recovered.status,
              error: error instanceof Error ? error.message : String(error),
            });
            response = recovered;
          } else {
            unverified = true;
            deps.emitEvent?.("attached_exchange_unverified", {
              toolCallId: request.toolCallId,
              error: error instanceof Error ? error.message : String(error),
            });
            return failed(OUTCOME_UNKNOWN);
          }
        }
        if (!attachedToolResponseMatches(request, response)) {
          unverified = true;
          deps.emitEvent?.("attached_exchange_mismatch", {
            toolCallId: request.toolCallId,
            answeredFor: response.toolCallId,
            sameFingerprint: response.fingerprint === request.fingerprint,
          });
          return failed(OUTCOME_UNKNOWN);
        }
        await reportDaemonLoss(response);
        if (daemonLost) {
          throw new AttachedToolHostUnavailableError(
            `The workspace bridge stopped answering: ${response.status === "failed" ? response.error : "unreachable"}`,
          );
        }
        return response;
      } finally {
        leave();
      }
    },

    control: async (args): Promise<AttachedToolControlResponse> => {
      if (args.control === "quiesce") return await quiesce(args);
      const response = parseAttachedToolControlResponse(
        await roundTrip({
          version: ATTACHED_TOOL_PROTOCOL_VERSION,
          turnId: args.turnId,
          attemptGeneration: args.attemptGeneration,
          control: args.control,
        }),
      );
      if (response.status === "failed") {
        deps.emitEvent?.("attached_control_failed", {
          control: args.control,
          error: response.error,
        });
      }
      await reportDaemonLoss(response);
      return response;
    },

    release: async (args): Promise<void> => {
      const status = await bounded(daemon?.getStatus?.(), "completed");
      if (daemon && !DAEMON_TERMINAL_STATUSES.has(status)) {
        await bounded(daemon.kill("SIGKILL"), undefined);
      }
      attached = undefined;
      daemon = undefined;
      daemonDirectory = undefined;
      await deps.release(args);
    },

    destroy: async (args): Promise<void> => {
      attached = undefined;
      daemon = undefined;
      daemonDirectory = undefined;
      await deps.destroy(args);
    },
  };
};
