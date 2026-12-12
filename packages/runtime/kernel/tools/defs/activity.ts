import { AGENT_IDS } from "@stella/contracts/agent-runtime";
import type { StepOp, TaskStep, TraceUpdate } from "@stella/contracts/backend/activity";
import { BackendClient } from "@stella/contracts/backend/client";
import type { ToolDefinition } from "../types.js";
import { STEPS_TOOL_DESCRIPTION, STEPS_TOOL_NAME, STEPS_TOOL_PARAMETERS, stepsArgsToOps, stepsResultText } from "./activity-def.js";

export type ActivityWriter = {
  steps(args: { conversationId: string; agentId: string; ops: StepOp[] }): Promise<{ steps: TaskStep[] }>;
  trace(args: { conversationId: string; agentId: string } & TraceUpdate): Promise<unknown>;
};

export const cloudSessionActivityWriter = (
  getCloudBackendAuth: () => { baseUrl: string; authToken: string } | null,
): ActivityWriter => {
  const withClient = async <T>(run: (client: BackendClient) => Promise<T>): Promise<T> => {
    const auth = getCloudBackendAuth();
    if (!auth) throw new Error("Activity isn't available yet: Stella is still starting.");
    const client = new BackendClient({ baseUrl: auth.baseUrl, getToken: async () => getCloudBackendAuth()?.authToken ?? auth.authToken });
    try {
      return await run(client);
    } finally {
      client.dispose();
    }
  };
  return {
    steps: (args) => withClient((client) => client.call("activity.steps", args)),
    trace: (args) => withClient((client) => client.call("activity.trace", args)),
  };
};

export const createStepsTool = (writer: Pick<ActivityWriter, "steps">): ToolDefinition => ({
  name: STEPS_TOOL_NAME,
  label: "Steps",
  description: STEPS_TOOL_DESCRIPTION,
  parameters: STEPS_TOOL_PARAMETERS,
  replay: "safe",
  agentTypes: [AGENT_IDS.GENERAL],
  execute: async (args, { agentType, conversationId, agentId }) => {
    if (agentType !== AGENT_IDS.GENERAL || !conversationId || !agentId) return { error: "Steps are for tasks." };
    const ops = stepsArgsToOps(args);
    if ("error" in ops) return ops;
    try {
      const { steps } = await writer.steps({ conversationId, agentId, ops });
      return { result: stepsResultText(steps) };
    } catch (error) {
      return { error: error instanceof Error ? error.message : String(error) };
    }
  },
});
