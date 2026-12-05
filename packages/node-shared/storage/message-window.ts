import { isUiHiddenChatMessagePayload } from "@stella/contracts/chat-event-visibility";
import { groupChatTurns } from "@stella/contracts/chat-turn-grouping";
import type { ConversationFocusRoot } from "@stella/contracts/reply-refs";
import {
  CHAT_MESSAGE_TYPES,
  CUTOFF_SCAN_CEILING,
  ENTRY_SELECT,
  LIFECYCLE_EVENT_TYPES,
  NON_EVENT_TYPES,
  TIMELINE_EVENT_TYPES,
  TOOL_EVENT_TYPES,
  cursorKeyset,
  placeholders,
  type ChatLog,
  type EntryRow,
} from "./chat-log.js";
import {
  requireConversationId,
  type CachedStatements,
  type LocalChatEventRecord,
  type SqliteConnection,
} from "./shared.js";
import {
  EAGER_TOOL_EVENT_LIMIT,
  EAGER_TOOL_EVENT_SIDE_LIMIT,
  compareTimelineCursor,
  projectLocalChatUpdateEventWithMetadata,
  type Cursor,
} from "./view.js";

const MAX_VISIBLE_MESSAGE_WINDOW = 500;
const BATCH_TOOL_GAP_MAX_SPAN = 48;
const BATCH_TOOL_FALLBACK_CHUNK = 8;

export type ChatMessageRecord = LocalChatEventRecord & {
  toolEvents: LocalChatEventRecord[];
  toolEventSummary?: {
    totalCount: number;
    loadedCount: number;
    truncated: boolean;
    totalCountIsLowerBound?: boolean;
    detailLoaded?: boolean;
  };
};

export type ChatMessageWindow = {
  messages: ChatMessageRecord[];
  visibleMessageCount: number;
  nextCursor?: Cursor;
};

function cursorFromRow(row: {
  timestamp?: number;
  id?: string;
  sequence?: number;
}): Cursor | null {
  return typeof row?.timestamp === "number" && typeof row.id === "string"
    ? {
        timestamp: row.timestamp,
        id: row.id,
        ...(typeof row.sequence === "number" ? { sequence: row.sequence } : {}),
      }
    : null;
}

const continuesRun = (row: LocalChatEventRecord): boolean =>
  row.type === "user_message" && (row.payload as { continuesRun?: unknown } | undefined)?.continuesRun === true;

export function assembleMessageWindow(rows: LocalChatEventRecord[]): {
  messages: ChatMessageRecord[];
  visibleMessageCount: number;
} {
  return groupChatTurns(
    rows,
    (row): ChatMessageRecord => ({
      ...row,
      toolEvents: [],
    }),
    undefined,
    continuesRun,
  );
}

function trimMessageWindow(
  window: { messages: ChatMessageRecord[]; visibleMessageCount: number },
  cutoff: Cursor | null,
): { messages: ChatMessageRecord[]; visibleMessageCount: number } {
  if (!cutoff) return window;
  let visibleMessageCount = 0;
  const messages = window.messages.filter((message) => {
    const keep =
      compareTimelineCursor(
        {
          timestamp: message.timestamp,
          id: message._id,
          ...(typeof message.sequence === "number"
            ? { sequence: message.sequence }
            : {}),
        },
        cutoff,
      ) >= 0;
    if (
      keep &&
      !isUiHiddenChatMessagePayload((message.payload as never) ?? null)
    ) {
      visibleMessageCount += 1;
    }
    return keep;
  });
  return { messages, visibleMessageCount };
}

function limitChangedMessageWindow(
  window: { messages: ChatMessageRecord[]; visibleMessageCount: number },
  after: Cursor,
  maxVisibleMessages: number,
): { messages: ChatMessageRecord[]; visibleMessageCount: number } {
  const messages: ChatMessageRecord[] = [];
  let visibleMessageCount = 0;
  for (const message of window.messages) {
    const messageChanged =
      compareTimelineCursor(
        {
          timestamp: message.timestamp,
          id: message._id,
          ...(typeof message.sequence === "number"
            ? { sequence: message.sequence }
            : {}),
        },
        after,
      ) > 0;
    const toolEventsChanged = message.toolEvents.some(
      (event) =>
        compareTimelineCursor(
          {
            timestamp: event.timestamp,
            id: event._id,
            ...(typeof event.sequence === "number"
              ? { sequence: event.sequence }
              : {}),
          },
          after,
        ) > 0,
    );
    if (!messageChanged && !toolEventsChanged) continue;
    messages.push(message);
    if (!isUiHiddenChatMessagePayload((message.payload as never) ?? null)) {
      visibleMessageCount += 1;
    }
    if (visibleMessageCount >= maxVisibleMessages) {
      break;
    }
  }
  return { messages, visibleMessageCount };
}

export class MessageWindowReader {
  private readonly cached: CachedStatements;

  constructor(
    private readonly db: SqliteConnection,
    private readonly log: ChatLog,
  ) {
    this.cached = db.statements;
  }

  private fetchEntryRows(args: {
    conversationId: string;
    types?: readonly string[];
    visibleOnly?: boolean;
    from?: Cursor | null;
    after?: Cursor | null;
    before?: Cursor | null;
    until?: Cursor | null;
    limit?: number | null;
  }): LocalChatEventRecord[] {
    const types =
      args.types && args.types.length > 0 ? args.types : TIMELINE_EVENT_TYPES;
    const clauses = [
      "entry.conversation_id = ?",
      `entry.type IN (${placeholders(types)})`,
    ];
    const params: unknown[] = [args.conversationId, ...types];
    if (args.visibleOnly) clauses.push("entry.visible = 1");
    const bounds: Array<[Cursor | null | undefined, ">" | ">=" | "<"]> = [
      [args.from, ">="],
      [args.after, ">"],
      [args.before, "<"],
      [args.until, "<"],
    ];
    for (const [cursor, op] of bounds) {
      if (!cursor) continue;
      const k = cursorKeyset(
        op,
        this.log.resolveCursorSequence(args.conversationId, cursor),
      );
      clauses.push(k.clause);
      params.push(...k.params);
    }
    const limit =
      typeof args.limit === "number" && Number.isFinite(args.limit)
        ? Math.max(1, Math.floor(args.limit))
        : null;
    if (limit !== null) params.push(limit);
    const rows = this.cached
      .prepare(
        `SELECT ${ENTRY_SELECT} FROM entry
         WHERE ${clauses.join(" AND ")}
         ORDER BY entry.seq ASC
         ${limit !== null ? "LIMIT ?" : ""}`,
      )
      .all(...params) as EntryRow[];
    return rows.map((row) => this.log.deserializeEventRow(row));
  }

  private findVisibleMessageCutoffPaged(
    conversationId: string,
    maxVisibleMessages: number,
    initialBefore: Cursor | null,
  ): Cursor | null {
    const before = this.log.resolveCursorSequence(
      conversationId,
      initialBefore,
    );
    const beforeKeyset = before ? cursorKeyset("<", before) : null;
    const params: unknown[] = [conversationId];
    if (beforeKeyset) params.push(...beforeKeyset.params);
    params.push(maxVisibleMessages - 1);
    const row = this.cached
      .prepare(
        `SELECT entry.created_at AS timestamp, entry.id AS id, entry.seq AS sequence
         FROM entry
         WHERE entry.conversation_id = ?
           AND entry.visible = 1
           ${beforeKeyset ? `AND ${beforeKeyset.clause}` : ""}
         ORDER BY entry.seq DESC
         LIMIT 1 OFFSET ?`,
      )
      .get(...params) as
      | { timestamp?: number; id?: string; sequence?: number }
      | undefined;
    return row ? cursorFromRow(row) : null;
  }

  findVisibleMessagePageEndAfter(
    conversationId: string,
    maxVisibleMessages: number,
    initialAfter: Cursor,
  ): Cursor | null {
    conversationId = requireConversationId(conversationId);
    const after = this.log.resolveCursorSequence(conversationId, initialAfter);
    const keyset = cursorKeyset(">", after);
    const rows = this.cached
      .prepare(
        `SELECT entry.created_at AS timestamp, entry.id AS id, entry.seq AS sequence
         FROM entry
         WHERE entry.conversation_id = ?
           AND entry.visible = 1
           AND ${keyset.clause}
         ORDER BY entry.seq ASC
         LIMIT ?`,
      )
      .all(conversationId, ...keyset.params, maxVisibleMessages) as Array<{
      timestamp?: number;
      id?: string;
      sequence?: number;
    }>;
    const row = rows.at(-1);
    return row ? cursorFromRow(row) : null;
  }

  findVisibleMessageCursorAfter(
    conversationId: string,
    initialAfter: Cursor,
  ): Cursor | null {
    conversationId = requireConversationId(conversationId);
    const after = this.log.resolveCursorSequence(conversationId, initialAfter);
    const keyset = cursorKeyset(">", after);
    const row = this.cached
      .prepare(
        `SELECT entry.created_at AS timestamp, entry.id AS id, entry.seq AS sequence
         FROM entry
         WHERE entry.conversation_id = ?
           AND entry.visible = 1
           AND ${keyset.clause}
         ORDER BY entry.seq ASC
         LIMIT 1`,
      )
      .get(conversationId, ...keyset.params) as
      | { timestamp?: number; id?: string; sequence?: number }
      | undefined;
    return row ? cursorFromRow(row) : null;
  }

  private findTurnFetchCutoff(
    conversationId: string,
    cutoff: Cursor | null,
  ): Cursor | null {
    if (!cutoff) return null;
    const resolved = this.log.resolveCursorSequence(conversationId, cutoff);
    const keyset = cursorKeyset("<=", resolved);
    const row = this.cached
      .prepare(
        `SELECT entry.created_at AS timestamp, entry.id AS id, entry.seq AS sequence
         FROM entry
         WHERE entry.conversation_id = ?
           AND entry.type = 'user_message'
           AND entry.visible = 1
           AND ${keyset.clause}
           AND CASE WHEN json_valid(entry.payload) THEN coalesce(json_extract(entry.payload, '$.continuesRun'), 0) ELSE 0 END != 1
         ORDER BY entry.seq DESC
         LIMIT 1`,
      )
      .get(conversationId, ...keyset.params) as
      | { timestamp?: number; id?: string; sequence?: number }
      | undefined;
    const cursor = row ? cursorFromRow(row) : null;
    return cursor ?? resolved;
  }

  private findNextUserMessageAfter(
    conversationId: string,
    cursor: Cursor | null,
  ): Cursor | null {
    if (!cursor) return null;
    const resolved = this.log.resolveCursorSequence(conversationId, cursor);
    const keyset = cursorKeyset(">", resolved);
    const row = this.cached
      .prepare(
        `SELECT entry.created_at AS timestamp, entry.id AS id, entry.seq AS sequence
         FROM entry
         WHERE entry.conversation_id = ?
           AND entry.type = 'user_message'
           AND entry.visible = 1
           AND ${keyset.clause}
         ORDER BY entry.seq ASC
         LIMIT 1`,
      )
      .get(conversationId, ...keyset.params) as
      | { timestamp?: number; id?: string; sequence?: number }
      | undefined;
    return row ? cursorFromRow(row) : null;
  }

  private findPreviousVisibleAssistantAfter(
    conversationId: string,
    start: Cursor | null,
    before: Cursor | null,
  ): Cursor | null {
    if (!start || !before) return null;
    const startKeyset = cursorKeyset(
      ">",
      this.log.resolveCursorSequence(conversationId, start),
    );
    const beforeKeyset = cursorKeyset(
      "<",
      this.log.resolveCursorSequence(conversationId, before),
    );
    const row = this.cached
      .prepare(
        `SELECT entry.created_at AS timestamp, entry.id AS id, entry.seq AS sequence
         FROM entry
         WHERE entry.conversation_id = ?
           AND entry.type = 'assistant_message'
           AND entry.visible = 1
           AND ${startKeyset.clause}
           AND ${beforeKeyset.clause}
         ORDER BY entry.seq DESC
         LIMIT 1`,
      )
      .get(conversationId, ...startKeyset.params, ...beforeKeyset.params) as
      | { timestamp?: number; id?: string; sequence?: number }
      | undefined;
    return row ? cursorFromRow(row) : null;
  }

  private findLatestTimelineCursor(
    conversationId: string,
    until: Cursor | null = null,
  ): Cursor | null {
    const clauses = [
      "entry.conversation_id = ?",
      `entry.type NOT IN (${placeholders(NON_EVENT_TYPES)})`,
    ];
    const params: unknown[] = [conversationId, ...NON_EVENT_TYPES];
    if (until) {
      const k = cursorKeyset(
        "<",
        this.log.resolveCursorSequence(conversationId, until),
      );
      clauses.push(k.clause);
      params.push(...k.params);
    }
    const row = this.cached
      .prepare(
        `SELECT entry.created_at AS timestamp, entry.id AS id, entry.seq AS sequence
         FROM entry
         WHERE ${clauses.join(" AND ")}
         ORDER BY entry.seq DESC
         LIMIT 1`,
      )
      .get(...params) as
      | { timestamp?: number; id?: string; sequence?: number }
      | undefined;
    return row ? cursorFromRow(row) : null;
  }

  private fetchBoundedToolEvents(
    conversationId: string,
    start: Cursor | null,
    end: Cursor | null,
  ): {
    events: LocalChatEventRecord[];
    totalCount: number;
    eventCountTruncated: boolean;
    detailTruncated: boolean;
  } {
    const clauses = [
      "entry.conversation_id = ?",
      `entry.type IN (${placeholders(TOOL_EVENT_TYPES)})`,
    ];
    const params: unknown[] = [conversationId, ...TOOL_EVENT_TYPES];
    if (start) {
      const k = cursorKeyset(
        ">",
        this.log.resolveCursorSequence(conversationId, start),
      );
      clauses.push(k.clause);
      params.push(...k.params);
    }
    if (end) {
      const k = cursorKeyset(
        "<",
        this.log.resolveCursorSequence(conversationId, end),
      );
      clauses.push(k.clause);
      params.push(...k.params);
    }
    const select = `SELECT ${ENTRY_SELECT} FROM entry WHERE ${clauses.join(" AND ")}`;
    const headStmt = this.cached.prepare(
      `${select} ORDER BY entry.seq ASC LIMIT ${EAGER_TOOL_EVENT_LIMIT + 1}`,
    );
    const headIter = (
      headStmt.iterate
        ? headStmt.iterate(...params)
        : (headStmt.all(...params) as EntryRow[])
    ) as Iterable<EntryRow>;
    const projectedHead: Array<{
      event: LocalChatEventRecord;
      payloadProjected: boolean;
    }> = [];
    let eventCountTruncated = false;
    for (const row of headIter) {
      if (projectedHead.length >= EAGER_TOOL_EVENT_LIMIT) {
        eventCountTruncated = true;
        break;
      }
      projectedHead.push(this.projectSingleToolRow(row));
    }
    const keptById = new Map<
      string,
      { event: LocalChatEventRecord; payloadProjected: boolean }
    >();
    const headLimit = eventCountTruncated
      ? EAGER_TOOL_EVENT_SIDE_LIMIT
      : projectedHead.length;
    for (let i = 0; i < headLimit; i += 1) {
      const item = projectedHead[i]!;
      keptById.set(item.event._id, item);
    }
    if (eventCountTruncated) {
      const tailStmt = this.cached.prepare(
        `${select} ORDER BY entry.seq DESC LIMIT ${EAGER_TOOL_EVENT_SIDE_LIMIT}`,
      );
      const tailIter = (
        tailStmt.iterate
          ? tailStmt.iterate(...params)
          : (tailStmt.all(...params) as EntryRow[])
      ) as Iterable<EntryRow>;
      for (const row of tailIter) {
        if (keptById.has(row._id)) continue;
        const item = this.projectSingleToolRow(row);
        keptById.set(item.event._id, item);
      }
    }
    let payloadProjected = false;
    const events: LocalChatEventRecord[] = [];
    for (const item of keptById.values()) {
      payloadProjected ||= item.payloadProjected;
      events.push(item.event);
    }
    events.sort((a, b) =>
      compareTimelineCursor(
        { timestamp: a.timestamp, id: a._id, sequence: a.sequence },
        { timestamp: b.timestamp, id: b._id, sequence: b.sequence },
      ),
    );
    return {
      events,
      totalCount: eventCountTruncated ? events.length + 1 : events.length,
      eventCountTruncated,
      detailTruncated: eventCountTruncated || payloadProjected,
    };
  }

  private projectSingleToolRow(row: EntryRow): {
    event: LocalChatEventRecord;
    payloadProjected: boolean;
  } {
    return projectLocalChatUpdateEventWithMetadata(
      this.log.deserializeEventRow(row),
      row.payloadJson,
    );
  }

  private finalizeProjectedGap(
    items: Array<{ event: LocalChatEventRecord; payloadProjected: boolean }>,
  ): {
    events: LocalChatEventRecord[];
    totalCount: number;
    eventCountTruncated: boolean;
    detailTruncated: boolean;
  } {
    if (items.length === 0) {
      return {
        events: [],
        totalCount: 0,
        eventCountTruncated: false,
        detailTruncated: false,
      };
    }
    if (items.length > 1) {
      items.sort((a, b) =>
        compareTimelineCursor(
          {
            timestamp: a.event.timestamp,
            id: a.event._id,
            sequence: a.event.sequence,
          },
          {
            timestamp: b.event.timestamp,
            id: b.event._id,
            sequence: b.event.sequence,
          },
        ),
      );
    }
    const eventCountTruncated = items.length > EAGER_TOOL_EVENT_LIMIT;
    const selected = eventCountTruncated
      ? [
          ...items.slice(0, EAGER_TOOL_EVENT_SIDE_LIMIT),
          ...items.slice(items.length - EAGER_TOOL_EVENT_SIDE_LIMIT),
        ]
      : items;
    let payloadProjected = false;
    const events = selected.map((item) => {
      payloadProjected ||= item.payloadProjected;
      return item.event;
    });
    return {
      events,
      totalCount: eventCountTruncated ? events.length + 1 : events.length,
      eventCountTruncated,
      detailTruncated: eventCountTruncated || payloadProjected,
    };
  }

  private resolveToolEventsForRanges(
    conversationId: string,
    ranges: ReadonlyArray<{
      key: string;
      start: Cursor | null;
      end: Cursor | null;
    }>,
  ): Map<
    string,
    {
      events: LocalChatEventRecord[];
      totalCount: number;
      eventCountTruncated: boolean;
      detailTruncated: boolean;
    }
  > {
    const results = new Map<
      string,
      {
        events: LocalChatEventRecord[];
        totalCount: number;
        eventCountTruncated: boolean;
        detailTruncated: boolean;
      }
    >();
    const smallRanges: Array<{
      key: string;
      startSeq: number;
      endSeq: number;
      items: Array<{ event: LocalChatEventRecord; payloadProjected: boolean }>;
    }> = [];
    const largeRanges: Array<{
      key: string;
      start: Cursor | null;
      end: Cursor | null;
    }> = [];

    for (const range of ranges) {
      const startSeq =
        typeof range.start?.sequence === "number" &&
        Number.isFinite(range.start.sequence)
          ? range.start.sequence
          : null;
      const endSeq =
        typeof range.end?.sequence === "number" &&
        Number.isFinite(range.end.sequence)
          ? range.end.sequence
          : null;
      if (startSeq !== null && endSeq !== null) {
        const span = endSeq - startSeq - 1;
        if (span <= 0) {
          results.set(range.key, {
            events: [],
            totalCount: 0,
            eventCountTruncated: false,
            detailTruncated: false,
          });
          continue;
        }
        if (span <= BATCH_TOOL_GAP_MAX_SPAN) {
          smallRanges.push({
            key: range.key,
            startSeq,
            endSeq,
            items: [],
          });
          continue;
        }
      }
      largeRanges.push(range);
    }

    if (smallRanges.length > 0) {
      // CROSS JOIN forces json_each on the outer loop so SQLite seeks directly into each
      // (startSeq, endSeq) interval on the clustered PK (conversation_id, seq) with zero
      // dead rows scanned between sparse ranges. Stream via `.iterate()` and project each row
      // immediately so only one raw payload_json is live in memory at a time (bounded RSS).
      const batchStmt = this.cached.prepare(
        `SELECT r.key AS rangeIndex, ${ENTRY_SELECT}
         FROM json_each(?) AS r
         CROSS JOIN entry
           ON entry.conversation_id = ?
          AND entry.seq > json_extract(r.value, '$[0]')
          AND entry.seq < json_extract(r.value, '$[1]')
          AND entry.type IN (${placeholders(TOOL_EVENT_TYPES)})`,
      );
      if (typeof batchStmt.iterate === "function") {
        const pairs = smallRanges.map((r) => [r.startSeq, r.endSeq]);
        const iter = batchStmt.iterate(
          JSON.stringify(pairs),
          conversationId,
          ...TOOL_EVENT_TYPES,
        ) as IterableIterator<EntryRow & { rangeIndex: number }>;
        for (const row of iter) {
          smallRanges[row.rangeIndex]!.items.push(
            this.projectSingleToolRow(row),
          );
        }
        for (let i = 0; i < smallRanges.length; i += 1) {
          const target = smallRanges[i]!;
          results.set(target.key, this.finalizeProjectedGap(target.items));
          target.items.length = 0;
        }
      } else {
        for (
          let offset = 0;
          offset < smallRanges.length;
          offset += BATCH_TOOL_FALLBACK_CHUNK
        ) {
          const chunk = smallRanges.slice(
            offset,
            offset + BATCH_TOOL_FALLBACK_CHUNK,
          );
          const pairs = chunk.map((r) => [r.startSeq, r.endSeq]);
          const rows = batchStmt.all(
            JSON.stringify(pairs),
            conversationId,
            ...TOOL_EVENT_TYPES,
          ) as Array<EntryRow & { rangeIndex: number }>;
          for (let i = 0; i < rows.length; i += 1) {
            const row = rows[i]!;
            chunk[row.rangeIndex]!.items.push(this.projectSingleToolRow(row));
          }
          for (let i = 0; i < chunk.length; i += 1) {
            const target = chunk[i]!;
            results.set(target.key, this.finalizeProjectedGap(target.items));
            target.items.length = 0;
          }
        }
      }
    }

    for (const range of largeRanges) {
      results.set(
        range.key,
        this.fetchBoundedToolEvents(conversationId, range.start, range.end),
      );
    }
    return results;
  }

  private attachBoundedToolEvents(
    conversationId: string,
    window: { messages: ChatMessageRecord[]; visibleMessageCount: number },
    upperBound: Cursor | null,
  ): { messages: ChatMessageRecord[]; visibleMessageCount: number } {
    if (window.messages.length === 0) return window;
    const resolvedUpperBound = upperBound
      ? this.log.resolveCursorSequence(conversationId, upperBound)
      : null;
    const ranges: Array<{
      key: string;
      anchor: ChatMessageRecord;
      start: Cursor | null;
      end: Cursor | null;
    }> = [];
    let turn: ChatMessageRecord[] = [];
    const cursorFor = (message: LocalChatEventRecord): Cursor => ({
      timestamp: message.timestamp,
      id: message._id,
      ...(typeof message.sequence === "number"
        ? { sequence: message.sequence }
        : {}),
    });
    const collectTurn = (
      messages: ChatMessageRecord[],
      turnEnd: Cursor | null,
    ) => {
      if (messages.length === 0) return;
      const user = messages.find((message) => message.type === "user_message");
      const assistants = messages.filter(
        (message) =>
          message.type === "assistant_message" &&
          !isUiHiddenChatMessagePayload((message.payload as never) ?? null),
      );
      const anchors = assistants.length > 0 ? assistants : user ? [user] : [];
      anchors.forEach((anchor, index) => {
        const start = index === 0 && user ? cursorFor(user) : cursorFor(anchor);
        const end =
          index + 1 < anchors.length ? cursorFor(anchors[index + 1]!) : turnEnd;
        ranges.push({ key: anchor._id, anchor, start, end });
      });
    };
    for (const message of window.messages) {
      if (message.type === "user_message" && turn.length > 0 && !continuesRun(message)) {
        collectTurn(turn, cursorFor(message));
        turn = [];
      }
      turn.push(message);
    }
    collectTurn(turn, resolvedUpperBound);
    const resolved = this.resolveToolEventsForRanges(conversationId, ranges);
    const attachedById = new Map<string, ChatMessageRecord>();
    for (const { key, anchor } of ranges) {
      const { events, totalCount, eventCountTruncated, detailTruncated } =
        resolved.get(key)!;
      attachedById.set(key, {
        ...anchor,
        toolEvents: events,
        toolEventSummary: {
          totalCount,
          loadedCount: events.length,
          truncated: detailTruncated,
          ...(eventCountTruncated ? { totalCountIsLowerBound: true } : {}),
        },
      });
    }
    return {
      ...window,
      messages: window.messages.map(
        (message) => attachedById.get(message._id) ?? message,
      ),
    };
  }

  listMessages(
    conversationId: string,
    args: { maxVisibleMessages?: number } = {},
  ): ChatMessageWindow {
    conversationId = requireConversationId(conversationId);
    const maxVisibleMessages = Math.max(
      1,
      Math.min(
        MAX_VISIBLE_MESSAGE_WINDOW,
        Math.floor(args.maxVisibleMessages ?? 200),
      ),
    );
    const cutoff = this.findVisibleMessageCutoffPaged(
      conversationId,
      maxVisibleMessages,
      null,
    );
    const fetchCutoff = this.findTurnFetchCutoff(conversationId, cutoff);
    const rows = this.fetchEntryRows({
      conversationId,
      types: CHAT_MESSAGE_TYPES,
      visibleOnly: true,
      from: fetchCutoff,
    });
    const projected = this.attachBoundedToolEvents(
      conversationId,
      assembleMessageWindow(rows),
      null,
    );
    const nextCursor = this.findLatestTimelineCursor(conversationId);
    return {
      ...trimMessageWindow(projected, cutoff),
      ...(nextCursor ? { nextCursor } : {}),
    };
  }

  listMessagesBefore(
    conversationId: string,
    args: {
      beforeTimestampMs: number;
      beforeId: string;
      maxVisibleMessages?: number;
    },
  ): ChatMessageWindow {
    conversationId = requireConversationId(conversationId);
    const maxVisibleMessages = Math.max(
      1,
      Math.min(
        MAX_VISIBLE_MESSAGE_WINDOW,
        Math.floor(args.maxVisibleMessages ?? 200),
      ),
    );
    const before = this.log.resolveCursorSequence(conversationId, {
      timestamp: Math.floor(args.beforeTimestampMs),
      id: args.beforeId,
    });
    const cutoff = this.findVisibleMessageCutoffPaged(
      conversationId,
      maxVisibleMessages,
      before,
    );
    const fetchCutoff = this.findTurnFetchCutoff(conversationId, cutoff);
    const rows = this.fetchEntryRows({
      conversationId,
      types: CHAT_MESSAGE_TYPES,
      visibleOnly: true,
      from: fetchCutoff,
      before,
    });
    const projected = this.attachBoundedToolEvents(
      conversationId,
      assembleMessageWindow(rows),
      before,
    );
    return trimMessageWindow(projected, cutoff);
  }

  listMessagesAfter(
    conversationId: string,
    args: {
      afterTimestampMs: number;
      afterId: string;
      afterSequence?: number;
      maxVisibleMessages?: number;
      includeSourceEvents?: boolean;
    },
  ): ChatMessageWindow & { sourceEvents: LocalChatEventRecord[] } {
    conversationId = requireConversationId(conversationId);
    const maxVisibleMessages = Math.max(
      1,
      Math.min(
        MAX_VISIBLE_MESSAGE_WINDOW,
        Math.floor(args.maxVisibleMessages ?? 200),
      ),
    );
    const after = this.log.resolveCursorSequence(conversationId, {
      timestamp: Math.floor(args.afterTimestampMs),
      id: args.afterId,
      ...(typeof args.afterSequence === "number"
        ? { sequence: args.afterSequence }
        : {}),
    });
    const pageEnd = this.findVisibleMessagePageEndAfter(
      conversationId,
      maxVisibleMessages,
      after,
    );
    const until = pageEnd
      ? this.findVisibleMessageCursorAfter(conversationId, pageEnd)
      : null;
    const fetchCutoff = this.findTurnFetchCutoff(conversationId, after);

    const includeSourceEvents = args.includeSourceEvents !== false;
    const messageRows = this.fetchEntryRows({
      conversationId,
      types: CHAT_MESSAGE_TYPES,
      visibleOnly: true,
      from: fetchCutoff,
      until,
    });
    const sourceEvents = includeSourceEvents
      ? this.fetchEntryRows({
          conversationId,
          after,
          until,
          limit: CUTOFF_SCAN_CEILING,
        })
      : messageRows.filter(
          (event) =>
            compareTimelineCursor(
              {
                timestamp: event.timestamp,
                id: event._id,
                sequence: event.sequence,
              },
              after,
            ) > 0,
        );

    const projectionRows = includeSourceEvents
      ? Array.from(
          new Map(
            [...messageRows, ...sourceEvents].map((event) => [
              event._id,
              event,
            ]),
          ).values(),
        ).sort((a, b) =>
          compareTimelineCursor(
            { timestamp: a.timestamp, id: a._id, sequence: a.sequence },
            { timestamp: b.timestamp, id: b._id, sequence: b.sequence },
          ),
        )
      : messageRows;
    const assembled = assembleMessageWindow(projectionRows);
    const projected = includeSourceEvents
      ? assembled
      : this.attachBoundedToolEvents(conversationId, assembled, until);
    const lastSourceEvent = includeSourceEvents ? sourceEvents.at(-1) : null;
    const nextCursor = lastSourceEvent
      ? {
          timestamp: lastSourceEvent.timestamp,
          id: lastSourceEvent._id,
          ...(typeof lastSourceEvent.sequence === "number"
            ? { sequence: lastSourceEvent.sequence }
            : {}),
        }
      : includeSourceEvents
        ? null
        : this.findLatestTimelineCursor(conversationId, until);
    return {
      ...limitChangedMessageWindow(projected, after, maxVisibleMessages),
      sourceEvents,
      ...(nextCursor ? { nextCursor } : {}),
    };
  }

  listMessageToolEvents(
    conversationId: string,
    args: {
      messageTimestampMs: number;
      messageId: string;
      messageSequence?: number;
      afterTimestampMs?: number;
      afterId?: string;
      afterSequence?: number;
      limit?: number;
    },
  ): {
    events: LocalChatEventRecord[];
    hasMore: boolean;
    nextCursor?: Cursor;
  } {
    conversationId = requireConversationId(conversationId);
    const anchor = this.log.resolveCursorSequence(conversationId, {
      timestamp: Math.floor(args.messageTimestampMs),
      id: args.messageId,
      ...(typeof args.messageSequence === "number"
        ? { sequence: args.messageSequence }
        : {}),
    });
    const anchorRow = this.cached
      .prepare(
        "SELECT type FROM entry WHERE conversation_id = ? AND id = ? LIMIT 1",
      )
      .get(conversationId, anchor.id) as { type?: string } | undefined;
    const turnStart = this.findTurnFetchCutoff(conversationId, anchor);
    const previousAssistant =
      anchorRow?.type === "assistant_message"
        ? this.findPreviousVisibleAssistantAfter(
            conversationId,
            turnStart,
            anchor,
          )
        : null;
    const rangeStart = previousAssistant ? anchor : (turnStart ?? anchor);
    const rangeEnd =
      anchorRow?.type === "user_message"
        ? this.findNextUserMessageAfter(conversationId, anchor)
        : this.findVisibleMessageCursorAfter(conversationId, anchor);
    const after = args.afterId
      ? this.log.resolveCursorSequence(conversationId, {
          timestamp: Math.floor(args.afterTimestampMs ?? 0),
          id: args.afterId,
          ...(typeof args.afterSequence === "number"
            ? { sequence: args.afterSequence }
            : {}),
        })
      : rangeStart;
    const limit = Math.max(1, Math.min(100, Math.floor(args.limit ?? 50)));
    const rows = this.fetchEntryRows({
      conversationId,
      types: TOOL_EVENT_TYPES,
      after,
      until: rangeEnd,
      limit: limit + 1,
    });
    const page = rows.slice(0, limit);
    const last = page.at(-1);
    return {
      events: page,
      hasMore: rows.length > limit,
      ...(last
        ? {
            nextCursor: {
              timestamp: last.timestamp,
              id: last._id,
              ...(typeof last.sequence === "number"
                ? { sequence: last.sequence }
                : {}),
            },
          }
        : {}),
    };
  }

  listLineageMessages(
    conversationId: string,
    args: {
      root: ConversationFocusRoot;
      beforeSequence?: number;
      limit?: number;
    },
  ): {
    messages: ChatMessageRecord[];
    visibleMessageCount: number;
    hasOlder: boolean;
  } {
    conversationId = requireConversationId(conversationId);
    const limit = Math.max(1, Math.min(200, Math.floor(args.limit ?? 80)));
    const lineageSeqs = new Set<number>();
    const rootSeqs: number[] = [];
    if (args.root.kind === "message") {
      const row = this.cached
        .prepare(
          `SELECT seq FROM entry
           WHERE conversation_id = ? AND id = ?
             AND type IN (${placeholders(CHAT_MESSAGE_TYPES)})
           LIMIT 1`,
        )
        .get(conversationId, args.root.id, ...CHAT_MESSAGE_TYPES) as
        | { seq: number }
        | undefined;
      if (!row)
        return { messages: [], visibleMessageCount: 0, hasOlder: false };
      rootSeqs.push(row.seq);
      const turnRows = this.cached
        .prepare(
          `SELECT seq FROM entry
           WHERE conversation_id = ? AND turn_seq = ? AND visible = 1
             AND type IN (${placeholders(CHAT_MESSAGE_TYPES)})`,
        )
        .all(conversationId, row.seq, ...CHAT_MESSAGE_TYPES) as Array<{
        seq: number;
      }>;
      for (const turnRow of turnRows) lineageSeqs.add(turnRow.seq);
      const spawned = this.cached
        .prepare(
          `SELECT DISTINCT json_extract(payload, '$.agentId') AS agentId FROM entry
           WHERE conversation_id = ? AND type = 'agent-started' AND turn_seq = ?`,
        )
        .all(conversationId, row.seq) as Array<{ agentId: string | null }>;
      for (const { agentId } of spawned) {
        if (!agentId) continue;
        const agentRefs = this.cached
          .prepare(
            `SELECT entry_seq AS seq FROM entry_ref
             WHERE conversation_id = ? AND target_kind = 'agent' AND target_key = ?`,
          )
          .all(conversationId, agentId) as Array<{ seq: number }>;
        for (const ref of agentRefs) lineageSeqs.add(ref.seq);
      }
    } else {
      const threadId = args.root.threadId;
      const starts = this.cached
        .prepare(
          `SELECT seq, turn_seq AS turnSeq FROM entry
           WHERE conversation_id = ? AND type = 'agent-started'
             AND json_extract(payload, '$.agentId') = ?
           ORDER BY seq ASC`,
        )
        .all(conversationId, threadId) as Array<{
        seq: number;
        turnSeq: number | null;
      }>;
      for (const start of starts) {
        if (typeof start.turnSeq === "number") rootSeqs.push(start.turnSeq);
        const anchor = this.cached
          .prepare(
            `SELECT seq FROM entry
             WHERE conversation_id = ? AND visible = 1
               AND type IN (${placeholders(CHAT_MESSAGE_TYPES)})
               AND seq < ? AND seq >= ?
             ORDER BY seq DESC LIMIT 1`,
          )
          .get(
            conversationId,
            ...CHAT_MESSAGE_TYPES,
            start.seq,
            start.turnSeq ?? 0,
          ) as { seq: number } | undefined;
        if (anchor) lineageSeqs.add(anchor.seq);
      }
      const agentRefs = this.cached
        .prepare(
          `SELECT entry_seq AS seq FROM entry_ref
           WHERE conversation_id = ? AND target_kind = 'agent' AND target_key = ?`,
        )
        .all(conversationId, threadId) as Array<{ seq: number }>;
      for (const row of agentRefs) lineageSeqs.add(row.seq);
    }
    for (const seq of rootSeqs) {
      lineageSeqs.add(seq);
      const refs = this.cached
        .prepare(
          `SELECT entry_seq AS seq FROM entry_ref
           WHERE conversation_id = ? AND target_kind = 'message' AND target_key = ?`,
        )
        .all(conversationId, String(seq)) as Array<{ seq: number }>;
      for (const row of refs) lineageSeqs.add(row.seq);
    }
    if (lineageSeqs.size === 0) {
      return { messages: [], visibleMessageCount: 0, hasOlder: false };
    }
    const candidateSeqs = [...lineageSeqs]
      .filter(
        (seq) =>
          typeof args.beforeSequence !== "number" || seq < args.beforeSequence,
      )
      .sort((a, b) => b - a)
      .slice(0, limit + 1);
    const hasOlder = candidateSeqs.length > limit;
    const pageSeqs = candidateSeqs.slice(0, limit);
    if (pageSeqs.length === 0) {
      return { messages: [], visibleMessageCount: 0, hasOlder: false };
    }
    const rows = this.cached
      .prepare(
        `SELECT ${ENTRY_SELECT} FROM entry
         WHERE entry.conversation_id = ?
           AND entry.type IN (${placeholders(CHAT_MESSAGE_TYPES)})
           AND entry.visible = 1
           AND entry.seq IN (SELECT value FROM json_each(?))
         ORDER BY entry.seq ASC`,
      )
      .all(
        conversationId,
        ...CHAT_MESSAGE_TYPES,
        JSON.stringify(pageSeqs),
      ) as EntryRow[];
    const records = rows.map((row) => this.log.deserializeEventRow(row));
    const neighborRows =
      records.length > 0
        ? (this.cached
            .prepare(
              `SELECT
                 j.value AS targetSeq,
                 (SELECT json_array(entry.created_at, entry.id, entry.seq, entry.type)
                  FROM entry
                  WHERE entry.conversation_id = ?
                    AND entry.visible = 1
                    AND entry.type IN (${placeholders(CHAT_MESSAGE_TYPES)})
                    AND entry.seq < j.value
                  ORDER BY entry.seq DESC
                  LIMIT 1) AS prevJson,
                 (SELECT json_array(entry.created_at, entry.id, entry.seq)
                  FROM entry
                  WHERE entry.conversation_id = ?
                    AND entry.visible = 1
                    AND entry.seq > j.value
                  ORDER BY entry.seq ASC
                  LIMIT 1) AS nextJson
               FROM json_each(?) AS j`,
            )
            .all(
              conversationId,
              ...CHAT_MESSAGE_TYPES,
              conversationId,
              JSON.stringify(records.map((record) => record.sequence)),
            ) as Array<{
            targetSeq: number;
            prevJson: string | null;
            nextJson: string | null;
          }>)
        : [];
    const neighborsBySeq = new Map<
      number,
      {
        prev: (Cursor & { type: string }) | null;
        next: Cursor | null;
      }
    >();
    for (const neighbor of neighborRows) {
      let prev: (Cursor & { type: string }) | null = null;
      if (neighbor.prevJson) {
        const parsed = JSON.parse(neighbor.prevJson) as [
          number,
          string,
          number,
          string,
        ];
        prev = {
          timestamp: parsed[0],
          id: parsed[1],
          sequence: parsed[2],
          type: parsed[3],
        };
      }
      let next: Cursor | null = null;
      if (neighbor.nextJson) {
        const parsed = JSON.parse(neighbor.nextJson) as [
          number,
          string,
          number,
        ];
        next = {
          timestamp: parsed[0],
          id: parsed[1],
          sequence: parsed[2],
        };
      }
      neighborsBySeq.set(neighbor.targetSeq, { prev, next });
    }
    const ranges = records.map((record) => {
      const cursor: Cursor = {
        timestamp: record.timestamp,
        id: record._id,
        ...(typeof record.sequence === "number"
          ? { sequence: record.sequence }
          : {}),
      };
      const neighbor =
        typeof record.sequence === "number"
          ? neighborsBySeq.get(record.sequence)
          : undefined;
      const prev = neighbor?.prev ?? null;
      const previousIsTurnUser =
        prev !== null &&
        record.type === "assistant_message" &&
        prev.type === "user_message";
      const start: Cursor = previousIsTurnUser
        ? {
            timestamp: prev.timestamp,
            id: prev.id,
            ...(typeof prev.sequence === "number"
              ? { sequence: prev.sequence }
              : {}),
          }
        : cursor;
      const end = neighbor?.next ?? null;
      return { key: record._id, start, end };
    });
    const resolvedTools = this.resolveToolEventsForRanges(
      conversationId,
      ranges,
    );
    const messages: ChatMessageRecord[] = records.map((record) => {
      const { events, totalCount, eventCountTruncated, detailTruncated } =
        resolvedTools.get(record._id)!;
      return {
        ...record,
        toolEvents: events,
        toolEventSummary: {
          totalCount,
          loadedCount: events.length,
          truncated: detailTruncated,
          ...(eventCountTruncated ? { totalCountIsLowerBound: true } : {}),
        },
      };
    });
    if (args.root.kind === "agent" && messages.length > 0) {
      const lifecycle = this.cached
        .prepare(
          `SELECT ${ENTRY_SELECT} FROM entry
           WHERE entry.conversation_id = ?
             AND entry.type IN (${placeholders(LIFECYCLE_EVENT_TYPES)})
             AND json_extract(entry.payload, '$.agentId') = ?
           ORDER BY entry.seq ASC`,
        )
        .all(
          conversationId,
          ...LIFECYCLE_EVENT_TYPES,
          args.root.threadId,
        ) as EntryRow[];
      for (const row of lifecycle) {
        const event = projectLocalChatUpdateEventWithMetadata(
          this.log.deserializeEventRow(row),
          row.payloadJson,
        ).event;
        let host = messages[0]!;
        for (const message of messages) {
          if ((message.sequence ?? 0) <= row.sequence) host = message;
          else break;
        }
        if (host.toolEvents.some((existing) => existing._id === event._id)) {
          continue;
        }
        host.toolEvents = [...host.toolEvents, event].sort((a, b) =>
          compareTimelineCursor(
            { timestamp: a.timestamp, id: a._id, sequence: a.sequence },
            { timestamp: b.timestamp, id: b._id, sequence: b.sequence },
          ),
        );
      }
    }
    return { messages, visibleMessageCount: messages.length, hasOlder };
  }
}
