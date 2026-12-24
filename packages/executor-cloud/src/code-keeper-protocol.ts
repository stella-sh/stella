import { createHash } from "node:crypto";
import { StringDecoder } from "node:string_decoder";
import path from "node:path";
import {
  TOOL_RESULT_AUTHORIZED_IMAGES,
  TOOL_RESULT_BROWSER_VALUES,
  type AuthorizedToolImage,
  type ToolContext,
  type ToolResult,
} from "@stella/runtime/kernel/tools/types.js";
import { CLOUD_HOST_STATE } from "./cloud-process-isolation.js";
import {
  BACKGROUND_WORK_COMMAND_CHARS,
  BACKGROUND_WORK_COMMANDS_MAX,
  backgroundWorkName,
  type AgentBackgroundWork,
  type CodeWakeAccess,
} from "./code-wake-protocol.js";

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
    ledger: `${base}.ledger.json`,
    restart: `${base}.restart.json`,
  };
};

export type KeeperBackgroundItem = { sessionId: string; command: string; startedAt: number };

export type KeeperBackground = {
  running: KeeperBackgroundItem[];
  ended: KeeperBackgroundItem[];
  incarnation?: string;
  revision?: number;
  restartEventId?: string;
};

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
  browserValues?: readonly string[];
};

export type CodeKeeperRequest =
  | {
      t: "attach";
      threadId: string;
      conversationId: string;
      turnId: string;
      wake?: CodeWakeAccess;
      remoteTools?: RemoteToolSpec[];
      /** This task's cards may outlive the call that showed them (contracts UserAskWaiting). */
      cardsOutliveCalls?: true;
    }
  | { t: "call"; id: string; name: string; params: Record<string, unknown>; context: ToolContext }
  | { t: "abort"; id: string }
  | { t: "reply"; id: string; ok: true; value: unknown }
  | { t: "reply"; id: string; ok: false; error: string }
  | { t: "status" }
  | { t: "detach" }
  | { t: "stop" };

export type RemoteToolSpec = { name: string; description: string; parameters: Record<string, unknown> };

export type CodeKeeperRpc =
  | { op: "post"; route: string; body: unknown }
  | { op: "agent-tool"; name: string; args: Record<string, unknown>; callId: string }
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

export const serializeKeeperResult = (result: ToolResult): SerializedKeeperResult => {
  const images = result[TOOL_RESULT_AUTHORIZED_IMAGES];
  const browserValues = result[TOOL_RESULT_BROWSER_VALUES];
  return {
    ...(result.result !== undefined ? { result: result.result } : {}),
    ...(result.details !== undefined ? { details: result.details } : {}),
    ...(result.error !== undefined ? { error: result.error } : {}),
    ...(browserValues?.length ? { browserValues } : {}),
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
  ...(result.browserValues?.length
    ? { [TOOL_RESULT_BROWSER_VALUES]: result.browserValues }
    : {}),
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

export const frameReader = (onFrame: (frame: unknown) => void): ((chunk: Buffer) => void) => {
  let buffered = "";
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

export const backgroundWorkOf = (work: KeeperBackground): AgentBackgroundWork | undefined => {
  const outstanding = work.running.length + work.ended.length;
  if (outstanding === 0 || !work.restartEventId || work.incarnation === undefined || work.revision === undefined) {
    return undefined;
  }
  return {
    running: outstanding,
    commands: work.running
      .slice(0, BACKGROUND_WORK_COMMANDS_MAX)
      .map((item) => item.command.replace(/\s+/gu, " ").trim().slice(0, BACKGROUND_WORK_COMMAND_CHARS)),
    restartEventId: work.restartEventId,
    incarnation: work.incarnation,
    revision: work.revision,
  };
};

export const backgroundWakers = (background: KeeperBackground): string[] => [
  ...background.running.map((item) => backgroundWorkName(clip(item.command))),
  ...background.ended.map((item) => `your background command \`${clip(item.command)}\`, which just ended`),
];
