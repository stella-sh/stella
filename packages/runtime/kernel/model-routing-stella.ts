import { markStellaGatewayRefusal } from "@stella/contracts/stella-usage-limit";
import { steadyNow } from "@stella/contracts/server-clock";
import { fetchWithInactivity, REQUEST_BUDGET_MS } from "@stella/contracts/request-deadline";
import {
  STELLA_DEEPSEEK_V4_FLASH_UPSTREAM_MODEL,
  STELLA_DEFAULT_UPSTREAM_MODEL,
  STELLA_MUSE_EMBER_UPSTREAM_MODEL,
} from "@stella/contracts/stella-api";
import { Buffer } from "node:buffer";
import * as Effect from "effect/Effect";
import type { Api, Model } from "@earendil-works/pi-ai";
import type { StellaGatewayAccess } from "@stella/agent/provider/stella";
import { REASONING_EFFORT_PASSTHROUGH } from "@stella/contracts/reasoning-effort";
import {
  findRegistryModel,
  findRegistryModelsById,
  getStellaVerbatimUpstreamModel,
  uniqueModelCandidates,
} from "./model-routing-matching.js";
import {
  STELLA_DEFAULT_MODEL,
  STELLA_RELAY_PROVIDERS,
  STELLA_STANDARD_MODEL,
  type StellaRelayProvider,
} from "@stella/contracts/stella-api";
import {
  GATEWAY_REQUEST_ID_HEADER,
  gatewayRelayBaseUrl,
  type GatewayProtocol,
  budgetRequiredMicroCents,
} from "@stella/contracts/gateway/api";
import { readConfiguredBackendUrl } from "@stella/contracts/stella-api";
import {
  createGatewaySessionClient,
  dpopHeadersForSessionCapability,
  gatewayDeviceVerificationError,
  gatewayNow,
  noteGatewayClock,
  getRememberedStellaGatewayOrigin,
} from "./gateway-session.js";
import type { DeviceSigner } from "@stella/node-shared/home/device.js";
import type { ResolvedLlmRoute } from "./model-routing.js";

export const STELLA_CONTEXT_WINDOW = 80_000;
const STELLA_MAX_TOKENS = 16_384;
const STELLA_AUTH_REFRESH_SKEW_MS = 15_000;
export const STELLA_PROVIDER = "stella";

export const STELLA_GATEWAY_ORIGIN_PENDING =
  "https://model-gateway.unconfigured.invalid";

export type StellaSiteConfig = {
  baseUrl: string | null;
  getAuthToken: () => string | null | undefined;
  refreshAuthToken?: () =>
    | Promise<string | null | undefined>
    | string
    | null
    | undefined;
  getChallengeToken?: () => Promise<string | undefined>;
  getDeviceSigner?: () => Promise<DeviceSigner> | DeviceSigner;
  hasConnectedAccount?: () => boolean;
  /** While signed out: the Stella backend whose free trial this device may spend (only callers that opt in). */
  trialBackendUrl?: () => string | null | undefined;
};

type ManagedGatewayProvider = StellaRelayProvider;

const STELLA_REGISTRY_PROVIDERS = new Set<string>(STELLA_RELAY_PROVIDERS);

const FIREWORKS_MODEL_PREFIXES = [
  "accounts/fireworks/models/",
  "accounts/fireworks/routers/",
] as const;

const DIRECT_MODEL_PROVIDER_PREFIXES = [
  ["openai/", "openai"],
  ["anthropic/", "anthropic"],
  ["google/", "google"],
  ["deepseek/", "deepseek"],
] as const satisfies readonly (readonly [string, ManagedGatewayProvider])[];

export const inferManagedGatewayProviderFromModel = (
  model: string,
): ManagedGatewayProvider => {
  if (
    model === STELLA_DEEPSEEK_V4_FLASH_UPSTREAM_MODEL ||
    model === STELLA_DEFAULT_UPSTREAM_MODEL ||
    model === STELLA_MUSE_EMBER_UPSTREAM_MODEL
  ) {
    return "openrouter";
  }
  const directProvider = DIRECT_MODEL_PROVIDER_PREFIXES.find(([prefix]) =>
    model.startsWith(prefix),
  )?.[1];
  if (directProvider) return directProvider;
  if (FIREWORKS_MODEL_PREFIXES.some((prefix) => model.startsWith(prefix))) {
    return "fireworks";
  }
  return "openrouter";
};

const STELLA_OPENROUTER_FLASH_REFERENCE = `stella/openrouter/${STELLA_DEEPSEEK_V4_FLASH_UPSTREAM_MODEL}`;

export const canonicalStellaModelReference = <T extends string | undefined>(
  reference: T,
): T | string =>
  reference?.trim() === STELLA_OPENROUTER_FLASH_REFERENCE
    ? `stella/${STELLA_DEEPSEEK_V4_FLASH_UPSTREAM_MODEL}`
    : reference;

export const resolveManagedStellaRegistryMatches = (
  matches: ReturnType<typeof findRegistryModelsById>,
): string | null => {
  const eligibleMatches = matches.filter(({ registryProvider }) =>
    STELLA_REGISTRY_PROVIDERS.has(registryProvider),
  );
  if (eligibleMatches.length === 0) return null;

  const candidates = eligibleMatches.flatMap(({ registryProvider, model }) => {
    switch (registryProvider) {
      case "openai":
      case "anthropic":
      case "google":
      case "deepseek":
      case "openrouter":
        return [`${registryProvider}/${model.id}`];
      case "fireworks":
        return model.id.startsWith("accounts/fireworks/") ? [model.id] : [];
      default:
        return [];
    }
  });
  const uniqueCandidates = Array.from(new Set(candidates));
  return candidates.length === eligibleMatches.length &&
    uniqueCandidates.length === 1
    ? uniqueCandidates[0]
    : null;
};

const managedUpstreamForBareStellaModel = (
  bareModelId: string,
): string | null => {
  const matches = findRegistryModelsById(bareModelId);
  if (matches.length === 0) return bareModelId;

  return resolveManagedStellaRegistryMatches(matches);
};

export const resolveOfflineStellaModelId = (modelId: string): string | null => {
  switch (modelId) {
    case "stella/light":
    case "stella/priority":
    case "stella/builder":
    case "stella/designer":
    case "stella/vision":
    case "stella/max":
    case STELLA_STANDARD_MODEL:
    case STELLA_DEFAULT_MODEL:
      return modelId;
    default: {
      const upstream = getStellaVerbatimUpstreamModel(modelId);
      if (upstream) return upstream;
      const barePrefix = `${STELLA_PROVIDER}/`;
      if (modelId.startsWith(barePrefix)) {
        return managedUpstreamForBareStellaModel(
          modelId.slice(barePrefix.length),
        );
      }
      return null;
    }
  }
};

const readJwtExpiryMs = (token: string): number | null => {
  const [, payload] = token.split(".");
  if (!payload) return null;
  try {
    const decoded = JSON.parse(
      Buffer.from(
        payload.replace(/-/g, "+").replace(/_/g, "/"),
        "base64",
      ).toString("utf8"),
    ) as { exp?: unknown };
    return typeof decoded.exp === "number" ? decoded.exp * 1000 : null;
  } catch {
    return null;
  }
};

const shouldRefreshToken = (token: string, now: number): boolean => {
  const expiresAtMs = readJwtExpiryMs(token);
  return (
    expiresAtMs !== null &&
    expiresAtMs <= now + STELLA_AUTH_REFRESH_SKEW_MS
  );
};

const modelName = (modelId: string): string => modelId.replace(/^stella\//, "");

const providerNativeModelId = (
  resolvedModelId: string,
  provider: ManagedGatewayProvider,
): string => {
  if (
    (provider === "openai" ||
      provider === "anthropic" ||
      provider === "google" ||
      provider === "deepseek") &&
    resolvedModelId.startsWith(`${provider}/`)
  ) {
    return resolvedModelId.slice(provider.length + 1);
  }
  return resolvedModelId;
};

const registryProviderForRelay = (provider: ManagedGatewayProvider): string =>
  provider === "fireworks" ? "fireworks" : provider;

const apiForRelay = (
  provider: ManagedGatewayProvider,
  registryModel: Model<Api> | null,
): Api => {
  switch (provider) {
    case "anthropic":
      return "anthropic-messages";
    case "google":
      return "google-generative-ai";
    case "fireworks":
    case "deepseek":
      return "openai-responses";
    case "openrouter":
      return "openai-completions";
    case "openai":
      return registryModel?.api ?? "openai-responses";
    default: {
      const _exhaustive: never = provider;
      return _exhaustive;
    }
  }
};

export const getManagedStellaRegistryLookup = (
  resolvedModelId: string,
): {
  provider: ManagedGatewayProvider;
  candidates: string[];
} => {
  const provider = inferManagedGatewayProviderFromModel(resolvedModelId);
  const nativeId = providerNativeModelId(resolvedModelId, provider);
  return {
    provider,
    candidates: uniqueModelCandidates([
      resolvedModelId,
      nativeId,
      nativeId.replace(/\./g, "-"),
    ]),
  };
};

const relayBaseUrlFor = (
  siteBaseUrl: string,
  gatewayOrigin: string | null,
): string =>
  gatewayRelayBaseUrl(
    gatewayOrigin ??
      getRememberedStellaGatewayOrigin(siteBaseUrl) ??
      STELLA_GATEWAY_ORIGIN_PENDING,
  );

const createRelayModel = (args: {
  siteBaseUrl: string;
  gatewayOrigin: string | null;
  requestedModelId: string;
  resolvedModelId: string;
  provider: ManagedGatewayProvider;
  api?: GatewayProtocol;
  agentType: string;
  registryModel?: Model<Api> | null;
}): Model<Api> => {
  const lookup = getManagedStellaRegistryLookup(args.resolvedModelId);
  const nativeId = providerNativeModelId(args.resolvedModelId, args.provider);
  const registryModel =
    args.registryModel ??
    findRegistryModel(
      registryProviderForRelay(args.provider),
      lookup.candidates,
    );

  const api = args.api ?? apiForRelay(args.provider, registryModel);
  const model = {
    ...(registryModel ?? {
      id: nativeId,
      name: nativeId,
      provider: args.provider,
      api: args.api ?? apiForRelay(args.provider, null),
      reasoning: true,
      input: ["text", "image"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: STELLA_CONTEXT_WINDOW,
      maxTokens: STELLA_MAX_TOKENS,
    }),
    id: args.requestedModelId,
    name: modelName(args.requestedModelId),
    thinkingLevelMap: {
      ...(registryModel?.thinkingLevelMap ?? {}),
      ...REASONING_EFFORT_PASSTHROUGH,
    },
    ...(api === "anthropic-messages"
      ? {
          compat: {
            ...((registryModel?.compat as Record<string, unknown>) ?? {}),
            forceAdaptiveThinking: true,
          },
        }
      : {}),
    provider: registryModel?.provider ?? args.provider,
    api,
    baseUrl: relayBaseUrlFor(args.siteBaseUrl, args.gatewayOrigin),
    headers: {
      ...(registryModel?.headers ?? {}),
      "X-Stella-Agent-Type": args.agentType,
    },
  } as Model<Api>;

  (model as Model<Api> & { upstreamModelId?: string }).upstreamModelId =
    nativeId;
  if (!args.gatewayOrigin) {
    Object.defineProperty(model, "baseUrl", {
      enumerable: true,
      configurable: true,
      get: () => relayBaseUrlFor(args.siteBaseUrl, null),
    });
  }
  return model;
};
export const normalizeStellaBase = readConfiguredBackendUrl;

const capabilityExhausted = async (response: Response): Promise<boolean> => {
  if (response.status !== 402 && response.status !== 429) return false;
  try {
    const payload = (await response.clone().json()) as unknown;
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
      return false;
    }
    const error = (payload as Record<string, unknown>).error;
    if (!error || typeof error !== "object" || Array.isArray(error)) {
      return false;
    }
    const code = (error as Record<string, unknown>).code;
    return (
      (response.status === 402 &&
        (code === "budget_exhausted" || code === "usage_limit")) ||
      (response.status === 429 && code === "request_limit")
    );
  } catch {
    return false;
  }
};

const errorCodeOf = async (response: Response): Promise<unknown> => {
  try {
    const payload = (await response.clone().json()) as unknown;
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) return undefined;
    const error = (payload as Record<string, unknown>).error;
    if (!error || typeof error !== "object" || Array.isArray(error)) return undefined;
    return (error as Record<string, unknown>).code;
  } catch {
    return undefined;
  }
};

/**
 * A fresh capability can still be short of one request's reservation while
 * sibling requests (helpers, parallel tools) hold the rest of its budget, or
 * while the backend has not yet heard what the last one spent. Those holds
 * settle within seconds, so a short wait and a newer capability usually go
 * through. An owner who really is out gets `usage_limit` instead.
 */
const BUDGET_RETRY_DELAYS_MS = [750, 2_000, 4_000] as const;

/** What a budget_exhausted request said it needs held, so the re-mint can fit it. */
const requiredMicroCentsOf = async (response: Response): Promise<number | undefined> => {
  if (response.status !== 402) return undefined;
  try {
    return budgetRequiredMicroCents(await response.clone().json());
  } catch {
    return undefined;
  }
};

const mintFor = (required: number | undefined): { minimumMicroCents?: number } =>
  required === undefined ? {} : { minimumMicroCents: required };

const capabilityBudgetShort = async (response: Response): Promise<boolean> =>
  response.status === 402 && (await errorCodeOf(response)) === "budget_exhausted";

const waitFor = async (ms: number, signal: AbortSignal | null): Promise<void> => {
  await Effect.runPromise(
    Effect.raceFirst(
      Effect.sleep(ms),
      Effect.callback<void>((resume) => {
        if (!signal) return;
        const done = () => resume(Effect.void);
        if (signal.aborted) return done();
        signal.addEventListener("abort", done, { once: true });
        return Effect.sync(() => signal.removeEventListener("abort", done));
      }),
    ),
  );
  signal?.throwIfAborted();
};

const isDpopInvalid = async (response: Response): Promise<boolean> => {
  if (response.status !== 400 && response.status !== 401) return false;
  try {
    const payload = (await response.clone().json()) as unknown;
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
      return false;
    }
    const error = (payload as Record<string, unknown>).error;
    return (
      Boolean(error) &&
      typeof error === "object" &&
      !Array.isArray(error) &&
      (error as Record<string, unknown>).code === "dpop_invalid"
    );
  } catch {
    return false;
  }
};

const bearerCapability = (headers: Headers): string | null => {
  const authorization = headers.get("authorization")?.trim() ?? "";
  if (!authorization.toLowerCase().startsWith("bearer ")) return null;
  return authorization.slice("bearer ".length).trim() || null;
};

const sessionCapabilityFetch = (
  session: ReturnType<typeof createGatewaySessionClient>,
): StellaGatewayAccess["fetch"] => {
  const relayFetch = async (
    input: string | URL | Request,
    init?: RequestInit,
  ): Promise<Response> => {
    const requestInput =
      typeof input === "string" || input instanceof URL ? null : input;
    const retryRequest = requestInput?.clone();
    const requestUrl = requestInput?.url ?? input.toString();
    const method = (init?.method ?? requestInput?.method ?? "GET").toUpperCase();
    const sourceHeaders = new Headers(init?.headers ?? requestInput?.headers);
    const requestId =
      sourceHeaders.get(GATEWAY_REQUEST_ID_HEADER)?.trim() ||
      crypto.randomUUID();
    const proofHeaders = async (capability: string): Promise<Headers> => {
      const headers = new Headers(sourceHeaders);
      headers.set("authorization", `Bearer ${capability}`);
      headers.set(GATEWAY_REQUEST_ID_HEADER, requestId);
      const proof = await dpopHeadersForSessionCapability({
        signer: await session.getDeviceSigner(),
        capability,
        method,
        pathname: new URL(requestUrl).pathname,
        requestId,
        now: gatewayNow(requestUrl),
      });
      for (const [name, value] of Object.entries(proof)) {
        headers.set(name, value);
      }
      return headers;
    };

    const firstCapability = bearerCapability(sourceHeaders);
    if (!firstCapability) {
      throw new Error("Stella relay request is missing its session capability.");
    }
    const callerSignal = init?.signal ?? requestInput?.signal ?? null;
    const send = (target: string | URL | Request, sendInit: RequestInit) =>
      fetchWithInactivity((_url, timed) => fetch(target, timed), requestUrl, sendInit, {
        label: "Stella model gateway",
        idleMs: REQUEST_BUDGET_MS.streamIdle,
        signal: callerSignal,
      });
    const sentAt = steadyNow();
    const response = await send(input, {
      ...init,
      headers: await proofHeaders(firstCapability),
    });
    const clockMoved = noteGatewayClock(requestUrl, response, sentAt, steadyNow());
    let capability: string | undefined;
    if (await isDpopInvalid(response)) {
      if (!clockMoved) throw gatewayDeviceVerificationError(requestUrl);
      capability = firstCapability;
    } else {
      if (response.status !== 401 && !(await capabilityExhausted(response))) {
        return response;
      }
      capability = (
        await session.refreshCapability(firstCapability, mintFor(await requiredMicroCentsOf(response)))
      )?.trim();
      if (!capability) return response;
    }
    const retryBody =
      retryRequest && method !== "GET" && method !== "HEAD"
        ? await retryRequest.arrayBuffer()
        : undefined;
    const resend = async (with_: string): Promise<Response> => {
      const retried = await send(retryRequest?.url ?? requestUrl, {
        ...init,
        ...(retryRequest ? { method: retryRequest.method } : {}),
        ...(init?.body === undefined && retryBody !== undefined
          ? { body: retryBody.slice(0) }
          : {}),
        headers: await proofHeaders(with_),
      });
      if (await isDpopInvalid(retried)) {
        throw gatewayDeviceVerificationError(requestUrl);
      }
      return retried;
    };
    let current: string = capability;
    let retried = await resend(current);
    // A small capability can run short mid-turn; the owner's next one may
    // still have room, so wait briefly and re-mint before giving up.
    for (const delayMs of BUDGET_RETRY_DELAYS_MS) {
      if (!(await capabilityBudgetShort(retried))) break;
      await waitFor(delayMs, callerSignal);
      const next: string | undefined = (
        await session.refreshCapability(current, mintFor(await requiredMicroCentsOf(retried)))
      )?.trim();
      if (!next) break;
      current = next;
      retried = await resend(current);
    }
    return retried;
  };
  // Stella's own plan refusals carry its mark from here on (see markStellaGatewayRefusal).
  return async (input, init) =>
    markStellaGatewayRefusal(
      await relayFetch(input, init),
      typeof input === "string" || input instanceof URL ? input.toString() : input.url,
    );
};

const STELLA_PROTOCOLS = new Set<string>([
  "openai-completions",
  "anthropic-messages",
  "openai-responses",
  "google-generative-ai",
]);

export const createStellaRoute = (args: {
  site: StellaSiteConfig;
  agentType: string;
  modelId: string;
  resolvedModelId?: string;
  registryModel?: Model<Api> | null;
  api?: GatewayProtocol;
  gatewayOrigin?: string | null;
}): ResolvedLlmRoute | null => {
  const siteBaseUrl = normalizeStellaBase(args.site.baseUrl);
  const authToken = args.site.getAuthToken()?.trim();
  const canRefreshMissingToken =
    Boolean(args.site.refreshAuthToken) &&
    args.site.hasConnectedAccount?.() === true;
  const trialBackendUrl = (): string | null =>
    args.site.getAuthToken()?.trim() ? null : args.site.trialBackendUrl?.()?.trim() || null;
  if (!siteBaseUrl || (!authToken && !canRefreshMissingToken && !trialBackendUrl())) {
    return null;
  }

  const resolvedModelId =
    args.resolvedModelId ?? resolveOfflineStellaModelId(args.modelId);
  if (!resolvedModelId) return null;
  const relayProvider = inferManagedGatewayProviderFromModel(resolvedModelId);
  const gatewayOrigin =
    args.gatewayOrigin ?? getRememberedStellaGatewayOrigin(siteBaseUrl);

  const refreshAuthToken = async (): Promise<string | undefined> => {
    const nextToken = (await args.site.refreshAuthToken?.())?.trim();
    return nextToken || undefined;
  };

  const currentAuthToken = async (): Promise<string | undefined> => {
    const currentToken = args.site.getAuthToken()?.trim() || authToken;
    const serverNow = gatewayNow(
      gatewayOrigin ?? getRememberedStellaGatewayOrigin(siteBaseUrl),
    );
    if (currentToken && shouldRefreshToken(currentToken, serverNow)) {
      return (await refreshAuthToken()) || currentToken;
    }
    return currentToken || (await refreshAuthToken()) || undefined;
  };

  const session = createGatewaySessionClient({
    gatewayOrigin: () =>
      gatewayOrigin ?? getRememberedStellaGatewayOrigin(siteBaseUrl),
    getAuthToken: currentAuthToken,
    refreshAuthToken: args.site.refreshAuthToken ? refreshAuthToken : undefined,
    getChallengeToken: args.site.getChallengeToken,
    getDeviceSigner: args.site.getDeviceSigner ?? (() => {
      throw new Error("Stella device signing is not configured.");
    }),
    ...(args.site.trialBackendUrl ? { trialBackendUrl } : {}),
  });

  const model = createRelayModel({
    siteBaseUrl,
    gatewayOrigin,
    requestedModelId: args.modelId,
    resolvedModelId,
    provider: relayProvider,
    ...(args.api ? { api: args.api } : {}),
    agentType: args.agentType,
    registryModel: args.registryModel,
  });
  const access: StellaGatewayAccess = {
    get relayBaseUrl() {
      return relayBaseUrlFor(siteBaseUrl, gatewayOrigin);
    },
    capability: async () => {
      const capability = (await session.getCapability())?.trim();
      if (!capability) throw new Error("Stella is not signed in.");
      return capability;
    },
    fetch: sessionCapabilityFetch(session),
  };
  return {
    route: "stella",
    model,
    getApiKey: () => session.getCapability(),
    refreshApiKey: (rejected) => session.refreshCapability(rejected),
    stella: {
      access,
      spec: {
        agentType: args.agentType,
        alias: args.modelId,
        protocol: (STELLA_PROTOCOLS.has(model.api)
          ? model.api
          : "openai-completions") as GatewayProtocol,
        reasoning: model.reasoning,
        supportsImages: model.input.includes("image"),
        contextWindow: model.contextWindow,
        maxOutputTokens: model.maxTokens,
      },
    },
  };
};
