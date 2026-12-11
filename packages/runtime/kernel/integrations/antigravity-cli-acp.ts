import { steadyNow } from "@stella/contracts/server-clock";
import { spawn, type ChildProcess } from "node:child_process";
import crypto from "node:crypto";
import { unwatchFile, watchFile } from "node:fs";
import { rm } from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import type { JSONRPCMessage } from "@stella/mcp-server";
import { antigravityModelBase, antigravityModelInUse, antigravityModelLevels, antigravityModelName, antigravityModelRemoved, antigravityModelsOf } from "@stella/contracts/engine-model-catalog";
import { parseReasoningEffortLevel, reasoningEffortRunsAt, type ReasoningEffortLevel } from "@stella/contracts/reasoning-effort";
import type { ImageContent, ModelThinkingLevel } from "@earendil-works/pi-ai";
import {
  createClaudeCodeToolMcpHost,
  type ClaudeCodeToolMcpHost,
} from "./claude-code-tool-mcp-host.js";
import type { ToolResult } from "../tools/types.js";
import { forkTimeoutFiber } from "../cli/effect-runtime.js";
import { watchNetwork } from "../shared/network-watch.js";
import { adoptContainedProcess, createTaskContainment, releaseContainment } from "../shared/task-containment.js";
import { antigravityCliExecutable, antigravityCliKeeper } from "./antigravity-cli-install.js";
import type { CliLaunch } from "./cli-keeper.js";
import {
  ACP_INITIALIZE,
  antigravityAcpArgs,
  antigravityCliEnv,
  antigravitySignedOutSince,
  antigravitySignInRecordFile,
  claimAntigravityRemovalNotice,
  currentAntigravitySignIn,
  isAntigravityAuthRequired,
  isAntigravityUsageLimit,
  noteAntigravityModels,
  noteAntigravitySignIn,
  refreshAntigravitySignIn,
} from "./antigravity-cli-status.js";
import { ANTIGRAVITY_NATIVE_TOOLS } from "./antigravity-native-tools.js";
import {
  ANTIGRAVITY_ALLOWED_TOOLS_ENV,
  ANTIGRAVITY_MCP_SERVER_NAME,
  ANTIGRAVITY_MCP_SOCKET_ENV,
  ANTIGRAVITY_MCP_TOKEN_ENV,
  createAntigravityProfile,
} from "./antigravity-profile.js";
import { antigravityForkConfig, forkAntigravitySession, removeAntigravityFork } from "./antigravity-session-fork.js";

const MCP_TOOL_PREFIX = `mcp_${ANTIGRAVITY_MCP_SERVER_NAME}_`;
const NATIVE_PREFIX = "agy_";
const OTHER_NATIVE_TOOL = `${NATIVE_PREFIX}tool`;
/** Arguments Antigravity adds to every call for its own display; Stella's tools never take them. */
const DISPLAY_ARGS = new Set(["toolSummary"]);
const TOOL_GROUP_SETTLE_MS = 250;
const NETWORK_LOSS_SILENCE_MS = 20_000;
/** Output the CLI had already received can still arrive this long after its connection died. */
const NETWORK_LOSS_DRAIN_MS = 3_000;
const NETWORK_LOST = "The network changed and the model request timed out.";
const TAKE_IN_LIMIT_MS = 2_000;
/**
 * An idle agy process closes after this; the next turn resumes its conversation in a new one. agy runs no commands of
 * its own for Stella (its shell, subagents and schedules are withheld, see antigravity-native-tools.ts): Stella's shells,
 * helpers and schedules live outside it and wake the task with a new turn.
 */
const IDLE_CLOSE_MS = 10 * 60_000;
const SIGN_OUT_CHECK_MS = 1_000;
const START_TIMEOUT_MS = 60_000;
/**
 * The CLI keeps the first 192,000 bytes of each message it is sent and silently drops the rest, so a longer prompt goes
 * as several messages of at most this size, one after another, which it takes as one turn.
 */
const MESSAGE_MAX_BYTES = 160_000;
const CONTINUED = "\n[This message continues in the next one.]";
/**
 * Whenever a new CLI process resumes a conversation, the CLI adds its own notice after the prompt: "All your subagents
 * and background tasks have been stopped due to server restart…". It means the CLI's own process; read alone, it tells
 * the model that Stella's agents and commands died.
 */
const CLI_RESTARTED =
  "[Stella] The Antigravity CLI process behind this conversation restarted, so a notice after this message may say your subagents and background tasks were stopped due to a server restart. That notice is about the CLI's own internal tasks, which Stella doesn't use. It says nothing about Stella's agents, shells or schedules: agent_status shows what is running.";

export const ANTIGRAVITY_LOGIN_REQUIRED = "ANTIGRAVITY_CLI_LOGIN_REQUIRED";
/** The Google account's Gemini quota or AI credits ran out (`isAntigravityUsageLimit`); the message is Google's own. */
export const ANTIGRAVITY_USAGE_LIMIT = "ANTIGRAVITY_CLI_USAGE_LIMIT";
export const ANTIGRAVITY_SIGN_IN_NEEDED =
  "This computer isn't signed in to Gemini. Sign in with Google in Settings › AI plans.";

export type AntigravityToolSpec = { name: string; description: string; parameters: Record<string, unknown> };
export type AntigravitySessionRef = {
  sessionKey: string;
  role: "orchestrator" | "worker";
};

export type AntigravityTurnRequest = {
  ref: AntigravitySessionRef;
  cwd: string;
  env: Record<string, string>;
  resumeSessionId?: string;
  /**
   * Resume the copy of `resumeSessionId` that `fork` made for this session key, in a process of its own, leaving the
   * conversation and any turn running in it alone. A copy that doesn't open fails the turn with `forkUnavailable`.
   */
  fork?: true;
  model: string;
  thinkingLevel: ModelThinkingLevel;
  systemPrompt: string;
  prompt: string;
  images: ImageContent[];
  resumeFallbackPrompt: string;
  tools: AntigravityToolSpec[];
  nativeTools: readonly string[];
  signal: AbortSignal;
  executeTool(toolCallId: string, name: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<ToolResult>;
  onEvent(event: Record<string, unknown>): void;
  onNativeToolEnd(end: { toolCallId: string; result: string; isError: boolean }): void;
  onSessionId(sessionId: string): void;
  onControl(control: { inject(message: AntigravityMessage): boolean }): void;
  onModelFallback(text: string): void;
};

export type AntigravityMessage = {
  text: string;
  images: ImageContent[];
  onConsumed?: () => void;
  onDropped?: () => void;
};

export type AntigravityCliConfig = {
  launch(signal: AbortSignal): Promise<CliLaunch>;
  home(): string;
};

const errorWith = (code: string, message: string) => Object.assign(new Error(message), { code });

const stableJson = (value: unknown): string => {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.entries(value as Record<string, unknown>)
      .filter(([, entry]) => entry !== undefined)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, entry]) => `${JSON.stringify(key)}:${stableJson(entry)}`)
      .join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
};

const withoutDisplayArgs = (args: unknown): Record<string, unknown> => {
  if (!args || typeof args !== "object" || Array.isArray(args)) return {};
  return Object.fromEntries(Object.entries(args as Record<string, unknown>).filter(([key]) => !DISPLAY_ARGS.has(key)));
};

const hash = (value: string) => crypto.createHash("sha256").update(value).digest("hex").slice(0, 24);

const allowedToolsOf = (request: { nativeTools: readonly string[] }): string => request.nativeTools.join(",");

export const antigravityCliProblem = async (config: Pick<AntigravityCliConfig, "home">): Promise<string | undefined> =>
  (await currentAntigravitySignIn(config.home(), antigravityCliExecutable)) ? undefined : ANTIGRAVITY_SIGN_IN_NEEDED;

type Rpc = {
  request(method: string, params: unknown): Promise<any>;
  notify(method: string, params: unknown): void;
};

type ToolCallState = { id: string; name: string; stella: boolean; argsKey: string; claimed: boolean; ended: boolean };

type TurnState = {
  request: AntigravityTurnRequest;
  messageOpen: boolean;
  blockIndex: number;
  blockKind: "text" | "thinking" | undefined;
  toolsInMessage: number;
  closeTimer: (() => void) | undefined;
  finalText: string;
  calls: Map<string, ToolCallState>;
  executing: number;
  claimWaiters: Set<() => void>;
  given: Set<AntigravityMessage>;
  taking?: Promise<void>;
  context?: { used: number; size: number };
};

type Proc = {
  key: string;
  role: "orchestrator" | "worker";
  child: ChildProcess;
  rpc: Rpc;
  ready: Promise<{ models: string[] }>;
  sessionId?: string;
  sessionShape?: string;
  /** Sessions this process has opened; the CLI posts its restart notice only on a process's first resume of one. */
  opened: Set<string>;
  models: string[];
  currentModel?: string;
  cwd: string;
  agent: string;
  allowedTools: string;
  mcp: { host: ClaudeCodeToolMcpHost; catalogKey: string; socketPath: string; token: string; server: net.Server };
  binary: CliLaunch;
  /** The home of the conversation copy this process runs in, removed when it exits. */
  fork?: string;
  turn?: TurnState;
  idle?: () => void;
  networkLost?: { at: number; quietSince: number; cancelCheck: () => void };
  exited: boolean;
  /** Set once kill has closed its MCP host and, if it was still running, asked it to stop. */
  closed?: boolean;
  stderr: string;
  context?: { used: number; size: number };
};

/** Stella's level for a turn; off and minimal take Antigravity's lowest tier. */
const thinkingTier = (level: ModelThinkingLevel): ReasoningEffortLevel => parseReasoningEffortLevel(level) ?? "low";

const resolveModel = (available: readonly string[], model: string, level: ModelThinkingLevel): { wire?: string; replaced?: string } => {
  if (!model || model === "default") {
    const first = antigravityModelsOf(available)[0];
    return first ? { wire: antigravityWireModel(available, first, level) } : {};
  }
  const successor = antigravityModelInUse(model);
  const direct = antigravityWireModel(available, successor, level);
  if (direct) return { wire: direct, ...(successor === model ? {} : { replaced: successor }) };
  const listed = antigravityModelsOf(available)[0];
  return listed ? { wire: antigravityWireModel(available, listed, level), replaced: listed } : {};
};

/** The id `agy` runs `model` at `level` under: the tier nearest the level, the same one Stella's pickers show. */
export const antigravityWireModel = (available: readonly string[], model: string, level: ModelThinkingLevel): string | undefined => {
  if (!model || model === "default") return undefined;
  if (available.includes(model)) return model;
  const tiers = antigravityModelLevels(available, model);
  if (tiers && tiers.length > 0) {
    const tier = reasoningEffortRunsAt(thinkingTier(level), tiers);
    const candidate = [`${model}-${tier}`, ...(tier === "low" ? [`${model}-minimal`] : [])].find((id) => available.includes(id));
    if (candidate) return candidate;
  }
  return available.find((id) => id.startsWith(model));
};

/** The longest start of `text` that fits in `bytes` of UTF-8, ending on a whole character. */
const startWithin = (text: string, bytes: number): string => {
  const encoded = Buffer.from(text.slice(0, bytes), "utf8");
  if (encoded.length <= bytes) return text.slice(0, bytes);
  let end = bytes;
  while (end > 0 && (encoded[end]! & 0xc0) === 0x80) end -= 1;
  return encoded.subarray(0, end).toString("utf8");
};

/** `text` cut into messages of at most `max` bytes, each but the last ending at a line where one is near. */
export const antigravityMessageParts = (text: string, max = MESSAGE_MAX_BYTES): string[] => {
  const budget = max - Buffer.byteLength(CONTINUED);
  const parts: string[] = [];
  let rest = text;
  while (Buffer.byteLength(rest) > max) {
    const start = startWithin(rest, budget);
    const line = start.lastIndexOf("\n");
    const end = line >= start.length / 2 ? line + 1 : start.length;
    parts.push(`${rest.slice(0, end)}${CONTINUED}`);
    rest = rest.slice(end);
  }
  parts.push(rest);
  return parts;
};

const withoutTimes = (text: string): string => text.replace(/^Created At: .*\r?\n(?:Completed At: .*\r?\n)?/u, "").replaceAll("\r\n", "\n");

const resultText = (update: Record<string, any>): string => {
  const output = update.rawOutput;
  if (output && typeof output === "object" && typeof output.output === "string") return withoutTimes(output.output);
  if (typeof output === "string") return output;
  const content = Array.isArray(update.content) ? update.content : [];
  const texts = content
    .map((part: any) => (part?.type === "content" && part.content?.type === "text" ? part.content.text : part?.type === "diff" ? `Edited ${part.path}` : ""))
    .filter((text: string) => text);
  if (texts.length > 0) return texts.join("\n");
  if (output === undefined && update.status !== "failed") {
    // The CLI gives its model a file's text or the search results, and tells its client only that the call finished.
    const paths = (Array.isArray(update.locations) ? update.locations : []).map((location: any) => location?.path).filter(Boolean);
    return update.kind === "read" && paths.length > 0
      ? `Read ${paths.join(", ")}. Its text stayed with Gemini; read it again to see it.`
      : "Done. The result stayed with Gemini.";
  }
  return output === undefined ? "" : JSON.stringify(output);
};

export const createAntigravityCliRuntime = (config: AntigravityCliConfig) => {
  const procs = new Map<string, Proc>();
  /** Processes kill asked to stop that have not exited yet (e.g. a start that timed out). */
  const stopping = new Set<Proc>();
  /** Conversation copies made for a session key, waiting for its turn's process. */
  const forks = new Map<string, { sessionId: string; home: string }>();
  const profile = createAntigravityProfile(config.home);

  let stopNetworkWatch: (() => void) | undefined;

  const networkKept = (proc: Proc) => {
    proc.networkLost?.cancelCheck();
    proc.networkLost = undefined;
  };

  const networkLost = (proc: Proc, at: number) => {
    networkKept(proc);
    const check = () => {
      if (proc.exited || proc.networkLost !== lost) return;
      const turn = proc.turn;
      if (!turn) return;
      const working = turn.executing > 0 || [...turn.calls.values()].some((call) => !call.stella && !call.ended);
      if (working) lost.quietSince = steadyNow();
      const remaining = lost.quietSince + NETWORK_LOSS_SILENCE_MS - steadyNow();
      if (remaining > 0) {
        lost.cancelCheck = forkTimeoutFiber(remaining, check);
        return;
      }
      console.warn("[antigravity-cli] silent since the network changed; starting a new process", { sessionKey: proc.key });
      kill(proc, NETWORK_LOST);
    };
    const lost = { at, quietSince: at, cancelCheck: forkTimeoutFiber(NETWORK_LOSS_SILENCE_MS, check) };
    proc.networkLost = lost;
  };

  const kill = (proc: Proc, reason: string) => {
    if (procs.get(proc.key) === proc) procs.delete(proc.key);
    if (procs.size === 0) {
      stopNetworkWatch?.();
      stopNetworkWatch = undefined;
    }
    networkKept(proc);
    proc.idle?.();
    if (!proc.closed) {
      proc.closed = true;
      proc.mcp.server.close();
      void rm(proc.mcp.socketPath, { force: true }).catch(() => undefined);
      void proc.mcp.host.close().catch(() => undefined);
      if (!proc.exited) {
        // Still running: kept in `stopping` until it really exits, so closeAll can still reach it.
        stopping.add(proc);
        try {
          proc.child.stdin?.end();
        } catch {}
        const child = proc.child;
        const alive = () => child.exitCode === null && child.signalCode === null;
        forkTimeoutFiber(2_000, () => {
          if (!alive()) return;
          child.kill("SIGTERM");
          forkTimeoutFiber(5_000, () => {
            if (alive()) child.kill("SIGKILL");
          });
        });
      }
    }
    if (proc.turn) failTurn(proc, new Error(reason));
  };

  const emit = (turn: TurnState, event: Record<string, unknown>) => turn.request.onEvent({ type: "stream_event", event });

  const settleGiven = (turn: TurnState, how: "onConsumed" | "onDropped") => {
    const given = [...turn.given];
    turn.given.clear();
    for (const message of given) message[how]?.();
  };

  const openMessage = (turn: TurnState, model: string | undefined) => {
    if (turn.messageOpen) return;
    turn.messageOpen = true;
    settleGiven(turn, "onConsumed");
    turn.blockIndex = -1;
    turn.blockKind = undefined;
    turn.toolsInMessage = 0;
    emit(turn, { type: "message_start", message: { model: model ?? "", usage: {} } });
  };

  const closeBlock = (turn: TurnState) => {
    if (!turn.blockKind) return;
    emit(turn, { type: "content_block_stop", index: turn.blockIndex });
    turn.blockKind = undefined;
  };

  const closeMessage = (turn: TurnState, stopReason: string, usage?: Record<string, number>) => {
    turn.closeTimer?.();
    turn.closeTimer = undefined;
    if (!turn.messageOpen) return;
    closeBlock(turn);
    const context = turn.context;
    emit(turn, {
      type: "message_delta",
      delta: { stop_reason: stopReason },
      ...(usage ? { usage } : {}),
      ...(context ? { context } : {}),
    });
    emit(turn, { type: "message_stop" });
    turn.messageOpen = false;
  };

  const chunk = (proc: Proc, turn: TurnState, kind: "text" | "thinking", text: string) => {
    if (!text) return;
    if (turn.toolsInMessage > 0) closeMessage(turn, "tool_use");
    openMessage(turn, proc.currentModel);
    if (turn.blockKind !== kind) {
      closeBlock(turn);
      turn.blockIndex += 1;
      turn.blockKind = kind;
      emit(turn, {
        type: "content_block_start",
        index: turn.blockIndex,
        content_block: kind === "text" ? { type: "text", text: "" } : { type: "thinking", thinking: "" },
      });
    }
    emit(turn, {
      type: "content_block_delta",
      index: turn.blockIndex,
      delta: kind === "text" ? { type: "text_delta", text } : { type: "thinking_delta", thinking: text },
    });
    if (kind === "text") turn.finalText += text;
  };

  const toolCall = (proc: Proc, turn: TurnState, update: Record<string, any>) => {
    const id = typeof update.toolCallId === "string" ? update.toolCallId : undefined;
    if (!id || turn.calls.has(id)) return;
    const wire = typeof update.name === "string" && update.name ? update.name : typeof update.title === "string" ? update.title : "tool";
    const args = (update.args ?? update.rawInput ?? {}) as Record<string, unknown>;
    const stella = wire.startsWith(MCP_TOOL_PREFIX) && turn.request.tools.some((tool) => tool.name === wire.slice(MCP_TOOL_PREFIX.length));
    const name = stella
      ? wire.slice(MCP_TOOL_PREFIX.length)
      : (ANTIGRAVITY_NATIVE_TOOLS as readonly string[]).includes(wire)
        ? `${NATIVE_PREFIX}${wire}`
        : OTHER_NATIVE_TOOL;
    const input = stella ? withoutDisplayArgs(args) : name === OTHER_NATIVE_TOOL ? { tool: wire, ...args } : args;
    turn.calls.set(id, { id, name, stella, argsKey: stableJson(withoutDisplayArgs(args)), claimed: false, ended: false });
    turn.finalText = "";
    openMessage(turn, proc.currentModel);
    closeBlock(turn);
    turn.blockIndex += 1;
    const index = turn.blockIndex;
    emit(turn, { type: "content_block_start", index, content_block: { type: "tool_use", id, name, input: {} } });
    emit(turn, { type: "content_block_delta", index, delta: { type: "input_json_delta", partial_json: JSON.stringify(input) } });
    emit(turn, { type: "content_block_stop", index });
    turn.toolsInMessage += 1;
    turn.closeTimer?.();
    turn.closeTimer = forkTimeoutFiber(TOOL_GROUP_SETTLE_MS, () => closeMessage(turn, "tool_use"));
    for (const wake of [...turn.claimWaiters]) wake();
    if (!stella && (update.status === "completed" || update.status === "failed")) toolEnded(turn, update);
  };

  const toolEnded = (turn: TurnState, update: Record<string, any>) => {
    const call = turn.calls.get(update.toolCallId);
    if (!call || call.stella || call.ended) return;
    if (update.status !== "completed" && update.status !== "failed") return;
    call.ended = true;
    turn.request.onNativeToolEnd({ toolCallId: call.id, result: resultText(update), isError: update.status === "failed" });
  };

  const claim = (proc: Proc, name: string, args: Record<string, unknown>, signal: AbortSignal): Promise<string> =>
    new Promise((resolve, reject) => {
      const key = stableJson(withoutDisplayArgs(args));
      const attempt = (): boolean => {
        const turn = proc.turn;
        if (!turn) return false;
        const candidates = [...turn.calls.values()].filter((call) => call.stella && !call.claimed && call.name === name);
        const call = candidates.find((candidate) => candidate.argsKey === key) ?? candidates[0];
        if (!call) return false;
        call.claimed = true;
        closeMessage(turn, "tool_use");
        resolve(call.id);
        return true;
      };
      if (attempt()) return;
      const turn = proc.turn;
      if (!turn) {
        reject(new Error("No Stella turn is active for this tool call."));
        return;
      }
      const cancelTimer = forkTimeoutFiber(30_000, () => finish(new Error(`Gemini called ${name} without announcing it.`)));
      const finish = (error?: Error) => {
        cancelTimer();
        turn.claimWaiters.delete(wake);
        signal.removeEventListener("abort", onAbort);
        if (error) reject(error);
      };
      const wake = () => {
        if (attempt()) finish();
      };
      const onAbort = () => finish(signal.reason instanceof Error ? signal.reason : new Error("Tool call aborted"));
      turn.claimWaiters.add(wake);
      signal.addEventListener("abort", onAbort, { once: true });
    });

  const failTurn = (proc: Proc, error: Error) => {
    const turn = proc.turn;
    if (!turn) return;
    proc.turn = undefined;
    turn.closeTimer?.();
    (turn as TurnState & { reject?: (error: Error) => void }).reject?.(error);
  };

  const startMcp = async (key: string, tools: AntigravityToolSpec[], getProc: () => Proc | undefined) => {
    const host = await createClaudeCodeToolMcpHost({
      tools,
      identityScope: key,
      progressHeartbeatMs: 0,
      getActiveTurn: () => {
        const proc = getProc();
        const turn = proc?.turn;
        if (!proc || !turn) return undefined;
        return {
          identityScope: key,
          nativeToolCallIds: true,
          claimNativeToolUseId: (name: string, args: Record<string, unknown>, signal: AbortSignal) => claim(proc, name, args, signal),
          executeTool: async (toolCallId: string, name: string, args: Record<string, unknown>, signal?: AbortSignal) => {
            turn.executing += 1;
            try {
              const result = await turn.request.executeTool(toolCallId, name, args, signal);
              await turn.taking;
              return result;
            } finally {
              turn.executing -= 1;
              if (proc.networkLost) proc.networkLost.quietSince = steadyNow();
            }
          },
        };
      },
    });
    const token = crypto.randomBytes(24).toString("base64url");
    const socketPath =
      process.platform === "win32"
        ? `\\\\.\\pipe\\stella-agy-${crypto.randomBytes(8).toString("hex")}`
        : path.join(os.tmpdir(), `stella-agy-${crypto.randomBytes(8).toString("hex")}.sock`);
    const server = net.createServer((socket) => {
      let buffer = "";
      let authed = false;
      let channel: ReturnType<ClaudeCodeToolMcpHost["openJsonRpcChannel"]> | undefined;
      socket.setEncoding("utf8");
      socket.on("data", (data: string) => {
        buffer += data;
        for (let newline = buffer.indexOf("\n"); newline >= 0; newline = buffer.indexOf("\n")) {
          const line = buffer.slice(0, newline).trim();
          buffer = buffer.slice(newline + 1);
          if (!authed) {
            if (line !== token) {
              socket.destroy();
              return;
            }
            authed = true;
            channel = host.openJsonRpcChannel((message) => {
              if (!socket.destroyed) socket.write(`${JSON.stringify(message)}\n`);
            });
            continue;
          }
          if (!line) continue;
          try {
            channel?.handle(JSON.parse(line) as JSONRPCMessage);
          } catch {}
        }
      });
      socket.on("close", () => channel?.close());
      socket.on("error", () => channel?.close());
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(socketPath, () => resolve());
    });
    return { host, catalogKey: hash(stableJson(tools.map((tool) => [tool.name, tool.description, tool.parameters]))), socketPath, token, server };
  };

  /** Starts the CLI for a turn, in `fork` (a conversation copy's home) when given; the sign-in is always `config.home()`'s. */
  const spawnProc = async (request: AntigravityTurnRequest, launch: CliLaunch, fork?: string): Promise<Proc> => {
    const home = config.home();
    const cliHome = fork ?? home;
    const startedAt = Date.now();
    const key = request.ref.sessionKey;
    let current: Proc | undefined;
    const agent = await profile.prepare(request.nativeTools, request.tools.map((tool) => tool.name));
    if (fork) await antigravityForkConfig(home, fork);
    const mcp = await startMcp(key, request.tools, () => current);
    const allowedTools = allowedToolsOf(request);
    const child = spawn(
      launch.executable,
      [...antigravityAcpArgs(cliHome), "--agent", agent, ...(request.ref.role === "worker" ? ["--dangerously-skip-permissions"] : [])],
      {
        cwd: request.cwd,
        env: {
          ...request.env,
          ...antigravityCliEnv(cliHome),
          [ANTIGRAVITY_MCP_SOCKET_ENV]: mcp.socketPath,
          [ANTIGRAVITY_MCP_TOKEN_ENV]: mcp.token,
          [ANTIGRAVITY_ALLOWED_TOOLS_ENV]: allowedTools,
        },
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
      },
    );
    // Its own memory scope (Linux) / job (Windows), as for Claude Code.
    const containment = createTaskContainment("antigravity");
    adoptContainedProcess(containment, child.pid);
    child.once("exit", () => releaseContainment(containment));
    let nextId = 0;
    const pending = new Map<number, { resolve: (value: any) => void; reject: (error: Error) => void }>();
    const write = (message: Record<string, unknown>) => {
      if (!child.stdin?.writable) return;
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
    };
    const rpc: Rpc = {
      request: (method, params) =>
        new Promise((resolve, reject) => {
          const id = ++nextId;
          pending.set(id, { resolve, reject });
          write({ id, method, params });
        }),
      notify: (method, params) => write({ method, params }),
    };
    const proc: Proc = {
      key,
      role: request.ref.role,
      child,
      rpc,
      ready: Promise.resolve({ models: [] }),
      opened: new Set(),
      models: [],
      cwd: request.cwd,
      agent,
      allowedTools,
      mcp,
      binary: launch,
      ...(fork ? { fork } : {}),
      exited: false,
      stderr: "",
    };
    current = proc;
    let buffer = "";
    let started = false;
    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (data: string) => {
      started = true;
      buffer += data;
      for (let newline = buffer.indexOf("\n"); newline >= 0; newline = buffer.indexOf("\n")) {
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        let message: Record<string, any>;
        try {
          message = JSON.parse(line);
        } catch {
          continue;
        }
        if (message.id !== undefined && message.method) {
          answerRequest(proc, message);
        } else if (message.id !== undefined) {
          const waiting = pending.get(message.id);
          if (!waiting) continue;
          pending.delete(message.id);
          if (message.error) {
            waiting.reject(
              Object.assign(errorWith(String(message.error.code ?? "ACP_ERROR"), String(message.error.message ?? "Gemini failed.")), {
                ...(message.error.data !== undefined ? { data: message.error.data } : {}),
              }),
            );
          } else waiting.resolve(message.result);
        } else if (message.method === "session/update") {
          onUpdate(proc, message.params?.update ?? {});
        }
      }
    });
    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (data: string) => {
      proc.stderr = `${proc.stderr}${data}`.slice(-4_000);
    });
    const signInRecord = antigravitySignInRecordFile(home);
    const closeOnSignOut = () => {
      if (antigravitySignedOutSince(home, startedAt)) kill(proc, "This computer signed out of Gemini.");
    };
    let startFailed = false;
    const exited = (detail: string) => {
      if (proc.exited) return;
      proc.exited = true;
      stopping.delete(proc);
      if (!started && !startFailed) antigravityCliKeeper.noteLaunchFailed(launch.executable);
      unwatchFile(signInRecord, closeOnSignOut);
      if (proc.fork) void removeAntigravityFork(proc.fork);
      for (const waiting of pending.values()) waiting.reject(new Error(`Gemini stopped (${detail}).`));
      pending.clear();
      kill(proc, `Gemini stopped (${detail}).${proc.stderr.trim() ? ` ${proc.stderr.trim().slice(-500)}` : ""}`);
    };
    child.on("exit", (code, signal) => exited(signal ?? String(code)));
    child.on("error", (error) => exited(error.message));
    proc.ready = (async () => {
      // A start that never answers fails the turn, and the child, still running, is stopped (kill) rather than forgotten.
      const cancelStartTimeout = forkTimeoutFiber(START_TIMEOUT_MS, () => {
        if (proc.exited) return;
        startFailed = true;
        if (!started) antigravityCliKeeper.noteLaunchFailed(launch.executable);
        const detail = `Gemini stopped (did not start).${proc.stderr.trim() ? ` ${proc.stderr.trim().slice(-500)}` : ""}`;
        for (const waiting of pending.values()) waiting.reject(new Error(detail));
        pending.clear();
        kill(proc, detail);
      });
      try {
        await rpc.request("initialize", ACP_INITIALIZE);
      } finally {
        cancelStartTimeout();
      }
      return { models: [] };
    })();
    procs.set(key, proc);
    stopNetworkWatch ??= watchNetwork(({ at, lost }) => {
      if (lost) for (const live of procs.values()) networkLost(live, at);
    });
    watchFile(signInRecord, { interval: SIGN_OUT_CHECK_MS, persistent: false }, closeOnSignOut);
    return proc;
  };

  const answerRequest = (proc: Proc, message: Record<string, any>) => {
    const reply = (result: unknown) =>
      proc.child.stdin?.writable && proc.child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: message.id, result })}\n`);
    if (message.method === "session/request_permission") {
      const options: { optionId: string; kind?: string }[] = message.params?.options ?? [];
      const kind = String(message.params?.toolCall?.kind ?? "");
      const allow = proc.role === "worker" || !["execute", "edit", "delete", "move"].includes(kind);
      const choice = allow
        ? (options.find((option) => option.kind === "allow_once") ?? options.find((option) => option.kind?.startsWith("allow")))
        : (options.find((option) => option.kind === "reject_once") ?? options.find((option) => option.kind?.startsWith("reject")));
      reply(choice ? { outcome: { outcome: "selected", optionId: choice.optionId } } : { outcome: { outcome: "cancelled" } });
      return;
    }
    proc.child.stdin?.writable &&
      proc.child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "Not supported by Stella." } })}\n`);
  };

  const endStray = (proc: Proc) => {
    if (proc.sessionId) proc.rpc.notify("session/cancel", { sessionId: proc.sessionId });
  };

  const onUpdate = (proc: Proc, update: Record<string, any>) => {
    const turn = proc.turn;
    if (proc.networkLost && steadyNow() - proc.networkLost.at > NETWORK_LOSS_DRAIN_MS) networkKept(proc);
    switch (update.sessionUpdate) {
      case "agent_message_chunk":
        if (!turn) return endStray(proc);
        if ( update.content?.type === "text") chunk(proc, turn, "text", update.content.text ?? "");
        return;
      case "agent_thought_chunk":
        if (!turn) return endStray(proc);
        if ( update.content?.type === "text") chunk(proc, turn, "thinking", update.content.text ?? "");
        return;
      case "tool_call":
        if (!turn) return endStray(proc);
        toolCall(proc, turn, update);
        return;
      case "tool_call_update":
        if (turn) toolEnded(turn, update);
        return;
      case "usage_update": {
        const used = Number(update.used);
        const size = Number(update.size);
        if (!Number.isFinite(used) || !(used > 0)) return;
        proc.context = { used, size: Number.isFinite(size) && size > 0 ? size : (proc.context?.size ?? 0) };
        if (turn) turn.context = proc.context;
        return;
      }
      case "config_option_update": {
        const model = (update.configOptions as any[] | undefined)?.find((option) => option?.id === "model");
        if (typeof model?.currentValue === "string") proc.currentModel = model.currentValue;
        return;
      }
      default:
        return;
    }
  };

  /** The messages a prompt goes as: its text in pieces the CLI keeps whole, the images with the last. */
  const promptsOf = (text: string, images: ImageContent[]): Record<string, unknown>[][] => {
    const parts = antigravityMessageParts(text);
    return parts.map((part, index) => [
      ...(part ? [{ type: "text", text: part }] : []),
      ...(index === parts.length - 1 ? images.map((image) => ({ type: "image", data: image.data, mimeType: image.mimeType })) : []),
    ]);
  };

  const sessionMeta = (systemPrompt: string) => (systemPrompt.trim() ? { _meta: { antigravity: { systemPrompt: { append: systemPrompt } } } } : {});

  const noteModels = (proc: Proc, result: any) => {
    const available = result?.models?.availableModels;
    if (Array.isArray(available)) {
      proc.models = available.map((model: any) => String(model?.modelId ?? "")).filter(Boolean);
      noteAntigravityModels(config.home(), proc.models);
    }
    if (typeof result?.models?.currentModelId === "string") proc.currentModel = result.models.currentModelId;
  };

  /**
   * Opens the turn's session: the conversation's own, already open in this process or resumed ("kept"), resumed for the
   * first time by this process ("restarted"), or a new one.
   */
  const ensureSession = async (proc: Proc, request: AntigravityTurnRequest): Promise<"kept" | "restarted" | "new"> => {
    const shape = hash(`${proc.mcp.catalogKey}\0${request.systemPrompt}`);
    const wanted = proc.sessionId ?? request.resumeSessionId;
    if (proc.sessionId && proc.sessionShape === shape) return "kept";
    if (proc.sessionId) await proc.rpc.request("session/close", { sessionId: proc.sessionId }).catch(() => undefined);
    const base = { cwd: request.cwd, mcpServers: [], ...sessionMeta(request.systemPrompt) };
    if (wanted) {
      try {
        const result = await proc.rpc.request("session/resume", { sessionId: wanted, ...base });
        noteModels(proc, result);
        proc.sessionId = wanted;
        proc.sessionShape = shape;
        const first = !proc.opened.has(wanted);
        proc.opened.add(wanted);
        return first ? "restarted" : "kept";
      } catch (error) {
        // A copy that doesn't open is no reason to answer from an empty conversation: the caller writes it out instead.
        if (request.fork && !isAntigravityAuthRequired(error)) {
          throw Object.assign(new Error(`The copy of the Antigravity conversation didn't open: ${String(error)}`), { forkUnavailable: true });
        }
        if (request.fork) throw error;
        console.warn("[antigravity-cli] session did not resume; starting a new one", { sessionKey: proc.key, error: String(error) });
      }
    }
    const result = await proc.rpc.request("session/new", base);
    delete proc.context;
    noteModels(proc, result);
    proc.sessionId = String(result?.sessionId ?? "");
    proc.sessionShape = shape;
    if (!proc.sessionId) throw new Error("Gemini did not open a session.");
    proc.opened.add(proc.sessionId);
    return "new";
  };

  const runTurn = async (request: AntigravityTurnRequest): Promise<{ text: string; sessionId: string }> => {
    if (request.signal.aborted) throw new Error("Stopped.");
    if (await antigravityCliProblem(config)) throw errorWith(ANTIGRAVITY_LOGIN_REQUIRED, ANTIGRAVITY_SIGN_IN_NEEDED);
    const launch = await config.launch(request.signal);
    if (request.signal.aborted) throw new Error("Stopped.");
    const key = request.ref.sessionKey;
    // Stopped while the process or session was being prepared: the prompt is never sent, and the process idles as usual.
    const stopIfStopped = (prepared: Proc) => {
      if (!request.signal.aborted) return;
      if (procs.get(key) === prepared && !prepared.exited && !prepared.turn) {
        prepared.idle?.();
        prepared.idle = forkTimeoutFiber(IDLE_CLOSE_MS, () => kill(prepared, "Idle."));
      }
      throw new Error("Stopped.");
    };
    let proc = procs.get(key);
    if (proc && proc.binary.identity !== launch.identity) {
      kill(proc, "Gemini was updated.");
      proc = undefined;
    }
    if (proc && (proc.exited || proc.turn || proc.cwd !== request.cwd)) {
      kill(proc, "Replaced.");
      proc = undefined;
    }
    if (proc?.networkLost) {
      kill(proc, NETWORK_LOST);
      proc = undefined;
    }
    if (proc && proc.allowedTools !== allowedToolsOf(request)) {
      kill(proc, "Stella's tools changed.");
      proc = undefined;
    }
    if (proc && proc.mcp.catalogKey !== hash(stableJson(request.tools.map((tool) => [tool.name, tool.description, tool.parameters])))) {
      kill(proc, "Stella's tools changed.");
      proc = undefined;
    }
    if (!proc && request.fork) {
      const copy = forks.get(key);
      if (!copy || copy.sessionId !== request.resumeSessionId) {
        throw Object.assign(new Error("No copy of the Antigravity conversation was made for this run."), { forkUnavailable: true });
      }
      forks.delete(key);
      proc = await spawnProc(request, launch, copy.home).catch(async (error: unknown) => {
        await removeAntigravityFork(copy.home);
        throw error;
      });
    }
    proc ??= await spawnProc(request, launch);
    proc.idle?.();
    await proc.ready;
    stopIfStopped(proc);
    const opening = proc;
    const opened = await ensureSession(opening, request).catch(async (error: unknown) => {
      if (!isAntigravityAuthRequired(error)) throw error;
      kill(opening, "Signed out.");
      await refreshAntigravitySignIn(config.home(), antigravityCliExecutable);
      throw errorWith(ANTIGRAVITY_LOGIN_REQUIRED, ANTIGRAVITY_SIGN_IN_NEEDED);
    });
    noteAntigravitySignIn(config.home(), true);
    stopIfStopped(proc);
    const sessionId = proc.sessionId!;
    request.onSessionId(sessionId);
    const { wire, replaced } = resolveModel(proc.models, request.model, request.thinkingLevel);
    if (replaced && request.ref.role === "orchestrator" && claimAntigravityRemovalNotice(config.home(), request.model)) {
      const [gone, runs] = [antigravityModelName(antigravityModelBase(request.model)), antigravityModelName(replaced)];
      request.onModelFallback(
        antigravityModelRemoved(request.model)
          ? `Google is retiring ${gone}, so Stella now uses ${runs} instead.`
          : `Your Google account doesn't have ${gone}, so Stella uses ${runs} instead.`,
      );
    }
    if (wire && wire !== proc.currentModel) {
      await proc.rpc.request("session/set_model", { sessionId, modelId: wire });
      proc.currentModel = wire;
      stopIfStopped(proc);
    }
    const text = opened !== "new" || !request.resumeSessionId ? request.prompt : request.resumeFallbackPrompt;
    // A prompt opening with `/` is one of the CLI's commands, which the note would turn into text.
    const said = opened === "restarted" && !text.startsWith("/") ? `${CLI_RESTARTED}\n\n${text}` : text;
    const prompts = promptsOf(said || (request.images.length > 0 ? "" : "Continue."), request.images);
    const live = proc;
    const turn: TurnState & { reject?: (error: Error) => void } = {
      request,
      messageOpen: false,
      blockIndex: -1,
      blockKind: undefined,
      toolsInMessage: 0,
      closeTimer: undefined,
      finalText: "",
      calls: new Map(),
      executing: 0,
      claimWaiters: new Set(),
      given: new Set(),
      ...(live.context ? { context: live.context } : {}),
    };
    live.turn = turn;
    const onAbort = () => live.rpc.notify("session/cancel", { sessionId });
    request.signal.addEventListener("abort", onAbort, { once: true });
    try {
      const result = await new Promise<any>((resolve, reject) => {
        turn.reject = reject;
        let open = 0;
        let taken: (() => void) | undefined;
        // A prompt sent while one runs joins it: the CLI reads it after the calls in flight, answers the running
        // prompt at once, and the turn ends with the last one.
        const send = (content: unknown[], onFailed?: () => void) => {
          open += 1;
          live.rpc.request("session/prompt", { sessionId, prompt: content }).then(
            (reply) => {
              open -= 1;
              taken?.();
              if (open === 0) resolve(reply);
            },
            (error: unknown) => {
              open -= 1;
              taken?.();
              onFailed?.();
              if (open === 0) reject(error);
            },
          );
        };
        for (const prompt of prompts) send(prompt);
        request.onControl({
          inject: (message) => {
            if (open === 0 || live.turn !== turn || live.exited || request.signal.aborted) return false;
            turn.given.add(message);
            turn.taking = new Promise((done) => {
              const before = taken;
              const stopTimer = forkTimeoutFiber(TAKE_IN_LIMIT_MS, () => taken?.());
              taken = () => {
                stopTimer();
                taken = undefined;
                before?.();
                done();
              };
            });
            for (const prompt of promptsOf(message.text, message.images)) {
              send(prompt, () => {
                if (turn.given.delete(message)) message.onDropped?.();
              });
            }
            return true;
          },
        });
      });
      const usage = result?.usage;
      const finalStop = result?.stopReason === "max_tokens" ? "max_tokens" : result?.stopReason === "refusal" ? "refusal" : "end_turn";
      // A refusal or cut-off with no message open still reaches the engine as the turn's last stop reason.
      if (finalStop !== "end_turn" && !request.signal.aborted) openMessage(turn, live.currentModel);
      closeMessage(
        turn,
        finalStop,
        usage
          ? {
              input_tokens: Math.max(0, Number(usage.inputTokens ?? 0) - Number(usage.cachedReadTokens ?? 0)),
              output_tokens: Number(usage.outputTokens ?? 0),
              cache_read_input_tokens: Number(usage.cachedReadTokens ?? 0),
            }
          : undefined,
      );
      if (result?.stopReason === "cancelled" || request.signal.aborted) throw new Error("Stopped.");
      settleGiven(turn, "onConsumed");
      request.onEvent({ type: "result", subtype: "success", result: turn.finalText, session_id: sessionId });
      return { text: turn.finalText, sessionId };
    } catch (error) {
      if (isAntigravityAuthRequired(error)) {
        kill(live, "Signed out.");
        await refreshAntigravitySignIn(config.home(), antigravityCliExecutable);
        throw errorWith(ANTIGRAVITY_LOGIN_REQUIRED, ANTIGRAVITY_SIGN_IN_NEEDED);
      }
      if (isAntigravityUsageLimit(error)) {
        throw errorWith(ANTIGRAVITY_USAGE_LIMIT, error instanceof Error ? error.message : String(error));
      }
      throw error;
    } finally {
      request.signal.removeEventListener("abort", onAbort);
      if (live.turn === turn) live.turn = undefined;
      settleGiven(turn, "onDropped");
      turn.closeTimer?.();
      if (procs.get(key) === live && !live.exited) {
        live.idle = forkTimeoutFiber(IDLE_CLOSE_MS, () => kill(live, "Idle."));
      }
    }
  };

  const dropFork = (sessionKey: string) => {
    const copy = forks.get(sessionKey);
    if (!copy) return;
    forks.delete(sessionKey);
    void removeAntigravityFork(copy.home);
  };

  return {
    runTurn,
    /**
     * Copies the conversation `sessionId` for the next turn of `sessionKey` to resume with `fork`. False when it isn't
     * on this computer or can't be copied.
     */
    async fork(sessionKey: string, sessionId: string): Promise<boolean> {
      dropFork(sessionKey);
      const home = await forkAntigravitySession(config.home(), sessionId);
      if (!home) return false;
      forks.set(sessionKey, { sessionId, home });
      return true;
    },
    close(sessionKey: string) {
      dropFork(sessionKey);
      const proc = procs.get(sessionKey);
      if (!proc) return;
      if (proc.turn) {
        proc.rpc.notify("session/cancel", { sessionId: proc.sessionId });
      }
      void proc.rpc.request("session/close", { sessionId: proc.sessionId }).catch(() => undefined);
      kill(proc, "Closed.");
    },
    /** The task's run is over: closes its process now unless a turn is on it (that turn's end arms the idle close). */
    release(sessionKey: string) {
      const proc = procs.get(sessionKey);
      if (!proc || proc.turn || proc.exited) return;
      if (proc.sessionId) void proc.rpc.request("session/close", { sessionId: proc.sessionId }).catch(() => undefined);
      kill(proc, "Finished.");
    },
    closeAll() {
      for (const key of [...forks.keys()]) dropFork(key);
      for (const proc of [...procs.values()]) kill(proc, "Closed.");
      for (const proc of [...stopping]) {
        if (proc.child.exitCode === null && proc.child.signalCode === null) proc.child.kill("SIGTERM");
      }
    },
    liveSessionId(sessionKey: string): string | undefined {
      const proc = procs.get(sessionKey);
      return proc && !proc.exited ? proc.sessionId : undefined;
    },
  };
};

