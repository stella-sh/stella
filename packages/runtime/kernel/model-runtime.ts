import { savedAgeMs, steadyNow } from "@stella/contracts/server-clock";
import fs from "node:fs";
import path from "node:path";
import { bundledModels } from "./bundled-models.js";
import { discoverLocalModels } from "./local-model-servers.js";
import { LOCAL_MODEL_PROVIDER_ID } from "@stella/contracts/local-model";
import { loadLocalPreferences } from "@stella/node-shared/preferences/local-preferences.js";
import { STELLA_RELAY_PROVIDERS } from "@stella/contracts/stella-api";
import { isRetiredAssistantProvider } from "@stella/contracts/provider-display";
import {
  fetchLiveProviderModels,
  hasLiveProviderModelList,
  unlistedLiveModels,
  type LiveProviderModel,
} from "@stella/contracts/provider-live-models";
import {
  ModelConfig,
  ensureModelConfigValidator,
  getRemoteCatalogModelValidationErrors,
  isRemoteCatalogModel,
  isModelConfigValueConfigured,
  resolveModelConfigHeaders,
  resolveModelConfigValue,
  type ModelsJsonModel,
  type ModelsJsonModelOverride,
  type ModelsJsonProvider,
} from "./model-config.js";
import type { Api, Model } from "@earendil-works/pi-ai";
import {
  getAccessibleLocalLlmApiKey,
  getAccessibleLocalLlmOAuthApiKey,
} from "./storage/local-llm-credential-access.js";
import {
  ensurePrivateDirSync,
  writePrivateFileSync,
} from "@stella/node-shared/shared/private-fs.js";

const DEFAULT_CATALOG_BASE_URL = "https://pi.dev";
/**
 * How long a provider's fetched model list counts as fresh: opening its picker again within this
 * time reads the saved list instead of asking again (the picker's refresh button asks anyway).
 */
const PROVIDER_LIST_FRESH_MS = 4 * 60 * 60 * 1_000;
const REMOTE_CATALOG_TIMEOUT_MS = 15_000;

class CatalogRefreshCancelledError extends Error {
  constructor(providerId: string) {
    super(`Model catalog refresh for ${providerId} was cancelled`);
    this.name = "CatalogRefreshCancelledError";
  }
}

const describeCatalogFetchFailure = (
  providerId: string,
  error: unknown,
  causes: { timeoutMs?: number; cancelled: boolean },
): Error => {
  if (causes.cancelled) return new CatalogRefreshCancelledError(providerId);
  if (causes.timeoutMs !== undefined) {
    return new Error(
      `Model catalog request for ${providerId} timed out after ${causes.timeoutMs}ms`,
    );
  }
  return error instanceof Error ? error : new Error(String(error));
};

type StoredCatalogEntry = {
  models: unknown[];
  checkedAt?: number;
};

type StoredCatalogs = Record<string, StoredCatalogEntry>;

type RuntimeCatalogEntry = {
  models: Model<Api>[];
  checkedAt?: number;
};

type LiveCatalogEntry = {
  models: LiveProviderModel[];
  checkedAt: number;
};

export type RuntimeProviderDefinition = {
  name: string;
  api: string;
  baseUrl: string;
  apiKeyEnv?: string;
  models: Array<{
    id: string;
    name: string;
    contextWindow: number;
    maxTokens: number;
    reasoning?: boolean;
    input?: string[];
    cost?: {
      input: number;
      output: number;
      cacheRead?: number;
      cacheWrite?: number;
    };
  }>;
  headers?: Record<string, string>;
};

export type ModelRuntimeSnapshot = {
  revision: number;
  models: Model<Api>[];
  runtimeManagedProviders: Array<{
    id: string;
    authManaged: boolean;
    credentialless: boolean;
  }>;
  refreshedAt: number | null;
  configError?: string;
  catalogError?: string;
};

const AUTH_HEADER_NAMES = new Set([
  "authorization",
  "proxy-authorization",
  "api-key",
  "x-api-key",
  "x-auth-token",
  "x-goog-api-key",
]);

const hasStaticAuthHeader = (
  headers: Record<string, string> | undefined,
): boolean =>
  Object.entries(headers ?? {}).some(
    ([name, value]) =>
      AUTH_HEADER_NAMES.has(name.toLowerCase()) && Boolean(value),
  );

const cloneModel = (model: Model<Api>): Model<Api> => structuredClone(model);

const deepFreeze = <T>(value: T): T => {
  if (typeof value !== "object" || value === null || Object.isFrozen(value)) {
    return value;
  }
  Object.freeze(value);
  for (const nested of Object.values(value)) deepFreeze(nested);
  return value;
};

const ownModel = (model: Model<Api>): Model<Api> =>
  deepFreeze(cloneModel(model));

const sealComposedModel = (model: Model<Api>): Model<Api> =>
  Object.isFrozen(model) ? model : ownModel(model);

const jsonEqual = (a: unknown, b: unknown): boolean => {
  if (a === b) return true;
  if (
    typeof a !== "object" ||
    typeof b !== "object" ||
    a === null ||
    b === null
  ) {
    return false;
  }
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a)) {
    const other = b as unknown[];
    if (a.length !== other.length) return false;
    return a.every((item, index) => jsonEqual(item, other[index]));
  }
  const definedKeys = (value: object) =>
    Object.keys(value).filter(
      (key) => (value as Record<string, unknown>)[key] !== undefined,
    );
  const keysA = definedKeys(a);
  if (keysA.length !== definedKeys(b).length) return false;
  return keysA.every((key) =>
    jsonEqual(
      (a as Record<string, unknown>)[key],
      (b as Record<string, unknown>)[key],
    ),
  );
};

const validateRemoteCatalogEntries = async (
  providerId: string,
  entries: readonly unknown[],
): Promise<{
  models: Model<Api>[];
  validCount: number;
  invalidCount: number;
}> => {
  if (entries.length === 0) {
    return { models: [], validCount: 0, invalidCount: 0 };
  }
  await ensureModelConfigValidator();
  const models: Model<Api>[] = [];
  let invalidCount = 0;
  for (const [index, entry] of entries.entries()) {
    if (!isRemoteCatalogModel(providerId, entry)) {
      invalidCount += 1;
      const details = getRemoteCatalogModelValidationErrors(
        providerId,
        entry,
      ).join("; ");
      console.warn(
        `[stella:model-runtime] Dropped invalid remote catalog entry for ${providerId} at index ${index}: ${details}`,
      );
      continue;
    }
    models.push({
      ...entry,
      provider: providerId,
      cost: entry.cost ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    });
  }
  return { models, validCount: models.length, invalidCount };
};

export const mergeModelHeaders = (
  base: Record<string, string> | undefined,
  override: Record<string, string> | undefined,
): Record<string, string> | undefined => {
  if (!base && !override) return undefined;
  const merged: Record<string, string> = {};
  for (const headers of [base, override]) {
    for (const [name, value] of Object.entries(headers ?? {})) {
      const outputName =
        name.toLowerCase() === "authorization" ? "Authorization" : name;
      const existing = Object.keys(merged).find(
        (candidate) => candidate.toLowerCase() === outputName.toLowerCase(),
      );
      if (existing !== undefined) delete merged[existing];
      merged[outputName] = value;
    }
  }
  return Object.keys(merged).length > 0 ? merged : undefined;
};

const mergeModelCompat = (
  base: Model<Api>["compat"],
  override: Model<Api>["compat"] | ModelsJsonModelOverride["compat"],
): Model<Api>["compat"] => {
  if (!override) return base;
  const merged = { ...base, ...override } as NonNullable<Model<Api>["compat"]>;
  const baseNested = base as Record<string, unknown> | undefined;
  const overrideNested = override as Record<string, unknown>;
  const mergedNested = merged as Record<string, unknown>;
  for (const key of [
    "openRouterRouting",
    "vercelGatewayRouting",
    "chatTemplateKwargs",
  ] as const) {
    const baseValue = baseNested?.[key];
    const overrideValue = overrideNested[key];
    if (
      (typeof baseValue === "object" && baseValue !== null) ||
      (typeof overrideValue === "object" && overrideValue !== null)
    ) {
      mergedNested[key] = {
        ...(baseValue as object | undefined),
        ...(overrideValue as object | undefined),
      };
    }
  }
  return merged;
};

const applyModelOverride = (
  model: Model<Api>,
  override: ModelsJsonModelOverride | undefined,
): Model<Api> => {
  if (!override) return model;
  const { headers: _rawHeaders, ...safeOverride } = override;
  return {
    ...model,
    ...safeOverride,
    thinkingLevelMap: override.thinkingLevelMap
      ? { ...model.thinkingLevelMap, ...override.thinkingLevelMap }
      : model.thinkingLevelMap,
    cost: override.cost ? { ...model.cost, ...override.cost } : model.cost,
    compat: mergeModelCompat(model.compat, override.compat),
  };
};

const createConfiguredModel = (
  providerId: string,
  provider: ModelsJsonProvider,
  definition: ModelsJsonModel,
  transportDefaults?: Model<Api>,
  metadataDefaults?: Model<Api>,
): Model<Api> => {
  const api =
    definition.api ??
    provider.api ??
    metadataDefaults?.api ??
    transportDefaults?.api;
  const baseUrl =
    definition.baseUrl ??
    provider.baseUrl ??
    metadataDefaults?.baseUrl ??
    transportDefaults?.baseUrl;
  if (!api || !baseUrl) {
    throw new Error(
      `Provider "${providerId}" model "${definition.id}" requires api and baseUrl.`,
    );
  }
  return {
    id: definition.id,
    name: definition.name ?? metadataDefaults?.name ?? definition.id,
    api,
    provider: providerId,
    baseUrl,
    reasoning: definition.reasoning ?? metadataDefaults?.reasoning ?? false,
    thinkingLevelMap: definition.thinkingLevelMap
      ? {
          ...metadataDefaults?.thinkingLevelMap,
          ...definition.thinkingLevelMap,
        }
      : metadataDefaults?.thinkingLevelMap,
    input: definition.input ?? metadataDefaults?.input ?? ["text"],
    cost: {
      input: definition.cost?.input ?? metadataDefaults?.cost.input ?? 0,
      output: definition.cost?.output ?? metadataDefaults?.cost.output ?? 0,
      cacheRead:
        definition.cost?.cacheRead ?? metadataDefaults?.cost.cacheRead ?? 0,
      cacheWrite:
        definition.cost?.cacheWrite ?? metadataDefaults?.cost.cacheWrite ?? 0,
    },
    contextWindow:
      definition.contextWindow ?? metadataDefaults?.contextWindow ?? 128_000,
    maxTokens: definition.maxTokens ?? metadataDefaults?.maxTokens ?? 16_384,
    headers: metadataDefaults?.headers
      ? { ...metadataDefaults.headers }
      : undefined,
    compat: mergeModelCompat(
      metadataDefaults?.compat ?? provider.compat,
      definition.compat,
    ),
  };
};

const extensionModels = (provider: RuntimeProviderDefinition): Model<Api>[] =>
  provider.models.map((definition) => ({
    id: definition.id,
    name: definition.name,
    api: provider.api as Api,
    provider: provider.name,
    baseUrl: provider.baseUrl,
    reasoning: definition.reasoning ?? false,
    input: (definition.input ?? ["text"]).filter(
      (input): input is "text" | "image" =>
        input === "text" || input === "image",
    ),
    cost: {
      input: definition.cost?.input ?? 0,
      output: definition.cost?.output ?? 0,
      cacheRead: definition.cost?.cacheRead ?? 0,
      cacheWrite: definition.cost?.cacheWrite ?? 0,
    },
    contextWindow: definition.contextWindow,
    maxTokens: definition.maxTokens,
    headers: mergeModelHeaders(undefined, provider.headers),
  }));

export class ModelRuntime {
  private readonly builtins = new Map<string, Model<Api>[]>();
  private builtinsLoaded = false;
  private readonly dynamicCatalogs = new Map<string, RuntimeCatalogEntry>();
  private readonly storedCatalogs = new Map<string, StoredCatalogEntry>();
  private readonly liveCatalogs = new Map<string, LiveCatalogEntry>();
  private readonly extensionProviders = new Map<
    string,
    RuntimeProviderDefinition
  >();
  private readonly managedProviderModels = new Map<string, Model<Api>[]>();
  private readonly registeredModels = new Map<
    string,
    Map<string, Model<Api>>
  >();
  private composed = new Map<string, Map<string, Model<Api>>>();
  private config = ModelConfig.empty();
  private modelsPath?: string;
  private storePath?: string;
  private livePath?: string;
  private stellaDataDir?: string;
  private readonly liveRefreshes = new Map<string, Promise<void>>();
  /** Why the last ask for each provider's list failed, cleared when one succeeds. */
  private readonly providerListFailures = new Map<string, string>();
  private readonly providerRefreshes = new Map<
    string,
    { promise: Promise<boolean>; force: boolean }
  >();
  private refreshedAt: number | null = null;
  /** The chat models installed in the model servers running on this computer, as last asked. */
  private localServerModels: Model<Api>[] = [];
  private localServerProbe?: Promise<void>;
  private compositionErrors: string[] = [];
  private compositionFailedProviders = new Set<string>();
  private catalogBaseUrl = DEFAULT_CATALOG_BASE_URL;
  private catalogRequestTimeoutMs = REMOTE_CATALOG_TIMEOUT_MS;
  private revision = Date.now() * 1_000;
  private publishedContent?: Omit<ModelRuntimeSnapshot, "revision">;
  private readonly snapshotModels = new WeakMap<Model<Api>, Model<Api>>();
  private readonly catalogChangeListeners = new Set<
    (snapshot: ModelRuntimeSnapshot) => void
  >();

  private ensureBuiltinsLoaded(): void {
    if (this.builtinsLoaded) return;
    for (const [providerId, models] of bundledModels()) {
      this.builtins.set(providerId, models.map(ownModel));
    }
    this.builtinsLoaded = true;
    this.recompose();
  }

  /**
   * Loads the bundled catalog, the lists saved from earlier fetches and models.json. Never asks
   * the network: a provider's list is fetched only when its picker opens (`getSnapshotForListing`
   * with `providers`), or when a Stella-relayed model a turn needs isn't known yet
   * (`ensureProviderModel`).
   */
  async initialize(options: {
    stellaDataDir: string;
    catalogBaseUrl?: string;
    catalogRequestTimeoutMs?: number;
  }): Promise<void> {
    this.ensureBuiltinsLoaded();
    const revisionBeforeInitialization = this.revision;
    this.modelsPath = path.join(options.stellaDataDir, "models.json");
    this.storePath = path.join(options.stellaDataDir, "models-store.json");
    this.livePath = path.join(options.stellaDataDir, "models-live.json");
    this.stellaDataDir = options.stellaDataDir;
    this.catalogBaseUrl = options.catalogBaseUrl ?? DEFAULT_CATALOG_BASE_URL;
    this.catalogRequestTimeoutMs =
      options.catalogRequestTimeoutMs ?? REMOTE_CATALOG_TIMEOUT_MS;
    await this.readStoredCatalogs();
    this.readLiveCatalogs();
    await this.reloadConfig();
    if (this.revision === revisionBeforeInitialization) {
      this.publishCatalogSnapshot();
    }
  }

  private async readStoredCatalogs(): Promise<void> {
    if (!this.storePath) return;
    try {
      const parsed = JSON.parse(
        fs.readFileSync(this.storePath, "utf8"),
      ) as StoredCatalogs;
      for (const [providerId, entry] of Object.entries(parsed)) {
        if (isRetiredAssistantProvider(providerId)) continue;
        if (!entry || !Array.isArray(entry.models)) continue;
        this.storedCatalogs.set(providerId, structuredClone(entry));
        const validation = await validateRemoteCatalogEntries(
          providerId,
          entry.models,
        );
        this.dynamicCatalogs.set(providerId, {
          models: validation.models.map(deepFreeze),
          checkedAt: validation.invalidCount > 0 ? undefined : entry.checkedAt,
        });
      }
    } catch {
    }
    const checkedAts = [...this.dynamicCatalogs.values()]
      .map((entry) => entry.checkedAt)
      .filter((checkedAt): checkedAt is number => checkedAt !== undefined);
    if (this.refreshedAt === null && checkedAts.length > 0) {
      this.refreshedAt = Math.max(...checkedAts);
    }
  }

  private readLiveCatalogs(): void {
    if (!this.livePath) return;
    try {
      const parsed = JSON.parse(fs.readFileSync(this.livePath, "utf8")) as Record<
        string,
        LiveCatalogEntry
      >;
      for (const [providerId, entry] of Object.entries(parsed)) {
        if (!hasLiveProviderModelList(providerId)) continue;
        if (!entry || !Array.isArray(entry.models)) continue;
        this.liveCatalogs.set(providerId, {
          models: entry.models.filter(
            (model) => typeof model?.id === "string" && model.id.length > 0,
          ),
          checkedAt: Number(entry.checkedAt) || 0,
        });
      }
    } catch {
      this.liveCatalogs.clear();
    }
  }

  private writeLiveCatalogs(): void {
    if (!this.livePath) return;
    ensurePrivateDirSync(path.dirname(this.livePath));
    writePrivateFileSync(
      this.livePath,
      JSON.stringify(Object.fromEntries(this.liveCatalogs)),
    );
  }

  private async liveListApiKey(providerId: string): Promise<string | undefined> {
    if (!this.stellaDataDir) return undefined;
    try {
      return (
        (await getAccessibleLocalLlmApiKey(this.stellaDataDir, providerId))?.trim() ||
        (await getAccessibleLocalLlmOAuthApiKey(this.stellaDataDir, providerId))?.trim() ||
        this.getRuntimeManagedApiKey(providerId)
      );
    } catch {
      return undefined;
    }
  }

  /** The provider's own public model list (or, with the user's key, their account's list). */
  private refreshLiveCatalog(
    providerId: string,
    options: { force?: boolean; signal?: AbortSignal },
  ): Promise<void> {
    if (!hasLiveProviderModelList(providerId) || !this.builtins.has(providerId)) {
      return Promise.resolve();
    }
    const checkedAt = this.liveCatalogs.get(providerId)?.checkedAt;
    if (
      !options.force &&
      checkedAt !== undefined &&
      steadyNow() - checkedAt < PROVIDER_LIST_FRESH_MS
    ) {
      return Promise.resolve();
    }
    if (this.config.getProvider(providerId)?.baseUrl) return Promise.resolve();
    const existing = this.liveRefreshes.get(providerId);
    if (existing) return existing;
    const promise = (async () => {
      const models = await fetchLiveProviderModels(providerId, {
        apiKey: await this.liveListApiKey(providerId),
        signal: options.signal,
      });
      if (!models || options.signal?.aborted) return;
      this.liveCatalogs.set(providerId, { models, checkedAt: steadyNow() });
      this.writeLiveCatalogs();
    })().finally(() => {
      if (this.liveRefreshes.get(providerId) === promise) {
        this.liveRefreshes.delete(providerId);
      }
    });
    this.liveRefreshes.set(providerId, promise);
    return promise;
  }

  /**
   * Asks the model servers on this computer which models they have, so Models lists what is
   * really installed. Asked only when Models opens or refreshes, or when an agent's model or
   * models.json is a local one, never at start: most people have no local server, and a refused
   * connection to a closed port is slow on Windows. A local turn doesn't need the answer; its
   * model is built from its id.
   */
  private refreshLocalServers(): Promise<void> {
    this.localServerProbe ??= discoverLocalModels()
      .then((models) => {
        if (jsonEqual(models, this.localServerModels)) return;
        this.localServerModels = models.map(deepFreeze);
        this.recompose();
      })
      .catch(() => undefined)
      .finally(() => {
        this.localServerProbe = undefined;
      });
    return this.localServerProbe;
  }

  private writeStoredCatalogs(): void {
    if (!this.storePath) return;
    const stored = Object.fromEntries(this.storedCatalogs) as StoredCatalogs;
    ensurePrivateDirSync(path.dirname(this.storePath));
    writePrivateFileSync(this.storePath, JSON.stringify(stored, null, 2));
  }

  private setRefreshedCatalog(
    providerId: string,
    entry: RuntimeCatalogEntry,
  ): void {
    this.dynamicCatalogs.set(providerId, {
      ...entry,
      models: entry.models.map(deepFreeze),
    });
    this.storedCatalogs.set(providerId, structuredClone(entry));
  }

  private recompose(): void {
    const providerIds = new Set<string>([
      ...this.builtins.keys(),
      ...this.dynamicCatalogs.keys(),
      ...this.config.getProviderIds(),
      ...this.extensionProviders.keys(),
      ...this.managedProviderModels.keys(),
      ...this.registeredModels.keys(),
      ...(this.localServerModels.length > 0 ? [LOCAL_MODEL_PROVIDER_ID] : []),
    ]);
    const next = new Map<string, Map<string, Model<Api>>>();
    const compositionErrors: string[] = [];
    const compositionFailedProviders = new Set<string>();

    for (const providerId of providerIds) {
      if (isRetiredAssistantProvider(providerId)) continue;
      const composeProvider = (
        providerConfig: ModelsJsonProvider | undefined,
      ): Map<string, Model<Api>> => {
        const models = new Map<string, Model<Api>>(
          (this.builtins.get(providerId) ?? []).map((model) => [
            model.id,
            model,
          ]),
        );
        for (const dynamic of this.dynamicCatalogs.get(providerId)?.models ??
          []) {
          models.set(dynamic.id, dynamic);
        }
        for (const listed of unlistedLiveModels(
          providerId,
          [...models.values()],
          this.liveCatalogs.get(providerId)?.models ?? [],
        )) {
          models.set(listed.id, listed);
        }
        for (const managed of this.managedProviderModels.get(providerId) ??
          []) {
          models.set(managed.id, managed);
        }
        if (providerId === LOCAL_MODEL_PROVIDER_ID) {
          for (const installed of this.localServerModels) {
            models.set(installed.id, installed);
          }
        }

        if (providerConfig) {
          for (const [modelId, model] of models) {
            models.set(modelId, {
              ...model,
              api: providerConfig.api ?? model.api,
              baseUrl: providerConfig.baseUrl ?? model.baseUrl,
              compat: mergeModelCompat(model.compat, providerConfig.compat),
            });
          }
          for (const definition of providerConfig.models ?? []) {
            const metadataDefaults = models.get(definition.id);
            const transportDefaults =
              metadataDefaults ?? models.values().next().value;
            models.set(
              definition.id,
              createConfiguredModel(
                providerId,
                providerConfig,
                definition,
                transportDefaults,
                metadataDefaults,
              ),
            );
          }
        }

        const extension = this.extensionProviders.get(providerId);
        if (extension) {
          for (const model of extensionModels(extension)) {
            models.set(model.id, model);
          }
        }

        for (const model of this.registeredModels.get(providerId)?.values() ??
          []) {
          models.set(model.id, model);
        }

        if (providerConfig?.modelOverrides) {
          for (const [modelId, override] of Object.entries(
            providerConfig.modelOverrides,
          )) {
            const model = models.get(modelId);
            if (model) {
              models.set(modelId, applyModelOverride(model, override));
            }
          }
        }
        for (const [modelId, model] of models) {
          models.set(modelId, sealComposedModel(model));
        }
        return models;
      };

      const providerConfig = this.config.getProvider(providerId);
      let models: Map<string, Model<Api>>;
      try {
        models = composeProvider(providerConfig);
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        compositionErrors.push(
          `models.json Provider "${providerId}": ${detail}`,
        );
        compositionFailedProviders.add(providerId);
        models = composeProvider(undefined);
      }
      if (models.size > 0) next.set(providerId, models);
    }
    this.composed = next;
    this.compositionErrors = compositionErrors;
    this.compositionFailedProviders = compositionFailedProviders;
    this.publishCatalogChangeIfNeeded();
  }

  private publishCatalogChangeIfNeeded(): void {
    const { revision: _revision, ...content } = this.getSnapshot();
    if (
      this.publishedContent !== undefined &&
      jsonEqual(content, this.publishedContent)
    ) {
      return;
    }
    this.publishedContent = content;
    this.publishCatalogSnapshot(content);
  }

  private publishCatalogSnapshot(
    content: Omit<ModelRuntimeSnapshot, "revision"> = this.getSnapshot(),
  ): void {
    this.revision += 1;
    const published: ModelRuntimeSnapshot = {
      ...content,
      revision: this.revision,
    };
    for (const listener of this.catalogChangeListeners) {
      try {
        listener(published);
      } catch {
      }
    }
  }

  onCatalogChanged(
    listener: (snapshot: ModelRuntimeSnapshot) => void,
  ): () => void {
    this.ensureBuiltinsLoaded();
    this.catalogChangeListeners.add(listener);
    return () => this.catalogChangeListeners.delete(listener);
  }

  async reloadConfig(): Promise<void> {
    this.ensureBuiltinsLoaded();
    this.config = await ModelConfig.load(this.modelsPath);
    this.recompose();
  }

  setExtensionProviders(providers: readonly RuntimeProviderDefinition[]): void {
    this.ensureBuiltinsLoaded();
    this.extensionProviders.clear();
    for (const provider of providers) {
      if (isRetiredAssistantProvider(provider.name)) continue;
      this.extensionProviders.set(provider.name, structuredClone(provider));
    }
    this.recompose();
  }

  setManagedProviderModels(
    providerId: string,
    models: readonly Model<Api>[],
  ): void {
    this.ensureBuiltinsLoaded();
    if (isRetiredAssistantProvider(providerId)) return;
    this.managedProviderModels.set(
      providerId,
      models.map((model) => ownModel({ ...model, provider: providerId })),
    );
    this.recompose();
  }

  registerModel(providerId: string, model: Model<Api>): void {
    this.ensureBuiltinsLoaded();
    if (isRetiredAssistantProvider(providerId)) return;
    const models = this.registeredModels.get(providerId) ?? new Map();
    models.set(model.id, ownModel(model));
    this.registeredModels.set(providerId, models);
    this.recompose();
  }

  unregisterModel(providerId: string, modelId: string): void {
    this.ensureBuiltinsLoaded();
    const models = this.registeredModels.get(providerId);
    if (!models) return;
    models.delete(modelId);
    if (models.size === 0) this.registeredModels.delete(providerId);
    this.recompose();
  }

  private async refreshProviderOnce(
    providerId: string,
    options: { force?: boolean; lifecycleSignal?: AbortSignal },
  ): Promise<boolean> {
    if (isRetiredAssistantProvider(providerId)) {
      this.dynamicCatalogs.delete(providerId);
      this.storedCatalogs.delete(providerId);
      return false;
    }
    const stored = this.dynamicCatalogs.get(providerId);
    if (
      !options.force &&
      stored?.checkedAt !== undefined &&
      savedAgeMs(stored.checkedAt) < PROVIDER_LIST_FRESH_MS
    ) {
      return false;
    }
    const timeoutSignal = AbortSignal.timeout(this.catalogRequestTimeoutMs);
    const signal = options.lifecycleSignal
      ? AbortSignal.any([options.lifecycleSignal, timeoutSignal])
      : timeoutSignal;
    let response: Response;
    let payload: unknown;
    try {
      response = await fetch(
        new URL(
          `/api/models/providers/${encodeURIComponent(providerId)}`,
          this.catalogBaseUrl,
        ),
        { headers: { accept: "application/json" }, signal },
      );
      payload = response.ok ? ((await response.json()) as unknown) : undefined;
    } catch (error) {
      throw describeCatalogFetchFailure(providerId, error, {
        timeoutMs: timeoutSignal.aborted
          ? this.catalogRequestTimeoutMs
          : undefined,
        cancelled: options.lifecycleSignal?.aborted === true,
      });
    }
    const checkedAt = Date.now();
    if (response.status === 404 || response.status === 501) {
      this.setRefreshedCatalog(providerId, {
        models: stored?.models ?? [],
        checkedAt,
      });
      return true;
    }
    if (!response.ok) {
      throw new Error(
        `Model catalog request failed for ${providerId}: ${response.status}`,
      );
    }
    const entries = Array.isArray(payload)
      ? payload
      : payload && typeof payload === "object" && "models" in payload
        ? (payload as { models?: unknown }).models
        : payload && typeof payload === "object"
          ? Object.values(payload)
          : [];
    if (!Array.isArray(entries)) {
      throw new Error(`Invalid model catalog for ${providerId}`);
    }
    const validation = await validateRemoteCatalogEntries(providerId, entries);
    if (entries.length > 0 && validation.validCount === 0) {
      throw new Error(
        `Invalid model catalog for ${providerId}: non-empty payload contained ${validation.invalidCount} invalid ${validation.invalidCount === 1 ? "entry" : "entries"} and no valid entries`,
      );
    }
    this.setRefreshedCatalog(providerId, {
      models: validation.models,
      checkedAt,
    });
    return true;
  }

  private refreshProvider(
    providerId: string,
    options: { force?: boolean; lifecycleSignal?: AbortSignal },
  ): Promise<boolean> {
    const existing = this.providerRefreshes.get(providerId);
    if (existing) {
      if (options.force && !existing.force) {
        return existing.promise.then(
          () => this.refreshProvider(providerId, options),
          () => this.refreshProvider(providerId, options),
        );
      }
      return existing.promise;
    }
    const promise = this.refreshProviderOnce(providerId, options).finally(
      () => {
        if (this.providerRefreshes.get(providerId)?.promise === promise) {
          this.providerRefreshes.delete(providerId);
        }
      },
    );
    this.providerRefreshes.set(providerId, {
      promise,
      force: options.force === true,
    });
    return promise;
  }

  async ensureProviderModel(
    providerId: string,
    modelIds: readonly string[],
  ): Promise<Model<Api> | undefined> {
    this.ensureBuiltinsLoaded();
    const candidates = Array.from(
      new Set(modelIds.map((id) => id.trim()).filter(Boolean)),
    );
    const findCandidate = (): Model<Api> | undefined => {
      for (const modelId of candidates) {
        const model = this.getModel(providerId, modelId);
        if (model) return model;
      }
      return undefined;
    };
    const cached = findCandidate();
    if (cached) return cached;
    if (!(STELLA_RELAY_PROVIDERS as readonly string[]).includes(providerId)) {
      return undefined;
    }
    const activeRefresh = this.providerRefreshes.get(providerId);
    if (activeRefresh) {
      await activeRefresh.promise;
      this.recompose();
      const refreshedByActiveRequest = findCandidate();
      if (refreshedByActiveRequest) return refreshedByActiveRequest;
    }
    await this.refreshProvider(providerId, { force: true });
    this.refreshedAt = Date.now();
    this.writeStoredCatalogs();
    this.recompose();
    return findCandidate();
  }

  /**
   * Fetches the model lists of these providers, and only these: the published catalog (pi.dev)
   * and the provider's own public list. Called when the user opens a provider's model picker;
   * nothing calls it at start or on a timer. A list fetched less than `PROVIDER_LIST_FRESH_MS`
   * ago is kept unless `force` (the picker's refresh button).
   */
  async refreshProviderLists(
    providerIds: readonly string[],
    options: { force?: boolean; signal?: AbortSignal } = {},
  ): Promise<void> {
    this.ensureBuiltinsLoaded();
    const requested = [...new Set(providerIds.map((id) => id.trim()))].filter(
      (providerId) =>
        providerId &&
        providerId !== LOCAL_MODEL_PROVIDER_ID &&
        !isRetiredAssistantProvider(providerId) &&
        (this.builtins.has(providerId) ||
          (STELLA_RELAY_PROVIDERS as readonly string[]).includes(providerId)),
    );
    if (requested.length === 0) return;
    // The error shown is the latest ask's: a provider whose section was closed since keeps no
    // banner its own retry can't clear.
    this.providerListFailures.clear();
    let fetched = false;
    await Promise.all(
      requested.map(async (providerId) => {
        const [published, live] = await Promise.allSettled([
          this.refreshProvider(providerId, {
            force: options.force,
            lifecycleSignal: options.signal,
          }),
          this.refreshLiveCatalog(providerId, options),
        ]);
        if (published.status === "fulfilled" && published.value) fetched = true;
        const failure = [published, live].flatMap((result) =>
          result.status === "rejected" &&
          !(result.reason instanceof CatalogRefreshCancelledError)
            ? [result.reason instanceof Error ? result.reason.message : String(result.reason)]
            : [],
        );
        if (failure.length > 0) {
          console.warn(`[stella:model-runtime] ${failure.join("; ")}`);
          this.providerListFailures.set(providerId, failure.join("; "));
        } else {
          this.providerListFailures.delete(providerId);
        }
      }),
    );
    if (options.signal?.aborted) return;
    if (fetched) {
      this.refreshedAt = Date.now();
      this.writeStoredCatalogs();
    }
    this.recompose();
  }

  /**
   * The catalog for a model picker. Reads what is saved and bundled; asks the network only for
   * `providers`, the provider sections the user has open.
   */
  async getSnapshotForListing(
    options: {
      forceRefresh?: boolean;
      /** Models is open: look for local model servers even when no agent uses one. */
      discoverLocalModels?: boolean;
      /** The providers whose model lists the user opened: fetch these (and only these). */
      providers?: readonly string[];
    } = {},
  ): Promise<ModelRuntimeSnapshot> {
    await this.reloadConfig();
    const lookForLocal =
      options.discoverLocalModels ||
      options.providers?.includes(LOCAL_MODEL_PROVIDER_ID) ||
      this.usesLocalModel();
    const local = options.forceRefresh
      ? this.refreshLocalServers()
      : lookForLocal
        ? (void this.refreshLocalServers(), undefined)
        : undefined;
    await Promise.all([
      local,
      options.providers?.length
        ? this.refreshProviderLists(options.providers, {
            force: options.forceRefresh,
          })
        : undefined,
    ]);
    return this.getSnapshot();
  }

  /** Whether an agent's chosen model is on a local server, or models.json sets one up. */
  private usesLocalModel(): boolean {
    if (this.config.getProvider(LOCAL_MODEL_PROVIDER_ID)) return true;
    if (!this.stellaDataDir) return false;
    try {
      const preferences = loadLocalPreferences(this.stellaDataDir);
      return [
        ...Object.values(preferences.modelOverrides),
        ...Object.values(preferences.defaultModels),
      ].some((model) => model.startsWith(`${LOCAL_MODEL_PROVIDER_ID}/`));
    } catch {
      return false;
    }
  }

  getModels(providerId: string): Model<Api>[] {
    this.ensureBuiltinsLoaded();
    return [...(this.composed.get(providerId)?.values() ?? [])].map(cloneModel);
  }

  getModel(providerId: string, modelId: string): Model<Api> | undefined {
    this.ensureBuiltinsLoaded();
    const model = this.composed.get(providerId)?.get(modelId);
    return model ? cloneModel(model) : undefined;
  }

  getAllModels(): Model<Api>[] {
    this.ensureBuiltinsLoaded();
    return [...this.composed.values()].flatMap((models) =>
      [...models.values()].map(cloneModel),
    );
  }

  getProviderIds(): string[] {
    this.ensureBuiltinsLoaded();
    return [...this.composed.keys()].sort();
  }

  isRegisteredReference(reference: string): boolean {
    this.ensureBuiltinsLoaded();
    const normalized = reference.trim();
    if (!normalized) return false;
    for (const [providerId, models] of this.composed) {
      for (const model of models.values()) {
        if (
          normalized === model.id ||
          normalized === `${providerId}/${model.id}` ||
          normalized === `${model.provider}/${model.id}`
        ) {
          return true;
        }
      }
    }
    return false;
  }

  getConfiguredApiKey(providerId: string): string | undefined {
    this.ensureBuiltinsLoaded();
    return resolveModelConfigValue(
      this.compositionFailedProviders.has(providerId)
        ? undefined
        : this.config.getProvider(providerId)?.apiKey,
    );
  }

  hasConfiguredApiKey(providerId: string): boolean {
    this.ensureBuiltinsLoaded();
    return isModelConfigValueConfigured(
      this.compositionFailedProviders.has(providerId)
        ? undefined
        : this.config.getProvider(providerId)?.apiKey,
    );
  }

  hasRuntimeManagedAuth(providerId: string): boolean {
    this.ensureBuiltinsLoaded();
    const extension = this.extensionProviders.get(providerId);
    const provider = this.compositionFailedProviders.has(providerId)
      ? undefined
      : this.config.getProvider(providerId);
    return (
      provider?.apiKey !== undefined ||
      hasStaticAuthHeader(provider?.headers) ||
      provider?.models?.some((model) => hasStaticAuthHeader(model.headers)) ||
      Object.values(provider?.modelOverrides ?? {}).some((override) =>
        hasStaticAuthHeader(override.headers),
      ) ||
      Boolean(extension?.apiKeyEnv) ||
      hasStaticAuthHeader(extension?.headers)
    );
  }

  hasRuntimeProviderOrigin(providerId: string): boolean {
    this.ensureBuiltinsLoaded();
    return (
      !this.compositionFailedProviders.has(providerId) &&
      (this.config.getProvider(providerId) !== undefined ||
        this.extensionProviders.has(providerId))
    );
  }

  allowsCredentiallessRouting(providerId: string): boolean {
    this.ensureBuiltinsLoaded();
    const provider = this.compositionFailedProviders.has(providerId)
      ? undefined
      : this.config.getProvider(providerId);
    if (
      this.builtins.has(providerId) ||
      !this.hasRuntimeProviderOrigin(providerId) ||
      provider?.authHeader === true ||
      this.hasRuntimeManagedAuth(providerId)
    ) {
      return false;
    }
    return true;
  }

  getRuntimeManagedApiKey(providerId: string): string | undefined {
    this.ensureBuiltinsLoaded();
    const configured = this.compositionFailedProviders.has(providerId)
      ? undefined
      : this.config.getProvider(providerId)?.apiKey;
    if (configured !== undefined) {
      const apiKey = resolveModelConfigValue(configured);
      if (!apiKey) {
        throw new Error(
          `Required models.json API key for provider "${providerId}" could not be resolved.`,
        );
      }
      return apiKey;
    }
    const extension = this.extensionProviders.get(providerId);
    if (!extension?.apiKeyEnv) return undefined;
    const apiKey = process.env[extension.apiKeyEnv]?.trim();
    if (!apiKey) {
      throw new Error(
        `Extension provider "${providerId}" requires environment variable "${extension.apiKeyEnv}".`,
      );
    }
    return apiKey;
  }

  usesConfiguredAuthHeader(providerId: string): boolean {
    this.ensureBuiltinsLoaded();
    return (
      !this.compositionFailedProviders.has(providerId) &&
      this.config.getProvider(providerId)?.authHeader === true
    );
  }

  getConfiguredHeaders(
    providerId: string,
    modelId: string,
  ): Record<string, string> | undefined {
    this.ensureBuiltinsLoaded();
    const provider = this.compositionFailedProviders.has(providerId)
      ? undefined
      : this.config.getProvider(providerId);
    const providerHeaders = resolveModelConfigHeaders(
      provider?.headers,
      `provider "${providerId}"`,
    );
    const definitionHeaders = resolveModelConfigHeaders(
      provider?.models?.find((model) => model.id === modelId)?.headers,
      `model "${providerId}/${modelId}"`,
    );
    const modelHeaders = resolveModelConfigHeaders(
      provider?.modelOverrides?.[modelId]?.headers,
      `model "${providerId}/${modelId}"`,
    );
    const headers = mergeModelHeaders(
      mergeModelHeaders(providerHeaders, definitionHeaders),
      modelHeaders,
    );
    return headers;
  }

  private toSnapshotModel(model: Model<Api>): Model<Api> {
    let view = this.snapshotModels.get(model);
    if (!view) {
      const { headers: _headers, ...safeModel } = model;
      view = Object.freeze(safeModel) as Model<Api>;
      this.snapshotModels.set(model, view);
    }
    return view;
  }

  getModelCount(): number {
    this.ensureBuiltinsLoaded();
    let count = 0;
    for (const models of this.composed.values()) count += models.size;
    return count;
  }

  getSnapshot(): ModelRuntimeSnapshot {
    this.ensureBuiltinsLoaded();
    return {
      revision: this.revision,
      models: [...this.composed.values()].flatMap((models) =>
        [...models.values()].map((model) => this.toSnapshotModel(model)),
      ),
      runtimeManagedProviders: [
        ...new Set<string>([
          ...this.config
            .getProviderIds()
            .filter(
              (providerId) =>
                !this.compositionFailedProviders.has(providerId) &&
                !isRetiredAssistantProvider(providerId),
            ),
          ...this.extensionProviders.keys(),
          ...this.registeredModels.keys(),
        ]),
      ]
        .sort()
        .map((id) => ({
          id,
          authManaged: this.hasRuntimeManagedAuth(id),
          credentialless: this.allowsCredentiallessRouting(id),
        })),
      refreshedAt: this.refreshedAt,
      configError:
        [this.config.getError(), ...this.compositionErrors]
          .filter((error): error is string => Boolean(error))
          .join("\n") || undefined,
      catalogError:
        this.providerListFailures.size > 0
          ? `Model catalog refresh failed for ${[...this.providerListFailures]
              .map(([providerId, error]) => `${providerId}: ${error}`)
              .join("; ")}`
          : undefined,
    };
  }
}

export const modelRuntime = new ModelRuntime();
