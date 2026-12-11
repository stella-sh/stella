import { steadyNow } from "@stella/contracts/server-clock";
import { useBackendValue } from "@/platform/backend/use-backend-view";
import type { BillingStatus } from "@stella/contracts/backend/billing";
import { normalizeBillingPlan } from "@stella/contracts/billing-plans";
import { useCallback, useMemo } from "react";
import { isWebsiteHost } from "@/platform/capabilities";
import { useDesktopAuthSession, getAuthSessionSnapshot } from "@/global/auth/services/auth-session";
import { backendClient, subscribeBackendAccount } from "@/platform/backend/backend-client";
import { fetchStellaModels } from "@/platform/backend/stella-models";
import {
  getProviderDisplayName,
  groupCatalogModelsByProvider,
  mergeCatalogModels,
  normalizeRuntimeCatalogSnapshot,
  normalizeStellaCatalogModels,
  searchCatalogModels,
  type CatalogDefaultModel,
  type CatalogModel,
  type ManagedRuntimeCatalogPayload,
  type ProviderGroup,
} from "@/global/settings/lib/model-catalog";
import {
  resolveBillingAudience,
  type ManagedModelAudience,
} from "@/global/billing/audience";
import {
  createResourceStore,
  useResourceStore,
} from "@/shared/lib/resource-cache";
import { useChatComputerLabel, useChatComputerModels } from "@/features/execution-placement/chat-computer";

type StellaCatalogPayload = {
  models: CatalogModel[];
  defaults: CatalogDefaultModel[];
};

type AuthSessionData =
  | {
      user?: {
        id?: string | null;
        email?: string | null;
        isAnonymous?: boolean | null;
      } | null;
      session?: {
        id?: string | null;
      } | null;
    }
  | null
  | undefined;

const MODEL_CATALOG_REFRESH_INTERVAL_MS = 24 * 60 * 60 * 1000;

const CLOCK_SET_BACK_REVISIONS = 60_000 * 1_000;

const EMPTY_STELLA: StellaCatalogPayload = { models: [], defaults: [] };
const EMPTY_MANAGED: ManagedRuntimeCatalogPayload = {
  revision: 0,
  directModels: [],
};

const stellaCatalogStore = createResourceStore<string, StellaCatalogPayload>({
  staleMs: MODEL_CATALOG_REFRESH_INTERVAL_MS,
  fetcher: async () => {
    const data = await fetchStellaModels();
    return {
      models: normalizeStellaCatalogModels(data?.data ?? []),
      defaults: data.defaults ?? [],
    };
  },
});

const managedGatewayStore = createResourceStore<"default", ManagedRuntimeCatalogPayload>({
  staleMs: MODEL_CATALOG_REFRESH_INTERVAL_MS,
  accept: (next, current) =>
    next.revision > current.revision ||
    current.revision - next.revision > CLOCK_SET_BACK_REVISIONS,
  fetcher: async (_key, context) => {
    const data = await window.desktop?.system?.listLlmModels?.({
      forceRefresh: context.force,
    });
    if (!data) throw new Error("Model catalog IPC bridge is unavailable.");
    return normalizeRuntimeCatalogSnapshot(data);
  },
});

const ACCOUNT_MODELS_REFRESH_INTERVAL_MS = 60 * 60 * 1000;

const accountModelsStore = createResourceStore<string, CatalogModel[]>({
  staleMs: ACCOUNT_MODELS_REFRESH_INTERVAL_MS,
  fetcher: async (key) => {
    const providers = key.slice(key.lastIndexOf("|") + 1).split(",").filter(Boolean);
    const lists = await Promise.all(
      providers.map((provider) =>
        backendClient
          .call("providers.listModels", { provider })
          .then(({ models }) =>
            models.map(
              (model): CatalogModel => ({
                id: `${provider}/${model.id}`,
                modelId: model.id,
                name: model.name || model.id,
                provider,
                providerName: getProviderDisplayName(provider),
                source: "local",
                contextWindow: model.contextWindow,
                input: model.supportsImages ? ["text", "image"] : ["text"],
                reasoning: model.reasoning,
              }),
            ),
          )
          .catch(() => []),
      ),
    );
    return lists.flat();
  },
});

const LOCAL_MODEL_REDISCOVERY_COOLDOWN_MS = 30_000;
let lastLocalModelRediscoveryAt = 0;

const shouldNormalizeManagedSnapshot = (
  snapshot: Parameters<typeof normalizeRuntimeCatalogSnapshot>[0],
): boolean => {
  const current = managedGatewayStore.get("default").data;
  if (!current) return true;
  const nextRevision = snapshot?.revision ?? 0;
  return (
    nextRevision > current.revision ||
    current.revision - nextRevision > CLOCK_SET_BACK_REVISIONS
  );
};

subscribeBackendAccount(() => {
  lastLocalModelRediscoveryAt = 0;
});

/**
 * Asks this computer's runtime to look again for local model servers (Ollama, LM Studio…), so a
 * server started or a model pulled since shows in Models; what it finds arrives as a catalog update.
 */
export const rediscoverLocalModels = (options?: { force?: boolean }): void => {
  if (typeof window === "undefined" || isWebsiteHost()) return;
  const now = steadyNow();
  if (!options?.force && now - lastLocalModelRediscoveryAt < LOCAL_MODEL_REDISCOVERY_COOLDOWN_MS) {
    return;
  }
  lastLocalModelRediscoveryAt = now;
  void window.desktop?.system
    ?.listLlmModels?.({ discoverLocalModels: true })
    ?.then((snapshot) => {
      if (!shouldNormalizeManagedSnapshot(snapshot)) return;
      managedGatewayStore.push("default", normalizeRuntimeCatalogSnapshot(snapshot));
    })
    .catch(() => undefined);
};

if (typeof window !== "undefined") {
  window.desktop?.system?.onLlmModelsUpdated?.((snapshot) => {
    if (!shouldNormalizeManagedSnapshot(snapshot)) return;
    managedGatewayStore.push("default", normalizeRuntimeCatalogSnapshot(snapshot));
  });
}

/** Asking again for a provider's list sooner than this reads the runtime's saved list anyway. */
const PROVIDER_LIST_ASK_COOLDOWN_MS = 60_000;
const providerListAskedAt = new Map<string, number>();

/**
 * Fetches the model lists of the providers whose sections the user opened in a model picker.
 * Nothing else fetches a provider's list: until then the catalog is the bundled one plus the lists
 * fetched before. `force` is the picker's refresh button.
 */
export const loadProviderModelLists = async (
  providers: readonly string[],
  options?: { force?: boolean },
): Promise<void> => {
  if (typeof window === "undefined" || isWebsiteHost()) return;
  const now = steadyNow();
  const due = [...new Set(providers)].filter(
    (provider) =>
      provider &&
      provider !== "stella" &&
      (options?.force ||
        now - (providerListAskedAt.get(provider) ?? Number.NEGATIVE_INFINITY) >=
          PROVIDER_LIST_ASK_COOLDOWN_MS),
  );
  const listLlmModels = window.desktop?.system?.listLlmModels;
  if (due.length === 0 || !listLlmModels) return;
  for (const provider of due) providerListAskedAt.set(provider, now);
  try {
    const snapshot = await listLlmModels({
      providers: due,
      ...(options?.force ? { forceRefresh: true } : {}),
    });
    if (shouldNormalizeManagedSnapshot(snapshot)) {
      managedGatewayStore.push("default", normalizeRuntimeCatalogSnapshot(snapshot));
    }
  } catch {
    for (const provider of due) providerListAskedAt.delete(provider);
  }
};

function getBillingAudienceKey(
  billingStatus: BillingStatus | undefined,
): string | null {
  return billingStatus ? normalizeBillingPlan(billingStatus.plan) : null;
}

function getSessionCacheKey(sessionData: AuthSessionData): string {
  if (!sessionData) return "signed-out";
  const user = sessionData.user;
  const identity =
    user?.id ?? user?.email ?? sessionData.session?.id ?? "unknown";
  const sessionId = sessionData.session?.id ?? "no-session";
  const kind = user?.isAnonymous === true ? "anonymous" : "account";
  return `${kind}:${identity}:${sessionId}`;
}

const resolvedAudienceByScope = new Map<string, string>();
const audienceRevisionByScope = new Map<string, number>();

function stableAudienceKey(
  sessionCacheScope: string,
  billingAudienceKey: string | null,
): string {
  if (billingAudienceKey) {
    const previous = resolvedAudienceByScope.get(sessionCacheScope);
    if (previous && previous !== billingAudienceKey) {
      audienceRevisionByScope.set(
        sessionCacheScope,
        (audienceRevisionByScope.get(sessionCacheScope) ?? 0) + 1,
      );
    }
    resolvedAudienceByScope.set(sessionCacheScope, billingAudienceKey);
  }
  const revision = audienceRevisionByScope.get(sessionCacheScope) ?? 0;
  return revision > 0
    ? `${sessionCacheScope}:audience:r${revision}`
    : `${sessionCacheScope}:audience`;
}

const EMPTY_GROUPS: ProviderGroup[] = [];

export function useModelCatalog(options?: { includeGroups?: boolean }) {
  const includeGroups = options?.includeGroups !== false;
  const session = useDesktopAuthSession();
  const sessionData = session.data as AuthSessionData;
  const user = sessionData?.user ?? null;
  const hasConnectedAccount = Boolean(
    sessionData && user?.isAnonymous !== true,
  );
  const sessionCacheScope = getSessionCacheKey(sessionData);
  const billingStatus = useBackendValue(
    "billing.status",
    hasConnectedAccount ? {} : "skip",
  );
  const billingAudienceKey = getBillingAudienceKey(billingStatus);
  const audience = useMemo<ManagedModelAudience | null>(
    () =>
      resolveBillingAudience({
        hasConnectedAccount,
        billingStatus,
      }),
    [billingStatus, hasConnectedAccount],
  );
  const authAudienceKey = useMemo(() => {
    if (session.isPending) return null;
    if (!hasConnectedAccount) return `${sessionCacheScope}:audience:anonymous`;
    return stableAudienceKey(sessionCacheScope, billingAudienceKey);
  }, [
    billingAudienceKey,
    hasConnectedAccount,
    session.isPending,
    sessionCacheScope,
  ]);

  const stellaCacheKey = authAudienceKey;

  const stellaQuery = useResourceStore(stellaCatalogStore, stellaCacheKey);
  const managedQuery = useResourceStore(managedGatewayStore, isWebsiteHost() ? null : "default");

  const accountProviders = useBackendValue(
    "providers.get",
    hasConnectedAccount ? {} : "skip",
  );
  const accountModelsKey = useMemo(() => {
    const connected = (accountProviders?.providers ?? [])
      .filter((provider) => provider.connection?.status === "ok")
      .map((provider) => provider.id)
      .sort();
    return connected.length > 0
      ? `${sessionCacheScope}|${connected.join(",")}`
      : null;
  }, [accountProviders, sessionCacheScope]);
  const accountQuery = useResourceStore(accountModelsStore, accountModelsKey);

  // In another computer's chat, the models are that computer's: the providers it is signed in to
  // and their models, never this computer's or Stella's (it runs no Stella models signed out).
  const onComputer = useChatComputerLabel() !== null;
  const computer = useChatComputerModels();

  const stellaPayload = onComputer ? EMPTY_STELLA : (stellaQuery.data ?? EMPTY_STELLA);
  const managedPayload = managedQuery.data ?? EMPTY_MANAGED;

  const stellaModels = stellaPayload.models;
  const accountModels = accountQuery.data;
  const computerModels = computer?.directModels;
  const directModels = useMemo(
    () =>
      onComputer
        ? mergeCatalogModels([], computerModels ?? [])
        : mergeCatalogModels(
            managedPayload.directModels,
            accountModels ?? [],
          ),
    [accountModels, computerModels, managedPayload.directModels, onComputer],
  );
  const mergedModels = useMemo(
    () => mergeCatalogModels(stellaModels, directModels),
    [directModels, stellaModels],
  );
  const groups = useMemo<ProviderGroup[]>(
    () => (includeGroups ? groupCatalogModelsByProvider(mergedModels) : EMPTY_GROUPS),
    [includeGroups, mergedModels],
  );
  const searchModels = useMemo(
    () => (query: string) => searchCatalogModels(mergedModels, query),
    [mergedModels],
  );

  const refresh = useCallback(async () => {
    await Promise.all([
      stellaQuery.refresh(),
      managedQuery.refresh(),
      accountQuery.refresh(),
    ]);
  }, [accountQuery, managedQuery, stellaQuery]);

  const errorMessage = onComputer
    ? null
    : managedPayload.configError ??
    managedQuery.error?.message ??
    managedPayload.catalogError ??
    stellaQuery.error?.message ??
    null;

  return {
    models: stellaModels,
    stellaModels,
    localModels: directModels,
    allModels: mergedModels,
    defaults: stellaPayload.defaults,
    groups,
    loading: onComputer
      ? computer === null
      : stellaCacheKey === null ||
        (stellaQuery.isLoading && stellaPayload.models.length === 0),
    error: errorMessage,
    searchModels,
    refresh,
    refreshing: stellaQuery.isFetching || managedQuery.isFetching,
    audience,
  };
}

function buildAnonymousStellaCatalogKey(sessionData: AuthSessionData): string {
  return `${getSessionCacheKey(sessionData)}:audience:anonymous`;
}

export function preloadModelCatalogCache(): void {
  if (!isWebsiteHost()) void managedGatewayStore.ensure("default");

  const session = getAuthSessionSnapshot();
  if (session.isPending) return;

  const sessionData = session.data as AuthSessionData;
  const hasConnectedAccount = Boolean(
    sessionData && sessionData.user?.isAnonymous !== true,
  );
  if (hasConnectedAccount) return;

  void stellaCatalogStore.ensure(buildAnonymousStellaCatalogKey(sessionData));
}
