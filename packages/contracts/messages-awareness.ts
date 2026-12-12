import type { SocialConversationKind } from "./backend/social.js";
import { inertText } from "./inert-text.js";

/** What Stella knows about Messages without reading any: who has unread messages, and friend requests. Names and counts only. */
export type MessagesAwareness = {
  unread: Array<{ name: string; count: number; mentioned?: true }>;
  requests: string[];
  more?: number;
};

export const MESSAGES_AWARENESS_LIMIT = 20;
const MAX_NAME_CHARS = 80;

const clean = (value: string): string =>
  value
    .replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069<>]/gu, " ")
    .replace(/\[(?=\s*(?:End )?External Content)/giu, "(")
    .replace(/\s+/gu, " ")
    .trim()
    .slice(0, MAX_NAME_CHARS);

/** Names and titles other people chose go in as one quoted string, so they read as data. */
const quoted = (value: string): string => JSON.stringify(inertText(clean(value)));

const QUOTED_NAME = /^"(?:[^"\\\u0000-\u001f<>]|\\["\\])*" \((?:@[a-z0-9_]+|group|team channel)\)$/u;

export const awarenessName = (title: string, kind: SocialConversationKind, handle: string | null): string => {
  const label = kind === "dm" && handle ? "@" + handle.replace(/[^a-z0-9_]/gu, "") : kind === "channel" ? "team channel" : "group";
  return `${quoted(title)} (${label})`;
};

export const readMessagesAwareness = (value: unknown): MessagesAwareness | undefined => {
  if (!value || typeof value !== "object") return undefined;
  const record = value as { unread?: unknown; requests?: unknown; more?: unknown };
  if (!Array.isArray(record.unread) || !Array.isArray(record.requests)) return undefined;
  const unread = record.unread.flatMap((entry) => {
    const item = entry as { name?: unknown; count?: unknown; mentioned?: unknown } | null;
    return item && typeof item.name === "string" && typeof item.count === "number" && item.count > 0
      ? [{ name: QUOTED_NAME.test(item.name) ? item.name : quoted(item.name), count: Math.floor(item.count), ...(item.mentioned === true ? { mentioned: true as const } : {}) }]
      : [];
  });
  const requests = record.requests.flatMap((name) => {
    const handle = typeof name === "string" ? /@([a-z0-9_]+)\)?$/u.exec(name.trim())?.[1] : undefined;
    return handle ? [`@${handle}`] : [];
  });
  const more = typeof record.more === "number" && Number.isSafeInteger(record.more) && record.more > 0 ? record.more : 0;
  return { unread, requests, ...(more ? { more } : {}) };
};

export const renderMessagesAwareness = (awareness: MessagesAwareness | undefined): string | undefined => {
  if (!awareness) return undefined;
  const listed = awareness.unread.slice(0, MESSAGES_AWARENESS_LIMIT);
  const more = awareness.unread.length - listed.length + (awareness.more ?? 0);
  const lines = listed.length
    ? [
        "Unread in Messages:",
        ...listed.map((entry) => `- ${entry.name}: ${entry.count}${entry.mentioned ? ", mentions the user" : ""}`),
        ...(more > 0 ? [`- ${more} more conversations`] : []),
      ]
    : ["Nothing unread in Messages."];
  if (awareness.requests.length) lines.push(`Friend requests waiting: ${awareness.requests.slice(0, MESSAGES_AWARENESS_LIMIT).join(", ")}`);
  return lines.join("\n");
};