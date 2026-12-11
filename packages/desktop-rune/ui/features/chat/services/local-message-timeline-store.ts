import type {
  EventRecord,
  LocalChatUpdatedPayload,
  LocalChatTimelineCursor,
  MessageRecord,
} from "@stella/contracts/local-chat";
import { isUiHiddenChatMessagePayload } from "@stella/contracts/chat-event-visibility";
import {
  stabilizeMessageList,
  type StableMessageListState,
} from "../lib/stable-rows";

export const MESSAGE_TIMELINE_PAGE_SIZE = 80;
export const MAX_RETAINED_TIMELINE_MESSAGES = 320;

const MAX_RETAINED_UNUSED_CONVERSATIONS = 8;
const EAGER_TOOL_EVENT_LIMIT = 32;
export const MAX_RETAINED_TOOL_DETAIL_EVENTS = 320;

export type MessageTimelineSnapshot = {
  messages: MessageRecord[];
  hasLoaded: boolean;
  hasOlder: boolean;
  hasNewer: boolean;
  isLoadingOlder: boolean;
  isLoadingNewer: boolean;
  error: Error | null;
};

type Listener = (snapshot: MessageTimelineSnapshot) => void;
type ReadKind = "initial" | "older" | "newer" | "latest" | "tail";

type TimelineEntry = {
  conversationId: string;
  snapshot: MessageTimelineSnapshot;
  listeners: Set<Listener>;
  requestId: number;
  inFlight: ReadKind | null;
  failedRead: ReadKind | null;
  queuedTailRefresh: boolean;
  queuedLatestRefresh: boolean;
  tailCursor: LocalChatTimelineCursor | null;
  mutationRevision: number;
  pendingEventsDuringRead: Map<string, EventRecord>;
  liveToolEventPins: Map<string, Map<string, EventRecord>>;
  detailResetRequired: Set<string>;
  lastUsed: number;
  stability: StableMessageListState | null;
  dirty: boolean;
  needsFullRefresh: boolean;
};

const EMPTY_SNAPSHOT: MessageTimelineSnapshot = {
  messages: [],
  hasLoaded: false,
  hasOlder: false,
  hasNewer: false,
  isLoadingOlder: false,
  isLoadingNewer: false,
  error: null,
};

const entries = new Map<string, TimelineEntry>();
let updateUnsubscribe: (() => void) | null = null;
let useCounter = 0;
function getApi() {
  if (typeof window === "undefined") return undefined;
  return window.desktop?.localChat;
}

function normalizeError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}

function compareMessageOrder(a: MessageRecord, b: MessageRecord): number {
  if (
    typeof a.sequence === "number" &&
    Number.isFinite(a.sequence) &&
    typeof b.sequence === "number" &&
    Number.isFinite(b.sequence) &&
    a.sequence !== b.sequence
  ) {
    return a.sequence - b.sequence;
  }
  return a.timestamp - b.timestamp || a._id.localeCompare(b._id);
}

function visibleMessages(messages: MessageRecord[]): MessageRecord[] {
  return messages.filter(
    (message) => !isUiHiddenChatMessagePayload(message.payload ?? null),
  );
}

function mergeOrderedMessages(
  current: MessageRecord[],
  incoming: MessageRecord[],
): MessageRecord[] {
  const byId = new Map<string, MessageRecord>();
  for (const message of current) byId.set(message._id, message);
  for (const message of incoming) byId.set(message._id, message);
  return Array.from(byId.values()).sort(compareMessageOrder);
}

function mergeReadMessages(
  current: MessageRecord[],
  incoming: MessageRecord[],
): MessageRecord[] {
  const currentById = new Map(current.map((message) => [message._id, message]));
  const reconciled = incoming.map((message) => {
    const resident = currentById.get(message._id);
    if (!resident?.toolEventSummary?.detailLoaded) return message;
    const toolEvents = new Map(
      [...resident.toolEvents, ...message.toolEvents].map((event) => [
        event._id,
        event,
      ]),
    );
    const retainedEvents = retainBoundedToolEvents(
      [...toolEvents.values()].sort(compareEventOrder),
    );
    const incomingPayloadProjected = message.toolEvents.some(
      hasProjectedEagerPayload,
    );
    return {
      ...message,
      toolEvents: retainedEvents,
      toolEventSummary: incomingPayloadProjected
        ? {
            totalCount: Math.max(
              resident.toolEventSummary.totalCount,
              message.toolEventSummary?.totalCount ?? retainedEvents.length,
            ),
            loadedCount: retainedEvents.length,
            truncated: true,
            ...(resident.toolEventSummary.totalCountIsLowerBound === true ||
            message.toolEventSummary?.totalCountIsLowerBound === true
              ? { totalCountIsLowerBound: true }
              : {}),
          }
        : resident.toolEventSummary,
    };
  });
  return mergeOrderedMessages(current, reconciled);
}

/**
 * The newest page re-read over the window: what the page covers is taken from it (so a message hidden
 * there goes), and with `keepOlder` the messages already loaded before the page stay. Someone reading
 * those older messages keeps them on screen while new ones arrive at the end.
 */
function reconcileLatestMessages(
  current: MessageRecord[],
  incoming: MessageRecord[],
  keepOlder: boolean,
): MessageRecord[] {
  const incomingIds = new Set(incoming.map((message) => message._id));
  const oldestIncoming = incoming[0];
  return mergeReadMessages(current, incoming).filter(
    (message) =>
      incomingIds.has(message._id) ||
      (keepOlder &&
        oldestIncoming !== undefined &&
        compareMessageOrder(message, oldestIncoming) < 0),
  );
}

function compareEventOrder(a: EventRecord, b: EventRecord): number {
  if (
    typeof a.sequence === "number" &&
    typeof b.sequence === "number" &&
    a.sequence !== b.sequence
  ) {
    return a.sequence - b.sequence;
  }
  return a.timestamp - b.timestamp || a._id.localeCompare(b._id);
}

function retainBoundedToolEvents(events: EventRecord[]): EventRecord[] {
  if (events.length <= MAX_RETAINED_TOOL_DETAIL_EVENTS) return events;
  const headCount = MAX_RETAINED_TOOL_DETAIL_EVENTS / 2;
  return [
    ...events.slice(0, headCount),
    ...events.slice(-(MAX_RETAINED_TOOL_DETAIL_EVENTS - headCount)),
  ];
}

function cursorForMessage(message: MessageRecord): LocalChatTimelineCursor {
  return {
    timestamp: message.timestamp,
    id: message._id,
    ...(typeof message.sequence === "number"
      ? { sequence: message.sequence }
      : {}),
  };
}

function compareCursors(
  a: LocalChatTimelineCursor,
  b: LocalChatTimelineCursor,
): number {
  if (
    typeof a.sequence === "number" &&
    typeof b.sequence === "number" &&
    a.sequence !== b.sequence
  ) {
    return a.sequence - b.sequence;
  }
  return a.timestamp - b.timestamp || a.id.localeCompare(b.id);
}

function advanceTailCursor(
  entry: TimelineEntry,
  cursor: LocalChatTimelineCursor | undefined,
) {
  if (!cursor) return;
  if (!entry.tailCursor || compareCursors(cursor, entry.tailCursor) > 0) {
    entry.tailCursor = cursor;
  }
}

function replayPendingReadEvents(entry: TimelineEntry) {
  if (entry.pendingEventsDuringRead.size === 0) return;
  const pending = [...entry.pendingEventsDuringRead.values()].sort(
    compareEventOrder,
  );
  entry.pendingEventsDuringRead.clear();
  for (const event of pending) {
    const patched = patchNotifiedEvent(entry, event);
    if (
      !patched &&
      (event.type === "user_message" ||
        event.type === "assistant_message" ||
        (entry.tailCursor !== null &&
          compareEventToCursor(event, entry.tailCursor) <= 0))
    ) {
      entry.queuedLatestRefresh = true;
    }
  }
}

function newestMessages(
  messages: MessageRecord[],
  count: number,
): MessageRecord[] {
  return messages.length <= count
    ? messages
    : messages.slice(messages.length - count);
}

function oldestMessages(
  messages: MessageRecord[],
  count: number,
): MessageRecord[] {
  return messages.length <= count ? messages : messages.slice(0, count);
}

function touch(entry: TimelineEntry) {
  entry.lastUsed = ++useCounter;
}

function publish(entry: TimelineEntry, snapshot: MessageTimelineSnapshot) {
  const prev = entry.snapshot;
  const stable = stabilizeMessageList(snapshot.messages, entry.stability);
  entry.stability = stable;
  const nextMessages = stable.result;
  if (
    prev.messages === nextMessages &&
    prev.hasLoaded === snapshot.hasLoaded &&
    prev.hasOlder === snapshot.hasOlder &&
    prev.hasNewer === snapshot.hasNewer &&
    prev.isLoadingOlder === snapshot.isLoadingOlder &&
    prev.isLoadingNewer === snapshot.isLoadingNewer &&
    prev.error === snapshot.error
  ) {
    touch(entry);
    return;
  }
  entry.snapshot =
    nextMessages === snapshot.messages
      ? snapshot
      : { ...snapshot, messages: nextMessages };
  if (entry.liveToolEventPins.size > 0 || entry.detailResetRequired.size > 0) {
    const retainedMessageIds = new Set(
      entry.snapshot.messages.map((message) => message._id),
    );
    for (const messageId of entry.liveToolEventPins.keys()) {
      if (!retainedMessageIds.has(messageId)) {
        entry.liveToolEventPins.delete(messageId);
      }
    }
    for (const messageId of entry.detailResetRequired) {
      if (!retainedMessageIds.has(messageId)) {
        entry.detailResetRequired.delete(messageId);
      }
    }
  }
  touch(entry);
  for (const listener of entry.listeners) listener(entry.snapshot);
}

function setLoading(entry: TimelineEntry, kind: ReadKind, loading: boolean) {
  const isLoadingOlder =
    kind === "older" ? loading : entry.snapshot.isLoadingOlder;
  const isLoadingNewer =
    kind === "newer" || kind === "latest"
      ? loading
      : entry.snapshot.isLoadingNewer;
  const error = loading ? null : entry.snapshot.error;
  if (
    isLoadingOlder === entry.snapshot.isLoadingOlder &&
    isLoadingNewer === entry.snapshot.isLoadingNewer &&
    error === entry.snapshot.error
  ) {
    return;
  }
  publish(entry, {
    ...entry.snapshot,
    isLoadingOlder,
    isLoadingNewer,
    error,
  });
}

function getOrCreateEntry(conversationId: string): TimelineEntry {
  const existing = entries.get(conversationId);
  if (existing) {
    touch(existing);
    return existing;
  }

  const entry: TimelineEntry = {
    conversationId,
    snapshot: EMPTY_SNAPSHOT,
    listeners: new Set(),
    requestId: 0,
    inFlight: null,
    failedRead: null,
    queuedTailRefresh: false,
    queuedLatestRefresh: false,
    tailCursor: null,
    mutationRevision: 0,
    pendingEventsDuringRead: new Map(),
    liveToolEventPins: new Map(),
    detailResetRequired: new Set(),
    lastUsed: ++useCounter,
    stability: null,
    dirty: false,
    needsFullRefresh: false,
  };
  entries.set(conversationId, entry);
  evictUnusedEntries();
  return entry;
}

function evictUnusedEntries() {
  const unused = Array.from(entries.values())
    .filter((entry) => entry.listeners.size === 0 && entry.inFlight === null)
    .sort((a, b) => a.lastUsed - b.lastUsed);
  while (unused.length > MAX_RETAINED_UNUSED_CONVERSATIONS) {
    const entry = unused.shift();
    if (entry) entries.delete(entry.conversationId);
  }
}

function finishRead(entry: TimelineEntry, requestId: number) {
  if (entry.requestId !== requestId) return false;
  entry.inFlight = null;
  const shouldRefreshTail = entry.queuedTailRefresh;
  const shouldRefreshLatest = entry.queuedLatestRefresh;
  entry.queuedTailRefresh = false;
  entry.queuedLatestRefresh = false;
  if (
    (shouldRefreshLatest || (shouldRefreshTail && !entry.snapshot.hasNewer)) &&
    entry.listeners.size > 0
  ) {
    queueMicrotask(
      () =>
        void (shouldRefreshLatest
          ? readInitial(entry, "latest")
          : readTail(entry)),
    );
  }
  return true;
}

async function readInitial(entry: TimelineEntry, kind: "initial" | "latest") {
  const api = getApi();
  if (!api || entry.inFlight) return false;

  entry.inFlight = kind;
  const fullReset = kind === "initial" || entry.needsFullRefresh;
  const requestId = ++entry.requestId;
  setLoading(entry, kind, true);

  try {
    const result = await api.listMessages({
      conversationId: entry.conversationId,
      maxVisibleMessages: MESSAGE_TIMELINE_PAGE_SIZE + 1,
    });
    const incoming = visibleMessages(result.messages);
    if (entry.requestId !== requestId) return false;
    const current = entry.snapshot.messages;
    const page = newestMessages(incoming, MESSAGE_TIMELINE_PAGE_SIZE);
    // A refresh of a window that ends at the newest message (new messages landing together, a
    // hide) keeps the older pages loaded before it, so nothing the reader is looking at goes. A
    // window away from the end (jumping to the latest), a full reset/invalidation, or one the page
    // no longer reaches (more than a page arrived), starts over from the newest page.
    const newestCurrent = current.at(-1);
    const keepOlder =
      kind === "latest" &&
      !fullReset &&
      !entry.snapshot.hasNewer &&
      result.visibleMessageCount > MESSAGE_TIMELINE_PAGE_SIZE &&
      page[0] !== undefined &&
      newestCurrent !== undefined &&
      compareMessageOrder(newestCurrent, page[0]) >= 0;
    let messages =
      kind === "latest" && !fullReset
        ? reconcileLatestMessages(current, keepOlder ? page : incoming, keepOlder)
        : incoming;
    let hasOlder =
      result.visibleMessageCount > MESSAGE_TIMELINE_PAGE_SIZE ||
      messages.length > MESSAGE_TIMELINE_PAGE_SIZE;
    if (keepOlder) {
      if (messages.length > page.length) hasOlder = entry.snapshot.hasOlder;
      if (messages.length > MAX_RETAINED_TIMELINE_MESSAGES) {
        messages = newestMessages(messages, MAX_RETAINED_TIMELINE_MESSAGES);
        hasOlder = true;
      }
    } else {
      messages = newestMessages(messages, MESSAGE_TIMELINE_PAGE_SIZE);
    }
    const newestIncoming = incoming.at(-1);
    const nextCursor =
      result.nextCursor ??
      (newestIncoming ? cursorForMessage(newestIncoming) : undefined);
    if (fullReset) entry.tailCursor = nextCursor ?? null;
    else advanceTailCursor(entry, nextCursor);
    publish(entry, {
      messages,
      hasLoaded: true,
      hasOlder,
      hasNewer: false,
      isLoadingOlder: false,
      isLoadingNewer: false,
      error: null,
    });
    entry.dirty = false;
    entry.needsFullRefresh = false;
    replayPendingReadEvents(entry);
    entry.failedRead = null;
    return true;
  } catch (error) {
    if (entry.requestId === requestId) {
      entry.pendingEventsDuringRead.clear();
      entry.failedRead = kind;
      publish(entry, {
        ...entry.snapshot,
        hasLoaded: true,
        isLoadingOlder: false,
        isLoadingNewer: false,
        error: normalizeError(error),
      });
    }
    return false;
  } finally {
    finishRead(entry, requestId);
  }
}

async function readOlder(entry: TimelineEntry) {
  const api = getApi();
  const oldest = entry.snapshot.messages[0];
  if (!api?.listMessagesBefore || !oldest || entry.inFlight) return false;

  entry.inFlight = "older";
  const requestId = ++entry.requestId;
  setLoading(entry, "older", true);

  try {
    const result = await api.listMessagesBefore({
      conversationId: entry.conversationId,
      beforeTimestampMs: oldest.timestamp,
      beforeId: oldest._id,
      maxVisibleMessages: MESSAGE_TIMELINE_PAGE_SIZE + 1,
    });
    const page = visibleMessages(result.messages);
    if (entry.requestId !== requestId) return false;

    const hasOlder = result.visibleMessageCount > MESSAGE_TIMELINE_PAGE_SIZE;
    let messages = mergeReadMessages(
      entry.snapshot.messages,
      newestMessages(page, MESSAGE_TIMELINE_PAGE_SIZE),
    );
    let hasNewer = entry.snapshot.hasNewer;
    if (messages.length > MAX_RETAINED_TIMELINE_MESSAGES) {
      messages = oldestMessages(messages, MAX_RETAINED_TIMELINE_MESSAGES);
      hasNewer = true;
    }
    publish(entry, {
      messages,
      hasLoaded: true,
      hasOlder,
      hasNewer,
      isLoadingOlder: false,
      isLoadingNewer: false,
      error: null,
    });
    replayPendingReadEvents(entry);
    entry.failedRead = null;
    return true;
  } catch (error) {
    if (entry.requestId === requestId) {
      entry.pendingEventsDuringRead.clear();
      entry.failedRead = "older";
      publish(entry, {
        ...entry.snapshot,
        isLoadingOlder: false,
        error: normalizeError(error),
      });
    }
    return false;
  } finally {
    finishRead(entry, requestId);
  }
}

function strictMessagesAfter(
  messages: MessageRecord[],
  cursor: MessageRecord,
): MessageRecord[] {
  return messages.filter((message) => compareMessageOrder(message, cursor) > 0);
}

async function readNewer(entry: TimelineEntry) {
  const api = getApi();
  const currentAtStart = entry.snapshot.messages;
  const newest = currentAtStart[currentAtStart.length - 1];
  const queryCursor = currentAtStart[currentAtStart.length - 2] ?? newest;
  if (!newest && entry.snapshot.hasLoaded && !entry.inFlight) {
    return readInitial(entry, "latest");
  }
  if (!api?.listMessagesAfter || !newest || !queryCursor || entry.inFlight) {
    return false;
  }

  entry.inFlight = "newer";
  const requestId = ++entry.requestId;
  const mutationRevision = entry.mutationRevision;
  setLoading(entry, "newer", true);

  try {
    const result = await api.listMessagesAfter({
      conversationId: entry.conversationId,
      afterTimestampMs: queryCursor.timestamp,
      afterId: queryCursor._id,
      afterSequence: queryCursor.sequence,
      maxVisibleMessages: MESSAGE_TIMELINE_PAGE_SIZE + 2,
    });
    const changed = visibleMessages(result.messages);
    if (entry.requestId !== requestId) return false;

    const strict = strictMessagesAfter(changed, newest);
    const hasNewer = strict.length > MESSAGE_TIMELINE_PAGE_SIZE;
    if (!hasNewer) advanceTailCursor(entry, result.nextCursor);
    const current = entry.snapshot.messages;
    const currentIds = new Set(current.map((message) => message._id));
    const pageIds = new Set(
      oldestMessages(strict, MESSAGE_TIMELINE_PAGE_SIZE).map(
        (message) => message._id,
      ),
    );
    const eligibleChanged = changed.filter(
      (message) => currentIds.has(message._id) || pageIds.has(message._id),
    );
    let messages =
      entry.mutationRevision === mutationRevision
        ? mergeOrderedMessages(current, eligibleChanged)
        : mergeReadMessages(current, eligibleChanged);
    let hasOlder = entry.snapshot.hasOlder;
    if (messages.length > MAX_RETAINED_TIMELINE_MESSAGES) {
      messages = newestMessages(messages, MAX_RETAINED_TIMELINE_MESSAGES);
      hasOlder = true;
    }
    publish(entry, {
      messages,
      hasLoaded: true,
      hasOlder,
      hasNewer,
      isLoadingOlder: false,
      isLoadingNewer: false,
      error: null,
    });
    replayPendingReadEvents(entry);
    entry.failedRead = null;
    return true;
  } catch (error) {
    if (entry.requestId === requestId) {
      entry.pendingEventsDuringRead.clear();
      entry.failedRead = "newer";
      publish(entry, {
        ...entry.snapshot,
        isLoadingNewer: false,
        error: normalizeError(error),
      });
    }
    return false;
  } finally {
    finishRead(entry, requestId);
  }
}

async function readTail(entry: TimelineEntry) {
  const api = getApi();
  const currentAtStart = entry.snapshot.messages;
  const newest = currentAtStart[currentAtStart.length - 1];
  const queryCursor = entry.tailCursor ?? newest;
  if (!newest && entry.snapshot.hasLoaded && !entry.inFlight) {
    return readInitial(entry, "latest");
  }
  if (
    !api?.listMessagesAfter ||
    !newest ||
    !queryCursor ||
    entry.inFlight ||
    entry.snapshot.hasNewer
  ) {
    if (entry.inFlight) entry.queuedTailRefresh = true;
    return false;
  }

  entry.inFlight = "tail";
  const requestId = ++entry.requestId;
  const mutationRevision = entry.mutationRevision;
  try {
    const result = await api.listMessagesAfter({
      conversationId: entry.conversationId,
      afterTimestampMs: queryCursor.timestamp,
      afterId: "_id" in queryCursor ? queryCursor._id : queryCursor.id,
      afterSequence: queryCursor.sequence,
      maxVisibleMessages: MESSAGE_TIMELINE_PAGE_SIZE + 2,
    });
    const changed = visibleMessages(result.messages);
    if (entry.requestId !== requestId) return false;
    advanceTailCursor(entry, result.nextCursor);

    const strict = strictMessagesAfter(changed, newest);
    if (strict.length > MESSAGE_TIMELINE_PAGE_SIZE) {
      finishRead(entry, requestId);
      return readInitial(entry, "latest");
    }

    const current = entry.snapshot.messages;
    const currentIds = new Set(current.map((message) => message._id));
    const eligibleChanged = changed.filter(
      (message) =>
        currentIds.has(message._id) || compareMessageOrder(message, newest) > 0,
    );
    entry.dirty = false;
    if (
      eligibleChanged.length === 0 &&
      entry.snapshot.hasLoaded &&
      !entry.snapshot.isLoadingOlder &&
      !entry.snapshot.isLoadingNewer &&
      entry.snapshot.error === null
    ) {
      replayPendingReadEvents(entry);
      entry.failedRead = null;
      return true;
    }
    let messages =
      entry.mutationRevision === mutationRevision
        ? mergeOrderedMessages(current, eligibleChanged)
        : mergeReadMessages(current, eligibleChanged);
    let hasOlder = entry.snapshot.hasOlder;
    if (messages.length > MAX_RETAINED_TIMELINE_MESSAGES) {
      messages = newestMessages(messages, MAX_RETAINED_TIMELINE_MESSAGES);
      hasOlder = true;
    }
    publish(entry, {
      ...entry.snapshot,
      messages,
      hasLoaded: true,
      hasOlder,
      isLoadingOlder: false,
      isLoadingNewer: false,
      error: null,
    });
    replayPendingReadEvents(entry);
    entry.failedRead = null;
    return true;
  } catch (error) {
    if (entry.requestId === requestId) {
      for (const event of entry.pendingEventsDuringRead.values()) {
        if (event.type !== "user_message" && event.type !== "assistant_message") {
          patchNotifiedEvent(entry, event);
        }
      }
      entry.pendingEventsDuringRead.clear();
      entry.failedRead = "tail";
      publish(entry, { ...entry.snapshot, error: normalizeError(error) });
    }
    return false;
  } finally {
    finishRead(entry, requestId);
  }
}

function compareEventToCursor(
  event: NonNullable<LocalChatUpdatedPayload["event"]>,
  cursor: LocalChatTimelineCursor,
): number {
  if (
    typeof event.sequence === "number" &&
    typeof cursor.sequence === "number"
  ) {
    return event.sequence - cursor.sequence;
  }
  return (
    event.timestamp - cursor.timestamp || event._id.localeCompare(cursor.id)
  );
}

function compareToolEventToCursor(
  event: EventRecord,
  cursor: LocalChatTimelineCursor,
): number {
  if (
    typeof event.sequence === "number" &&
    typeof cursor.sequence === "number"
  ) {
    return event.sequence - cursor.sequence;
  }
  return (
    event.timestamp - cursor.timestamp || event._id.localeCompare(cursor.id)
  );
}

function hasProjectedEagerPayload(event: EventRecord): boolean {
  const payload = event.payload as
    | { __stellaEagerProjection?: { truncated?: unknown } }
    | null
    | undefined;
  return payload?.__stellaEagerProjection?.truncated === true;
}

function rememberLiveToolEvent(
  entry: TimelineEntry,
  messageId: string,
  event: EventRecord,
) {
  const message = entry.snapshot.messages.find(
    (candidate) => candidate._id === messageId,
  );
  const readKey = `${entry.conversationId}\n${messageId}`;
  if (
    message?.toolEventSummary?.detailLoaded !== true &&
    !detailReads.has(readKey)
  ) {
    return;
  }
  const pins = entry.liveToolEventPins.get(messageId) ?? new Map();
  pins.set(event._id, event);
  while (pins.size > EAGER_TOOL_EVENT_LIMIT) {
    const oldestId = pins.keys().next().value as string | undefined;
    if (!oldestId) break;
    pins.delete(oldestId);
    entry.detailResetRequired.add(messageId);
  }
  entry.liveToolEventPins.set(messageId, pins);
}

function patchNotifiedEvent(
  entry: TimelineEntry,
  event: NonNullable<LocalChatUpdatedPayload["event"]>,
): boolean {
  const existingMessages = entry.snapshot.messages;
  let matchedMessageIndex = -1;
  let matchedToolEventIndex = -1;
  for (let i = 0; i < existingMessages.length; i += 1) {
    const message = existingMessages[i]!;
    if (message._id === event._id) {
      matchedMessageIndex = i;
      break;
    }
    const toolIndex = message.toolEvents.findIndex(
      (candidate) => candidate._id === event._id,
    );
    if (toolIndex >= 0) {
      matchedMessageIndex = i;
      matchedToolEventIndex = toolIndex;
      break;
    }
  }
  const eventWasKnown = matchedMessageIndex >= 0;
  let changed = false;
  let messages: MessageRecord[] = existingMessages;
  if (matchedMessageIndex >= 0) {
    const message = existingMessages[matchedMessageIndex]!;
    messages = existingMessages.slice();
    if (matchedToolEventIndex < 0) {
      messages[matchedMessageIndex] = {
        ...message,
        ...event,
        toolEvents: message.toolEvents,
      };
      changed = true;
    } else {
      const toolEvents = message.toolEvents.slice();
      toolEvents[matchedToolEventIndex] = event;
      changed = true;
      const payloadProjected = hasProjectedEagerPayload(event);
      if (payloadProjected) entry.detailResetRequired.add(message._id);
      const detailLoaded = message.toolEventSummary?.detailLoaded === true;
      const detailCursor = message.toolEventSummary?.detailCursor;
      const requiresLivePin = !(
        detailLoaded &&
        detailCursor &&
        compareToolEventToCursor(event, detailCursor) <= 0
      );
      if (requiresLivePin) rememberLiveToolEvent(entry, message._id, event);
      messages[matchedMessageIndex] = {
        ...message,
        toolEvents,
        ...(detailLoaded && requiresLivePin
          ? {
              toolEventSummary: {
                ...message.toolEventSummary,
                totalCount:
                  message.toolEventSummary?.totalCount ?? toolEvents.length,
                loadedCount: message.toolEventSummary?.loadedCount ?? 0,
                truncated: true,
                totalCountIsLowerBound: true,
                livePinsPending: true,
              },
            }
          : payloadProjected
            ? {
                toolEventSummary: {
                  ...message.toolEventSummary,
                  totalCount:
                    message.toolEventSummary?.totalCount ?? toolEvents.length,
                  loadedCount:
                    message.toolEventSummary?.loadedCount ?? toolEvents.length,
                  truncated: true,
                  ...(message.toolEventSummary?.totalCountIsLowerBound === true
                    ? { totalCountIsLowerBound: true }
                    : {}),
                },
              }
            : {}),
      };
    }
  }
  if (
    !changed &&
    event.type !== "user_message" &&
    event.type !== "assistant_message"
  ) {
    let previousIndex = -1;
    let nextIndex = messages.length;
    for (let index = 0; index < messages.length; index += 1) {
      const message = messages[index]!;
      const comparison =
        typeof event.sequence === "number" &&
        typeof message.sequence === "number"
          ? event.sequence - message.sequence
          : event.timestamp - message.timestamp ||
            event._id.localeCompare(message._id);
      if (comparison > 0) previousIndex = index;
      else {
        nextIndex = index;
        break;
      }
    }
    let targetIndex = previousIndex;
    if (
      previousIndex >= 0 &&
      messages[previousIndex]?.type === "user_message" &&
      nextIndex < messages.length &&
      messages[nextIndex]?.type === "assistant_message"
    ) {
      targetIndex = nextIndex;
    }
    const target = messages[targetIndex];
    if (target) {
      if (messages === existingMessages) messages = existingMessages.slice();
      let toolEvents = [...target.toolEvents, event].sort((a, b) => {
        if (typeof a.sequence === "number" && typeof b.sequence === "number") {
          return a.sequence - b.sequence;
        }
        return a.timestamp - b.timestamp || a._id.localeCompare(b._id);
      });
      const detailLoaded = target.toolEventSummary?.detailLoaded === true;
      const exceededEagerLimit = toolEvents.length > EAGER_TOOL_EVENT_LIMIT;
      if (exceededEagerLimit && !detailLoaded) {
        const withoutPinned = toolEvents.filter(
          (candidate) => candidate._id !== event._id,
        );
        toolEvents = [
          ...withoutPinned.slice(0, EAGER_TOOL_EVENT_LIMIT / 2 - 1),
          event,
          ...withoutPinned.slice(-(EAGER_TOOL_EVENT_LIMIT / 2)),
        ].sort((a, b) => {
          if (
            typeof a.sequence === "number" &&
            typeof b.sequence === "number"
          ) {
            return a.sequence - b.sequence;
          }
          return a.timestamp - b.timestamp || a._id.localeCompare(b._id);
        });
      }
      const detailCursor = target.toolEventSummary?.detailCursor;
      rememberLiveToolEvent(entry, target._id, event);
      if (detailLoaded && detailCursor) {
        const prefix = toolEvents.filter(
          (candidate) => compareToolEventToCursor(candidate, detailCursor) <= 0,
        );
        const livePins = toolEvents
          .filter(
            (candidate) =>
              compareToolEventToCursor(candidate, detailCursor) > 0,
          )
          .slice(-EAGER_TOOL_EVENT_LIMIT);
        toolEvents = retainBoundedToolEvents([...prefix, ...livePins]);
      }
      const priorTotal = target.toolEventSummary?.totalCount ?? 0;
      const payloadProjected = hasProjectedEagerPayload(event);
      if (payloadProjected) entry.detailResetRequired.add(target._id);
      const canSafelyIncrementTotal =
        target.toolEventSummary?.totalCountIsLowerBound !== true;
      const totalIncrement = eventWasKnown || !canSafelyIncrementTotal ? 0 : 1;
      const loadedCount = detailLoaded
        ? (target.toolEventSummary?.loadedCount ?? 0)
        : toolEvents.length;
      const totalCount = detailLoaded
        ? Math.max(priorTotal + totalIncrement, loadedCount)
        : Math.max(
            priorTotal + totalIncrement,
            toolEvents.length + (exceededEagerLimit ? 1 : 0),
          );
      const truncated =
        payloadProjected ||
        detailLoaded ||
        (!detailLoaded &&
          (exceededEagerLimit || target.toolEventSummary?.truncated === true));
      messages[targetIndex] = {
        ...target,
        toolEvents,
        toolEventSummary: {
          totalCount,
          loadedCount,
          truncated,
          ...(target.toolEventSummary?.totalCountIsLowerBound === true ||
          exceededEagerLimit ||
          detailLoaded
            ? { totalCountIsLowerBound: true }
            : {}),
          ...(detailLoaded ? { detailLoaded: true } : {}),
          ...(detailCursor ? { detailCursor } : {}),
          ...(typeof target.toolEventSummary?.detailHasMore === "boolean"
            ? { detailHasMore: target.toolEventSummary.detailHasMore }
            : {}),
          ...(detailLoaded ? { livePinsPending: true } : {}),
        },
      };
      changed = true;
    }
  }
  if (changed) {
    entry.mutationRevision += 1;
    publish(entry, { ...entry.snapshot, messages });
  }
  return changed;
}

function tryAppendAuthoredTailMessage(
  entry: TimelineEntry,
  event: NonNullable<LocalChatUpdatedPayload["event"]>,
): boolean {
  if (!entry.snapshot.hasLoaded || entry.snapshot.hasNewer) return false;
  // Only direct-append a proven contiguous immediate successor (no skipped sequences possible).
  if (
    entry.tailCursor === null ||
    typeof entry.tailCursor.sequence !== "number" ||
    !Number.isSafeInteger(entry.tailCursor.sequence) ||
    typeof event.sequence !== "number" ||
    !Number.isSafeInteger(event.sequence) ||
    event.sequence !== entry.tailCursor.sequence + 1
  ) {
    return false;
  }
  const cursor: LocalChatTimelineCursor = {
    timestamp: event.timestamp,
    id: event._id,
    sequence: event.sequence,
  };
  if (isUiHiddenChatMessagePayload(event.payload ?? null)) {
    advanceTailCursor(entry, cursor);
    return true;
  }
  const current = entry.snapshot.messages;
  const last = current[current.length - 1];
  // If an assistant_message follows a user_message that already accumulated live tool events,
  // readTail re-groups those tool events onto the assistant_message via SessionStore.
  if (
    event.type === "assistant_message" &&
    last?.type === "user_message" &&
    last.toolEvents.length > 0
  ) {
    return false;
  }
  const appended: MessageRecord = { ...event, toolEvents: [] };
  if (last && compareMessageOrder(appended, last) <= 0) {
    return false;
  }
  let messages = [...current, appended];
  let hasOlder = entry.snapshot.hasOlder;
  if (messages.length > MAX_RETAINED_TIMELINE_MESSAGES) {
    messages = newestMessages(messages, MAX_RETAINED_TIMELINE_MESSAGES);
    hasOlder = true;
  }
  advanceTailCursor(entry, cursor);
  entry.dirty = false;
  entry.failedRead = null;
  entry.mutationRevision += 1;
  publish(entry, {
    ...entry.snapshot,
    messages,
    hasLoaded: true,
    hasOlder,
    isLoadingOlder: false,
    isLoadingNewer: false,
    error: null,
  });
  return true;
}

function handleLocalUpdate(payload: LocalChatUpdatedPayload | null) {
  if (!payload?.conversationId) {
    for (const entry of entries.values()) {
      entry.dirty = true;
      entry.needsFullRefresh = true;
      entry.tailCursor = null;
      if (entry.listeners.size === 0) continue;
      if (entry.inFlight) entry.queuedLatestRefresh = true;
      else void readInitial(entry, "latest");
    }
    return;
  }
  const entry = entries.get(payload.conversationId);
  if (!entry) return;
  if (entry.listeners.size === 0) {
    entry.dirty = true;
    if (
      !payload.event ||
      entry.snapshot.hasNewer ||
      entry.tailCursor === null ||
      compareEventToCursor(payload.event, entry.tailCursor) <= 0
    ) {
      entry.needsFullRefresh = true;
      if (!payload.event) entry.tailCursor = null;
    }
    return;
  }
  if (!payload.event) {
    entry.dirty = true;
    entry.needsFullRefresh = true;
    entry.tailCursor = null;
    if (entry.inFlight) entry.queuedLatestRefresh = true;
    else void readInitial(entry, "latest");
    return;
  }
  if (entry.snapshot.hasNewer) {
    if (
      entry.tailCursor === null ||
      compareEventToCursor(payload.event, entry.tailCursor) <= 0
    ) {
      entry.dirty = true;
      entry.needsFullRefresh = true;
    }
    return;
  }
  {
    if (entry.inFlight) {
      entry.pendingEventsDuringRead.set(payload.event._id, payload.event);
      entry.queuedTailRefresh = true;
      if (entry.inFlight === "tail") return;
    }
    const patched = patchNotifiedEvent(entry, payload.event);
    const authored =
      payload.event.type === "user_message" ||
      payload.event.type === "assistant_message";
    const atOrBeforeDurableCursor =
      entry.tailCursor !== null &&
      compareEventToCursor(payload.event, entry.tailCursor) <= 0;
    if (entry.inFlight) return;
    if (!authored && patched) return;
    if (atOrBeforeDurableCursor) {
      if (!patched) void readInitial(entry, "latest");
      return;
    }
    if (authored && !patched && tryAppendAuthoredTailMessage(entry, payload.event)) {
      return;
    }
    void readTail(entry);
  }
}

function syncUpdateSubscription() {
  const shouldSubscribe = entries.size > 0;
  if (shouldSubscribe && !updateUnsubscribe) {
    updateUnsubscribe = getApi()?.onUpdated?.(handleLocalUpdate) ?? null;
  } else if (!shouldSubscribe && updateUnsubscribe) {
    updateUnsubscribe();
    updateUnsubscribe = null;
  }
}

const detailReads = new Set<string>();

export function subscribeToLocalMessageTimeline(
  conversationId: string,
  listener: Listener,
): () => void {
  const entry = getOrCreateEntry(conversationId);
  entry.listeners.add(listener);
  listener(entry.snapshot);
  syncUpdateSubscription();

  if (!entry.snapshot.hasLoaded) {
    void readInitial(entry, "initial");
  } else if (entry.needsFullRefresh) {
    void readInitial(entry, "latest");
  } else if (!entry.snapshot.hasNewer && (entry.dirty || entry.failedRead !== null)) {
    void readTail(entry);
  }

  return () => {
    entry.listeners.delete(listener);
    if (entry.listeners.size === 0) {
      // Electron IPC can't be aborted, so the stale completion is ignored instead.
      const hadInFlight = entry.inFlight !== null;
      entry.requestId += 1;
      entry.inFlight = null;
      if (hadInFlight || entry.queuedTailRefresh || entry.queuedLatestRefresh) {
        entry.dirty = true;
        if (entry.queuedLatestRefresh) entry.needsFullRefresh = true;
      }
      entry.queuedTailRefresh = false;
      entry.queuedLatestRefresh = false;
      entry.pendingEventsDuringRead.clear();
      entry.snapshot = {
        ...entry.snapshot,
        isLoadingOlder: false,
        isLoadingNewer: false,
      };
    }
    evictUnusedEntries();
    syncUpdateSubscription();
  };
}

export function getLocalMessageTimelineSnapshot(
  conversationId: string,
): MessageTimelineSnapshot {
  return getOrCreateEntry(conversationId).snapshot;
}

export function loadOlderLocalMessages(
  conversationId: string,
): false | Promise<boolean> {
  const entry = getOrCreateEntry(conversationId);
  if (!entry.snapshot.hasLoaded || !entry.snapshot.hasOlder || entry.inFlight) {
    return false;
  }
  return readOlder(entry);
}

export function loadNewerLocalMessages(
  conversationId: string,
): false | Promise<boolean> {
  const entry = getOrCreateEntry(conversationId);
  if (!entry.snapshot.hasLoaded || !entry.snapshot.hasNewer || entry.inFlight) {
    return false;
  }
  return readNewer(entry);
}

/**
 * Reads the chat's latest page. `"busy"`: another read of this chat is running, so this one can't
 * start yet; the caller keeps its intent and asks again when that read is over (not a refusal).
 */
export function loadLatestLocalMessages(
  conversationId: string,
): false | "busy" | Promise<boolean> {
  const entry = getOrCreateEntry(conversationId);
  if (!entry.snapshot.hasLoaded || !entry.snapshot.hasNewer) return false;
  if (entry.inFlight) return "busy";
  return readInitial(entry, "latest");
}

export function retryLocalMessageTimeline(
  conversationId: string,
): false | Promise<boolean> {
  const entry = getOrCreateEntry(conversationId);
  if (!entry.snapshot.error || entry.inFlight) return false;
  switch (entry.failedRead) {
    case "older":
      return readOlder(entry);
    case "newer":
      return readNewer(entry);
    case "latest":
      return readInitial(entry, "latest");
    case "tail":
      return readTail(entry);
    case "initial":
    default:
      return readInitial(entry, "initial");
  }
}

