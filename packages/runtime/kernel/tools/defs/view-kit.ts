import { AGENT_IDS } from "@stella/contracts/agent-runtime";
import type { ToolDefinition } from "../types.js";
import {
  VIEW_KIT_TOOL_DESCRIPTION,
  VIEW_KIT_TOOL_NAME,
  VIEW_KIT_TOOL_PARAMETERS,
  VIEW_KIT_TOOL_REPLAY,
  VIEW_KIT_TOOL_SEARCH_TERMS,
  viewKitAnswer,
} from "./view-kit-def.js";

export const createViewKitTool = (): ToolDefinition => ({
  name: VIEW_KIT_TOOL_NAME,
  replay: VIEW_KIT_TOOL_REPLAY,
  agentTypes: [AGENT_IDS.ORCHESTRATOR],
  demoted: { searchTerms: VIEW_KIT_TOOL_SEARCH_TERMS },
  description: VIEW_KIT_TOOL_DESCRIPTION,
  parameters: VIEW_KIT_TOOL_PARAMETERS,
  execute: async (args) => {
    const answer = await viewKitAnswer(args);
    return answer.ok ? { result: answer.text } : { error: answer.error };
  },
});