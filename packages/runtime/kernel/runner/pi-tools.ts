import { AGENT_IDS } from "@stella/contracts/agent-runtime";
import { MESSAGES_AGENT_TOOLS, MESSAGES_AGENT_TYPE } from "@stella/contracts/messages-agent";
import type { TraceUpdate } from "@stella/contracts/backend/activity";
import { ORCHESTRATOR_CODE_ONLY_TOOLS } from "@stella/contracts/code-nested-tools";
import {
  type CodeAgentToolSpec,
  WORKER_CODE_DESCRIPTION,
  WORKER_MODEL_TOOLS,
  workerCodeMode,
} from "@stella/contracts/worker-code-mode";
import {
  collectVisibleDemotedTools,
  executeModelToolCall,
} from "../agent-runtime/tool-adapters.js";
import type { AgentToolResult } from "../agent-core/types.js";
import { buildDemotedCodeSuffix } from "../tools/code-catalog.js";
import { CODE_TOOL_NAME, toolRequiresExplicitApproval } from "../tools/code-tool.js";
import { CODE_TOOL_ORCHESTRATOR_DESCRIPTION } from "../tools/defs/code-def.js";
import type { ToolContext, ToolMetadata } from "../tools/types.js";
import { resolveAgent, resolveAgentModelRoute } from "./context.js";
import type { RunnerContext } from "./types.js";

const HARNESS_TOOL_NAMES = new Set([
  "spawn_agent",
  "send_message",
  "stop_agent",
  "exec_command",
  "apply_patch",
  "Write",
  "Edit",
  "Grep",
  "multi_tool_use_parallel",
  "NoResponse",
  "node_repl",
  "switch_to",
  "switch_destination",
]);

export type PiToolAgentType = "orchestrator" | "general" | "messages";

export type PiToolSpec = {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  replay?: "safe" | "keyed" | "unsafe";
  codeOnly?: { searchTerms?: readonly string[] };
};

export type PiToolCall = {
  agentType: PiToolAgentType;
  name: string;
  callId: string;
  args: Record<string, unknown>;
  conversationId: string;
  agentId?: string;
  cwd?: string;
  withheld?: readonly string[];
  agentTools?: readonly CodeAgentToolSpec[];
  signal?: AbortSignal;
  onHeld?: (held: boolean) => void;
};

export type RunnerPiTools = {
  specs: (agentType: PiToolAgentType) => PiToolSpec[];
  run: (call: PiToolCall) => Promise<AgentToolResult<unknown>>;
  shellEnvironment: (owner: { conversationId: string; agentId?: string; cwd: string }) => Record<string, string>;
  agentBrowserStarted: (agentId: string) => void;
  agentBrowserEnded: (agentId: string, keepTabs: boolean, report?: string) => void;
  releaseAgentComputerUse: (agentId: string) => Promise<void>;
  endAgentCodeRuntime: (agentId: string) => Promise<number>;
  traceTask: (args: { conversationId: string; agentId: string } & TraceUpdate) => void;
  cliBridgeSocketPath?: string;
};

type CachedOfferedEntry = {
  catalog: readonly ToolMetadata[];
  allowlist: readonly string[] | undefined;
  offered: ToolMetadata[];
  names: string[];
  nameSet: ReadonlySet<string>;
  specs?: PiToolSpec[];
};

const computeOfferedTools = (
  catalog: readonly ToolMetadata[],
  allowlist: readonly string[] | undefined,
  agentType: PiToolAgentType,
  runnable: boolean,
): ToolMetadata[] => {
  if (agentType === "messages") return catalog.filter((tool) => MESSAGES_AGENT_TOOLS.includes(tool.name));
  const allowed = new Set(allowlist ?? []);
  const demoted = new Set(
    collectVisibleDemotedTools(catalog, undefined).map((tool) => tool.name),
  );
  return catalog.filter(
    (tool) =>
      !HARNESS_TOOL_NAMES.has(tool.name) &&
      !(agentType === "general" && tool.name === "Read" && !runnable) &&
      (demoted.has(tool.name) || (!tool.demoted && allowed.has(tool.name))),
  );
};

const runIdFor = (owner: string) => `pi-${owner.replace(/[^A-Za-z0-9_-]/g, "_")}`;

const workerCodeOnly = (agentType: PiToolAgentType, tool: ToolMetadata): boolean =>
  workerCodeMode(agentType) && !WORKER_MODEL_TOOLS.includes(tool.name);

const codeOnly = (agentType: PiToolAgentType, tool: ToolMetadata): boolean =>
  agentType !== "messages" &&
  Boolean(
    tool.demoted ||
      (agentType === "orchestrator" && ORCHESTRATOR_CODE_ONLY_TOOLS.has(tool.name)) ||
      workerCodeOnly(agentType, tool),
  ) && !toolRequiresExplicitApproval(tool.approval);

const codeDescription = (agentType: PiToolAgentType): string =>
  agentType === "orchestrator" ? CODE_TOOL_ORCHESTRATOR_DESCRIPTION : WORKER_CODE_DESCRIPTION;

const prepareCodeRuntime = (
  toolHost: RunnerContext["toolHost"],
  toolContext: ToolContext,
): void => {
  const candidate = toolHost as {
    prepareCodeRuntime?: (context: ToolContext) => void;
  };
  candidate.prepareCodeRuntime?.(toolContext);
};

export const createRunnerPiTools = (context: RunnerContext): RunnerPiTools => {
  const offeredCache = new Map<string, CachedOfferedEntry>();
  const lastAgentCodeContext = new Map<string, ToolContext>();
  const getCachedOffered = (
    agentType: PiToolAgentType,
    runnable: boolean,
  ): CachedOfferedEntry => {
    const allowlist = resolveAgent(context, agentType)?.toolsAllowlist;
    const catalog = context.toolHost.getToolCatalog(agentType);
    const key = `${agentType}:${runnable ? "1" : "0"}`;
    const cached = offeredCache.get(key);
    if (
      cached &&
      cached.catalog === catalog &&
      cached.allowlist === allowlist
    ) {
      return cached;
    }
    const offered = computeOfferedTools(catalog, allowlist, agentType, runnable);
    const names = offered.map((tool) => tool.name);
    const entry: CachedOfferedEntry = {
      catalog,
      allowlist,
      offered,
      names,
      nameSet: new Set(names),
    };
    offeredCache.set(key, entry);
    return entry;
  };

  return {
    ...(context.cliBridgeSocketPath ? { cliBridgeSocketPath: context.cliBridgeSocketPath } : {}),
    shellEnvironment: ({ conversationId, agentId, cwd }) => {
      const piAgentType: PiToolAgentType = agentId ? "general" : "orchestrator";
      const toolContext: ToolContext = {
        executionHost: "device",
        conversationId,
        deviceId: context.deviceId,
        requestId: runIdFor(agentId ?? conversationId),
        runId: runIdFor(agentId ?? conversationId),
        agentType: agentId ? AGENT_IDS.GENERAL : AGENT_IDS.ORCHESTRATOR,
        stellaAppDir: context.stellaAppDir,
        stellaDataDir: context.stellaDataDir,
        workingDirectory: cwd,
        agentWorkingDirectory: cwd,
        ...(agentId ? { agentId } : {}),
      };
      const offered = getCachedOffered(piAgentType, true);
      if (offered.nameSet.has(CODE_TOOL_NAME)) {
        const prepareContext: ToolContext = {
          ...toolContext,
          allowedToolNames: offered.names,
        };
        if (agentId) lastAgentCodeContext.set(agentId, prepareContext);
        prepareCodeRuntime(context.toolHost, prepareContext);
      }
      return context.toolHost.buildAgentShellEnvironment(toolContext, cwd);
    },
    agentBrowserStarted: (agentId) => {
      context.toolHost.browserTaskStarted(agentId);
      const prepareContext = lastAgentCodeContext.get(agentId);
      if (prepareContext) {
        prepareCodeRuntime(context.toolHost, prepareContext);
      }
    },
    agentBrowserEnded: (agentId, keepTabs, report) =>
      context.toolHost.browserTaskEnded(agentId, keepTabs, report),
    releaseAgentComputerUse: async (agentId) => {
      await context.toolHost.releaseAgentComputerSessions(agentId);
    },
    endAgentCodeRuntime: async (agentId) => {
      lastAgentCodeContext.delete(agentId);
      return await context.toolHost.endAgentCodeRuntime(agentId);
    },
    traceTask: (args) => context.toolHost.traceTask(args),
    specs: (agentType) => {
      const entry = getCachedOffered(agentType, false);
      if (entry.specs) return entry.specs;
      const inCode = entry.offered.filter((tool) => codeOnly(agentType, tool));
      const codeSuffix = buildDemotedCodeSuffix(inCode);
      entry.specs = entry.offered.map((tool) => ({
        name: tool.name,
        description:
          tool.name === CODE_TOOL_NAME
            ? `${codeDescription(agentType)}${codeSuffix}`
            : tool.description,
        parameters: tool.parameters,
        ...(tool.replay ? { replay: tool.replay } : {}),
        ...(codeOnly(agentType, tool)
          ? { codeOnly: { ...(tool.demoted?.searchTerms ? { searchTerms: tool.demoted.searchTerms } : {}) } }
          : {}),
      }));
      return entry.specs;
    },
    run: async (call) => {
      const entry = getCachedOffered(call.agentType, true);
      if (!entry.nameSet.has(call.name)) {
        return {
          content: [{ type: "text", text: `${call.name} is not available here.` }],
          details: undefined,
          isError: true,
        } as AgentToolResult<unknown>;
      }
      const agentType =
        call.agentType === "orchestrator"
          ? AGENT_IDS.ORCHESTRATOR
          : call.agentType === "messages"
            ? MESSAGES_AGENT_TYPE
            : AGENT_IDS.GENERAL;
      const model = await resolveAgentModelRoute(context, agentType)
        .then(({ resolvedLlm }) => resolvedLlm.model)
        .catch(() => undefined);
      const allowedToolNames =
        call.withheld && call.withheld.length > 0
          ? entry.names.filter((name) => !call.withheld!.includes(name))
          : entry.names;
      return await executeModelToolCall(
        {
          executionHost: "device",
          runId: runIdFor(call.agentId ?? call.conversationId),
          conversationId: call.conversationId,
          storageMode: "local",
          agentType,
          ...(call.agentId ? { agentId: call.agentId } : {}),
          ...(call.cwd ? { agentWorkingDirectory: call.cwd } : {}),
          deviceId: context.deviceId,
          stellaAppDir: context.stellaAppDir,
          stellaDataDir: context.stellaDataDir,
          store: context.runtimeStore,
          toolExecutor: async (toolName, toolArgs, toolContext, signal, onUpdate, onHeld) =>
            await context.toolHost.executeTool(toolName, toolArgs, toolContext, signal, onUpdate, onHeld),
          hookEmitter: context.hookEmitter,
          allowedToolNames,
          ...(call.agentTools && call.name === CODE_TOOL_NAME ? { codeAgentTools: call.agentTools } : {}),
          ...(model
            ? { imageCapTarget: { provider: model.provider, api: model.api, modelId: model.id, acceptsImages: model.input.includes("image") } }
            : {}),
        },
        {
          toolName: call.name,
          toolCallId: call.callId,
          params: call.args,
          ...(call.signal ? { signal: call.signal } : {}),
          ...(call.onHeld ? { onHeld: call.onHeld } : {}),
        },
      );
    },
  };
};
