import { createHash, timingSafeEqual } from "node:crypto";
import { createServer as createHttpServer, type Server as HttpServer } from "node:http";
import { connect, createServer, type Server, type Socket } from "node:net";
import { lstat, mkdir, open, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import * as Deferred from "effect/Deferred";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import {
  createAttachedToolHost,
  type AttachedWorkspaceToolHost,
} from "@stella/runtime/kernel/tools/attached-host.js";
import {
  TOOL_RESULT_AUTHORIZED_IMAGES,
  TOOL_RESULT_MEMORY_READ,
  type ToolContext,
  type ToolResult,
} from "@stella/runtime/kernel/tools/types.js";
import type { TurnBrokerInput } from "@stella/contracts/turn-credential-broker";
import {
  ATTACHED_CODE_TOOL_NAME,
  ATTACHED_TOOL_MAX_DELIVERED_FILES,
  ATTACHED_TOOL_MAX_IMAGES,
  ATTACHED_TOOL_PROTOCOL_VERSION,
  ATTACHED_TOOL_REQUEST_MAX_BYTES,
  type AttachedToolPaths,
  AttachedToolProtocolError,
  decodeAttachedToolFrame,
  encodeAttachedToolFrame,
  canonicalAttachedToolName,
  isAttachedToolName,
  isShellCommandToolName,
  parseAttachedToolControlRequest,
  parseAttachedToolRequest,
  type AttachedToolControlResponse,
  type AttachedToolResponse,
  PI_AGENT_TOOL_PATH,
  type PiAgentToolRequest,
  type PiAgentToolResponse,
  type SerializedAgentToolResult,
  type SerializedAuthorizedImage,
} from "./attached-tool-protocol.js";
import { attachCodeKeeper, type CodeKeeperClient } from "./code-keeper-client.js";
import {
  backgroundWakers,
  backgroundWorkOf,
  type AgentToolReply,
  type PostReply,
} from "./code-keeper-protocol.js";
import type { AgentBackgroundWork, CodeWakeAccess } from "./code-wake-protocol.js";
import { cloudGeneralToolNames } from "./cloud-general-tools.js";
import { CODE_AGENT_TOOLS } from "@stella/contracts/worker-code-mode";
import {
  prepareTurnDrive,
  resolveOfficeBinPath,
} from "./cloud-tool-workspace.js";
import { toDriveFile } from "./produced-files.js";
import { writeBackDrive } from "./drive-writeback.js";
import {
  takeTurnBrokerHandoff,
  TurnCredentialBrokerClient,
} from "./turn-credential-broker.js";
import {
  CLOUD_HOST_STATE,
  CLOUD_TOOL_PROCESS_IDENTITY,
} from "./cloud-process-isolation.js";
import { CLOUD_TOOL_HOME } from "@stella/contracts/cloud-tool-home";
import { cloudAgentToolContext } from "./cloud-tool-context.js";
import {
  toolStateDir,
  worldDriveWorkspace,
  WORLD_ROOT,
} from "./workspace-paths.js";
import {
  pullWorldProjection,
  pushWorldProjection,
  notSavedNotice,
  takeWorldSyncTiming,
  worldBaseEstablished,
  worldHoldsView,
} from "./world-sync.js";

export type AttachedToolHostInput = Readonly<{
  turnId: string;
  attemptGeneration: number;
  threadId: string;
  turnBroker: TurnBrokerInput;
  world: Readonly<{
    origin: string;
    name: string;
    capability: string;
  }>;
  httpPort?: number;
  httpToken?: string;
  /**
   * A code-mode worker's run (a Pi conversation's task): its `code` runs in the thread's code keeper, whose background
   * work wakes the thread through `codeWake` when it ends.
   */
  conversationId?: string;
  codeWake?: CodeWakeAccess;
}>;

// How long quiesce waits, after canceling the running tools, for every
// admitted call to settle before it gives up and reports "unsettled".
const QUIESCE_SETTLE_MS = 30_000;

const asError = (error: unknown): Error =>
  error instanceof Error ? error : new Error(String(error));

const boundedText = (value: unknown, max: number): value is string =>
  typeof value === "string" && value.length > 0 && value.length <= max;

export const writeAttachedToolDaemonIdentity = async (
  paths: AttachedToolPaths,
): Promise<void> => {
  const stat = await readFile("/proc/self/stat", "utf8");
  const fields = stat
    .slice(stat.lastIndexOf(")") + 2)
    .trim()
    .split(/\s+/u);
  const pgid = Number(fields[2]);
  if (!Number.isSafeInteger(pgid) || pgid < 2) {
    throw new Error("Attached tool daemon process group is invalid.");
  }
  await writeFile(
    paths.daemonPid,
    `${JSON.stringify({ pid: process.pid, pgid })}\n`,
    { encoding: "utf8", mode: 0o600 },
  );
};

export const removeStaleAttachedToolSocket = async (
  socketPath: string,
): Promise<void> => {
  const disposition = await new Promise<"missing" | "stale" | "live">(
    (resolve, reject) => {
      const probe = connect(socketPath);
      probe.once("connect", () => {
        probe.destroy();
        resolve("live");
      });
      probe.once("error", (error: NodeJS.ErrnoException) => {
        probe.destroy();
        if (error.code === "ENOENT") resolve("missing");
        else if (error.code === "ECONNREFUSED") resolve("stale");
        else reject(error);
      });
    },
  );
  if (disposition === "live") {
    throw new Error("Another attached tool daemon already owns this socket.");
  }
  if (disposition === "stale") await rm(socketPath);
};

export const parseAttachedToolHostInput = (
  value: unknown,
): AttachedToolHostInput => {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Attached tool host input is not an object.");
  }
  const row = value as Record<string, unknown>;
  const broker = row.turnBroker as { credentialsPath?: unknown } | undefined;
  const world = row.world as
    | { origin?: unknown; name?: unknown; capability?: unknown }
    | undefined;
  if (
    !boundedText(row.turnId, 256) ||
    !Number.isSafeInteger(row.attemptGeneration) ||
    Number(row.attemptGeneration) < 1 ||
    !boundedText(row.threadId, 256) ||
    !broker ||
    typeof broker !== "object" ||
    !boundedText(broker.credentialsPath, 4096) ||
    !world ||
    !boundedText(world.origin, 2_048) ||
    typeof world.name !== "string" ||
    !/^[0-9a-f]{64}:[0-9a-f]{64}$/u.test(world.name) ||
    !boundedText(world.capability, 4_096)
  ) {
    throw new Error("Attached tool host input is invalid.");
  }
  const httpPort =
    typeof row.httpPort === "number" &&
    Number.isSafeInteger(row.httpPort) &&
    row.httpPort >= 1024 &&
    row.httpPort <= 65535
      ? row.httpPort
      : undefined;
  const httpToken = boundedText(row.httpToken, 256) ? row.httpToken : undefined;
  const codeWake = row.codeWake as { url?: unknown; capability?: unknown } | undefined;
  const codeMode =
    boundedText(row.conversationId, 256) &&
    Boolean(codeWake) &&
    typeof codeWake === "object" &&
    boundedText(codeWake?.url, 2_048) &&
    boundedText(codeWake?.capability, 4_096);
  return {
    turnId: row.turnId,
    attemptGeneration: Number(row.attemptGeneration),
    threadId: row.threadId,
    turnBroker: row.turnBroker as TurnBrokerInput,
    world: {
      origin: world.origin,
      name: world.name,
      capability: world.capability,
    },
    ...(httpPort !== undefined && httpToken ? { httpPort, httpToken } : {}),
    ...(codeMode
      ? {
          conversationId: row.conversationId as string,
          codeWake: { url: codeWake!.url as string, capability: codeWake!.capability as string },
        }
      : {}),
  };
};

export type CallState =
  | Readonly<{ kind: "running" }>
  | Readonly<{ kind: "done"; result: SerializedAgentToolResult }>
  | Readonly<{ kind: "lost"; error: string }>;

const MODEL_VISIBLE_MAX_CHARS = 30_000;

const resultText = (result: ToolResult): string => {
  const raw =
    typeof result.result === "string"
      ? result.result
      : result.result === undefined
        ? ""
        : JSON.stringify(result.result);
  return raw.length > MODEL_VISIBLE_MAX_CHARS
    ? `${raw.slice(0, 15_000)}\n…[truncated]…\n${raw.slice(-15_000)}`
    : raw;
};

const serializeImages = (
  result: ToolResult,
): readonly SerializedAuthorizedImage[] =>
  (result[TOOL_RESULT_AUTHORIZED_IMAGES] ?? [])
    .slice(0, ATTACHED_TOOL_MAX_IMAGES)
    .map((image) => ({
      data: Buffer.from(image.data).toString("base64"),
      mimeType: image.mimeType,
      sourcePath: image.sourcePath,
    }));

export const serializeToolResult = (
  result: ToolResult,
): SerializedAgentToolResult => ({
  outcome: result.error
    ? { kind: "error", message: result.error.slice(0, 8_000) }
    : { kind: "ok", text: resultText(result) },
  details: result.details ?? null,
  authorizedImages: serializeImages(result),
});


const appendSyncNotices = (
  result: SerializedAgentToolResult,
  notices: readonly string[],
): SerializedAgentToolResult => {
  if (notices.length === 0) return result;
  const notice = notices
    .map((message) => (message.startsWith("NOT SAVED") ? message : `World sync notice: ${message}`))
    .join("\n");
  return {
    ...result,
    outcome:
      result.outcome.kind === "ok"
        ? {
            kind: "ok",
            text: `${result.outcome.text}${result.outcome.text ? "\n\n" : ""}${notice}`,
          }
        : {
            kind: "error",
            // The notice is kept whole; a long error gives way to it.
            message: `${result.outcome.message.slice(0, Math.max(0, 8_000 - notice.length - 2))}\n\n${notice}`,
          },
  };
};

/**
 * Every call a daemon in this container runs, by id and fingerprint: its result outlives the daemon, so a call sent again
 * after the agent's side restarted is answered from here. In /run, so it goes with the container.
 */
const CALL_LEDGER_DIR = "/run/stella-attached-calls";
const CALL_LEDGER_KEEP_MS = 6 * 60 * 60 * 1000;

type CallLedgerEntry =
  | { state: "running"; pid: number }
  | { state: "done"; result: SerializedAgentToolResult }
  | { state: "lost"; error: string };

const processAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
};

const interruptedCall = (toolName: string, why: "stopped" | "replaced"): string =>
  why === "stopped"
    ? `${toolName} was cut off: the workspace process running it stopped before it finished, so it may have partly run. Check its effects before repeating it.`
    : `${toolName} was cut off when Stella's cloud service restarted, and the container it ran in is gone, so it may have partly run. Check its effects before repeating it.`;

const readFrame = (socket: Socket, maxBytes: number): Promise<unknown> =>
  new Promise((resolve, reject) => {
    let buffered = "";
    // A character can be split between chunks: decode across them, never each on its own.
    const decoder = new StringDecoder("utf8");
    const onData = (chunk: Buffer): void => {
      buffered += decoder.write(chunk);
      if (Buffer.byteLength(buffered, "utf8") > maxBytes) {
        cleanup();
        reject(new AttachedToolProtocolError("frame"));
        return;
      }
      const newline = buffered.indexOf("\n");
      if (newline < 0) return;
      const line = buffered.slice(0, newline);
      cleanup();
      try {
        resolve(decodeAttachedToolFrame(line, maxBytes));
      } catch (error) {
        reject(asError(error));
      }
    };
    const onEnd = (): void => {
      cleanup();
      reject(new AttachedToolProtocolError("frame"));
    };
    const cleanup = (): void => {
      socket.off("data", onData);
      socket.off("end", onEnd);
      socket.off("error", onError);
    };
    const onError = (error: Error): void => {
      cleanup();
      reject(error);
    };
    socket.on("data", onData);
    socket.on("end", onEnd);
    socket.on("error", onError);
  });

const writeFrame = (socket: Socket, frame: unknown): Promise<void> =>
  new Promise((resolve, reject) => {
    socket.write(`${encodeAttachedToolFrame(frame)}\n`, (error) => {
      if (error) reject(error);
      else resolve();
    });
  });

export type AttachedToolHostReport = Readonly<{
  bootNotices: readonly string[];
  deliveredFiles: readonly string[];
}>;

export type AttachedToolDispatcher = Readonly<{
  answer(
    frame: unknown,
  ): Promise<AttachedToolResponse | AttachedToolControlResponse>;
}>;

/** Whether quiesce still admits work; a call checks it again right before its tool runs. */
export type AttachedToolAdmission = Readonly<{ open(): boolean }>;

const CLOSING =
  "This agent's workspace is closing, so that call did not run.";

/**
 * Answers tool calls and controls for one attached turn. Quiesce closes
 * admission, cancels what is running, and waits (bounded) for every admitted
 * call to settle, including its own world push, before `reconcile` syncs the
 * workspace back. When calls are still unsettled at the bound it answers
 * "unsettled" and syncs nothing, so a clean quiesce always means no admitted
 * call can still change the workspace.
 */
export const createAttachedToolDispatcher = (args: {
  identity: Readonly<{ turnId: string; attemptGeneration: number }>;
  bootNotices: readonly string[] | (() => Promise<readonly string[]>);
  calls: Map<string, CallState>;
  execute: (
    key: string,
    toolCallId: string,
    toolName: string,
    params: Record<string, unknown>,
    admission: AttachedToolAdmission,
  ) => Promise<SerializedAgentToolResult>;
  cancel: () => Promise<void>;
  reconcile: (
    linkedPaths: readonly string[],
  ) => Promise<AttachedToolHostReport>;
  settleMs: number;
  /**
   * A code-mode worker's code keeper: its wakers for the run's end, and, once the run's calls have settled, detaching
   * it, which says what background work carries on (and so holds the container).
   */
  codeKeeper?: Readonly<{
    wakers(): Promise<readonly string[]>;
    detach(): Promise<AgentBackgroundWork | undefined>;
  }>;
}): AttachedToolDispatcher => {
  let closing = false;
  const admission: AttachedToolAdmission = { open: () => !closing };
  const admitted = new Set<Promise<unknown>>();
  let quiescing:
    | Promise<
        | Readonly<{
            settled: true;
            report: AttachedToolHostReport;
            background: AgentBackgroundWork | undefined;
          }>
        | Readonly<{ settled: false; running: number }>
      >
    | undefined;

  const settle = async (): Promise<number> => {
    if (admitted.size > 0) {
      await Effect.runPromise(
        Effect.raceFirst(
          Effect.promise(() => Promise.allSettled([...admitted])),
          Effect.sleep(args.settleMs),
        ),
      );
    }
    return admitted.size;
  };

  const ledgerPath = (key: string): string =>
    path.join(CALL_LEDGER_DIR, `${createHash("sha256").update(key).digest("hex")}.json`);
  const writeLedger = async (key: string, entry: CallLedgerEntry): Promise<void> => {
    const target = ledgerPath(key);
    const temporary = `${target}.${process.pid}.tmp`;
    await mkdir(CALL_LEDGER_DIR, { recursive: true, mode: 0o700 });
    await writeFile(temporary, JSON.stringify(entry), { mode: 0o600 });
    await rename(temporary, target);
  };
  // A record matters only until the agent's side could ask again after a restart; older ones go.
  void (async () => {
    const cutoff = Date.now() - CALL_LEDGER_KEEP_MS;
    for (const name of await readdir(CALL_LEDGER_DIR).catch(() => [] as string[])) {
      const file = path.join(CALL_LEDGER_DIR, name);
      const info = await lstat(file).catch(() => null);
      if (info && info.mtimeMs < cutoff) await rm(file, { force: true }).catch(() => undefined);
    }
  })();
  // Only a missing record reads as "never ran"; a record that can't be read is an error, never permission to run again.
  const readLedger = async (key: string): Promise<CallLedgerEntry | null> => {
    let text: string;
    try {
      text = await readFile(ledgerPath(key), "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
    return JSON.parse(text) as CallLedgerEntry;
  };
  // The claim to run a call: an exclusive create, so of two deliveries of one call only one runs it.
  const claimLedger = async (key: string): Promise<boolean> => {
    await mkdir(CALL_LEDGER_DIR, { recursive: true, mode: 0o700 });
    try {
      const file = await open(ledgerPath(key), "wx", 0o600);
      try {
        await file.writeFile(JSON.stringify({ state: "running", pid: process.pid } satisfies CallLedgerEntry));
      } finally {
        await file.close();
      }
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
      throw error;
    }
  };
  const answerLedgered = (
    ledgered: CallLedgerEntry,
    toolName: string,
  ): { status: "completed"; result: SerializedAgentToolResult } | { status: "failed"; error: string } | { status: "pending" } => {
    if (ledgered.state === "done") return { status: "completed", result: ledgered.result };
    if (ledgered.state === "lost") return { status: "failed", error: ledgered.error };
    return processAlive(ledgered.pid) ? { status: "pending" } : { status: "failed", error: interruptedCall(toolName, "stopped") };
  };

  const belongsToTurn = (request: {
    turnId: string;
    attemptGeneration: number;
  }): boolean =>
    request.turnId === args.identity.turnId &&
    request.attemptGeneration === args.identity.attemptGeneration;

  const answerTool = async (frame: unknown): Promise<AttachedToolResponse> => {
    const request = parseAttachedToolRequest(frame);
    const envelope = {
      version: ATTACHED_TOOL_PROTOCOL_VERSION,
      toolCallId: request.toolCallId,
      fingerprint: request.fingerprint,
    } as const;
    if (!belongsToTurn(request) || !isAttachedToolName(request.toolName)) {
      return {
        ...envelope,
        status: "failed",
        error: "This request does not belong to the attached turn.",
      };
    }
    // The turn is part of the key, so a later run that reuses a call id never gets an earlier run's answer.
    const key = `${request.turnId}:${request.toolCallId}:${request.fingerprint}`;
    const known = args.calls.get(key);
    if (known?.kind === "done") {
      return { ...envelope, status: "completed", result: known.result };
    }
    if (known?.kind === "running") return { ...envelope, status: "pending" };
    if (known?.kind === "lost") {
      return { ...envelope, status: "failed", error: known.error };
    }
    if (!known) {
      // Another daemon in this container (an earlier attempt of this turn, before the agent's side restarted) may
      // have run it: its record answers, and a call is never run twice.
      const ledgered = await readLedger(key);
      if (ledgered) return { ...envelope, ...answerLedgered(ledgered, request.toolName) };
      if (request.resume) {
        return { ...envelope, status: "failed", error: interruptedCall(request.toolName, "replaced") };
      }
    }
    if (closing) return { ...envelope, status: "failed", error: CLOSING };
    if (!known && !(await claimLedger(key))) {
      // Another delivery of this call claimed it first: answer from its record.
      const ledgered = await readLedger(key);
      if (!ledgered) throw new Error("A claimed call's record disappeared.");
      return { ...envelope, ...answerLedgered(ledgered, request.toolName) };
    }
    if (args.calls.has(key)) {
      const again = args.calls.get(key)!;
      if (again.kind === "done") return { ...envelope, status: "completed", result: again.result };
      if (again.kind === "lost") return { ...envelope, status: "failed", error: again.error };
      return { ...envelope, status: "pending" };
    }
    const run = args.execute(
      key,
      request.toolCallId,
      request.toolName,
      { ...request.params },
      admission,
    );
    // The outcome is on record before it is answered, so a delivery after a restart always finds it.
    const recorded = run.then(
      (result) => writeLedger(key, { state: "done", result }),
      (error: unknown) => writeLedger(key, { state: "lost", error: asError(error).message.slice(0, 8_000) }),
    );
    const tracked = run.then(
      () => undefined,
      () => undefined,
    );
    admitted.add(tracked);
    void tracked.then(() => admitted.delete(tracked));
    try {
      const result = await run;
      // A record that couldn't be written loses only the answer to a later redelivery, never this one.
      await recorded.catch(() => undefined);
      return {
        ...envelope,
        status: "completed",
        result,
      };
    } catch (error) {
      await recorded.catch(() => undefined);
      return {
        ...envelope,
        status: "failed",
        error: asError(error).message.slice(0, 8_000),
      };
    }
  };

  const answerControl = async (
    frame: unknown,
  ): Promise<AttachedToolControlResponse> => {
    const request = parseAttachedToolControlRequest(frame);
    if (!belongsToTurn(request)) {
      return {
        version: ATTACHED_TOOL_PROTOCOL_VERSION,
        status: "failed",
        error: "This request does not belong to the attached turn.",
      };
    }
    if (request.control === "code_status") {
      return {
        version: ATTACHED_TOOL_PROTOCOL_VERSION,
        status: "code_status",
        wakers: args.codeKeeper ? await args.codeKeeper.wakers() : [],
      };
    }
    if (request.control === "boot_report") {
      return {
        version: ATTACHED_TOOL_PROTOCOL_VERSION,
        status: "boot_report",
        notices:
          typeof args.bootNotices === "function"
            ? await args.bootNotices()
            : args.bootNotices,
      };
    }
    closing = true;
    const outcome = await (quiescing ??= (async () => {
      await args.cancel().catch((error: unknown) => {
        console.error(`quiesce cancel failed: ${asError(error).message}`);
      });
      const running = await settle();
      if (running > 0) return { settled: false, running } as const;
      // The keeper's background work carries on past this run; what it writes later syncs with a later run.
      const background = await args.codeKeeper?.detach().catch((error: unknown) => {
        console.error(`code keeper detach failed: ${asError(error).message}`);
        return undefined;
      });
      return {
        settled: true,
        report: await args.reconcile(request.linkedPaths),
        background,
      } as const;
    })());
    if (!outcome.settled) {
      return {
        version: ATTACHED_TOOL_PROTOCOL_VERSION,
        status: "unsettled",
        running: outcome.running,
        error: `${outcome.running} workspace call${outcome.running === 1 ? " was" : "s were"} still running after being stopped, so this workspace was not synced back.`,
      };
    }
    return {
      version: ATTACHED_TOOL_PROTOCOL_VERSION,
      status: "quiesced",
      deliveredFiles: outcome.report.deliveredFiles,
      worldSync: takeWorldSyncTiming(),
      ...(outcome.background ? { background: outcome.background } : {}),
    };
  };

  return {
    answer: async (frame) =>
      Boolean(frame) &&
      typeof frame === "object" &&
      "control" in (frame as Record<string, unknown>)
        ? await answerControl(frame)
        : await answerTool(frame),
  };
};

export const runAttachedToolHost = (
  input: AttachedToolHostInput,
  paths: AttachedToolPaths,
): Effect.Effect<AttachedToolHostReport, Error> =>
  Effect.scoped(
    Effect.gen(function* () {
      const broker = yield* Effect.acquireRelease(
        Effect.tryPromise({
          try: async () =>
            new TurnCredentialBrokerClient(
              await takeTurnBrokerHandoff(input.turnBroker),
            ),
          catch: asError,
        }),
        (client) => Effect.sync(() => client.close()),
      );
      const postJson = async (
        route: string,
        body: unknown,
      ): Promise<Response> => await broker.postJson(route, body);

      const workspaceRoot = WORLD_ROOT;
      const workspaceStateDir = toolStateDir(workspaceRoot);

      // A code-mode worker's `code` runs in its thread's code keeper, which outlives this run: cells that yield become
      // background jobs that wake the thread when they end. The keeper's agent tools and the conversation's own
      // tools run in the conversation, reached through the turn broker.
      const codeMode = input.conversationId !== undefined && input.codeWake !== undefined;
      const conversationTool = async (
        request: PiAgentToolRequest,
      ): Promise<PiAgentToolResponse> => {
        const response = await postJson(PI_AGENT_TOOL_PATH, request);
        const body = (await response
          .json()
          .catch(() => null)) as PiAgentToolResponse | null;
        if (!body || typeof body.ok !== "boolean") {
          throw new Error(
            `Your conversation didn't answer (${response.status}).`,
          );
        }
        return body;
      };
      type OpenKeeper = { client: CodeKeeperClient; allowedToolNames: string[] };
      let keeper: Promise<OpenKeeper> | undefined;
      let keeperOpened: OpenKeeper | undefined;
      const openKeeper = (): Promise<OpenKeeper> =>
        (keeper ??= (async () => {
          const listed = await conversationTool({
            turnId: input.turnId,
            op: "list",
          }).catch((error: unknown) => {
            console.error(
              `conversation tools unlisted: ${asError(error).message}`,
            );
            return null;
          });
          const remoteTools =
            listed?.ok && "tools" in listed ? [...listed.tools] : [];
          const client = await attachCodeKeeper({
            threadId: input.threadId,
            conversationId: input.conversationId!,
            turnId: input.turnId,
            ...(input.codeWake ? { wake: input.codeWake } : {}),
            remoteTools: remoteTools.map((tool) => ({ ...tool })),
            answer: async (rpc) => {
              if (rpc.op === "post") {
                const response = await postJson(rpc.route, rpc.body);
                return {
                  status: response.status,
                  text: await response.text(),
                } satisfies PostReply;
              }
              const replied = await conversationTool({
                turnId: input.turnId,
                op: "call",
                kind: rpc.op === "agent-tool" ? "agent" : "remote",
                callId: rpc.callId,
                name: rpc.name,
                args: rpc.args,
              });
              if (!replied.ok) {
                return { text: replied.error, isError: true } satisfies AgentToolReply;
              }
              return "text" in replied
                ? ({ text: replied.text, isError: replied.isError } satisfies AgentToolReply)
                : ({ text: `${rpc.name} gave no answer.`, isError: true } satisfies AgentToolReply);
            },
          });
          keeperOpened = {
            client,
            allowedToolNames: [
              ...new Set([
                ...cloudGeneralToolNames(),
                ...CODE_AGENT_TOOLS,
                ...remoteTools.map((tool) => tool.name),
              ]),
            ],
          };
          return keeperOpened;
        })().catch((error: unknown) => {
          keeper = undefined;
          throw asError(error);
        }));
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => keeperOpened?.client.close()),
      );
      // Attached at once, so a fresh keeper reports background work a restart stopped without waiting for a call.
      if (codeMode) void openKeeper().catch(() => undefined);
      const keeperCalls = new Set<Fiber.Fiber<ToolResult, Error>>();
      const driveWorkspace = worldDriveWorkspace(workspaceRoot);
      let bootNoticesDelivered = false;
      const driveReady = (async () => {
        const prepared = await prepareTurnDrive({
          turnId: input.turnId,
          workspaceRoot,
          workspaceStateDir,
          toolHome: CLOUD_TOOL_HOME,
          post: postJson,
        });
        return {
          turnDrive: prepared,
          bootNotices: prepared.notice ? [prepared.notice] : ([] as string[]),
        };
      })();
      driveReady.catch(() => undefined);
      // The whole-Drive view answers through this turn until it ends.
      yield* Effect.addFinalizer(() =>
        Effect.promise(async () => {
          (await driveReady.catch(() => null))?.turnDrive.view.link.close();
        }),
      );

      const takeBootNotices = async (): Promise<readonly string[]> => {
        const { bootNotices } = await driveReady;
        if (bootNoticesDelivered) return [];
        bootNoticesDelivered = true;
        return bootNotices;
      };

      const officeBinPath = resolveOfficeBinPath();
      const toolHost: AttachedWorkspaceToolHost = yield* Effect.acquireRelease(
        Effect.sync(() =>
          createAttachedToolHost({
            stellaAppDir: workspaceRoot,
            stellaDataDir: CLOUD_HOST_STATE,
            enableShellShims: false,
            shellsEndWithTurn: true,
            ...(officeBinPath ? { stellaOfficeBinPath: officeBinPath } : {}),
          }),
        ),
        (host) =>
          Effect.tryPromise({
            try: () => host.shutdown(),
            catch: asError,
          }).pipe(Effect.orDie),
      );

      // Start initial world pull alongside drive hydration so the world-tree
      // helper and initial revision check are already done before the first
      // workspace tool call arrives.
      let initialWorldPull: Promise<string | null> | undefined =
        pullWorldProjection({
          root: workspaceRoot,
          access: input.world,
        }).then(
          () => null,
          (error: unknown) => {
            const message = asError(error).message;
            console.error(`world pull failed: ${message}`);
            return `pull failed: ${message}`;
          },
        );
      void initialWorldPull.catch(() => undefined);

      const context: ToolContext = cloudAgentToolContext({
        threadId: input.threadId,
        workspaceRoot,
        workspaceStateDir,
        toolHome: CLOUD_TOOL_HOME,
      });

      const calls = new Map<string, CallState>();

      const runCode = async (
        toolCallId: string,
        params: Record<string, unknown>,
      ): Promise<ToolResult> => {
        if (!codeMode) {
          return { error: "code runs only for a task's workspace." };
        }
        const { client, allowedToolNames } = await openKeeper();
        // Quiesce interrupts it, which aborts the keeper's call (the cell carries on as a background job).
        const fiber = Effect.runFork(
          Effect.tryPromise({
            try: (signal) =>
              client.call(
                toolCallId,
                ATTACHED_CODE_TOOL_NAME,
                params,
                { ...context, allowedToolNames, requestId: toolCallId },
                signal,
              ),
            catch: asError,
          }),
        );
        keeperCalls.add(fiber);
        try {
          const exit = await Effect.runPromise(Fiber.await(fiber));
          if (Exit.isSuccess(exit)) return exit.value;
          return {
            error: Cause.hasInterrupts(exit.cause)
              ? "This agent's workspace is closing, so that code call stopped."
              : asError(Cause.squash(exit.cause)).message,
          };
        } finally {
          keeperCalls.delete(fiber);
        }
      };

      const execute = async (
        key: string,
        toolCallId: string,
        toolName: string,
        params: Record<string, unknown>,
        admission: AttachedToolAdmission,
      ): Promise<SerializedAgentToolResult> => {
        calls.set(key, { kind: "running" });
        const syncAtBoundary =
          toolName === ATTACHED_CODE_TOOL_NAME ||
          isShellCommandToolName(toolName) ||
          toolName === "write_stdin" ||
          toolName === "Read" ||
          toolName === "Write" ||
          toolName === "Edit" ||
          toolName === "Grep" ||
          toolName === "apply_patch";
        const syncNotices: string[] = [];
        if (syncAtBoundary) {
          const pendingPull = initialWorldPull;
          initialWorldPull = undefined;
          const pullPromise = pendingPull
            ? pendingPull.then((notice) => {
                if (notice) syncNotices.push(notice);
              })
            : pullWorldProjection({
                root: workspaceRoot,
                access: input.world,
              }).catch((error) => {
                const message = asError(error).message;
                console.error(`world pull failed: ${message}`);
                syncNotices.push(`pull failed: ${message}`);
              });
          await Promise.all([driveReady, pullPromise]);
          if (
            !(await worldBaseEstablished(workspaceRoot)) ||
            !(await worldHoldsView(workspaceRoot, input.world.capability))
          ) {
            const error = new Error(
              `The workspace could not sync with the world, so ${toolName} did not run. ${syncNotices.join(" ")}`.trim(),
            );
            calls.set(key, { kind: "lost", error: error.message });
            throw error;
          }
        } else {
          await driveReady;
        }
        // Quiesce may have closed and canceled the running tools while this
        // call was still pulling; starting it now would outlive the sync.
        if (!admission.open()) {
          const error = new Error(
            `This agent's workspace is closing, so ${toolName} did not run.`,
          );
          calls.set(key, { kind: "lost", error: error.message });
          throw error;
        }
        let result: ToolResult;
        try {
          result =
            toolName === ATTACHED_CODE_TOOL_NAME
              ? await runCode(toolCallId, params)
              : await toolHost.executeTool(
                  canonicalAttachedToolName(toolName),
                  params,
                  {
                    ...context,
                    requestId: toolCallId,
                  },
                );
        } catch (error) {
          let notice = "";
          if (syncAtBoundary) {
            await pushWorldProjection({
              root: workspaceRoot,
              access: input.world,
            }).then(
              (pushed) => {
                if (pushed.notSaved?.length) notice = notSavedNotice(pushed.notSaved);
              },
              (failure) => {
                const message = asError(failure).message;
                console.error(`world push failed: ${message}`);
                notice = `NOT SAVED: your workspace changes since the last save could not be saved (${message}). They exist only in this sandbox until a later save succeeds.`;
              },
            );
          }
          const thrown = notice ? new Error(`${asError(error).message}\n\n${notice}`) : asError(error);
          calls.set(key, { kind: "lost", error: thrown.message });
          throw thrown;
        }
        if (syncAtBoundary) {
          await pushWorldProjection({
            root: workspaceRoot,
            access: input.world,
          }).then(
            (pushed) => {
              if (pushed.notSaved?.length) syncNotices.push(notSavedNotice(pushed.notSaved));
            },
            (error) => {
              const message = asError(error).message;
              console.error(`world push failed: ${message}`);
              syncNotices.push(
                `NOT SAVED: your workspace changes since the last save could not be saved (${message}). They exist only in this sandbox until a later save succeeds.`,
              );
            },
          );
        }
        const pendingNotices =
          !result.error && !bootNoticesDelivered ? await takeBootNotices() : [];
        const serialized = appendSyncNotices(serializeToolResult(result), [
          ...pendingNotices,
          ...syncNotices,
        ]);
        if (serialized.outcome.kind === "ok") {
          result[TOOL_RESULT_MEMORY_READ]?.(serialized.outcome.text);
        }
        calls.set(key, { kind: "done", result: serialized });
        return serialized;
      };

      const reconcile = async (
        linkedPaths: readonly string[],
      ): Promise<AttachedToolHostReport> => {
        await pullWorldProjection({
          root: workspaceRoot,
          access: input.world,
        }).catch((error) => {
          console.error(`world pull failed: ${asError(error).message}`);
        });
        const worldPushError = await pushWorldProjection({
          root: workspaceRoot,
          access: input.world,
        }).then(
          (pushed) => {
            // The task has answered by now; the same notice reaches it on its next call in this workspace.
            if (pushed.notSaved?.length) {
              console.error(JSON.stringify({ event: "world_files_not_saved", paths: pushed.notSaved.slice(0, 20) }));
            }
            return null;
          },
          (error: unknown) => asError(error),
        );
        const report = await deliverDrive(linkedPaths);
        if (worldPushError) throw worldPushError;
        return report;
      };

      const deliverDrive = async (
        linkedPaths: readonly string[],
      ): Promise<AttachedToolHostReport> => {
        const { turnDrive, bootNotices } = await driveReady;
        const writeBack = await writeBackDrive({
          turnId: input.turnId,
          view: turnDrive.view,
          identity: { ...CLOUD_TOOL_PROCESS_IDENTITY, home: workspaceRoot },
          linked: linkedPaths,
          post: postJson,
        }).catch((error) => {
          console.error(`drive write-back failed: ${asError(error).message}`);
          return null;
        });
        const notice = writeBack
          ? writeBack.notice.trim()
          : "Saving this turn's drive changes failed, so they are only in this sandbox.";
        if (notice) {
          await postJson("/api/cloud/events", {
            turnId: input.turnId,
            attemptGeneration: input.attemptGeneration,
            sessionId: input.threadId,
            seq: "auto",
            kind: "progress",
            payload: { message: notice },
          }).catch((error) => {
            console.error(`event progress failed: ${asError(error).message}`);
          });
        }
        const delivered = writeBack?.files ?? [];
        if (delivered.length === 0) {
          if (linkedPaths.length > 0) {
            const looked = await Promise.all(
              linkedPaths.slice(0, 8).map(async (linked) => {
                const resolved = path.resolve(driveWorkspace.root, linked);
                const entry = await lstat(resolved).then(
                  (stat) => ({
                    exists: true,
                    file: stat.isFile(),
                    symlink: stat.isSymbolicLink(),
                    uid: stat.uid,
                    gid: stat.gid,
                    size: stat.size,
                  }),
                  (error: unknown) => ({
                    exists: false,
                    error: asError(error).message.slice(0, 200),
                  }),
                );
                return { linked, resolved, ...entry };
              }),
            );
            await postJson("/api/cloud/events", {
              turnId: input.turnId,
              attemptGeneration: input.attemptGeneration,
              sessionId: input.threadId,
              seq: "auto",
              kind: "output_files_missing",
              payload: {
                driveRoot: driveWorkspace.root,
                owner: CLOUD_TOOL_PROCESS_IDENTITY.uid,
                looked,
              },
            }).catch((error) => {
              console.error(
                `event output_files_missing failed: ${asError(error).message}`,
              );
            });
          }
          return { bootNotices, deliveredFiles: [] };
        }
        await postJson("/api/cloud/events", {
          turnId: input.turnId,
          attemptGeneration: input.attemptGeneration,
          sessionId: input.threadId,
          seq: "auto",
          kind: "output_files",
          payload: {
            files: delivered.map((file) => ({
              ...toDriveFile(file),
              stored: true,
            })),
          },
        }).catch((error) => {
          console.error(`event output_files failed: ${asError(error).message}`);
        });
        return {
          bootNotices,
          deliveredFiles: delivered
            .slice(0, ATTACHED_TOOL_MAX_DELIVERED_FILES)
            .map((file) => file.path),
        };
      };

      const done = yield* Deferred.make<AttachedToolHostReport, Error>();

      const dispatcher = createAttachedToolDispatcher({
        identity: {
          turnId: input.turnId,
          attemptGeneration: input.attemptGeneration,
        },
        bootNotices: takeBootNotices,
        calls,
        execute,
        cancel: async () => {
          for (const fiber of keeperCalls) Effect.runFork(Fiber.interrupt(fiber));
          await toolHost.shutdown();
        },
        reconcile: async (linkedPaths) => {
          const report = await reconcile(linkedPaths);
          await Effect.runPromise(Deferred.succeed(done, report));
          return report;
        },
        settleMs: QUIESCE_SETTLE_MS,
        ...(codeMode
          ? {
              codeKeeper: {
                wakers: async () =>
                  keeperOpened
                    ? backgroundWakers(await keeperOpened.client.status())
                    : [],
                detach: async () => {
                  const opened = keeperOpened;
                  if (!opened) return undefined;
                  return backgroundWorkOf(await opened.client.detach());
                },
              },
            }
          : {}),
      });

      const serve = async (socket: Socket): Promise<void> => {
        let frame: unknown;
        try {
          frame = await readFrame(socket, ATTACHED_TOOL_REQUEST_MAX_BYTES);
        } catch (error) {
          console.error(`attached tool call failed: ${asError(error).message}`);
          socket.end();
          return;
        }
        try {
          await writeFrame(socket, await dispatcher.answer(frame));
        } catch (error) {
          const message = asError(error).message;
          console.error(`attached tool call failed: ${message}`);
          await writeFrame(
            socket,
            attachedToolAnswerFailure(frame, message),
          ).catch(() => undefined);
        } finally {
          socket.end();
        }
      };

      if (input.httpPort !== undefined && input.httpToken) {
        const expectedToken = Buffer.from(input.httpToken, "utf8");
        const tokenMatches = (presented: string | string[] | undefined): boolean => {
          if (typeof presented !== "string") return false;
          const actual = Buffer.from(presented, "utf8");
          return actual.length === expectedToken.length && timingSafeEqual(actual, expectedToken);
        };
        const httpServer: HttpServer = yield* Effect.acquireRelease(
          Effect.tryPromise({
            try: async () => {
              const listener = createHttpServer((req, res) => {
                if (!tokenMatches(req.headers["x-stella-attached-token"])) {
                  res.writeHead(401, { "content-type": "application/json" });
                  res.end('{"error":"unauthorized"}\n');
                  return;
                }
                if (req.method === "GET" && req.url === "/healthz") {
                  res.writeHead(200, { "content-type": "application/json" });
                  res.end('{"ok":true}\n');
                  return;
                }
                if (req.method !== "POST" || req.url !== "/rpc") {
                  res.writeHead(404, { "content-type": "application/json" });
                  res.end('{"error":"not_found"}\n');
                  return;
                }
                const chunks: Buffer[] = [];
                let totalBytes = 0;
                let tooLarge = false;
                req.on("data", (chunk: Buffer) => {
                  totalBytes += chunk.byteLength;
                  if (totalBytes > ATTACHED_TOOL_REQUEST_MAX_BYTES) {
                    tooLarge = true;
                    req.destroy();
                    res.writeHead(413, { "content-type": "application/json" });
                    res.end('{"error":"request_too_large"}\n');
                    return;
                  }
                  chunks.push(chunk);
                });
                req.on("end", () => {
                  if (tooLarge) return;
                  void (async () => {
                    let frame: unknown;
                    try {
                      frame = decodeAttachedToolFrame(
                        Buffer.concat(chunks).toString("utf8"),
                        ATTACHED_TOOL_REQUEST_MAX_BYTES,
                      );
                    } catch (error) {
                      res.writeHead(400, { "content-type": "application/json" });
                      res.end(
                        `${encodeAttachedToolFrame(
                          attachedToolAnswerFailure({}, asError(error).message),
                        )}\n`,
                      );
                      return;
                    }
                    try {
                      const answer = await dispatcher.answer(frame);
                      res.writeHead(200, { "content-type": "application/json" });
                      res.end(`${encodeAttachedToolFrame(answer)}\n`);
                    } catch (error) {
                      const message = asError(error).message;
                      console.error(`attached tool http call failed: ${message}`);
                      res.writeHead(200, { "content-type": "application/json" });
                      res.end(
                        `${encodeAttachedToolFrame(
                          attachedToolAnswerFailure(frame, message),
                        )}\n`,
                      );
                    }
                  })();
                });
              });
              await new Promise<void>((resolve, reject) => {
                listener.once("error", reject);
                listener.listen(input.httpPort, "0.0.0.0", () => resolve());
              });
              return listener;
            },
            catch: asError,
          }),
          (listener) =>
            Effect.promise(
              () =>
                new Promise<void>((resolve) => listener.close(() => resolve())),
            ),
        );
        httpServer.on("error", (error) => {
          console.error(`attached tool http failed: ${error.message}`);
        });
      }

      const server: Server = yield* Effect.acquireRelease(
        Effect.tryPromise({
          try: async () => {
            await mkdir(paths.directory, { mode: 0o700, recursive: true });
            await removeStaleAttachedToolSocket(paths.socket);
            const listener = createServer(
              { allowHalfOpen: false },
              (socket) => {
                void serve(socket);
              },
            );
            await new Promise<void>((resolve, reject) => {
              listener.once("error", reject);
              listener.listen(paths.socket, () => resolve());
            });
            return listener;
          },
          catch: asError,
        }),
        (listener) =>
          Effect.promise(async () => {
            await new Promise<void>((resolve) =>
              listener.close(() => resolve()),
            );
            await rm(paths.socket, { force: true });
          }),
      );
      server.on("error", (error) => {
        console.error(`attached tool socket failed: ${error.message}`);
      });

      return yield* Deferred.await(done);
    }),
  );

export const attachedToolTransportFailure = (
  toolCallId: string,
  fingerprint: string,
  message: string,
): AttachedToolResponse => ({
  version: ATTACHED_TOOL_PROTOCOL_VERSION,
  status: "failed",
  toolCallId,
  fingerprint,
  error: message.slice(0, 8_000) || "The attached tool host is unreachable.",
});

export const attachedToolAnswerFailure = (
  frame: unknown,
  message: string,
): AttachedToolControlResponse | AttachedToolResponse => {
  const row =
    frame && typeof frame === "object" && !Array.isArray(frame)
      ? (frame as Record<string, unknown>)
      : {};
  if ("control" in row) {
    return {
      version: ATTACHED_TOOL_PROTOCOL_VERSION,
      status: "failed",
      error: message.slice(0, 8_000) || "The attached tool host failed.",
    };
  }
  return attachedToolTransportFailure(
    typeof row.toolCallId === "string" ? row.toolCallId : "",
    typeof row.fingerprint === "string" ? row.fingerprint : "",
    message,
  );
};
