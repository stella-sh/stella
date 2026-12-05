import { AGENT_IDS } from "@stella/contracts/agent-runtime";
import { handleSchedule, type ScheduleToolOptions } from "../schedule.js";
import type { ToolDefinition } from "../types.js";
import { SCHEDULE_SEARCH_TERMS, SCHEDULE_TOOL_DESCRIPTOR } from "./schedule-manage-def.js";

export const createScheduleTool = (options: ScheduleToolOptions): ToolDefinition => ({
  ...SCHEDULE_TOOL_DESCRIPTOR,
  replay: "unsafe",
  agentTypes: [AGENT_IDS.ORCHESTRATOR, AGENT_IDS.GENERAL],
  demoted: { searchTerms: SCHEDULE_SEARCH_TERMS },
  execute: async (args, context) => {
    try {
      return await handleSchedule(options, args, context);
    } catch (error) {
      return { error: (error as Error).message };
    }
  },
});