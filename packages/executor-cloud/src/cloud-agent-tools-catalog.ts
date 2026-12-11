import { CONTEXT_HANDOFF_TOOL } from "@stella/contracts/context-handoff";
import { WORKER_CODE_DESCRIPTION } from "@stella/contracts/worker-code-mode";
import { resolveClaudeCodeToolSet } from "@stella/runtime/kernel/integrations/claude-code-native-tools.js";
import { buildDemotedCodeSuffix, fitCodeDescriptionForClaudeCode } from "@stella/runtime/kernel/tools/code-catalog.js";
import { createToolHost, type ToolHost } from "@stella/runtime/kernel/tools/host.js";
import type { ToolMetadata } from "@stella/runtime/kernel/tools/types.js";
import {
  REQUEST_SECURE_INPUT_CLOUD_DESCRIPTION,
  USE_SECURE_VALUE_CLOUD_DESCRIPTION,
  USE_SECURE_VALUE_CLOUD_PARAMETERS,
} from "@stella/runtime/kernel/tools/defs/secure-input.js";
import { cloudGeneralToolNames } from "./cloud-general-tools.js";
import { cloudAgentMessageTool } from "./cloud-agent-message.js";
import { cloudAgentHandoffTool } from "./cloud-agent-handoff.js";
import { CLOUD_HOST_STATE } from "./cloud-process-isolation.js";
import { resolveOfficeBinPath } from "./cloud-tool-workspace.js";
import { WORLD_ROOT } from "./workspace-paths.js";

const notHere = (): never => {
  throw new Error("This tool host only describes the catalog; tools run in the thread's code keeper.");
};

/** A tool host that only lists the cloud catalog (its tools run in the thread's code keeper, `code-keeper.ts`). */
export const cloudCatalogToolHost = (conversationId: string): ToolHost => {
  const officeBinPath = resolveOfficeBinPath();
  return createToolHost({
    stellaAppDir: WORLD_ROOT,
    stellaDataDir: CLOUD_HOST_STATE,
    recoverStaleSecrets: false,
    enableShellShims: false,
    allowCloudCode: true,
    cloudBrowser: { methods: [], awaitsUser: () => false, call: async () => notHere() },
    codeConnectClient: {
      discover: async () => notHere(),
      connectors: async () => notHere(),
      addMcp: async () => notHere(),
      remove: async () => notHere(),
      tools: async () => notHere(),
      callTool: async () => notHere(),
    },
    ...(officeBinPath ? { stellaOfficeBinPath: officeBinPath } : {}),
    askUser: async () => notHere(),
    requestSecureInput: async () => notHere(),
    useSecureValue: async () => notHere(),
    viewConversationId: conversationId,
    publishView: async () => notHere(),
    setViewData: async () => notHere(),
    lookupView: async () => notHere(),
    activityWriter: { steps: async () => notHere() },
    agentHistoryQuery: async () => notHere(),
    webSearch: async () => notHere(),
  });
};

/** What differs for code in Stella's cloud: no computer use (`sky`) and no helpers of its own. */
const CLOUD_CODE_NOTE =
  "In Stella's cloud there is no `sky` (computer use), and `spawn_agent`, `agent_status` and `stop_agent` aren't available: ask your starter with `send_message` for a helper.";

const forCloud = (tool: ToolMetadata): ToolMetadata =>
  tool.name === "request_secure_input"
    ? { ...tool, description: REQUEST_SECURE_INPUT_CLOUD_DESCRIPTION }
    : tool.name === "use_secure_value"
      ? {
          ...tool,
          description: USE_SECURE_VALUE_CLOUD_DESCRIPTION,
          parameters: USE_SECURE_VALUE_CLOUD_PARAMETERS as ToolMetadata["parameters"],
        }
      : tool;

/**
 * The tools a cloud agent turn offers its Claude Code model, shared by live turns (`agent-turn.ts`) and spare
 * prewarming (`prewarm-claude-keeper.ts`) so `toolCatalogHash`, `claudeToolNames` and `nativeTools` are byte-for-byte
 * identical. A worker runs in code mode, as on a computer: its model is offered `code` and `send_message` and no
 * built-ins, and every other tool is `tools.<name>` inside `code`. The part of `code`'s description Claude Code would
 * cut off goes into the system prompt (`codePrompt`, appended to it by the caller).
 */
/** The agent tools a cloud worker's cells reach (`tools.<name>`), run by its turn's executor. */
const CLOUD_CODE_AGENT_TOOLS = ["send_message", "switch_to", CONTEXT_HANDOFF_TOOL] as const;

export const resolveCloudAgentToolCatalog = (toolHost: Pick<ToolHost, "getToolCatalog">) => {
  const byName = new Map(
    toolHost.getToolCatalog("general", { agentEngine: "claude_code_local" }).map((tool) => [tool.name, tool]),
  );
  const inCode = cloudGeneralToolNames()
    .filter((name) => name !== "code")
    .map((name) => byName.get(name))
    .filter((tool): tool is ToolMetadata => Boolean(tool))
    .map(forCloud)
    // The cloud's context handoff, reached like the rest as `tools.handoff({ notes })`.
    .concat(cloudAgentHandoffTool);
  const code = byName.get("code");
  if (!code) throw new Error("The cloud tool catalog has no code tool.");
  const codeTool: ToolMetadata = {
    ...code,
    description: `${WORKER_CODE_DESCRIPTION} ${CLOUD_CODE_NOTE}${buildDemotedCodeSuffix(inCode)}`,
  };
  const claudeToolSet = resolveClaudeCodeToolSet({ role: "worker", catalog: [codeTool], builtinsOff: true });
  // The model's two tools, as on a computer: `code` and `send_message`.
  const fitted = fitCodeDescriptionForClaudeCode([...claudeToolSet.tools, cloudAgentMessageTool], "");
  return {
    claudeToolSet,
    cloudToolMetadata: fitted.tools,
    /** Every tool a cell may call as `tools.<name>`; the agent tools among them run in the executor. */
    codeToolNames: [...cloudGeneralToolNames(), ...CLOUD_CODE_AGENT_TOOLS],
    codePrompt: fitted.systemPrompt.trim(),
  };
};

/** The system prompt with `code`'s documentation that didn't fit its tool description. */
export const withCodePrompt = (systemPrompt: string, codePrompt: string): string =>
  codePrompt ? `${systemPrompt.trimEnd()}\n\n${codePrompt}` : systemPrompt;
