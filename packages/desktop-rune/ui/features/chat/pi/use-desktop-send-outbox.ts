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
    // A message a Retry sent again under a fresh id has arrived once any of its ids is in the transcript.
    const arrived = (requestId: string) =>
      desktopSendOutbox.idsOf(requestId).some((id) => accepted.has(id));
    const shown = new Set<string>();
    const events: EventRecord[] = [];
    for (const event of optimistic) {
      if (desktopSendOutbox.wasRemoved(event._id)) continue;
      // Shown under the id it goes by now, so its Retry and Remove act on the send that is waiting.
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
