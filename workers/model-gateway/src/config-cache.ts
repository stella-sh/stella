import {
  limitsAudienceFor,
  type ManagedModelAudienceForLimits,
} from "@stella/contracts/gateway/api";
import type { GatewayConfigSnapshot } from "@stella/contracts/gateway/usage";
import { isManagedModelAudience } from "@stella/contracts/gateway/capability";
import type { TokenPriceConfig } from "@stella/model-catalog/pricing";
import type { GatewayConfigLoader } from "./billing-control.js";
import { GatewayError } from "./errors.js";
import {
  sharedGatewayConfigRecord,
  type SharedGatewayConfigRecord,
  type SharedGatewayConfigStore,
  validateSharedGatewayConfigRecord,
} from "./shared-config.js";

export const CONFIG_TTL_MS = 5 * 60_000;

export type GatewayConfig = {
  snapshot: GatewayConfigSnapshot;
  fetchedAt: number;
  tierCeilings: ReadonlyMap<
    ManagedModelAudienceForLimits,
    { hourlyMicroCents: number; dailyMicroCents: number }
  >;
  priceFor(model: string): TokenPriceConfig | null;
};

export type GatewayConfigStorage = {
  source: string;
  read(): unknown;
  write(record: SharedGatewayConfigRecord): void;
};

let cached: GatewayConfig | null = null;
let inflight: Promise<GatewayConfig> | null = null;
let sharedInflight: Promise<GatewayConfig | null> | null = null;

const adopt = (restored: GatewayConfig | null): void => {
  if (!cached || (restored && restored.fetchedAt > cached.fetchedAt)) {
    cached = restored;
  }
};

const isSnapshot = (value: unknown): value is GatewayConfigSnapshot =>
  !!value &&
  typeof value === "object" &&
  (value as { v?: unknown }).v === 1 &&
  Array.isArray((value as { prices?: unknown }).prices);

const indexPrices = (
  snapshot: GatewayConfigSnapshot,
  now: number,
): GatewayConfig => {
  const prices = new Map<string, TokenPriceConfig>();
  for (const price of snapshot.prices) {
    if (!price || typeof price.model !== "string") continue;
    prices.set(price.model, {
      inputPerMillionUsd: price.inputPerMillionUsd,
      outputPerMillionUsd: price.outputPerMillionUsd,
      cacheReadPerMillionUsd: price.cacheReadPerMillionUsd,
      cacheWritePerMillionUsd: price.cacheWritePerMillionUsd,
      reasoningPerMillionUsd: price.reasoningPerMillionUsd,
    });
  }
  const tierCeilings = new Map<
    ManagedModelAudienceForLimits,
    { hourlyMicroCents: number; dailyMicroCents: number }
  >();
  if (Array.isArray(snapshot.tierCeilings)) {
    for (const ceiling of snapshot.tierCeilings) {
      if (
        !ceiling ||
        !isManagedModelAudience(ceiling.audience) ||
        typeof ceiling.hourlyMicroCents !== "number" ||
        !Number.isFinite(ceiling.hourlyMicroCents) ||
        typeof ceiling.dailyMicroCents !== "number" ||
        !Number.isFinite(ceiling.dailyMicroCents)
      ) {
        continue;
      }
      tierCeilings.set(limitsAudienceFor(ceiling.audience), {
        hourlyMicroCents: Math.round(ceiling.hourlyMicroCents),
        dailyMicroCents: Math.round(ceiling.dailyMicroCents),
      });
    }
  }
  return {
    snapshot,
    fetchedAt: now,
    tierCeilings,
    priceFor: (model) => prices.get(model) ?? null,
  };
};

const refresh = (
  load: GatewayConfigLoader,
  now: () => number,
): Promise<GatewayConfig> => {
  if (inflight) return inflight;
  inflight = (async () => {
    const snapshot = await load().catch(() => null);
    if (!isSnapshot(snapshot)) {
      throw new GatewayError(
        503,
        "internal",
        "Model pricing is temporarily unavailable.",
        {
          retryable: true,
        },
      );
    }
    console.info(
      JSON.stringify({
        event: "gateway_config_loaded",
        source: "billing",
        prices: snapshot.prices.length,
      }),
    );
    cached = indexPrices(snapshot, now());
    return cached;
  })().finally(() => {
    inflight = null;
  });
  return inflight;
};

const restoreRecord = async (
  value: unknown,
  source: string,
  now: number,
): Promise<GatewayConfig | null> => {
  const result = await validateSharedGatewayConfigRecord({
    value,
    source,
    now,
    maxAgeMs: CONFIG_TTL_MS,
  });
  return result.ok
    ? indexPrices(result.record.snapshot, result.record.originalFetchedAt)
    : null;
};

const persistConfig = async (
  config: GatewayConfig,
  storage?: GatewayConfigStorage,
): Promise<void> => {
  if (!storage) return;
  const built = await sharedGatewayConfigRecord({
    snapshot: config.snapshot,
    source: storage.source,
    originalFetchedAt: config.fetchedAt,
  });
  if (!built.ok || JSON.stringify(storage.read()) === built.serialized) return;
  storage.write(built.record);
};

const MISSING_PRICE_REFRESH_AFTER_MS = 15_000;

export const gatewayConfigPricing = async (
  config: GatewayConfig,
  model: string,
  load: GatewayConfigLoader,
  now: () => number = Date.now,
  storage?: GatewayConfigStorage,
): Promise<GatewayConfig> => {
  const settled = (candidate: GatewayConfig): boolean =>
    candidate.priceFor(model) !== null || now() - candidate.fetchedAt < MISSING_PRICE_REFRESH_AFTER_MS;
  if (settled(config)) return config;
  const latest =
    cached && cached.fetchedAt > config.fetchedAt && settled(cached)
      ? cached
      : await refresh(load, now).catch(() => config);
  await persistConfig(latest, storage);
  return latest;
};

export const getGatewayConfig = async (
  load: GatewayConfigLoader,
  waitUntil: (promise: Promise<unknown>) => void,
  now: () => number = Date.now,
  storage?: GatewayConfigStorage,
  shared?: SharedGatewayConfigStore,
): Promise<GatewayConfig> => {
  if (!cached && storage) {
    adopt(await restoreRecord(storage.read(), storage.source, now()));
  }
  if (!cached && shared) {
    sharedInflight ??= (async () => {
      try {
        return await restoreRecord(await shared.read(), shared.source, now());
      } catch {
        return null;
      }
    })().finally(() => {
      sharedInflight = null;
    });
    adopt(await sharedInflight);
    if (cached) await persistConfig(cached, storage);
  }
  const refreshAndPersist = async (): Promise<GatewayConfig> => {
    const config = await refresh(load, now);
    await persistConfig(config, storage);
    return config;
  };
  const current = cached;
  if (!current) return await refreshAndPersist();
  if (now() - current.fetchedAt >= CONFIG_TTL_MS) {
    waitUntil(
      refreshAndPersist().catch((error: unknown) => {
        console.warn(
          `[model-gateway] config refresh failed: ${error instanceof Error ? error.message : "unknown"}`,
        );
      }),
    );
  }
  await persistConfig(current, storage);
  return current;
};
