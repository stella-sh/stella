import type { ToolMetadata, ToolResult } from "@stella/runtime/kernel/tools/types.js";
import { AGENT_WORKSPACE_CHOICES } from "@stella/contracts/turn-plane/turn-start";
import {
  CLOUD_AGENT_HELPERS_PATH,
  type CloudAgentHelperTool,
  type CloudAgentHelpersRequest,
  type CloudAgentHelpersResponse,
} from "./cloud-agent-helpers-protocol.js";

export { CLOUD_AGENT_HELPER_TOOLS, isCloudAgentHelperTool } from "./cloud-agent-helpers-protocol.js";

export const cloudSpawnAgentTool: ToolMetadata = {
  name: "spawn_agent",
  description:
    "Start a background agent. It sees your brief and the user's standing rules, never this conversation. Returns its thread_id at once; its final report arrives as a new message after your turn ends, never during it.",
  parameters: {
    type: "object",
    properties: {
      description: {
        type: "string",
        description: "The agent's name: the work it is given (\"Mom's birthday video\"). Distinguishing words first.",
      },
      prompt: { type: "string", description: "The brief: the request and what the agent can't know." },
      model: {
        type: "string",
        description:
          "Omit to use the configured model. Otherwise `stella/default`, `<provider>/<model>` on the user's own key or plan (e.g. `codex/gpt-6.2-sol`), or `claude-code` / `claude-code/<model>`; append `:low`, `:medium`, `:high`, `:xhigh` or `:max` for reasoning.",
      },
      destination: {
        type: "string",
        description:
          'Omit (or "cloud") to run it in Stella\'s cloud on a machine of its own. Otherwise a device_id: the agent runs entirely on that computer, with its files, apps, browser, sign-ins and Claude Code. Its reports still come to you. An offline computer is refused and nothing is queued: run the work in the cloud, or tell your starter it has to wait until that computer is back on.',
      },
      workspace: {
        type: "string",
        enum: [...AGENT_WORKSPACE_CHOICES],
        description:
          'Cloud agents only: the size of its container, each with a 20 GB disk. Omitted, it has 1 vCPU and 4 GiB of memory, enough for most work. "large" (2 vCPU, 8 GiB) for building a big repository (a monorepo, a large app); "xl" (4 vCPU, 12 GiB, the largest) for heavy builds, compiles, tests or data work that need the CPU and memory. Larger ones cost more while they run. An agent whose container runs out of memory gets a larger one for its next run.',
      },
    },
    required: ["description", "prompt"],
    additionalProperties: false,
  },
};

export const cloudStopAgentTool: ToolMetadata = {
  name: "stop_agent",
  description:
    "Pause or stop an agent you started at once, with every agent it started, wherever they run. Nothing is lost and it sends no report; a later send_message resumes it where it was.",
  parameters: {
    type: "object",
    properties: { thread_id: { type: "string", description: "The agent's thread_id." } },
    required: ["thread_id"],
    additionalProperties: false,
  },
};

export const cloudAgentHelperTools: readonly ToolMetadata[] = [cloudSpawnAgentTool, cloudStopAgentTool];

export const runCloudAgentHelper = async (
  post: (route: string, body: unknown) => Promise<Response>,
  turnId: string,
  callId: string,
  name: CloudAgentHelperTool,
  args: Record<string, unknown>,
): Promise<ToolResult> => {
  const request: CloudAgentHelpersRequest = { turnId, callId, name, args };
  const response = await post(CLOUD_AGENT_HELPERS_PATH, request).catch(() => undefined);
  const body = (await response?.json().catch(() => null)) as CloudAgentHelpersResponse | null | undefined;
  if (!body || typeof body.ok !== "boolean") {
    return {
      error:
        name === "spawn_agent"
          ? `Stella's cloud didn't answer (${response?.status ?? "no response"}), so the agent may or may not have started. Look for it in history.threads() before starting it again.`
          : `Stella's cloud didn't answer (${response?.status ?? "no response"}). Try again.`,
    };
  }
  return body.ok ? { result: body.text } : { error: body.error };
};