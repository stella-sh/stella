import type { TSchema } from "@sinclair/typebox";
import type { BillingStatus } from "@stella/contracts/backend/billing";
import {
  STELLA_USAGE_SEARCH_TERMS,
  STELLA_USAGE_TOOL_DESCRIPTION,
  STELLA_USAGE_TOOL_NAME,
  STELLA_USAGE_TOOL_PARAMETERS,
  stellaUsageText,
} from "@stella/contracts/account-standing";
import type { CloudCodeSourceAgentTool } from "./cloud-code-tool.js";
import type { OwnerInternalCall } from "./owner-store/registry.js";

export const createCloudStellaUsageTool = (context: { ownerInternal: OwnerInternalCall }): CloudCodeSourceAgentTool => ({
  name: STELLA_USAGE_TOOL_NAME,
  label: "Stella usage",
  workingText: "Checking Stella usage",
  description: STELLA_USAGE_TOOL_DESCRIPTION,
  parameters: STELLA_USAGE_TOOL_PARAMETERS as unknown as TSchema,
  replay: "safe",
  demoted: { searchTerms: STELLA_USAGE_SEARCH_TERMS },
  execute: async () => {
    try {
      const status = (await context.ownerInternal("billing.status", {})) as BillingStatus;
      return { content: [{ type: "text", text: stellaUsageText(status, Date.now()) }], details: null };
    } catch (error) {
      return {
        content: [{ type: "text", text: error instanceof Error ? error.message : "Couldn't read Stella usage." }],
        details: null,
        isError: true,
      };
    }
  },
});