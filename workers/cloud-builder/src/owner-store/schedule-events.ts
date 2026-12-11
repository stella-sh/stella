import type {
  CloudEventSource,
  GmailEventData,
  GmailEventSource,
  WatchEvent,
  WebhookVerify,
} from "@stella/contracts/schedule-triggers";
import { RpcError } from "./errors.js";
import { sha256Hex } from "../hash.js";

/**
 * An event watch's source as the owner store keeps it. A webhook's token and secret stay here: lists carry the
 * URL built from the token and never the secret.
 */
export type StoredWebhookVerify = WebhookVerify & { secret: string };

export type StoredTrigger =
  | { source: "webhook"; token: string; tokenHash: string; verify?: StoredWebhookVerify }
  | GmailEventSource;

export const HOOK_PATH_PREFIX = "/api/hooks/";
export const HOOK_BODY_MAX_BYTES = 256 * 1024;
/** What one stored event may take; a larger body is kept as clipped text and marked `truncated`. */
const EVENT_MAX_CHARS = 64_000;
const SIGNATURE_TOLERANCE_MS = 5 * 60_000;
const HEADER_MAX = 40;
const HEADER_VALUE_MAX = 1_024;
const FOUND_BODY_MAX_CHARS = 3_000;

const bad = (message: string): never => {
  throw new RpcError("BAD_REQUEST", message);
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const text = (value: unknown, max: number): string | undefined => {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") return bad("An event source's settings are text.");
  const trimmed = value.trim();
  if (trimmed.length > max) return bad(`An event source setting is at most ${max} characters.`);
  return trimmed || undefined;
};

const HEADER_NAME = /^[a-z0-9][a-z0-9-]{0,63}$/u;

const normalizeVerify = (value: unknown): WebhookVerify | undefined => {
  if (value === undefined || value === null) return undefined;
  if (!isRecord(value)) return bad("verify must be an object.");
  const type = text(value.type, 16);
  const secret = text(value.secret, 512);
  if (type === "github" || type === "stripe" || type === "slack" || type === "standard") {
    return { type, ...(secret ? { secret } : {}) };
  }
  const header = text(value.header, 64)?.toLowerCase();
  if (type === "hmac") {
    if (!header || !HEADER_NAME.test(header)) return bad("verify.type \"hmac\" needs the header that carries the signature.");
    const algorithm = text(value.algorithm, 8) ?? "sha256";
    const encoding = text(value.encoding, 8) ?? "hex";
    if (algorithm !== "sha1" && algorithm !== "sha256" && algorithm !== "sha512") {
      return bad("verify.algorithm is sha1, sha256 or sha512.");
    }
    if (encoding !== "hex" && encoding !== "base64") return bad("verify.encoding is hex or base64.");
    const prefix = text(value.prefix, 32);
    return { type, header, algorithm, encoding, ...(prefix ? { prefix } : {}), ...(secret ? { secret } : {}) };
  }
  if (type === "token") {
    if (!header || !HEADER_NAME.test(header)) return bad("verify.type \"token\" needs the header that carries the secret.");
    return { type, header, ...(secret ? { secret } : {}) };
  }
  return bad("verify.type is github, stripe, slack, standard, hmac or token.");
};

/** The event sources the cloud receives. The others need a computer and never reach the cloud. */
export const normalizeEventSource = (value: unknown): CloudEventSource => {
  if (!isRecord(value)) return bad("on must be an object with a source.");
  const source = text(value.source, 16);
  if (source === "webhook") {
    const verify = normalizeVerify(value.verify);
    return { source, ...(verify ? { verify } : {}) };
  }
  if (source === "gmail") {
    const account = text(value.account, 320)?.toLowerCase();
    const from = text(value.from, 320);
    const subject = text(value.subject, 320);
    const query = text(value.query, 500);
    return {
      source,
      ...(account ? { account } : {}),
      ...(from ? { from } : {}),
      ...(subject ? { subject } : {}),
      ...(query ? { query } : {}),
    };
  }
  if (source === "command" || source === "file" || source === "stream" || source === "mcp") {
    return bad(`A watch on a ${source} needs a computer to hold it open: add it with runsOn "computer".`);
  }
  return bad("on.source is webhook or gmail in the cloud; command, file, stream and mcp run on a computer.");
};

const base64Url = (bytes: Uint8Array): string => {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/gu, "-").replace(/\//gu, "_").replace(/=+$/u, "");
};

const base64 = (bytes: Uint8Array): string => {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
};

const fromBase64 = (value: string): Uint8Array<ArrayBuffer> | null => {
  try {
    return Uint8Array.from(atob(value.replace(/-/gu, "+").replace(/_/gu, "/")), (char) => char.charCodeAt(0)) as Uint8Array<ArrayBuffer>;
  } catch {
    return null;
  }
};

const TEXT_ENCODER = new TextEncoder();
const HEX_TABLE = Array.from({ length: 256 }, (_, byte) => byte.toString(16).padStart(2, "0"));

const hex = (bytes: Uint8Array): string => {
  let out = "";
  for (let index = 0; index < bytes.length; index += 1) out += HEX_TABLE[bytes[index]!]!;
  return out;
};

export const mintHookToken = async (): Promise<{ token: string; tokenHash: string }> => {
  const token = `hk_${base64Url(crypto.getRandomValues(new Uint8Array(32)))}`;
  return { token, tokenHash: await sha256Hex(token) };
};

/** A secret in the form its scheme expects: Standard Webhooks secrets are `whsec_` and base64. */
export const mintVerifySecret = (type: WebhookVerify["type"]): string => {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return type === "standard" ? `whsec_${base64(bytes)}` : base64Url(bytes);
};

export const hookUrl = (publicUrl: string | undefined, token: string): string =>
  `${(publicUrl ?? "").trim().replace(/\/+$/u, "")}${HOOK_PATH_PREFIX}${token}`;

const sameText = (left: string, right: string): boolean => {
  if (left.length !== right.length) return false;
  let diff = 0;
  for (let index = 0; index < left.length; index += 1) diff |= left.charCodeAt(index) ^ right.charCodeAt(index);
  return diff === 0;
};

const HASHES = { sha1: "SHA-1", sha256: "SHA-256", sha512: "SHA-512" } as const;
const HMAC_KEY_CACHE_MAX = 64;
const hmacKeyCache = new Map<string, Promise<CryptoKey>>();

const importHmacKey = (
  algorithm: keyof typeof HASHES,
  cacheId: string,
  key: Uint8Array<ArrayBuffer>,
): Promise<CryptoKey> => {
  const fullKey = `${algorithm}\u0000${cacheId}`;
  const existing = hmacKeyCache.get(fullKey);
  if (existing) return existing;
  const pending = crypto.subtle
    .importKey("raw", key, { name: "HMAC", hash: HASHES[algorithm] }, false, ["sign"])
    .catch((error) => {
      if (hmacKeyCache.get(fullKey) === pending) hmacKeyCache.delete(fullKey);
      throw error;
    });
  if (hmacKeyCache.size >= HMAC_KEY_CACHE_MAX) {
    const oldest = hmacKeyCache.keys().next().value;
    if (oldest !== undefined) hmacKeyCache.delete(oldest);
  }
  hmacKeyCache.set(fullKey, pending);
  return pending;
};

const hmac = async (
  algorithm: keyof typeof HASHES,
  key: Uint8Array<ArrayBuffer>,
  message: string,
  cacheId?: string,
): Promise<Uint8Array> => {
  const imported = cacheId
    ? await importHmacKey(algorithm, cacheId, key)
    : await crypto.subtle.importKey("raw", key, { name: "HMAC", hash: HASHES[algorithm] }, false, ["sign"]);
  return new Uint8Array(await crypto.subtle.sign("HMAC", imported, TEXT_ENCODER.encode(message)));
};

const utf8 = (value: string): Uint8Array<ArrayBuffer> => TEXT_ENCODER.encode(value) as Uint8Array<ArrayBuffer>;

const fresh = (seconds: string | undefined, now: number): boolean => {
  const at = Number(seconds);
  return Number.isFinite(at) && Math.abs(now - at * 1000) <= SIGNATURE_TOLERANCE_MS;
};

/** Whether the request proves it came from the holder of the watch's secret. The body is the raw bytes as sent. */
export const verifyHook = async (
  verify: StoredWebhookVerify,
  request: { headers: Record<string, string>; body: string },
  now: number,
): Promise<boolean> => {
  const { headers, body } = request;
  switch (verify.type) {
    case "github": {
      const given = headers["x-hub-signature-256"] ?? "";
      return sameText(given, `sha256=${hex(await hmac("sha256", utf8(verify.secret), body, `u:${verify.secret}`))}`);
    }
    case "stripe": {
      const parts = (headers["stripe-signature"] ?? "").split(",").map((part) => part.trim());
      const at = parts.find((part) => part.startsWith("t="))?.slice(2);
      if (!at || !fresh(at, now)) return false;
      const expected = hex(await hmac("sha256", utf8(verify.secret), `${at}.${body}`, `u:${verify.secret}`));
      return parts.some((part) => part.startsWith("v1=") && sameText(part.slice(3), expected));
    }
    case "slack": {
      const at = headers["x-slack-request-timestamp"];
      if (!at || !fresh(at, now)) return false;
      const expected = `v0=${hex(await hmac("sha256", utf8(verify.secret), `v0:${at}:${body}`, `u:${verify.secret}`))}`;
      return sameText(headers["x-slack-signature"] ?? "", expected);
    }
    case "standard": {
      const id = headers["webhook-id"];
      const at = headers["webhook-timestamp"];
      if (!id || !at || !fresh(at, now)) return false;
      const raw = verify.secret.startsWith("whsec_") ? fromBase64(verify.secret.slice(6)) : utf8(verify.secret);
      if (!raw) return false;
      const expected = base64(await hmac("sha256", raw, `${id}.${at}.${body}`, `s:${verify.secret}`));
      return (headers["webhook-signature"] ?? "")
        .split(/\s+/u)
        .some((part) => part.startsWith("v1,") && sameText(part.slice(3), expected));
    }
    case "hmac": {
      let given = headers[verify.header] ?? "";
      if (verify.prefix) {
        if (!given.startsWith(verify.prefix)) return false;
        given = given.slice(verify.prefix.length);
      }
      const digest = await hmac(verify.algorithm ?? "sha256", utf8(verify.secret), body, `u:${verify.secret}`);
      return (verify.encoding ?? "hex") === "hex"
        ? sameText(given.toLowerCase(), hex(digest))
        : sameText(given.replace(/=+$/u, ""), base64(digest).replace(/=+$/u, ""));
    }
    case "token": {
      const given = headers[verify.header] ?? "";
      return sameText(given, verify.secret) || sameText(given, `Bearer ${verify.secret}`);
    }
  }
};

/** Headers a sender's proof travels in: checked, then left out of the event a script or a model sees. */
const proofHeaders = (verify: StoredWebhookVerify | undefined): string[] => {
  switch (verify?.type) {
    case "github":
      return ["x-hub-signature-256", "x-hub-signature"];
    case "stripe":
      return ["stripe-signature"];
    case "slack":
      return ["x-slack-signature"];
    case "standard":
      return ["webhook-signature"];
    case "hmac":
    case "token":
      return [verify.header];
    default:
      return [];
  }
};

const DROPPED_HEADERS =
  /^(?:cookie|authorization|proxy-authorization|host|connection|content-length|accept-encoding|cdn-loop|true-client-ip|x-real-ip|x-forwarded-.*|cf-.*)$/u;

/** A request's headers as an event carries them: lower-case names, bounded, without credentials or proxy noise. */
export const eventHeaders = (
  headers: Record<string, string>,
  verify: StoredWebhookVerify | undefined,
): Record<string, string> => {
  const proof = new Set(proofHeaders(verify));
  const kept: Record<string, string> = {};
  let count = 0;
  for (const [name, value] of Object.entries(headers)) {
    if (count >= HEADER_MAX) break;
    if (DROPPED_HEADERS.test(name) || proof.has(name)) continue;
    kept[name] = value.length > HEADER_VALUE_MAX ? `${value.slice(0, HEADER_VALUE_MAX - 1)}…` : value;
    count += 1;
  }
  return kept;
};

const parseBody = (body: string): unknown => {
  const trimmed = body.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    try {
      return JSON.parse(trimmed) as unknown;
    } catch {
      return body;
    }
  }
  return body;
};

const ID_HEADERS = [
  "webhook-id",
  "x-github-delivery",
  "x-gitlab-event-uuid",
  "linear-delivery",
  "x-shopify-webhook-id",
  "x-event-id",
  "idempotency-key",
] as const;

/**
 * The id a sender gave the event, so its retry of the same event is dropped. A request without one is always a
 * new event: two posts with the same body are two events.
 */
const senderEventId = (headers: Record<string, string>, data: unknown): string | null => {
  for (const name of ID_HEADERS) {
    const value = headers[name]?.trim();
    if (value) return value.slice(0, 200);
  }
  if (isRecord(data)) {
    if (data.object === "event" && typeof data.id === "string" && data.id.startsWith("evt_")) return data.id.slice(0, 200);
    if (data.type === "event_callback" && typeof data.event_id === "string") return data.event_id.slice(0, 200);
  }
  return null;
};

/** A sender's setup handshake: answering with the challenge proves the URL is live. */
export const hookChallenge = (data: unknown): string | null =>
  isRecord(data) &&
  (data.type === "url_verification" || data.type === "verification") &&
  typeof data.challenge === "string" &&
  data.challenge.length <= 1_000
    ? data.challenge
    : null;

export const serializeWebhookEvent = (input: {
  headers: Record<string, string>;
  query: Record<string, string>;
  body: string;
  receivedAt: number;
  verify: StoredWebhookVerify | undefined;
  verified: boolean;
}): { event: WatchEvent & { truncated?: true }; json: string } => {
  const parsed = parseBody(input.body);
  const headers = eventHeaders(input.headers, input.verify);
  const event: WatchEvent & { truncated?: true } = {
    source: "webhook",
    id: senderEventId(input.headers, parsed) ?? `ev-${crypto.randomUUID()}`,
    receivedAt: input.receivedAt,
    data: parsed,
    headers,
    ...(Object.keys(input.query).length > 0 ? { query: input.query } : {}),
    verified: input.verified,
  };
  const serialized = JSON.stringify(event);
  if (serialized.length <= EVENT_MAX_CHARS) return { event, json: serialized };
  const clipped: WatchEvent & { truncated?: true } = {
    ...event,
    data: input.body.slice(0, EVENT_MAX_CHARS - 8_000),
    truncated: true,
  };
  return { event: clipped, json: JSON.stringify(clipped) };
};

export const webhookEvent = (input: {
  headers: Record<string, string>;
  query: Record<string, string>;
  body: string;
  receivedAt: number;
  verify: StoredWebhookVerify | undefined;
  verified: boolean;
}): WatchEvent & { truncated?: true } => serializeWebhookEvent(input).event;

/** A stand-in for what the source would deliver, to try a script on before any real event arrives. */
export const sampleEvent = (
  source: { source: "webhook"; verify?: unknown } | { source: "gmail" },
  data: unknown,
  receivedAt: number,
): WatchEvent =>
  source.source === "webhook"
    ? {
        source: "webhook",
        id: "ev-sample",
        receivedAt,
        data: typeof data === "string" ? parseBody(data) : data,
        headers: {},
        verified: Boolean(source.verify),
      }
    : { source: "gmail", id: "sample", receivedAt, data };

export const gmailMatchesLocally = (
  trigger: GmailEventSource,
  account: string,
  mail: { from: string; subject: string },
): boolean => {
  if (trigger.account && trigger.account !== account.toLowerCase()) return false;
  if (trigger.from && !mail.from.toLowerCase().includes(trigger.from.toLowerCase())) return false;
  if (trigger.subject && !mail.subject.toLowerCase().includes(trigger.subject.toLowerCase())) return false;
  return true;
};

export const gmailEvent = (data: GmailEventData, receivedAt: number): WatchEvent => ({
  source: "gmail",
  id: data.messageId,
  receivedAt,
  data,
});

const clip = (value: string, max: number): string => (value.length > max ? `${value.slice(0, max - 1)}…` : value);

/** A watch without a script hands every event on; this is the event as the finding shows it. */
export const renderEvent = (event: WatchEvent & { truncated?: true }): string => {
  if (event.source === "gmail" && isRecord(event.data)) {
    const mail = event.data as GmailEventData;
    return [
      `New mail in ${mail.account} (message ${mail.messageId})`,
      `From: ${mail.from}`,
      `Subject: ${mail.subject}`,
      ...(mail.attachments.length > 0 ? [`Attachments: ${mail.attachments.join(", ")}`] : []),
      "",
      clip(mail.text.trim(), FOUND_BODY_MAX_CHARS),
    ].join("\n");
  }
  const kind = Object.entries(event.headers ?? {})
    .filter(([name]) => /event|topic/u.test(name))
    .map(([name, value]) => `${name}: ${value}`);
  const body = typeof event.data === "string" ? event.data : JSON.stringify(event.data, null, 2);
  return [
    `Webhook event ${event.id}, ${event.verified ? "sender verified" : "sender not verified"}, received ${new Date(event.receivedAt).toISOString()}`,
    ...kind,
    clip(body ?? "", FOUND_BODY_MAX_CHARS),
    ...(event.truncated ? ["(The body was larger than Stella keeps; this is its start.)"] : []),
  ].join("\n");
};

