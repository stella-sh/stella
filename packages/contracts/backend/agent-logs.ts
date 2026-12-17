export type AgentLogRole = "user" | "assistant" | "toolResult" | "checkpoint";

export type AgentLogRecordDraft = {
  key: string;
  role: AgentLogRole;
  payloadJson: string;
  revision?: number;
};

export type AgentLogRecord = AgentLogRecordDraft & { seq: number; createdAt: number };

export type AgentLogCheckpointPayload = { summary: string; firstKeptSeq?: number; firstKeptKey?: string };

export type AgentLogCheckpoint = { summary: string; throughSeq: number };

export const agentLogDeviceHolder = (deviceId: string): string => `device:${deviceId}`;
export const AGENT_LOG_CLOUD_HOLDER = "cloud";

export const AGENT_LOG_RECORD_MAX_BYTES = 256 * 1024;
export const AGENT_LOG_LARGE_RECORD_MAX_CHARS = 1024 * 1024;
export const AGENT_LOG_LEGACY_APPEND_MAX_BODY_BYTES = 1024 * 1024;
export const AGENT_LOG_APPEND_MAX_BODY_BYTES = 4 * 1024 * 1024;
export const AGENT_LOG_APPEND_MAX_RECORDS = 200;
export const AGENT_LOG_READ_MAX_RECORDS = 200;
export const AGENT_LOG_MOVED_REASON = "agent_log_moved";
export const AGENT_LOG_OWNERSHIP_CONFLICT_REASON = "agent_log_ownership_conflict";
export const AGENT_LOG_HISTORY_MISSING_REASON = "agent_log_history_missing";

export const agentLogFirstProvisional = (records: readonly AgentLogRecord[]): number | undefined =>
  records.find((record) => record.revision !== undefined)?.seq;

export type AgentLogCalls = {
  "agentLogs.append": {
    args: { threadId: string; conversationId: string; holder: string; records: AgentLogRecordDraft[]; cwd?: string };
    result: { seqs: number[]; throughSeq: number };
  };
  "agentLogs.history": {
    args: { threadId: string; query: Record<string, unknown> };
    result: { result: unknown; holder?: string; syncedAt?: number };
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

export type AgentLogRecordLimit = { maxChars: number; maxBytes: number; maxWireBytes: number };

const ENVELOPE_BYTES = 16 * 1024;

export const AGENT_LOG_INLINE_LIMIT: AgentLogRecordLimit = {
  maxChars: AGENT_LOG_RECORD_MAX_BYTES,
  maxBytes: AGENT_LOG_LARGE_RECORD_MAX_CHARS,
  maxWireBytes: AGENT_LOG_LEGACY_APPEND_MAX_BODY_BYTES - ENVELOPE_BYTES,
};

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

export const agentLogWireBytes = (payloadJson: string): number => utf8Length(JSON.stringify(payloadJson));

export const agentLogRecordFits = (payloadJson: string, limit: AgentLogRecordLimit): boolean =>
  payloadJson.length <= limit.maxChars &&
  utf8Length(payloadJson) <= limit.maxBytes &&
  agentLogWireBytes(payloadJson) <= limit.maxWireBytes;

const IMAGE_NOTE = "[an image, not synced]";
const CUT_NOTE = "\n[cut: over the sync limit]";
const OVER_NOTE = "[a message over the sync limit]";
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

export const agentLogMessageJson = (message: unknown, limit: AgentLogRecordLimit = AGENT_LOG_INLINE_LIMIT): string => {
  const whole = JSON.stringify(message);
  if (agentLogRecordFits(whole, AGENT_LOG_INLINE_LIMIT) && agentLogRecordFits(whole, limit)) return whole;
  const bare = withoutImages(message);
  const bareJson = bare === message ? whole : JSON.stringify(bare);
  if (agentLogRecordFits(bareJson, limit)) return bareJson;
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
