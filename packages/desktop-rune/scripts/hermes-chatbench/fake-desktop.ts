import type { LocalChatUpdatedPayload, MessageRecord } from "@stella/contracts/local-chat";

type Conversation = { messages: MessageRecord[]; index: Map<string, number> };

const conversations = new Map<string, Conversation>();
const updateListeners = new Set<(payload: LocalChatUpdatedPayload | null) => void>();

export const desktopStats = { calls: 0, unknownCalls: new Map<string, number>() };

export function putConversation(id: string, messages: MessageRecord[]) {
  conversations.set(id, { messages, index: new Map(messages.map((m, i) => [m._id, i])) });
}

const later = <T,>(value: () => T): Promise<T> => new Promise((resolve) => setTimeout(() => resolve(value()), 0));

const window_ = (messages: MessageRecord[], max: number, from: "newest" | "oldest") => {
  const slice = from === "newest" ? messages.slice(Math.max(0, messages.length - max)) : messages.slice(0, max);
  const last = slice.at(-1);
  return {
    messages: slice,
    visibleMessageCount: messages.length,
    ...(last ? { nextCursor: { timestamp: last.timestamp, id: last._id, sequence: last.sequence } } : {}),
  };
};

const before = (c: Conversation, id: string) => {
  const at = c.index.get(id);
  return at === undefined ? [] : c.messages.slice(0, at);
};
const after = (c: Conversation, id: string) => {
  const at = c.index.get(id);
  return at === undefined ? c.messages : c.messages.slice(at + 1);
};

export const localChat = {
  listMessages: ({ conversationId, maxVisibleMessages }: { conversationId: string; maxVisibleMessages: number }) =>
    later(() => window_(conversations.get(conversationId)?.messages ?? [], maxVisibleMessages, "newest")),
  listMessagesBefore: ({ conversationId, beforeId, maxVisibleMessages }: { conversationId: string; beforeId: string; maxVisibleMessages: number }) =>
    later(() => {
      const c = conversations.get(conversationId);
      return window_(c ? before(c, beforeId) : [], maxVisibleMessages, "newest");
    }),
  listMessagesAfter: ({ conversationId, afterId, maxVisibleMessages }: { conversationId: string; afterId: string; maxVisibleMessages: number }) =>
    later(() => {
      const c = conversations.get(conversationId);
      return window_(c ? after(c, afterId) : [], maxVisibleMessages, "oldest");
    }),
  onUpdated: (listener: (payload: LocalChatUpdatedPayload | null) => void) => {
    updateListeners.add(listener);
    return () => updateListeners.delete(listener);
  },
};

export function patchMessage(conversationId: string, message: MessageRecord) {
  const c = conversations.get(conversationId);
  const at = c?.index.get(message._id);
  if (!c || at === undefined) return;
  c.messages[at] = message;
  const { toolEvents: _tools, toolEventSummary: _summary, ...event } = message;
  for (const listener of updateListeners) listener({ conversationId, event });
}

const EMPTY_ITERATOR = () => [][Symbol.iterator]();

const noop = (path: string): unknown =>
  new Proxy(function () {}, {
    get(_target, key) {
      if (key === "then") return (resolve?: (value: unknown) => unknown, reject?: (error: unknown) => unknown) => Promise.resolve(undefined).then(resolve, reject);
      if (key === "catch" || key === "finally") return (fn?: () => unknown) => (key === "finally" ? Promise.resolve(undefined).finally(fn) : Promise.resolve(undefined));
      if (key === Symbol.iterator) return EMPTY_ITERATOR;
      if (key === Symbol.toPrimitive) return () => "";
      if (typeof key === "symbol") return undefined;
      return noop(`${path}.${key}`);
    },
    apply() {
      desktopStats.unknownCalls.set(path, (desktopStats.unknownCalls.get(path) ?? 0) + 1);
      return noop(`${path}()`);
    },
  });

export const fakeDesktop = new Proxy({ localChat } as Record<string, unknown>, {
  get(target, key) {
    if (typeof key === "symbol") return undefined;
    if (key in target) return target[key];
    return noop(`desktop.${key}`);
  },
});