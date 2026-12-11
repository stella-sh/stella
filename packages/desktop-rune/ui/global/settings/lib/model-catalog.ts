import type { Api, Model } from "@stella/contracts/model-catalog";
import {
  expandRuntimeModelCatalogModels,
  type RuntimeModelCatalogModel,
  type RuntimeModelCatalogSnapshot,
} from "@stella/contracts/model-catalog";
import { getProviderDisplayName } from "@stella/contracts/provider-display";
import { LOCAL_MODEL_PROVIDER_KEYS } from "./llm-providers";
import { reasoningEffortLadder, type ReasoningEffortLevel } from "@stella/contracts/reasoning-effort";

export type CatalogModelSource = "stella" | "local";

export type CatalogModel = {
  id: string;
  name: string;
  provider: string;
  providerName: string;
  modelId: string;
  source: CatalogModelSource;
  upstreamModel?: string;
  contextWindow?: number;
  maxTokens?: number;
  input?: Model<Api>["input"];
  reasoning?: boolean;
  /** The levels a run on this model is really sent at (others go to the nearest); unset when unknown. */
  reasoningLevels?: readonly ReasoningEffortLevel[];
  runtimeManaged?: boolean;
  runtimeManagedAuth?: boolean;
  runtimeCredentialless?: boolean;
  allowedForAudience?: boolean;
};

export type CatalogDefaultModel = {
  agentType: string;
  model: string;
  resolvedModel: string;
};

export type ProviderGroup = {
  provider: string;
  providerName: string;
  models: CatalogModel[];
  runtimeManaged: boolean;
  runtimeManagedAuth: boolean;
  runtimeCredentialless: boolean;
};

export type ManagedRuntimeCatalogPayload = {
  revision: number;
  directModels: CatalogModel[];
  configError?: string;
  catalogError?: string;
};

export type CatalogApiModel = {
  id: string;
  name?: string;
  provider?: string;
  type?: string;
  upstreamModel?: string;
  allowedForAudience?: boolean;
  reasoningLevels?: unknown[];
};

export type CatalogApiResponse = {
  data?: CatalogApiModel[];
  defaults?: CatalogDefaultModel[];
  gateway?: { origin?: string };
};

export { getProviderDisplayName };

function compareCatalogModels(a: CatalogModel, b: CatalogModel): number {
  if (a.provider === "stella" && b.provider !== "stella") return -1;
  if (a.provider !== "stella" && b.provider === "stella") return 1;
  const providerSort = a.providerName.localeCompare(b.providerName);
  if (providerSort) return providerSort;
  const aIsStellaPreset =
    a.provider === "stella" &&
    (a.name.startsWith("Stella ") ||
      (a.id.startsWith("stella/") && !a.modelId.includes("/")));
  const bIsStellaPreset =
    b.provider === "stella" &&
    (b.name.startsWith("Stella ") ||
      (b.id.startsWith("stella/") && !b.modelId.includes("/")));
  if (aIsStellaPreset && !bIsStellaPreset) return -1;
  if (!aIsStellaPreset && bIsStellaPreset) return 1;
  if (a.source === "stella" && b.source !== "stella") return -1;
  if (a.source !== "stella" && b.source === "stella") return 1;
  return a.name.localeCompare(b.name);
}

export function normalizeStellaCatalogModels(
  models: readonly CatalogApiModel[],
): CatalogModel[] {
  return models
    .filter(
      (model) =>
        !model.type || model.type === "language" || model.type === "multimodal",
    )
    .map((model) => {
      const provider = model.provider ?? "stella";
      return {
        id: model.id,
        modelId: model.id.startsWith(`${provider}/`)
          ? model.id.slice(provider.length + 1)
          : model.id,
        name: model.name ?? model.id,
        provider,
        providerName: getProviderDisplayName(provider),
        upstreamModel: model.upstreamModel,
        allowedForAudience: model.allowedForAudience,
        ...(Array.isArray(model.reasoningLevels) ? { reasoningLevels: reasoningEffortLadder(model.reasoningLevels) } : {}),
        source: "stella" as const,
      };
    });
}

const sortedCatalogLists = new WeakSet<readonly CatalogModel[]>();
const searchHaystackCache = new WeakMap<CatalogModel, string>();

function modelSearchHaystack(model: CatalogModel): string {
  let cached = searchHaystackCache.get(model);
  if (cached !== undefined) return cached;
  const parts: string[] = [];
  if (model.name) parts.push(model.name);
  if (model.id) parts.push(model.id);
  if (model.modelId) parts.push(model.modelId);
  if (model.provider) parts.push(model.provider);
  if (model.providerName) parts.push(model.providerName);
  if (model.upstreamModel) parts.push(model.upstreamModel);
  cached = parts.join(" ").toLowerCase();
  searchHaystackCache.set(model, cached);
  return cached;
}

export function normalizeRuntimeCatalogModels(
  models: readonly RuntimeModelCatalogModel[],
  runtimeManagedProviders: RuntimeModelCatalogSnapshot["runtimeManagedProviders"] = [],
): CatalogModel[] {
  const runtimeManagedById = new Map(
    runtimeManagedProviders.map((provider) => [provider.id, provider]),
  );
  const selectableProviders = new Set([
    ...LOCAL_MODEL_PROVIDER_KEYS,
    ...runtimeManagedById.keys(),
  ]);
  const result = models
    .filter(
      (model) =>
        model.api !== "stella" &&
        model.provider !== "stella" &&
        selectableProviders.has(model.provider),
    )
    .map((model) => ({
      id: `${model.provider}/${model.id}`,
      modelId: model.id,
      name: model.name || model.id,
      provider: model.provider,
      providerName: getProviderDisplayName(model.provider),
      source: "local" as const,
      contextWindow: model.contextWindow,
      maxTokens: model.maxTokens,
      input: model.input,
      reasoning: model.reasoning,
      ...(model.reasoningLevels ? { reasoningLevels: model.reasoningLevels } : {}),
      runtimeManaged: runtimeManagedById.has(model.provider),
      runtimeManagedAuth:
        runtimeManagedById.get(model.provider)?.authManaged ?? false,
      runtimeCredentialless:
        runtimeManagedById.get(model.provider)?.credentialless ?? false,
    }))
    .sort(compareCatalogModels);
  sortedCatalogLists.add(result);
  return result;
}

export function normalizeRuntimeCatalogSnapshot(
  snapshot: RuntimeModelCatalogSnapshot | null | undefined,
): ManagedRuntimeCatalogPayload {
  return {
    revision: snapshot?.revision ?? 0,
    directModels: normalizeRuntimeCatalogModels(
      expandRuntimeModelCatalogModels(snapshot),
      snapshot?.runtimeManagedProviders ?? [],
    ),
    configError: snapshot?.configError,
    catalogError: snapshot?.catalogError,
  };
}

export function mergeCatalogModels(
  stellaModels: readonly CatalogModel[],
  localModels: readonly CatalogModel[],
): CatalogModel[] {
  const byId = new Map<string, CatalogModel>();
  for (const model of localModels) {
    byId.set(model.id, model);
  }
  for (const model of stellaModels) {
    byId.set(model.id, model);
  }
  const merged = Array.from(byId.values()).sort(compareCatalogModels);
  sortedCatalogLists.add(merged);
  return merged;
}

export function groupCatalogModelsByProvider(
  models: readonly CatalogModel[],
): ProviderGroup[] {
  const alreadySorted = sortedCatalogLists.has(models);
  const map = new Map<string, CatalogModel[]>();
  for (const model of models) {
    let list = map.get(model.provider);
    if (!list) {
      list = [];
      map.set(model.provider, list);
    }
    list.push(model);
  }
  const groups = Array.from(map.entries()).map(([provider, groupModels]) => {
    let runtimeManaged = false;
    let runtimeManagedAuth = false;
    let runtimeCredentialless = false;
    for (let i = 0; i < groupModels.length; i++) {
      const m = groupModels[i];
      if (m.runtimeManaged === true) runtimeManaged = true;
      if (m.runtimeManagedAuth === true) runtimeManagedAuth = true;
      if (m.runtimeCredentialless === true) runtimeCredentialless = true;
    }
    return {
      provider,
      providerName: groupModels[0]?.providerName ?? getProviderDisplayName(provider),
      models: alreadySorted ? groupModels : [...groupModels].sort(compareCatalogModels),
      runtimeManaged,
      runtimeManagedAuth,
      runtimeCredentialless,
    };
  });
  if (!alreadySorted) {
    groups.sort((a, b) => {
      if (a.provider === "stella" && b.provider !== "stella") return -1;
      if (a.provider !== "stella" && b.provider === "stella") return 1;
      return a.providerName.localeCompare(b.providerName);
    });
  }
  return groups;
}

export function getStellaDisplayName(model: CatalogModel): string {
  if (model.provider !== "stella") return model.name;
  if (!model.name.includes("/")) return model.name;
  const lastSlash = model.name.lastIndexOf("/");
  const tail = model.name.slice(lastSlash + 1).trim();
  return tail || model.name;
}

export function getStellaResolvedModelName(model: CatalogModel): string {
  return getStellaDisplayName(model);
}

export function searchCatalogModels(
  models: readonly CatalogModel[],
  query: string,
): CatalogModel[] {
  const normalizedQuery = query.trim().toLowerCase();
  if (!normalizedQuery) return [...models];

  const out: CatalogModel[] = [];
  for (let i = 0; i < models.length; i++) {
    const model = models[i];
    if (modelSearchHaystack(model).includes(normalizedQuery)) {
      out.push(model);
    }
  }
  return out;
}
