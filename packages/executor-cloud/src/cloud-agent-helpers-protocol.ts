export const CLOUD_AGENT_HELPERS_PATH = "/api/cloud/agent-helpers";

export const CLOUD_AGENT_HELPER_TOOLS = ["spawn_agent", "stop_agent"] as const;

export const CLOUD_THREAD_HISTORY = "thread_history";

export type CloudAgentHelperTool = (typeof CLOUD_AGENT_HELPER_TOOLS)[number] | typeof CLOUD_THREAD_HISTORY;

export const isCloudAgentHelperTool = (name: string): name is CloudAgentHelperTool =>
  (CLOUD_AGENT_HELPER_TOOLS as readonly string[]).includes(name) || name === CLOUD_THREAD_HISTORY;

export type CloudAgentHelpersRequest = {
  turnId: string;
  callId: string;
  name: CloudAgentHelperTool;
  args: Record<string, unknown>;
};

export type CloudAgentHelpersResponse = { ok: true; text: string } | { ok: false; error: string };
