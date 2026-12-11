export type AgentLogRole = "user" | "assistant" | "toolResult" | "checkpoint";

export type AgentLogRecordDraft = {
  key: string;
  role: AgentLogRole;
  payloadJson: string;
};

export type AgentLogRecord = AgentLogRecordDraft & { seq: number; createdAt: number };

export type AgentLogCheckpointPayload = { summary: string; firstKeptSeq?: number; firstKeptKey?: string };

export type AgentLogCheckpoint = { summary: string; throughSeq: number };

export const agentLogDeviceHolder = (deviceId: string): string => `device:${deviceId}`;
export const AGENT_LOG_CLOUD_HOLDER = "cloud";

/**
 * The largest record kept inline in the owner store's row, in UTF-16 code units (the
 * name predates that; it was never bytes). Servers before large records refuse a whole
 * append whose payloadJson is longer, so it is also the most an unknown server takes.
 */
export const AGENT_LOG_RECORD_MAX_BYTES = 256 * 1024;
/**
 * The largest record a current server stores as sent, in code units and in UTF-8 bytes.
 * One over the inline cap is kept whole as a private object beside the log (a one-record
 * cold segment) and read back in its place. 1 MiB because a cloud host that takes the
 * task over keeps each imported message in one SQLite row, which the platform caps at 2 MB.
 */
export const AGENT_LOG_LARGE_RECORD_MAX_CHARS = 1024 * 1024;
/** Body cap of `agentLogs.append` on servers before large records. */
export const AGENT_LOG_LEGACY_APPEND_MAX_BODY_BYTES = 1024 * 1024;
/** Fits a large record however it escapes (at most twice its bytes) beside a batch's envelope. */
export const AGENT_LOG_APPEND_MAX_BODY_BYTES = 4 * 1024 * 1024;
export const AGENT_LOG_APPEND_MAX_RECORDS = 200;
export const AGENT_LOG_READ_MAX_RECORDS = 200;
export const AGENT_LOG_MOVED_REASON = "agent_log_moved";

export type AgentLogCalls = {
  "agentLogs.append": {
    args: { threadId: string; conversationId: string; holder: string; records: AgentLogRecordDraft[] };
    result: { seqs: number[]; throughSeq: number };
  };
  "agentLogs.read": {
    args: { threadId: string; afterSeq: number; limit?: number };
    result: {
      records: AgentLogRecord[];
      complete: boolean;
      checkpoint?: AgentLogCheckpoint;
      holder?: string;
      cwd?: string;
    };
  };
};

/** How big one record's payloadJson may be: its length, its UTF-8 bytes, and its share of the append body once escaped. */
export type AgentLogRecordLimit = { maxChars: number; maxBytes: number; maxWireBytes: number };

/** Room left in an append body for the envelope (thread, conversation, holder, key, role). */
const ENVELOPE_BYTES = 16 * 1024;

/** A record every server stores inline, sent alone in a body every server accepts. */
export const AGENT_LOG_INLINE_LIMIT: AgentLogRecordLimit = {
  maxChars: AGENT_LOG_RECORD_MAX_BYTES,
  maxBytes: AGENT_LOG_LARGE_RECORD_MAX_CHARS,
  maxWireBytes: AGENT_LOG_LEGACY_APPEND_MAX_BODY_BYTES - ENVELOPE_BYTES,
};

/** A record only a current server accepts, sent alone. */
export const AGENT_LOG_LARGE_LIMIT: AgentLogRecordLimit = {
  maxChars: AGENT_LOG_LARGE_RECORD_MAX_CHARS,
  maxBytes: AGENT_LOG_LARGE_RECORD_MAX_CHARS,
  maxWireBytes: AGENT_LOG_APPEND_MAX_BODY_BYTES - ENVELOPE_BYTES,
};

const utf8Length = (text: string): number => {
  let bytes = 0;
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (code < 0x80) bytes += 1;
    else if (code < 0x800) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff && (text.charCodeAt(index + 1) & 0xfc00) === 0xdc00) {
      bytes += 4;
      index += 1;
    } else bytes += 3;
  }
  return bytes;
};

/** UTF-8 bytes `payloadJson` takes in an append body, where it is a JSON string inside JSON. */
export const agentLogWireBytes = (payloadJson: string): number => utf8Length(JSON.stringify(payloadJson));

export const agentLogRecordFits = (payloadJson: string, limit: AgentLogRecordLimit): boolean =>
  payloadJson.length <= limit.maxChars &&
  utf8Length(payloadJson) <= limit.maxBytes &&
  agentLogWireBytes(payloadJson) <= limit.maxWireBytes;

const IMAGE_NOTE = "[an image, not synced]";
const CUT_NOTE = "\n[cut: over the sync limit]";
const OVER_NOTE = "[a message over the sync limit]";
/** Fields a replay matches on; cutting them would break a call/result pair or the message's shape. */
const KEPT_FIELDS = new Set([
  "type",
  "role",
  "id",
  "toolCallId",
  "toolName",
  "name",
  "api",
  "provider",
  "model",
  "responseModel",
  "stopReason",
  "mimeType",
]);
const SIGNATURE_FIELD = /Signature$/;

type Json = Record<string, unknown>;

const isObject = (value: unknown): value is Json => typeof value === "object" && value !== null && !Array.isArray(value);

const cut = (text: string, cap: number): string => {
  const end = (text.charCodeAt(cap - 1) & 0xfc00) === 0xd800 ? cap - 1 : cap;
  return `${text.slice(0, end)}${CUT_NOTE}`;
};

const withoutImages = (message: unknown): unknown => {
  if (!isObject(message) || !Array.isArray(message.content)) return message;
  return {
    ...message,
    content: message.content.map((part) => (isObject(part) && part.type === "image" ? { type: "text", text: IMAGE_NOTE } : part)),
  };
};

/**
 * A copy with every free-text string over `cap` cut and every list but `content` kept to
 * `items` entries. A part whose text was cut loses its provider signature, which would no
 * longer match it.
 */
const shrunk = (value: unknown, cap: number, items: number, field?: string): unknown => {
  if (typeof value === "string") return value.length > cap && !(field && KEPT_FIELDS.has(field)) ? cut(value, cap) : value;
  if (Array.isArray(value)) return (field === "content" ? value : value.slice(0, items)).map((item) => shrunk(item, cap, items));
  if (!isObject(value)) return value;
  const out: Json = {};
  let changed = false;
  for (const [key, entry] of Object.entries(value)) {
    if (SIGNATURE_FIELD.test(key)) continue;
    const next = shrunk(entry, cap, items, key);
    if (typeof entry === "string" && next !== entry) changed = true;
    out[key] = next;
  }
  for (const [key, entry] of Object.entries(value)) {
    if (!SIGNATURE_FIELD.test(key)) continue;
    if (!changed && !(typeof entry === "string" && entry.length > cap)) out[key] = entry;
  }
  return out;
};

const longestString = (value: unknown): number => {
  if (typeof value === "string") return value.length;
  if (Array.isArray(value)) return value.reduce<number>((most, item) => Math.max(most, longestString(item)), 0);
  if (!isObject(value)) return 0;
  return Object.values(value).reduce<number>((most, item) => Math.max(most, longestString(item)), 0);
};

const shortString = (value: unknown, fallback: string): string =>
  typeof value === "string" && value.length <= 512 ? value : fallback;

/** The message's shape with its contents replaced by a note: role, ids and the calls it made, so pairs still match. */
const skeletonOf = (message: unknown, withCalls: boolean): Json => {
  const source = isObject(message) ? message : {};
  const role = shortString(source.role, "user");
  const note = [{ type: "text", text: OVER_NOTE }];
  const timestamp = typeof source.timestamp === "number" ? source.timestamp : undefined;
  if (role === "toolResult") {
    return {
      role,
      toolCallId: shortString(source.toolCallId, ""),
      toolName: shortString(source.toolName, "tool"),
      isError: source.isError === true,
      content: note,
      ...(timestamp !== undefined ? { timestamp } : {}),
    };
  }
  if (role === "assistant") {
    const calls = withCalls && Array.isArray(source.content)
      ? source.content.flatMap((part) =>
          isObject(part) && part.type === "toolCall" && typeof part.id === "string" && typeof part.name === "string"
            ? [{ type: "toolCall", id: shortString(part.id, ""), name: shortString(part.name, "tool"), arguments: {} }]
            : [],
        )
      : [];
    return {
      role,
      content: [...note, ...calls],
      ...Object.fromEntries(
        ["api", "provider", "model", "stopReason"].flatMap((key) =>
          typeof source[key] === "string" && (source[key] as string).length <= 512 ? [[key, source[key]]] : [],
        ),
      ),
      ...(isObject(source.usage) && JSON.stringify(source.usage).length <= 4_096 ? { usage: source.usage } : {}),
      ...(timestamp !== undefined ? { timestamp } : {}),
    };
  }
  return { role, content: note, ...(timestamp !== undefined ? { timestamp } : {}) };
};

/**
 * One pi message as the payloadJson of an agent-log record, always within `limit`.
 * The whole message when it fits inline; past that its images are left out (they never go
 * to a large record); then, only past `limit`, its longest texts are cut, and as a last
 * resort it keeps its shape with a note in place of its contents.
 */
export const agentLogMessageJson = (message: unknown, limit: AgentLogRecordLimit = AGENT_LOG_INLINE_LIMIT): string => {
  const whole = JSON.stringify(message);
  if (agentLogRecordFits(whole, AGENT_LOG_INLINE_LIMIT) && agentLogRecordFits(whole, limit)) return whole;
  const bare = withoutImages(message);
  const bareJson = bare === message ? whole : JSON.stringify(bare);
  if (agentLogRecordFits(bareJson, limit)) return bareJson;
  // Cut every text to `cap`, lowering it by how far over the result still is, so the longest
  // texts lose only what they must.
  let cap = longestString(bare);
  let items = 1_024;
  for (let pass = 0; pass < 40 && cap >= 64; pass += 1) {
    const json = JSON.stringify(shrunk(bare, cap, items));
    if (agentLogRecordFits(json, limit)) return json;
    const over = Math.max(
      json.length / limit.maxChars,
      utf8Length(json) / limit.maxBytes,
      agentLogWireBytes(json) / limit.maxWireBytes,
    );
    cap = Math.min(Math.floor(cap / over) - CUT_NOTE.length, Math.floor(cap * 0.9));
    if (cap < 1_024) items = Math.max(4, Math.floor(items / 2));
  }
  for (const withCalls of [true, false]) {
    const json = JSON.stringify(skeletonOf(message, withCalls));
    if (agentLogRecordFits(json, limit)) return json;
  }
  return JSON.stringify({ role: "user", content: [{ type: "text", text: OVER_NOTE }] });
};

/**
 * A record's payloadJson encoded elsewhere (an older computer, a cloud transcript), as it is
 * while it fits inline, else re-encoded within `limit` the way `agentLogMessageJson` does.
 */
export const agentLogPayloadWithin = (payloadJson: string, role: AgentLogRole, limit: AgentLogRecordLimit): string => {
  if (agentLogRecordFits(payloadJson, AGENT_LOG_INLINE_LIMIT)) return payloadJson;
  let message: unknown;
  try {
    message = JSON.parse(payloadJson);
  } catch {
    message = { role, content: [{ type: "text", text: OVER_NOTE }] };
  }
  return agentLogMessageJson(message, limit);
};

/** A checkpoint's payloadJson within `limit` (always inline: servers read checkpoints from the row), cutting its summary if needed. */
export const agentLogCheckpointJson = (
  payload: AgentLogCheckpointPayload,
  limit: AgentLogRecordLimit = AGENT_LOG_INLINE_LIMIT,
): string => {
  const json = JSON.stringify(payload);
  if (agentLogRecordFits(json, limit)) return json;
  let keep = payload.summary.length;
  for (;;) {
    const ratio = Math.min(
      limit.maxChars / json.length,
      limit.maxBytes / utf8Length(json),
      limit.maxWireBytes / agentLogWireBytes(json),
    );
    keep = Math.min(keep - 1, Math.floor(keep * ratio * 0.95) - CUT_NOTE.length);
    const summary = keep > 0 ? cut(payload.summary, keep) : CUT_NOTE.trim();
    const next = JSON.stringify({ ...payload, summary });
    if (keep <= 0 || agentLogRecordFits(next, limit)) return next;
  }
};
