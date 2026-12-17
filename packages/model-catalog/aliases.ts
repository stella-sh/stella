import { isRetiredStellaModel } from "@stella/contracts/stella-api";
import {
  AGENT_MODELS,
  getModeConfig,
  getModelConfig,
  isModelMode,
  isStellaModelAllowedForAudience,
  listManagedModelIds,
  LOCKED_AGENT_TYPES,
  MANAGED_MODEL_API_OVERRIDES,
  MANAGED_MODEL_PROVIDER_OPTIONS,
  MANAGED_MODEL_GATEWAY_OVERRIDES,
  MANAGED_MODEL_MAX_OUTPUT_TOKENS,
  resolveManagedModelRouteAlias,
  type ManagedModelAudience,
  type ModelConfig,
  type ModelMode,
} from "./model";
import {
  inferManagedGatewayProviderFromModel,
  resolveManagedGatewayProvider,
  resolveManagedProtocol,
  type ManagedProtocol,
} from "./managed-gateway";

export const STELLA_PROVIDER = "stella";
export const STELLA_DEFAULT_MODEL = `${STELLA_PROVIDER}/default`;
export const STELLA_MODEL_CATALOG_UPDATED_AT = Date.UTC(2026, 9, 6, 0, 0);

export type StellaCatalogModel = {
  id: string;
  name: string;
  provider: typeof STELLA_PROVIDER;
  upstreamModel: string;
  api: ManagedProtocol;
  type: "language" | "multimodal";
  allowedForAudience: boolean;
};

export type StellaDefaultEntry = {
  agentType: string;
  model: string;
  resolvedModel: string;
};

const DISPLAY_NAMES: Record<string, string> = {
  "meta/muse-ember": "Muse Ember",
  "meta/muse-ember-1.1": "Muse Ember 1.1",
  "meta/muse-spark-1.3": "Muse Spark 1.3",
  "meta/muse-spark-1.3-contributor": "Muse Spark 1.3",
  "openai/gpt-6-luna": "GPT-6 Luna",
  "openai/gpt-6.1-terra": "GPT-6.1 Terra",
  "deepseek/deepseek-v4.1-flash": "DeepSeek V4.1 Flash",
  "accounts/fireworks/models/deepseek-v4-flash-0731": "DeepSeek V4 Flash 0731",
  "deepseek/deepseek-v4-flash": "DeepSeek V4 Flash",
};

const titleCase = (value: string): string =>
  value
    .split(/[-_.]/g)
    .filter(Boolean)
    .map((part) => part.slice(0, 1).toUpperCase() + part.slice(1))
    .join(" ");

export const managedModelDisplayName = (upstreamModel: string): string => {
  const mapped = DISPLAY_NAMES[upstreamModel];
  if (mapped) return mapped;

  const slash = upstreamModel.indexOf("/");
  const rawId = upstreamModel.startsWith("accounts/fireworks/models/")
    ? upstreamModel.slice("accounts/fireworks/models/".length)
    : upstreamModel.startsWith("accounts/fireworks/routers/")
      ? upstreamModel.slice("accounts/fireworks/routers/".length)
      : slash >= 0
        ? upstreamModel.slice(slash + 1)
        : upstreamModel;
  return titleCase(rawId);
};

const catalogRoutingModel = (config: ModelConfig): string =>
  config.managedGatewayProvider === "openrouter" &&
  !config.model.startsWith("openrouter/") &&
  inferManagedGatewayProviderFromModel(config.model) !== "openrouter"
    ? `openrouter/${config.model}`
    : config.model;

// The catalog is constant: sorted once per process, each display name computed once and compared with one collator
// (`localeCompare` builds its collation per call, which an interpreted VM pays for on every comparison of every list).
let upstreamManagedModels: readonly string[] | undefined;
const listUpstreamManagedModels = (): readonly string[] => {
  if (upstreamManagedModels) return upstreamManagedModels;
  const collator = new Intl.Collator();
  upstreamManagedModels = listManagedModelIds()
    .filter((model) =>
      isStellaModelAllowedForAudience(toStellaModelId(model), "pro"),
    )
    .map((model) => ({ model, name: managedModelDisplayName(model) }))
    .sort((a, b) => collator.compare(a.name, b.name))
    .map(({ model }) => model);
  return upstreamManagedModels;
};

const catalogApiForModel = (upstreamModel: string): ManagedProtocol => {
  const { config } = resolveStellaModelConfigForSelection(
    toStellaModelId(upstreamModel),
    "general",
    "pro",
  );
  const provider = resolveManagedGatewayProvider({
    model: config.model,
    configuredProvider: config.managedGatewayProvider,
  });
  return resolveManagedProtocol({
    provider,
    configuredApi: config.api,
  });
};

export const toStellaModelId = (upstreamModel: string): string =>
  `${STELLA_PROVIDER}/${upstreamModel.trim()}`;

export const isStellaModel = (model: string | null | undefined): boolean => {
  const trimmed = model?.trim();
  return Boolean(trimmed) && trimmed!.startsWith(`${STELLA_PROVIDER}/`);
};

export const parseStellaModelSelection = (
  selection: string | null | undefined,
):
  | { kind: "default" }
  | { kind: "mode"; mode: ModelMode }
  | { kind: "upstream"; model: string }
  | null => {
  const trimmed = selection?.trim();
  if (!trimmed) {
    return { kind: "default" };
  }
  if (!trimmed.startsWith(`${STELLA_PROVIDER}/`)) {
    return null;
  }

  const aliasOrUpstreamModel = trimmed
    .slice(`${STELLA_PROVIDER}/`.length)
    .trim();
  if (!aliasOrUpstreamModel || aliasOrUpstreamModel === "default") {
    return { kind: "default" };
  }
  if (isModelMode(aliasOrUpstreamModel)) {
    return { kind: "mode", mode: aliasOrUpstreamModel };
  }
  return { kind: "upstream", model: aliasOrUpstreamModel };
};

export const isStellaPickedModel = (selection: string | null | undefined): boolean => {
  const parsed = parseStellaModelSelection(selection);
  return parsed?.kind === "default" || parsed?.kind === "mode";
};

export const isListedStellaModel = (selection: string): boolean => {
  const parsed = parseStellaModelSelection(selection);
  if (!parsed) return false;
  if (parsed.kind !== "upstream") return true;
  return isRetiredStellaModel(selection) || isStellaModelAllowedForAudience(selection.trim(), "pro");
};

export const resolveStellaModelConfigForSelection = (
  selection: string | null | undefined,
  agentType: string,
  audience: ManagedModelAudience = "free",
): { config: ModelConfig; applied: boolean } => {
  const trimmed = selection?.trim();
  const parsed =
    trimmed && trimmed !== STELLA_DEFAULT_MODEL
      ? parseStellaModelSelection(trimmed)
      : null;
  const allowed =
    !!trimmed &&
    parsed !== null &&
    parsed.kind !== "default" &&
    !LOCKED_AGENT_TYPES.has(agentType) &&
    isStellaModelAllowedForAudience(trimmed, audience);

  if (allowed && parsed?.kind === "mode") {
    return { config: getModeConfig(parsed.mode, audience), applied: true };
  }
  if (allowed && parsed?.kind === "upstream") {
    const model = resolveManagedModelRouteAlias(parsed.model);
    return {
      config: {
        ...getModelConfig(agentType, audience),
        model,
        ...(MANAGED_MODEL_PROVIDER_OPTIONS[model]
          ? { providerOptions: structuredClone(MANAGED_MODEL_PROVIDER_OPTIONS[model]) }
          : {}),
        managedGatewayProvider:
          MANAGED_MODEL_GATEWAY_OVERRIDES[model] ??
          inferManagedGatewayProviderFromModel(model),
        api: MANAGED_MODEL_API_OVERRIDES[model],
        maxOutputTokens: MANAGED_MODEL_MAX_OUTPUT_TOKENS[model],
      },
      applied: true,
    };
  }
  return { config: getModelConfig(agentType, audience), applied: false };
};

export const listStellaCatalogModels = (
  audience: ManagedModelAudience = "free",
): StellaCatalogModel[] => [
  ...listUpstreamManagedModels().map<StellaCatalogModel>((upstreamModel) => ({
    id: toStellaModelId(upstreamModel),
    name: managedModelDisplayName(upstreamModel),
    provider: STELLA_PROVIDER,
    upstreamModel,
    api: catalogApiForModel(upstreamModel),
    type: "language",
    allowedForAudience: isStellaModelAllowedForAudience(
      toStellaModelId(upstreamModel),
      audience,
    ),
  })),
];

export const listStellaDefaultSelections = (
  audience: ManagedModelAudience = "free",
): StellaDefaultEntry[] =>
  Object.keys(AGENT_MODELS).map((agentType) => {
    const config = getModelConfig(agentType, audience);
    return {
      agentType,
      model: STELLA_DEFAULT_MODEL,
      resolvedModel: catalogRoutingModel(config),
    };
  });
