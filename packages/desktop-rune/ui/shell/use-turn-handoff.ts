import { steadyNow } from "@stella/contracts/server-clock";
import { useEffect, useRef, useState } from "react";
import type { EventRecord } from "@stella/contracts/local-chat";

const IDLE_HOLD_MS = 10_000;

type Handoff = {
  conversationId: string | null;
  messageId: string;
  turnAtSend: string | null;
  started: boolean;
  idleSince?: number;
};

const notSent = (events: readonly EventRecord[], messageId: string): boolean =>
  events.some(
    (event) =>
      event._id === messageId &&
      (event.payload as { sendFailed?: unknown } | undefined)?.sendFailed !== undefined,
  );

const isMessage = (record: EventRecord, messageId: string) =>
  record._id === messageId ||
  (record.payload as { originUserMessageId?: unknown } | undefined)?.originUserMessageId === messageId;

const idsOf = (records: readonly EventRecord[], messageId: string): Set<string> => {
  const ids = new Set([messageId]);
  for (const record of records) if (record.type === "user_message" && isMessage(record, messageId)) ids.add(record._id);
  return ids;
};

const replyOwner = (record: EventRecord): string | undefined => {
  const owner = (record.payload as { userMessageId?: unknown } | undefined)?.userMessageId;
  return typeof owner === "string" && owner ? owner : undefined;
};

const repliedTo = (records: readonly EventRecord[], ids: ReadonlySet<string>): boolean => {
  let found = false;
  for (const record of records) {
    if (record.type === "assistant_message") {
      const owner = replyOwner(record);
      if (owner !== undefined ? ids.has(owner) : found) return true;
      continue;
    }
    if (ids.has(record._id)) found = true;
  }
  return false;
};

export const useTurnHandoff = ({
  conversationId,
  sentMessageId,
  optimisticEvents,
  persistedMessages,
  awaitingAdmission,
  turnRunning,
  turnKey,
  runningPromptIds,
}: {
  conversationId: string | null;
  sentMessageId: string | null;
  optimisticEvents: readonly EventRecord[];
  persistedMessages: readonly EventRecord[];
  awaitingAdmission: boolean;
  turnRunning: boolean;
  turnKey: string | null;
  runningPromptIds: ReadonlySet<string>;
}): boolean => {
  const handoffRef = useRef<Handoff | null>(null);
  const seenRef = useRef<{ conversationId: string | null; ids: Set<string> } | null>(null);
  const [, setExpired] = useState(0);

  let handoff = handoffRef.current;
  if (handoff && handoff.conversationId !== conversationId) handoff = null;
  const seen = seenRef.current;
  if (!seen || seen.conversationId !== conversationId) {
    seenRef.current = { conversationId, ids: new Set(sentMessageId ? [sentMessageId] : []) };
    if (awaitingAdmission && sentMessageId) handoff = { conversationId, messageId: sentMessageId, turnAtSend: turnRunning ? turnKey : null, started: false };
  } else if (sentMessageId && !seen.ids.has(sentMessageId)) {
    seen.ids.add(sentMessageId);
    if (seen.ids.size > 100) seen.ids.delete(seen.ids.values().next().value!);
    handoff = { conversationId, messageId: sentMessageId, turnAtSend: turnRunning ? turnKey : null, started: false };
  }
  if (handoff && !handoff.started && notSent(optimisticEvents, handoff.messageId)) handoff = { ...handoff, started: true };
  const ids = handoff ? idsOf(persistedMessages, handoff.messageId) : null;
  if (handoff && ids && !handoff.started) {
    const ownTurn = runningPromptIds.size === 0 || [...ids].some((id) => runningPromptIds.has(id));
    if (turnKey !== null && turnKey !== handoff.turnAtSend && ownTurn) handoff = { ...handoff, started: true };
    else if (turnRunning || awaitingAdmission) {
      if (handoff.idleSince !== undefined) handoff = { ...handoff, idleSince: undefined };
    } else if (handoff.idleSince === undefined) handoff = { ...handoff, idleSince: steadyNow() };
  }
  handoffRef.current = handoff;

  const idleSince = handoff?.idleSince;
  const waiting =
    handoff !== null &&
    !handoff.started &&
    (idleSince === undefined || steadyNow() - idleSince < IDLE_HOLD_MS) &&
    !repliedTo(persistedMessages, ids ?? new Set([handoff.messageId]));

  useEffect(() => {
    if (!waiting || idleSince === undefined) return;
    const timer = setTimeout(
      () => setExpired((count) => count + 1),
      Math.max(0, idleSince + IDLE_HOLD_MS - steadyNow()),
    );
    return () => clearTimeout(timer);
  }, [waiting, idleSince]);

  return waiting;
};
