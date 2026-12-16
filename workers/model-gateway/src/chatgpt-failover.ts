/** `subscription_sharing_usage_limit_exceeded`, and the Business-plan one a workspace admin sets. */
const LIMIT_TEXT = /subscription_sharing_\w*usage_limit_exceeded|usage_limit_reached/iu;

/**
 * Events that carry output or end the reply. Anything else (`response.created`, `response.metadata`, whatever ChatGPT
 * adds next) can still be followed by a refusal.
 */
const OUTPUT_EVENT = /\.delta$|^response\.(?:output_item|content_part|completed|incomplete|cancelled)/u;
/** `response.created` and `response.in_progress` each echo the instructions and tools. */
const MAX_PREAMBLE_BYTES = 4 * 1024 * 1024;
const MAX_ERROR_BYTES = 64 * 1024;

/** The account's plan is at its usage limit, until `until` when ChatGPT says. */
export type ChatGptLimit = { until?: number };

const asRecord = (value: unknown): Record<string, unknown> | undefined =>
  value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;

const resetOf = (error: Record<string, unknown>, retryAfter: string | null, now: number): number | undefined => {
  const at = Number(error.resets_at ?? error.reset_at);
  if (Number.isFinite(at) && at > 0) return Math.round(at < 1e12 ? at * 1000 : at);
  const after = Number(error.resets_in_seconds ?? error.reset_after_seconds ?? retryAfter ?? undefined);
  return Number.isFinite(after) && after > 0 ? Math.round(now + after * 1000) : undefined;
};

const limitOf = (
  error: Record<string, unknown> | undefined,
  retryAfter: string | null,
  now: number,
): ChatGptLimit | undefined => {
  if (!error) return undefined;
  // Only the error's own words: a failed response also echoes the whole request.
  const text = [error.code, error.type, error.message].filter((part) => typeof part === "string").join(" ");
  if (LIMIT_TEXT.test(text)) {
    const until = resetOf(error, retryAfter, now);
    return until !== undefined ? { until } : {};
  }
  return undefined;
};

const limitOfBody = (text: string, retryAfter: string | null, now: number): ChatGptLimit | undefined => {
  try {
    const body = asRecord(JSON.parse(text));
    return limitOf(asRecord(body?.error) ?? asRecord(body?.detail), retryAfter, now);
  } catch {
    return undefined;
  }
};

const limitOfEvent = (event: Record<string, unknown>, now: number): ChatGptLimit | undefined =>
  event.type === "response.failed"
    ? limitOf(asRecord(asRecord(event.response)?.error), null, now)
    : event.type === "error"
      ? limitOf(asRecord(event.error) ?? event, null, now)
      : undefined;

/** Refuses as ChatGPT does, in the caller's words: an error reply would reach the chat as raw JSON. */
export const chatGptRefusal = (error: { message: string; code?: string }): Response => {
  const response = { id: `resp_${crypto.randomUUID().replaceAll("-", "")}`, object: "response", status: "failed", output: [], error };
  const events = [{ type: "error", error }, { type: "response.failed", response }];
  return new Response(
    events.map((event, index) => `event: ${event.type}\ndata: ${JSON.stringify({ ...event, sequence_number: index })}\n\n`).join(""),
    { headers: { "content-type": "text/event-stream" } },
  );
};

const replay = (
  response: Response,
  chunks: Uint8Array[],
  reader: ReadableStreamDefaultReader<Uint8Array>,
  ended: boolean,
): Response => {
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      const held = chunks.shift();
      if (held) {
        controller.enqueue(held);
        return;
      }
      if (ended) {
        controller.close();
        return;
      }
      const { done, value } = await reader.read();
      if (done) controller.close();
      else controller.enqueue(value);
    },
    cancel: (reason) => reader.cancel(reason).catch(() => undefined),
  });
  return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
};

/**
 * ChatGPT refuses a spent plan either as a 4xx or inside an HTTP 200 event stream, after its opening events. This
 * reads up to the first output and hands back the same reply, with the limit when that is what it was.
 */
export const readChatGptLimit = async (
  response: Response,
  now: number,
): Promise<{ response: Response; limit?: ChatGptLimit }> => {
  // ChatGPT's refusal stream comes without a content type.
  const streamed = response.ok && !/application\/json/iu.test(response.headers.get("content-type") ?? "");
  const refused = response.status === 400 || response.status === 403 || response.status === 429;
  if (!response.body || (!streamed && !refused)) return { response };
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  let text = "";
  let limit: ChatGptLimit | undefined;
  let ended = false;
  let decided = false;
  while (!decided) {
    const { done, value } = await reader.read();
    if (done) {
      ended = true;
      if (refused) limit = limitOfBody(text, response.headers.get("retry-after"), now);
      break;
    }
    chunks.push(value);
    bytes += value.byteLength;
    text += decoder.decode(value, { stream: true });
    if (bytes > (streamed ? MAX_PREAMBLE_BYTES : MAX_ERROR_BYTES)) break;
    if (!streamed) continue;
    for (let end = /\r?\n\r?\n/u.exec(text); end && !decided; end = /\r?\n\r?\n/u.exec(text)) {
      const data = text
        .slice(0, end.index)
        .split(/\r?\n/u)
        .filter((line) => line.startsWith("data:"))
        .map((line) => line.slice(5))
        .join("\n");
      text = text.slice(end.index + end[0].length);
      if (!data.trim()) continue;
      let event: Record<string, unknown> | undefined;
      try {
        event = asRecord(JSON.parse(data));
      } catch {
        event = undefined;
      }
      limit = event ? limitOfEvent(event, now) : undefined;
      decided = !event || limit !== undefined || OUTPUT_EVENT.test(String(event.type));
    }
  }
  return { response: replay(response, chunks, reader, ended), ...(limit ? { limit } : {}) };
};
