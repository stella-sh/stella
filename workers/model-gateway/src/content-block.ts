/**
 * What a provider's own words say about a reply it blocked for its content. Only the marks the hosts document
 * are recognised, so an empty reply, a cancelled call, a limit, an access or region refusal and an unreadable
 * input never look like one:
 * - Meta: HTTP 400 with `content_policy_violation` (dev.meta.ai/docs/error-handling).
 * - OpenRouter: 403 whose `error_type` is `content_policy_violation` or `refusal`, or moderation `reasons`; or a
 *   reply that ends as `content_filter` (openrouter.ai/docs/api_reference/errors-and-debugging).
 * - Vertex documents none for Muse; it speaks the Responses API, whose mark is `incomplete` / `content_filter`.
 * Everything returned or logged from here is a code or a number, never text of a request or a reply.
 */
type Json = Record<string, unknown>;

const record = (value: unknown): Json | null =>
  value && typeof value === "object" && !Array.isArray(value) ? (value as Json) : null;
const records = (value: unknown): Json[] =>
  (Array.isArray(value) ? (value as unknown[]) : []).flatMap((entry) => {
    const found = record(entry);
    return found ? [found] : [];
  });
const token = (value: unknown): string | null =>
  typeof value === "string" && /^[a-z0-9_./-]{1,64}$/iu.test(value) ? value.toLowerCase() : null;

const BLOCK_CODES = new Set(["content_policy_violation", "image_content_policy_violation", "content_filter"]);
const BLOCK_ERROR_TYPES = new Set(["content_policy_violation", "refusal"]);

/** The category a provider's error names when it blocked the content; null for any other error. */
export const contentBlockInError = (value: unknown): string | null => {
  const outer = record(Array.isArray(value) ? value[0] : value);
  if (!outer) return null;
  const response = record(outer.response);
  const error = record(outer.error) ?? record(response?.error) ?? outer;
  const metadata = record(error.metadata);
  for (const code of [error.code, metadata?.provider_code, metadata?.provider_error_code, error.provider_code]) {
    const name = token(code);
    if (name && BLOCK_CODES.has(name)) return name;
  }
  for (const type of [error.error_type, metadata?.error_type, outer.error_type, response?.error_type]) {
    const name = token(type);
    if (name && BLOCK_ERROR_TYPES.has(name)) return name;
  }
  if (Array.isArray(metadata?.reasons) && typeof metadata.flagged_input === "string") {
    return `moderation:${token(metadata.reasons[0]) ?? "unnamed"}`;
  }
  return null;
};

export const contentBlockInErrorText = (text: string): string | null => {
  try {
    return contentBlockInError(JSON.parse(text));
  } catch {
    return null;
  }
};

const choicesOf = (body: Json): Json[] => records(body.choices);

/** Whether a finished reply (HTTP 200) says the provider's filter ended it. */
export const contentBlockInReply = (body: Json): string | null =>
  choicesOf(body).some((choice) => choice.finish_reason === "content_filter") ||
  (body.status === "incomplete" && record(body.incomplete_details)?.reason === "content_filter")
    ? "content_filter"
    : null;

/** How far back the count in a block's log line goes. */
export const BLOCK_COUNT_WINDOW_MS = 24 * 60 * 60_000;
const MAX_KEPT_BLOCKS = 200;

/** When a provider blocked an owner's calls, and in which chat (a short hash). For the log line's count only: nothing acts on it. */
export type ContentBlockLog = ReadonlyArray<{ at: number; chat: string }>;
export type ContentBlockCount = { count: number; chats: number };
export type ContentBlocks = { note(block: { at: number; chat: string }): ContentBlockCount };

export const withContentBlock = (
  log: ContentBlockLog,
  block: { at: number; chat: string },
): { log: ContentBlockLog; counted: ContentBlockCount } => {
  const next = [...log.filter(({ at }) => at > block.at - BLOCK_COUNT_WINDOW_MS), block].slice(-MAX_KEPT_BLOCKS);
  return { log: next, counted: { count: next.length, chats: new Set(next.map(({ chat }) => chat)).size } };
};

/** OpenRouter's firewall turning a request away (403, on every model): not a content block. */
export const isSecurityRefusal = (provider: string, status: number | null, detail: string | undefined): boolean =>
  provider === "openrouter" && status === 403 && /access denied by security policy/iu.test(detail ?? "");

/** The outline of a reply that came without usage: names and sizes, so the log can show what such replies are. */
export const replyOutline = (body: Json, nativeFinishReason?: string): Json => {
  const items = records(body.output);
  const parts = items.flatMap((item) => records(item.content));
  const choices = choicesOf(body);
  const messages = records(choices.map((choice) => choice.message));
  const textChars = [...parts.map((part) => part.text), ...messages.map((message) => message.content)].reduce<number>(
    (sum, text) => sum + (typeof text === "string" ? text.length : 0),
    0,
  );
  const error = record(body.error);
  return {
    status: token(body.status),
    incompleteReason: token(record(body.incomplete_details)?.reason),
    finishReason: token(choices[0]?.finish_reason),
    nativeFinishReason: token(nativeFinishReason ?? choices[0]?.native_finish_reason),
    usage: body.usage === undefined ? "absent" : record(body.usage) ? "without_tokens" : "null",
    fields: Object.keys(body).flatMap((name) => token(name) ?? []).slice(0, 50),
    items: items.slice(0, 8).map((item) => token(item.type)),
    parts: parts.slice(0, 8).map((part) => token(part.type)),
    refusal: parts.some((part) => part.type === "refusal") || messages.some((message) => typeof message.refusal === "string"),
    toolCalls: messages.reduce((sum, message) => sum + (Array.isArray(message.tool_calls) ? message.tool_calls.length : 0), 0),
    textChars,
    errorCode: token(error?.code) ?? (typeof error?.code === "number" ? error.code : null),
    errorType: token(body.error_type) ?? token(error?.type),
  };
};