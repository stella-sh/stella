import { createHash } from "node:crypto";
import { StringDecoder } from "node:string_decoder";
import path from "node:path";
import {
  TOOL_RESULT_AUTHORIZED_IMAGES,
  type AuthorizedToolImage,
  type ToolContext,
  type ToolResult,
} from "@stella/runtime/kernel/tools/types.js";
import { CLOUD_HOST_STATE } from "./cloud-process-isolation.js";
import {
  BACKGROUND_WORK_COMMAND_CHARS,
  BACKGROUND_WORK_COMMANDS_MAX,
  type AgentBackgroundWork,
  type CodeWakeAccess,
} from "./code-wake-protocol.js";

/**
 * The code keeper: one long-lived process per cloud agent thread in its container. It owns the thread's `code` kernel
 * (cells, `var` bindings, background code jobs) and its shells, so they outlive the turn that started them, as they
 * do in the desktop runtime. Each turn's executor attaches over a socket, runs its `code` calls there and answers the
 * keeper's broker requests; a job or background command that ends wakes the thread through `/internal/agents/code-wake`.
 */
export const CODE_KEEPER_DIRECTORY = path.join(CLOUD_HOST_STATE, "code-keeper");

/**
 * Full outputs of background work too long for a wake: a root-owned spool the agent's tools can read but not write,
 * under a parent they can't write either (`/run`), so nothing they do can redirect the keeper's writes.
 */
export const CODE_KEEPER_EXIT_LOGS = "/run/stella-background-exits";

export {
  CODE_WAKE_PATH,
  type AgentBackgroundWork,
  type CodeWakeAccess,
  type CodeWakeRequest,
  type CodeWakeResponse,
} from "./code-wake-protocol.js";

export const codeKeeperPaths = (threadId: string) => {
  const id = createHash("sha256").update(threadId).digest("hex").slice(0, 32);
  const base = path.join(CODE_KEEPER_DIRECTORY, id);
  return {
    socket: `${base}.sock`,
    pid: `${base}.sock.pid`,
    log: `${base}.log`,
    /** What its background work is doing, rewritten on each change: a fresh keeper reports from it after a restart. */
    ledger: `${base}.ledger.json`,
    /** A ledger a fresh keeper took over and has not yet reported to its thread. */
    restart: `${base}.restart.json`,
  };
};

export type KeeperBackgroundItem = { sessionId: string; command: string; startedAt: number };

/** The thread's background work: still running, and ended but not yet told to it. */
export type KeeperBackground = {
  running: KeeperBackgroundItem[];
  /** Ended and not yet acknowledged by its task (including one whose wake is on its way). */
  ended: KeeperBackgroundItem[];
  /** This keeper's run and the revision of its background work: what a container hold is fenced by. */
  incarnation?: string;
  revision?: number;
  /** The id a restart notice for this work would carry (`AgentBackgroundWork.restartEventId`). */
  restartEventId?: string;
};

/** The one id of a restart notice for the background work a keeper (by its epoch) left behind. */
export const restartEventIdFor = (threadId: string, epoch: string): string =>
  `restart-shells:${createHash("sha256").update(`${threadId}\u0000${epoch}`).digest("hex").slice(0, 48)}`;

export type SerializedKeeperImage = {
  data: string;
  mimeType: AuthorizedToolImage["mimeType"];
  sourcePath: string;
  alt?: string;
};

export type SerializedKeeperResult = {
  result?: unknown;
  details?: unknown;
  error?: string;
  images?: SerializedKeeperImage[];
};

export type CodeKeeperRequest =
  | {
      t: "attach";
      threadId: string;
      conversationId: string;
      turnId: string;
      wake?: CodeWakeAccess;
      /** Tools the attached turn's conversation runs itself, offered to cells as `tools.<name>` while it is attached. */
      remoteTools?: RemoteToolSpec[];
    }
  | { t: "call"; id: string; name: string; params: Record<string, unknown>; context: ToolContext }
  | { t: "abort"; id: string }
  | { t: "reply"; id: string; ok: true; value: unknown }
  | { t: "reply"; id: string; ok: false; error: string }
  | { t: "status" }
  | { t: "detach" }
  /** The thread was stopped: stop its background work. */
  | { t: "stop" };

export type RemoteToolSpec = { name: string; description: string; parameters: Record<string, unknown> };

export type CodeKeeperRpc =
  | { op: "post"; route: string; body: unknown }
  | { op: "agent-tool"; name: string; args: Record<string, unknown>; callId: string }
  /** One of the attach's `remoteTools`, called from a cell. */
  | { op: "remote-tool"; name: string; args: Record<string, unknown>; callId: string };

export type CodeKeeperEvent =
  | { t: "attached"; fresh: boolean }
  | { t: "update"; id: string; update: SerializedKeeperResult }
  | { t: "result"; id: string; result: SerializedKeeperResult }
  | ({ t: "rpc"; id: string } & CodeKeeperRpc)
  | { t: "status"; background: KeeperBackground }
  | { t: "detached"; background: KeeperBackground }
  | { t: "stopped" }
  | { t: "error"; message: string };

export type PostReply = { status: number; text: string };

export type AgentToolReply = { text: string; isError: boolean };

/** Plain data for the socket: images leave their symbol slot and come back into it on the other side. */
export const serializeKeeperResult = (result: ToolResult): SerializedKeeperResult => {
  const images = result[TOOL_RESULT_AUTHORIZED_IMAGES];
  return {
    ...(result.result !== undefined ? { result: result.result } : {}),
    ...(result.details !== undefined ? { details: result.details } : {}),
    ...(result.error !== undefined ? { error: result.error } : {}),
    ...(images?.length
      ? {
          images: images.map((image) => ({
            data: Buffer.from(image.data).toString("base64"),
            mimeType: image.mimeType,
            sourcePath: image.sourcePath,
            ...(image.alt ? { alt: image.alt } : {}),
          })),
        }
      : {}),
  };
};

export const deserializeKeeperResult = (result: SerializedKeeperResult): ToolResult => ({
  ...(result.result !== undefined ? { result: result.result } : {}),
  ...(result.details !== undefined ? { details: result.details } : {}),
  ...(result.error !== undefined ? { error: result.error } : {}),
  ...(result.images?.length
    ? {
        [TOOL_RESULT_AUTHORIZED_IMAGES]: result.images.map((image) => ({
          data: new Uint8Array(Buffer.from(image.data, "base64")),
          mimeType: image.mimeType,
          sourcePath: image.sourcePath,
          ...(image.alt ? { alt: image.alt } : {}),
        })),
      }
    : {}),
});

/** Newline-delimited JSON frames on a socket. */
export const frameReader = (onFrame: (frame: unknown) => void): ((chunk: Buffer) => void) => {
  let buffered = "";
  // A character split across two reads is held until its last byte arrives.
  const decoder = new StringDecoder("utf8");
  return (chunk) => {
    buffered += decoder.write(chunk);
    let at = buffered.indexOf("\n");
    while (at >= 0) {
      const line = buffered.slice(0, at);
      buffered = buffered.slice(at + 1);
      if (line.trim()) {
        try {
          onFrame(JSON.parse(line) as unknown);
        } catch {}
      }
      at = buffered.indexOf("\n");
    }
  };
};

const clip = (text: string) => {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length > 100 ? `${line.slice(0, 100)}…` : line;
};

/**
 * The background work a detached keeper carries on with, as the run's result reports it: outstanding work (still
 * running, or ended with its wake not yet accepted) holds the container. None when nothing is outstanding.
 */
export const backgroundWorkOf = (work: KeeperBackground): AgentBackgroundWork | undefined => {
  const outstanding = work.running.length + work.ended.length;
  if (outstanding === 0 || !work.restartEventId || work.incarnation === undefined || work.revision === undefined) {
    return undefined;
  }
  return {
    running: outstanding,
    // Already redacted by the keeper.
    commands: work.running
      .slice(0, BACKGROUND_WORK_COMMANDS_MAX)
      .map((item) => item.command.replace(/\s+/gu, " ").trim().slice(0, BACKGROUND_WORK_COMMAND_CHARS)),
    restartEventId: work.restartEventId,
    incarnation: work.incarnation,
    revision: work.revision,
  };
};

/** What can still wake a thread with background work, in the words the desktop uses for its wakers. */
export const backgroundWakers = (background: KeeperBackground): string[] => [
  ...background.running.map((item) => `your background command \`${clip(item.command)}\``),
  ...background.ended.map((item) => `your background command \`${clip(item.command)}\`, which just ended`),
];
