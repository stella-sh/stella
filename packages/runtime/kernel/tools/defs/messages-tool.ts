import { readFile, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { BackendClient } from "@stella/contracts/backend/client";
import { MESSAGES_AGENT_TYPE } from "@stella/contracts/messages-agent";
import type { NativeApiHttpResult } from "@stella/contracts/native-api-tools";
import type { ToolDefinition, ToolHostOptions } from "../types.js";
import { toolCallIdentity } from "../types.js";
import {
  drivePathFromLink,
  drivePathUnder,
  MESSAGES_SEARCH_TERMS,
  MESSAGES_TOOL_DESCRIPTOR,
  runMessagesTool,
  type MessagesLocalFile,
  type MessagesToolCallName,
} from "./messages-tool-def.js";

export type MessagesToolOptions = Pick<
  ToolHostOptions,
  "getCloudBackendAuth" | "requestMessages" | "mediaFileRoots" | "viewConversationId"
> & { stellaDataDir: string };

const nativeBody = (result: NativeApiHttpResult): unknown => {
  if (result.status >= 200 && result.status < 300) return result.body;
  const error = (result.body as { error?: unknown } | null)?.error;
  throw new Error(typeof error === "string" && error ? error : `Messages failed (${result.status}).`);
};

const expandHome = (value: string): string =>
  value === "~" ? os.homedir() : value.startsWith("~/") ? path.join(os.homedir(), value.slice(2)) : value;

export const createMessagesTool = (options: MessagesToolOptions): ToolDefinition => {
  const driveRoot = options.mediaFileRoots?.drive ?? path.join(options.stellaDataDir, "drive");
  const driveBase = path.resolve(driveRoot);
  const readLocal = async (wanted: string): Promise<MessagesLocalFile | null> => {
    const isLink = wanted.trim().startsWith("stella://drive/");
    const linked = isLink ? drivePathFromLink(wanted) : null;
    if (isLink && !linked) return null;
    const candidate = linked ? path.resolve(driveBase, linked) : expandHome(wanted.trim());
    if (!path.isAbsolute(candidate)) return null;
    if (linked && !candidate.startsWith(`${driveBase}${path.sep}`)) return null;
    const info = await stat(candidate).catch(() => null);
    if (!info?.isFile()) return null;
    return { name: path.basename(candidate), bytes: new Uint8Array(await readFile(candidate)) };
  };
  return {
    ...MESSAGES_TOOL_DESCRIPTOR,
    parameters: MESSAGES_TOOL_DESCRIPTOR.parameters as unknown as Record<string, unknown>,
    demoted: { searchTerms: MESSAGES_SEARCH_TERMS },
    replay: "keyed",
    execute: async (rawArgs, context, extras) => {
      let call: ((name: MessagesToolCallName, args: Record<string, unknown>) => Promise<unknown>) | null = null;
      if (options.requestMessages) {
        const request = options.requestMessages;
        call = async (name, args) => nativeBody(await request({ op: "call", name, args }, extras?.signal));
      } else {
        const auth = options.getCloudBackendAuth?.();
        if (auth) {
          const client = new BackendClient({ baseUrl: auth.baseUrl, getToken: async () => auth.authToken });
          call = async (name, args) => await client.call(name, args as never);
        }
      }
      if (!call) return { error: "Messages needs Stella signed in to an account here." };
      const conversationId = options.viewConversationId ?? context.conversationId;
      try {
        const result = await runMessagesTool(rawArgs, {
          call,
          drivePath: (wanted) => {
            const expanded = expandHome(wanted.trim());
            return drivePathUnder(driveBase, path.isAbsolute(expanded) ? path.resolve(expanded) : expanded);
          },
          readLocal,
          upload: async (url, headers, bytes, contentType) => {
            const response = await fetch(url, {
              method: "PUT",
              headers: { "content-type": contentType, ...headers },
              body: bytes,
              ...(extras?.signal ? { signal: extras.signal } : {}),
            });
            if (!response.ok) throw new Error(`The file upload failed (${response.status}).`);
          },
          ...(conversationId ? { conversationId } : {}),
          clientId: `stella:${toolCallIdentity(context)}`,
          ...(context.agentId && context.agentType !== "orchestrator" ? { task: context.agentId } : {}),
          ...(context.agentType === MESSAGES_AGENT_TYPE ? { replyOnly: true } : {}),
        });
        return { result };
      } catch (error) {
        return { error: error instanceof Error ? error.message : "Messages failed." };
      }
    },
  };
};