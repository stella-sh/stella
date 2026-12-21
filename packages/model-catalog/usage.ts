import type { ManagedGatewayProvider } from "./managed-gateway";

export type RelayUsage = {
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
  cachedInputTokens?: number;
  cacheWriteInputTokens?: number;
  cacheWrite1hInputTokens?: number;
  reasoningTokens?: number;
  costMicroCents?: number;
  model?: string;
  host?: string;
};

export type RelayUsageParser = {
  pushText: (text: string) => void;
  current: () => RelayUsage | null;
  finish: () => RelayUsage | null;
};

const toInt = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value)
    ? Math.max(0, Math.floor(value))
    : undefined;

const asRecord = (value: unknown): Record<string, unknown> | null =>
  value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;

const mergeUsage = (current: RelayUsage, next: RelayUsage): RelayUsage => ({
  ...current,
  ...Object.fromEntries(
    Object.entries(next).filter(([, value]) => value !== undefined),
  ),
});

const parseOpenAIUsage = (usage: unknown): RelayUsage => {
  const record = asRecord(usage);
  if (!record) return {};
  const promptDetails = asRecord(record.prompt_tokens_details);
  const completionDetails = asRecord(record.completion_tokens_details);
  return {
    inputTokens: toInt(record.prompt_tokens ?? record.input_tokens),
    outputTokens: toInt(record.completion_tokens ?? record.output_tokens),
    totalTokens: toInt(record.total_tokens),
    // DeepSeek reports cache hits at the top level as `prompt_cache_hit_tokens`
    // (with `prompt_tokens` already gross) instead of inside `prompt_tokens_details`.
    cachedInputTokens:
      toInt(promptDetails?.cached_tokens) ??
      toInt(record.prompt_cache_hit_tokens),
    cacheWriteInputTokens: toInt(promptDetails?.cache_write_tokens),
    reasoningTokens:
      toInt(completionDetails?.reasoning_tokens) ??
      toInt(record.reasoning_tokens),
  };
};

// OpenRouter reports what it billed as `usage.cost`.
const openRouterCost = (
  usage: Record<string, unknown> | null,
): Pick<RelayUsage, "costMicroCents"> => {
  const amount = (value: unknown): number | null =>
    typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
  const cost = amount(usage?.cost);
  const details = usage?.cost_details;
  const upstream =
    details && typeof details === "object" ? amount((details as Record<string, unknown>).upstream_inference_cost) : null;
  if (cost === null && upstream === null) return {};
  // Only with our own provider keys (BYOK) is `cost` just OpenRouter's fee on top of
  // the provider's charge. Otherwise `upstream_inference_cost` repeats what `cost`
  // already holds (Muse Ember on Vertex reports both), so adding them bills twice.
  // Without `is_byok`, a fee is a small fraction of the upstream charge.
  const byok =
    typeof usage?.is_byok === "boolean"
      ? usage.is_byok
      : cost !== null && upstream !== null && cost < upstream / 2;
  const billed = byok ? (cost ?? 0) + (upstream ?? 0) : (cost ?? upstream ?? 0);
  return { costMicroCents: Math.round(billed * 100_000_000) };
};

const parseResponsesUsage = (usage: unknown): RelayUsage => {
  const record = asRecord(usage);
  if (!record) return {};
  const inputDetails = asRecord(record.input_tokens_details);
  const outputDetails = asRecord(record.output_tokens_details);
  return {
    inputTokens: toInt(record.input_tokens),
    outputTokens: toInt(record.output_tokens),
    totalTokens: toInt(record.total_tokens),
    cachedInputTokens: toInt(inputDetails?.cached_tokens),
    cacheWriteInputTokens: toInt(inputDetails?.cache_write_tokens),
    reasoningTokens: toInt(outputDetails?.reasoning_tokens),
  };
};

/**
 * Anthropic reports `input_tokens` net of both cache buckets. Extended thinking
 * is already inside `output_tokens` and is never broken out. `cache_creation`
 * splits the writes by TTL.
 */
const parseAnthropicUsage = (usage: unknown): RelayUsage => {
  const record = asRecord(usage);
  if (!record) return {};
  return {
    inputTokens: toInt(record.input_tokens),
    outputTokens: toInt(record.output_tokens),
    cachedInputTokens: toInt(record.cache_read_input_tokens),
    cacheWriteInputTokens: toInt(record.cache_creation_input_tokens),
    cacheWrite1hInputTokens: toInt(
      asRecord(record.cache_creation)?.ephemeral_1h_input_tokens,
    ),
  };
};

/**
 * `message_start` carries the cache counts while `message_delta` may repeat
 * `input_tokens` without them.
 */
const grossAnthropicInput = (usage: RelayUsage): RelayUsage =>
  usage.inputTokens === undefined
    ? usage
    : {
        ...usage,
        inputTokens:
          usage.inputTokens +
          (usage.cachedInputTokens ?? 0) +
          (usage.cacheWriteInputTokens ?? 0),
      };

const parseGoogleUsage = (usage: unknown): RelayUsage => {
  const record = asRecord(usage);
  if (!record) return {};
  const input = toInt(record.promptTokenCount);
  const candidates = toInt(record.candidatesTokenCount);
  const reasoning = toInt(record.thoughtsTokenCount);
  // Gemini reports `candidatesTokenCount` exclusive of `thoughtsTokenCount`
  // (totalTokenCount sums the two).
  const output =
    candidates === undefined && reasoning === undefined
      ? undefined
      : (candidates ?? 0) + (reasoning ?? 0);
  return {
    inputTokens: input,
    outputTokens: output,
    totalTokens:
      toInt(record.totalTokenCount) ??
      (input !== undefined || output !== undefined
        ? (input ?? 0) + (output ?? 0)
        : undefined),
    cachedInputTokens: toInt(record.cachedContentTokenCount),
    reasoningTokens: reasoning,
  };
};

function createSseParser(
  parseEvent: (event: Record<string, unknown>) => RelayUsage,
): RelayUsageParser {
  let buffer = "";
  let usage: RelayUsage = {};
  const current = (): RelayUsage | null =>
    Object.keys(usage).length > 0 ? { ...usage } : null;

  const consumeEvent = (rawEvent: string) => {
    const data = rawEvent
      .split(/\r?\n/u)
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).trimStart())
      .join("\n")
      .trim();
    const payload = data || rawEvent.trim();
    if (!payload || payload === "[DONE]") return;
    try {
      const event = JSON.parse(payload) as unknown;
      const record = asRecord(event);
      if (record) {
        usage = mergeUsage(usage, parseEvent(record));
      }
    } catch {}
  };

  return {
    pushText(text) {
      buffer += text;
      while (true) {
        const separator = /\r?\n\r?\n/u.exec(buffer);
        if (!separator) break;
        const rawEvent = buffer.slice(0, separator.index);
        buffer = buffer.slice(separator.index + separator[0].length);
        consumeEvent(rawEvent);
      }
    },
    current,
    finish() {
      if (buffer.trim()) {
        consumeEvent(buffer);
        buffer = "";
      }
      return current();
    },
  };
}

export function createRelayUsageParser(
  provider: ManagedGatewayProvider,
): RelayUsageParser {
  if (provider === "anthropic") {
    const parser = createSseParser((event) => {
      const message = asRecord(event.message);
      const delta = asRecord(event.delta);
      return {
        model:
          typeof message?.model === "string"
            ? message.model
            : typeof event.model === "string"
              ? event.model
              : undefined,
        ...parseAnthropicUsage(event.usage ?? message?.usage ?? delta?.usage),
      };
    });
    return {
      pushText: (text) => parser.pushText(text),
      current: () => {
        const usage = parser.current();
        return usage ? grossAnthropicInput(usage) : usage;
      },
      finish: () => {
        const usage = parser.finish();
        return usage ? grossAnthropicInput(usage) : usage;
      },
    };
  }

  if (provider === "google") {
    return createSseParser((event) => ({
      model:
        typeof event.modelVersion === "string" ? event.modelVersion : undefined,
      ...parseGoogleUsage(event.usageMetadata),
    }));
  }

  if (provider === "deepseek") {
    // DeepSeek serves both APIs: streaming Responses events nest usage under
    // `response`, non-streaming Responses bodies carry it at the top level with the
    // same `input_tokens` names, and chat completions use `prompt_tokens`.
    return createSseParser((event) => {
      const response = asRecord(event.response);
      const usage = asRecord(response?.usage ?? event.usage);
      return {
        model:
          typeof response?.model === "string"
            ? response.model
            : typeof event.model === "string"
              ? event.model
              : undefined,
        ...(usage?.input_tokens !== undefined
          ? parseResponsesUsage(usage)
          : parseOpenAIUsage(usage)),
      };
    });
  }

  if (provider === "openai" || provider === "fireworks") {
    return createSseParser((event) => {
      const response = asRecord(event.response);
      return {
        model:
          typeof response?.model === "string"
            ? response.model
            : typeof event.model === "string"
              ? event.model
              : undefined,
        ...parseResponsesUsage(response?.usage ?? event.usage),
      };
    });
  }

  if (provider === "xai") {
    return createSseParser((event) => {
      const response = asRecord(event.response);
      return {
        model:
          typeof response?.model === "string"
            ? response.model
            : typeof event.model === "string"
              ? event.model
              : undefined,
        ...(response
          ? parseResponsesUsage(response.usage)
          : parseOpenAIUsage(event.usage)),
      };
    });
  }

  if (provider === "openrouter") {
    // OpenRouter serves both APIs: streaming Responses events nest usage under
    // `response` with input_tokens/output_tokens; chat completions use
    // prompt_tokens/completion_tokens at the top level.
    return createSseParser((event) => {
      const response = asRecord(event.response);
      const usage = asRecord(response?.usage ?? event.usage);
      return {
        model:
          typeof response?.model === "string"
            ? response.model
            : typeof event.model === "string"
              ? event.model
              : undefined,
        host:
          typeof response?.provider === "string"
            ? response.provider
            : typeof event.provider === "string"
              ? event.provider
              : undefined,
        ...(usage?.input_tokens !== undefined
          ? parseResponsesUsage(usage)
          : parseOpenAIUsage(usage)),
        ...openRouterCost(usage),
      };
    });
  }

  return createSseParser((event) => {
    const response = asRecord(event.response);
    const usage = asRecord(response?.usage ?? event.usage);
    return {
      model:
        typeof response?.model === "string"
          ? response.model
          : typeof event.model === "string"
            ? event.model
            : undefined,
      ...(usage?.input_tokens !== undefined
        ? parseResponsesUsage(usage)
        : parseOpenAIUsage(usage)),
    };
  });
}
