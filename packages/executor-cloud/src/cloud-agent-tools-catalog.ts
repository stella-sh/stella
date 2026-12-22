import { CONTEXT_HANDOFF_TOOL } from "@stella/contracts/context-handoff";
import { STELLA_FIRST_TOOLS } from "@stella/contracts/stella-first";
import { type CodeAgentToolSpec, WORKER_CODE_DESCRIPTION } from "@stella/contracts/worker-code-mode";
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
import { cloudAgentMoveTool } from "./cloud-agent-move.js";
import { CLOUD_AGENT_HELPER_TOOLS, cloudAgentHelperTools } from "./cloud-agent-helpers.js";
import { CLOUD_HOST_STATE } from "./cloud-process-isolation.js";
import { resolveOfficeBinPath } from "./cloud-tool-workspace.js";
import { WORLD_ROOT } from "./workspace-paths.js";

const notHere = (): never => {
  throw new Error("This tool host only describes the catalog; tools run in the thread's code keeper.");
};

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
    removeView: async () => notHere(),
    savedView: async () => notHere(),
    activityWriter: { steps: async () => notHere(), trace: async () => notHere() },
    agentHistoryQuery: async () => notHere(),
    webSearch: async () => notHere(),
  });
};

const CLOUD_CODE_NOTE = "In Stella's cloud there is no `sky` (computer use).";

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

const CLOUD_CODE_AGENT_TOOLS = ["send_message", "switch_to", CONTEXT_HANDOFF_TOOL, ...CLOUD_AGENT_HELPER_TOOLS] as const;

export const resolveCloudAgentToolCatalog = (toolHost: Pick<ToolHost, "getToolCatalog">) => {
  const byName = new Map(
    toolHost.getToolCatalog("general", { agentEngine: "claude_code_local" }).map((tool) => [tool.name, tool]),
  );
  const inCode = cloudGeneralToolNames()
    .filter((name) => name !== "code")
    .map((name) => byName.get(name))
    .filter((tool): tool is ToolMetadata => Boolean(tool))
    .map(forCloud)
    .concat(cloudAgentHandoffTool)
    .concat(cloudAgentHelperTools);
  const cardTools = inCode.filter((tool) => STELLA_FIRST_TOOLS.includes(tool.name));
  const code = byName.get("code");
  if (!code) throw new Error("The cloud tool catalog has no code tool.");
  const codeTool: ToolMetadata = {
    ...code,
    description: `${WORKER_CODE_DESCRIPTION} ${CLOUD_CODE_NOTE}${buildDemotedCodeSuffix(inCode)}`,
  };
  const claudeToolSet = resolveClaudeCodeToolSet({ role: "worker", catalog: [codeTool], builtinsOff: true });
  const fitted = fitCodeDescriptionForClaudeCode([...claudeToolSet.tools, cloudAgentMessageTool], "");
  return {
    claudeToolSet,
    cloudToolMetadata: fitted.tools,
    codeToolNames: [...cloudGeneralToolNames(), ...CLOUD_CODE_AGENT_TOOLS],
    // Cards are agent tools so this turn shows them to Stella first (cloud-stella-first.ts).
    codeAgentTools: [cloudAgentMessageTool, cloudAgentMoveTool, cloudAgentHandoffTool, ...cardTools].map(
      (tool): CodeAgentToolSpec => ({ name: tool.name, description: tool.description, parameters: tool.parameters }),
    ),
    codePrompt: fitted.systemPrompt.trim(),
  };
};

export const withCodePrompt = (systemPrompt: string, codePrompt: string): string =>
  codePrompt ? `${systemPrompt.trimEnd()}\n\n${codePrompt}` : systemPrompt;
