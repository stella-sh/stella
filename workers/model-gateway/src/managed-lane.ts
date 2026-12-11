import {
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
  MANAGED_MODEL_EFFORT_MIN_OUTPUT_TOKENS,
  MANAGED_MODEL_FALLBACKS,
  MANAGED_MODEL_OPENROUTER_ROUTING,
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
import { reportRouteUnavailable, type RouteFailureReason } from "./gates/route-health.js";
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
  inlineStoredImages,
  mayCarryStoredImages,
  providerFetchesImageUrls,
} from "./stored-images.js";
import {
  estimateRequestTokens,
  requestedModelFromGooglePath,
  type TokenEstimate,
} from "@stella/model-catalog/request-estimate";
import {
  bodyForUpstream,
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
  readJsonObject,
  requestIdFrom,
  type GatewayDeps,
} from "./request-util.js";
import {
  assertAgentTypeAllowed,
  lighterManagedRoute,
  managedRouteFor,
  PROTOCOLS_BY_PROVIDER,
  resolveManagedRoute,
  type ManagedRoute,
} from "./resolve.js";
import type { SharedGatewayConfigStore } from "./shared-config.js";
import { logUnreconciled } from "./usage-outbox.js";

export const GATEWAY_REPLAY_HEADER = "x-stella-gateway-replay" as const;

/**
 * Waits before re-sending a provider call that was refused before any of it
 * reached the caller (a 429 or a passing 5xx). Only the last candidate retries:
 * with another host or model left, moving on is quicker than waiting.
 */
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
/** A candidate still without reply data after this long is dropped as dead. */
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
const SILENT_WHILE_REASONING_PROVIDERS: ReadonlySet<ManagedGatewayProvider> = new Set(["meta"]);
const SILENT_REASONING_HEDGE_BASE_MS = 45_000;
const SILENT_REASONING_GIVE_UP_BASE_MS = 600_000;
/**
 * Google Vertex's endpoint for Meta's Muse models (behind OpenRouter) sends its first data 2-5 s in
 * (dev 2026-12-04), so the usual 1.5 s wait started the next model beside it and Muse Ember, quick
 * to answer, served instead of OpenRouter's Muse Spark.
 */
const SLOW_START_HEDGE_BASE_MS = 10_000;
const slowToStart = (candidate: { provider: ManagedGatewayProvider; host?: string; route: { resolvedModel: string } }): boolean =>
  candidate.provider === "openrouter" &&
  candidate.host?.startsWith("google-vertex") === true &&
  candidate.route.resolvedModel.startsWith("meta/");
/** At most this many candidates in flight for one request at once; past it the longest-waiting one is dropped. */
const MAX_LIVE_UPSTREAM_ATTEMPTS = 3;
/** The `fail=<host>:hang` test fault: a candidate that accepts the call and never answers. */
const INJECTED_HANG = -1;
/** `fail=<host>:eof`: a streamed reply whose connection closes cleanly part-way, with no finish. */
const INJECTED_EOF = -2;
/** `fail=<host>:slow`: the real call, sent only after INJECTED_SLOW_MS (a host slower than the hedge wait). */
const INJECTED_SLOW = -3;
const INJECTED_SLOW_MS = 3_000;
const INJECTED_KINDS: Record<string, number> = { hang: INJECTED_HANG, eof: INJECTED_EOF, slow: INJECTED_SLOW };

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

/** The HTTP status a provider's error chunk names (`error.code` 502, "429"), if any. */
const providerErrorStatus = (detail: unknown): number | null => {
  const error = detail && typeof detail === "object" ? (detail as Record<string, unknown>).error : null;
  const code = error && typeof error === "object" ? Number((error as Record<string, unknown>).code) : NaN;
  return Number.isInteger(code) && code >= 400 && code <= 599 ? code : null;
};

/** Reads an OpenRouter 404 to tell "no pinned host serves it now" from other 404s, keeping the body. */
const withNoServingHostMark = async (
  response: Response,
  provider: string,
  marked: WeakSet<Response>,
): Promise<Response> => {
  if (provider !== "openrouter" || response.status !== 404) return response;
  const text = await response.text().catch(() => "");
  const copy = new Response(text, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
  if (OPENROUTER_NO_SERVING_HOST.test(text)) marked.add(copy);
  return copy;
};

/** How long to wait before the next try: the provider's Retry-After when it is short, else the default. */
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

/**
 * One place that can serve the request, with the key the gateway holds for it: a provider of the
 * request's model, or, when Stella picked the model, of a fallback model (`route` says which).
 */
type ManagedUpstream = {
  provider: ManagedGatewayProvider;
  apiKey: string;
  longContext?: ManagedModelFallback["longContext"];
  route: ManagedRoute;
  /** The one OpenRouter endpoint it is pinned to, so the gateway moves past a dead one itself. */
  host?: string;
};

/** How a candidate is named in logs: its provider, model and OpenRouter host. */
const upstreamLabel = (upstream: ManagedUpstream): string =>
  `${upstream.provider}${upstream.host ? `/${upstream.host}` : ""}:${upstream.route.resolvedModel}`;

/**
 * Dev-only switches (the dev gateway sets STELLA_TEST_ACCOUNTS): `x-stella-test-upstreams:
 * order=meta,openrouter;fail=openrouter:429;or=meta` puts those providers first, answers a
 * provider's calls with that status instead of sending them (`:200` is a streamed reply that
 * fails mid-way, as OpenRouter reports it; `:eof` closes part-way with no finish; `:hang` never
 * answers; `:slow` sends the real call 3 s late), and replaces the request's
 * model's OpenRouter endpoints with those, to prove fallbacks and replays for real. A `fail`
 * entry names a provider (`openrouter`), an OpenRouter endpoint (`deepinfra/fp8`) or a model
 * (`deepseek/deepseek-v4.1-flash`). A request without the header
 * takes the owner's stored switches (`OwnerRelayGate.setTestUpstreams`, set for a test
 * account through cloud-builder's admin API), so cloud turns can be steered too.
 */
export const TEST_UPSTREAMS_HEADER = "x-stella-test-upstreams";

type UpstreamTestControls = {
  order: readonly string[];
  fail: ReadonlyMap<string, number>;
  openRouterEndpoints: readonly string[];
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
  const fail = new Map<string, number>();
  for (const part of raw.split(";")) {
    const [key, value = ""] = part.split("=").map((piece) => piece.trim());
    if (key === "order") order = value.split(",").map((name) => name.trim()).filter(Boolean);
    if (key === "or") openRouterEndpoints = value.split(",").map((name) => name.trim()).filter(Boolean);
    if (key === "fail") {
      for (const entry of value.split(",")) {
        const [provider, status] = entry.split(":").map((piece) => piece.trim());
        const code: number = (status ? INJECTED_KINDS[status] : undefined) ?? Number(status);
        if (provider && Number.isInteger(code) && ((code >= 400 && code <= 599) || code === 200 || code < 0)) fail.set(provider, code);
      }
    }
  }
  return { order, fail, openRouterEndpoints };
};

/**
 * Where the request can be served, in order: each provider of the request's model (its own, then
 * its same-price fallbacks), with OpenRouter split into one candidate per pinned endpoint; then,
 * when Stella picked the model, the same for each of its fallback models. Each only when the
 * gateway has its key.
 */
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
    ...(isStellaPickedModel(args.route.requestedModel)
      ? (STELLA_PICKED_MODEL_FALLBACKS[args.route.resolvedModel] ?? []).map((config) =>
          managedRouteFor(args.route.requestedModel, config),
        )
      : []),
  ].filter(
    (route, index) =>
      index === 0 ||
      (route.protocol === args.protocol && PROTOCOLS_BY_PROVIDER[route.provider].includes(args.protocol)),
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
const sharedPromptCacheKey = async (json: Record<string, unknown>): Promise<string> => {
  const messages = Array.isArray(json.messages) ? (json.messages as unknown[]) : [];
  const first = messages[0] as { content?: unknown } | undefined;
  const opening = JSON.stringify(first?.content ?? "").slice(0, 4_096);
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
const shapeForMetaDirect = async (body: string): Promise<string> => {
  const json = JSON.parse(body) as Record<string, unknown>;
  const messages = Array.isArray(json.messages) ? (json.messages as unknown[]) : [];
  for (const message of messages) {
    if (message && typeof message === "object") {
      delete (message as Record<string, unknown>).reasoning_details;
    }
  }
  if (typeof json.prompt_cache_key !== "string") json.prompt_cache_key = await sharedPromptCacheKey(json);
  json.prompt_cache_retention = "24h";
  return JSON.stringify(json);
};

/** OpenRouter sends a Meta model's calls with one `prompt_cache_key` to the endpoint replica that holds it. */
const shapeForOpenRouterMeta = async (body: string): Promise<string> => {
  const json = JSON.parse(body) as Record<string, unknown>;
  if (typeof json.prompt_cache_key === "string") return body;
  json.prompt_cache_key = await sharedPromptCacheKey(json);
  return JSON.stringify(json);
};

/** The reasoning effort a shaped body asks for (`reasoning_effort`, `reasoning.effort` or Anthropic's), or "-". */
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

/** `req=<remaining>/<limit> tok=<remaining>/<limit>` from a provider's x-ratelimit-* headers, or "-". */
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
/** Output (reasoning included) a request sharing its capability with others in flight is still given room for. */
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

/** The request without the client's own output caps, so the catalog's ceiling fills in. */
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
      // A cap that isn't a number would slip past the clamp above: drop it.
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
  const body = bodyForUpstream(
    {
      requestJson: streamingRequestJson(clamped, args.protocol),
      resolvedModel: args.route.resolvedModel,
      upstreamModel: args.route.upstreamModel,
      serviceTier: args.route.config.serviceTier,
      managedReasoningEffort: getManagedReasoningEffort(args.route.config),
      // Stella picked the model (stella/default or a mode): its catalog effort, not the client's.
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
  return { url, headers, body, maxOutputTokens };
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

/** An attempt's cost to the user, and when another model served it, what it cost Stella. */
type LaneCost = AttemptCost & { providerMicroCents?: number };

/** How the request's own model failed, for its operator alert. */
type OwnModelFailure = {
  provider: string;
  upstreamStatus: number | null;
  /** Refused (429/5xx), failed (connection or reply broke), or slow (outwaited or outrun by a fallback). */
  reason: RouteFailureReason;
  injected: boolean;
};

export const attemptCost = (args: {
  model: string;
  price: TokenPriceConfig;
  usage: RelayUsage | null;
  inputTokens: number;
  streamedOutputTokens: number;
  complete: boolean;
}): AttemptCost => {
  const seen = { inputTokens: args.inputTokens, outputTokens: Math.max(0, args.streamedOutputTokens) };
  const tokens = usageTokens(args.usage, seen, args.complete);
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
      cachedInputTokens: usage?.cachedInputTokens,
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

/**
 * Holds a request's estimate against its tier's shared hourly and daily
 * ceilings under an identity of its own, through the owner's gate, which
 * keeps the cancel or settlement owed for it until the tier gate has it.
 */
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

/**
 * Names a conversation from what never changes in it: the prompt cache key when
 * the client sends one, otherwise the agent type, system prompt and opening
 * messages. Compaction rewrites the opening, so it starts a new conversation.
 */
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

type ManagedRelayArgs = {
  request: Request;
  env: Env;
  deps: GatewayDeps;
  traceId: string;
  auth: AuthenticatedCapability;
  protocol: GatewayProtocol;
  timing: RelayTiming;
  ownerAccounting?: OwnerRelayAccounting;
  configStorage?: GatewayConfigStorage;
  sharedConfig?: SharedGatewayConfigStore;
  ownerEnforcement?: (
    ownerId: string,
    now: number,
  ) => Promise<OwnerEnforcementAdmission>;
};

/**
 * The managed lane is request/response: the provider request has ended and
 * been billed by the time the complete object is returned.
 */
export const handleManagedRelay = async (args: ManagedRelayArgs): Promise<Response> => {
  const { request, env, deps, traceId, protocol, timing } = args;
  const { claims, probe } = args.auth;
  const startedAt = deps.now();
  const pathname = new URL(request.url).pathname;
  const { requestId } = requestIdFrom(request);
  const deviceKeyHash = await timing.measure("dpopMs", () =>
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
  let predictedRequestJson:
    | Awaited<ReturnType<typeof readJsonObject>>
    | undefined;
  const predictedRevision = request.headers.get(GATEWAY_MODEL_REVISION_HEADER);
  if (predictedRevision !== null) {
    predictedRequestJson = await readJsonObject(request);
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
        : typeof predictedRequestJson.model === "string"
          ? predictedRequestJson.model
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
    const networkGate = env.NETWORK_GATE.get(
      env.NETWORK_GATE.idFromName(ipHash),
    );
    const admission = await networkGate.admitRelay({
      audience: claims.audience,
      capShare: networkCapShare,
    });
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
  const accounting = probe
    ? null
    : relayAccounting(env, claims, ownerGate, {
        audience: claims.audience,
        throttled: enforcement.throttled,
      });
  let ownerAdmissionHeld = false;
  if (accounting?.authority !== "owner") {
    const ownerAdmission = await timing.measure("ownerAdmissionMs", () =>
      ownerGate.admitRelay({
        audience: claims.audience,
        requestId,
        throttled: enforcement.throttled,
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
  // The settlement computed for this attempt's outcome; cleanup retries exactly this, never a zero release.
  let terminalSettlement: RelaySettlement | null = null;
  let firstUpstreamByte = false;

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

    const requestJson = predictedRequestJson ?? (await readJsonObject(request));
    if (requestJson.stream === true) {
      throw new GatewayError(
        400,
        "stream_unsupported",
        "The managed lane is request/response; send stream: false and receive the complete object.",
      );
    }

    let requestedModel =
      typeof requestJson.model === "string" ? requestJson.model : undefined;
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
    if (lighter) {
      // One model per conversation: the client's descriptor stays the plan's
      // model, and the swap to the lighter one happens only here.
      const key = await conversationKeyFor(requestJson, agentType, claims.turn?.conversationId);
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
    const cappedRequestJson = clampOutputTokens({
      // When Stella picked the model, its catalog sets the reply's room: a desktop without the
      // model's descriptor asks a flat 16,384, below what the catalog effort (Muse Spark high:
      // 24,576) needs, which would quietly run it lower. The hold below still caps it.
      requestJson: stellaPicked && modelCeiling !== undefined ? withoutOutputCaps(requestJson) : requestJson,
      protocol,
      audience: claims.audience,
      modelCeiling,
    });
    const estimate = estimateRequestTokens(cappedRequestJson);
    const maxOutputTokens =
      declaredMaxOutputTokens(cappedRequestJson) ?? ASSUMED_MAX_OUTPUT_TOKENS;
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
    // A usable reply for a model Stella picked has room for its catalog effort, so a request with
    // the capability to itself isn't quietly run at lower effort.
    const catalogEffort = stellaPicked
      ? parseReasoningEffortLevel(getManagedReasoningEffort(route.config))
      : undefined;
    const usableReplyOutputTokens = Math.max(
      USABLE_REPLY_OUTPUT_TOKENS,
      catalogEffort
        ? (MANAGED_MODEL_EFFORT_MIN_OUTPUT_TOKENS[route.resolvedModel] ?? REASONING_EFFORT_MIN_OUTPUT_TOKENS)[catalogEffort]
        : 0,
    );
    if (!(maxCostMicroCents > 0)) {
      throw new GatewayError(
        500,
        "internal",
        `Model "${route.resolvedModel}" has a non-positive price.`,
      );
    }

    const testControls = await upstreamTestControls(request, env, claims.sub);
    const upstreams = managedUpstreams({ route, protocol, env, testControls });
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
            { retryable: true },
          );
        case "budget_exhausted": {
          // Clients re-mint on this code. Two different causes share it:
          // other requests on this capability hold what's left (wait a moment),
          // or this request alone needs more than the whole capability was
          // granted (a long conversation's input). The second is not "too many
          // requests": the amount it needs goes back so the client's re-mint
          // asks for a grant that fits it.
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
        // Clients re-mint on request_limit, which is what a replaced capability needs.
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
    let inlinedRequestJson: Promise<Record<string, unknown>> | undefined;
    const requestJsonFor = (
      provider: ManagedGatewayProvider,
    ): Promise<Record<string, unknown>> => {
      if (
        providerFetchesImageUrls(provider) ||
        !mayCarryStoredImages(JSON.stringify(cappedRequestJson))
      ) {
        return Promise.resolve(cappedRequestJson);
      }
      inlinedRequestJson ??= inlineStoredImages(cappedRequestJson, {
        fetch: deps.fetch,
        backendOrigin: env.STELLA_BACKEND_URL,
      }).then((images) => {
        if (images.inlined > 0 || images.failed > 0) {
          console.log(
            `[model-gateway] trace=${traceId} provider=${provider} stored_images_inlined=${images.inlined} failed=${images.failed}`,
          );
        }
        return images.json;
      });
      return inlinedRequestJson;
    };
    /** The reasoning effort each candidate was sent, for the charge log. */
    const sentEfforts = new Map<ManagedUpstream, string>();
    const shapeFor = async (
      upstream: ManagedUpstream,
    ): Promise<ShapedUpstreamRequest> => {
      const shapedRequest = shapeUpstreamRequest({
        request,
        protocol,
        route: {
          ...upstream.route,
          provider: upstream.provider,
          upstreamModel: toProviderNativeModel(upstream.route.resolvedModel, upstream.provider),
        },
        requestJson: await requestJsonFor(upstream.provider),
        apiKey: upstream.apiKey,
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
      sentEfforts.set(upstream, sentReasoningEffort(shapedRequest.body));
      if (protocol !== "openai-completions") return shapedRequest;
      if (upstream.provider === "meta") {
        return { ...shapedRequest, body: await shapeForMetaDirect(shapedRequest.body) };
      }
      if (upstream.provider === "openrouter" && upstream.route.resolvedModel.startsWith("meta/")) {
        return { ...shapedRequest, body: await shapeForOpenRouterMeta(shapedRequest.body) };
      }
      return shapedRequest;
    };
    // The candidate that answered: the model's own first host, or a later one after it refused.
    let served = upstreams[0]!;
    // Set only when an earlier candidate refused or was outrun, so a test-pinned order isn't called a fallback.
    let fellBackFrom: string | undefined;
    const shapedRequests = new Map<ManagedUpstream, Promise<ShapedUpstreamRequest>>();
    const shapedFor = (upstream: ManagedUpstream): Promise<ShapedUpstreamRequest> => {
      let shapedRequest = shapedRequests.get(upstream);
      if (!shapedRequest) {
        shapedRequest = shapeFor(upstream);
        shapedRequests.set(upstream, shapedRequest);
      }
      return shapedRequest;
    };
    const shaped = await shapedFor(served);
    const upstreamMaxOutputTokens = shaped.maxOutputTokens;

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
        // A refusal added nothing; a lost answer is canceled by cleanup.
        if (isGatewayError(error)) tierHold = null;
        throw error;
      }
    }

    const tariffVersion = `models@${new Date(config.snapshot.updatedAt).toISOString()}`;
    const finish = async (
      outcome: GatewayUsageOutcome,
      cost: LaneCost,
      upstreamStatus: number | undefined,
      refundRequest: boolean,
      result?: RelaySettlement["result"],
    ): Promise<LedgerSettleResult | null> => {
      const chargedMicroCents = cost.chargedMicroCents;
      tierActualMicroCents = chargedMicroCents;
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
            // The model that served it (a fallback's own SKU), though the user pays the requested one's tariff.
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
            // What the providers billed Stella: this attempt's own cost plus every discarded one's.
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
    /** What one candidate's attempt cost Stella: its provider's reported cost, else its own model's tariff. */
    const providerCostOf = (candidate: ManagedUpstream, usage: RelayUsage | null, complete: boolean): number => {
      const ownModel = candidate.route.resolvedModel === route.resolvedModel;
      const cost = attemptCost({
        model: candidate.route.resolvedModel,
        price: ownModel ? price : (config.priceFor(candidate.route.resolvedModel) ?? price),
        usage,
        inputTokens: estimate.inputTokens,
        streamedOutputTokens: Math.ceil(streamedOutputChars / 4),
        complete,
      });
      const tier = candidate.longContext;
      return cost.basis === "estimated" && tier && cost.tokens.inputTokens > tier.aboveInputTokens
        ? Math.round(cost.chargedMicroCents * tier.multiplier)
        : cost.chargedMicroCents;
    };
    /** Provider cost of replies that failed part-way and were thrown away (never charged to the user). */
    let discardedProviderMicroCents = 0;
    const costOf = (usage: RelayUsage | null, complete: boolean): LaneCost => {
      // A fallback model is charged at the request's own model's tariff from the tokens it
      // served, never at its own reported cost, so an outage never costs the user more.
      const crossModel = served.route.resolvedModel !== route.resolvedModel;
      const tariffUsage = crossModel && usage ? { ...usage, costMicroCents: undefined } : usage;
      const cost = attemptCost({
        model: route.resolvedModel,
        price,
        usage: tariffUsage,
        inputTokens: estimate.inputTokens,
        streamedOutputTokens: Math.ceil(streamedOutputChars / 4),
        complete,
      });
      // A provider that bills the whole request higher past a long-context threshold
      // reports no cost of its own, so its tier is applied here.
      const tier = crossModel ? undefined : served.longContext;
      const charged =
        cost.basis === "estimated" && tier && cost.tokens.inputTokens > tier.aboveInputTokens
          ? { ...cost, chargedMicroCents: Math.round(cost.chargedMicroCents * tier.multiplier) }
          : cost;
      return crossModel ? { ...charged, providerMicroCents: providerCostOf(served, usage, complete) } : charged;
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
          return new GatewayError(
            402,
            "budget_exhausted",
            "This capability's spending budget is exhausted.",
            quotaErrorOptions({ scope: "capability", now: deps.now() }),
          );
        default:
          return new GatewayError(
            502,
            "upstream_error",
            "The model provider connection failed.",
            { retryable: true },
          );
      }
    };

    /** The fault a dev test switch injects for this candidate: by OpenRouter endpoint, model or provider. */
    const injectedFault = (candidate: ManagedUpstream): number | undefined =>
      testControls
        ? ((candidate.host !== undefined ? testControls.fail.get(candidate.host) : undefined) ??
          testControls.fail.get(candidate.route.resolvedModel) ??
          testControls.fail.get(candidate.provider))
        : undefined;
    /** How the request's own model last failed, for the operator alert when a fallback model served. */
    let ownModelFailure: OwnModelFailure | null = null;
    /**
     * Logs a failure of the request's model and counts it toward its operator alert: every one of
     * its hosts refused (429 or a passing 5xx), failed or couldn't be reached. `servedBy` is the
     * fallback model that answered instead, if one did.
     */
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
        servedBy: servedBy ?? null,
        injected: failure.injected,
        at: deps.now(),
      });
    };

    /**
     * Nothing could serve the request after the retries and fallbacks: Stella's own plain refusal
     * instead of the last provider's raw error, logged and counted toward the model's operator
     * alert. It names the model only when the user chose it; when Stella picked it, the user just
     * reads that Stella couldn't answer and can try again. Nothing is charged for it.
     */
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
    /** Responses that mean "no host will serve this right now" though their status isn't 429/5xx. */
    const noServingHost = new WeakSet<Response>();
    /** This candidate refused for now (after any retries of its own): the next one may serve it. */
    const refusedForNow = (response: Response): boolean =>
      upstreamRetryable(response.status) || noServingHost.has(response);
    const sendUpstream = async (candidate: ManagedUpstream, signal: AbortSignal): Promise<Response> => {
      const injected = injectedFault(candidate);
      if (injected === INJECTED_HANG) {
        return new Promise<Response>((_resolve, reject) => {
          if (signal.aborted) reject(signal.reason);
          else signal.addEventListener("abort", () => reject(signal.reason), { once: true });
        });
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
      const shapedRequest = await shapedFor(candidate);
      const response = await deps.fetch(shapedRequest.url, {
        method: "POST",
        headers: shapedRequest.headers,
        body: shapedRequest.body,
        signal,
      });
      return withNoServingHostMark(response, candidate.provider, noServingHost);
    };
    /** Sends to one candidate; the last one re-sends a refusal after a short wait. */
    const sendWithRetries = async (
      candidate: ManagedUpstream,
      signal: AbortSignal,
      retries: boolean,
    ): Promise<Response> => {
      let response = await sendUpstream(candidate, signal);
      if (!retries) return response;
      for (const [index, fallbackMs] of UPSTREAM_RETRY_DELAYS_MS.entries()) {
        if (response.ok || !upstreamRetryable(response.status)) break;
        const delayMs = upstreamRetryDelayMs(response, fallbackMs);
        console.warn(
          `[model-gateway] trace=${traceId} upstream=${upstreamLabel(candidate)} upstream status=${response.status} retry=${index + 1} wait_ms=${delayMs}`,
        );
        await response.body?.cancel().catch(() => undefined);
        await waitUnlessAborted(delayMs, signal);
        controller.touch();
        response = await sendUpstream(candidate, signal);
      }
      return response;
    };

    /** How one candidate's call opened: with reply data, refused for now, or failed outright. */
    type Opening =
      | { kind: "open"; response: Response }
      | { kind: "refused"; response: Response }
      | { kind: "failed"; error: unknown };
    /**
     * Sends to `candidate` and waits for its first reply data (a stream's first `data:` frame; a
     * whole body or a final error as it is), handing back a response that still holds every byte.
     */
    const openCandidate = async (
      candidate: ManagedUpstream,
      signal: AbortSignal,
      retries: boolean,
    ): Promise<Opening> => {
      let response: Response;
      try {
        response = await sendWithRetries(candidate, signal, retries);
      } catch (error) {
        return { kind: "failed", error };
      }
      if (!response.ok) {
        // Our own key or model access refused (401/403/404) is this host's problem, not the
        // request's: move on while another host is left; the last one answers as it is.
        const hostRefused = !retries && [401, 403, 404].includes(response.status);
        return refusedForNow(response) || hostRefused ? { kind: "refused", response } : { kind: "open", response };
      }
      const contentType = response.headers.get("content-type") ?? "";
      if (!response.body || !/text\/event-stream/iu.test(contentType)) return { kind: "open", response };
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

    /** How long `candidate` may send nothing before another starts beside it, and before it is dropped. */
    const firstDataWaits = (candidate: ManagedUpstream): { hedgeAfterMs: number; giveUpAfterMs: number } => {
      const silent = SILENT_WHILE_REASONING_PROVIDERS.has(candidate.provider);
      return {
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
    /** Candidates not yet tried, in order. */
    const pending: ManagedUpstream[] = [...upstreams];
    /**
     * Candidates ended before they had answered because another sent reply data first. If that
     * reply then fails, each goes back in line once: it may have been the healthy one.
     */
    const outrun: ManagedUpstream[] = [];
    const readmitted = new Set<ManagedUpstream>();
    const readmitOutrun = (): void => {
      const back = outrun.splice(0).filter((candidate) => !readmitted.has(candidate));
      for (const candidate of back) readmitted.add(candidate);
      pending.unshift(...back);
      pending.sort((a, b) => upstreams.indexOf(a) - upstreams.indexOf(b));
    };
    /** Candidates started beside a slower one, for the charge log. */
    let hedged = 0;
    /** Ends a call that lost the race or gave up. */
    let attemptAbort: AbortController | null = null;
    /**
     * Opens the next candidates until one has reply data: each in order, the next started at once
     * when one refuses or fails, or beside it when it has sent nothing for its `hedgeAfterMs`. The
     * first with data wins and the rest are ended. With none left, the last refusal (or failure).
     */
    const openNext = async (): Promise<
      | { kind: "open"; candidate: ManagedUpstream; response: Response; abort: AbortController }
      | { kind: "exhausted"; last: Opening; candidate: ManagedUpstream }
    > => {
      type Live = {
        candidate: ManagedUpstream;
        abort: AbortController;
        giveUp: ReturnType<typeof setTimeout>;
        startedAt: number;
        done: Promise<{ live: Live; opening: Opening }>;
      };
      const live = new Set<Live>();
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
        const entry: Live = {
          candidate,
          abort,
          giveUp: setTimeout(() => abort.abort("first_data_timeout"), firstDataWaits(candidate).giveUpAfterMs),
          startedAt: deps.now(),
          done: undefined as unknown as Live["done"],
        };
        entry.done = openCandidate(candidate, abort.signal, pending.length === 0).then(
          (opening) => ({ live: entry, opening }),
        );
        live.add(entry);
        newestStartedAt = deps.now();
        newestHedgeAfterMs = firstDataWaits(candidate).hedgeAfterMs;
      };
      const end = (entry: Live, reason: string): void => {
        clearTimeout(entry.giveUp);
        live.delete(entry);
        entry.abort.abort(reason);
      };
      start();
      let last: { opening: Opening; candidate: ManagedUpstream } | null = null;
      let lastRefusal: { opening: Opening & { kind: "refused" }; candidate: ManagedUpstream } | null = null;
      while (true) {
        const mayHedge = pending.length > 0;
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
          console.warn(
            `[model-gateway] trace=${traceId} upstream=${[...live].map((entry) => upstreamLabel(entry.candidate)).join(",")} no_data_ms=${newestHedgeAfterMs} hedge=${upstreamLabel(pending[0]!)}`,
          );
          hedged += 1;
          // At the cap, the one waiting longest (several waits without a byte) makes room.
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
        live.delete(entry);
        if (opening.kind === "open") {
          for (const other of [...live]) {
            end(other, "outrun");
            if (!readmitted.has(other.candidate)) outrun.push(other.candidate);
          }
          if (lastRefusal) await lastRefusal.opening.response.body?.cancel().catch(() => undefined);
          return { kind: "open", candidate: entry.candidate, response: opening.response, abort: entry.abort };
        }
        const following = pending.length > 0 ? upstreamLabel(pending[0]!) : "-";
        const status = opening.kind === "refused" ? opening.response.status : null;
        console.warn(
          `[model-gateway] trace=${traceId} upstream=${upstreamLabel(entry.candidate)} ${
            opening.kind === "refused"
              ? `upstream status=${opening.response.status}`
              : `upstream failed cause=${entry.abort.signal.aborted ? String(entry.abort.signal.reason) : opening.error instanceof Error ? opening.error.message : "unknown"}`
          } next=${live.size > 0 ? "in_flight" : following}`,
        );
        if (entryIsOwnModel(entry.candidate)) {
          ownModelFailure = {
            provider: failureProvider(entry.candidate),
            upstreamStatus: status,
            reason: opening.kind === "refused" ? "refused" : "failed",
            injected: injectedFault(entry.candidate) !== undefined,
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
        if (live.size === 0 && pending.length === 0) {
          const final = lastRefusal ?? last;
          return { kind: "exhausted", last: final.opening, candidate: final.candidate };
        }
        // The next starts at once unless one still in flight is within its own wait.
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
    let usage: RelayUsage | null = null;
    // Each pass opens the next candidates and reads the winner's whole reply; a reply that fails
    // part-way moves on to the next candidate while one is left (the caller has seen none of it).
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
        // Nothing could be reached (every candidate's connection failed or it never answered):
        // the model is unavailable, unlike a client cancel, idle timeout, duration cap or budget stop.
        const unreachable = providerDispatched && controller.cause() === null && !isGatewayError(error);
        const failure = unreachable ? modelUnavailable(null) : abortedError();
        console.warn(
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
        // The provider's own words, so a refusal's cause is visible later (keys scrubbed).
        console.warn(
          `[model-gateway] trace=${traceId} upstream=${upstreamLabel(served)} upstream status=${upstream.status} body=${JSON.stringify(body).slice(0, 800)}`,
        );
        usageParser.pushText(text);
        const errorUsage = usageParser.finish();
        // Every candidate refused for now: the model is unavailable and nothing is charged, even
        // when the last refusal reported tokens.
        const unavailable = refusedForNow(upstream);
        await finish(
          "failed",
          !unavailable && hasReportedTokens(errorUsage) ? costOf(errorUsage, true) : nothingBilled,
          upstream.status,
          unavailable || !hasReportedTokens(errorUsage),
        );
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
        // Every candidate still refused after the retries and fallbacks above.
        if (unavailable) throw modelUnavailable(upstream.status);
        return jsonResponse(upstream.status, body, traceId);
      }

      assembler.current = assemblerFor(protocol);
      const contentType = upstream.headers.get("content-type") ?? "";
      const isJson =
        /application\/json/iu.test(contentType) &&
        !/text\/event-stream/iu.test(contentType);
      assembled = null;
      let assemblyFailure: {
        message: string;
        detail?: unknown;
        final?: boolean;
        providerError?: boolean;
        endedEarly?: boolean;
      } | null = null;
      let budgetStop: AttemptCost | null = null;
      /** The connection broke part-way (not a cancel, timeout or budget stop). */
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
          let received = 0;
          try {
            while (true) {
              controller.signal.throwIfAborted();
              const { done, value } = await reader.read();
              controller.signal.throwIfAborted();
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
              if (outcome.ok) assembled = outcome.body;
              else {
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
          await finish(
            failure.code === "canceled" ? "aborted" : "failed",
            firstUpstreamByte ? costOf(partialUsage, false) : nothingBilled,
            upstream.status,
            !firstUpstreamByte,
          );
          throw failure;
        }
      }

      if (budgetStop) {
        controller.dispose();
        await finish("failed", budgetStop, upstream.status, false);
        throw new GatewayError(
          402,
          "budget_exhausted",
          "This capability's spending budget is exhausted.",
          quotaErrorOptions({ scope: "capability", now: deps.now() }),
        );
      }

      usage = usageParser.finish();
      if (assemblyFailure?.providerError || assemblyFailure?.endedEarly) {
        // The provider failed mid-reply: it reported an error, the connection broke, or the stream
        // closed before the reply finished. The relay hands back whole replies only, so the caller
        // got none of it: nothing is charged and nothing is kept for replay (what the provider
        // billed Stella is still recorded). Hosts this one outran go back in line, then the next
        // candidate gets the request while one is left; else it counts as unavailable.
        if (firstUpstreamByte) discardedProviderMicroCents += providerCostOf(served, usage, false);
        readmitOutrun();
        console.warn(
          `[model-gateway] trace=${traceId} upstream=${upstreamLabel(served)} ${brokeMidReply ? "connection broke" : assemblyFailure.endedEarly ? "stream ended early" : "provider error"} mid-reply: ${assemblyFailure.message} detail=${JSON.stringify(assemblyFailure.detail ?? null).slice(0, 2_000)} next=${pending.length > 0 ? upstreamLabel(pending[0]!) : "-"}`,
        );
        attemptAbort?.abort("failed_mid_reply");
        if (served.route.resolvedModel === route.resolvedModel) {
          ownModelFailure = {
            provider: failureProvider(served),
            upstreamStatus: providerErrorStatus(assemblyFailure.detail),
            reason: "failed",
            injected: injectedFault(served) !== undefined,
          };
        }
        if (pending.length > 0) {
          controller.touch();
          continue;
        }
        controller.dispose();
        await finish("failed", nothingBilled, upstream.status, true);
        throw modelUnavailable(providerErrorStatus(assemblyFailure.detail));
      }
      controller.dispose();
      if (assemblyFailure || !assembled) {
        console.warn(
          `[model-gateway] trace=${traceId} upstream=${upstreamLabel(served)} assembly failed: ${assemblyFailure?.message ?? "unknown"} detail=${JSON.stringify(assemblyFailure?.detail ?? null).slice(0, 2_000)}`,
        );
        await finish(
          "failed",
          firstUpstreamByte ? costOf(usage, assemblyFailure?.final === true) : nothingBilled,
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
      break;
    }

    // A fallback model answered: the request's own model still failed (refused, broke, or was too
    // slow and outrun), so operators hear of it, with the fallback that served the user.
    if (served.route.resolvedModel !== route.resolvedModel) {
      const ownFirst = upstreams.find(entryIsOwnModel) ?? upstreams[0]!;
      reportOwnModelUnavailable(
        ownModelFailure ?? {
          provider: failureProvider(ownFirst),
          upstreamStatus: null,
          reason: "slow",
          injected: injectedFault(ownFirst) !== undefined,
        },
        served.route.resolvedModel,
      );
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
    console.log(
      `[model-gateway] trace=${traceId} agent=${agentType} requested=${route.requestedModel} resolved=${route.resolvedModel} provider=${served.provider}${usage?.host ? ` host=${JSON.stringify(usage.host)}` : ""}${fellBackFrom ? ` fallback_from=${fellBackFrom}` : ""}${served.route.resolvedModel !== route.resolvedModel ? ` fallback_model=${served.route.resolvedModel}` : ""}${hedged > 0 ? ` hedged=${hedged}` : ""} protocol=${protocol} effort=${sentEfforts.get(served) ?? "-"} in=${usage?.inputTokens ?? "-"} cached=${usage?.cachedInputTokens ?? "-"} out=${usage?.outputTokens ?? "-"} status=${upstream.status} ratelimit=${upstreamRateLimit(upstream.headers)} charged=${cost.chargedMicroCents} basis=${cost.basis} attempt=${attemptNumber} max_output=${upstreamMaxOutputTokens ?? "-"} held=${heldMicroCents} reported=${usage ? 1 : 0} ledger_settled=${settlement ? (settlement.ok ? 1 : 0) : "-"} ledger_spent=${settlement?.spentMicroCents ?? "-"} ledger_reserved=${settlement?.reservedMicroCents ?? "-"} ms=${deps.now() - startedAt}`,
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
    if (held && !heldSettled) {
      const reservation = held;
      // With an outcome known, only that settlement may close the attempt;
      // without one the request never produced anything to bill.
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
    // A hold whose request reached a provider with no outcome recorded keeps
    // its estimate: the provider may have done the work.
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
};
