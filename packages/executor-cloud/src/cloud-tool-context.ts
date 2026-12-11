import type { CodeAgentToolSpec } from "@stella/contracts/worker-code-mode";
import type { ToolContext } from "@stella/runtime/kernel/tools/types.js";
import { CLOUD_TOOL_PROCESS_IDENTITY } from "./cloud-process-isolation.js";
import { DRIVE_VIEW_ROOT } from "./drive-view.js";

export const cloudAgentToolContext = (args: {
  threadId: string;
  workspaceRoot: string;
  workspaceStateDir: string;
  toolHome: string;
  requestId?: string;
  allowedToolNames?: readonly string[];
  codeAgentTools?: readonly CodeAgentToolSpec[];
}): ToolContext => ({
  ...(args.allowedToolNames
    ? { allowedToolNames: [...args.allowedToolNames] }
    : {}),
  ...(args.codeAgentTools ? { codeAgentTools: args.codeAgentTools } : {}),
  executionHost: "sandbox",
  conversationId: args.threadId,
  deviceId: "cloud",
  requestId: args.requestId ?? crypto.randomUUID(),
  agentType: "general",
  workingDirectory: args.workspaceRoot,
  stellaAppDir: args.workspaceRoot,
  stellaDataDir: args.workspaceStateDir,
  toolWorkspaceRoot: args.workspaceRoot,
  toolStateRoot: args.toolHome,
  storageMode: "cloud",
  toolProcessIdentity: {
    ...CLOUD_TOOL_PROCESS_IDENTITY,
    home: args.workspaceRoot,
  },
  toolIdentityWriteRoots: [DRIVE_VIEW_ROOT],
  agentId: args.threadId,
  agentDepth: 1,
  maxAgentDepth: 1,
});
