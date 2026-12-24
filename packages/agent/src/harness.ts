import type { Context } from "@earendil-works/chord/context";
import type { ModelThinkingLevel, Models } from "@earendil-works/pi-ai";
import type { AgentLineage } from "@stella/contracts/agent-depth";
import type { AgentStopMiss, AgentStopResult } from "@stella/contracts/backend/agent-threads";
import {
  createRegistry,
  Harness,
  type Agent,
  type ConversationId,
  type Extension,
  type HarnessOptions,
  type HarnessSettings,
  type ModelRef,
  type Registry,
  type Storage,
} from "@earendil-works/pi-durable";
import { CLI_ENGINE_EXTENSIONS, engineExtensionChange } from "./engine/selection.ts";
import { STELLA_PROVIDER_ID, stellaModelId } from "./provider/stella.ts";
import {
  stellaAgents,
  STELLA_AGENT_WAITING_EXTENSION,
  type AgentOrigin,
  type AgentSubtreeStop,
  type PlacedAgentResult,
  type PlacedAgentRun,
  type RunsOn,
  type StellaAgentRecord,
  type StellaAgentsHost,
  type ThreadHistoryOptions,
} from "./stella/agents.ts";
import { STELLA_CODING_EXTENSION, StellaCoding, StellaCodingFiles } from "./stella/coding.ts";
import type { StellaContextSources } from "./stella/context.ts";
import { STELLA_AGENT_TOOLS, stellaToolExtensions, type StellaToolHost, type StellaToolSpec } from "./stella/host-tools.ts";
import { stellaHandoffExtension, type ErasedSummaryHost } from "./stella/handoff.ts";
import { createImageBudget, releasableImages } from "./stella/image-budget.ts";
import { stellaPromptExtension } from "./stella/prompt-extension.ts";
import { simulateSafeguardBlocks } from "./stella/safeguard-simulation.ts";
import { createStreamToolPrep } from "./stella/stream-tool-prep.ts";
import { summariesSurviveSafeguardBlocks } from "./stella/summary-fallback.ts";
import { createTurnLimits, type TurnLimits, type TurnLimitsOptions } from "./stella/turn-limits.ts";

const MODEL_REQUEST_TIMEOUT_MS = 30 * 60 * 1000;

export const STELLA_DEFAULT_ALIAS = "stella/default";

export const stellaModelRef = (agentType: "orchestrator" | "general", alias = STELLA_DEFAULT_ALIAS): ModelRef => ({
  provider: STELLA_PROVIDER_ID,
  modelId: stellaModelId(agentType, alias),
});

export const stellaHarnessSettings = (overrides: Partial<HarnessSettings> = {}): HarnessSettings => ({
  stream: { timeoutMs: MODEL_REQUEST_TIMEOUT_MS, maxRetries: 0 },
  retry: { enabled: true, maxRetries: 3, baseDelayMs: 2_000, maxAgentDelayMs: 60_000 },
  compaction: { enabled: true, reserveTokens: 16_384, keepRecentTokens: 20_000, backgroundTokens: 24_576 },
  // A busy agent takes in everything waiting for it at its next step, up to this much; the rest follows a step later.
  // One message per step left a task with many helpers reading messages over an hour old.
  steeringMode: { messages: 20, characters: 48_000 },
  ...overrides,
});

export const orchestratorAgent = (model: ModelRef) => ({
  model,
  tools: null,
  extensions: {
    remove: [StellaCoding, { name: STELLA_AGENT_TOOLS }, { name: STELLA_AGENT_WAITING_EXTENSION }],
    ...engineExtensionChange(model),
  },
});

export const offersAgentTools = (agent: Agent): boolean =>
  agent.extensions.some(
    (extension) =>
      extension.name === STELLA_CODING_EXTENSION ||
      extension.name === STELLA_AGENT_TOOLS ||
      extension.name === STELLA_AGENT_WAITING_EXTENSION,
  );

export type StellaHarnessOptions = {
  storage: Storage;
  models: Models;
  sources: StellaContextSources;
  agents: StellaAgentsHost;
  tools?: StellaToolHost;
  extensions?: readonly Extension[];
  env?: HarnessOptions["env"];
  settings?: HarnessSettings;
  simulateSafeguardBlocks?: boolean;
  hostShell?: boolean;
  turnLimits?: TurnLimitsOptions;
  handoffAtTokens?: number;
  erasedSummary?: ErasedSummaryHost;
  onReport?: (error: unknown) => void;
};

export type OpenStellaHarness = {
  harness: Harness;
  registry: Registry;
  refreshTools(): void;
  turnLimits: TurnLimits;
  startAgent(
    args: {
      key: string;
      description: string;
      prompt: string;
      threadId?: string;
      origin?: AgentOrigin;
      model?: ModelRef;
      thinkingLevel?: ModelThinkingLevel;
      catchUp?: boolean;
      lineage?: AgentLineage;
      requestedModel?: string;
      scheduled?: true;
    },
    context: Context,
  ): Promise<{ threadId: string; existing: boolean }>;
  markCatchUp(threadId: string, context: Context): Promise<void>;
  stopAgent(threadId: string, context: Context, stopKey?: string, hostedConversationId?: number): Promise<AgentSubtreeStop | undefined>;
  agentStanding(
    threadId: string,
    context: Context,
    hostedConversationId?: number,
  ): Promise<
    | {
        status: StellaAgentRecord["status"];
        stopped?: true;
        /** It sent its finished report (send_message with done: true) and has not been given work since. */
        finished?: true;
        agentStatus: StellaAgentRecord["agentStatus"];
        attempt: number;
        lastText?: string;
        waitingFor?: string;
        error?: string;
      }
    | undefined
  >;
  recheckWaiting(threadId: string, context: Context, hostedConversationId?: number): Promise<"told" | "live" | "unknown" | "not_waiting">;
  agentRecords(context: Context): Promise<StellaAgentRecord[]>;
  threadHistory(
    caller: string | undefined,
    args: Record<string, unknown>,
    own: (conversationId: ConversationId, args: Record<string, unknown>) => Promise<unknown>,
    context: Context,
    options?: ThreadHistoryOptions,
  ): Promise<unknown>;
  messageAgent(
    args: {
      key: string;
      threadId: string;
      message: string;
      fromOrchestrator?: boolean;
      report?: true;
      reportFrom?: string;
      note?: true;
      wake?: true;
      hostedConversationId?: number;
    },
    context: Context,
  ): Promise<void>;
  runPlacedAgent(args: PlacedAgentRun, context: Context): Promise<PlacedAgentResult>;
  keptModel(args: { agentKey: string; threadId?: string; cloudModel: string; earlierModel?: string; prompt: string }, context: Context): Promise<RunsOn | undefined>;
  steerPlacedAgent(args: { key: string; agentKey: string; message: string }, context: Context): Promise<boolean>;
  settleFinishedWaits(context: Context): Promise<Array<{ threadId: string; attempt: number; parentThreadId?: string }>>;
};

export async function openStellaHarness(options: StellaHarnessOptions, context: Context): Promise<OpenStellaHarness> {
  const registry = createRegistry();
  const imageBudget = createImageBudget();
  registry.install(stellaPromptExtension(options.sources, imageBudget.hook));
  const agents = stellaAgents(options.agents);
  registry.install(agents.extension);
  registry.install(agents.waitingExtension);
  registry.install(options.hostShell ? StellaCodingFiles : StellaCoding);
  const report = options.onReport ?? ((error: unknown) => console.error("[stella-agent]", error));
  const handoff = stellaHandoffExtension({
    ...(options.handoffAtTokens !== undefined ? { atTokens: options.handoffAtTokens } : {}),
    ...(options.erasedSummary ? { erasedSummary: options.erasedSummary } : {}),
    report,
  });
  registry.install(handoff.extension);
  const schemaJsonCache = new WeakMap<object, string>();
  const schemaJsonOf = (value: Record<string, unknown>): string => {
    let cached = schemaJsonCache.get(value);
    if (cached === undefined) {
      cached = JSON.stringify(value);
      schemaJsonCache.set(value, cached);
    }
    return cached;
  };
  const sameSpecs = (a: readonly StellaToolSpec[] | undefined, b: readonly StellaToolSpec[]): boolean => {
    if (a === b) return true;
    if (!a || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i += 1) {
      const left = a[i]!;
      const right = b[i]!;
      if (left === right) continue;
      if (
        left.name !== right.name ||
        left.description !== right.description ||
        left.replay !== right.replay ||
        Boolean(left.codeOnly) !== Boolean(right.codeOnly)
      ) {
        return false;
      }
      if (left.parameters !== right.parameters && schemaJsonOf(left.parameters) !== schemaJsonOf(right.parameters)) {
        return false;
      }
    }
    return true;
  };
  let installedTools = false;
  let lastOrchSpecs: readonly StellaToolSpec[] | undefined;
  let lastGenSpecs: readonly StellaToolSpec[] | undefined;
  let lastReadsImages: boolean | undefined;
  const refreshTools = () => {
    const host = options.tools;
    if (!host) {
      if (installedTools) return;
      installedTools = true;
      for (const extension of stellaToolExtensions(undefined)) registry.install(extension);
      return;
    }
    const orchSpecs = host.specs("orchestrator");
    const genSpecs = host.specs("general");
    const readsImages = host.readsImages;
    if (
      installedTools &&
      lastReadsImages === readsImages &&
      sameSpecs(lastOrchSpecs, orchSpecs) &&
      sameSpecs(lastGenSpecs, genSpecs)
    ) {
      return;
    }
    installedTools = true;
    lastOrchSpecs = orchSpecs;
    lastGenSpecs = genSpecs;
    lastReadsImages = readsImages;
    const cachedHost: StellaToolHost = {
      specs: (role) => (role === "orchestrator" ? orchSpecs : genSpecs),
      ...(readsImages !== undefined ? { readsImages } : {}),
      ...(host.bridgeScope ? { bridgeScope: host.bridgeScope } : {}),
      run: (call, runContext, onHeld) => host.run(call, runContext, onHeld),
      ...(host.trace ? { trace: (threadId, update) => host.trace?.(threadId, update) } : {}),
    };
    for (const extension of stellaToolExtensions(cachedHost)) registry.install(extension);
  };
  refreshTools();
  for (const extension of options.extensions ?? []) registry.install(extension);
  const turnLimits = createTurnLimits(options.turnLimits ?? {}, report);
  registry.install(turnLimits.extension);
  const streamToolPrep = createStreamToolPrep({ host: options.tools, ...(options.env ? { env: options.env } : {}) });
  registry.install(streamToolPrep.extension);
  const base = options.settings ?? stellaHarnessSettings();
  const settings: HarnessSettings = {
    releasableImages,
    ...base,
    get extensions() {
      return (base.extensions ?? registry.snapshot().installed()).filter(
        (extension) => !CLI_ENGINE_EXTENSIONS.has(extension.name),
      );
    },
  };
  const harness = await Harness.open(
    options.storage,
    {
      models: streamToolPrep.models(
        turnLimits.models(
          summariesSurviveSafeguardBlocks(
            imageBudget.models(options.simulateSafeguardBlocks ? simulateSafeguardBlocks(options.models) : options.models),
          ),
        ),
      ),
      registry,
      settings,
      ...(options.env ? { env: options.env } : {}),
      onReport: report,
    },
    context,
  );
  imageBudget.bind(harness);
  handoff.bind(harness, settings);
  agents.bind(harness);
  return {
    harness,
    registry,
    refreshTools,
    turnLimits,
    startAgent: (args, startContext) => agents.startAgent(harness, args, startContext),
    agentRecords: (recordsContext) => agents.agentRecords(harness, recordsContext),
    threadHistory: (caller, args, own, historyContext, options) => agents.threadHistory(harness, caller, args, own, historyContext, options),
    messageAgent: (args, messageContext) => agents.messageAgent(harness, args, messageContext),
    stopAgent: (threadId, stopContext, stopKey, hostedConversationId) =>
      agents.stopAgentByThread(harness, threadId, stopContext, stopKey, hostedConversationId),
    agentStanding: (threadId, standingContext, hostedConversationId) =>
      agents.agentStanding(harness, threadId, standingContext, hostedConversationId),
    recheckWaiting: (threadId, recheckContext, hostedConversationId) =>
      agents.recheckWaiting(harness, threadId, recheckContext, hostedConversationId),
    runPlacedAgent: (args, runContext) => agents.runPlacedAgent(harness, args, runContext),
    keptModel: (args, keptContext) => agents.keptModel(harness, args, keptContext),
    steerPlacedAgent: (args, steerContext) => agents.steerPlacedAgent(harness, args, steerContext),
    markCatchUp: (threadId, markContext) => agents.markCatchUp(harness, threadId, markContext),
    settleFinishedWaits: (settleContext) => agents.settleFinishedWaits(harness, settleContext),
  };
}
