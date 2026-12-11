import type { Context } from "@earendil-works/chord/context";
import type { Message, UserMessage } from "@earendil-works/pi-ai";
import { defineDoc, GenerationTask, hook, type ConversationId, type Harness, type Tx } from "@earendil-works/pi-durable";
import { piUserHidden, type PiPartMarks, type PiUserMessage } from "@stella/contracts/pi-chat";
import { appendMessageRefTag, formatMessageRefTag } from "@stella/contracts/reply-refs";
import { boundedReplay } from "./doc-checkpoint.ts";

const MAX_IDS = 2_000;
// A shared chat's number arrives with the cloud's answer to the turn's start, usually well inside this; offline
// or slow, the message goes out untagged rather than hold the reply (the number is for links, not the answer).
const RECORD_WAIT_MS = 1_000;
const TAGGED_RE = /<system-reminder>message #\d+<\/system-reminder>/;

export const NO_MESSAGE_ID = -1;

export const StellaMessageIdsDoc = defineDoc<{ ids: Record<string, number> }>({
  kind: "stella.message-ids",
  version: 1,
  scope: "conversation",
  history: "latest",
  fork: "current",
  initial: () => ({ ids: {} }),
  checkpointWhen: boundedReplay,
});

const messageIdWaiters = new Map<string, Set<() => void>>();

export const notifyMessageIds = (clientMsgIds: Iterable<string>): void => {
  for (const clientMsgId of clientMsgIds) {
    const set = messageIdWaiters.get(clientMsgId);
    if (!set) continue;
    messageIdWaiters.delete(clientMsgId);
    for (const wake of set) wake();
  }
};

const waitForAnyMessageId = (
  clientMsgIds: readonly string[],
  timeoutMs: number,
  signal: AbortSignal | undefined,
): Promise<void> =>
  new Promise((resolve) => {
    if (timeoutMs <= 0 || signal?.aborted) {
      resolve();
      return;
    }
    let settled = false;
    const cleanup = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", cleanup);
      for (const id of clientMsgIds) {
        const set = messageIdWaiters.get(id);
        if (!set) continue;
        set.delete(cleanup);
        if (set.size === 0) messageIdWaiters.delete(id);
      }
      resolve();
    };
    for (const id of clientMsgIds) {
      let set = messageIdWaiters.get(id);
      if (!set) {
        set = new Set();
        messageIdWaiters.set(id, set);
      }
      set.add(cleanup);
    }
    const timer = setTimeout(cleanup, timeoutMs);
    timer.unref?.();
    signal?.addEventListener("abort", cleanup, { once: true });
  });

export async function recordMessageIdsInTx(
  tx: Tx,
  conversationId: ConversationId,
  entries: ReadonlyArray<readonly [clientMsgId: string, seq: number]>,
): Promise<string[]> {
  if (entries.length === 0) return [];
  const doc = await tx.doc(StellaMessageIdsDoc, conversationId);
  const recorded: string[] = [];
  let changed = false;
  for (const [clientMsgId, seq] of entries) {
    if (doc.ids[clientMsgId] === seq || (seq === NO_MESSAGE_ID && doc.ids[clientMsgId] !== undefined)) {
      recorded.push(clientMsgId);
      continue;
    }
    doc.ids[clientMsgId] = seq;
    recorded.push(clientMsgId);
    changed = true;
  }
  if (changed) {
    const keys = Object.keys(doc.ids);
    for (const key of keys.slice(0, Math.max(0, keys.length - MAX_IDS))) delete doc.ids[key];
  }
  return recorded;
}

export async function recordMessageIds(
  harness: Harness,
  conversationId: ConversationId,
  entries: ReadonlyArray<readonly [clientMsgId: string, seq: number]>,
  context: Context,
): Promise<void> {
  if (entries.length === 0) return;
  const recorded = await harness.commit((tx) => recordMessageIdsInTx(tx, conversationId, entries), context);
  notifyMessageIds(recorded);
}

export async function recordMessageId(
  harness: Harness,
  conversationId: ConversationId,
  clientMsgId: string,
  seq: number,
  context: Context,
): Promise<void> {
  await recordMessageIds(harness, conversationId, [[clientMsgId, seq]], context);
}

const marksOf = (message: UserMessage): PiPartMarks[] =>
  typeof message.content === "string"
    ? []
    : message.content.flatMap((part) => {
        const marks = (part as { stella?: PiPartMarks }).stella;
        return marks ? [marks] : [];
      });

const hasTaggedText = (message: UserMessage): boolean =>
  typeof message.content === "string"
    ? TAGGED_RE.test(message.content)
    : message.content.some((part) => part.type === "text" && TAGGED_RE.test(part.text));

const untagged = (message: Message): { seq?: number; clientMsgId?: string } | undefined => {
  if (message.role !== "user" || piUserHidden(message as PiUserMessage) || hasTaggedText(message)) {
    return undefined;
  }
  const marks = marksOf(message);
  const seq = marks.find((mark) => typeof mark.seq === "number")?.seq;
  const clientMsgId = marks.find((mark) => typeof mark.clientMsgId === "string")?.clientMsgId;
  if (seq === undefined && clientMsgId === undefined) return undefined;
  return { ...(seq === undefined ? {} : { seq }), ...(clientMsgId ? { clientMsgId } : {}) };
};

const tagged = (message: UserMessage, seq: number): UserMessage => {
  if (typeof message.content === "string") return { ...message, content: appendMessageRefTag(message.content, seq) };
  const at = message.content.findLastIndex((part) => part.type === "text" && part.text.trim().length > 0);
  if (at < 0) return { ...message, content: [...message.content, { type: "text", text: formatMessageRefTag(seq) }] };
  return {
    ...message,
    content: message.content.map((part, index) =>
      index === at && part.type === "text" ? { ...part, text: appendMessageRefTag(part.text, seq) } : part,
    ),
  };
};

export const messageIdsHook = hook(GenerationTask, {
  beforeRequest: async (request, api, context) => {
    const pending = request.messages.map(untagged);
    if (!pending.some(Boolean)) return undefined;
    const read = async () => (await api.snapshot(StellaMessageIdsDoc, api.conversationId, context))?.ids ?? {};
    let ids = await read();
    const lastAnswered = request.messages.findLastIndex((message) => message.role === "assistant");
    const waitFor = pending.flatMap((entry, index) =>
      index > lastAnswered && entry?.seq === undefined && entry?.clientMsgId && ids[entry.clientMsgId] === undefined
        ? [entry.clientMsgId]
        : [],
    );
    if (waitFor.length > 0 && (await api.memo<boolean>(`message-ids:${waitFor.join(",")}`, context)) !== true) {
      const deadline = performance.now() + RECORD_WAIT_MS;
      while (waitFor.some((id) => ids[id] === undefined)) {
        const remaining = deadline - performance.now();
        if (remaining <= 0 || context.abortSignal?.aborted) break;
        const missing = waitFor.filter((id) => ids[id] === undefined);
        await waitForAnyMessageId(missing, remaining, context.abortSignal);
        ids = await read();
      }
      await api.memo(`message-ids:${waitFor.join(",")}`, true, context);
    }
    let changed = false;
    const messages = request.messages.map((message, index) => {
      const entry = pending[index];
      const seq = entry?.seq ?? (entry?.clientMsgId ? ids[entry.clientMsgId] : undefined);
      if (seq === undefined || seq === NO_MESSAGE_ID || message.role !== "user") return message;
      changed = true;
      return tagged(message, seq);
    });
    return changed ? { messages } : undefined;
  },
});
