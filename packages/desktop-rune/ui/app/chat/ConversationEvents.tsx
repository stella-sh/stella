import type { ChatListBinding } from "@/chat/use-chat-scroll-management";
import { memo, useEffect, useLayoutEffect, useMemo, useReducer, useRef } from "react";
import type { MessageRecord } from "@stella/contracts/local-chat";
import { useEventRows } from "@/features/chat/hooks/use-event-rows";
import { useThreadActivity } from "@/features/chat/hooks/use-thread-activity";
import { useAgentParents } from "@/features/chat/hooks/use-agent-parents";
import { useDriveAttachmentPreviews } from "@/features/cloud/drive-attachment-previews";
import { ChatTimeline, type LegendContentStyle } from "@/chat/ChatTimeline";
import { publishRelayedAgents } from "@/features/app-source/app-source-store";
import type { InlineWorkingIndicatorMountProps } from "@/chat/InlineWorkingIndicator";
import {
  messageArrivedAt,
  recordMessageArrival,
  recordPresentMessage,
} from "@/features/chat/lib/message-entry-animation-state";
import type { EventRowViewModel } from "@/features/chat/conversation-row-types";

type Props = {
  messages: MessageRecord[];
  conversationId?: string | null;
  maxItems?: number;
  runningPromptIds?: ReadonlySet<string>;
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

function useMessageArrivals(
  rows: readonly EventRowViewModel[],
  conversationId: string | null | undefined,
  pendingUserMessageId: string | null | undefined,
  hasNewerMessages = false,
): number {
  const [version, bump] = useReducer((current: number) => current + 1, 0);
  const seededConversationRef = useRef<string | null | undefined>(undefined);
  const prevRowIdsRef = useRef<Set<string>>(new Set());
  const prevHasNewerRef = useRef(false);
  const tailAssistantId = useMemo(() => {
    for (let index = rows.length - 1; index >= 0; index -= 1) {
      const row = rows[index];
      if (row?.kind === "assistant") return row.id;
    }
    return null;
  }, [rows]);

  useLayoutEffect(() => {
    let changed = false;
    const prevRowIds = prevRowIdsRef.current;
    const prevHasNewer = prevHasNewerRef.current;
    // A new host knows the selected chat before its history arrives. The empty shell isn't
    // the first page: replaying the last reply's entrance would make an unchanged window morph.
    if (seededConversationRef.current !== conversationId || prevRowIds.size === 0) {
      seededConversationRef.current = conversationId;
      if (tailAssistantId) recordPresentMessage(tailAssistantId);
    } else if (tailAssistantId) {
      const isHistoricalExposure =
        hasNewerMessages ||
        prevHasNewer ||
        prevRowIds.has(tailAssistantId);
      if (isHistoricalExposure) {
        recordPresentMessage(tailAssistantId);
      } else {
        changed = recordMessageArrival(tailAssistantId);
      }
    }
    if (pendingUserMessageId) {
      changed = recordMessageArrival(pendingUserMessageId) || changed;
    }
    const nextRowIds = new Set<string>();
    for (let i = 0; i < rows.length; i += 1) {
      nextRowIds.add(rows[i]!.id);
    }
    prevRowIdsRef.current = nextRowIds;
    prevHasNewerRef.current = hasNewerMessages;
    if (changed) bump();
  }, [conversationId, hasNewerMessages, pendingUserMessageId, rows, tailAssistantId]);
  return version;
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
  runningPromptIds,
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
    runningPromptIds,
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

  const arrivalVersion = useMessageArrivals(
    projectedRows,
    conversationId,
    pendingUserMessageId,
    hasNewerMessages,
  );
  const rows = useMemo(() => {
    void arrivalVersion;
    let changed = false;
    const next = projectedRows.map((row) => {
      const annotated = withArrival(row);
      if (annotated !== row) changed = true;
      return annotated;
    });
    return changed ? next : projectedRows;
  }, [arrivalVersion, projectedRows]);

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
    />
  );
});
