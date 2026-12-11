import { AGENT_IDS } from "@stella/contracts/agent-runtime";
import type { StepOp, TaskStep } from "@stella/contracts/backend/activity";
import { BackendClient } from "@stella/contracts/backend/client";
import type { ToolContext, ToolDefinition } from "../types.js";
import { STEPS_TOOL_DESCRIPTION, STEPS_TOOL_NAME, STEPS_TOOL_PARAMETERS, stepsArgsToOps, stepsResultText } from "./activity-def.js";

/** Where a host sends a task's step ops (the account's activity store). */
export type ActivityWriter = {
  steps(args: { conversationId: string; agentId: string; ops: StepOp[] }): Promise<{ steps: TaskStep[] }>;
};

/** A computer's activity writer: the account's store while signed in, else the computer's own. */
export const cloudSessionActivityWriter = (
  getCloudBackendAuth: () => { baseUrl: string; authToken: string } | null,
): ActivityWriter => {
  const withClient = async <T>(run: (client: BackendClient) => Promise<T>): Promise<T> => {
    const auth = getCloudBackendAuth();
    if (!auth) throw new Error("Steps aren't available yet: Stella is still starting.");
    const client = new BackendClient({ baseUrl: auth.baseUrl, getToken: async () => getCloudBackendAuth()?.authToken ?? auth.authToken });
    try {
      return await run(client);
    } finally {
      client.dispose();
    }
  };
  return {
    steps: (args) => withClient((client) => client.call("activity.steps", args)),
  };
};

const failure = (error: unknown) => ({ error: error instanceof Error ? error.message : String(error) });

export const createStepsTool = (writer: ActivityWriter): ToolDefinition => ({
  name: STEPS_TOOL_NAME,
  label: "Steps",
  description: STEPS_TOOL_DESCRIPTION,
  parameters: STEPS_TOOL_PARAMETERS,
  replay: "safe",
  agentTypes: [AGENT_IDS.GENERAL],
  execute: async (args, context: ToolContext) => {
    const ops = stepsArgsToOps(args);
    if ("error" in ops) return { error: ops.error };
    const agentId = context.agentId;
    if (!context.conversationId || !agentId) return { error: "Steps are for tasks." };
    try {
      const { steps } = await writer.steps({ conversationId: context.conversationId, agentId, ops });
      return { result: stepsResultText(steps) };
    } catch (error) {
      return failure(error);
    }
  },
});
