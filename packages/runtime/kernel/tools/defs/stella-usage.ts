import { BackendClient } from "@stella/contracts/backend/client";
import { AGENT_IDS } from "@stella/contracts/agent-runtime";
import {
  STELLA_USAGE_SEARCH_TERMS,
  STELLA_USAGE_TOOL_DESCRIPTION,
  STELLA_USAGE_TOOL_NAME,
  STELLA_USAGE_TOOL_PARAMETERS,
  stellaUsageText,
} from "@stella/contracts/account-standing";
import type { ToolDefinition } from "../types.js";

export const createStellaUsageTool = (options: {
  getCloudBackendAuth?: () => { baseUrl: string; authToken: string } | null;
}): ToolDefinition => ({
  name: STELLA_USAGE_TOOL_NAME,
  label: "Stella usage",
  workingText: "Checking Stella usage",
  description: STELLA_USAGE_TOOL_DESCRIPTION,
  parameters: STELLA_USAGE_TOOL_PARAMETERS,
  replay: "safe",
  agentTypes: [AGENT_IDS.ORCHESTRATOR],
  demoted: { searchTerms: STELLA_USAGE_SEARCH_TERMS },
  execute: async () => {
    const auth = options.getCloudBackendAuth?.();
    if (!auth) return { result: "The user isn't signed in to a Stella account, so there is no Stella plan or usage." };
    const client = new BackendClient({ baseUrl: auth.baseUrl, getToken: async () => auth.authToken });
    try {
      return { result: stellaUsageText(await client.read("billing.status", {}, { timeoutMs: 15_000 }), Date.now()) };
    } catch (error) {
      return { error: error instanceof Error ? error.message : "Couldn't read Stella usage." };
    }
  },
});