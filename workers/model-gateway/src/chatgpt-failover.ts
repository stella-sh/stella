import { CHATGPT_USAGE_LIMIT_CODE } from "@stella/contracts/chatgpt-siwc";

/**
 * Moving a ChatGPT request to the owner's other account: reading a refusal before any output has gone back, and
 * forgetting the reasoning the other account can't read.
 */

const LIMIT_TEXT = new RegExp(`${CHATGPT_USAGE_LIMIT_CODE}|usage_limit_reached`, "iu");
const UNREADABLE_REASONING = /invalid_encrypted_content|encrypted content .{0,200}could not be (?:verified|decrypted)/iu;

/**
 * Events that carry output or end the reply. Anything else (`response.created`, `response.metadata`, whatever ChatGPT
 * adds next) can still be followed by a refusal.
 */
const OUTPUT_EVENT = /\.delta$|^response\.(?:output_item|content_part|completed|incomplete|cancelled)/u;
/** `response.created` and `response.in_progress` each echo the instructions and tools. */
const MAX_PREAMBLE_BYTES = 4 * 1024 * 1024;
const MAX_ERROR_BYTES = 64 * 1024;

export type ChatGptRefusal = { kind: "limit"; until?: number } | { kind: "reasoning" };

const asRecord = (value: unknown): Record<string, unknown> | undefined =>
  value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;

const resetOf = (error: Record<string, unknown>, retryAfter: string | null, now: number): number | undefined => {
  const at = Number(error.resets_at ?? error.reset_at);
  if (Number.isFinite(at) && at > 0) return Math.round(at < 1e12 ? at * 1000 : at);
  const after = Number(error.resets_in_seconds ?? error.reset_after_seconds ?? retryAfter ?? undefined);
  return Number.isFinite(after) && after > 0 ? Math.round(now + after * 1000) : undefined;
};

const refusalOf = (
  error: Record<string, unknown> | undefined,
  retryAfter: string | null,
  now: number,
): ChatGptRefusal | undefined => {
  if (!error) return undefined;
  // Only the error's own words: a failed response also echoes the whole request.
  const text = [error.code, error.type, error.message].filter((part) => typeof part === "string").join(" ");
  if (LIMIT_TEXT.test(text)) {
    const until = resetOf(error, retryAfter, now);
    return { kind: "limit", ...(until !== undefined ? { until } : {}) };
  }
  return UNREADABLE_REASONING.test(text) ? { kind: "reasoning" } : undefined;
};

const refusalOfBody = (text: string, retryAfter: string | null, now: number): ChatGptRefusal | undefined => {
  try {
    const body = asRecord(JSON.parse(text));
    return refusalOf(asRecord(body?.error) ?? asRecord(body?.detail), retryAfter, now);
  } catch {
    return undefined;
  }
};

const refusalOfEvent = (event: Record<string, unknown>, now: number): ChatGptRefusal | undefined =>
  event.type === "response.failed"
    ? refusalOf(asRecord(asRecord(event.response)?.error), null, now)
    : event.type === "error"
      ? refusalOf(asRecord(event.error) ?? event, null, now)
      : undefined;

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
 * reads up to the first output and hands back the same reply, with the refusal when there was one.
 */
export const readChatGptRefusal = async (
  response: Response,
  now: number,
): Promise<{ response: Response; refusal?: ChatGptRefusal }> => {
  // ChatGPT's refusal stream comes without a content type.
  const streamed = response.ok && !/application\/json/iu.test(response.headers.get("content-type") ?? "");
  const refused = response.status === 400 || response.status === 403 || response.status === 429;
  if (!response.body || (!streamed && !refused)) return { response };
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  let text = "";
  let refusal: ChatGptRefusal | undefined;
  let ended = false;
  let decided = false;
  while (!decided) {
    const { done, value } = await reader.read();
    if (done) {
      ended = true;
      if (refused) refusal = refusalOfBody(text, response.headers.get("retry-after"), now);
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
      refusal = event ? refusalOfEvent(event, now) : undefined;
      decided = !event || refusal !== undefined || OUTPUT_EVENT.test(String(event.type));
    }
  }
  return { response: replay(response, chunks, reader, ended), ...(refusal ? { refusal } : {}) };
};

/**
 * Reasoning is encrypted to the account that produced it, and a conversation that moved accounts keeps sending the
 * old account's. This isolate remembers what an account refused, so only the first request after a move is refused.
 */
const MAX_REMEMBERED_ACCOUNTS = 200;
const MAX_REMEMBERED_ITEMS = 4000;
const unreadable = new Map<string, Set<string>>();

const reasoningKey = (item: unknown): string | undefined => {
  const record = asRecord(item);
  const encrypted = record?.type === "reasoning" ? record.encrypted_content : undefined;
  return typeof encrypted === "string" ? `${encrypted.length}:${encrypted.slice(-48)}` : undefined;
};

/** Drops the request's reasoning this account is known to refuse, or with `all`, every encrypted item. */
export const dropUnreadableReasoning = (
  requestJson: Record<string, unknown>,
  account: string,
  all = false,
): boolean => {
  if (!Array.isArray(requestJson.input)) return false;
  const known = unreadable.get(account);
  if (!all && !known) return false;
  const dropped: string[] = [];
  const input = requestJson.input.filter((item) => {
    const key = reasoningKey(item);
    if (key === undefined || (!all && !known!.has(key))) return true;
    dropped.push(key);
    return false;
  });
  if (!dropped.length) return false;
  requestJson.input = input;
  const remembered = new Set([...(known ?? []), ...dropped].slice(-MAX_REMEMBERED_ITEMS));
  unreadable.delete(account);
  unreadable.set(account, remembered);
  if (unreadable.size > MAX_REMEMBERED_ACCOUNTS) unreadable.delete(unreadable.keys().next().value!);
  return true;
};