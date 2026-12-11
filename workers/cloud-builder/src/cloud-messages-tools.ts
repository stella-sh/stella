import type { TSchema } from "@sinclair/typebox";
import {
  cleanDrivePath,
  drivePathUnder,
  MESSAGES_SEARCH_TERMS,
  MESSAGES_TOOL_DESCRIPTOR,
  runMessagesTool,
} from "@stella/runtime/kernel/tools/defs/messages-tool-def.js";
import type { CloudCodeSourceAgentTool } from "./cloud-code-tool.js";
import type { OwnerInternalCall } from "./owner-store/registry.js";
import { WORLD_ROOT } from "./workspace.js";

const WORLD_DRIVE = `${WORLD_ROOT}/drive`;

export const createCloudMessagesTool = (context: {
  ownerInternal: OwnerInternalCall;
  conversationId: string;
  task?: string;
  /** The messages agent of an @stella mention (MESSAGES_AGENT_TOOLS): Drive files only, no Views. */
  replyOnly?: true;
}): CloudCodeSourceAgentTool => ({
  name: MESSAGES_TOOL_DESCRIPTOR.name,
  label: MESSAGES_TOOL_DESCRIPTOR.label,
  workingText: MESSAGES_TOOL_DESCRIPTOR.workingText,
  description: MESSAGES_TOOL_DESCRIPTOR.description,
  parameters: MESSAGES_TOOL_DESCRIPTOR.parameters as unknown as TSchema,
  demoted: { searchTerms: MESSAGES_SEARCH_TERMS },
  replay: "keyed",
  execute: async (toolCallId, params) => {
    try {
      const text = await runMessagesTool(params, {
        call: async (name, args) => await context.ownerInternal(name, args),
        drivePath: (path) =>
          path.trim().startsWith(`${WORLD_DRIVE}/`) || path.trim().startsWith("stella://drive/")
            ? drivePathUnder(WORLD_DRIVE, path.trim())
            : cleanDrivePath(path.trim()),
        conversationId: context.conversationId,
        clientId: `stella:${toolCallId}`,
        ...(context.task ? { task: context.task } : {}),
        ...(context.replyOnly ? { replyOnly: true } : {}),
      });
      return { content: [{ type: "text", text }], details: null };
    } catch (error) {
      return { content: [{ type: "text", text: error instanceof Error ? error.message : "Messages failed." }], details: null, isError: true };
    }
  },
});