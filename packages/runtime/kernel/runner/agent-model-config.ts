import { AGENT_IDS } from "@stella/contracts/agent-runtime";
import { isAccountProviderId } from "@stella/contracts/backend/providers";
import { STELLA_DEFAULT_MODEL } from "@stella/contracts/stella-api";
import {
  DEFAULT_REASONING_EFFORT,
  parseReasoningEffortLevel,
} from "@stella/contracts/reasoning-effort";
import type {
  AgentModelConfigSnapshot,
  AgentModelReasoningEffort,
  AgentRuntimeEngine,
  CloudExecutionSelection,
  SpawnEngineSelection,
} from "@stella/contracts/agent-engine";
import { getCodexSubscriptionPreferences } from "../integrations/codex-subscription.js";
import {
  getClaudeCodeAgentModelId,
  getClaudeCodeRuntimeEffortLevel,
} from "../integrations/claude-code-model-config.js";
import type { ResolvedLlmRoute } from "../model-routing.js";
import { canonicalStellaModelReference } from "../model-routing-stella.js";

export const normalizeCapturedReasoningEffort = (
  value: string | undefined,
): AgentModelReasoningEffort | undefined =>
  value === "none" ? "none" : parseReasoningEffortLevel(value);

const STELLA_MODEL_PREFIX = "stella/";

export const exactRouteModelReference = (
  resolvedLlm: ResolvedLlmRoute,
  configuredModel: string | undefined,
): string => {
  if (resolvedLlm.route === "stella") {
    const requestedModel = resolvedLlm.model.id.trim();
    if (requestedModel === STELLA_DEFAULT_MODEL) return STELLA_DEFAULT_MODEL;
    const upstreamModel = (
      resolvedLlm.model as ResolvedLlmRoute["model"] & {
        upstreamModelId?: string;
      }
    ).upstreamModelId;
    const resolvedModel =
      resolvedLlm.toolPolicyModel?.id.trim() ||
      upstreamModel?.trim() ||
      requestedModel;
    return canonicalStellaModelReference(
      resolvedModel.startsWith(STELLA_MODEL_PREFIX)
        ? resolvedModel
        : `${STELLA_MODEL_PREFIX}${resolvedModel}`,
    );
  }
  if (configuredModel?.trim()) return configuredModel.trim();
  const id = resolvedLlm.model.id.trim();
  return id.includes("/") ? id : `${resolvedLlm.model.provider}/${id}`;
};

export const captureEffectiveModelConfig = (args: {
  stellaDataDir: string;
  agentType?: string;
  engine: AgentRuntimeEngine;
  configuredModel?: string;
  engineModelOverride?: string;
  engineConfigSampled?: boolean;
  spawnEngine?: SpawnEngineSelection;
  resolvedLlm: ResolvedLlmRoute;
  reasoningEffort?: string;
}): AgentModelConfigSnapshot => {
  if (args.engine === "codex_cli") {
    const codex = getCodexSubscriptionPreferences(
      args.stellaDataDir,
      args.configuredModel,
      args.engineModelOverride,
    );
    const codexModel =
      args.resolvedLlm.model.provider === "chatgpt"
        ? args.resolvedLlm.model.id
        : codex.model;
    const routeModel = `chatgpt/${codexModel}`;
    const effort =
      normalizeCapturedReasoningEffort(args.reasoningEffort) ??
      (args.engineConfigSampled
        ? undefined
        : normalizeCapturedReasoningEffort(codex.reasoningEffort));
    return {
      engine: args.engine,
      routeModel,
      engineModel: codexModel,
      ...(effort ? { reasoningEffort: effort } : {}),
      ...(args.spawnEngine ? { executionProfile: "spawn_override" } : {}),
    };
  }
  const routeModel = exactRouteModelReference(
    args.resolvedLlm,
    args.configuredModel,
  );
  if (args.engine === "claude_code_local") {
    const model = getClaudeCodeAgentModelId(
      args.stellaDataDir,
      args.configuredModel,
      args.agentType ?? AGENT_IDS.ORCHESTRATOR,
      args.engineModelOverride,
    ).replace(/^claude-code\//, "");
    const effort =
      normalizeCapturedReasoningEffort(args.reasoningEffort) ??
      (args.engineConfigSampled
        ? undefined
        : normalizeCapturedReasoningEffort(
            getClaudeCodeRuntimeEffortLevel(args.stellaDataDir),
          ));
    return {
      engine: args.engine,
      routeModel,
      engineModel: model,
      ...(effort ? { reasoningEffort: effort } : {}),
      ...(args.spawnEngine ? { executionProfile: "spawn_override" } : {}),
    };
  }
  const effort = normalizeCapturedReasoningEffort(args.reasoningEffort);
  return {
    engine: args.engine,
    routeModel,
    ...(effort ? { reasoningEffort: effort } : {}),
    ...(args.spawnEngine ? { executionProfile: "spawn_override" } : {}),
  };
};

export const restoreSpawnEngineFromModelConfig = (
  snapshot: AgentModelConfigSnapshot | undefined,
): SpawnEngineSelection | undefined => {
  if (snapshot?.executionProfile !== "spawn_override") return undefined;
  if (snapshot.engine === "default") return { engine: "default" };
  return {
    engine: snapshot.engine,
    ...(snapshot.engineModel ? { model: snapshot.engineModel } : {}),
  };
};

export const toCloudExecutionSelection = (
  snapshot: AgentModelConfigSnapshot,
): CloudExecutionSelection => {
  const reasoningEffort = snapshot.reasoningEffort ?? DEFAULT_REASONING_EFFORT;
  if (snapshot.engine === "default") {
    const route = snapshot.routeModel.trim();
    const slash = route.indexOf("/");
    const routeProvider = slash > 0 ? route.slice(0, slash) : "";
    const routeModelId = slash > 0 ? route.slice(slash + 1).trim() : "";
    if (isAccountProviderId(routeProvider) && routeModelId) {
      return {
        engine: "provider",
        provider: routeProvider,
        model: routeModelId,
        reasoningEffort,
      };
    }
    const model = canonicalStellaModelReference(route);
    const localOnlyManagedPrefix = [
      "stella/local/",
      "stella/ollama/",
      "stella/lmstudio/",
      "stella/chatgpt/",
    ].find((prefix) => model.startsWith(prefix));
    if (
      !model.startsWith("stella/") ||
      model.length === "stella/".length ||
      localOnlyManagedPrefix
    ) {
      throw new Error(
        `Cloud agents cannot use the desktop-only model route "${model || "unknown"}". Select a Stella-managed model, Claude, Codex, or a model on a key saved to your account for this cloud task.`,
      );
    }
    return {
      engine: "stella",
      provider: "stella",
      model,
      reasoningEffort,
    };
  }
  const model = snapshot.engineModel?.trim();
  if (!model) {
    throw new Error(
      `Cloud agents cannot use ${snapshot.engine} without an exact engine model.`,
    );
  }
  if (snapshot.engine === "claude_code_local") {
    return {
      engine: "anthropic",
      provider: "anthropic",
      model,
      reasoningEffort,
    };
  }
  return {
    engine: "chatgpt",
    provider: "chatgpt",
    model,
    reasoningEffort,
  };
};

export const resolveAgentEngineForRun = (
  configuredEngine: AgentRuntimeEngine,
  spawnEngine?: SpawnEngineSelection,
): AgentRuntimeEngine => spawnEngine?.engine ?? configuredEngine;
