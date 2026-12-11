import { GMAIL_API, GoogleApiError, gmailHeader, gmailMessageText, type Fetcher } from "./google.js";

type JsonObject = Record<string, unknown>;

const isRecord = (value: unknown): value is JsonObject =>
  Boolean(value) && typeof value === "object" && !Array.isArray(value);

const str = (value: unknown): string => (typeof value === "string" ? value : "");

const BODY_CHARS = 2_400;
const HISTORY_PAGE_SIZE = 200;
const LIST_PAGE_SIZE = 100;
const SENT_SCAN = 200;

export type GmailAttachmentRef = { filename: string; mimeType: string; size: number; attachmentId: string };

export type GmailMail = {
  id: string;
  threadId: string;
  from: string;
  fromName: string;
  fromAddress: string;
  to: string;
  cc: string;
  subject: string;
  receivedAt: number;
  labelIds: string[];
  text: string;
  bulk: boolean;
  unsubscribe?: GmailUnsubscribe;
  attachments: GmailAttachmentRef[];
};

export type GmailUnsubscribe = { url?: string; mailto?: string; oneClick: boolean };

export const parseUnsubscribe = (header: string | undefined, post: string | undefined): GmailUnsubscribe | undefined => {
  if (!header) return undefined;
  const entries = [...header.matchAll(/<([^>]+)>/gu)].map((match) => match[1]!.trim());
  const url = entries.find((entry) => /^https:\/\//iu.test(entry));
  const mailto = entries.find((entry) => /^mailto:/iu.test(entry));
  if (!url && !mailto) return undefined;
  return {
    ...(url ? { url: url.slice(0, 1_000) } : {}),
    ...(mailto ? { mailto: mailto.slice(0, 500) } : {}),
    oneClick: Boolean(url && /List-Unsubscribe=One-Click/iu.test(post ?? "")),
  };
};

export const parseAddress = (value: string): { name: string; address: string } => {
  const trimmed = value.trim();
  const angle = /^(.*)<([^>]+)>\s*$/u.exec(trimmed);
  if (angle) {
    const name = angle[1]!.trim().replace(/^"|"$/gu, "").trim();
    return { name: name || angle[2]!.trim(), address: angle[2]!.trim().toLowerCase() };
  }
  return { name: trimmed, address: trimmed.toLowerCase() };
};

export const addressesIn = (value: string): string[] =>
  value
    .split(/,(?=(?:[^"]*"[^"]*")*[^"]*$)/u)
    .map((entry) => parseAddress(entry).address)
    .filter((address) => address.includes("@"));

export const gmailProfile = async (get: Fetcher): Promise<{ emailAddress: string; historyId: string }> => {
  const profile = (await get(`${GMAIL_API}/profile`)) as JsonObject;
  return { emailAddress: str(profile.emailAddress).toLowerCase(), historyId: str(profile.historyId) };
};

/** Asks Gmail to publish this inbox's changes to the Pub/Sub topic; it lasts up to 7 days. */
export const gmailWatch = async (get: Fetcher, topicName: string): Promise<{ historyId: string; expiration: number }> => {
  const answer = (await get(`${GMAIL_API}/watch`, {
    method: "POST",
    body: { topicName, labelIds: ["INBOX", "SENT"], labelFilterBehavior: "INCLUDE" },
  })) as JsonObject;
  return { historyId: str(answer.historyId), expiration: Number(answer.expiration) || 0 };
};

export const gmailStopWatch = async (get: Fetcher): Promise<void> => {
  await get(`${GMAIL_API}/stop`, { method: "POST", body: {} }).catch(() => undefined);
};

export type GmailHistoryPage =
  | { expired: true }
  | {
      expired: false;
      /** Messages the page says were added, or moved into the inbox; their full labels decide eligibility. */
      candidates: string[];
      /** Id of the newest history record on the page, when it has any. */
      lastRecordId: string;
      nextPageToken: string;
      /** The mailbox's current history id. */
      historyId: string;
    };

export class GmailPageTokenRejected extends Error {}

const labelsOf = (value: unknown): string[] | null =>
  Array.isArray(value) && value.length > 0 ? value.map(String) : null;

/** History records are change hints: compact records carry only ids, and an inbox move lives on the outer `labelIds`. */
export const gmailHistoryPage = async (get: Fetcher, startHistoryId: string, pageToken?: string): Promise<GmailHistoryPage> => {
  const params = new URLSearchParams({ startHistoryId, maxResults: String(HISTORY_PAGE_SIZE) });
  params.append("historyTypes", "messageAdded");
  params.append("historyTypes", "labelAdded");
  if (pageToken) params.set("pageToken", pageToken);
  let answer: JsonObject;
  try {
    answer = (await get(`${GMAIL_API}/history?${params.toString()}`)) as JsonObject;
  } catch (error) {
    if (error instanceof GoogleApiError && error.status === 404) return { expired: true };
    if (pageToken && error instanceof GoogleApiError && error.status === 400) throw new GmailPageTokenRejected(error.message);
    throw error;
  }
  const candidates = new Set<string>();
  let lastRecordId = "";
  for (const entry of Array.isArray(answer.history) ? answer.history : []) {
    if (!isRecord(entry)) continue;
    const recordId = str(entry.id);
    if (recordId && (!lastRecordId || historyIdAfter(recordId, lastRecordId))) lastRecordId = recordId;
    for (const added of Array.isArray(entry.messagesAdded) ? entry.messagesAdded : []) {
      const message = isRecord(added) && isRecord(added.message) ? added.message : null;
      const id = message ? str(message.id) : "";
      if (!id) continue;
      const embedded = labelsOf(message!.labelIds);
      if (!embedded || embedded.includes("INBOX") || embedded.includes("SENT")) candidates.add(id);
    }
    for (const moved of Array.isArray(entry.labelsAdded) ? entry.labelsAdded : []) {
      if (!isRecord(moved) || !isRecord(moved.message)) continue;
      const id = str(moved.message.id);
      if (id && (labelsOf(moved.labelIds) ?? []).includes("INBOX")) candidates.add(id);
    }
  }
  return {
    expired: false,
    candidates: [...candidates],
    lastRecordId,
    nextPageToken: str(answer.nextPageToken),
    historyId: str(answer.historyId),
  };
};

/** Gmail history ids are decimal and only grow; they can exceed 2^53. */
export const historyIdAfter = (a: string, b: string): boolean => {
  if (!/^\d+$/u.test(a)) return false;
  if (!/^\d+$/u.test(b)) return true;
  return BigInt(a) > BigInt(b);
};

export const gmailListMessageIds = async (
  get: Fetcher,
  q: string,
  pageToken?: string,
): Promise<{ ids: string[]; nextPageToken: string }> => {
  const params = new URLSearchParams({ q, maxResults: String(LIST_PAGE_SIZE) });
  if (pageToken) params.set("pageToken", pageToken);
  let answer: JsonObject;
  try {
    answer = (await get(`${GMAIL_API}/messages?${params.toString()}`)) as JsonObject;
  } catch (error) {
    if (pageToken && error instanceof GoogleApiError && error.status === 400) throw new GmailPageTokenRejected(error.message);
    throw error;
  }
  return {
    ids: (Array.isArray(answer.messages) ? answer.messages : []).flatMap((entry) =>
      isRecord(entry) && str(entry.id) ? [str(entry.id)] : [],
    ),
    nextPageToken: str(answer.nextPageToken),
  };
};

const plainText = (text: string): string =>
  text
    .replace(/\r/gu, "")
    .split("\n")
    .filter((line) => !/^>/u.test(line.trim()))
    .join("\n")
    .replace(/\n{3,}/gu, "\n\n")
    .trim();

export const gmailReadMail = async (get: Fetcher, id: string): Promise<GmailMail | null> => {
  let message: JsonObject;
  try {
    message = (await get(`${GMAIL_API}/messages/${encodeURIComponent(id)}?format=full`)) as JsonObject;
  } catch (error) {
    if (error instanceof GoogleApiError && error.status === 404) return null;
    throw error;
  }
  const payload = isRecord(message.payload) ? message.payload : {};
  const headers = payload.headers;
  const from = gmailHeader(headers, "From") ?? "";
  const sender = parseAddress(from);
  const body = gmailMessageText(payload);
  const internal = Number(message.internalDate);
  return {
    id: str(message.id) || id,
    threadId: str(message.threadId) || id,
    from,
    fromName: sender.name,
    fromAddress: sender.address,
    to: gmailHeader(headers, "To") ?? "",
    cc: gmailHeader(headers, "Cc") ?? "",
    subject: (gmailHeader(headers, "Subject") ?? "").trim() || "(no subject)",
    receivedAt: Number.isFinite(internal) && internal > 0 ? internal : Date.now(),
    labelIds: Array.isArray(message.labelIds) ? message.labelIds.map(String) : [],
    text: plainText(body.text || str(message.snippet)).slice(0, BODY_CHARS),
    bulk: Boolean(gmailHeader(headers, "List-Unsubscribe") || /bulk|list/iu.test(gmailHeader(headers, "Precedence") ?? "")),
    ...(() => {
      const unsubscribe = parseUnsubscribe(gmailHeader(headers, "List-Unsubscribe"), gmailHeader(headers, "List-Unsubscribe-Post"));
      return unsubscribe ? { unsubscribe } : {};
    })(),
    attachments: body.attachments.flatMap((entry) => {
      const attachmentId = str(entry.attachmentId);
      return attachmentId
        ? [{ filename: str(entry.filename), mimeType: str(entry.mimeType).toLowerCase(), size: Number(entry.size) || 0, attachmentId }]
        : [];
    }),
  };
};

export const gmailSentPeople = async (get: Fetcher): Promise<Map<string, { count: number; lastAt: number }>> => {
  const list = (await get(
    `${GMAIL_API}/messages?${new URLSearchParams({ q: "in:sent newer_than:180d", maxResults: String(SENT_SCAN) }).toString()}`,
  )) as JsonObject;
  const ids = (Array.isArray(list.messages) ? list.messages : []).map((entry) => str((entry as JsonObject).id)).filter(Boolean);
  const people = new Map<string, { count: number; lastAt: number }>();
  for (let index = 0; index < ids.length; index += 20) {
    const batch = await Promise.all(
      ids.slice(index, index + 20).map(async (id) => {
        const message = (await get(
          `${GMAIL_API}/messages/${encodeURIComponent(id)}?format=metadata&metadataHeaders=To&metadataHeaders=Cc`,
        ).catch(() => null)) as JsonObject | null;
        return message;
      }),
    );
    for (const message of batch) {
      if (!message) continue;
      const headers = isRecord(message.payload) ? message.payload.headers : undefined;
      const at = Number(message.internalDate) || 0;
      for (const address of [...addressesIn(gmailHeader(headers, "To") ?? ""), ...addressesIn(gmailHeader(headers, "Cc") ?? "")]) {
        const known = people.get(address);
        people.set(address, { count: (known?.count ?? 0) + 1, lastAt: Math.max(known?.lastAt ?? 0, at) });
      }
    }
  }
  return people;
};

export type GmailFoundMail = {
  id: string;
  threadId: string;
  from: string;
  fromName: string;
  fromAddress: string;
  subject: string;
  snippet: string;
  receivedAt: number;
  labelIds: string[];
};

const decodeEntities = (text: string): string =>
  text
    .replace(/&#39;/gu, "'")
    .replace(/&quot;/gu, '"')
    .replace(/&lt;/gu, "<")
    .replace(/&gt;/gu, ">")
    .replace(/&amp;/gu, "&");

export const gmailSearch = async (get: Fetcher, q: string, max: number): Promise<GmailFoundMail[]> => {
  const list = (await get(`${GMAIL_API}/messages?q=${encodeURIComponent(q)}&maxResults=${max}`)) as JsonObject;
  const ids = (Array.isArray(list.messages) ? list.messages : []).flatMap((entry) =>
    isRecord(entry) && str(entry.id) ? [str(entry.id)] : [],
  );
  const found = await Promise.all(
    ids.map(async (id): Promise<GmailFoundMail | null> => {
      try {
        const message = (await get(
          `${GMAIL_API}/messages/${encodeURIComponent(id)}?format=metadata&metadataHeaders=From&metadataHeaders=Subject`,
        )) as JsonObject;
        const headers = isRecord(message.payload) ? message.payload.headers : undefined;
        const from = gmailHeader(headers, "From") ?? "";
        const sender = parseAddress(from);
        const internal = Number(message.internalDate);
        return {
          id,
          threadId: str(message.threadId) || id,
          from,
          fromName: sender.name,
          fromAddress: sender.address,
          subject: (gmailHeader(headers, "Subject") ?? "").trim() || "(no subject)",
          snippet: decodeEntities(str(message.snippet)).slice(0, 240),
          receivedAt: Number.isFinite(internal) && internal > 0 ? internal : 0,
          labelIds: Array.isArray(message.labelIds) ? message.labelIds.map(String) : [],
        };
      } catch (error) {
        if (error instanceof GoogleApiError && error.status === 404) return null;
        throw error;
      }
    }),
  );
  return found.filter((mail): mail is GmailFoundMail => mail !== null);
};

const THREAD_MESSAGES = 20;
const THREAD_TEXT_CHARS = 8_000;

export type GmailThreadMessage = {
  id: string;
  from: string;
  fromName: string;
  fromAddress: string;
  to: string;
  cc: string;
  subject: string;
  receivedAt: number;
  text: string;
  attachments: string[];
  draft: boolean;
  sent: boolean;
};

export const gmailReadThread = async (get: Fetcher, threadId: string): Promise<GmailThreadMessage[] | null> => {
  let thread: JsonObject;
  try {
    thread = (await get(`${GMAIL_API}/threads/${encodeURIComponent(threadId)}?format=full`)) as JsonObject;
  } catch (error) {
    if (error instanceof GoogleApiError && error.status === 404) return null;
    throw error;
  }
  const messages = (Array.isArray(thread.messages) ? thread.messages : []).filter(isRecord).slice(-THREAD_MESSAGES);
  return messages.map((message) => {
    const payload = isRecord(message.payload) ? message.payload : {};
    const headers = payload.headers;
    const from = gmailHeader(headers, "From") ?? "";
    const sender = parseAddress(from);
    const body = gmailMessageText(payload);
    const internal = Number(message.internalDate);
    return {
      id: str(message.id),
      from,
      fromName: sender.name,
      fromAddress: sender.address,
      to: gmailHeader(headers, "To") ?? "",
      cc: gmailHeader(headers, "Cc") ?? "",
      subject: (gmailHeader(headers, "Subject") ?? "").trim() || "(no subject)",
      receivedAt: Number.isFinite(internal) && internal > 0 ? internal : 0,
      text: plainText(body.text || str(message.snippet))
        .replace(/\n*On .{0,200}wrote:\s*$/su, "")
        .trim()
        .slice(0, THREAD_TEXT_CHARS),
      attachments: body.attachments.map((entry) => str(entry.filename)).filter(Boolean),
      draft: Array.isArray(message.labelIds) && message.labelIds.map(String).includes("DRAFT"),
      sent: Array.isArray(message.labelIds) && message.labelIds.map(String).includes("SENT"),
    };
  });
};

export const gmailSetThreadInbox = async (get: Fetcher, threadId: string, inInbox: boolean): Promise<void> => {
  await get(`${GMAIL_API}/threads/${encodeURIComponent(threadId)}/modify`, {
    method: "POST",
    body: inInbox ? { addLabelIds: ["INBOX"] } : { removeLabelIds: ["INBOX"] },
  });
};

/**
 * Moves one exact draft revision to Trash. Gmail has no conditional draft delete, but every edit replaces a draft's
 * message, so naming the revision is the precondition: a draft edited since then is untouched (Gmail answers 404).
 * The revision may have been sent from Gmail in between; that message is put back and `trashed` is false.
 */
export const gmailTrashDraftRevision = async (get: Fetcher, revision: string): Promise<{ trashed: boolean }> => {
  const answer = (await get(`${GMAIL_API}/messages/${encodeURIComponent(revision)}/trash`, { method: "POST" })) as JsonObject;
  const labels = Array.isArray(answer.labelIds) ? answer.labelIds.map(String) : [];
  if (labels.includes("DRAFT") && !labels.includes("SENT")) return { trashed: true };
  await get(`${GMAIL_API}/messages/${encodeURIComponent(revision)}/untrash`, { method: "POST" });
  return { trashed: false };
};

export type GmailDraft = {
  id: string;
  messageId: string;
  threadId: string;
  text: string;
  to: string;
  cc: string;
  subject: string;
  inReplyTo: string;
  references: string;
};

export const gmailGetDraft = async (get: Fetcher, draftId: string): Promise<GmailDraft | null> => {
  let draft: JsonObject;
  try {
    draft = (await get(`${GMAIL_API}/drafts/${encodeURIComponent(draftId)}?format=full`)) as JsonObject;
  } catch (error) {
    if (error instanceof GoogleApiError && error.status === 404) return null;
    throw error;
  }
  const message = isRecord(draft.message) ? draft.message : {};
  const payload = isRecord(message.payload) ? message.payload : {};
  const body = gmailMessageText(payload);
  return {
    id: str(draft.id) || draftId,
    messageId: str(message.id),
    threadId: str(message.threadId),
    text: body.text || str(message.snippet),
    to: gmailHeader(payload.headers, "To") ?? "",
    cc: gmailHeader(payload.headers, "Cc") ?? "",
    subject: gmailHeader(payload.headers, "Subject") ?? "",
    inReplyTo: gmailHeader(payload.headers, "In-Reply-To") ?? "",
    references: gmailHeader(payload.headers, "References") ?? "",
  };
};

/**
 * What the user approved for one reply: account-bound thread, recipients, subject and text. Stella sends exactly
 * these bytes, never whatever an editable Gmail draft holds by the time it is sent.
 */
export type ReplyEnvelope = {
  v: 1;
  threadId: string;
  /** Gmail id of the message this answers. */
  replyTo: string;
  to: string[];
  cc: string[];
  subject: string;
  body: string;
  inReplyTo: string;
  references: string;
};

/** The send's own identity, fixed before the first try and reused by every retry of the same intent. */
export type SendIdentity = { messageId: string; sendKey: string };

export const SEND_KEY_HEADER = "X-Stella-Send";

export const sendIdentity = (): SendIdentity => {
  const sendKey = crypto.randomUUID().replace(/-/gu, "");
  return { sendKey, messageId: `<stella.${sendKey}@stella.sh>` };
};

export const parseEnvelope = (value: unknown): ReplyEnvelope | null => {
  if (typeof value !== "string" || !value) return null;
  try {
    const parsed = JSON.parse(value) as Partial<ReplyEnvelope>;
    if (
      parsed.v !== 1 ||
      typeof parsed.threadId !== "string" ||
      typeof parsed.replyTo !== "string" ||
      !Array.isArray(parsed.to) ||
      parsed.to.length === 0 ||
      !Array.isArray(parsed.cc) ||
      typeof parsed.subject !== "string" ||
      typeof parsed.body !== "string" ||
      typeof parsed.inReplyTo !== "string" ||
      typeof parsed.references !== "string"
    ) {
      return null;
    }
    return {
      v: 1,
      threadId: parsed.threadId,
      replyTo: parsed.replyTo,
      to: parsed.to.map(String),
      cc: parsed.cc.map(String),
      subject: parsed.subject,
      body: parsed.body,
      inReplyTo: parsed.inReplyTo,
      references: parsed.references,
    };
  } catch {
    return null;
  }
};

/** Splits an address header into its entries, display names kept. */
export const addressEntries = (value: string): string[] =>
  value
    .split(/,(?=(?:[^"]*"[^"]*")*[^"]*$)/u)
    .map((entry) => entry.trim())
    .filter((entry) => parseAddress(entry).address.includes("@"));

const oneLine = (value: string): string => value.replace(/[\r\n]+/gu, " ").trim();

const utf8Base64 = (text: string): string => {
  let binary = "";
  for (const byte of new TextEncoder().encode(text)) binary += String.fromCharCode(byte);
  return btoa(binary);
};

const headerWord = (value: string): string => (/^[\x20-\x7e]*$/u.test(value) ? value : `=?UTF-8?B?${utf8Base64(value)}?=`);

/** The reply as a MIME message; with an identity it carries Stella's own Message-ID and send key. */
export const replyMime = (envelope: ReplyEnvelope, identity: SendIdentity | null): string => {
  const encoded = utf8Base64(envelope.body.replace(/\r?\n/gu, "\r\n"));
  const lines = [
    `To: ${oneLine(envelope.to.join(", "))}`,
    ...(envelope.cc.length > 0 ? [`Cc: ${oneLine(envelope.cc.join(", "))}`] : []),
    `Subject: ${headerWord(oneLine(envelope.subject))}`,
    ...(envelope.inReplyTo ? [`In-Reply-To: ${oneLine(envelope.inReplyTo)}`] : []),
    ...(envelope.references ? [`References: ${oneLine(envelope.references)}`] : []),
    ...(identity ? [`Message-ID: ${identity.messageId}`, `${SEND_KEY_HEADER}: ${identity.sendKey}`] : []),
    "MIME-Version: 1.0",
    'Content-Type: text/plain; charset="UTF-8"',
    "Content-Transfer-Encoding: base64",
    "",
    ...(encoded.match(/.{1,76}/gu) ?? [""]),
  ];
  return lines.join("\r\n");
};

const base64Url = (text: string): string => utf8Base64(text).replace(/\+/gu, "-").replace(/\//gu, "_").replace(/=+$/u, "");

/** Saves the approved envelope as a Gmail draft; the draft's message id is the revision Stella approved. */
export const gmailCreateReplyDraft = async (
  get: Fetcher,
  envelope: ReplyEnvelope,
): Promise<{ draftId: string; messageId: string }> => {
  const answer = (await get(`${GMAIL_API}/drafts`, {
    method: "POST",
    body: { message: { raw: base64Url(replyMime(envelope, null)), ...(envelope.threadId ? { threadId: envelope.threadId } : {}) } },
  })) as JsonObject;
  const message = isRecord(answer.message) ? answer.message : {};
  return { draftId: str(answer.id), messageId: str(message.id) };
};

/** Sends exactly the approved envelope under its fixed identity; editable drafts are never what goes out. */
export const gmailSendEnvelope = async (
  get: Fetcher,
  envelope: ReplyEnvelope,
  identity: SendIdentity,
): Promise<{ id: string; threadId: string }> => {
  const sent = (await get(`${GMAIL_API}/messages/send`, {
    method: "POST",
    body: { raw: base64Url(replyMime(envelope, identity)), ...(envelope.threadId ? { threadId: envelope.threadId } : {}) },
  })) as JsonObject;
  return { id: str(sent.id), threadId: str(sent.threadId) };
};

const SENT_SCAN_FOR_KEY = 40;

const carriesIdentity = (message: JsonObject, identity: SendIdentity): boolean => {
  const labels = Array.isArray(message.labelIds) ? message.labelIds.map(String) : [];
  if (!labels.includes("SENT") || labels.includes("DRAFT")) return false;
  const headers = isRecord(message.payload) ? message.payload.headers : undefined;
  const key = (gmailHeader(headers, SEND_KEY_HEADER) ?? "").trim();
  const id = (gmailHeader(headers, "Message-ID") ?? "").trim();
  const original = (gmailHeader(headers, "X-Google-Original-Message-ID") ?? "").trim();
  return key === identity.sendKey || id === identity.messageId || original === identity.messageId;
};

const IDENTITY_HEADERS = `metadataHeaders=Message-ID&metadataHeaders=${SEND_KEY_HEADER}&metadataHeaders=X-Google-Original-Message-ID`;

/**
 * Finds a send by its own identity, never by its text: the thread first (Gmail's record, not its search index),
 * then a Message-ID search, then recent sent mail by send key.
 */
export const gmailFindSent = async (get: Fetcher, threadId: string, identity: SendIdentity): Promise<string | null> => {
  if (threadId) {
    try {
      const thread = (await get(`${GMAIL_API}/threads/${encodeURIComponent(threadId)}?format=metadata&${IDENTITY_HEADERS}`)) as JsonObject;
      const found = (Array.isArray(thread.messages) ? thread.messages : []).filter(isRecord).find((message) => carriesIdentity(message, identity));
      if (found) return str(found.id) || threadId;
    } catch (error) {
      if (!(error instanceof GoogleApiError && error.status === 404)) throw error;
    }
  }
  const byId = await gmailListMessageIds(get, `rfc822msgid:${identity.messageId.replace(/^<|>$/gu, "")}`);
  if (byId.ids.length > 0) return byId.ids[0]!;
  const recent = (await get(
    `${GMAIL_API}/messages?${new URLSearchParams({ q: "in:sent newer_than:3d", maxResults: String(SENT_SCAN_FOR_KEY) }).toString()}`,
  )) as JsonObject;
  const ids = (Array.isArray(recent.messages) ? recent.messages : []).flatMap((entry) => (isRecord(entry) && str(entry.id) ? [str(entry.id)] : []));
  for (let index = 0; index < ids.length; index += 10) {
    const batch = await Promise.all(
      ids.slice(index, index + 10).map(async (id) => {
        try {
          return (await get(`${GMAIL_API}/messages/${encodeURIComponent(id)}?format=metadata&${IDENTITY_HEADERS}`)) as JsonObject;
        } catch (error) {
          if (error instanceof GoogleApiError && error.status === 404) return null;
          throw error;
        }
      }),
    );
    const found = batch.find((message) => message && carriesIdentity(message, identity));
    if (found) return str(found.id);
  }
  return null;
};
