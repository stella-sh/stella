/**
 * Parts of a request one host can't read, though the rest of the conversation is fine:
 * - Encrypted reasoning another model or host wrote. Google answers `invalid_reasoning_replay` even when
 *   the entry's `format` is its own: Muse Ember 1.0's reasoning is refused by 1.1 on the same host, and the
 *   other way round. OpenRouter tags each entry with the model that wrote it.
 * - A picture given as a web address the host can't fetch. Google and Meta fetch only what the site's
 *   robots.txt allows, and refuse the whole request for one picture.
 * Such a host answers 400 on every try, so without help the conversation never gets another reply.
 */
import { sanitizeResponsesInputForUpstream } from "@stella/model-catalog/responses-continuation";

type Json = Record<string, unknown>;
export type UnreadableKind = "reasoning" | "pictures";

const REASONING_REFUSED =
  /invalid_reasoning_replay|invalid encrypted reasoning|invalid_encrypted_content|can only be processed by the provider that created it/iu;
const PICTURE_REFUSED =
  /cannot fetch content from the provided url|media_url_[a-z_]+|failed to download (?:media|image)|error while downloading|invalid_image_url/iu;

/** Which part a host said it can't read, from its error text; null for any other error. */
export const unreadableKind = (text: string): UnreadableKind | null =>
  REASONING_REFUSED.test(text) ? "reasoning" : PICTURE_REFUSED.test(text) ? "pictures" : null;

const isRecord = (value: unknown): value is Json =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Who reads a request's reasoning: a provider, and the model by the name that provider gives it. */
export type ReasoningReader = { provider: string; model: string };

/**
 * The model OpenRouter's tag at the end of an encrypted entry names (`….{"endpoint_slug":"meta/muse-ember-1.1-20261208|google-vertex/global"}`,
 * base64url), without its date; null for an entry without the tag.
 */
const taggedModel = (data: string): string | null => {
  const at = data.lastIndexOf(".");
  if (at < 0 || data.length - at > 512) return null;
  try {
    const tag = JSON.parse(atob(data.slice(at + 1).replaceAll("-", "+").replaceAll("_", "/"))) as { endpoint_slug?: unknown } | null;
    const slug = tag?.endpoint_slug;
    return typeof slug === "string" ? slug.split("|")[0]!.replace(/-\d{8}$/u, "") : null;
  } catch {
    return null;
  }
};

const MAX_REMEMBERED = 4_096;
/** An entry's fingerprint for one reader: its length and 48 characters from its middle (every tail is the same tag). */
const fingerprint = ({ provider, model }: ReasoningReader, data: string): string => {
  const middle = data.length >> 1;
  return `${provider}:${model}\n${data.length}:${data.slice(Math.max(0, middle - 24), middle + 24)}`;
};
/** Entries a reader refused in this isolate; lost on a restart, when the next refusal teaches it again. */
const refused = new Set<string>();
const rememberRefused = (key: string): void => {
  refused.delete(key);
  refused.add(key);
  if (refused.size > MAX_REMEMBERED) refused.delete(refused.values().next().value!);
};

const encryptedIn = (details: unknown): string[] =>
  Array.isArray(details)
    ? details.flatMap((entry) =>
        isRecord(entry) && entry.type === "reasoning.encrypted" && typeof entry.data === "string" && entry.data ? [entry.data] : [],
      )
    : [];
const encryptedItem = (item: unknown): string | null =>
  isRecord(item) && item.type === "reasoning" && typeof item.encrypted_content === "string" && item.encrypted_content
    ? item.encrypted_content
    : null;

/**
 * The request without the reasoning `reader` can't read: what OpenRouter tagged as another model's, or this
 * reader refused before; all of it when `all` (the reader just refused the request), remembering what it refused.
 */
export const withReadableReasoning = (
  json: Json,
  reader: ReasoningReader,
  all: boolean,
): { json: Json; dropped: number } => {
  /** Tagged as the reader's own (true), as another's (false), or can't tell (null: no tag, or tags not checked for this maker). */
  const own = (data: string): boolean | null => {
    const model = taggedModel(data);
    if (reader.provider === "openrouter" && !reader.model.startsWith("meta/")) return model?.startsWith("meta/") ? false : null;
    return model === null ? null : reader.provider === "openrouter" && model === reader.model;
  };
  const unreadable = (data: string): boolean =>
    own(data) === false || (refused.size > 0 && refused.has(fingerprint(reader, data)));
  const messages = Array.isArray(json.messages) ? (json.messages as unknown[]) : [];
  const input = Array.isArray(json.input) ? (json.input as unknown[]) : [];
  if (all) {
    const sent = [
      ...messages.flatMap((message) => (isRecord(message) ? encryptedIn(message.reasoning_details) : [])),
      ...input.flatMap((item) => encryptedItem(item) ?? []),
    ].filter((data) => !unreadable(data));
    // The reader's own entries are kept for later calls unless there was nothing else to refuse.
    const others = sent.filter((data) => own(data) !== true);
    for (const data of others.length > 0 ? others : sent) rememberRefused(fingerprint(reader, data));
  }
  let dropped = 0;
  let next = json;
  if (messages.length > 0) {
    const kept = messages.map((message) => {
      if (!isRecord(message) || message.reasoning_details === undefined) return message;
      if (!all && !encryptedIn(message.reasoning_details).some(unreadable)) return message;
      dropped += 1;
      const { reasoning_details: _dropped, ...rest } = message;
      return rest;
    });
    if (dropped > 0) next = { ...next, messages: kept };
  }
  const items = input.filter((item) => {
    const data = encryptedItem(item);
    return data !== null && (all || unreadable(data));
  }).length;
  if (items > 0) {
    // The items beside a reasoning item are tied to it by id, so they are cleaned together.
    dropped += items;
    next = { ...next, input: sanitizeResponsesInputForUpstream(input, { keepEncryptedReasoning: false }) };
  }
  return { json: next, dropped };
};

export const UNREADABLE_PICTURE_NOTE =
  "[A picture was attached here as a web address, but it couldn't be opened, so you can't see it.]";

/** The request with every picture given as a web address replaced by a short note; pictures sent as data stay. */
export const withoutLinkedPictures = (json: Json): { json: Json; replaced: number } => {
  let replaced = 0;
  const linked = (part: Json): boolean => {
    const url = isRecord(part.image_url) ? part.image_url.url : part.image_url;
    return typeof url === "string" && /^https?:/iu.test(url);
  };
  const walk = (value: unknown): unknown => {
    if (Array.isArray(value)) {
      let changed = false;
      const out = value.map((item) => {
        const next = walk(item);
        if (next !== item) changed = true;
        return next;
      });
      return changed ? out : value;
    }
    if (!isRecord(value)) return value;
    if ((value.type === "image_url" || value.type === "input_image") && linked(value)) {
      replaced += 1;
      return { type: value.type === "image_url" ? "text" : "input_text", text: UNREADABLE_PICTURE_NOTE };
    }
    let next = value;
    for (const key of ["content", "output"]) {
      if (value[key] === undefined || typeof value[key] !== "object") continue;
      const item = walk(value[key]);
      if (item !== value[key]) next = { ...next, [key]: item };
    }
    return next;
  };
  let next = json;
  for (const key of ["messages", "input"]) {
    if (!Array.isArray(json[key])) continue;
    const list = walk(json[key]);
    if (list !== json[key]) next = { ...next, [key]: list };
  }
  return { json: next, replaced };
};