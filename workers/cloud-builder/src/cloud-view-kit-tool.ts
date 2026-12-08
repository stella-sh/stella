import type { TSchema } from "@sinclair/typebox";
import {
  VIEW_KIT_TOOL_DESCRIPTION,
  VIEW_KIT_TOOL_NAME,
  VIEW_KIT_TOOL_PARAMETERS,
  VIEW_KIT_TOOL_REPLAY,
  VIEW_KIT_TOOL_SEARCH_TERMS,
  viewKitAnswer,
} from "@stella/runtime/kernel/tools/defs/view-kit-def.js";
import type { CloudCodeSourceAgentTool } from "./cloud-code-tool.js";

export const createCloudViewKitTool = (): CloudCodeSourceAgentTool => ({
  name: VIEW_KIT_TOOL_NAME,
  replay: VIEW_KIT_TOOL_REPLAY,
  label: "View kit",
  description: VIEW_KIT_TOOL_DESCRIPTION,
  parameters: VIEW_KIT_TOOL_PARAMETERS as unknown as TSchema,
  demoted: { searchTerms: VIEW_KIT_TOOL_SEARCH_TERMS },
  execute: async (_toolCallId, params) => {
    const answer = await viewKitAnswer((params ?? {}) as Record<string, unknown>);
    return answer.ok
      ? { content: [{ type: "text", text: answer.text }], details: null }
      : { content: [{ type: "text", text: answer.error }], details: null, isError: true };
  },
});