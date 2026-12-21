import { sanitizeResponsesInputForUpstream } from "./responses-continuation";
import {
  getManagedGatewayConfig,
  resolveManagedProtocol,
  type ManagedGatewayProvider,
  type ManagedProtocol,
} from "./managed-gateway";
import {
  MANAGED_MODEL_EFFORT_MIN_OUTPUT_TOKENS,
  MANAGED_MODEL_OPENROUTER_ROUTING,
  META_NATIVE_MODEL_IDS,
  OPENROUTER_NATIVE_MODEL_IDS,
  type OpenRouterProviderRouting,
} from "./model";
import {
  REASONING_EFFORT_LEVELS,
  nearestReasoningEffortLevel,
  parseReasoningEffortLevel,
  reasoningEffortForOutputCeiling,
  type ReasoningEffortLevel,
} from "@stella/contracts/reasoning-effort";
import { downgradeUnsupportedRequestImages } from "./request-estimate";
import {
  isInternalRelayRequestHeader,
  nativeCredentialBody,
  type NativeRelayRequest,
} from "./native-relay";

export type RelayRequestShape = NativeRelayRequest & {
  resolvedModel: string;
  serviceTier?: string;
  managedReasoningEffort?: string;
  planEffort?: boolean;
  openRouterRouting?: OpenRouterProviderRouting;
  maxOutputTokens?: number;
};

const providerModelPrefix: Partial<Record<ManagedGatewayProvider, string>> = {
  deepseek: "deepseek/",
  xai: "x-ai/",
  anthropic: "anthropic/",
  google: "google/",
  openai: "openai/",
  meta: "meta/",
  vertex: "meta/",
};

export function toProviderNativeModel(
  model: string,
  provider: ManagedGatewayProvider,
): string {
  if ((provider === "meta" || provider === "vertex") && META_NATIVE_MODEL_IDS[model]) {
    return META_NATIVE_MODEL_IDS[model];
  }
  if (provider === "openrouter" && OPENROUTER_NATIVE_MODEL_IDS[model]) {
    return OPENROUTER_NATIVE_MODEL_IDS[model];
  }
  const prefix = providerModelPrefix[provider];
  const stripped =
    prefix && model.startsWith(prefix) ? model.slice(prefix.length) : model;
  if (provider === "anthropic") return stripped.replace(/\./g, "-");
  return stripped;
}

export const resolveCloudManagedProtocol = (args: {
  relayProvider: ManagedGatewayProvider;
  configuredApi?: ManagedProtocol;
}): ManagedProtocol =>
  resolveManagedProtocol({
    provider: args.relayProvider,
    configuredApi: args.configuredApi,
  });

export const cloneForwardHeaders = (
  request: Request,
  provider: ManagedGatewayProvider,
  apiKey: string,
  extraHeaders:
    | Readonly<Record<string, string>>
    | undefined = getManagedGatewayConfig(provider).extraHeaders,
  attribution = true,
): Headers => {
  const headers = new Headers();
  request.headers.forEach((value, key) => {
    if (isInternalRelayRequestHeader(key)) return;
    headers.set(key, value);
  });
  headers.set("content-type", "application/json");

  if (provider === "anthropic") {
    headers.set("x-api-key", apiKey);
  } else if (provider === "google") {
    headers.set("x-goog-api-key", apiKey);
  } else {
    headers.set("authorization", `Bearer ${apiKey}`);
  }

  if (provider === "openrouter" && attribution) {
    headers.set("HTTP-Referer", "https://stella.sh");
    headers.set("X-OpenRouter-Title", "Stella");
  }

  if (extraHeaders) {
    for (const [key, value] of Object.entries(extraHeaders)) {
      headers.set(key, value);
    }
  }

  return headers;
};

export const upstreamUrl = (
  provider: ManagedGatewayProvider,
  request: Request,
  upstreamModel: string,
): string => {
  const base = getManagedGatewayConfig(provider).baseURL.replace(/\/+$/u, "");
  const requestUrl = new URL(request.url);
  switch (provider) {
    case "anthropic":
      return `${base}/messages`;
    case "openai":
      return requestUrl.pathname.endsWith("/chat/completions")
        ? `${base}/chat/completions`
        : `${base}/responses`;
    case "google": {
      const verbMatch = /:([A-Za-z][A-Za-z0-9]*)$/u.exec(requestUrl.pathname);
      const verb = verbMatch?.[1] ?? "streamGenerateContent";
      return `${base}/v1beta/models/${encodeURIComponent(upstreamModel)}:${verb}${requestUrl.search}`;
    }
    case "fireworks":
      return `${base}/responses`;
    case "deepseek":
      return requestUrl.pathname.endsWith("/chat/completions")
        ? `${base}/chat/completions`
        : `${base}/responses`;
    case "xai":
      return requestUrl.pathname.endsWith("/chat/completions")
        ? `${base}/chat/completions`
        : `${base}/responses`;
    case "openrouter":
      return requestUrl.pathname.endsWith("/chat/completions")
        ? `${base}/chat/completions`
        : `${base}/responses`;
    case "meta":
      return requestUrl.pathname.endsWith("/chat/completions")
        ? `${base}/chat/completions`
        : `${base}/responses`;
    case "vertex":
      // Vertex speaks only Responses; the gateway translates chat requests and fills `{project}`.
      return `${base}/responses`;
    default: {
      const _exhaustive: never = provider;
      return _exhaustive;
    }
  }
};

export const isResponsesRequest = (
  provider: ManagedGatewayProvider,
  request: Request,
): boolean => {
  if (
    provider !== "openai" &&
    provider !== "fireworks" &&
    provider !== "deepseek" &&
    provider !== "xai" &&
    provider !== "meta" &&
    provider !== "openrouter"
  ) {
    return false;
  }
  return !new URL(request.url).pathname.endsWith("/chat/completions");
};

const normalizeResponsesContentPart = (
  part: unknown,
): Record<string, unknown> | unknown => {
  if (!part || typeof part !== "object" || Array.isArray(part)) {
    return part;
  }
  const record = part as Record<string, unknown>;
  if (record.type === "text") {
    return { ...record, type: "input_text" };
  }
  if (record.type === "image_url") {
    const imageUrl = record.image_url;
    const url =
      typeof imageUrl === "string"
        ? imageUrl
        : imageUrl &&
            typeof imageUrl === "object" &&
            typeof (imageUrl as Record<string, unknown>).url === "string"
          ? (imageUrl as Record<string, string>).url
          : undefined;
    return url
      ? { type: "input_image", image_url: url, detail: record.detail ?? "auto" }
      : part;
  }
  return part;
};

const messagesToResponsesInput = (messages: unknown): unknown => {
  if (!Array.isArray(messages)) return messages;
  return messages.map((message) => {
    if (!message || typeof message !== "object" || Array.isArray(message)) {
      return message;
    }
    const record = message as Record<string, unknown>;
    const content = record.content;
    if (Array.isArray(content)) {
      return {
        ...record,
        content: content.map(normalizeResponsesContentPart),
      };
    }
    return record;
  });
};

export const normalizeResponsesBody = (body: Record<string, unknown>): void => {
  if (body.input === undefined && body.messages !== undefined) {
    body.input = messagesToResponsesInput(body.messages);
  }
  if (body.response_format !== undefined) {
    const existingText =
      body.text && typeof body.text === "object" && !Array.isArray(body.text)
        ? (body.text as Record<string, unknown>)
        : {};
    body.text = { ...existingText, format: body.response_format };
  }
  if (body.max_output_tokens === undefined) {
    if (body.max_tokens !== undefined) {
      body.max_output_tokens = body.max_tokens;
    } else if (body.max_completion_tokens !== undefined) {
      body.max_output_tokens = body.max_completion_tokens;
    }
  }
  delete body.messages;
  delete body.max_tokens;
  delete body.max_completion_tokens;
  delete body.response_format;
  delete body.stream_options;
};

const normalizeChatContentPart = (
  part: unknown,
): Record<string, unknown> | unknown => {
  if (!part || typeof part !== "object" || Array.isArray(part)) {
    return part;
  }
  const record = part as Record<string, unknown>;
  if (
    record.type === "input_text" ||
    record.type === "output_text" ||
    record.type === "text"
  ) {
    return { type: "text", text: record.text };
  }
  if (record.type === "input_image" || record.type === "image_url") {
    const imageUrl = record.image_url;
    return {
      type: "image_url",
      image_url: typeof imageUrl === "string" ? { url: imageUrl } : imageUrl,
    };
  }
  return part;
};

const normalizeChatContent = (content: unknown): unknown => {
  if (!Array.isArray(content)) return content;
  return content.map(normalizeChatContentPart);
};

const responsesInputToChatMessages = (input: unknown): unknown => {
  if (!Array.isArray(input)) return input;
  return input.flatMap((item) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      return [];
    }
    const record = item as Record<string, unknown>;
    if (typeof record.role === "string") {
      return [
        {
          role: record.role,
          content: normalizeChatContent(record.content),
        },
      ];
    }
    if (record.type === "message") {
      return [
        {
          role: typeof record.role === "string" ? record.role : "assistant",
          content: normalizeChatContent(record.content),
        },
      ];
    }
    if (record.type === "function_call") {
      const callId =
        typeof record.call_id === "string"
          ? record.call_id
          : typeof record.id === "string"
            ? record.id
            : "";
      return [
        {
          role: "assistant",
          content: null,
          tool_calls: [
            {
              id: callId,
              type: "function",
              function: {
                name: record.name,
                arguments:
                  typeof record.arguments === "string"
                    ? record.arguments
                    : JSON.stringify(record.arguments ?? {}),
              },
            },
          ],
        },
      ];
    }
    if (record.type === "function_call_output") {
      return [
        {
          role: "tool",
          tool_call_id: record.call_id,
          content:
            typeof record.output === "string"
              ? record.output
              : JSON.stringify(record.output ?? ""),
        },
      ];
    }
    return [];
  });
};

const normalizeChatTools = (tools: unknown): unknown => {
  if (!Array.isArray(tools)) return tools;
  return tools.map((tool) => {
    if (!tool || typeof tool !== "object" || Array.isArray(tool)) {
      return tool;
    }
    const record = tool as Record<string, unknown>;
    if (
      record.type === "function" &&
      typeof record.name === "string" &&
      record.function === undefined
    ) {
      return {
        type: "function",
        function: {
          name: record.name,
          description: record.description,
          parameters: record.parameters,
        },
      };
    }
    return tool;
  });
};

export const normalizeChatReasoning = (body: Record<string, unknown>): void => {
  const reasoning =
    body.reasoning &&
    typeof body.reasoning === "object" &&
    !Array.isArray(body.reasoning)
      ? (body.reasoning as Record<string, unknown>)
      : null;
  const effort = reasoning?.effort;
  const topLevelEffort = body.reasoning_effort;
  const normalized =
    typeof effort === "string"
      ? effort.trim()
      : typeof topLevelEffort === "string"
        ? topLevelEffort.trim()
        : "";
  if (!normalized) {
    delete body.reasoning;
    delete body.reasoning_effort;
    return;
  }
  body.reasoning_effort = normalized;
  body.reasoning = { effort: normalized };
};

const stripNestedField = (
  body: Record<string, unknown>,
  containerKey: string,
  fields: readonly string[],
): void => {
  const value = body[containerKey];
  if (!value || typeof value !== "object" || Array.isArray(value)) return;
  const next = { ...(value as Record<string, unknown>) };
  for (const field of fields) delete next[field];
  if (Object.keys(next).length > 0) body[containerKey] = next;
  else delete body[containerKey];
};

export const stripManagedReasoningControls = (
  body: Record<string, unknown>,
): void => {
  delete body.reasoning_effort;
  delete body.reasoning;
  delete body.thinking;
  delete body.thinkingConfig;
  delete body.thinking_config;
  stripNestedField(body, "output_config", ["effort"]);
  stripNestedField(body, "generationConfig", [
    "thinkingConfig",
    "thinking_config",
  ]);
  stripNestedField(body, "generation_config", [
    "thinkingConfig",
    "thinking_config",
  ]);
};

const recordAt = (
  value: unknown,
  key: string,
): Record<string, unknown> | undefined => {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  const nested = (value as Record<string, unknown>)[key];
  return nested && typeof nested === "object" && !Array.isArray(nested)
    ? (nested as Record<string, unknown>)
    : undefined;
};

export const requestedReasoningEffort = (
  body: Record<string, unknown>,
): ReasoningEffortLevel | undefined => {
  const generationConfig =
    recordAt(body, "generationConfig") ?? recordAt(body, "generation_config");
  const thinkingConfig =
    recordAt(generationConfig, "thinkingConfig") ??
    recordAt(generationConfig, "thinking_config");
  const candidates: unknown[] = [
    recordAt(body, "reasoning")?.effort,
    body.reasoning_effort,
    recordAt(body, "output_config")?.effort,
    thinkingConfig?.thinkingLevel ?? thinkingConfig?.thinking_level,
  ];
  for (const candidate of candidates) {
    const level = parseReasoningEffortLevel(candidate);
    if (level) return level;
  }
  return undefined;
};

const ANTHROPIC_ADAPTIVE_THINKING =
  /(opus|sonnet)-4[.-][6-9]|(opus|sonnet|haiku|fable)-[5-9]/u;
const ANTHROPIC_XHIGH_EFFORT = /opus-4[.-][7-9]|(opus|sonnet|fable)-[5-9]/u;

export const managedReasoningLevels = (
  provider: ManagedGatewayProvider,
  model: string,
): readonly ReasoningEffortLevel[] | undefined => {
  switch (provider) {
    case "openrouter":
      return REASONING_EFFORT_LEVELS;
    case "openai":
      return ["low", "medium", "high", "xhigh"];
    case "deepseek":
      return ["low", "high", "max"];
    case "xai":
      return ["low", "high"];
    case "fireworks":
    case "meta":
    case "vertex":
      return ["low", "medium", "high"];
    case "anthropic":
      if (!ANTHROPIC_ADAPTIVE_THINKING.test(model)) return undefined;
      return ANTHROPIC_XHIGH_EFFORT.test(model)
        ? REASONING_EFFORT_LEVELS
        : ["low", "medium", "high", "max"];
    case "google":
      if (!/gemini-3/u.test(model)) return undefined;
      return /gemini-3-pro/u.test(model)
        ? ["low", "high"]
        : ["low", "medium", "high"];
  }
};

export const managedProviderReasoningEffort = (
  provider: ManagedGatewayProvider,
  model: string,
  level: ReasoningEffortLevel,
): ReasoningEffortLevel | undefined => {
  const supported = managedReasoningLevels(provider, model);
  return supported ? nearestReasoningEffortLevel(level, supported) : undefined;
};

const applyManagedReasoningEffort = (
  body: Record<string, unknown>,
  provider: ManagedGatewayProvider,
  model: string,
  catalogEffort: string | undefined,
  maxOutputTokens: number | undefined,
  planEffort = false,
): void => {
  const catalog = parseReasoningEffortLevel(catalogEffort);
  const asked = planEffort
    ? (catalog ?? requestedReasoningEffort(body))
    : (requestedReasoningEffort(body) ?? catalog);
  stripManagedReasoningControls(body);
  if (!asked) return;
  const requested =
    maxOutputTokens === undefined
      ? asked
      : reasoningEffortForOutputCeiling(asked, maxOutputTokens, MANAGED_MODEL_EFFORT_MIN_OUTPUT_TOKENS[model]);
  if (provider === "deepseek") {
    body.reasoning_effort = requested;
    body.reasoning = { effort: requested };
    return;
  }
  const effort = managedProviderReasoningEffort(provider, model, requested);
  if (!effort) return;
  if (provider === "anthropic") {
    body.thinking = { type: "adaptive" };
    body.output_config = { ...(recordAt(body, "output_config") ?? {}), effort };
    if (body.temperature !== undefined && body.temperature !== 1) {
      delete body.temperature;
    }
    return;
  }
  if (provider === "google") {
    const generationConfig = recordAt(body, "generationConfig") ?? {};
    body.generationConfig = {
      ...generationConfig,
      thinkingConfig: {
        ...(recordAt(generationConfig, "thinkingConfig") ?? {}),
        thinkingLevel: effort,
      },
    };
    return;
  }
  body.reasoning_effort = effort;
  body.reasoning = { effort };
};

/**
 * DeepSeek documents these as silently ignored; its Responses API is stateless,
 * so `previous_response_id` continuations would fail.
 */
export const DEEPSEEK_IGNORED_PARAMS = [
  "store",
  "include",
  "prompt_cache_key",
  "prompt_cache_retention",
  "previous_response_id",
  "conversation",
  "service_tier",
  "background",
  "metadata",
  "parallel_tool_calls",
] as const;

/**
 * DeepSeek V4 Flash's native effort ladder is `low | high | max`, so Stella's
 * wider set is mapped to the nearest of those (medium to high, xhigh to max).
 */
export const deepSeekReasoningEffort = (raw: unknown): string | undefined => {
  const value = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  if (value === "none" || value === "off") return "none";
  const level = parseReasoningEffortLevel(value);
  return level
    ? nearestReasoningEffortLevel(level, ["low", "high", "max"])
    : undefined;
};

export const normalizeDeepSeekBody = (
  body: Record<string, unknown>,
  isResponses: boolean,
): void => {
  for (const key of DEEPSEEK_IGNORED_PARAMS) {
    delete body[key];
  }

  const reasoning =
    body.reasoning &&
    typeof body.reasoning === "object" &&
    !Array.isArray(body.reasoning)
      ? (body.reasoning as Record<string, unknown>)
      : null;
  const effort = deepSeekReasoningEffort(
    reasoning?.effort ?? body.reasoning_effort,
  );

  if (isResponses) {
    if (effort) body.reasoning = { effort };
    else delete body.reasoning;
    delete body.reasoning_effort;
    return;
  }

  if (!effort) {
    delete body.thinking;
    delete body.reasoning;
    delete body.reasoning_effort;
    return;
  }

  // Chat completions use DeepSeek's own `thinking` object plus a top-level
  body.thinking = { type: effort === "none" ? "disabled" : "enabled" };
  delete body.reasoning;
  if (effort === "none") {
    delete body.reasoning_effort;
  } else {
    body.reasoning_effort = effort;
  }
};

export const normalizeChatCompletionsBody = (
  body: Record<string, unknown>,
): void => {
  if (body.messages === undefined && body.input !== undefined) {
    body.messages = responsesInputToChatMessages(body.input);
  }
  if (
    body.max_completion_tokens === undefined &&
    body.max_tokens === undefined &&
    body.max_output_tokens !== undefined
  ) {
    body.max_completion_tokens = body.max_output_tokens;
  }
  if (body.tools !== undefined) {
    body.tools = normalizeChatTools(body.tools);
  }
  if (
    body.response_format === undefined &&
    body.text &&
    typeof body.text === "object" &&
    !Array.isArray(body.text)
  ) {
    const format = (body.text as Record<string, unknown>).format;
    if (format !== undefined) {
      body.response_format = format;
    }
  }
  normalizeChatReasoning(body);
  delete body.input;
  delete body.max_output_tokens;
  delete body.prompt_cache_key;
  delete body.prompt_cache_retention;
  delete body.store;
  delete body.include;
  delete body.text;
};

/**
 * OpenRouter returns reasoning as `reasoning_details`, and an encrypted entry
 * can only be read by the provider that made it (its `format` starts with that
 * provider's slug, e.g. "openai-responses-v1", "google-vertex-meta-responses-v1").
 * A conversation that changes model (trial to signed in, a plan change, a new
 * conversation near a limit) carries the old provider's entries, and with
 * fallbacks off OpenRouter refuses the whole request. Drops entries no allowed
 * provider made; leaves them when routing isn't pinned.
 */
const dropForeignReasoning = (
  body: Record<string, unknown>,
  routing: OpenRouterProviderRouting,
): void => {
  const providers = [...(routing.only ?? []), ...(routing.order ?? [])];
  if (routing.allow_fallbacks !== false || providers.length === 0) return;
  if (!Array.isArray(body.messages)) return;
  const prefixes = providers.map((provider) => `${provider.split("/")[0]}-`);
  const readable = (entry: unknown): boolean => {
    if (!entry || typeof entry !== "object") return true;
    const format = (entry as { format?: unknown }).format;
    return typeof format !== "string" || prefixes.some((prefix) => format.startsWith(prefix));
  };
  body.messages = body.messages.map((message: unknown) => {
    if (!message || typeof message !== "object") return message;
    const details = (message as { reasoning_details?: unknown }).reasoning_details;
    if (!Array.isArray(details) || details.every(readable)) return message;
    const kept = details.filter(readable);
    const { reasoning_details: _dropped, ...rest } = message as Record<string, unknown>;
    return kept.length > 0 ? { ...rest, reasoning_details: kept } : rest;
  });
};

const extractReasoningEffort = (json: Record<string, unknown>): string => {
  const nested = (key: string): unknown => {
    const value = json[key];
    return value && typeof value === "object"
      ? (value as Record<string, unknown>).effort
      : undefined;
  };
  const effort =
    json.reasoning_effort ?? nested("reasoning") ?? nested("output_config");
  return typeof effort === "string" && effort ? effort : "none";
};

export const bodyForUpstreamWithMeta = (
  authorized: RelayRequestShape,
  provider: ManagedGatewayProvider,
  request: Request,
): { body: string; reasoningEffort: string } => {
  if (authorized.userCredential) {
    return {
      body: nativeCredentialBody(authorized),
      reasoningEffort: extractReasoningEffort(authorized.requestJson),
    };
  }
  const requestJson = downgradeUnsupportedRequestImages(
    authorized.requestJson,
    authorized.resolvedModel,
  );
  const body: Record<string, unknown> = {
    ...requestJson,
    model: toProviderNativeModel(authorized.resolvedModel, provider),
  };
  const openRouterRouting =
    provider === "openrouter"
      ? (authorized.openRouterRouting ?? MANAGED_MODEL_OPENROUTER_ROUTING[authorized.resolvedModel])
      : undefined;
  if (openRouterRouting) {
    body.provider = {
      ...(openRouterRouting.order ? { order: [...openRouterRouting.order] } : {}),
      ...(openRouterRouting.only ? { only: [...openRouterRouting.only] } : {}),
      allow_fallbacks: openRouterRouting.allow_fallbacks,
    };
    dropForeignReasoning(body, openRouterRouting);
  }
  delete (body as Record<string, unknown>).agentType;
  delete body.service_tier;
  // The gateway alone picks the model and its fallbacks: OpenRouter would otherwise try a
  // caller's `models` list (or `route: "fallback"`) itself, past Stella's routing rules and price.
  delete body.models;
  delete body.route;
  if (provider === "google") {
    delete body.model;
  }
  if (provider === "fireworks" && authorized.serviceTier !== undefined) {
    body.service_tier = authorized.serviceTier;
  }
  applyManagedReasoningEffort(
    body,
    provider,
    authorized.resolvedModel,
    authorized.managedReasoningEffort,
    authorized.maxOutputTokens,
    authorized.planEffort,
  );
  if (isResponsesRequest(provider, request)) {
    normalizeResponsesBody(body);
    if (provider !== "deepseek") {
      normalizeChatReasoning(body);
      delete body.reasoning_effort;
    }
    // Never store Responses state on shared managed provider keys: stateful continuation
    // is terminated at the owner-isolated gateway and upstream runs statelessly.
    body.store = false;
    delete body.previous_response_id;
    delete body.conversation;
    delete body.background;
    if (body.input !== undefined) {
      body.input = sanitizeResponsesInputForUpstream(body.input, {
        keepEncryptedReasoning: true,
      });
    }
  }

  const pathIsChatCompletions = new URL(request.url).pathname.endsWith(
    "/chat/completions",
  );
  const isChatCompletions = pathIsChatCompletions;
  if (provider === "deepseek") {
    if (pathIsChatCompletions) {
      normalizeChatCompletionsBody(body);
    }
    normalizeDeepSeekBody(body, !pathIsChatCompletions);
  } else if (
    (provider === "openrouter" && pathIsChatCompletions) ||
    ((provider === "meta" || provider === "vertex" || provider === "xai" || provider === "openai") &&
      pathIsChatCompletions)
  ) {
    // OpenRouter routes by `prompt_cache_key` to the replica that holds the
    const promptCacheKey = body.prompt_cache_key;
    normalizeChatCompletionsBody(body);
    if ((provider === "openrouter" || provider === "meta" || provider === "vertex") && typeof promptCacheKey === "string") {
      body.prompt_cache_key = promptCacheKey;
    }
    if (provider === "meta" || provider === "vertex" || provider === "xai" || provider === "openai") {
      // Direct Meta/xAI chat completions accept top-level `reasoning_effort` (Vertex's translation reads it).
      delete body.reasoning;
    } else {
      // OpenRouter uses its normalized nested reasoning object.
      delete body.reasoning_effort;
    }
  }
  if (body.stream === true && isChatCompletions) {
    const streamOptions =
      body.stream_options &&
      typeof body.stream_options === "object" &&
      !Array.isArray(body.stream_options)
        ? { ...(body.stream_options as Record<string, unknown>) }
        : {};
    body.stream_options = {
      ...streamOptions,
      include_usage: true,
    };
  }

  return {
    body: JSON.stringify(body),
    reasoningEffort: extractReasoningEffort(body),
  };
};

export const bodyForUpstream = (
  authorized: RelayRequestShape,
  provider: ManagedGatewayProvider,
  request: Request,
): string => bodyForUpstreamWithMeta(authorized, provider, request).body;
