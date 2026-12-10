import type { SocialConversation, SocialInbox } from "./backend/social.js";

/** What Stella knows about Messages without reading any: who has unread messages, and friend requests. Names and counts only. */
export type MessagesAwareness = {
  unread: Array<{ name: string; count: number; mentioned?: true }>;
  requests: string[];
};

const MAX_LISTED = 20;
const MAX_NAME_CHARS = 80;

const clean = (value: string): string => value.replace(/[\u0000-\u001f\u007f<>]/gu, " ").replace(/\s+/gu, " ").trim().slice(0, MAX_NAME_CHARS);

const personName = (person: { name: string; handle: string }): string => `${clean(person.name)} (@${clean(person.handle)})`;

const conversationName = (conversation: SocialConversation, communities: ReadonlyMap<string, string>): string => {
  if (conversation.kind === "dm" && conversation.peer) return personName(conversation.peer);
  if (conversation.kind === "channel") {
    const community = conversation.communityId ? communities.get(conversation.communityId) : undefined;
    return `${clean(community ?? "")}/#${clean(conversation.title)}`;
  }
  return `${clean(conversation.title)} (group)`;
};

export const messagesAwarenessOf = (inbox: SocialInbox | null | undefined): MessagesAwareness | undefined => {
  if (!inbox?.me) return undefined;
  const teams = inbox.communities ?? [];
  const communities = new Map(teams.map((community) => [community.id, community.name]));
  const all = new Map<string, SocialConversation>();
  for (const conversation of inbox.conversations ?? []) all.set(conversation.id, conversation);
  const teamNotify = new Map(teams.map((community) => [community.id, community.notify]));
  for (const community of teams) {
    for (const channel of community.channels ?? []) all.set(channel.id, channel);
  }
  const quiet = (conversation: SocialConversation): boolean =>
    conversation.notify !== "all" ||
    (conversation.communityId !== null && teamNotify.get(conversation.communityId) === "none");
  const unread = [...all.values()]
    .filter((conversation) => conversation.unread > 0 && (conversation.mentioned || !quiet(conversation)))
    .sort((a, b) => b.sortAt - a.sortAt)
    .map((conversation) => ({
      name: conversationName(conversation, communities),
      count: conversation.unread,
      ...(conversation.mentioned ? { mentioned: true as const } : {}),
    }));
  return { unread, requests: (inbox.incomingRequests ?? []).map(personName) };
};

export const readMessagesAwareness = (value: unknown): MessagesAwareness | undefined => {
  if (!value || typeof value !== "object") return undefined;
  const record = value as { unread?: unknown; requests?: unknown };
  if (!Array.isArray(record.unread) || !Array.isArray(record.requests)) return undefined;
  const unread = record.unread.flatMap((entry) => {
    const item = entry as { name?: unknown; count?: unknown; mentioned?: unknown } | null;
    return item && typeof item.name === "string" && typeof item.count === "number" && item.count > 0
      ? [{ name: clean(item.name), count: Math.floor(item.count), ...(item.mentioned === true ? { mentioned: true as const } : {}) }]
      : [];
  });
  const requests = record.requests.filter((name): name is string => typeof name === "string").map(clean);
  return { unread, requests };
};

export const renderMessagesAwareness = (awareness: MessagesAwareness | undefined): string | undefined => {
  if (!awareness) return undefined;
  const listed = awareness.unread.slice(0, MAX_LISTED);
  const more = awareness.unread.length - listed.length;
  const lines = listed.length
    ? [
        "Unread in Messages:",
        ...listed.map((entry) => `- ${entry.name}: ${entry.count}${entry.mentioned ? ", mentions the user" : ""}`),
        ...(more > 0 ? [`- ${more} more conversations`] : []),
      ]
    : ["Nothing unread in Messages."];
  if (awareness.requests.length) lines.push(`Friend requests waiting: ${awareness.requests.slice(0, MAX_LISTED).join(", ")}`);
  return lines.join("\n");
};