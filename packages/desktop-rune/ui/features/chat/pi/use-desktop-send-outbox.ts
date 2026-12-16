import { useEffect, useMemo, useSyncExternalStore } from "react";
import type { MessageRecord } from "@stella/contracts/local-chat";
import type { EventRecord } from "@/features/chat/lib/event-transforms";
import { acceptedUserMessageIds } from "@/features/chat/lib/accepted-user-message-ids";
import { provideCloudSendRecovery } from "@/features/cloud/cloud-send-recovery";
import { desktopSendOutbox, type QueuedSend } from "./desktop-send-outbox";

const markOf = (entry: QueuedSend) => ({
  ...(entry.failed ? { sendFailed: entry.failed } : {}),
  ...(entry.sentAfterSequence !== undefined
    ? { sentAfterSequence: entry.sentAfterSequence }
    : {}),
});

// A send that fell back to a local turn has a recorded row, which hides the outbox's copy: mark that row instead.
export const withFailedSends = (
  messages: MessageRecord[],
  sends: readonly QueuedSend[],
  conversationId: string | null,
): MessageRecord[] => {
  const failed = new Map<string, string>();
  for (const entry of sends) {
    if (entry.conversationId !== conversationId || !entry.failed) continue;
    for (const id of desktopSendOutbox.idsOf(entry.requestId)) failed.set(id, entry.failed);
  }
  if (failed.size === 0) return messages;
  let changed = false;
  const marked = messages.map((message) => {
    const reason = message.type === "user_message" && message.payload?.sendFailed === undefined ? failed.get(message._id) : undefined;
    if (reason === undefined) return message;
    changed = true;
    return { ...message, payload: { ...message.payload, sendFailed: reason } };
  });
  return changed ? marked : messages;
};

export function useDesktopSendOutbox(args: {
  conversationId: string | null;
  enabled: boolean;
  optimistic: EventRecord[];
  persisted: readonly MessageRecord[];
}): EventRecord[] {
  const { conversationId, enabled, optimistic, persisted } = args;
  const queued = useSyncExternalStore(
    desktopSendOutbox.subscribe,
    desktopSendOutbox.getSnapshot,
    desktopSendOutbox.getSnapshot,
  );
  useEffect(() => {
    if (!enabled) return;
    desktopSendOutbox.setActive(conversationId);
    return () => desktopSendOutbox.setActive(null);
  }, [conversationId, enabled]);
  useEffect(() => {
    if (!enabled) return;
    return provideCloudSendRecovery({
      retry: (requestId) => desktopSendOutbox.retry(requestId),
      dismiss: (requestId) => desktopSendOutbox.remove(requestId),
    });
  }, [enabled]);
  return useMemo(() => {
    if (!enabled || !conversationId) return optimistic;
    const mine = queued.filter((entry) => entry.conversationId === conversationId);
    if (
      mine.length === 0 &&
      !optimistic.some(
        (event) =>
          desktopSendOutbox.wasRemoved(event._id) ||
          desktopSendOutbox.currentId(event._id) !== event._id,
      )
    ) {
      return optimistic;
    }
    const byId = new Map(mine.map((entry) => [entry.requestId, entry]));
    const accepted = acceptedUserMessageIds(persisted);
    const arrived = (requestId: string) =>
      desktopSendOutbox.idsOf(requestId).some((id) => accepted.has(id));
    const shown = new Set<string>();
    const events: EventRecord[] = [];
    for (const event of optimistic) {
      if (desktopSendOutbox.wasRemoved(event._id)) continue;
      const id = desktopSendOutbox.currentId(event._id);
      if (id !== event._id && arrived(event._id)) continue;
      const entry = byId.get(id);
      shown.add(id);
      const current = id === event._id ? event : { ...event, _id: id };
      events.push(entry ? { ...current, payload: { ...current.payload, ...markOf(entry) } } : current);
    }
    for (const entry of mine) {
      if (shown.has(entry.requestId) || arrived(entry.requestId)) continue;
      const attachments = entry.send?.attachments;
      events.push({
        _id: entry.requestId,
        type: "user_message",
        timestamp: entry.createdAtMs,
        payload: {
          text: entry.text,
          ...(Array.isArray(attachments) && attachments.length > 0 ? { attachments } : {}),
          ...markOf(entry),
        },
      } as EventRecord);
    }
    return events;
  }, [conversationId, enabled, optimistic, persisted, queued]);
}
