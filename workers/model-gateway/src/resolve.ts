import type { GatewayProtocol } from "@stella/contracts/gateway/api";
import type { GatewayCapabilityClaims } from "@stella/contracts/gateway/capability";
import { isRetiredStellaModel } from "@stella/contracts/stella-api";
import {
  resolveManagedGatewayProvider,
  type ManagedGatewayProvider,
  type ManagedProtocol,
} from "@stella/model-catalog/managed-gateway";
import {
  getModeConfig,
  LIGHTER_MODEL_MODE,
  MODELS_THAT_TRAIN,
  STELLA_NON_TRAINING_MODEL_CONFIG,
  STELLA_PICKED_MODEL_FALLBACKS,
  type ModelConfig,
} from "@stella/model-catalog/model";
import { resolveRequestedStellaModel } from "@stella/model-catalog/request-estimate";
import {
  isListedStellaModel,
  isStellaModel,
  STELLA_DEFAULT_MODEL,
} from "@stella/model-catalog/aliases";
import {
  resolveCloudManagedProtocol,
  toProviderNativeModel,
} from "@stella/model-catalog/request-shaping";
import { GatewayError } from "./errors.js";
import { isMetaModel } from "./meta-hold.js";

export type ManagedRoute = {
  requestedModel: string;
  resolvedModel: string;
  upstreamModel: string;
  provider: ManagedGatewayProvider;
  protocol: ManagedProtocol;
  config: ModelConfig;
};

export const PROTOCOLS_BY_PROVIDER: Record<
  ManagedGatewayProvider,
  readonly GatewayProtocol[]
> = {
  anthropic: ["anthropic-messages"],
  google: ["google-generative-ai"],
  fireworks: ["openai-responses"],
  openai: ["openai-responses", "openai-completions"],
  deepseek: ["openai-responses", "openai-completions"],
  xai: ["openai-responses", "openai-completions"],
  openrouter: ["openai-responses", "openai-completions"],
  meta: ["openai-responses", "openai-completions"],
  // Vertex serves Meta Muse 1.1 over the Responses API; chat requests are translated in vertex.ts.
  vertex: ["openai-responses", "openai-completions"],
};

export const assertAgentTypeAllowed = (
  claims: GatewayCapabilityClaims,
  agentType: string,
): void => {
  if (claims.agentTypes && !claims.agentTypes.includes(agentType)) {
    throw new GatewayError(
      403,
      "agent_type_forbidden",
      `This capability may not act as agent type "${agentType}".`,
    );
  }
};

/**
 * No route runs a model whose provider trains on what is sent (policy of 2026-12-05), whoever asks
 * and however it was picked: the non-training model answers instead.
 */
const withoutTraining = (config: ModelConfig): ModelConfig =>
  MODELS_THAT_TRAIN.has(config.model)
    ? structuredClone(STELLA_NON_TRAINING_MODEL_CONFIG)
    : config;

export const managedRouteFor = (requestedModel: string, config: ModelConfig): ManagedRoute => {
  const provider = resolveManagedGatewayProvider({
    model: config.model,
    configuredProvider: config.managedGatewayProvider,
  });
  return {
    requestedModel,
    resolvedModel: config.model,
    upstreamModel: toProviderNativeModel(config.model, provider),
    provider,
    protocol: resolveCloudManagedProtocol({ relayProvider: provider, configuredApi: config.api }),
    config: {
      ...config,
      fallback: undefined,
      fallbackManagedGatewayProvider: undefined,
      fallbackProviderOptions: undefined,
    },
  };
};

/** The route for an account held from Meta models (meta-hold.ts): the model's first fallback that isn't Meta's. */
export const withoutMetaModel = (route: ManagedRoute): ManagedRoute => {
  if (!isMetaModel(route.resolvedModel)) return route;
  const config = STELLA_PICKED_MODEL_FALLBACKS[route.resolvedModel]?.find(({ model }) => !isMetaModel(model));
  if (!config) throw new GatewayError(503, "internal", "No model is available for this request.", { retryable: false });
  return managedRouteFor(route.requestedModel, config);
};

export const lighterManagedRoute = (
  route: ManagedRoute,
  claims: GatewayCapabilityClaims,
): ManagedRoute | null => {
  const audience = claims.audience;
  if (route.requestedModel !== STELLA_DEFAULT_MODEL) return null;
  const config = withoutTraining(getModeConfig(LIGHTER_MODEL_MODE, audience));
  if (config.model === route.config.model) return null;
  return managedRouteFor(route.requestedModel, config);
};

export const resolveManagedRoute = (args: {
  claims: GatewayCapabilityClaims;
  agentType: string;
  requestedModel: string | undefined;
}): ManagedRoute => {
  const requested = args.requestedModel?.trim();
  if (requested && isStellaModel(requested) && !isListedStellaModel(requested)) {
    throw new GatewayError(
      400,
      "bad_request",
      `"${requested}" isn't an available Stella model. Use stella/default or a model from the model list.`,
    );
  }
  let selection: ReturnType<typeof resolveRequestedStellaModel>;
  try {
    selection = resolveRequestedStellaModel(
      args.agentType,
      { model: args.requestedModel ?? "" },
      args.claims.audience,
    );
  } catch (error) {
    throw new GatewayError(
      400,
      "bad_request",
      error instanceof Error
        ? error.message
        : "Invalid Stella model selection.",
    );
  }
  const turn = args.claims.turn;
  if (turn) {
    if (turn.execution.engine !== "stella") {
      throw new GatewayError(
        403,
        "execution_mismatch",
        "This turn was admitted for a connected engine, not the managed model lane.",
      );
    }
    // The pin is what the client asked for; the plan decides what runs. A pick the account's plan
    // doesn't include, or one no longer offered (a saved GPT-6.1 Terra), runs Stella's default model, as it
    // does on a session capability, instead of failing every turn as a mismatch.
    const asked = requested || STELLA_DEFAULT_MODEL;
    const pinned = isRetiredStellaModel(turn.execution.model) ? STELLA_DEFAULT_MODEL : turn.execution.model;
    if (asked !== turn.execution.model && selection.requestedModel !== pinned) {
      throw new GatewayError(
        403,
        "execution_mismatch",
        `This turn is pinned to "${turn.execution.model}"; the request asked for "${asked}".`,
      );
    }
  }
  const config = withoutTraining(selection.config);
  if (config !== selection.config) return managedRouteFor(selection.requestedModel, config);
  const provider = resolveManagedGatewayProvider({
    model: selection.resolvedModel,
    configuredProvider: selection.config.managedGatewayProvider,
  });
  const protocol = resolveCloudManagedProtocol({
    relayProvider: provider,
    configuredApi: selection.config.api,
  });
  return {
    requestedModel: selection.requestedModel,
    resolvedModel: selection.resolvedModel,
    upstreamModel: toProviderNativeModel(selection.resolvedModel, provider),
    provider,
    protocol,
    config: selection.config,
  };
};
