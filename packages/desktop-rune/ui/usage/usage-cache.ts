import { steadyNow } from "@stella/contracts/server-clock";
import type { LocalModelUsagePage } from "@stella/contracts/local-chat";
import { rangeStartMs, type UsageRange } from "@/app/usage/usage-data";
import { subscribeBackendAccount } from "@/platform/backend/backend-client";

const CACHE_FRESH_MS = 15_000;
const USAGE_LIMIT = 10_000;

type CachedUsage = {
  page: LocalModelUsagePage;
  fetchedAt: number;
};

// @reloadable client cache of local usage pages read from the runtime worker
const usageCache = new Map<UsageRange, CachedUsage>();
// @reloadable in-flight IPC requests deduplicated per range
const inFlightUsage = new Map<UsageRange, Promise<LocalModelUsagePage>>();
const resetListeners = new Set<() => void>();
let cacheEpoch = 0;

export class StaleUsageRequestError extends Error {
  readonly stale = true;
  constructor() {
    super("stale-usage-request");
    this.name = "StaleUsageRequestError";
  }
}

export const isStaleUsageRequestError = (cause: unknown): boolean =>
  cause instanceof StaleUsageRequestError;

export const readUsageCacheEpoch = (): number => cacheEpoch;

export const subscribeUsageCacheReset = (listener: () => void): (() => void) => {
  resetListeners.add(listener);
  return () => {
    resetListeners.delete(listener);
  };
};

subscribeBackendAccount(() => {
  cacheEpoch += 1;
  usageCache.clear();
  inFlightUsage.clear();
  for (const listener of [...resetListeners]) listener();
});

let usagePanelPreloaded = false;

export const readCachedUsagePage = (
  range: UsageRange,
): LocalModelUsagePage | undefined => usageCache.get(range)?.page;

export const isUsageCacheFresh = (range: UsageRange): boolean => {
  const entry = usageCache.get(range);
  return entry !== undefined && steadyNow() - entry.fetchedAt < CACHE_FRESH_MS;
};

export const fetchUsagePage = async (
  range: UsageRange,
  options?: { force?: boolean },
): Promise<LocalModelUsagePage> => {
  const api = window.desktop?.localChat;
  if (!api?.listModelUsage) {
    throw new Error("desktop-only");
  }
  const epoch = cacheEpoch;
  if (!options?.force && isUsageCacheFresh(range)) {
    return usageCache.get(range)!.page;
  }
  const existing = inFlightUsage.get(range);
  if (existing && !options?.force) return existing;

  const request = api
    .listModelUsage({
      fromMs: rangeStartMs(range),
      limit: USAGE_LIMIT,
    })
    .then((page) => {
      if (epoch !== cacheEpoch) {
        throw new StaleUsageRequestError();
      }
      usageCache.set(range, { page, fetchedAt: steadyNow() });
      return page;
    })
    .finally(() => {
      if (inFlightUsage.get(range) === request) {
        inFlightUsage.delete(range);
      }
    });
  inFlightUsage.set(range, request);
  return request;
};

export const preloadUsageSurface = (range: UsageRange = "7d"): void => {
  if (!usagePanelPreloaded) {
    usagePanelPreloaded = true;
    void import("./App").catch(() => {
      usagePanelPreloaded = false;
    });
  }
  if (window.desktop?.localChat?.listModelUsage && !isUsageCacheFresh(range)) {
    void fetchUsagePage(range).catch(() => undefined);
  }
};
