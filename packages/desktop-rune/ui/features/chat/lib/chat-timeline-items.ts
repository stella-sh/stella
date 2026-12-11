import type { EventRowViewModel } from "@/features/chat/conversation-row-types";
import { eventRowRendersContent } from "@/features/chat/lib/assistant-row-content";
import type { UserAskRecord } from "@stella/contracts/user-ask-deck";

export type ChatTimelineItem =
  | {
      id: string;
      type: "message";
      row: EventRowViewModel;
    }
  | {
      id: "chat-timeline:working-indicator";
      type: "working-indicator";
    }
  | {
      id: string;
      type: "ask-record";
      record: UserAskRecord;
    }
;

const askRecordSignature = (record: UserAskRecord): string =>
  record.answers.map((answer) => answer.question).join("\u0000");

/**
 * A question Stella asked and the answer given, when no reply in the chat carries it (it was answered
 * here, or an agent asked it), sits where it was asked: before the first message newer than the
 * question. Placed by time, it stays there however the chat is drawn: a first draw of only the newest
 * messages, a page of history loading above, the app reopened. One asked before every message shown,
 * while older history isn't, belongs in that history and isn't shown until it loads.
 */
export const buildChatTimelineItems = (args: {
  rows: EventRowViewModel[];
  includeWorkingIndicator: boolean;
  askRecords?: readonly UserAskRecord[];
  /** Older messages exist that aren't among `rows`. */
  olderHidden?: boolean;
}): ChatTimelineItem[] => {
  const shown = args.rows.filter(eventRowRendersContent);
  const shownRecords = new Set<string>();
  for (const row of shown) {
    if (row.kind !== "assistant") continue;
    for (const record of row.askRecords ?? []) {
      shownRecords.add(record.toolCallId ?? record.id);
      shownRecords.add(askRecordSignature(record));
    }
  }
  const records = (args.askRecords ?? [])
    .filter((record) => !shownRecords.has(record.toolCallId ?? record.id) && !shownRecords.has(askRecordSignature(record)))
    .sort((left, right) => left.createdAt - right.createdAt);

  const items: ChatTimelineItem[] = [];
  let next = 0;
  const placeRecordsBefore = (at: number) => {
    while (next < records.length && records[next]!.createdAt < at) {
      const record = records[next]!;
      next += 1;
      if (items.length === 0 && args.olderHidden) continue;
      items.push({ id: `chat-timeline:ask-record:${record.id}`, type: "ask-record", record });
    }
  };
  for (const row of shown) {
    if (row.timestampMs !== undefined) placeRecordsBefore(row.timestampMs);
    items.push({ id: row.id, type: "message", row });
  }
  placeRecordsBefore(Number.POSITIVE_INFINITY);

  if (args.includeWorkingIndicator) {
    items.push({
      id: "chat-timeline:working-indicator",
      type: "working-indicator",
    });
  }

  return items;
};
