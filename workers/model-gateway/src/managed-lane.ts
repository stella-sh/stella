import { isUncappedAccount } from "@stella/contracts/uncapped-accounts";
import {
  GATEWAY_CALL_ALIVE_HEADER,
  GATEWAY_MODEL_REVISION_HEADER,
  GATEWAY_MODEL_RESOLUTION_HEADER,
  gatewayModelResolutionRevision,
} from "@stella/contracts/gateway/api";
import { managedModelDescriptor } from "@stella/model-catalog/gateway-resolution";
import {
  relayAccounting,
  type HeldReservation,
  type OwnerRelayAccounting,
  type RelaySettlement,
} from "./ledger-client.js";
import type { RelayTiming } from "./relay-timing.js";
import {
  InlineDataTable,
  holdsMarkerPrefix,
  holdsUnexpectedMarkerPrefix,
  inlineDataSourceFromPayloads,
  liftInlineData,
  readInlineDataPayloads,
  teeInlineDataSource,
} from "./inline-data.js";
import { ownerModeEnabled } from "./owner-mode.js";
import {
  GATEWAY_MAX_OUTPUT_TOKENS_BY_AUDIENCE,
  GATEWAY_NETWORK_POLICY,
  GATEWAY_TRACE_HEADER,
  GATEWAY_UPSTREAM_IDLE_TIMEOUT_MS,
  GATEWAY_UPSTREAM_MAX_DURATION_MS,
  limitsAudienceFor,
  type GatewayProtocol,
  type ManagedModelAudienceForLimits,
} from "@stella/contracts/gateway/api";
import {
  GATEWAY_USAGE_EVENT_VERSION,
  type GatewayUsageEvent,
  type GatewayUsageOutcome,
  type GatewayUsageTokens,
} from "@stella/contracts/gateway/usage";
import {
  GATEWAY_BUDGET_UNLIMITED,
  type ManagedModelAudience,
} from "@stella/contracts/gateway/capability";
import { validateManagedCloudBinding } from "@stella/model-catalog/cloud-binding";
import {
  parseReasoningEffortLevel,
  REASONING_EFFORT_MIN_OUTPUT_TOKENS,
} from "@stella/contracts/reasoning-effort";
import {
  getManagedReasoningEffort,
  GPT_6_1_TERRA_MODEL,
  MANAGED_MODEL_EFFORT_MIN_OUTPUT_TOKENS,
  MANAGED_MODEL_FALLBACKS,
  NAMED_PICK_MODEL_FALLBACKS,
  MANAGED_MODEL_OPENROUTER_ROUTING,
  MUSE_EMBER_1_1_MODEL,
  STELLA_PICKED_MODEL_FALLBACKS,
  type ManagedModelFallback,
} from "@stella/model-catalog/model";
import {
  isStellaPickedModel,
  managedModelDisplayName,
} from "@stella/model-catalog/aliases";
import {
  MODEL_UNAVAILABLE_CODE,
  MODEL_UNAVAILABLE_STATUS,
  modelUnavailableMessage,
} from "@stella/contracts/gateway/model-unavailable";
import {
  reportHostStall,
  countHostAnswer,
  stallShares,
  reportRouteUnavailable,
  stallingHosts,
  type HostStallKind,
  type RouteFailureReason,
} from "./gates/route-health.js";
import { callStartedObject } from "./gates/object-start.js";
import type { NetworkAdmission } from "./gates/network-gate.js";
import {
  getManagedGatewayConfig,
  resolveManagedGatewayApiKeyFromEnv,
  type ManagedGatewayProvider,
} from "@stella/model-catalog/managed-gateway";
import {
  billableTokens,
  computeUsageCostMicroCents,
  type TokenPriceConfig,
} from "@stella/model-catalog/pricing";
import {
  hasConversationImageRef,
  hasStoredImageRef,
  inlineStoredImages,
  providerFetchesImageUrls,
  resolveConversationImageRefs,
} from "./stored-images.js";
import {
  estimateRequestTokens,
  requestedModelFromGooglePath,
  type TokenEstimate,
} from "@stella/model-catalog/request-estimate";
import {
  bodyForUpstreamWithMeta,
  cloneForwardHeaders,
  toProviderNativeModel,
  upstreamUrl,
} from "@stella/model-catalog/request-shaping";
import {
  createRelayUsageParser,
  type RelayUsage,
} from "@stella/model-catalog/usage";
import { createAnthropicAssembler } from "./assemble/anthropic.js";
import { createGoogleAssembler } from "./assemble/google.js";
import { createOpenAICompletionsAssembler } from "./assemble/openai-completions.js";
import {
  createOpenAIResponsesAssembler,
  responsesResultFailure,
} from "./assemble/openai-responses.js";
import { createSseParser, frameJson, type SseFrame } from "./assemble/sse.js";
import type { Assembler } from "./assemble/types.js";
import {
  verifySessionDpop,
  type AuthenticatedCapability,
} from "./capability.js";
import { gatewayConfigPricing, getGatewayConfig, type GatewayConfigStorage } from "./config-cache.js";
import { billingGatewayConfig } from "./billing-control.js";
import {
  GatewayError,
  isGatewayError,
  jsonResponse,
  quotaErrorOptions,
  upstreamErrorBody,
} from "./errors.js";
import type { LedgerSettleResult } from "./ledger-store.js";
import { classifyNetwork } from "../../shared/network-class.js";
import {
  ownerEnforcementAdmission,
  type OwnerEnforcementAdmission,
} from "./owner-enforcement.js";
import {
  agentTypeFrom,
  createUpstreamController,
  ipHashFrom,
  requestIdFrom,
  type GatewayDeps,
} from "./request-util.js";
import {
  assertAgentTypeAllowed,
  lighterManagedRoute,
  managedRouteFor,
  PROTOCOLS_BY_PROVIDER,
  resolveManagedRoute,
  withoutMetaModel,
  type ManagedRoute,
} from "./resolve.js";
import type { SharedGatewayConfigStore } from "./shared-config.js";
import { keepPrefixStable } from "./stable-prefix.js";
import type { AbortedInputBasis } from "./gates/owner-relay-gate.js";
import {
  INLINE_BODY_MAX_BYTES,
  leaseParseBudget,
  parseBudgetState,
  parseRelayBody,
  relayBodyFromBytes,
  relayBodyFromRequest,
  type RelayBody,
} from "./relay-body.js";
import {
  responseOutputToReplayItems,
  sanitizeResponsesInputForUpstream,
} from "@stella/model-catalog/responses-continuation";
import {
  contentBlockInError,
  contentBlockInErrorText,
  contentBlockInReply,
  isSecurityRefusal,
  replyOutline,
  type ContentBlockCount,
  type ContentBlocks,
} from "./content-block.js";
import { INJECTED_REPLY_KINDS, injectedReply } from "./injected-replies.js";
import { isHeldFromMetaModels, isMetaModel } from "./meta-hold.js";
import {
  unreadableKind,
  withoutLinkedPictures,
  withReadableReasoning,
  type UnreadableKind,
} from "./unreadable-input.js";
import {
  MAX_CONTINUATION_ENTRY_BYTES,
  acquirePinnedInflightImageBytes,
  appendEncodedInputItems,
  createInflightImageCapture,
  encodeContinuationRequestBase,
  expandContinuationDelta,
  rawBytesMayHaveContinuation,
  type InflightImageCapture,
  type ResponsesContinuationCache,
} from "./responses-continuation.js";
import { logUnreconciled } from "./usage-outbox.js";
import type { EdgeFetch, EdgeUpstreamCall } from "./edge-upstream.js";
import { chatBodyToVertexResponses, responsesBodyToVertexResponses, vertexAccessToken, vertexResponseAsChat, vertexResponsesUrl } from "./vertex.js";

export const GATEWAY_REPLAY_HEADER = "x-stella-gateway-replay" as const;

const UPSTREAM_RETRY_DELAYS_MS = [500, 1_500] as const;
const UPSTREAM_RETRY_AFTER_CAP_MS = 4_000;

/**
 * A candidate with no reply data yet after this long gets the next candidate started beside it
 * (hedged), and whichever answers first is kept, so a dead host costs about this, not the ~10 s
 * OpenRouter waits on one. Longer prompts take longer to prefill (DeepSeek's hosts measured
 * 2026-12-03: first data in 0.3-1 s on short prompts, 1-4 s at 67K tokens, up to 7 s at 270K),
 * so the wait grows with the input. Hedging never cancels the slower one before the faster
 * answers, so a wait that is too short costs a duplicate prefill, never the reply.
 */
const FIRST_DATA_HEDGE_BASE_MS = 1_500;
const FIRST_DATA_HEDGE_MS_PER_INPUT_TOKEN = 0.015;
const FIRST_DATA_GIVE_UP_BASE_MS = 60_000;
const FIRST_DATA_GIVE_UP_MS_PER_INPUT_TOKEN = 0.3;
/**
 * Providers whose streams carry nothing while the model reasons: Meta's own API keeps reasoning
 * private, so its first `data:` frame is the answer itself (on dev 2026-12-04, Muse Spark 1.3 at
 * high sent nothing for 1-40 s while OpenRouter's endpoints stream reasoning at once). Waiting the
 * usual 1.5 s raced every call against OpenRouter, and the racer's first reasoning frame won, so
 * the direct route almost never served and each call was paid twice. These get a reasoning-sized
 * wait before another starts beside them, and long enough before they count as dead for a
 * high-effort answer to finish thinking.
 */
const SILENT_WHILE_REASONING_PROVIDERS: ReadonlySet<ManagedGatewayProvider> = new Set(["meta", "vertex"]);
const SILENT_REASONING_HEDGE_BASE_MS = 45_000;
const SILENT_REASONING_GIVE_UP_BASE_MS = 600_000;
/**
 * Meta's API sends its response headers as soon as it takes a request on (0.3-3 s measured
 * 2026-12-13 at 50 and 47K input tokens, ~6 s at the slowest) and only then goes quiet while the model
 * reasons. Its stalls (Dec 12-13: a quarter of Muse Ember 1.1 calls had nothing after 45 s, beside 503
 * "backend at capacity") sit before that point. A silent provider with no headers after this long is
 * given up and the next host starts at once: the request still runs on one host at a time, and a
 * stalled call costs seconds instead of the 45 s reasoning wait.
 */
const SILENT_HEADERS_GIVE_UP_BASE_MS = 8_000;
const SILENT_HEADERS_GIVE_UP_MS_PER_INPUT_TOKEN = 0.02;
/**
 * The request has to reach the host before it can answer, and images count for little in the token
 * estimate while being most of the bytes: 8 MB+ of images reached Meta's headers at a p90 of 8.1 s in
 * production (Dec 19, one account whose gate sits about 60 ms from its Worker) and at up to 7.2 s on dev
 * through a gate in western Europe, against 1.5-3 s for text. So the wait also grows by 0.5 s per MB
 * sent, and a large upload isn't taken for a stalled host.
 */
const SILENT_HEADERS_GIVE_UP_MS_PER_BYTE = 0.5 / 1_000;
/**
 * Google Vertex's endpoint for Meta's Muse models (behind OpenRouter) sends its first data 2-5 s in
 * (dev 2026-12-04), so the usual 1.5 s wait started the next model beside it and Muse Ember, quick
 * to answer, served instead of OpenRouter's Muse Spark.
 */
const SLOW_START_HEDGE_BASE_MS = 10_000;
const slowToStart = (candidate: { provider: ManagedGatewayProvider; host?: string; route: { resolvedModel: string } }): boolean =>
  candidate.provider === "openrouter" &&
  // Muse Ember 1.1 names no host (OpenRouter picks), so it may be Google's.
  (candidate.host?.startsWith("google-vertex") === true ||
    (candidate.host === undefined && candidate.route.resolvedModel === MUSE_EMBER_1_1_MODEL)) &&
  candidate.route.resolvedModel.startsWith("meta/");
const MAX_LIVE_UPSTREAM_ATTEMPTS = 3;
const NO_HEADERS = "no_headers";
const INJECTED_HANG = -1;
const INJECTED_EOF = -2;
const INJECTED_SLOW = -3;
const INJECTED_SLOW_MS = 3_000;
/** Headers at once, then nothing: a host that took the request and went quiet. */
const INJECTED_SILENT = -4;
/** A 403 "not available in your region", as Vertex answers a gate whose calls leave from Hong Kong. */
const INJECTED_REGION = -5;
/** A 429 RESOURCE_EXHAUSTED, as Vertex answers once a per-minute quota is spent. */
const INJECTED_QUOTA = -6;
/** A refusal for where the gate is (Meta's 404 model_not_found, else Vertex's region 403), only for sends from the gate. */
const INJECTED_GATE_REGION = -7;
/** Test only: a region refusal for sends from the gate and from the Worker alike (Meta: its 404). */
const INJECTED_EVERY_REGION = -8;
/** A 200 stream whose only event is the provider refusing our access, as OpenRouter passes Meta's block on. */
const INJECTED_DENIED = -9;
const INJECTED_KINDS: Record<string, number> = {
  denied: INJECTED_DENIED,
  quota: INJECTED_QUOTA,
  hang: INJECTED_HANG,
  eof: INJECTED_EOF,
  slow: INJECTED_SLOW,
  silent: INJECTED_SILENT,
  region: INJECTED_REGION,
  gateregion: INJECTED_GATE_REGION,
  everyregion: INJECTED_EVERY_REGION,
  ...INJECTED_REPLY_KINDS,
};

const upstreamRetryable = (status: number): boolean =>
  status === 429 || status === 500 || status === 502 || status === 503 || status === 504;

/**
 * OpenRouter's 404 when none of the hosts a request pins (`provider.only`) will serve it right
 * now ("No allowed providers are available for the selected model", routing step "Filter by
 * Allowed Providers"). Retrying the same pins is futile; the next provider may serve it.
 */
const OPENROUTER_NO_SERVING_HOST = /no allowed providers are available|filter by allowed providers/iu;
const OPENROUTER_NO_SERVING_HOST_BODY = JSON.stringify({
  error: {
    message: "No allowed providers are available for the selected model.",
    code: 404,
    metadata: { failed_routing_step: "Filter by Allowed Providers" },
  },
});

/** A non-streamed chat completion that carries the provider's error (OpenRouter sends one with HTTP 200). */
const completionsResultFailure = (
  body: Record<string, unknown>,
): { message: string; detail: unknown; providerError: true } | null => {
  const error = body.error && typeof body.error === "object" ? (body.error as Record<string, unknown>) : null;
  const choices = Array.isArray(body.choices) ? body.choices : [];
  const erred = choices.some(
    (choice) => choice && typeof choice === "object" && (choice as Record<string, unknown>).finish_reason === "error",
  );
  if (!error && !erred) return null;
  return {
    message: typeof error?.message === "string" ? error.message : "The model provider reported an error.",
    detail: body,
    providerError: true,
  };
};

const providerErrorStatus = (detail: unknown): number | null => {
  const error = detail && typeof detail === "object" ? (detail as Record<string, unknown>).error : null;
  const code = error && typeof error === "object" ? Number((error as Record<string, unknown>).code) : NaN;
  return Number.isInteger(code) && code >= 400 && code <= 599 ? code : null;
};

const streamedAccessRefusal = (detail: unknown): boolean => {
  const outer = detail && typeof detail === "object" ? (detail as Record<string, unknown>) : null;
  const inner = outer?.error && typeof outer.error === "object" ? (outer.error as Record<string, unknown>) : outer;
  return /^(?:permission_denied|user_blocked|401|403)$/u.test(String(inner?.code ?? ""));
};

const withNoServingHostMark = async (
  response: Response,
  provider: string,
  marked: WeakSet<Response>,
): Promise<Response> => {
  if (response.status !== 404) return response;
  // The gateway only calls fixed provider paths for models it lists, so a direct provider's 404
  // (Meta's `model_not_found`) means this host won't serve the model now: move on, and if it was
  // the last host, end as model_unavailable instead of relaying the provider's refusal.
  if (provider !== "openrouter") {
    marked.add(response);
    return response;
  }
  const text = await response.text().catch(() => "");
  const copy = new Response(text, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
  if (OPENROUTER_NO_SERVING_HOST.test(text)) marked.add(copy);
  return copy;
};

export const upstreamRetryDelayMs = (response: Response, fallbackMs: number): number => {
  const header = response.headers.get("retry-after")?.trim();
  if (!header) return fallbackMs;
  const seconds = Number(header);
  const ms = Number.isFinite(seconds)
    ? seconds * 1000
    : Date.parse(header) - Date.now();
  if (!Number.isFinite(ms) || ms < 0) return fallbackMs;
  return Math.min(Math.max(ms, fallbackMs), UPSTREAM_RETRY_AFTER_CAP_MS);
};

const waitUnlessAborted = (ms: number, signal: AbortSignal): Promise<void> =>
  new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason);
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });

const MAX_UPSTREAM_STREAM_BYTES = 64 * 1024 * 1024;

type ManagedUpstream = {
  provider: ManagedGatewayProvider;
  apiKey: string;
  longContext?: ManagedModelFallback["longContext"];
  route: ManagedRoute;
  host?: string;
};

const upstreamLabel = (upstream: ManagedUpstream): string =>
  `${upstream.provider}${upstream.host ? `/${upstream.host}` : ""}:${upstream.route.resolvedModel}`;

export const TEST_UPSTREAMS_HEADER = "x-stella-test-upstreams";

type UpstreamTestControls = {
  order: readonly string[];
  fail: ReadonlyMap<string, number>;
  openRouterEndpoints: readonly string[];
  /** Stands in for the caller's country (dev test accounts only). */
  country?: string;
  /** Stands in for the receiving Worker's data centre (dev test accounts only). */
  colo?: string;
};

const upstreamTestControls = async (
  request: Request,
  env: Env,
  ownerId: string,
): Promise<UpstreamTestControls | null> => {
  if (env.STELLA_TEST_ACCOUNTS !== "1") return null;
  const raw =
    request.headers.get(TEST_UPSTREAMS_HEADER)?.trim() ||
    (await env.OWNER_RELAY_GATE.get(env.OWNER_RELAY_GATE.idFromName(ownerId))
      .testUpstreams()
      .catch(() => null));
  if (!raw) return null;
  let order: string[] = [];
  let openRouterEndpoints: string[] = [];
  let country: string | undefined;
  let colo: string | undefined;
  const fail = new Map<string, number>();
  for (const part of raw.split(";")) {
    const [key, value = ""] = part.split("=").map((piece) => piece.trim());
    if (key === "order") order = value.split(",").map((name) => name.trim()).filter(Boolean);
    if (key === "or") openRouterEndpoints = value.split(",").map((name) => name.trim()).filter(Boolean);
    if (key === "country" && /^[A-Z0-9]{2}$/u.test(value)) country = value;
    if (key === "colo" && /^[A-Z]{3}$/u.test(value)) colo = value;
    if (key === "fail") {
      for (const entry of value.split(",")) {
        const [provider, status] = entry.split(":").map((piece) => piece.trim());
        const code: number = (status ? INJECTED_KINDS[status] : undefined) ?? Number(status);
        if (provider && Number.isInteger(code) && ((code >= 400 && code <= 599) || code === 200 || code < 0)) fail.set(provider, code);
      }
    }
  }
  return { order, fail, openRouterEndpoints, ...(country ? { country } : {}), ...(colo ? { colo } : {}) };
};

const managedUpstreams = (args: {
  route: ManagedRoute;
  protocol: GatewayProtocol;
  env: Env;
  testControls: UpstreamTestControls | null;
}): ManagedUpstream[] => {
  const keyFor = (provider: ManagedGatewayProvider): string | undefined =>
    resolveManagedGatewayApiKeyFromEnv(
      getManagedGatewayConfig(provider),
      args.env as unknown as Readonly<Record<string, string | undefined>>,
    );
  const routes = [
    args.route,
    ...(
      (isStellaPickedModel(args.route.requestedModel)
        ? STELLA_PICKED_MODEL_FALLBACKS[args.route.resolvedModel]
        : NAMED_PICK_MODEL_FALLBACKS[args.route.resolvedModel]) ?? []
    ).map((config) => managedRouteFor(args.route.requestedModel, config)),
  ].filter(
    (route, index) =>
      index === 0 ||
      PROTOCOLS_BY_PROVIDER[route.provider].includes(args.protocol),
  );
  const candidatesFor = (route: ManagedRoute): Array<Omit<ManagedUpstream, "apiKey">> =>
    [
      { provider: route.provider },
      ...(MANAGED_MODEL_FALLBACKS[route.resolvedModel] ?? []).filter(
        (fallback) =>
          fallback.provider !== route.provider &&
          PROTOCOLS_BY_PROVIDER[fallback.provider].includes(args.protocol),
      ),
    ].flatMap((candidate) => {
      if (candidate.provider !== "openrouter") return [{ ...candidate, route }];
      const routing = route.config.openRouterRouting ?? MANAGED_MODEL_OPENROUTER_ROUTING[route.resolvedModel];
      const pinned = routing && routing.allow_fallbacks === false ? (routing.only ?? routing.order ?? []) : [];
      const testHosts = route === args.route ? (args.testControls?.openRouterEndpoints ?? []) : [];
      const hosts = testHosts.length > 0 ? testHosts : pinned;
      if (hosts.length === 0) return [{ ...candidate, route }];
      return hosts.map((host) => ({
        ...candidate,
        host,
        route: {
          ...route,
          config: { ...route.config, openRouterRouting: { order: [host], only: [host], allow_fallbacks: false } },
        },
      }));
    });
  const upstreams = routes.flatMap(candidatesFor).flatMap((candidate) => {
    const apiKey = keyFor(candidate.provider);
    return apiKey ? [{ ...candidate, apiKey }] : [];
  });
  const order = args.testControls?.order ?? [];
  if (order.length === 0) return upstreams;
  const rank = (provider: string) => {
    const index = order.indexOf(provider);
    return index === -1 ? order.length : index;
  };
  return upstreams
    .map((upstream, index) => ({ upstream, index }))
    .sort((a, b) => rank(a.upstream.provider) - rank(b.upstream.provider) || a.index - b.index)
    .map(({ upstream }) => upstream);
};

/**
 * Names the cache group for a Meta model's prompt: the model and the opening of the first message
 * (the system prompt), and nothing about who sends it. Stella's system prompts are the same for
 * every user, so one key lets each person's first call reuse the standing prefix others warmed;
 * Meta asks for one stable key per shared prefix, since per-user keys lower the hit rate. A
 * cached prefix is served only to a request that repeats it exactly, so nothing crosses owners.
 */
const openingPromptForCacheKey = (json: Record<string, unknown>): unknown => {
  if (typeof json.instructions === "string" && json.instructions.length > 0) {
    return json.instructions;
  }
  if (Array.isArray(json.input)) {
    for (const raw of json.input) {
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
      const item = raw as { role?: unknown; content?: unknown };
      if (item.role === "system" || item.role === "developer") {
        return item.content ?? "";
      }
      break;
    }
  }
  const messages = Array.isArray(json.messages) ? (json.messages as unknown[]) : [];
  const first = messages[0] as { content?: unknown } | undefined;
  return first?.content ?? "";
};

const sharedPromptCacheKey = async (json: Record<string, unknown>): Promise<string> => {
  const opening = JSON.stringify(openingPromptForCacheKey(json)).slice(0, 4_096);
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(`${String(json.model ?? "")}\n${opening}`),
  );
  return `stella-${[...new Uint8Array(digest).slice(0, 16)]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("")}`;
};

/**
 * Meta's own API caches a prompt's prefix only on the replica that saw it, and groups calls by
 * `prompt_cache_key`; without one, repeated prefixes miss. Retention is asked for 24 hours, so a
 * conversation picked up after a pause still starts warm (Meta keeps it in memory otherwise, and
 * evicts it after a few idle minutes). OpenRouter's encrypted reasoning can be read only by the
 * endpoint that wrote it, so it is dropped.
 */
const shapeForMetaDirect = async (
  body: string,
  options?: { forceSharedCacheKey?: boolean; stripForeignReasoning?: boolean },
): Promise<string> => {
  const json = JSON.parse(body) as Record<string, unknown>;
  const messages = Array.isArray(json.messages) ? (json.messages as unknown[]) : [];
  for (const message of messages) {
    if (message && typeof message === "object") {
      delete (message as Record<string, unknown>).reasoning_details;
    }
  }
  if (options?.stripForeignReasoning && json.input !== undefined) {
    json.input = sanitizeResponsesInputForUpstream(json.input, { keepEncryptedReasoning: false });
  }
  if (options?.forceSharedCacheKey || typeof json.prompt_cache_key !== "string") {
    json.prompt_cache_key = await sharedPromptCacheKey(json);
  }
  json.prompt_cache_retention = "24h";
  return JSON.stringify(json);
};

/** OpenRouter sends a Meta model's calls with one `prompt_cache_key` to the endpoint replica that holds it. */
const shapeForOpenRouterMeta = async (
  body: string,
  options?: { forceSharedCacheKey?: boolean; stripForeignReasoning?: boolean },
): Promise<string> => {
  const json = JSON.parse(body) as Record<string, unknown>;
  if (options?.stripForeignReasoning) {
    delete json.include;
    if (json.input !== undefined) {
      json.input = sanitizeResponsesInputForUpstream(json.input, { keepEncryptedReasoning: false });
    }
  }
  if (!options?.forceSharedCacheKey && typeof json.prompt_cache_key === "string" && !options?.stripForeignReasoning) {
    return body;
  }
  if (options?.forceSharedCacheKey || typeof json.prompt_cache_key !== "string") {
    json.prompt_cache_key = await sharedPromptCacheKey(json);
  }
  return JSON.stringify(json);
};

const sentReasoningEffort = (body: string): string => {
  try {
    const json = JSON.parse(body) as Record<string, unknown>;
    const nested = (key: string): unknown => {
      const value = json[key];
      return value && typeof value === "object" ? (value as Record<string, unknown>).effort : undefined;
    };
    const effort = json.reasoning_effort ?? nested("reasoning") ?? nested("output_config");
    return typeof effort === "string" ? effort : "-";
  } catch {
    return "-";
  }
};

const upstreamRateLimit = (headers: Headers): string => {
  const pair = (kind: string) => {
    const remaining = headers.get(`x-ratelimit-remaining-${kind}`);
    const limit = headers.get(`x-ratelimit-limit-${kind}`);
    return remaining || limit ? `${remaining ?? "?"}/${limit ?? "?"}` : null;
  };
  const requests = pair("requests");
  const tokens = pair("tokens");
  return requests || tokens ? `req=${requests ?? "-"},tok=${tokens ?? "-"}` : "-";
};

const ASSUMED_MAX_OUTPUT_TOKENS = 64_000;
const MIN_AFFORDABLE_OUTPUT_TOKENS = 1_024;
const USABLE_REPLY_OUTPUT_TOKENS = 16_384;

const assemblerFor = (protocol: GatewayProtocol): Assembler => {
  switch (protocol) {
    case "anthropic-messages":
      return createAnthropicAssembler();
    case "openai-responses":
      return createOpenAIResponsesAssembler();
    case "openai-completions":
      return createOpenAICompletionsAssembler();
    case "google-generative-ai":
      return createGoogleAssembler();
  }
};

const shapingUrlFor = (request: Request, protocol: GatewayProtocol): URL => {
  const url = new URL(request.url);
  if (protocol === "google-generative-ai") {
    url.pathname = url.pathname.replace(
      /:[A-Za-z][A-Za-z0-9]*$/u,
      ":streamGenerateContent",
    );
    url.searchParams.set("alt", "sse");
  }
  return url;
};

const streamingRequestJson = (
  requestJson: Record<string, unknown>,
  protocol: GatewayProtocol,
): Record<string, unknown> => {
  const body = { ...requestJson };
  // Google streams by verb, not by body flag, and rejects unknown fields.
  if (protocol === "google-generative-ai") delete body.stream;
  else body.stream = true;
  // Some Responses upstreams refuse `store: true` ("not supported on this proxy").
  if (protocol === "openai-responses" && body.store === true) body.store = false;
  return body;
};

const declaredMaxOutputTokens = (
  body: Record<string, unknown>,
): number | null => {
  const generationConfig =
    body.generationConfig && typeof body.generationConfig === "object"
      ? (body.generationConfig as Record<string, unknown>)
      : {};
  const declared = [
    body.max_tokens,
    body.max_output_tokens,
    body.max_completion_tokens,
    generationConfig.maxOutputTokens,
  ].filter(
    (value): value is number =>
      typeof value === "number" && Number.isFinite(value) && value >= 0,
  );
  return declared.length > 0 ? Math.floor(Math.min(...declared)) : null;
};

export type ShapedUpstreamRequest = {
  url: string;
  headers: Headers;
  body: string;
  maxOutputTokens: number | null;
  reasoningEffort: string;
};

const outputTokenCap = (args: {
  audience: ManagedModelAudience;
  modelCeiling: number | undefined;
}): number | null => {
  const audienceCeiling =
    GATEWAY_MAX_OUTPUT_TOKENS_BY_AUDIENCE[limitsAudienceFor(args.audience)];
  const ceilings = [audienceCeiling, args.modelCeiling].filter(
    (value): value is number =>
      typeof value === "number" && Number.isFinite(value) && value >= 0,
  );
  return ceilings.length > 0 ? Math.floor(Math.min(...ceilings)) : null;
};

const withoutOutputCaps = (requestJson: Record<string, unknown>): Record<string, unknown> => {
  const body = { ...requestJson };
  delete body.max_tokens;
  delete body.max_output_tokens;
  delete body.max_completion_tokens;
  if (body.generationConfig && typeof body.generationConfig === "object" && !Array.isArray(body.generationConfig)) {
    const generationConfig = { ...(body.generationConfig as Record<string, unknown>) };
    delete generationConfig.maxOutputTokens;
    body.generationConfig = generationConfig;
  }
  return body;
};

export const clampOutputTokens = (args: {
  requestJson: Record<string, unknown>;
  protocol: GatewayProtocol;
  audience: ManagedModelAudience;
  modelCeiling: number | undefined;
}): Record<string, unknown> => {
  const cap = outputTokenCap(args);
  if (cap === null) return { ...args.requestJson };
  const body = { ...args.requestJson };
  for (const field of [
    "max_tokens",
    "max_output_tokens",
    "max_completion_tokens",
  ] as const) {
    const value = body[field];
    if (typeof value === "number" && Number.isFinite(value)) {
      body[field] = Math.min(cap, Math.max(0, Math.floor(value)));
    }
  }
  if (
    body.generationConfig &&
    typeof body.generationConfig === "object" &&
    !Array.isArray(body.generationConfig)
  ) {
    const generationConfig = {
      ...(body.generationConfig as Record<string, unknown>),
    };
    const requested = generationConfig.maxOutputTokens;
    if (typeof requested === "number" && Number.isFinite(requested)) {
      generationConfig.maxOutputTokens = Math.min(
        cap,
        Math.max(0, Math.floor(requested)),
      );
    }
    body.generationConfig = generationConfig;
  }
  const requestedCeiling = Math.min(
    cap,
    ...[
      body.max_tokens,
      body.max_output_tokens,
      body.max_completion_tokens,
    ].filter(
      (value): value is number =>
        typeof value === "number" && Number.isFinite(value),
    ),
  );
  switch (args.protocol) {
    case "anthropic-messages":
      if (body.max_tokens === undefined) body.max_tokens = requestedCeiling;
      break;
    case "openai-responses":
      if (body.max_output_tokens === undefined) {
        body.max_output_tokens = requestedCeiling;
      }
      break;
    case "openai-completions":
      for (const field of ["max_tokens", "max_completion_tokens"] as const) {
        if (
          body[field] !== undefined &&
          !(typeof body[field] === "number" && Number.isFinite(body[field]))
        ) {
          delete body[field];
        }
      }
      // Providers reject a body carrying both; a client's own max_tokens is
      // already clamped above, so only fill in the field when neither is set.
      if (
        body.max_completion_tokens === undefined &&
        body.max_tokens === undefined
      ) {
        body.max_completion_tokens = requestedCeiling;
      }
      break;
    case "google-generative-ai": {
      const generationConfig =
        body.generationConfig &&
        typeof body.generationConfig === "object" &&
        !Array.isArray(body.generationConfig)
          ? { ...(body.generationConfig as Record<string, unknown>) }
          : {};
      if (generationConfig.maxOutputTokens === undefined) {
        generationConfig.maxOutputTokens = requestedCeiling;
      }
      body.generationConfig = generationConfig;
      break;
    }
  }
  return body;
};

export const shapeUpstreamRequest = (args: {
  request: Request;
  protocol: GatewayProtocol;
  route: ManagedRoute;
  requestJson: Record<string, unknown>;
  apiKey: string;
  ownerMode?: boolean;
  audience: ManagedModelAudience;
  outputCeiling?: number;
}): ShapedUpstreamRequest => {
  const shapingRequest = new Request(
    shapingUrlFor(args.request, args.protocol),
    {
      method: "POST",
      headers: args.request.headers,
    },
  );
  const clamped = clampOutputTokens({
    requestJson: args.requestJson,
    protocol: args.protocol,
    audience: args.audience,
    modelCeiling: args.outputCeiling ?? args.route.config.maxOutputTokens,
  });
  const maxOutputTokens = declaredMaxOutputTokens(clamped);
  const { body, reasoningEffort } = bodyForUpstreamWithMeta(
    {
      requestJson: streamingRequestJson(clamped, args.protocol),
      resolvedModel: args.route.resolvedModel,
      upstreamModel: args.route.upstreamModel,
      serviceTier: args.route.config.serviceTier,
      managedReasoningEffort: getManagedReasoningEffort(args.route.config),
      planEffort: isStellaPickedModel(args.route.requestedModel),
      ...(args.route.config.openRouterRouting
        ? { openRouterRouting: args.route.config.openRouterRouting }
        : {}),
      ...(maxOutputTokens !== null ? { maxOutputTokens } : {}),
    },
    args.route.provider,
    shapingRequest,
  );
  const url = upstreamUrl(
    args.route.provider,
    shapingRequest,
    args.route.upstreamModel,
  );
  const headers = cloneForwardHeaders(
    shapingRequest,
    args.route.provider,
    args.apiKey,
    undefined,
    !args.ownerMode,
  );
  headers.set("accept", "text/event-stream");
  return { url, headers, body, maxOutputTokens, reasoningEffort };
};

const usageTokens = (
  usage: RelayUsage | null,
  seen: TokenEstimate,
  complete: boolean,
): GatewayUsageTokens =>
  hasReportedTokens(usage)
    ? {
        inputTokens: usage.inputTokens ?? seen.inputTokens,
        outputTokens: complete
          ? (usage.outputTokens ?? seen.outputTokens)
          : Math.max(usage.outputTokens ?? 0, seen.outputTokens),
        ...(usage.cachedInputTokens !== undefined
          ? { cachedInputTokens: usage.cachedInputTokens }
          : {}),
        ...(usage.cacheWriteInputTokens !== undefined
          ? { cacheWriteTokens: usage.cacheWriteInputTokens }
          : {}),
        ...(usage.reasoningTokens !== undefined
          ? { reasoningTokens: usage.reasoningTokens }
          : {}),
        ...(usage.costMicroCents !== undefined
          ? { costMicroCents: usage.costMicroCents }
          : {}),
        reported: true,
      }
    : {
        inputTokens: seen.inputTokens,
        outputTokens: seen.outputTokens,
        reported: false,
      };

const hasReportedTokens = (usage: RelayUsage | null): usage is RelayUsage =>
  !!usage && (usage.inputTokens !== undefined || usage.outputTokens !== undefined);

export type AttemptCost = {
  chargedMicroCents: number;
  tokens: GatewayUsageTokens;
  basis: "actual" | "estimated";
};

type LaneCost = AttemptCost & { providerMicroCents?: number };

/**
 * Hosts that keep refusing one owner's requests (Meta's API answered one account `model_not_found`
 * on every call for hours while serving everyone else on the same key) are tried last for that
 * owner for a while, instead of costing every request a refused round trip first. Kept in the
 * owner's gate isolate; a success clears it, and once the pause ends the host is tried first again.
 */
const REFUSING_HOST_STATUSES = new Set([401, 403, 404]);
const REFUSING_HOST_DEMOTE_AFTER = 3;
const REFUSING_HOST_DEMOTE_MS = 10 * 60_000;
const REFUSING_HOST_MAX_ENTRIES = 2_000;

type RefusingHost = { refusals: number; until: number; status: number; detail?: string };

const refusingHosts = new Map<string, RefusingHost>();

const refusingHostKey = (ownerId: string, upstream: ManagedUpstream): string => `${ownerId}\n${upstreamLabel(upstream)}`;

export const noteHostRefusal = (
  ownerId: string,
  upstream: ManagedUpstream,
  status: number,
  detail: string | undefined,
  now: number,
): RefusingHost | null => {
  if (!REFUSING_HOST_STATUSES.has(status)) return null;
  const key = refusingHostKey(ownerId, upstream);
  const previous = refusingHosts.get(key);
  const refusals = (previous && previous.until <= now && previous.refusals >= REFUSING_HOST_DEMOTE_AFTER ? 0 : (previous?.refusals ?? 0)) + 1;
  const entry: RefusingHost = {
    refusals,
    until: refusals >= REFUSING_HOST_DEMOTE_AFTER ? now + REFUSING_HOST_DEMOTE_MS : 0,
    status,
    ...(detail !== undefined ? { detail } : {}),
  };
  refusingHosts.delete(key);
  refusingHosts.set(key, entry);
  while (refusingHosts.size > REFUSING_HOST_MAX_ENTRIES) {
    const oldest = refusingHosts.keys().next().value;
    if (oldest === undefined) break;
    refusingHosts.delete(oldest);
  }
  return entry;
};

export const noteHostServed = (ownerId: string, upstream: ManagedUpstream): void => {
  refusingHosts.delete(refusingHostKey(ownerId, upstream));
};

/**
 * Moves a model's own hosts that are known to be stalling (`ManagedRouteHealth`, shared by every
 * gateway instance) to the end of the request's candidates, behind its fallbacks, so a request
 * starts where it will be answered instead of waiting out a stalled host first. Nothing moves unless
 * another candidate is left in front.
 */
/**
 * Where this instance's calls leave from, logged when a provider refuses a model for the caller's
 * region (Vertex "not available in your region", Meta "model_not_found" for a model it serves):
 * the per-owner gate runs where its owner first called from, and providers judge by that exit.
 * Once per instance per 10 minutes.
 */
let refusalEgressLoggedAt = Number.NEGATIVE_INFINITY;
/** This isolate's data centre, read once and only when a region refusal needs it. */
let gateColo: Promise<string> | undefined;
const gateColoOf = (fetchFn: typeof fetch): Promise<string> =>
  (gateColo ??= (async () => {
    try {
      const trace = await (await fetchFn("https://www.cloudflare.com/cdn-cgi/trace")).text();
      return /^colo=(.*)$/mu.exec(trace)?.[1]?.trim() || "-";
    } catch {
      gateColo = undefined;
      return "-";
    }
  })());

const logRefusalEgress = async (traceId: string, upstream: string, fetchFn: typeof fetch, now: number): Promise<void> => {
  if (now - refusalEgressLoggedAt < 10 * 60_000) return;
  refusalEgressLoggedAt = now;
  try {
    const trace = await (await fetchFn("https://www.cloudflare.com/cdn-cgi/trace")).text();
    const field = (name: string): string => new RegExp(`^${name}=(.*)$`, "mu").exec(trace)?.[1] ?? "-";
    console.warn(
      JSON.stringify({ event: "managed_region_refusal_egress", traceId, upstream, colo: field("colo"), loc: field("loc") }),
    );
  } catch {
    // Diagnostic only.
  }
};

export const skipStallingHosts = (
  model: string,
  upstreams: ManagedUpstream[],
  stalling: (model: string) => ReadonlyMap<string, number>,
  now: number,
  shares: ReadonlyMap<string, number> = new Map(),
): { upstreams: ManagedUpstream[]; skipped: Array<{ upstream: ManagedUpstream; until: number }> } => {
  if (upstreams.length < 2) return { upstreams, skipped: [] };
  const hosts = stalling(model);
  if (hosts.size === 0) return { upstreams, skipped: [] };
  const skipped = upstreams.flatMap((upstream) => {
    if (upstream.route.resolvedModel !== model) return [];
    const until = hosts.get(upstreamLabel(upstream)) ?? 0;
    return until > now ? [{ upstream, until }] : [];
  });
  if (skipped.length === 0 || skipped.length === upstreams.length) return { upstreams, skipped: [] };
  // Every host of the model flagged: the one whose hold ends soonest still goes first, so the model
  // keeps being tried on one host instead of every request going straight to the fallbacks.
  const ownHosts = upstreams.filter((upstream) => upstream.route.resolvedModel === model).length;
  if (skipped.length === ownHosts) {
    skipped.sort((a, b) => a.until - b.until);
    skipped.shift();
    if (skipped.length === 0) return { upstreams, skipped: [] };
  }
  // A host that still answers most of its calls (stall share under HEAVY_STALL_SHARE) waits only behind
  // the model's other hosts, so it serves when they refuse (e.g. Vertex at its per-minute quota)
  // before the fallback model does; one that mostly stalls waits behind the fallbacks too.
  const moved = new Set(skipped.map(({ upstream }) => upstream));
  const kept = upstreams.filter((upstream) => !moved.has(upstream));
  const light = skipped
    .filter(({ upstream }) => (shares.get(upstreamLabel(upstream)) ?? 1) < HEAVY_STALL_SHARE)
    .map(({ upstream }) => upstream);
  const heavy = [...moved].filter((upstream) => !light.includes(upstream));
  const afterOwn = kept.reduce((end, upstream, index) => (upstream.route.resolvedModel === model ? index + 1 : end), 0);
  return { upstreams: [...kept.slice(0, afterOwn), ...light, ...kept.slice(afterOwn), ...heavy], skipped };
};

const HEAVY_STALL_SHARE = 0.5;

/**
 * Hosts that answered 429 for an exhausted per-minute quota (Vertex: 20 requests/min on Muse Ember
 * 1.1 while an increase is pending), each until a time: they wait behind every other candidate so the
 * spent minute isn't asked again by each request. Per instance.
 */
const QUOTA_COOLDOWN_MS = 30_000;
const quotaCooling = new Map<string, number>();
const isQuotaRefusal = (status: number | null, detail: string | undefined): boolean =>
  status === 429 && /RESOURCE_EXHAUSTED|quota/iu.test(detail ?? "");

/** Moves hosts this owner is pausing to the end, keeping the order otherwise. */
export const demoteRefusingHosts = (
  ownerId: string,
  upstreams: ManagedUpstream[],
  now: number,
  regionLimited: ReadonlyMap<string, number> = new Map(),
): { upstreams: ManagedUpstream[]; demoted: Array<{ upstream: ManagedUpstream; host: RefusingHost }> } => {
  const demoted: Array<{ upstream: ManagedUpstream; host: RefusingHost }> = [];
  const kept: ManagedUpstream[] = [];
  for (const upstream of upstreams) {
    const regionUntil = regionLimited.get(upstreamLabel(upstream)) ?? 0;
    const host: RefusingHost | undefined =
      regionUntil > now
        ? { refusals: 0, until: regionUntil, status: 403, detail: "region" }
        : refusingHosts.get(refusingHostKey(ownerId, upstream));
    if (host && host.until > now) demoted.push({ upstream, host });
    else kept.push(upstream);
  }
  if (demoted.length === 0 || kept.length === 0) return { upstreams, demoted: [] };
  return { upstreams: [...kept, ...demoted.map((entry) => entry.upstream)], demoted };
};

/**
 * Hosts this owner's calls can't reach from where its gate runs (a provider refusing the model for
 * the caller's region), each until a time; kept in the owner's gate storage so it outlasts the
 * instance. A region refusal is no outage: the hosts wait behind the fallbacks for
 * REGION_LIMIT_HOLD_MS, then one request probes them again in case the gate has moved.
 */
export type RegionLimits = {
  limited(now: number): ReadonlyMap<string, number>;
  note(hosts: readonly string[], until: number): void;
};
const REGION_LIMIT_HOLD_MS = 6 * 60 * 60_000;
/**
 * OpenRouter's host of Muse Ember 1.1 answers from OpenRouter's own place, so it can't refuse by region as
 * Meta and Vertex do: it is left out for callers in countries Meta doesn't serve, and waits whenever a
 * direct host of the model is held back for region.
 */
const isResoldEmber11 = (upstream: ManagedUpstream): boolean =>
  upstream.provider === "openrouter" && upstream.route.resolvedModel === MUSE_EMBER_1_1_MODEL;
const withoutResoldMetaModel = (
  upstreams: ManagedUpstream[],
  callerCountry: string | null,
): ManagedUpstream[] =>
  callerCountry !== null && !hostServesCountry("meta", callerCountry)
    ? upstreams.filter((upstream) => !isResoldEmber11(upstream))
    : upstreams;
const withResoldRegionLimits = (
  upstreams: ManagedUpstream[],
  limits: ReadonlyMap<string, number> = new Map(),
): ReadonlyMap<string, number> => {
  const held = Math.max(
    0,
    ...upstreams
      .filter((upstream) => upstream.provider !== "openrouter" && upstream.route.resolvedModel === MUSE_EMBER_1_1_MODEL)
      .map((upstream) => limits.get(upstreamLabel(upstream)) ?? 0),
  );
  if (held === 0) return limits;
  return new Map([...limits, ...upstreams.filter(isResoldEmber11).map((upstream) => [upstreamLabel(upstream), held] as const)]);
};
const isRegionRefusal = (status: number | null, detail: string | undefined): boolean =>
  status === 403 && /not available in your region/iu.test(detail ?? "");

/**
 * Countries a host serves, for retrying a region refusal from the caller's own edge (edge-upstream.ts).
 * Only from the host's own published list; a host without one gets no such retry. Meta publishes its
 * Restricted Territories (Meta Model API Model Designation and Geographic Use Policy, last updated
 * 2026-12-17, https://dev.meta.ai/legal/geographic-use-policy, read 2026-12-19) and calls that policy
 * the authoritative source, so its list here is every ISO 3166-1 country except those: Afghanistan,
 * Belarus, Cambodia, China with Hong Kong and Macau, Cuba, Eritrea, Ethiopia, Haiti, Iran, Iraq,
 * Libya, Myanmar, Nicaragua, North Korea, Pakistan, Russia, Somalia, Syria, Venezuela, Western
 * Sahara, and all of Ukraine (its restricted Crimea, Donetsk and Luhansk can't be told apart by
 * country). Google publishes no country list for partner models on Vertex, and OpenRouter none at
 * all, so neither is retried. Unknown, Tor (T1) and unlisted (XX) countries aren't on any list.
 */
const ISO_COUNTRIES =
  "AD AE AF AG AI AL AM AO AQ AR AS AT AU AW AX AZ BA BB BD BE BF BG BH BI BJ BL BM BN BO BQ BR BS BT BV BW BY BZ " +
  "CA CC CD CF CG CH CI CK CL CM CN CO CR CU CV CW CX CY CZ DE DJ DK DM DO DZ EC EE EG EH ER ES ET FI FJ FK FM FO FR " +
  "GA GB GD GE GF GG GH GI GL GM GN GP GQ GR GS GT GU GW GY HK HM HN HR HT HU ID IE IL IM IN IO IQ IR IS IT JE JM JO JP " +
  "KE KG KH KI KM KN KP KR KW KY KZ LA LB LC LI LK LR LS LT LU LV LY MA MC MD ME MF MG MH MK ML MM MN MO MP MQ MR MS MT " +
  "MU MV MW MX MY MZ NA NC NE NF NG NI NL NO NP NR NU NZ OM PA PE PF PG PH PK PL PM PN PR PS PT PW PY QA RE RO RS RU RW " +
  "SA SB SC SD SE SG SH SI SJ SK SL SM SN SO SR SS ST SV SX SY SZ TC TD TF TG TH TJ TK TL TM TN TO TR TT TV TW TZ UA UG " +
  "UM US UY UZ VA VC VE VG VI VN VU WF WS XK YE YT ZA ZM ZW";
const META_RESTRICTED = new Set(
  "AF BY KH CN HK MO CU ER ET HT IR IQ LY MM NI KP PK RU SO SY UA VE EH".split(" "),
);
const HOST_SERVED_COUNTRIES: Partial<Record<ManagedGatewayProvider, ReadonlySet<string>>> = {
  meta: new Set(ISO_COUNTRIES.split(" ").filter((country) => !META_RESTRICTED.has(country))),
};
export const hostServesCountry = (host: ManagedGatewayProvider, country: string | null): boolean =>
  country !== null && HOST_SERVED_COUNTRIES[host]?.has(country) === true;
// A model a host limits by country on its own (Meta: Muse Wonder and Wonder Full not in South Korea, same
// policy) needs its own entry keyed by model; the Muse models we serve on Meta have none.

/**
 * Cloudflare data centres in a host's restricted places, from which a send can't work and the host's
 * policy bars access: no Worker retry from there. Meta's are those in its Restricted Territories above,
 * from Cloudflare's list of its data centres (cloudflarestatus.com components, read 2026-12-19): Hong
 * Kong, Macau, mainland China, Russia, Belarus, Ukraine, Pakistan, Iraq, Ethiopia and Cambodia. An
 * unknown data centre gets no retry either.
 */
const HOST_RESTRICTED_COLOS: Partial<Record<ManagedGatewayProvider, ReadonlySet<string>>> = {
  meta: new Set(
    (
      "ACX ADD AVA BGW BSR CAN CGD CGO CKG CSX CTU CZX DLC DME EBL FOC " +
      "FUO HAK HGH HKG HYN ISB ISU JXG KBP KHI KHN KMG KWE LED LHE LHW " +
      "LYA MFM MSQ NJF PKX PNH SHA SJW SZX TAO TEN TNA TYN WUH XFN XIY " +
      "XNH"
    ).split(" "),
  ),
};
const hostReachableFromColo = (host: ManagedGatewayProvider, colo: string | null): boolean =>
  colo !== null && HOST_RESTRICTED_COLOS[host]?.has(colo) !== true;

/**
 * Region holds: a host held for the gate is kept under its label; one that refused the Worker's try as
 * well is also kept under this prefix, and is then left to the back of the line instead of going to the Worker.
 */
const WORKER_HOLD_PREFIX = "worker:";

/**
 * A host turning the call away for where it came from: Vertex's 403 "not available in your region",
 * Meta's 404 model_not_found for its own models (what it answers our gates in Hong Kong), and
 * OpenRouter's 403 "Access denied by security policy" (what it answered calls from Russia).
 */
const isLocationRefusal = (provider: ManagedGatewayProvider, status: number | null, detail: string | undefined): boolean =>
  isRegionRefusal(status, detail) ||
  (provider === "meta" && status === 404 && /model_not_found/iu.test(detail ?? "")) ||
  (status === 403 && /access denied by security policy/iu.test(detail ?? ""));

const REGION_UNAVAILABLE_STATUS = 451;
const REGION_UNAVAILABLE_MESSAGE = "Stella's included AI models aren't available in your region.";
/** A cloud turn's location is our cloud's, not the person's: nothing here blames where they are. */
const REGION_UNAVAILABLE_CLOUD_MESSAGE = "Stella's included AI models can't be reached from where this chat runs right now.";
type OwnModelFailure = {
  provider: string;
  upstreamStatus: number | null;
  reason: RouteFailureReason;
  injected: boolean;
  /** What the provider said when it refused, e.g. `model_not_found: …`; empty body reads `(empty body)`. */
  detail?: string;
  /** Refused for the caller's region: a known limit, kept out of the unavailable-model alert. */
  region?: boolean;
};

const REFUSAL_EXCERPT_WAIT_MS = 1_000;
/** An aborted call's charge waits at most this long for the conversation's cached input count. */
const CACHED_INPUT_READ_WAIT_MS = 1_000;
const REFUSAL_EXCERPT_MAX_CHARS = 240;

/**
 * Reads a refused attempt's error text from a clone, so the original body stays available for the
 * client if this refusal ends up being the answer. Bounded in time and size; never throws.
 */
const refusalExcerpt = async (response: Response, secrets: readonly string[]): Promise<string> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const text = await Promise.race([
      response.clone().text(),
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), REFUSAL_EXCERPT_WAIT_MS);
      }),
    ]);
    if (text === null) return "(no body in time)";
    if (!text.trim()) return "(empty body)";
    const body = upstreamErrorBody(response.status, text, secrets);
    const error =
      body && typeof body === "object" && "error" in body && body.error && typeof body.error === "object"
        ? (body.error as Record<string, unknown>)
        : null;
    const code = error && typeof error.code === "string" ? error.code : null;
    const message = error && typeof error.message === "string" ? error.message : null;
    const summary = message !== null ? `${code ? `${code}: ` : ""}${message}` : JSON.stringify(body);
    return summary.replace(/\s+/gu, " ").slice(0, REFUSAL_EXCERPT_MAX_CHARS);
  } catch {
    return "(unreadable body)";
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
};

/** The category of a refusal that blocked the content, read from a copy of its body; null for any other, or one that doesn't come in time. */
const contentBlockInRefusal = async (response: Response): Promise<string | null> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const text = await Promise.race([
      response.clone().text(),
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), REFUSAL_EXCERPT_WAIT_MS);
      }),
    ]);
    return text === null ? null : contentBlockInErrorText(text);
  } catch {
    return null;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
};

/**
 * An aborted call's input, from the conversation's previous call on the same host and model: what that
 * host counted then (and now has cached), plus the new part by the gateway's estimate.
 */
type AbortedInput = { inputTokens: number; cachedInputTokens: number };

/**
 * How long a host keeps a chat's prompt cached after the chat's previous call, and the shortest prompt it
 * caches. Measured on production main-chat calls since Dec 14 paired with the chat's previous call on the same
 * host and model: on Meta over 70% of the input was still cached in 94% of pairs 5-10 minutes apart, 92% at
 * 10-30 and 87% at 30-60 (1,296 pairs), and 94% of calls after one that found nothing cached were cached
 * (192): the previous call filled the cache even when it found nothing cached. Through OpenRouter,
 * Muse Ember 1.1 was still that cached in 54 of 60 pairs 5-30 minutes apart and 6 of 12 at 30-60 (Dec 23).
 * Every other host had too few pairs past 5 minutes (Vertex), so it keeps 5 minutes and counts nothing after
 * a call that found nothing cached. OpenRouter keeps a chat on the provider that holds
 * its cache, so its calls are matched by OpenRouter itself.
 */
type HostPromptCache = {
  /** How long after the chat's previous call its prompt still counts as cached. */
  warmMs: number;
  /** Whether the previous call's input counts as cached even when that call found nothing cached. */
  creditAfterUncached: boolean;
  /** The shortest prompt the host caches. */
  minTokens: number;
};
const DEFAULT_HOST_PROMPT_CACHE: HostPromptCache = { warmMs: 5 * 60_000, creditAfterUncached: false, minTokens: 0 };
const HOST_PROMPT_CACHE: Partial<Record<ManagedGatewayProvider, HostPromptCache>> = {
  meta: { warmMs: 60 * 60_000, creditAfterUncached: true, minTokens: 1_024 },
  openrouter: { warmMs: 30 * 60_000, creditAfterUncached: false, minTokens: 1_024 },
};
/** Our token estimate is scaled down to the host's own count, never up, and never below half. */
const MIN_INPUT_RATIO = 0.5;

/**
 * An aborted call's input from what the owner gate kept: the chat's previous call on this host and model
 * while its prompt is still cached there (that input, cached, plus the new part), and otherwise our
 * estimate scaled to the host's recent counts. Never above our estimate; null leaves the estimate as is.
 */
export const abortedInputFrom = (
  host: ManagedGatewayProvider,
  estimatedInputTokens: number,
  basis: AbortedInputBasis,
): AbortedInput | null => {
  const scale = basis.inputRatio === null ? 1 : Math.min(1, Math.max(MIN_INPUT_RATIO, basis.inputRatio));
  const policy = HOST_PROMPT_CACHE[host] ?? DEFAULT_HOST_PROMPT_CACHE;
  const previous = basis.previous;
  const cached =
    previous !== null &&
    previous.ageMs <= policy.warmMs &&
    previous.inputTokens >= policy.minTokens &&
    (previous.cachedInputTokens > 0 || policy.creditAfterUncached);
  if (!cached || previous === null) {
    return scale < 1 ? { inputTokens: Math.round(estimatedInputTokens * scale), cachedInputTokens: 0 } : null;
  }
  const added = Math.max(0, estimatedInputTokens - previous.estimatedInputTokens) * scale;
  const inputTokens = Math.min(estimatedInputTokens, Math.round(previous.inputTokens + added));
  return { inputTokens, cachedInputTokens: Math.min(previous.inputTokens, inputTokens) };
};

export const attemptCost = (args: {
  model: string;
  price: TokenPriceConfig;
  usage: RelayUsage | null;
  inputTokens: number;
  streamedOutputTokens: number;
  complete: boolean;
  /** The input of a call its host reported no usage for (an aborted call), from its previous call. */
  abortedInput?: AbortedInput | null;
}): AttemptCost => {
  const aborted = hasReportedTokens(args.usage) ? null : (args.abortedInput ?? null);
  const seen = {
    inputTokens: aborted ? Math.min(args.inputTokens, aborted.inputTokens) : args.inputTokens,
    outputTokens: Math.max(0, args.streamedOutputTokens),
  };
  const credited = aborted ? Math.min(aborted.cachedInputTokens, seen.inputTokens) : 0;
  const usedTokens = usageTokens(args.usage, seen, args.complete);
  const tokens = credited > 0 ? { ...usedTokens, cachedInputTokens: credited } : usedTokens;
  const reported =
    args.usage?.costMicroCents !== undefined && hasReportedTokens(args.usage)
      ? Math.max(0, Math.round(args.usage.costMicroCents))
      : null;
  // Providers report $0 for free promos and BYOK fee-only usage.
  if (reported !== null && reported > 0) {
    return { chargedMicroCents: reported, tokens, basis: "actual" };
  }
  const usage = args.usage;
  const estimated = computeUsageCostMicroCents({
    model: args.model,
    tokens: billableTokens({
      inputTokens: tokens.inputTokens,
      outputTokens: tokens.outputTokens,
      cachedInputTokens: credited > 0 ? credited : usage?.cachedInputTokens,
      cacheWriteInputTokens: usage?.cacheWriteInputTokens,
      cacheWrite1hInputTokens: usage?.cacheWrite1hInputTokens,
      reasoningTokens: usage?.reasoningTokens,
    }),
    price: args.price,
  });
  if (reported === 0 && estimated === 0) return { chargedMicroCents: 0, tokens, basis: "actual" };
  return { chargedMicroCents: estimated, tokens, basis: "estimated" };
};

const recordOf = (value: unknown): Record<string, unknown> | null =>
  value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;

const outputTextLengthInFrame = (
  protocol: GatewayProtocol,
  frame: SseFrame,
): number => {
  const event = frameJson(frame);
  if (!event) return 0;
  if (protocol === "anthropic-messages") {
    const delta = recordOf(event.delta);
    return [delta?.text, delta?.thinking, delta?.partial_json].reduce<number>(
      (total, value) => total + (typeof value === "string" ? value.length : 0),
      0,
    );
  }
  if (protocol === "openai-responses") {
    const type = typeof event.type === "string" ? event.type : frame.event;
    if (!type?.endsWith(".delta")) return 0;
    const delta = event.delta;
    if (typeof delta === "string") return delta.length;
    const record = recordOf(delta);
    return [
      record?.text,
      record?.arguments,
      record?.partial_json,
    ].reduce<number>(
      (total, value) => total + (typeof value === "string" ? value.length : 0),
      0,
    );
  }
  if (protocol === "openai-completions") {
    const choices = Array.isArray(event.choices) ? event.choices : [];
    let length = 0;
    for (const rawChoice of choices) {
      const delta = recordOf(recordOf(rawChoice)?.delta);
      if (!delta) continue;
      for (const field of [
        "content",
        "reasoning_content",
        "reasoning",
        "reasoning_text",
        "refusal",
      ] as const) {
        const value = delta[field];
        if (typeof value === "string") length += value.length;
      }
      const toolCalls = Array.isArray(delta.tool_calls) ? delta.tool_calls : [];
      for (const rawCall of toolCalls) {
        const fn = recordOf(recordOf(rawCall)?.function);
        if (typeof fn?.arguments === "string") length += fn.arguments.length;
      }
    }
    return length;
  }

  const candidates = Array.isArray(event.candidates) ? event.candidates : [];
  let length = 0;
  for (const rawCandidate of candidates) {
    const content = recordOf(recordOf(rawCandidate)?.content);
    const parts = Array.isArray(content?.parts) ? content.parts : [];
    for (const rawPart of parts) {
      const text = recordOf(rawPart)?.text;
      if (typeof text === "string") length += text.length;
    }
  }
  return length;
};

type TierHold = { audience: ManagedModelAudienceForLimits; holdId: string; reserved: boolean };

const reserveTierBudget = async (args: {
  ownerGate: Pick<OwnerRelayAccounting, "reserveTierHold">;
  hold: TierHold;
  timing: RelayTiming;
  now: () => number;
  ceiling: { hourlyMicroCents: number; dailyMicroCents: number };
  estimateMicroCents: number;
}): Promise<void> => {
  const reservation = await args.timing.measure("tierReservationMs", () =>
    args.ownerGate.reserveTierHold({
      audience: args.hold.audience,
      holdId: args.hold.holdId,
      estimateMicroCents: args.estimateMicroCents,
      hourlyCeiling: args.ceiling.hourlyMicroCents,
      dailyCeiling: args.ceiling.dailyMicroCents,
      now: args.now(),
    }),
  );
  if (reservation.ok) {
    args.hold.reserved = true;
    return;
  }
  if (reservation.refused === "canceled") {
    throw new GatewayError(503, "internal", "The tier reservation was withdrawn.", {
      retryable: true,
    });
  }
  throw new GatewayError(
    429,
    "tier_paused",
    "Managed model access is paused for this plan.",
    quotaErrorOptions({
      scope: "tier",
      now: args.now(),
      resetAt: reservation.resetAt,
      retryable: true,
    }),
  );
};

const conversationKeyFor = async (
  requestJson: Record<string, unknown>,
  agentType: string,
  conversationId: string | undefined,
): Promise<string> => {
  const cacheKey = requestJson.prompt_cache_key;
  const opening = (value: unknown): unknown =>
    Array.isArray(value) ? value.slice(0, 2) : value;
  const material =
    typeof cacheKey === "string" && cacheKey.length > 0
      ? JSON.stringify([agentType, cacheKey])
      : JSON.stringify([
          agentType,
          conversationId ?? null,
          requestJson.system ?? requestJson.instructions ?? requestJson.systemInstruction ?? null,
          opening(requestJson.messages ?? requestJson.input ?? requestJson.contents),
        ]);
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(material));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
};

/**
 * What the relay needs from the body before shaping it for a host; the parsed body itself is let go.
 * The Worker that received the request makes it and sends it to the owner gate, so the gate parses a
 * large body once (to shape it) instead of reading it back twice.
 */
export type RequestSummary = {
  model: unknown;
  stream: boolean;
  inputTokens: number;
  /** The body without its conversation: what the output caps read. */
  topLevel: Record<string, unknown>;
  conversationKey: string | null;
  /**
   * Whether any parsed string holds the inline data marker prefix (inline-data.ts): then the Worker lifts
   * nothing and the gate streams nothing, so the text goes out exactly as written.
   */
  markerPrefixInText?: boolean;
  /** Whether the Responses request body sets `previous_response_id` or `conversation`. */
  hasContinuationField?: boolean;
};

const CONVERSATION_FIELDS = [
  "messages",
  "input",
  "contents",
  "system",
  "instructions",
  "systemInstruction",
  "system_instruction",
  "tools",
] as const;

export const summarizeRelayBody = async (
  body: RelayBody,
  request: Request,
  conversationId: string | undefined,
): Promise<RequestSummary> => {
  const { json, lease } = await parseRelayBody(body, request.signal);
  try {
    const topLevel = { ...json };
    for (const field of CONVERSATION_FIELDS) delete topLevel[field];
    const agentType = agentTypeFrom(request);
    return {
      model: json.model,
      stream: json.stream === true,
      inputTokens: estimateRequestTokens(json).inputTokens,
      topLevel,
      conversationKey: agentType ? await conversationKeyFor(json, agentType, conversationId) : null,
      markerPrefixInText: holdsMarkerPrefix(json),
      hasContinuationField:
        (json.previous_response_id !== undefined && json.previous_response_id !== null) ||
        (json.conversation !== undefined && json.conversation !== null),
    };
  } finally {
    lease.release();
  }
};

type ManagedRelayArgs = {
  request: Request;
  env: Env;
  deps: GatewayDeps;
  traceId: string;
  auth: AuthenticatedCapability;
  dpopPreverified?: boolean;
  verifiedDeviceKeyHash?: string;
  protocol: GatewayProtocol;
  timing: RelayTiming;
  ownerAccounting?: OwnerRelayAccounting;
  /** The owner gate instance running this call, when it runs in the owner gate (its reservation names it). */
  ownerInstanceId?: string;
  configStorage?: GatewayConfigStorage;
  sharedConfig?: SharedGatewayConfigStore;
  ownerEnforcement?: (
    ownerId: string,
    now: number,
  ) => Promise<OwnerEnforcementAdmission>;
  regionLimits?: RegionLimits;
  /** The caller's country as Cloudflare saw it at the receiving Worker (region lines and the Worker retry). */
  callerCountry?: string;
  /** The receiving Worker's data centre (Cloudflare's `colo`), for the region lines. */
  callerColo?: string;
  /** Sends a provider request from the receiving Worker, near the caller (edge-upstream.ts). */
  edgeFetch?: EdgeFetch;
  /** Whether the account is held from Meta models, as the receiving Worker's settings say; without it this isolate's do. */
  metaHeld?: boolean;
  /** Counts the calls a provider blocked for their content (in the owner gate), for the log line only. */
  contentBlocks?: ContentBlocks;
  /** The request's body when it isn't read from `request` (the owner gate reads it back from the Worker). */
  body?: RelayBody;
  /** The body's summary, made by the Worker that received it; without it the summary is made here. */
  summary?: RequestSummary;
  /** Owner-isolated in-memory Responses continuation cache. */
  continuation?: ResponsesContinuationCache;
};

export const handleManagedRelay = async (args: ManagedRelayArgs): Promise<Response> => {
  const { request, env, deps, traceId, protocol, timing } = args;
  const { claims, probe } = args.auth;
  const startedAt = deps.now();
  const pathname = new URL(request.url).pathname;
  const { requestId } = requestIdFrom(request);
  const deviceKeyHash = args.dpopPreverified
    ? args.verifiedDeviceKeyHash
    : await timing.measure("dpopMs", () =>
        verifySessionDpop({
          request,
          auth: args.auth,
          now: deps.now(),
        }),
      );
  const configWork = timing
    .measure("pricingConfigMs", () =>
      getGatewayConfig(
        billingGatewayConfig(env),
        deps.waitUntil,
        deps.now,
        args.configStorage,
        args.sharedConfig,
      ),
    )
    .then(
      (value) => ({ ok: true as const, value }),
      (error) => ({ ok: false as const, error }),
    );
  const enforcementWork = timing
    .measure("ownerEnforcementMs", () =>
      args.ownerEnforcement
        ? args.ownerEnforcement(claims.sub, deps.now())
        : ownerEnforcementAdmission(env, claims.sub, deps.now()),
    )
    .then(
      (value) => ({ ok: true as const, value }),
      (error) => ({ ok: false as const, error }),
    );
  const relayInput = args.body?.input;
  let relayBody = args.body ?? relayBodyFromRequest(request);
  let summarized: Promise<RequestSummary> | undefined = args.summary ? Promise.resolve(args.summary) : undefined;
  const summarizeRequest = (): Promise<RequestSummary> =>
    (summarized ??= timing.measure("bodyParseMs", () =>
      summarizeRelayBody(relayBody, request, claims.turn?.conversationId),
    ));
  /** About what each request sends: the body as received, its lifted payloads included. */
  let uploadBytes =
    (relayBody.byteLength ?? 0) + (relayBody.inlineData?.items ?? []).reduce((sum, [, bytes]) => sum + bytes, 0);
  let hop1Bytes = uploadBytes;
  let hop2Bytes = uploadBytes;
  let continued = false;
  let releasePinnedImages: () => void = () => undefined;
  let pinnedPayloads: Map<string, Uint8Array> | null = null;
  let imageCapture: InflightImageCapture | null = null;

  try {
  if (protocol === "openai-responses") {
    let mayHaveContinuation = false;
    let preparsedDeltaJson: Record<string, unknown> | null = null;
    if (
      (relayBody.byteLength !== null && relayBody.byteLength <= INLINE_BODY_MAX_BYTES) ||
      (args.summary === undefined && relayBody.byteLength === null)
    ) {
      const rawBytes = await relayBody.read();
      if (hop1Bytes === 0 && rawBytes.byteLength > 0) {
        hop1Bytes = rawBytes.byteLength;
        uploadBytes = rawBytes.byteLength;
        hop2Bytes = rawBytes.byteLength;
      }
      mayHaveContinuation = rawBytesMayHaveContinuation(rawBytes);
      if ((relayBody.inlineData?.items.length ?? 0) === 0 && rawBytes.byteLength <= INLINE_BODY_MAX_BYTES) {
        const smallLifted = await liftInlineData(rawBytes);
        if (smallLifted !== null) {
          const smallPayloadBytes = smallLifted.items.reduce((sum, [, n]) => sum + n, 0);
          if (smallLifted.textBytes + smallPayloadBytes <= MAX_CONTINUATION_ENTRY_BYTES) {
            let parsedJson: Record<string, unknown> | null = null;
            let liftedText: Uint8Array | null = null;
            const lease = await timing.measure("bodyParseMs", () =>
              leaseParseBudget(smallLifted.textBytes, request.signal),
            );
            try {
              liftedText = smallLifted.text();
              const parsed = JSON.parse(new TextDecoder().decode(liftedText)) as unknown;
              if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
                parsedJson = parsed as Record<string, unknown>;
              }
            } catch {
              parsedJson = null;
            } finally {
              lease.release();
            }
            if (parsedJson && liftedText && !holdsUnexpectedMarkerPrefix(parsedJson, smallLifted.allowedDataUrlCounts)) {
              const isDeltaWithPrev =
                mayHaveContinuation &&
                typeof parsedJson.previous_response_id === "string" &&
                parsedJson.previous_response_id.length > 0;
              const releaseSmall = isDeltaWithPrev ? () => undefined : acquirePinnedInflightImageBytes(smallPayloadBytes);
              if (releaseSmall) {
                const smallPayloads = new Map<string, Uint8Array>();
                let allSliced = true;
                for (const [marker, byteLength] of smallLifted.items) {
                  const sliced = smallLifted.slice(marker, 0, byteLength);
                  if (!sliced) {
                    allSliced = false;
                    break;
                  }
                  smallPayloads.set(marker, sliced);
                }
                if (allSliced) {
                  relayBody = {
                    ...relayBodyFromBytes(liftedText),
                    inlineData: inlineDataSourceFromPayloads(smallPayloads),
                  };
                  summarized = undefined;
                  if (isDeltaWithPrev) {
                    preparsedDeltaJson = parsedJson;
                  } else {
                    releasePinnedImages = releaseSmall;
                    pinnedPayloads = smallPayloads;
                    if (mayHaveContinuation) preparsedDeltaJson = parsedJson;
                  }
                } else {
                  releaseSmall();
                }
              }
            }
          }
        }
      }
    } else if (args.summary) {
      mayHaveContinuation = args.summary.hasContinuationField === true;
    } else {
      mayHaveContinuation = (await summarizeRequest()).hasContinuationField === true;
    }
    if (mayHaveContinuation) {
      let deltaJson: Record<string, unknown> | null = preparsedDeltaJson;
      if (!deltaJson) {
        try {
          const parsed = await timing.measure("bodyParseMs", () => parseRelayBody(relayBody, request.signal));
          try {
            deltaJson = parsed.json;
          } finally {
            parsed.lease.release();
          }
        } catch (error) {
          if (isGatewayError(error)) throw error;
          deltaJson = null;
        }
      }
      if (deltaJson) {
        const hasConversation = deltaJson.conversation !== undefined && deltaJson.conversation !== null;
        const prevId =
          typeof deltaJson.previous_response_id === "string" && deltaJson.previous_response_id.length > 0
            ? deltaJson.previous_response_id
            : null;
        if (hasConversation) {
          return jsonResponse(
            400,
            {
              error: {
                message: "The conversation parameter is not supported; resend full input.",
                type: "invalid_request_error",
                param: "conversation",
                code: "conversation_not_supported",
              },
            },
            traceId,
          );
        }
        if (prevId !== null) {
          const prevNotFound = () =>
            jsonResponse(
              400,
              {
                error: {
                  message: "Previous response was not found; resend full input.",
                  type: "invalid_request_error",
                  param: "previous_response_id",
                  code: "previous_response_not_found",
                },
              },
              traceId,
            );
          const snapshot =
            args.continuation && Array.isArray(deltaJson.input) && deltaJson.input.length > 0
              ? args.continuation.get(claims.sub, claims.gen, prevId, deps.now())
              : null;
          if (!snapshot) return prevNotFound();

          const deltaHasInlineData = (relayBody.inlineData?.items.length ?? 0) > 0;
          const deltaMarkerSafe = deltaHasInlineData
            ? relayBody.inlineData?.markerFree === true
            : !holdsMarkerPrefix(deltaJson);
          if (!deltaMarkerSafe) return prevNotFound();

          // Enforce MAX_CONTINUATION_ENTRY_BYTES BEFORE reading any delta picture bytes.
          const snapshotTextBytes = snapshot.baseSettingsBytes.byteLength + snapshot.itemsBytes.byteLength;
          let snapshotPayloadBytes = 0;
          for (const bytes of snapshot.inlinePayloads.values()) snapshotPayloadBytes += bytes.byteLength;
          const deltaTextBytes = relayBody.byteLength ?? 0;
          const deltaItems = relayBody.inlineData?.items ?? [];
          let deltaNewPayloadBytes = 0;
          const seenDeltaMarkers = new Set<string>();
          for (const [marker, byteLength] of deltaItems) {
            if (!Number.isSafeInteger(byteLength) || byteLength <= 0) return prevNotFound();
            if (snapshot.inlinePayloads.has(marker) || seenDeltaMarkers.has(marker)) continue;
            seenDeltaMarkers.add(marker);
            deltaNewPayloadBytes += byteLength;
          }
          if (snapshotTextBytes + snapshotPayloadBytes + deltaTextBytes + deltaNewPayloadBytes > MAX_CONTINUATION_ENTRY_BYTES) {
            return prevNotFound();
          }

          // Reserve isolate-wide in-flight image budget BEFORE reading delta pictures.
          const releaseMerged = acquirePinnedInflightImageBytes(snapshotPayloadBytes + deltaNewPayloadBytes);
          if (!releaseMerged) return prevNotFound();
          releasePinnedImages = releaseMerged;

          const mergedPayloads = new Map<string, Uint8Array>(snapshot.inlinePayloads);
          if (deltaHasInlineData && relayBody.inlineData && deltaNewPayloadBytes > 0) {
            const deltaSignal = AbortSignal.any([request.signal, AbortSignal.timeout(10_000)]);
            const deltaPayloads = await readInlineDataPayloads(relayBody.inlineData, {
              skipMarkers: new Set(snapshot.inlinePayloads.keys()),
              maxBytes: deltaNewPayloadBytes,
              signal: deltaSignal,
            });
            relayInput?.check();
            if (!deltaPayloads) return prevNotFound();
            for (const [marker, bytes] of deltaPayloads) {
              mergedPayloads.set(marker, bytes);
            }
          }

          const expanded = expandContinuationDelta(snapshot, deltaJson);
          let mergedPayloadBytes = 0;
          for (const bytes of mergedPayloads.values()) mergedPayloadBytes += bytes.byteLength;
          if (expanded.byteLength + mergedPayloadBytes > MAX_CONTINUATION_ENTRY_BYTES) {
            return prevNotFound();
          }

          continued = true;
          pinnedPayloads = mergedPayloads;
          relayBody = {
            ...relayBodyFromBytes(expanded),
            ...(mergedPayloads.size > 0 ? { inlineData: inlineDataSourceFromPayloads(mergedPayloads) } : {}),
          };
          hop2Bytes = expanded.byteLength + mergedPayloadBytes;
          uploadBytes = hop2Bytes;
          summarized = undefined;
        }
      }
    }
  }
  // Inline data lifted out of the body, and stored images loaded here, go into each request as a stream.
  // A body the Worker didn't summarize (a small one) is summarized here, from the body itself, and that
  // summary says whether markers are safe for the images loaded here.
  const totalBodyPlusInlineBytes =
    (relayBody.byteLength ?? 0) +
    (relayBody.inlineData?.items ?? []).reduce((sum, [, n]) => sum + n, 0);
  let inlineDataTee: ReturnType<typeof teeInlineDataSource> | null = null;
  if (
    protocol === "openai-responses" &&
    args.continuation &&
    !continued &&
    pinnedPayloads === null &&
    relayBody.inlineData?.markerFree === true &&
    relayBody.inlineData.items.length > 0 &&
    totalBodyPlusInlineBytes <= MAX_CONTINUATION_ENTRY_BYTES
  ) {
    imageCapture = createInflightImageCapture(relayBody.inlineData.items);
    inlineDataTee = teeInlineDataSource(relayBody.inlineData, imageCapture);
  }
  const inlineData = new InlineDataTable(
    inlineDataTee ? inlineDataTee.source : relayBody.inlineData,
    continued || !args.summary ? async () => (await summarizeRequest()).markerPrefixInText === false : undefined,
  );
  const registerInlineData = (key: string, base64: string): Promise<string | null> => inlineData.add(key, base64);
  const predictedRevision = request.headers.get(GATEWAY_MODEL_REVISION_HEADER);
  if (predictedRevision !== null) {
    const predicted = await summarizeRequest();
    const agentType = agentTypeFrom(request);
    if (!agentType)
      throw new GatewayError(
        400,
        "bad_request",
        "The x-stella-agent-type header is required.",
      );
    assertAgentTypeAllowed(claims, agentType);
    const requestedModel =
      protocol === "google-generative-ai"
        ? (requestedModelFromGooglePath(pathname) ?? undefined)
        : typeof predicted.model === "string"
          ? predicted.model
          : undefined;
    const route = resolveManagedRoute({ claims, agentType, requestedModel });
    const resolution = managedModelDescriptor(route);
    if (
      predictedRevision !== (await gatewayModelResolutionRevision(resolution))
    ) {
      throw new GatewayError(
        409,
        "model_revision_mismatch",
        "The model configuration changed. Rebuild the request with the current descriptor.",
        {
          headers: {
            "x-should-retry": "false",
            [GATEWAY_MODEL_RESOLUTION_HEADER]: encodeURIComponent(
              JSON.stringify(resolution),
            ),
          },
        },
      );
    }
  }
  const enforcementResult = await enforcementWork;
  if (!enforcementResult.ok) throw enforcementResult.error;
  const enforcement = enforcementResult.value;
  if (enforcement.suspended) {
    throw new GatewayError(
      403,
      "owner_suspended",
      "This account is suspended from model access.",
    );
  }

  const limitsAudience = limitsAudienceFor(claims.audience);
  const networkClass = await classifyNetwork(request, env.ASN_POLICY);
  const networkCapShare =
    limitsAudience === "free" &&
    GATEWAY_NETWORK_POLICY.freeChallenged.some(
      (challenged) => challenged === networkClass,
    )
      ? 0.5
      : 1;
  let ipHash: string | undefined;
  if (limitsAudience === "free") {
    ipHash = await ipHashFrom(request);
  }
  if (ipHash && limitsAudience === "free") {
    const networkGateId = env.NETWORK_GATE.idFromName(ipHash);
    const admission = await callStartedObject("NetworkGate", async (): Promise<NetworkAdmission> =>
      await env.NETWORK_GATE.get(networkGateId).admitRelay({
        audience: claims.audience,
        capShare: networkCapShare,
      }),
    );
    if (!admission.ok) {
      throw new GatewayError(
        429,
        "rate_limited",
        "Too many model requests from this network.",
        quotaErrorOptions({
          scope: "network",
          now: deps.now(),
          resetAt: admission.resetAt,
        }),
      );
    }
  }

  const ownerGate =
    args.ownerAccounting ??
    env.OWNER_RELAY_GATE.get(env.OWNER_RELAY_GATE.idFromName(claims.sub));
  const uncapped = isUncappedAccount(env, claims.sub);
  const accounting = probe
    ? null
    : relayAccounting(env, claims, ownerGate, {
        audience: claims.audience,
        throttled: enforcement.throttled,
        uncapped,
      });
  let ownerAdmissionHeld = false;
  if (accounting?.authority !== "owner") {
    const ownerAdmission = await timing.measure("ownerAdmissionMs", () =>
      ownerGate.admitRelay({
        audience: claims.audience,
        requestId,
        throttled: enforcement.throttled,
        uncapped,
      }),
    );
    if (!ownerAdmission.ok) {
      throw new GatewayError(
        429,
        ownerAdmission.refused,
        ownerAdmission.refused === "concurrency_limit"
          ? "This account has too many model requests in flight."
          : "This account is sending model requests too quickly.",
        quotaErrorOptions({
          scope: "owner",
          now: deps.now(),
          resetAt: ownerAdmission.resetAt,
        }),
      );
    }
    ownerAdmissionHeld = !ownerAdmission.duplicate;
  }

  let tierHold: TierHold | null = null;
  let tierActualMicroCents: number | null = null;
  let providerDispatched = false;
  let held: HeldReservation | null = null;
  let heldSettled = false;
  let terminalSettlement: RelaySettlement | null = null;
  let firstUpstreamByte = false;
  let releaseShapings = (): void => undefined;
  let releaseEdgeCalls = (): void => undefined;

  try {
    const agentType = agentTypeFrom(request);
    if (!agentType) {
      throw new GatewayError(
        400,
        "bad_request",
        "The x-stella-agent-type header is required.",
      );
    }
    assertAgentTypeAllowed(claims, agentType);

    const summary = await summarizeRequest();
    if (summary.stream) {
      throw new GatewayError(
        400,
        "stream_unsupported",
        "The managed lane is request/response; send stream: false and receive the complete object.",
      );
    }

    let requestedModel =
      typeof summary.model === "string" ? summary.model : undefined;
    if (protocol === "google-generative-ai") {
      const pathModel = requestedModelFromGooglePath(pathname);
      if (pathModel) requestedModel = pathModel;
    }

    const bindingError = validateManagedCloudBinding({
      execution: claims.turn?.execution,
      viaTurnToken: claims.kind === "turn",
      requestedModel,
    });
    if (bindingError) {
      throw new GatewayError(
        bindingError.status,
        bindingError.status === 403 ? "execution_mismatch" : "bad_request",
        bindingError.message,
      );
    }

    let route = resolveManagedRoute({ claims, agentType, requestedModel });
    const lighter = probe ? null : lighterManagedRoute(route, claims);
    const key = summary.conversationKey;
    const ownerRelayGate = () => env.OWNER_RELAY_GATE.get(env.OWNER_RELAY_GATE.idFromName(claims.sub));
    const cachedInputKey = key !== null && !probe ? `${claims.gen}:${key}` : null;
    if (lighter && key !== null) {
      const gate = env.OWNER_RELAY_GATE.get(env.OWNER_RELAY_GATE.idFromName(claims.sub));
      const now = deps.now();
      if (claims.lighterUntil !== undefined && claims.lighterUntil > now) {
        const model = await timing.measure("conversationModelMs", () =>
          gate.conversationModel({ key, lighterUntil: claims.lighterUntil, now }),
        );
        if (model === "lighter") route = lighter;
      } else {
        deps.waitUntil(gate.conversationModel({ key, now }).then(() => undefined, () => undefined));
      }
    }
    const metaHeld = args.metaHeld ?? isHeldFromMetaModels(env, claims.sub);
    if (metaHeld) route = withoutMetaModel(route);
    if (!PROTOCOLS_BY_PROVIDER[route.provider].includes(protocol)) {
      throw new GatewayError(
        400,
        "bad_request",
        `Model "${route.requestedModel}" speaks ${route.protocol}; this relay path carries ${protocol}.`,
      );
    }
    const configResult = await configWork;
    if (!configResult.ok) throw configResult.error;
    const config = await gatewayConfigPricing(
      configResult.value,
      route.resolvedModel,
      billingGatewayConfig(env),
      deps.now,
      args.configStorage,
    );
    const price = config.priceFor(route.resolvedModel);
    if (!price) {
      throw new GatewayError(
        500,
        "internal",
        `Model "${route.resolvedModel}" has no price.`,
      );
    }
    const modelCeiling = route.config.maxOutputTokens;
    const stellaPicked = isStellaPickedModel(route.requestedModel);
    const capRequestJson = (requestJson: Record<string, unknown>): Record<string, unknown> =>
      clampOutputTokens({
        requestJson: stellaPicked && modelCeiling !== undefined ? withoutOutputCaps(requestJson) : requestJson,
        protocol,
        audience: claims.audience,
        modelCeiling,
      });
    const estimate = { inputTokens: summary.inputTokens };
    const maxOutputTokens =
      declaredMaxOutputTokens(capRequestJson(summary.topLevel)) ?? ASSUMED_MAX_OUTPUT_TOKENS;
    const inputEstimateMicroCents = computeUsageCostMicroCents({
      model: route.resolvedModel,
      tokens: billableTokens({ inputTokens: estimate.inputTokens, outputTokens: 0 }),
      price,
    });
    // No provider bills reasoning below the output rate.
    const outputMicroCentsPerToken =
      computeUsageCostMicroCents({
        model: route.resolvedModel,
        tokens: billableTokens({
          inputTokens: 0,
          outputTokens: 1_000_000,
          reasoningTokens: 1_000_000,
        }),
        price,
      }) / 1_000_000;
    const costWithOutput = (outputTokens: number): number =>
      Math.ceil(inputEstimateMicroCents + outputTokens * outputMicroCentsPerToken);
    const maxCostMicroCents = costWithOutput(maxOutputTokens);
    const catalogEffort = stellaPicked
      ? parseReasoningEffortLevel(getManagedReasoningEffort(route.config))
      : undefined;
    const usableReplyOutputTokens = Math.max(
      USABLE_REPLY_OUTPUT_TOKENS,
      catalogEffort
        ? (MANAGED_MODEL_EFFORT_MIN_OUTPUT_TOKENS[route.resolvedModel] ?? REASONING_EFFORT_MIN_OUTPUT_TOKENS)[catalogEffort]
        : 0,
    );
    // $0 is a real price (a provider's free promo window); only negative or non-finite costs are broken config.
    if (!(Number.isFinite(maxCostMicroCents) && maxCostMicroCents >= 0)) {
      throw new GatewayError(
        500,
        "internal",
        `Model "${route.resolvedModel}" has an invalid price.`,
      );
    }

    const testControls = await upstreamTestControls(request, env, claims.sub);
    // A cloud turn reaches the gateway from our own cloud, whose country isn't the person's.
    const cloudTurn = claims.kind === "turn";
    const callerCountry = cloudTurn ? null : (testControls?.country ?? args.callerCountry ?? null);
    // Where the receiving Worker runs: the caller's for a desktop call, our cloud's for a cloud turn.
    const callerColo = testControls?.colo ?? args.callerColo ?? null;
    // A host that refuses the gate for where it is gets one try from the caller's own edge, only when the
    // caller's country is on that host's published list (HOST_SERVED_COUNTRIES): it undoes where our gate
    // happens to run, never a block on where the person is.
    const edgeFetch = cloudTurn ? undefined : args.edgeFetch;
    const edgeServes = (upstream: ManagedUpstream): boolean =>
      edgeFetch !== undefined &&
      upstream.route.resolvedModel === route.resolvedModel &&
      hostServesCountry(upstream.provider, callerCountry) &&
      hostReachableFromColo(upstream.provider, callerColo);
    const viaEdge = new Set<ManagedUpstream>();
    const edgeTried = new Set<string>();
    const edgeCalls: EdgeUpstreamCall[] = [];
    // The Worker's request handles go as soon as the call ends, never left for collection.
    releaseEdgeCalls = () => {
      const dispose = (Symbol as { dispose?: symbol }).dispose;
      for (const call of edgeCalls.splice(0)) {
        const release = dispose ? (call as unknown as Record<symbol, unknown>)[dispose] : undefined;
        if (typeof release !== "function") continue;
        try {
          (release as () => void).call(call);
        } catch {
          // Already gone with the call.
        }
      }
    };
    const everyHost = managedUpstreams({ route, protocol, env, testControls });
    const candidates = metaHeld ? everyHost.filter((upstream) => !isMetaModel(upstream.route.resolvedModel)) : everyHost;
    if (metaHeld) console.log(`[model-gateway] trace=${traceId} meta_hold=1 hosts=${candidates.map(upstreamLabel).join(",")}`);
    const regionLimited = args.regionLimits?.limited(deps.now());
    // A host held after refusing this gate by region goes straight to the edge for a caller it serves.
    // Not one that refused the Worker too: that one waits at the back of the line for the hold.
    const heldToEdge = candidates.filter(
      (upstream) =>
        (regionLimited?.get(upstreamLabel(upstream)) ?? 0) > deps.now() &&
        (regionLimited?.get(WORKER_HOLD_PREFIX + upstreamLabel(upstream)) ?? 0) <= deps.now() &&
        edgeServes(upstream),
    );
    for (const upstream of heldToEdge) {
      viaEdge.add(upstream);
      edgeTried.add(upstreamLabel(upstream));
    }
    const ordered = demoteRefusingHosts(
      claims.sub,
      withoutResoldMetaModel(candidates, callerCountry),
      deps.now(),
      withResoldRegionLimits(
        candidates,
        regionLimited && heldToEdge.length > 0
          ? new Map([...regionLimited].filter(([label]) => !heldToEdge.some((upstream) => upstreamLabel(upstream) === label)))
          : regionLimited,
      ),
    );
    if (ordered.demoted.length > 0) {
      console.warn(
        `[model-gateway] trace=${traceId} demoted=${ordered.demoted
          .map(({ upstream, host }) =>
            host.detail === "region"
              ? `${upstreamLabel(upstream)}(region-limited)`
              : `${upstreamLabel(upstream)}(refused ${host.refusals}x status=${host.status})`,
          )
          .join(",")} until=${new Date(Math.min(...ordered.demoted.map(({ host }) => host.until))).toISOString()}`,
      );
    }
    // A test account's injected faults count toward its own stall status only, never everyone's.
    const stallScope = testControls && testControls.fail.size > 0 ? `test:${claims.sub}` : null;
    const unstalled = skipStallingHosts(
      route.resolvedModel,
      ordered.upstreams,
      (model) => stallingHosts(env, deps.waitUntil, model, stallScope, deps.now()),
      deps.now(),
      stallShares(route.resolvedModel, stallScope),
    );
    const cooling = unstalled.upstreams.filter((upstream) => (quotaCooling.get(upstreamLabel(upstream)) ?? 0) > deps.now());
    const upstreams =
      cooling.length > 0 && cooling.length < unstalled.upstreams.length
        ? [...unstalled.upstreams.filter((upstream) => !cooling.includes(upstream)), ...cooling]
        : unstalled.upstreams;
    if (cooling.length > 0) {
      console.log(`[model-gateway] trace=${traceId} quota_cooling=${cooling.map(upstreamLabel).join(",")}`);
    }
    if (unstalled.skipped.length > 0) {
      console.warn(
        `[model-gateway] trace=${traceId} stalling=${unstalled.skipped
          .map(({ upstream, until }) => `${upstreamLabel(upstream)}(until ${new Date(until).toISOString()})`)
          .join(",")}`,
      );
    }
    const upstreamSecrets = upstreams.map((upstream) => upstream.apiKey);
    if (upstreams.length === 0) {
      if (ownerModeEnabled(env)) {
        throw new GatewayError(
          403,
          "model_forbidden",
          "Stella's own models aren't set up on this server. Use your Claude or ChatGPT account, or add an OpenRouter key to the server.",
          { retryable: false },
        );
      }
      throw new GatewayError(503, "internal", "The model provider is not configured.", { retryable: false });
    }

    let capabilityHardLimitMicroCents: number | null = null;
    let heldMicroCents = maxCostMicroCents;
    let attemptNumber = 1;
    if (accounting) {
      const reservation = await timing.measure(
        accounting.authority === "owner"
          ? "ownerReservationMs"
          : "ledgerReservationMs",
        () =>
          accounting.reserve({
            jti: claims.jti,
            budgetMicroCents: claims.budgetMicroCents,
            maxRequests: claims.maxRequests,
            expiresAt: claims.exp * 1000,
            requestId,
            estimatedMicroCents: maxCostMicroCents,
            minimumMicroCents: costWithOutput(
              Math.min(maxOutputTokens, MIN_AFFORDABLE_OUTPUT_TOKENS),
            ),
            usableMicroCents: costWithOutput(Math.min(maxOutputTokens, usableReplyOutputTokens)),
            ...(accounting.authority === "owner" && args.ownerAccounting && args.ownerInstanceId
              ? { instance: args.ownerInstanceId }
              : {}),
          }),
      );
      switch (reservation.kind) {
        case "refused":
          throw new GatewayError(
            429,
            reservation.refused,
            reservation.refused === "concurrency_limit"
              ? "This account has too many model requests in flight."
              : "This account is sending model requests too quickly.",
            quotaErrorOptions({
              scope: "owner",
              now: deps.now(),
              resetAt: reservation.resetAt,
            }),
          );
        case "replay":
          return new Response(reservation.body, {
            status: reservation.status,
            headers: {
              "cache-control": "no-store",
              "content-type": "application/json; charset=utf-8",
              [GATEWAY_TRACE_HEADER]: traceId,
              [GATEWAY_REPLAY_HEADER]: "1",
            },
          });
        case "in_flight":
          throw new GatewayError(
            409,
            "bad_request",
            `Request "${requestId}" is still in flight; retry after it completes.`,
            reservation.live ? { retryable: true, headers: { [GATEWAY_CALL_ALIVE_HEADER]: "1" } } : { retryable: true },
          );
        case "budget_exhausted": {
          const options = quotaErrorOptions({ scope: "capability", now: deps.now() });
          const alone = reservation.othersHeldMicroCents === 0;
          throw new GatewayError(
            402,
            "budget_exhausted",
            alone
              ? "This conversation needs more of your allowance at once than this session was given. Stella asks for a larger share; if your allowance can't cover it, start a new conversation or wait for your limit to reset."
              : "This account has too many model requests in flight for what this capability has left. Wait a moment and try again.",
            {
              ...options,
              quota: {
                ...options.quota,
                ...(reservation.requiredMicroCents !== undefined
                  ? { requiredMicroCents: reservation.requiredMicroCents }
                  : {}),
              },
            },
          );
        }
        case "request_limit":
          throw new GatewayError(
            429,
            "request_limit",
            `This capability's request limit (${reservation.maxRequests}) has been reached.`,
            quotaErrorOptions({ scope: "capability", now: deps.now() }),
          );
        case "closed":
          throw new GatewayError(
            429,
            "request_limit",
            "This capability was replaced and takes no new requests.",
            quotaErrorOptions({ scope: "capability", now: deps.now() }),
          );
        case "reserved":
          held = reservation.held;
          heldMicroCents = reservation.held.heldMicroCents;
          attemptNumber = reservation.held.attemptNumber;
          capabilityHardLimitMicroCents =
            reservation.held.remainingMicroCents === null
              ? null
              : heldMicroCents + reservation.held.remainingMicroCents;
          break;
      }
    }
    const affordableOutputTokens =
      heldMicroCents < maxCostMicroCents
        ? Math.max(
            1,
            Math.floor(
              (heldMicroCents - inputEstimateMicroCents) / outputMicroCentsPerToken,
            ),
          )
        : null;
    // Built again for each host it is shaped for, from a fresh parse: nothing here outlives one shaping.
    // What a host said it can't read in this request (unreadable-input.ts), and how many parts were left out for it.
    const repairs = new Map<ManagedUpstream, Map<UnreadableKind, number>>();
    const requestJsonFor = async (
      upstream: ManagedUpstream,
      requestJson: Record<string, unknown>,
    ): Promise<Record<string, unknown>> => {
      const { provider } = upstream;
      const repair = repairs.get(upstream);
      const readable = withReadableReasoning(
        requestJson,
        { provider, model: toProviderNativeModel(upstream.route.resolvedModel, provider) },
        repair?.has("reasoning") === true,
      );
      if (repair?.has("reasoning")) repair.set("reasoning", readable.dropped);
      else if (readable.dropped > 0 && provider === "openrouter") {
        console.log(`[model-gateway] trace=${traceId} upstream=${upstreamLabel(upstream)} unreadable_reasoning_dropped=${readable.dropped}`);
      }
      let shaped = capRequestJson(readable.json);
      if (hasConversationImageRef(shaped)) {
        const images = await resolveConversationImageRefs(shaped, {
          bucket: env.CONVERSATION_IMAGES,
          ownerId: claims.sub,
          register: registerInlineData,
        });
        console.log(
          `[model-gateway] trace=${traceId} conversation_image_refs resolved=${images.resolved} missing=${images.missing}`,
        );
        shaped = images.json;
      }
      const linkedPicturesOut = (json: Record<string, unknown>): Record<string, unknown> => {
        if (!repair?.has("pictures")) return json;
        const noted = withoutLinkedPictures(json);
        repair.set("pictures", noted.replaced);
        return noted.json;
      };
      // Google's and Meta's hosts of a Meta model fetch a picture only where the site's robots.txt allows it,
      // which our storage never does, so they get our stored pictures as data on OpenRouter too.
      const fetchesStored =
        providerFetchesImageUrls(provider) &&
        !(provider === "openrouter" && upstream.route.resolvedModel.startsWith("meta/")) &&
        !repair?.has("pictures");
      if (fetchesStored || !hasStoredImageRef(shaped, env.STELLA_BACKEND_URL)) {
        return linkedPicturesOut(shaped);
      }
      const images = await inlineStoredImages(shaped, {
        fetch: deps.fetch,
        backendOrigin: env.STELLA_BACKEND_URL,
        register: registerInlineData,
      });
      if (images.inlined > 0 || images.failed > 0) {
        console.log(
          `[model-gateway] trace=${traceId} provider=${provider} stored_images_inlined=${images.inlined} failed=${images.failed}`,
        );
      }
      return linkedPicturesOut(images.json);
    };
    const sentEfforts = new Map<ManagedUpstream, string>();
    let stablePrefix: Promise<Record<string, unknown>> | undefined;
    const stablePrefixFor = async (body: Record<string, unknown>): Promise<Record<string, unknown>> => {
      const gate = env.OWNER_RELAY_GATE.get(env.OWNER_RELAY_GATE.idFromName(claims.sub));
      try {
        return await timing.measure("effortTrailMs", () =>
          keepPrefixStable({
            body,
            agentType,
            conversationId: claims.turn?.conversationId,
            read: (key) => gate.effortTrail({ key, now: deps.now() }),
            write: (key, trail) => gate.keepEffortTrail({ key, trail, now: deps.now() }),
          }),
        );
      } catch (error) {
        console.warn(
          `[model-gateway] trace=${traceId} stable_prefix_failed=${JSON.stringify(error instanceof Error ? error.message : String(error))}`,
        );
        return {};
      }
    };
    const shapeFor = async (
      upstream: ManagedUpstream,
      requestJson: Record<string, unknown>,
    ): Promise<ShapedUpstreamRequest> => {
      const shapedRequest = shapeUpstreamRequest({
        request,
        protocol,
        route: {
          ...upstream.route,
          provider: upstream.provider,
          upstreamModel: toProviderNativeModel(upstream.route.resolvedModel, upstream.provider),
        },
        requestJson: await requestJsonFor(upstream, requestJson),
        // Vertex's "key" is a service account JSON: it signs in at send time and never rides a header.
        apiKey: upstream.provider === "vertex" ? "" : upstream.apiKey,
        ownerMode: ownerModeEnabled(env),
        audience: claims.audience,
        ...(affordableOutputTokens !== null
          ? {
              outputCeiling: Math.min(
                upstream.route.config.maxOutputTokens ?? Number.POSITIVE_INFINITY,
                affordableOutputTokens,
              ),
            }
          : {}),
      });
      sentEfforts.set(upstream, shapedRequest.reasoningEffort);
      const stellaPicked = isStellaPickedModel(route.requestedModel);
      const stripForeignReasoning =
        protocol === "openai-responses" &&
        (upstream.provider !== "meta" || upstream.route.resolvedModel !== route.resolvedModel);
      if (protocol !== "openai-completions" && protocol !== "openai-responses") return shapedRequest;
      if (upstream.provider === "meta") {
        return {
          ...shapedRequest,
          body: await shapeForMetaDirect(shapedRequest.body, {
            forceSharedCacheKey: stellaPicked,
            stripForeignReasoning,
          }),
        };
      }
      if (upstream.provider === "vertex") {
        const metaShaped = await shapeForMetaDirect(shapedRequest.body, {
          forceSharedCacheKey: stellaPicked,
          stripForeignReasoning: true,
        });
        const vertexModel = toProviderNativeModel(upstream.route.resolvedModel, "vertex");
        return {
          ...shapedRequest,
          url: vertexResponsesUrl(getManagedGatewayConfig("vertex").baseURL, upstream.apiKey),
          headers: new Headers({ "content-type": "application/json", accept: "text/event-stream" }),
          body:
            protocol === "openai-responses"
              ? responsesBodyToVertexResponses(metaShaped, vertexModel)
              : chatBodyToVertexResponses(metaShaped, vertexModel),
        };
      }
      if (upstream.provider === "openrouter" && upstream.route.resolvedModel.startsWith("meta/")) {
        return {
          ...shapedRequest,
          body: await shapeForOpenRouterMeta(shapedRequest.body, {
            forceSharedCacheKey: stellaPicked,
            stripForeignReasoning,
          }),
        };
      }
      if (protocol === "openai-responses" && stripForeignReasoning) {
        const body = JSON.parse(shapedRequest.body) as Record<string, unknown>;
        delete body.include;
        if (body.input !== undefined) {
          body.input = sanitizeResponsesInputForUpstream(body.input, { keepEncryptedReasoning: false });
        }
        return { ...shapedRequest, body: JSON.stringify(body) };
      }
      if (protocol === "openai-completions" && upstream.provider === "openrouter" && upstream.route.resolvedModel === GPT_6_1_TERRA_MODEL) {
        const body = JSON.parse(shapedRequest.body) as Record<string, unknown>;
        stablePrefix ??= stablePrefixFor(body);
        return { ...shapedRequest, body: JSON.stringify({ ...body, ...(await stablePrefix) }) };
      }
      return shapedRequest;
    };
    let served = upstreams[0]!;
    let fellBackFrom: string | undefined;
    let capturedContinuationBase: { baseSettingsBytes: Uint8Array; inputBytes: Uint8Array } | null | undefined;
    type Shaping = { shaped: ShapedUpstreamRequest; release: () => void };
    const shapings = new Map<ManagedUpstream, Promise<Shaping>>();
    // Parses the body again for each host: the parsed copy and shaped string live only until the
    // request to the host is built (see relay-body.ts).
    const shapeOnce = async (upstream: ManagedUpstream): Promise<Shaping> => {
      relayInput?.check();
      const { json, lease } = await timing.measure("bodyParseMs", () => parseRelayBody(relayBody, request.signal));
      if (lease.waitedMs >= 250) {
        const budget = parseBudgetState();
        console.warn(
          JSON.stringify({ event: "gateway_parse_budget_wait", traceId, waitedMs: lease.waitedMs, bodyBytes: relayBody.byteLength, inUseBytes: budget.inUseBytes, waiting: budget.waiting }),
        );
      }
      if (
        protocol === "openai-responses" &&
        args.continuation &&
        capturedContinuationBase === undefined
      ) {
        const totalInlineBytes = (relayBody.inlineData?.items ?? []).reduce((sum, [, n]) => sum + n, 0);
        const totalBodyBytes = (relayBody.byteLength ?? 0) + totalInlineBytes;
        const markerSafe =
          (relayBody.inlineData?.items.length ?? 0) > 0
            ? relayBody.inlineData?.markerFree === true
            : !holdsMarkerPrefix(json);
        capturedContinuationBase =
          totalBodyBytes <= MAX_CONTINUATION_ENTRY_BYTES && markerSafe
            ? encodeContinuationRequestBase(json)
            : null;
      }
      try {
        return { shaped: await shapeFor(upstream, json), release: lease.release };
      } catch (error) {
        lease.release();
        throw error;
      }
    };
    const peekShaped = (upstream: ManagedUpstream): Promise<Shaping> => {
      let shaping = shapings.get(upstream);
      if (!shaping) {
        shaping = shapeOnce(upstream);
        shapings.set(upstream, shaping);
      }
      return shaping;
    };
    /** The request for `upstream`, built from its shaping, which is let go here: a retry or a later hedge shapes it again. */
    const outgoingParts = async (
      candidate: ManagedUpstream,
      signal: AbortSignal,
    ): Promise<{ url: string; headers: Headers; body: ReadableStream<Uint8Array> | string; length: number | null }> => {
      const shaping = peekShaped(candidate);
      shapings.delete(candidate);
      const { shaped, release } = await shaping;
      try {
        const headers = new Headers(shaped.headers);
        if (candidate.provider === "vertex") {
          headers.set("authorization", `Bearer ${await vertexAccessToken(candidate.apiKey, deps.fetch, deps.now(), signal)}`);
        }
        relayInput?.check();
        return { url: shaped.url, headers, ...inlineData.bodyWithLength(shaped.body) };
      } finally {
        release();
      }
    };
    const outgoingRequest = async (candidate: ManagedUpstream, signal: AbortSignal): Promise<Request> => {
      const { url, headers, body } = await outgoingParts(candidate, signal);
      return new Request(url, { method: "POST", headers, body, signal });
    };
    /**
     * Sends from the gate, or for a host this caller gets from its own edge (`viaEdge`), from the receiving
     * Worker: same request, same waits; the attempt's end (a Stop, a lost hedge, a give-up) cancels it there.
     */
    const sendOut = async (candidate: ManagedUpstream, signal: AbortSignal): Promise<Response> => {
      if (!edgeFetch || !viaEdge.has(candidate)) {
        const outgoing = await outgoingRequest(candidate, signal);
        relayInput?.check();
        return await deps.fetch(outgoing);
      }
      const parts = await outgoingParts(candidate, signal);
      signal.throwIfAborted();
      relayInput?.check();
      const call = await edgeFetch({
        url: parts.url,
        method: "POST",
        headers: [...parts.headers.entries()],
        body: parts.body,
        length: parts.length,
      });
      edgeCalls.push(call);
      const cancel = (): void => {
        void Promise.resolve()
          .then(() => call.cancel())
          .catch(() => undefined);
      };
      if (signal.aborted) cancel();
      else signal.addEventListener("abort", cancel, { once: true });
      return await new Promise<Response>((resolve, reject) => {
        const onAbort = (): void => reject(signal.reason);
        if (signal.aborted) onAbort();
        else signal.addEventListener("abort", onAbort, { once: true });
        call.response().then(
          (response) => {
            signal.removeEventListener("abort", onAbort);
            resolve(response);
          },
          (error: unknown) => {
            signal.removeEventListener("abort", onAbort);
            reject(error);
          },
        );
      });
    };
    const dropShaping = (candidate: ManagedUpstream): void => {
      const shaping = shapings.get(candidate);
      if (!shaping) return;
      shapings.delete(candidate);
      void shaping.then((done) => done.release(), () => undefined);
    };
    releaseShapings = () => {
      for (const shaping of shapings.values()) void shaping.then((done) => done.release(), () => undefined);
      shapings.clear();
    };
    const firstShaping = peekShaped(served);
    // The summary's read served the first host's shaping too; hedges and fallbacks read the body anew.
    void firstShaping.finally(() => relayBody.forget()).catch(() => undefined);
    const upstreamMaxOutputTokens = (await firstShaping).shaped.maxOutputTokens;

    const tierCeiling = config.tierCeilings.get(limitsAudience);
    if (
      !probe &&
      claims.budgetMicroCents !== GATEWAY_BUDGET_UNLIMITED &&
      tierCeiling &&
      (tierCeiling.hourlyMicroCents >= 0 || tierCeiling.dailyMicroCents >= 0)
    ) {
      tierHold = { audience: limitsAudience, holdId: crypto.randomUUID(), reserved: false };
      try {
        await reserveTierBudget({
          ownerGate,
          hold: tierHold,
          timing,
          now: deps.now,
          ceiling: tierCeiling,
          estimateMicroCents: heldMicroCents,
        });
      } catch (error) {
        if (isGatewayError(error)) tierHold = null;
        throw error;
      }
    }

    const tariffVersion = `models@${new Date(config.snapshot.updatedAt).toISOString()}`;
    /** Hosts of the asked model that refused this call by region, for the line saying how the call ended. */
    const regionRefusedBy: string[] = [];
    /** Own-model hosts that refused this call from the gate for where it is; a Worker try may follow. */
    const gateLocationRefused = new Set<string>();
    /**
     * Holds hosts for REGION_LIMIT_HOLD_MS (`held`: what the hold is for) and logs it: country and data
     * centres only, no address, city or owner.
     */
    const holdForRegion = (
      hosts: string[],
      refusedBy: string,
      held: "region" | "worker_served" | "worker_refused",
    ): void => {
      const until = deps.now() + REGION_LIMIT_HOLD_MS;
      args.regionLimits?.note(
        held === "worker_refused" ? [...hosts, ...hosts.map((host) => WORKER_HOLD_PREFIX + host)] : hosts,
        until,
      );
      const line = {
        event: "managed_region_limited",
        traceId,
        model: route.resolvedModel,
        hosts,
        until: new Date(until).toISOString(),
        refusedBy,
        ...(held === "region" ? {} : { held }),
        callerCountry,
        callerColo,
        ...(cloudTurn ? { cloudTurn } : {}),
      };
      deps.waitUntil(gateColoOf(deps.fetch).then((gateColo) => console.warn(JSON.stringify({ ...line, gateColo }))));
    };
    /** Whether any host failed this call for something other than where the call came from. */
    let nonLocationFailure = false;
    // Hosts held back for this owner after an earlier region refusal, so a call that went without them
    // still says so instead of logging nothing.
    const regionSkipped = ordered.demoted
      .filter(({ upstream, host }) => host.detail === "region" && upstream.route.resolvedModel === route.resolvedModel)
      .map(({ upstream }) => upstreamLabel(upstream));
    const finish = async (
      outcome: GatewayUsageOutcome,
      cost: LaneCost,
      upstreamStatus: number | undefined,
      refundRequest: boolean,
      result?: RelaySettlement["result"],
    ): Promise<LedgerSettleResult | null> => {
      const chargedMicroCents = cost.chargedMicroCents;
      tierActualMicroCents = chargedMicroCents;
      // Desktop calls a host served to someone in a place on its own restricted list (Meta's Restricted
      // Territories), counted by country, data centre and plan level only: no owner, trace or address.
      if (outcome === "succeeded" && served.provider === "meta" && callerCountry !== null && META_RESTRICTED.has(callerCountry)) {
        console.warn(
          JSON.stringify({
            event: "managed_restricted_country_served",
            host: served.provider,
            model: served.route.resolvedModel,
            callerCountry,
            audience: claims.audience,
            callerColo,
          }),
        );
      }
      if (regionRefusedBy.length > 0 || regionSkipped.length > 0 || edgeTried.size > 0) {
        try {
          const answered = outcome === "succeeded";
          console.warn(
            JSON.stringify({
              event: "managed_region_limited_outcome",
              traceId,
              model: route.resolvedModel,
              callerCountry,
              callerColo,
              ...(cloudTurn ? { cloudTurn } : {}),
              refusedBy: regionRefusedBy,
              ...(regionSkipped.length > 0 ? { skippedForRegion: regionSkipped } : {}),
              ...(edgeTried.size > 0 ? { sentFromWorker: [...edgeTried] } : {}),
              answered,
              ...(answered
                ? { servedBy: upstreamLabel(served), servedModel: served.route.resolvedModel, servedFromWorker: viaEdge.has(served) }
                : { outcome }),
            }),
          );
        } catch {
          // Diagnostic only.
        }
      }
      const event: GatewayUsageEvent | null = probe
        ? null
        : {
            v: GATEWAY_USAGE_EVENT_VERSION,
            requestId,
            capabilityId: claims.jti,
            kind: claims.kind,
            ownerId: claims.sub,
            ownerGeneration: claims.gen,
            audience: claims.audience,
            agentType,
            ...(claims.turn
              ? {
                  turnId: claims.turn.turnId,
                  conversationId: claims.turn.conversationId,
                }
              : {}),
            provider: served.provider,
            protocol,
            requestedModel: route.requestedModel,
            resolvedModel: served.route.resolvedModel,
            usage: cost.tokens,
            chargedMicroCents,
            outcome,
            ...(upstreamStatus !== undefined ? { upstreamStatus } : {}),
            startedAt,
            finishedAt: deps.now(),
            billable: true,
            networkClass,
            ...(deviceKeyHash ? { deviceKeyHash } : {}),
            providerCostMicroCents: (cost.providerMicroCents ?? chargedMicroCents) + discardedProviderMicroCents,
            costBasis: cost.basis,
            attempt: attemptNumber,
            tariffVersion,
          };
      let settlement: LedgerSettleResult | null = null;
      let recorded = false;
      if (held) {
        const reservation = held;
        const computed: RelaySettlement = {
          chargedMicroCents,
          refundRequest,
          result,
          ...(event ? { usage: event } : {}),
        };
        terminalSettlement = computed;
        try {
          settlement = await timing.measure("ledgerSettlementMs", () =>
            reservation.settle(computed),
          );
          heldSettled = true;
          recorded = true;
          if (result) timing.mark("resultPersisted");
        } catch (error) {
          console.error(
            `[model-gateway] trace=${traceId} ledger settlement failed: ${error instanceof Error ? error.message : "unknown"}`,
          );
        }
      }
      if (event && !recorded) {
        try {
          await env.USAGE_QUEUE.send(event);
        } catch (error) {
          logUnreconciled(event, "enqueue_failed", {
            error: error instanceof Error ? error.message : "unknown",
          });
        }
      }
      return settlement;
    };

    const controller = createUpstreamController({
      clientSignal: request.signal,
      idleTimeoutMs: GATEWAY_UPSTREAM_IDLE_TIMEOUT_MS,
      maxDurationMs: GATEWAY_UPSTREAM_MAX_DURATION_MS,
    });
    let usageParser = createRelayUsageParser(served.provider);
    let streamedOutputChars = 0;
    const providerCostOf = (
      candidate: ManagedUpstream,
      usage: RelayUsage | null,
      complete: boolean,
      abortedInput: AbortedInput | null = null,
    ): number => {
      const ownModel = candidate.route.resolvedModel === route.resolvedModel;
      const cost = attemptCost({
        model: candidate.route.resolvedModel,
        price: ownModel ? price : (config.priceFor(candidate.route.resolvedModel) ?? price),
        usage,
        inputTokens: estimate.inputTokens,
        streamedOutputTokens: Math.ceil(streamedOutputChars / 4),
        complete,
        abortedInput,
      });
      const tier = candidate.longContext;
      return cost.basis === "estimated" && tier && cost.tokens.inputTokens > tier.aboveInputTokens
        ? Math.round(cost.chargedMicroCents * tier.multiplier)
        : cost.chargedMicroCents;
    };
    let discardedProviderMicroCents = 0;
    const costOf = (usage: RelayUsage | null, complete: boolean, abortedInput: AbortedInput | null = null): LaneCost => {
      const crossModel = served.route.resolvedModel !== route.resolvedModel;
      const tariffUsage = crossModel && usage ? { ...usage, costMicroCents: undefined } : usage;
      const tariffCost = (model: string, modelPrice: typeof price): AttemptCost =>
        attemptCost({
          model,
          price: modelPrice,
          usage: tariffUsage,
          inputTokens: estimate.inputTokens,
          streamedOutputTokens: Math.ceil(streamedOutputChars / 4),
          complete,
          abortedInput,
        });
      // A reply from a fallback model is charged at the lower of the two models' prices: never more
      // than the model asked for, and never more than the model that answered.
      const requestedCost = tariffCost(route.resolvedModel, price);
      const servedPrice = crossModel ? config.priceFor(served.route.resolvedModel) : undefined;
      const servedCost = servedPrice ? tariffCost(served.route.resolvedModel, servedPrice) : undefined;
      const cost =
        servedCost && servedCost.chargedMicroCents < requestedCost.chargedMicroCents ? servedCost : requestedCost;
      // A provider that bills the whole request higher past a long-context threshold
      // reports no cost of its own, so its tier is applied here.
      const tier = crossModel ? undefined : served.longContext;
      const charged =
        cost.basis === "estimated" && tier && cost.tokens.inputTokens > tier.aboveInputTokens
          ? { ...cost, chargedMicroCents: Math.round(cost.chargedMicroCents * tier.multiplier) }
          : cost;
      return crossModel
        ? { ...charged, providerMicroCents: providerCostOf(served, usage, complete, abortedInput) }
        : charged;
    };
    /**
     * A call aborted before its host reported usage (a Stop, a timeout, a broken stream) is charged on
     * an estimate. Its input repeats the conversation's previous call on the same host and model, which
     * that host counted and has cached if it showed it caches this conversation: so that much is counted
     * as cached, and only the new part is estimated. A stop then never costs more than the same call
     * finished. Unknown, elsewhere or cold, the estimate is as before.
     */
    const abortedInputFor = async (usage: RelayUsage | null): Promise<AbortedInput | null> => {
      if (probe || hasReportedTokens(usage)) return null;
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const basis = await Promise.race([
          ownerRelayGate().abortedInputBasis({
            key: cachedInputKey,
            host: served.provider,
            model: served.route.resolvedModel,
            now: deps.now(),
          }),
          new Promise<null>((resolve) => {
            timer = setTimeout(() => resolve(null), CACHED_INPUT_READ_WAIT_MS);
          }),
        ]);
        return basis ? abortedInputFrom(served.provider, estimate.inputTokens, basis) : null;
      } catch {
        return null;
      } finally {
        if (timer !== undefined) clearTimeout(timer);
      }
    };
    /**
     * The cost of a call that stopped before it finished (a cancel, a timeout, a broken stream), with one
     * line saying how it was charged: what the host may have cached of it, where that credit came from,
     * and what the estimate alone (all uncached) would have charged. A log only: it never changes the
     * charge, and a failure in it never fails the settlement. No owner, conversation or content.
     */
    const stoppedCallCost = async (
      usage: RelayUsage | null,
      complete: boolean,
      outcome: GatewayUsageOutcome,
      why: "cancel" | "timeout" | "broken_stream" | "budget",
    ): Promise<LaneCost> => {
      const abortedInput = await abortedInputFor(usage);
      const cost = costOf(usage, complete, abortedInput);
      try {
        const old = costOf(usage, complete, null).chargedMicroCents;
        const cachedCredit = cost.tokens.cachedInputTokens ?? 0;
        console.log(
          JSON.stringify({
            event: "managed_stopped_call_settled",
            traceId,
            host: upstreamLabel(served),
            model: served.route.resolvedModel,
            outcome,
            why,
            usageReported: hasReportedTokens(usage),
            estimatedInput: estimate.inputTokens,
            inputCharged: cost.tokens.inputTokens,
            cachedCredit,
            creditSource: !abortedInput ? "none" : abortedInput.cachedInputTokens > 0 ? "previous_call" : "host_ratio",
            chargedMicroCents: cost.chargedMicroCents,
            oldFormulaMicroCents: old,
            // Above what the estimate alone charges, or a credit that lowered nothing (a model whose
            // cached rate isn't below its normal one).
            overOldFormula: cost.chargedMicroCents > old || (cachedCredit > 0 && cost.chargedMicroCents >= old),
          }),
        );
      } catch {
        // Diagnostic only.
      }
      return cost;
    };
    const nothingBilled: AttemptCost = {
      chargedMicroCents: 0,
      tokens: { inputTokens: 0, outputTokens: 0, reported: false },
      basis: "estimated",
    };
    const runningCostFor = (outputTokens: number): number =>
      inputEstimateMicroCents +
      computeUsageCostMicroCents({
        model: route.resolvedModel,
        tokens: billableTokens({ inputTokens: 0, outputTokens }),
        price,
      });

    const replyBudgetSpent = (): GatewayError =>
      new GatewayError(
        402,
        "reply_budget_spent",
        "This reply reached its spending limit before it finished. Send a message to continue.",
        { retryable: false, quota: { scope: "capability" } },
      );
    const abortedError = (): GatewayError => {
      switch (controller.cause()) {
        case "client":
          return new GatewayError(
            499,
            "canceled",
            "The caller canceled the request.",
          );
        case "idle":
          return new GatewayError(
            504,
            "upstream_timeout",
            "The model provider stopped sending data.",
            { retryable: true },
          );
        case "duration":
          return new GatewayError(
            504,
            "upstream_timeout",
            "The model completion exceeded the maximum duration.",
            { retryable: true },
          );
        case "budget":
          return replyBudgetSpent();
        default:
          return new GatewayError(
            502,
            "upstream_error",
            "The model provider connection failed.",
            { retryable: true },
          );
      }
    };

    const injectedFault = (candidate: ManagedUpstream): number | undefined =>
      testControls
        ? ((candidate.host !== undefined ? testControls.fail.get(candidate.host) : undefined) ??
          testControls.fail.get(candidate.route.resolvedModel) ??
          testControls.fail.get(candidate.provider))
        : undefined;
    let ownModelFailure: OwnModelFailure | null = null;
    // Content blocks (content-block.ts): one line per host that says so, counted once per call. Codes only, never text,
    // and only logged: nothing here changes where a call goes.
    const blockedBy = new Set<string>();
    let callBlocks: ContentBlockCount | null = null;
    const noteContentBlock = (candidate: ManagedUpstream, category: string | null, status: number | null): void => {
      const label = upstreamLabel(candidate);
      if (category === null || blockedBy.has(label) || !isMetaModel(candidate.route.resolvedModel)) return;
      blockedBy.add(label);
      try {
        const first = callBlocks === null;
        callBlocks ??= args.contentBlocks?.note({ at: deps.now(), chat: (key ?? "").slice(0, 12) }) ?? null;
        console.warn(
          JSON.stringify({
            event: "managed_content_block",
            traceId,
            host: label,
            model: candidate.route.resolvedModel,
            protocol,
            status,
            category,
            counted: first && callBlocks !== null,
            count: callBlocks?.count ?? null,
            chats: callBlocks?.chats ?? null,
          }),
        );
      } catch (error) {
        // Only a log line: the call goes on without it.
        console.warn(`[model-gateway] trace=${traceId} content block not logged: ${error instanceof Error ? error.message : "unknown"}`);
      }
    };
    const noteSecurityRefusal = (candidate: ManagedUpstream, status: number | null, detail: string | undefined): void => {
      if (!isSecurityRefusal(candidate.provider, status, detail)) return;
      console.warn(
        JSON.stringify({
          event: "managed_security_refusal",
          traceId,
          host: upstreamLabel(candidate),
          model: candidate.route.resolvedModel,
          status,
          category: "openrouter_security_policy",
          bodyBytes: hop1Bytes,
        }),
      );
    };
    const reportOwnModelUnavailable = (failure: OwnModelFailure, servedBy?: string): void => {
      console.error(
        JSON.stringify({
          event: "managed_route_unavailable",
          traceId,
          model: route.resolvedModel,
          requested: route.requestedModel,
          provider: failure.provider,
          providers: upstreams.map(upstreamLabel),
          upstreamStatus: failure.upstreamStatus,
          reason: failure.reason,
          ...(failure.detail !== undefined ? { upstreamError: failure.detail } : {}),
          injected: failure.injected,
          ...(servedBy ? { servedBy } : {}),
          ...(claims.turn ? { turnId: claims.turn.turnId, conversationId: claims.turn.conversationId } : {}),
        }),
      );
      reportRouteUnavailable(env, deps.waitUntil, {
        model: route.resolvedModel,
        displayName: managedModelDisplayName(route.resolvedModel),
        provider: failure.provider,
        upstreamStatus: failure.upstreamStatus,
        reason: failure.reason,
        detail: failure.detail ?? null,
        owner: claims.sub,
        servedBy: servedBy ?? null,
        injected: failure.injected,
        at: deps.now(),
      });
    };

    const modelUnavailable = (upstreamStatus: number | null): GatewayError => {
      reportOwnModelUnavailable(
        ownModelFailure ?? {
          provider: served.provider,
          upstreamStatus,
          reason: upstreamStatus === null ? "failed" : "refused",
          injected: injectedFault(served) !== undefined,
        },
      );
      const named = isStellaPickedModel(route.requestedModel) ? null : managedModelDisplayName(route.resolvedModel);
      return new GatewayError(MODEL_UNAVAILABLE_STATUS, MODEL_UNAVAILABLE_CODE, modelUnavailableMessage(named), {
        retryable: true,
        ...(upstreamStatus !== null ? { upstreamStatus } : {}),
      });
    };

    const readUpstreamText = async (response: Response): Promise<string> => {
      if (!response.body) return "";
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      const chunks: string[] = [];
      let bytes = 0;
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) {
            timing.mark("upstreamBodyComplete");
            break;
          }
          if (value.byteLength) timing.mark("firstUpstreamByte");
          controller.touch();
          bytes += value.byteLength;
          if (bytes > MAX_UPSTREAM_STREAM_BYTES) {
            await reader.cancel("body_too_large");
            throw new GatewayError(
              502,
              "upstream_error",
              "The provider response exceeded the size limit.",
            );
          }
          chunks.push(decoder.decode(value, { stream: true }));
        }
        chunks.push(decoder.decode());
        return chunks.join("");
      } finally {
        reader.releaseLock();
      }
    };
    let upstream: Response;
    const noServingHost = new WeakSet<Response>();
    const refusedForNow = (response: Response): boolean =>
      upstreamRetryable(response.status) || noServingHost.has(response);
    const sendUpstream = async (candidate: ManagedUpstream, signal: AbortSignal): Promise<Response> => {
      relayInput?.check();
      const injectedAnywhere = injectedFault(candidate);
      // A test refusal for where the gate is reaches only sends from the gate.
      const injected = injectedAnywhere === INJECTED_GATE_REGION && viaEdge.has(candidate) ? undefined : injectedAnywhere;
      // An injected fault answers without sending, so its shaping (and the parse budget it holds) goes now,
      // as it would once a real request is built.
      if (injected !== undefined && injected !== INJECTED_SLOW) dropShaping(candidate);
      if (injected === INJECTED_HANG) {
        return new Promise<Response>((_resolve, reject) => {
          if (signal.aborted) reject(signal.reason);
          else signal.addEventListener("abort", () => reject(signal.reason), { once: true });
        });
      }
      if (injected === INJECTED_SILENT) {
        let release: (() => void) | undefined;
        const quiet = new ReadableStream<Uint8Array>({
          start(stream) {
            const stop = (): void => stream.error(signal.reason);
            if (signal.aborted) stop();
            else signal.addEventListener("abort", stop, { once: true });
            release = () => signal.removeEventListener("abort", stop);
          },
          cancel() {
            release?.();
          },
        });
        return new Response(quiet, { status: 200, headers: { "content-type": "text/event-stream" } });
      }
      if (injected === INJECTED_EOF) {
        const model = candidate.route.resolvedModel;
        return new Response(
          `data: ${JSON.stringify({ id: "gen-injected", object: "chat.completion.chunk", model, choices: [{ index: 0, delta: { role: "assistant", content: "Partial" }, finish_reason: null }] })}\n\n`,
          { status: 200, headers: { "content-type": "text/event-stream" } },
        );
      }
      if (injected === 200) {
        const chunk = (value: unknown): string => `data: ${JSON.stringify(value)}\n\n`;
        const model = candidate.route.resolvedModel;
        return new Response(
          chunk({ id: "gen-injected", object: "chat.completion.chunk", model, choices: [{ index: 0, delta: { role: "assistant", content: "Partial" }, finish_reason: null }] }) +
            chunk({
              id: "gen-injected",
              object: "chat.completion.chunk",
              model,
              error: { code: 502, message: `Injected mid-reply failure (${TEST_UPSTREAMS_HEADER}).` },
              choices: [{ index: 0, delta: { content: "" }, finish_reason: "error" }],
              usage: { prompt_tokens: 1000, completion_tokens: 5, total_tokens: 1005 },
            }) +
            "data: [DONE]\n\n",
          { status: 200, headers: { "content-type": "text/event-stream" } },
        );
      }
      if (injected === INJECTED_SLOW) await waitUnlessAborted(INJECTED_SLOW_MS, signal);
      if (injected !== undefined) {
        // Vertex speaks only the Responses API, so its stand-in goes through the same translation as a real reply.
        const { provider } = candidate;
        const model = candidate.route.resolvedModel;
        const reply = injectedReply(injected, { provider, protocol: provider === "vertex" ? "openai-responses" : protocol, model });
        if (reply) return provider === "vertex" && protocol === "openai-completions" ? await vertexResponseAsChat(reply, model) : reply;
      }
      if (injected === INJECTED_DENIED) {
        const error = { code: "permission_denied", message: `Injected access refusal (${TEST_UPSTREAMS_HEADER}).` };
        return new Response(
          protocol === "openai-responses"
            ? `event: response.failed\ndata: ${JSON.stringify({ type: "response.failed", response: { id: "gen-injected", status: "failed", error } })}\n\n`
            : `data: ${JSON.stringify({ id: "gen-injected", object: "chat.completion.chunk", error, choices: [] })}\n\ndata: [DONE]\n\n`,
          { status: 200, headers: { "content-type": "text/event-stream" } },
        );
      }
      if (injected === INJECTED_QUOTA) {
        return new Response(
          JSON.stringify([{ error: { code: 429, message: `Resource has been exhausted (e.g. check quota). Injected by ${TEST_UPSTREAMS_HEADER}.`, status: "RESOURCE_EXHAUSTED" } }]),
          { status: 429, headers: { "content-type": "application/json" } },
        );
      }
      if (injected === INJECTED_GATE_REGION || injected === INJECTED_EVERY_REGION) {
        return candidate.provider === "meta"
          ? new Response(
              JSON.stringify({ error: { message: `The requested model was not found (injected by ${TEST_UPSTREAMS_HEADER}).`, code: "model_not_found" } }),
              { status: 404, headers: { "content-type": "application/json" } },
            )
          : new Response(
              JSON.stringify({ error: { message: `permission_denied: This resource is not available in your region (injected by ${TEST_UPSTREAMS_HEADER}).`, code: 403 } }),
              { status: 403, headers: { "content-type": "application/json" } },
            );
      }
      if (injected === INJECTED_REGION) {
        return new Response(
          JSON.stringify({ error: { message: `permission_denied: This resource is not available in your region (injected by ${TEST_UPSTREAMS_HEADER}).`, code: 403 } }),
          { status: 403, headers: { "content-type": "application/json" } },
        );
      }
      if (injected !== undefined && injected !== INJECTED_SLOW) {
        return withNoServingHostMark(
          new Response(
            candidate.provider === "openrouter" && injected === 404
              ? OPENROUTER_NO_SERVING_HOST_BODY
              : JSON.stringify({
                  error: { message: `Injected by ${TEST_UPSTREAMS_HEADER}.`, code: injected },
                }),
            { status: injected, headers: { "content-type": "application/json" } },
          ),
          candidate.provider,
          noServingHost,
        );
      }
      if (candidate.provider === "vertex") {
        const response = await sendOut(candidate, signal);
        const adapted =
          protocol === "openai-completions"
            ? await vertexResponseAsChat(response, toProviderNativeModel(candidate.route.resolvedModel, "vertex"))
            : response;
        return withNoServingHostMark(adapted, candidate.provider, noServingHost);
      }
      const response = await sendOut(candidate, signal);
      return withNoServingHostMark(response, candidate.provider, noServingHost);
    };
    /**
     * After `candidate` refused the request for a part it can't read (`text` is its error): shapes the request
     * again without that part, once per kind. False when it said something else, or there was nothing to leave out.
     */
    const repairFor = async (candidate: ManagedUpstream, text: string): Promise<boolean> => {
      const kind = unreadableKind(text);
      if (!kind || repairs.get(candidate)?.has(kind)) return false;
      const repair = repairs.get(candidate) ?? new Map<UnreadableKind, number>();
      repairs.set(candidate, repair);
      repair.set(kind, 0);
      dropShaping(candidate);
      try {
        await peekShaped(candidate);
      } catch (error) {
        // Repairs can run after a partial reply, outside the dispatch catch.
        // Let that path finish its usage and reservation before reporting loss.
        if (!relayInput?.failure) throw error;
        return false;
      }
      const left = repair.get(kind) ?? 0;
      console.warn(
        JSON.stringify({
          event: "managed_unreadable_input",
          traceId,
          upstream: upstreamLabel(candidate),
          kind,
          leftOut: left,
          resent: left > 0,
        }),
      );
      return left > 0;
    };
    const sendReadable = async (candidate: ManagedUpstream, signal: AbortSignal): Promise<Response> => {
      let response = await sendUpstream(candidate, signal);
      // Each kind is repaired once, so this ends after two resends at most.
      while (response.status === 400) {
        const text = await response.text();
        const { status, statusText, headers } = response;
        response = new Response(text, { status, statusText, headers });
        if (!(await repairFor(candidate, text))) break;
        controller.touch();
        response = await sendUpstream(candidate, signal);
      }
      return response;
    };
    const sendWithRetries = async (
      candidate: ManagedUpstream,
      signal: AbortSignal,
      retries: boolean,
    ): Promise<Response> => {
      let response = await sendReadable(candidate, signal);
      if (!retries) return response;
      for (const [index, fallbackMs] of UPSTREAM_RETRY_DELAYS_MS.entries()) {
        if (response.ok || relayInput?.failure || !upstreamRetryable(response.status)) break;
        const delayMs = upstreamRetryDelayMs(response, fallbackMs);
        console.warn(
          `[model-gateway] trace=${traceId} upstream=${upstreamLabel(candidate)} upstream status=${response.status} retry=${index + 1} wait_ms=${delayMs}`,
        );
        await response.body?.cancel().catch(() => undefined);
        await waitUnlessAborted(delayMs, signal);
        controller.touch();
        response = await sendReadable(candidate, signal);
      }
      return response;
    };

    type Opening =
      | { kind: "open"; response: Response }
      | { kind: "refused"; response: Response }
      | { kind: "failed"; error: unknown };
    const openCandidate = async (
      candidate: ManagedUpstream,
      signal: AbortSignal,
      retries: boolean,
      onHeaders: () => void,
    ): Promise<Opening> => {
      let response: Response;
      try {
        response = await sendWithRetries(candidate, signal, retries);
      } catch (error) {
        return { kind: "failed", error };
      }
      onHeaders();
      if (!response.ok) {
        const hostRefused = !retries && [401, 403, 404].includes(response.status);
        return refusedForNow(response) || hostRefused ? { kind: "refused", response } : { kind: "open", response };
      }
      const contentType = response.headers.get("content-type") ?? "";
      // A reply that started counts toward the host's share of answered calls (see STALL_SHARE_TO_SKIP).
      const answered = (): void => {
        if (!entryIsOwnModel(candidate)) return;
        countHostAnswer(route.resolvedModel, injectedFault(candidate) !== undefined ? stallScope : null, upstreamLabel(candidate));
      };
      if (!response.body || !/text\/event-stream/iu.test(contentType)) {
        answered();
        return { kind: "open", response };
      }
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      const buffered: Uint8Array[] = [];
      let seen = "";
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) {
            reader.releaseLock();
            return { kind: "failed", error: new Error("The provider's stream ended before any reply data.") };
          }
          buffered.push(value);
          controller.touch();
          seen += decoder.decode(value, { stream: true });
          if (/(?:^|\n)data:/u.test(seen) || seen.length > 65_536) break;
        }
      } catch (error) {
        return { kind: "failed", error };
      }
      answered();
      const body = new ReadableStream<Uint8Array>({
        start(stream) {
          for (const chunk of buffered) stream.enqueue(chunk);
        },
        async pull(stream) {
          const { done, value } = await reader.read();
          if (done) stream.close();
          else stream.enqueue(value);
        },
        cancel(reason) {
          return reader.cancel(reason);
        },
      });
      return {
        kind: "open",
        response: new Response(body, {
          status: response.status,
          statusText: response.statusText,
          headers: response.headers,
        }),
      };
    };

    const firstDataWaits = (
      candidate: ManagedUpstream,
    ): { hedgeAfterMs: number; giveUpAfterMs: number; headersGiveUpAfterMs: number | null } => {
      const silent = SILENT_WHILE_REASONING_PROVIDERS.has(candidate.provider);
      return {
        headersGiveUpAfterMs: silent
          ? Math.round(
              SILENT_HEADERS_GIVE_UP_BASE_MS +
                estimate.inputTokens * SILENT_HEADERS_GIVE_UP_MS_PER_INPUT_TOKEN +
                uploadBytes * SILENT_HEADERS_GIVE_UP_MS_PER_BYTE,
            )
          : null,
        hedgeAfterMs: Math.round(
          (silent
            ? SILENT_REASONING_HEDGE_BASE_MS
            : slowToStart(candidate)
              ? SLOW_START_HEDGE_BASE_MS
              : FIRST_DATA_HEDGE_BASE_MS) +
            estimate.inputTokens * FIRST_DATA_HEDGE_MS_PER_INPUT_TOKEN,
        ),
        giveUpAfterMs: Math.round(
          (silent ? SILENT_REASONING_GIVE_UP_BASE_MS : FIRST_DATA_GIVE_UP_BASE_MS) +
            estimate.inputTokens * FIRST_DATA_GIVE_UP_MS_PER_INPUT_TOKEN,
        ),
      };
    };
    const entryIsOwnModel = (candidate: ManagedUpstream): boolean =>
      candidate.route.resolvedModel === route.resolvedModel;
    const failureProvider = (candidate: ManagedUpstream): string =>
      candidate.host ? `${candidate.provider}/${candidate.host}` : candidate.provider;
    const noteStall = (candidate: ManagedUpstream, kind: HostStallKind): void => {
      if (!entryIsOwnModel(candidate)) return;
      const injected = injectedFault(candidate) !== undefined;
      reportHostStall(env, deps.waitUntil, {
        model: route.resolvedModel,
        scope: injected ? stallScope : null,
        host: upstreamLabel(candidate),
        kind,
        owner: claims.sub,
        injected,
        at: deps.now(),
      });
    };
    const pending: ManagedUpstream[] = [...upstreams];
    const outrun: ManagedUpstream[] = [];
    const readmitted = new Set<ManagedUpstream>();
    const readmitOutrun = (): void => {
      const back = outrun.splice(0).filter((candidate) => !readmitted.has(candidate));
      for (const candidate of back) readmitted.add(candidate);
      pending.unshift(...back);
      pending.sort((a, b) => upstreams.indexOf(a) - upstreams.indexOf(b));
    };
    let hedged = 0;
    let attemptAbort: AbortController | null = null;
    const openNext = async (): Promise<
      | { kind: "open"; candidate: ManagedUpstream; response: Response; abort: AbortController }
      | { kind: "exhausted"; last: Opening; candidate: ManagedUpstream }
    > => {
      type Live = {
        candidate: ManagedUpstream;
        abort: AbortController;
        giveUp: ReturnType<typeof setTimeout>;
        noHeaders: ReturnType<typeof setTimeout> | null;
        headersAt: number | null;
        startedAt: number;
        done: Promise<{ live: Live; opening: Opening }>;
      };
      const live = new Set<Live>();
      const stalledSilent = new Set<Live>();
      let newestStartedAt = 0;
      let newestHedgeAfterMs = 0;
      const start = (): void => {
        const candidate = pending.shift()!;
        const abort = new AbortController();
        const onAbort = (): void => abort.abort(controller.signal.reason);
        if (controller.signal.aborted) onAbort();
        else controller.signal.addEventListener("abort", onAbort, { once: true });
        abort.signal.addEventListener(
          "abort",
          () => controller.signal.removeEventListener("abort", onAbort),
          { once: true },
        );
        const waits = firstDataWaits(candidate);
        const entry: Live = {
          candidate,
          abort,
          giveUp: setTimeout(() => abort.abort("first_data_timeout"), waits.giveUpAfterMs),
          // Only when another host can take the request over; the last one waits as before.
          noHeaders:
            waits.headersGiveUpAfterMs !== null && pending.length > 0
              ? setTimeout(() => { if (!relayInput?.failure) abort.abort(NO_HEADERS); }, waits.headersGiveUpAfterMs)
              : null,
          headersAt: null,
          startedAt: deps.now(),
          done: undefined as unknown as Live["done"],
        };
        entry.done = openCandidate(candidate, abort.signal, pending.length === 0, () => {
          entry.headersAt = deps.now();
          clearTimeout(entry.noHeaders);
        }).then((opening) => ({ live: entry, opening }));
        live.add(entry);
        newestStartedAt = deps.now();
        newestHedgeAfterMs = firstDataWaits(candidate).hedgeAfterMs;
      };
      const end = (entry: Live, reason: string): void => {
        clearTimeout(entry.giveUp);
        clearTimeout(entry.noHeaders);
        live.delete(entry);
        void entry.done
          .then(({ opening }) => {
            if (opening.kind === "open" || opening.kind === "refused") {
              return opening.response.body?.cancel().catch(() => undefined);
            }
          })
          .catch(() => undefined);
        entry.abort.abort(reason);
      };
      relayInput?.check();
      start();
      let last: { opening: Opening; candidate: ManagedUpstream } | null = null;
      let lastRefusal: { opening: Opening & { kind: "refused" }; candidate: ManagedUpstream } | null = null;
      while (true) {
        const mayHedge = !relayInput?.failure && pending.length > 0;
        let hedgeTimer: ReturnType<typeof setTimeout> | undefined;
        const hedge = mayHedge
          ? new Promise<"hedge">((resolve) => {
              hedgeTimer = setTimeout(
                () => resolve("hedge"),
                Math.max(0, newestStartedAt + newestHedgeAfterMs - deps.now()),
              );
            })
          : null;
        const next = await Promise.race([
          ...[...live].map((entry) => entry.done),
          ...(hedge ? [hedge] : []),
        ]);
        if (hedgeTimer !== undefined) clearTimeout(hedgeTimer);
        if (next === "hedge") {
          if (relayInput?.failure) continue;
          console.warn(
            `[model-gateway] trace=${traceId} upstream=${[...live].map((entry) => upstreamLabel(entry.candidate)).join(",")} no_data_ms=${newestHedgeAfterMs} headers_ms=${[...live].map((entry) => (entry.headersAt === null ? "none" : entry.headersAt - entry.startedAt)).join(",")} hedge=${upstreamLabel(pending[0]!)}`,
          );
          // A silent host that took the request and then said nothing for the whole reasoning wait.
          for (const entry of live) {
            if (
              SILENT_WHILE_REASONING_PROVIDERS.has(entry.candidate.provider) &&
              entry.headersAt !== null &&
              !stalledSilent.has(entry)
            ) {
              stalledSilent.add(entry);
              noteStall(entry.candidate, "silent");
            }
          }
          hedged += 1;
          if (live.size >= MAX_LIVE_UPSTREAM_ATTEMPTS) {
            const oldest = [...live].reduce((a, b) => (b.startedAt < a.startedAt ? b : a));
            end(oldest, "outwaited");
            if (entryIsOwnModel(oldest.candidate)) {
              ownModelFailure = {
                provider: failureProvider(oldest.candidate),
                upstreamStatus: null,
                reason: "slow",
                injected: injectedFault(oldest.candidate) !== undefined,
              };
            }
          }
          start();
          continue;
        }
        const { live: entry, opening } = next;
        clearTimeout(entry.giveUp);
        clearTimeout(entry.noHeaders);
        live.delete(entry);
        // A failed body callback is shared by every remaining route. An upload
        // already accepted by another host can still answer. Keep its normal
        // deadline and Stop signal, but don't trade it for another body read.
        if (relayInput?.failure && (opening.kind !== "open" || !opening.response.ok)) {
          if (opening.kind !== "failed") await opening.response.body?.cancel().catch(() => undefined);
          if (lastRefusal) await lastRefusal.opening.response.body?.cancel().catch(() => undefined);
          lastRefusal = null;
          if (live.size === 0) throw relayInput.failure;
          continue;
        }
        if (opening.kind === "open") {
          for (const other of [...live]) {
            end(other, "outrun");
            if (!readmitted.has(other.candidate)) outrun.push(other.candidate);
          }
          if (lastRefusal) await lastRefusal.opening.response.body?.cancel().catch(() => undefined);
          // The gate was refused for where it is and the Worker's try served: the host goes straight to the
          // Worker for this owner's calls during the hold. Only that host; a Meta 404 alone isn't held.
          const servedLabel = upstreamLabel(entry.candidate);
          if (viaEdge.has(entry.candidate) && gateLocationRefused.has(servedLabel)) {
            holdForRegion([servedLabel], servedLabel, "worker_served");
          }
          return { kind: "open", candidate: entry.candidate, response: opening.response, abort: entry.abort };
        }
        const following = pending.length > 0 ? upstreamLabel(pending[0]!) : "-";
        const status = opening.kind === "refused" ? opening.response.status : null;
        const detail =
          opening.kind === "refused" ? await refusalExcerpt(opening.response, upstreamSecrets) : undefined;
        if (opening.kind === "refused" && status !== null && status < 500 && detail !== "(no body in time)") {
          noteSecurityRefusal(entry.candidate, status, detail);
          noteContentBlock(entry.candidate, await contentBlockInRefusal(opening.response), status);
        }
        const locationRefused = isLocationRefusal(entry.candidate.provider, status, detail);
        if (!locationRefused) nonLocationFailure = true;
        if (locationRefused && entryIsOwnModel(entry.candidate)) {
          // Refused from the Worker too: skipped (back of the line) for the hold instead of sent there again.
          if (viaEdge.has(entry.candidate)) {
            holdForRegion([upstreamLabel(entry.candidate)], upstreamLabel(entry.candidate), "worker_refused");
          } else gateLocationRefused.add(upstreamLabel(entry.candidate));
        }
        // Refused from the gate for where it is: once more from the caller's edge, if the host serves the caller's country.
        const retryFromWorker =
          locationRefused &&
          !viaEdge.has(entry.candidate) &&
          !edgeTried.has(upstreamLabel(entry.candidate)) &&
          edgeServes(entry.candidate);
        if (retryFromWorker) {
          edgeTried.add(upstreamLabel(entry.candidate));
          viaEdge.add(entry.candidate);
          pending.unshift(entry.candidate);
        }
        console.warn(
          `[model-gateway] trace=${traceId} upstream=${upstreamLabel(entry.candidate)} ${
            opening.kind === "refused"
              ? `upstream status=${opening.response.status} error=${JSON.stringify(detail)}`
              : `upstream failed cause=${entry.abort.signal.aborted ? String(entry.abort.signal.reason) : opening.error instanceof Error ? opening.error.message : "unknown"}`
          } next=${retryFromWorker ? "worker" : live.size > 0 ? "in_flight" : following}`,
        );
        if (status !== null && !retryFromWorker) noteHostRefusal(claims.sub, entry.candidate, status, detail, deps.now());
        if ((status === 403 || status === 404) && /region|model_not_found/iu.test(detail ?? "")) {
          deps.waitUntil(logRefusalEgress(traceId, upstreamLabel(entry.candidate), deps.fetch, deps.now()));
        }
        const headerless = opening.kind === "failed" && entry.abort.signal.reason === NO_HEADERS;
        if (headerless) noteStall(entry.candidate, "no_headers");
        if (isQuotaRefusal(status, detail)) quotaCooling.set(upstreamLabel(entry.candidate), deps.now() + QUOTA_COOLDOWN_MS);
        const regionRefused = isRegionRefusal(status, detail) && entryIsOwnModel(entry.candidate);
        if (regionRefused) {
          // Meta's and Google's hosts of a Meta model refuse the same places (Meta answers
          // `model_not_found`, Google names the region), so both wait.
          const hosts = upstreams
            .filter((upstream) => entryIsOwnModel(upstream) && (upstream.provider === "meta" || upstream.provider === "vertex"))
            .map(upstreamLabel);
          const refusedBy = upstreamLabel(entry.candidate);
          regionRefusedBy.push(refusedBy);
          holdForRegion(hosts, refusedBy, "region");
        }
        if (entryIsOwnModel(entry.candidate)) {
          ownModelFailure = {
            provider: failureProvider(entry.candidate),
            upstreamStatus: status,
            reason: opening.kind === "refused" ? "refused" : headerless ? "slow" : "failed",
            injected: injectedFault(entry.candidate) !== undefined,
            ...(detail !== undefined ? { detail } : {}),
            ...(regionRefused ? { region: true } : {}),
          };
        }
        if (opening.kind === "refused") {
          if (lastRefusal) await lastRefusal.opening.response.body?.cancel().catch(() => undefined);
          lastRefusal = { opening, candidate: entry.candidate };
        }
        last = { opening, candidate: entry.candidate };
        if (controller.signal.aborted) {
          for (const other of [...live]) end(other, "aborted");
          throw controller.signal.reason;
        }
        if (relayInput?.failure) {
          if (live.size > 0) continue;
          if (lastRefusal) await lastRefusal.opening.response.body?.cancel().catch(() => undefined);
          throw relayInput.failure;
        }
        if (live.size === 0 && pending.length === 0) {
          const final = lastRefusal ?? last;
          return { kind: "exhausted", last: final.opening, candidate: final.candidate };
        }
        const now = deps.now();
        if (
          pending.length > 0 &&
          live.size < MAX_LIVE_UPSTREAM_ATTEMPTS &&
          [...live].every((other) => now - other.startedAt >= firstDataWaits(other.candidate).hedgeAfterMs)
        ) {
          start();
        }
      }
    };

    timing.mark("providerDispatch");
    // A Durable Object's output gate holds outbound fetch until storage writes land.
    if (deps.beforeProviderDispatch) {
      try {
        await timing.measure("providerOutputGateMs", deps.beforeProviderDispatch);
      } catch {
        controller.dispose();
        const failure = abortedError();
        await finish(failure.code === "canceled" ? "aborted" : "failed", nothingBilled, undefined, true);
        throw failure;
      }
    }

    const assembler = { current: assemblerFor(protocol) };
    let assembled: Record<string, unknown> | null = null;
    let nativeFinishReason: string | undefined;
    let usage: RelayUsage | null = null;
    for (;;) {
      try {
        controller.signal.throwIfAborted();
        if (!providerDispatched) timing.mark("providerDispatchReady");
        providerDispatched = true;
        const opened = await openNext();
        served = opened.candidate;
        if (served !== upstreams[0]) fellBackFrom = upstreamLabel(upstreams[0]!);
        if (opened.kind === "exhausted") {
          if (opened.last.kind === "failed") throw opened.last.error;
          upstream = opened.last.response;
        } else {
          upstream = opened.response;
          attemptAbort = opened.abort;
        }
      } catch (error) {
        controller.dispose();
        const inputFailure = controller.cause() === null ? relayInput?.failure : undefined;
        const unreachable = providerDispatched && controller.cause() === null && !isGatewayError(error);
        const failure = inputFailure ?? (unreachable ? modelUnavailable(null) : abortedError());
        if (!inputFailure) console.warn(
          `[model-gateway] trace=${traceId} upstream=${upstreamLabel(served)} upstream fetch failed cause=${controller.cause() ?? (error instanceof Error ? error.message : String(error))}`,
        );
        await finish(
          failure.code === "canceled" ? "aborted" : "failed",
          nothingBilled,
          undefined,
          true,
        );
        throw failure;
      }
      timing.mark("upstreamHeaders");
      controller.touch();
      usageParser = createRelayUsageParser(served.provider);
      streamedOutputChars = 0;
      firstUpstreamByte = false;

      if (!upstream.ok) {
        let text = "";
        try {
          text = await readUpstreamText(upstream);
        } catch {
          text = "";
        }
        controller.dispose();
        const body = upstreamErrorBody(upstream.status, text, upstreamSecrets);
        console.warn(
          `[model-gateway] trace=${traceId} upstream=${upstreamLabel(served)} upstream status=${upstream.status} body=${JSON.stringify(body).slice(0, 800)}`,
        );
        noteContentBlock(served, contentBlockInErrorText(text), upstream.status);
        usageParser.pushText(text);
        const errorUsage = usageParser.finish();
        const unavailable = refusedForNow(upstream);
        await finish(
          "failed",
          !unavailable && hasReportedTokens(errorUsage) ? costOf(errorUsage, true) : nothingBilled,
          upstream.status,
          unavailable || !hasReportedTokens(errorUsage),
        );
        // Every host turned the call away for where it came from: say so, and don't ask for a retry that can't help.
        if (!nonLocationFailure && isLocationRefusal(served.provider, upstream.status, text)) {
          // 451, not the usual 503: an agent retries any server error, and another try from the same place can't help.
          throw new GatewayError(
            REGION_UNAVAILABLE_STATUS,
            MODEL_UNAVAILABLE_CODE,
            cloudTurn ? REGION_UNAVAILABLE_CLOUD_MESSAGE : REGION_UNAVAILABLE_MESSAGE,
            { retryable: false, upstreamStatus: upstream.status, headers: { "x-should-retry": "false" } },
          );
        }
        if (upstream.status === 401 || upstream.status === 403) {
          throw new GatewayError(
            502,
            "upstream_error",
            "The model provider refused the gateway's credentials.",
            {
              retryable: false,
              upstreamStatus: upstream.status,
            },
          );
        }
        if (unavailable) throw modelUnavailable(upstream.status);
        return jsonResponse(upstream.status, body, traceId);
      }

      assembler.current = assemblerFor(protocol);
      const contentType = upstream.headers.get("content-type") ?? "";
      const isJson =
        /application\/json/iu.test(contentType) &&
        !/text\/event-stream/iu.test(contentType);
      assembled = null;
      nativeFinishReason = undefined;
      let assemblyFailure: {
        message: string;
        detail?: unknown;
        final?: boolean;
        providerError?: boolean;
        endedEarly?: boolean;
      } | null = null;
      let budgetStop: AttemptCost | null = null;
      let brokeMidReply = false;

      try {
        if (isJson) {
          const text = await readUpstreamText(upstream);
          firstUpstreamByte = text.length > 0;
          streamedOutputChars = text.length;
          usageParser.pushText(text);
          const parsed = JSON.parse(text) as unknown;
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
            const body = parsed as Record<string, unknown>;
            const failure =
              protocol === "openai-responses"
                ? responsesResultFailure(body)
                : completionsResultFailure(body);
            if (failure) assemblyFailure = failure;
            else assembled = body;
          } else {
            assemblyFailure = {
              message: "The model provider returned a non-object JSON body.",
            };
          }
        } else if (!upstream.body) {
          assemblyFailure = {
            message: "The model provider returned an empty stream.",
            endedEarly: true,
          };
        } else {
          const reader = upstream.body.getReader();
          const stopReading = (): void => {
            void reader.cancel(controller.signal.reason).catch(() => undefined);
          };
          controller.signal.addEventListener("abort", stopReading, { once: true });
          const decoder = new TextDecoder();
          const sse = createSseParser();
          const overBudget = (): AttemptCost | null => {
            const partialUsage = usageParser.current();
            const outputTokens = Math.max(
              partialUsage?.outputTokens ?? 0,
              Math.ceil(streamedOutputChars / 4),
            );
            const runningCost = runningCostFor(outputTokens);
            if (
              capabilityHardLimitMicroCents === null ||
              runningCost <= capabilityHardLimitMicroCents
            ) {
              return null;
            }
            const partial = costOf(partialUsage, false);
            return {
              ...partial,
              chargedMicroCents: Math.max(partial.chargedMicroCents, runningCost),
            };
          };
          const take = (frames: readonly SseFrame[]): AttemptCost | null => {
            for (const frame of frames) {
              streamedOutputChars += outputTextLengthInFrame(protocol, frame);
              assembler.current.push(frame);
            }
            return overBudget();
          };
          const replyOutlivesStream = (): boolean => {
            if (assembler.current.progress() === "open") return false;
            const cause = controller.cause();
            return cause === null || cause === "idle" || cause === "duration";
          };
          let received = 0;
          try {
            while (true) {
              let chunk: ReadableStreamReadResult<Uint8Array>;
              try {
                controller.signal.throwIfAborted();
                chunk = await reader.read();
                controller.signal.throwIfAborted();
              } catch (error) {
                if (!replyOutlivesStream()) throw error;
                console.warn(
                  `[model-gateway] trace=${traceId} upstream=${upstreamLabel(served)} stream ended after a complete reply: ${controller.cause() ?? (error instanceof Error ? error.message : "unknown")}`,
                );
                break;
              }
              const { done, value } = chunk;
              if (done) {
                timing.mark("upstreamBodyComplete");
                break;
              }
              if (value.byteLength > 0) {
                firstUpstreamByte = true;
                timing.mark("firstUpstreamByte");
              }
              controller.touch();
              received += value.byteLength;
              if (received > MAX_UPSTREAM_STREAM_BYTES) {
                await reader.cancel("stream_too_large");
                assemblyFailure = {
                  message: "The model provider stream exceeded the size limit.",
                };
                break;
              }
              const text = decoder.decode(value, { stream: true });
              usageParser.pushText(text);
              const stop = take(sse.push(text));
              if (stop) {
                budgetStop = stop;
                controller.abort("budget");
                break;
              }
              if (assembler.current.progress() === "final") {
                timing.mark("upstreamBodyComplete");
                void reader.cancel("reply_complete").catch(() => undefined);
                break;
              }
            }
          } finally {
            controller.signal.removeEventListener("abort", stopReading);
            reader.releaseLock();
          }
          if (!budgetStop) {
            const tail = decoder.decode();
            if (tail) usageParser.pushText(tail);
            const stop = take([...(tail ? sse.push(tail) : []), ...sse.finish()]);
            if (stop) {
              budgetStop = stop;
              controller.abort("budget");
            } else if (!assemblyFailure) {
              const outcome = assembler.current.finish();
              if (outcome.ok) {
                assembled = outcome.body;
                nativeFinishReason = outcome.nativeFinishReason;
              } else {
                assemblyFailure = {
                  message: outcome.message,
                  detail: outcome.detail,
                  final: outcome.final,
                  providerError: outcome.providerError,
                  endedEarly: outcome.endedEarly,
                };
              }
            }
          }
        }
      } catch (error) {
        if (controller.cause() === null && !controller.signal.aborted) {
          brokeMidReply = true;
          assemblyFailure = {
            message: error instanceof Error ? error.message : "The provider's connection broke mid-reply.",
            providerError: true,
          };
        } else {
          controller.dispose();
          const failure = abortedError();
          const partialUsage = usageParser.finish();
          console.warn(
            `[model-gateway] trace=${traceId} upstream=${upstreamLabel(served)} stream read failed cause=${controller.cause() ?? (error instanceof Error ? error.message : "unknown")}`,
          );
          const stoppedOutcome = failure.code === "canceled" ? "aborted" : "failed";
          const cause = controller.cause();
          await finish(
            stoppedOutcome,
            firstUpstreamByte
              ? await stoppedCallCost(
                  partialUsage,
                  false,
                  stoppedOutcome,
                  cause === "client" ? "cancel" : cause === "idle" || cause === "duration" ? "timeout" : cause === "budget" ? "budget" : "broken_stream",
                )
              : nothingBilled,
            upstream.status,
            !firstUpstreamByte,
          );
          throw failure;
        }
      }

      if (budgetStop) {
        controller.dispose();
        await finish("failed", budgetStop, upstream.status, false);
        throw replyBudgetSpent();
      }

      usage = usageParser.finish();
      noteContentBlock(
        served,
        assembled ? contentBlockInReply(assembled) : contentBlockInError(assemblyFailure?.detail),
        upstream.status,
      );
      if (assembled && !hasReportedTokens(usage) && isMetaModel(served.route.resolvedModel)) {
        // A whole reply without usage: what it looked like, so a block a host marks in no documented way can be told apart.
        console.warn(
          JSON.stringify({
            event: "managed_reply_without_usage",
            traceId,
            host: upstreamLabel(served),
            protocol,
            recognised: blockedBy.has(upstreamLabel(served)),
            ...replyOutline(assembled, nativeFinishReason),
          }),
        );
      }
      if (assemblyFailure?.providerError || assemblyFailure?.endedEarly) {
        if (firstUpstreamByte) discardedProviderMicroCents += providerCostOf(served, usage, false);
        if (relayInput?.failure) {
          attemptAbort?.abort("failed_mid_reply");
          controller.dispose();
          await finish("failed", nothingBilled, upstream.status, true);
          throw relayInput.failure;
        }
        readmitOutrun();
        console.warn(
          `[model-gateway] trace=${traceId} upstream=${upstreamLabel(served)} ${brokeMidReply ? "connection broke" : assemblyFailure.endedEarly ? "stream ended early" : "provider error"} mid-reply: ${assemblyFailure.message} detail=${JSON.stringify(assemblyFailure.detail ?? null).slice(0, 2_000)} next=${pending.length > 0 ? upstreamLabel(pending[0]!) : "-"}`,
        );
        attemptAbort?.abort("failed_mid_reply");
        // An access refusal inside the stream pauses the host for this owner like a 403 would.
        if (streamedAccessRefusal(assemblyFailure.detail)) {
          noteHostRefusal(claims.sub, served, 403, assemblyFailure.message, deps.now());
        }
        if (served.route.resolvedModel === route.resolvedModel) {
          ownModelFailure = {
            provider: failureProvider(served),
            upstreamStatus: providerErrorStatus(assemblyFailure.detail),
            reason: "failed",
            injected: injectedFault(served) !== undefined,
          };
        }
        // The same refusal can come inside the stream, when the host took long to check the request.
        if (
          assemblyFailure.providerError &&
          !controller.signal.aborted &&
          (await repairFor(served, `${assemblyFailure.message} ${JSON.stringify(assemblyFailure.detail ?? null)}`))
        ) {
          pending.unshift(served);
        }
        if (!relayInput?.failure && pending.length > 0) {
          controller.touch();
          continue;
        }
        controller.dispose();
        await finish("failed", nothingBilled, upstream.status, true);
        throw relayInput?.failure ?? modelUnavailable(providerErrorStatus(assemblyFailure.detail));
      }
      controller.dispose();
      if (assemblyFailure || !assembled) {
        console.warn(
          `[model-gateway] trace=${traceId} upstream=${upstreamLabel(served)} assembly failed: ${assemblyFailure?.message ?? "unknown"} detail=${JSON.stringify(assemblyFailure?.detail ?? null).slice(0, 2_000)}`,
        );
        await finish(
          "failed",
          firstUpstreamByte
            ? await stoppedCallCost(usage, assemblyFailure?.final === true, "failed", "broken_stream")
            : nothingBilled,
          upstream.status,
          !firstUpstreamByte,
        );
        throw new GatewayError(
          502,
          "upstream_error",
          assemblyFailure?.message ??
            "The model provider stream could not be assembled.",
          { retryable: true, upstreamStatus: upstream.status },
        );
      }
      // Only a whole reply clears a host's refusals: one can answer 200 and refuse inside the stream.
      noteHostServed(claims.sub, served);
      break;
    }

    if (!relayInput?.failure && served.route.resolvedModel !== route.resolvedModel) {
      const ownFirst = upstreams.find(entryIsOwnModel) ?? upstreams[0]!;
      const paused = ordered.demoted.find(({ upstream }) => entryIsOwnModel(upstream));
      if (ownModelFailure?.region) {
        console.log(
          JSON.stringify({
            event: "managed_route_region_limited",
            traceId,
            model: route.resolvedModel,
            provider: ownModelFailure.provider,
            servedBy: served.route.resolvedModel,
          }),
        );
      } else if (ownModelFailure) {
        reportOwnModelUnavailable(ownModelFailure, served.route.resolvedModel);
      } else if (paused) {
        // The own model's host was paused for this owner and never called: nothing refused this
        // request, so it isn't counted as the model finding no provider. Its refusals were counted
        // when they happened, and the host is tried again once the pause ends.
        console.log(
          JSON.stringify({
            event: "managed_route_paused",
            traceId,
            model: route.resolvedModel,
            provider: failureProvider(paused.upstream),
            refusals: paused.host.refusals,
            servedBy: served.route.resolvedModel,
          }),
        );
      } else {
        // Every host of the own model was flagged as stalling and moved behind the fallbacks, so none
        // was called: that is a skip (answered at once), not a slow reply.
        const skippedOwn = unstalled.skipped.filter(({ upstream }) => entryIsOwnModel(upstream));
        const allSkipped = skippedOwn.length > 0 && skippedOwn.length === upstreams.filter(entryIsOwnModel).length;
        reportOwnModelUnavailable(
          {
            provider: failureProvider(allSkipped ? skippedOwn[0]!.upstream : ownFirst),
            upstreamStatus: null,
            reason: allSkipped ? "skipped" : "slow",
            injected: injectedFault(ownFirst) !== undefined,
          },
          served.route.resolvedModel,
        );
      }
    }

    const bodyText = JSON.stringify(assembled);
    timing.mark("assemblyComplete");
    const cost = costOf(usage, true);
    const settlement = await finish(
      "succeeded",
      cost,
      upstream.status,
      false,
      {
        status: upstream.status,
        body: bodyText,
      },
    );
    try {
      if (
        protocol === "openai-responses" &&
        args.continuation &&
        capturedContinuationBase &&
        typeof assembled.id === "string" &&
        assembled.id.length > 0 &&
        Array.isArray(assembled.output)
      ) {
        const replayItems = responseOutputToReplayItems(assembled.output);
        if (!holdsMarkerPrefix(replayItems)) {
          const combinedItemsBytes = appendEncodedInputItems(capturedContinuationBase.inputBytes, replayItems);
          if (combinedItemsBytes) {
            const inlinePayloads =
              pinnedPayloads !== null
                ? pinnedPayloads
                : inlineDataTee !== null
                  ? inlineDataTee.takeCapturedPayloads()
                  : new Map<string, Uint8Array>();
            if (inlinePayloads !== null) {
              args.continuation.setFromEncoded(
                claims.sub,
                claims.gen,
                assembled.id,
                capturedContinuationBase.baseSettingsBytes,
                combinedItemsBytes,
                deps.now(),
                inlinePayloads,
              );
            }
          }
        }
      }
    } catch {
      // Best-effort continuation caching; never fail a settled response.
    }
    if (!probe && hasReportedTokens(usage) && usage.inputTokens !== undefined) {
      deps.waitUntil(
        ownerRelayGate()
          .keepCachedInput({
            key: cachedInputKey,
            host: served.provider,
            model: served.route.resolvedModel,
            inputTokens: usage.inputTokens,
            cachedInputTokens: usage.cachedInputTokens ?? 0,
            estimatedInputTokens: estimate.inputTokens,
            now: deps.now(),
          })
          .then(
            () => undefined,
            () => undefined,
          ),
      );
    }
    console.log(
      `[model-gateway] trace=${traceId} agent=${agentType} requested=${route.requestedModel} resolved=${route.resolvedModel} provider=${served.provider}${usage?.host ? ` host=${JSON.stringify(usage.host)}` : ""}${fellBackFrom ? ` fallback_from=${fellBackFrom}` : ""}${served.route.resolvedModel !== route.resolvedModel ? ` fallback_model=${served.route.resolvedModel}` : ""}${hedged > 0 ? ` hedged=${hedged}` : ""} protocol=${protocol} effort=${sentEfforts.get(served) ?? "-"} in=${usage?.inputTokens ?? "-"} cached=${usage?.cachedInputTokens ?? "-"} written=${usage?.cacheWriteInputTokens ?? "-"} out=${usage?.outputTokens ?? "-"} status=${upstream.status} ratelimit=${upstreamRateLimit(upstream.headers)} charged=${cost.chargedMicroCents} basis=${cost.basis} attempt=${attemptNumber} max_output=${upstreamMaxOutputTokens ?? "-"} held=${heldMicroCents} reported=${usage ? 1 : 0} ledger_settled=${settlement ? (settlement.ok ? 1 : 0) : "-"} ledger_spent=${settlement?.spentMicroCents ?? "-"} ledger_reserved=${settlement?.reservedMicroCents ?? "-"} hop1_bytes=${hop1Bytes}${continued ? ` continued=1 hop2_bytes=${hop2Bytes}` : ""} ms=${deps.now() - startedAt}`,
    );
    return new Response(bodyText, {
      status: upstream.status,
      headers: {
        "cache-control": "no-store",
        "content-type": "application/json; charset=utf-8",
        [GATEWAY_TRACE_HEADER]: traceId,
      },
    });
  } finally {
    releaseShapings();
    releaseEdgeCalls();
    relayBody.forget();
    if (held && !heldSettled) {
      const reservation = held;
      const settlement: RelaySettlement = terminalSettlement ?? {
        chargedMicroCents: 0,
        refundRequest: !firstUpstreamByte,
      };
      try {
        await timing.measure("ledgerSettlementMs", () =>
          reservation.settle(settlement),
        );
      } catch (error) {
        console.error(
          `[model-gateway] trace=${traceId} ledger ${terminalSettlement ? "settlement retry" : "release"} failed: ${error instanceof Error ? error.message : "unknown"}`,
        );
        if (terminalSettlement) {
          try {
            await reservation.queueRepair(terminalSettlement);
          } catch (repairError) {
            console.error(
              `[model-gateway] trace=${traceId} ledger repair not queued request=${requestId}: ${repairError instanceof Error ? repairError.message : "unknown"}`,
            );
          }
        }
      }
    }
    if (tierHold && (!tierHold.reserved || tierActualMicroCents !== null || !providerDispatched)) {
      const hold = tierHold;
      try {
        await timing.measure("tierSettlementMs", () =>
          ownerGate.finishTierHold({
            audience: hold.audience,
            holdId: hold.holdId,
            actualMicroCents: hold.reserved ? tierActualMicroCents : null,
          }),
        );
      } catch (error) {
        console.error(
          `[model-gateway] trace=${traceId} tier settlement failed hold=${hold.holdId}: ${error instanceof Error ? error.message : "unknown"}`,
        );
      }
    }
    try {
      if (ownerAdmissionHeld)
        await timing.measure("ownerReleaseMs", () =>
          ownerGate.releaseRelay(requestId),
        );
    } catch (error) {
      console.error(
        `[model-gateway] trace=${traceId} owner gate release failed: ${error instanceof Error ? error.message : "unknown"}`,
      );
    }
  }
  } finally {
    if (relayInput?.failure) console.warn(JSON.stringify({ event: "relay_input_lost", traceId }));
    releasePinnedImages();
    imageCapture?.release();
  }
};
