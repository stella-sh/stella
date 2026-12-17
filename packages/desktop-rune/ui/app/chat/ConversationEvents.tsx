import type { ChatListBinding } from "@/chat/use-chat-scroll-management";
import { memo, useEffect, useMemo, useRef } from "react";
import type { MessageRecord } from "@stella/contracts/local-chat";
import { useEventRows } from "@/features/chat/hooks/use-event-rows";
import { useThreadActivity } from "@/features/chat/hooks/use-thread-activity";
import { useAgentParents } from "@/features/chat/hooks/use-agent-parents";
import { useDriveAttachmentPreviews } from "@/features/cloud/drive-attachment-previews";
import { ChatTimeline, type LegendContentStyle } from "@/chat/ChatTimeline";
import { publishRelayedAgents } from "@/features/app-source/app-source-store";
import type { InlineWorkingIndicatorMountProps } from "@/chat/InlineWorkingIndicator";
import {
  caughtUpThroughSeq,
  messageArrivalKnown,
  messageArrivedAt,
  recordMessageArrival,
  recordPresentMessage,
  recordSettledLanding,
  settledLandingAt,
} from "@/features/chat/lib/message-entry-animation-state";
import type { EventRowViewModel } from "@/features/chat/conversation-row-types";

type Props = {
  messages: MessageRecord[];
  conversationId?: string | null;
  maxItems?: number;
  pendingUserMessageId?: string | null;
  indicator?: InlineWorkingIndicatorMountProps;
  hasOlderMessages?: boolean;
  hasNewerMessages?: boolean;
  isLoadingOlder?: boolean;
  isLoadingHistory?: boolean;
  isOpeningHistory?: boolean;
  /** Asks for the page before the oldest record held (the chat's history pages). */
  onLoadOlder?: () => boolean | void | Promise<boolean>;
  list?: ChatListBinding;
  className?: string;
  contentContainerStyle?: LegendContentStyle;
  estimatedItemSize?: number;
  extraTail?: React.ReactNode;
  historyNotice?: string | null;
  alignItemsAtEnd?: boolean;
};

const EMPTY_TITLES: ReadonlyMap<string, string> = new Map();

const isMessageRow = (row: EventRowViewModel): boolean =>
  row.kind === "user" || row.kind === "assistant";

/**
 * Whether rows that showed up together are a sync rather than something happening now: any of
 * them came in a catch-up (a reconnect's replay, a backfill, what arrived while the app was away),
 * or they span more than one journal record (a live record comes alone, in its own commit).
 */
const landsSettled = (
  fresh: readonly EventRowViewModel[],
  sequenceById: ReadonlyMap<string, number>,
  conversationId: string | null | undefined,
): boolean => {
  const caughtUp = caughtUpThroughSeq(conversationId);
  const seqs = new Set<number>();
  for (const row of fresh) {
    const seq =
      sequenceById.get(row.id) ??
      (row.kind === "assistant" && row.sourceMessageId
        ? sequenceById.get(row.sourceMessageId)
        : undefined);
    if (seq === undefined) continue;
    if (seq <= caughtUp) return true;
    seqs.add(seq);
  }
  return seqs.size > 1;
};

function useMessageArrivals(
  rows: readonly EventRowViewModel[],
  messages: readonly MessageRecord[],
  conversationId: string | null | undefined,
  pendingUserMessageId: string | null | undefined,
  hasNewerMessages = false,
): void {
  const seededConversationRef = useRef<string | null | undefined>(undefined);
  const shownRef = useRef<{
    conversationId: string | null | undefined;
    rows: readonly EventRowViewModel[];
    pending: string | null | undefined;
    rowIds: ReadonlySet<string>;
    hasNewer: boolean;
  } | null>(null);
  const sequenceById = useMemo(() => {
    const byId = new Map<string, number>();
    for (const message of messages) {
      if (message.sequence !== undefined) byId.set(message._id, message.sequence);
    }
    return byId;
  }, [messages]);
  const tailAssistantId = useMemo(() => {
    for (let index = rows.length - 1; index >= 0; index -= 1) {
      const row = rows[index];
      if (row?.kind === "assistant") return row.id;
    }
    return null;
  }, [rows]);

  // Recorded while rendering, so a message's first frame already carries its entrance rather
  // than gaining it a commit later (and no second commit to announce it). The writes are
  // idempotent: a message keeps the first of arrival or presence it was given. A conversation is
  // seeded once its rows exist, so what it opens with (a welcome included) is present, not
  // arriving. Rows that land settled (a reopen's catch-up, a reconnect's sync) are present too,
  // and so is history the retained window exposes: scrolling up past it trims newer rows off the
  // bottom (`hasNewerMessages`), and jumping back from an older window lands on rows that were
  // already there. Only a message seen arriving live, while the chat was open, caught up and at
  // its newest window, plays its entrance. Never gated on wall-clock timestamps.
  // A render that changes none of the arrival inputs (a status or indicator update over the same
  // rows) has nothing new to record: skip rescanning the window.
  const prev = shownRef.current;
  if (
    prev !== null &&
    prev.rows === rows &&
    prev.conversationId === conversationId &&
    prev.pending === pendingUserMessageId &&
    prev.hasNewer === hasNewerMessages &&
    seededConversationRef.current === conversationId
  ) {
    return;
  }
  if (seededConversationRef.current !== conversationId) {
    if (rows.length > 0) {
      seededConversationRef.current = conversationId;
      if (tailAssistantId) recordPresentMessage(tailAssistantId);
    }
  } else {
    const last = shownRef.current;
    const sameConversation = last !== null && last.conversationId === conversationId;
    const shown = sameConversation ? last.rowIds : null;
    const historical = hasNewerMessages || (sameConversation && last.hasNewer);
    const fresh = shown
      ? rows.filter(
          (row) =>
            isMessageRow(row) &&
            !shown.has(row.id) &&
            row.id !== pendingUserMessageId &&
            !messageArrivalKnown(row.id),
        )
      : [];
    if (fresh.length > 0 && (historical || landsSettled(fresh, sequenceById, conversationId))) {
      for (const row of fresh) recordPresentMessage(row.id);
      if (!historical) recordSettledLanding(conversationId);
    } else if (tailAssistantId) {
      if (historical || shown?.has(tailAssistantId)) recordPresentMessage(tailAssistantId);
      else recordMessageArrival(tailAssistantId);
    }
  }
  if (pendingUserMessageId) recordMessageArrival(pendingUserMessageId);
  if (rows.length > 0) {
    shownRef.current = {
      conversationId,
      rows,
      pending: pendingUserMessageId,
      rowIds: new Set(rows.filter(isMessageRow).map((row) => row.id)),
      hasNewer: hasNewerMessages,
    };
  }
}

const arrivalRowCache = new WeakMap<EventRowViewModel, { arrivedAt: number; row: EventRowViewModel }>();

const withArrival = (row: EventRowViewModel): EventRowViewModel => {
  if (row.kind !== "user" && row.kind !== "assistant") return row;
  const arrivedAt = messageArrivedAt(row.id);
  if (arrivedAt === undefined) return row;
  if (row.arrivedAt === arrivedAt) return row;
  const cached = arrivalRowCache.get(row);
  if (cached && cached.arrivedAt === arrivedAt) return cached.row;
  const annotated = { ...row, arrivedAt };
  arrivalRowCache.set(row, { arrivedAt, row: annotated });
  return annotated;
};

export const ConversationEvents = memo(function ConversationEvents({
  messages,
  conversationId,
  maxItems,
  pendingUserMessageId,
  indicator,
  hasOlderMessages,
  hasNewerMessages,
  isLoadingOlder,
  isLoadingHistory,
  isOpeningHistory,
  onLoadOlder,
  list,
  className,
  contentContainerStyle,
  estimatedItemSize,
  extraTail,
  historyNotice,
  alignItemsAtEnd,
}: Props) {
  const activity = useThreadActivity(conversationId);
  const agentTitlesKey =
    activity.records.length === 0
      ? ""
      : activity.records
          .map((record) => `${record.threadId}\u001f${record.description ?? ""}`)
          .join("\u001e");
  const agentTitles = useMemo<ReadonlyMap<string, string>>(() => {
    if (!agentTitlesKey) return EMPTY_TITLES;
    const titles = new Map<string, string>();
    for (const entry of agentTitlesKey.split("\u001e")) {
      const [threadId, title] = entry.split("\u001f");
      if (threadId && title) titles.set(threadId, title);
    }
    return titles;
  }, [agentTitlesKey]);
  const agentParents = useAgentParents(conversationId, activity.records);
  const presentedMessages = useDriveAttachmentPreviews(messages);
  const { rows: projectedRows } = useEventRows({
    messages: presentedMessages,
    maxItems,
    agentTitles,
    agentParents,
  });

  const relayedKey = useMemo(() => {
    let parts: string[] | null = null;
    for (let i = 0; i < projectedRows.length; i += 1) {
      const row = projectedRows[i]!;
      if (row.kind !== "assistant" || !row.agentCompletion?.sections.length) continue;
      parts ??= [];
      for (const section of row.agentCompletion.sections) parts.push(section.agentId);
    }
    return parts ? parts.join("\n") : "";
  }, [projectedRows]);
  useEffect(() => {
    if (conversationId) {
      publishRelayedAgents(conversationId, relayedKey ? relayedKey.split("\n") : []);
    }
  }, [conversationId, relayedKey]);

  useMessageArrivals(
    projectedRows,
    presentedMessages,
    conversationId,
    pendingUserMessageId,
    hasNewerMessages,
  );
  const rows = useMemo(() => {
    void pendingUserMessageId;
    let changed = false;
    const next = projectedRows.map((row) => {
      const annotated = withArrival(row);
      if (annotated !== row) changed = true;
      return annotated;
    });
    return changed ? next : projectedRows;
  }, [pendingUserMessageId, projectedRows]);

  return (
    <ChatTimeline
      rows={rows}
      conversationId={conversationId}
      hasOlderEvents={hasOlderMessages}
      isLoadingOlder={isLoadingOlder}
      isLoadingHistory={isLoadingHistory}
      isOpeningHistory={isOpeningHistory}
      onLoadOlder={onLoadOlder}
      indicator={indicator}
      list={list}
      className={className}
      contentContainerStyle={contentContainerStyle}
      estimatedItemSize={estimatedItemSize}
      extraTail={extraTail}
      historyNotice={historyNotice}
      alignItemsAtEnd={alignItemsAtEnd}
      settledLandingAt={settledLandingAt(conversationId)}
    />
  );
});
