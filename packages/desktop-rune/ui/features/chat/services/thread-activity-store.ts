import { PI_REPORT_RE, piMessageText } from "@stella/contracts/pi-chat";
import type { DesktopThreadActivityRecord as ThreadActivityRecord } from "@/features/chat/thread-activity-types";
import {
  onPiChatEvents,
  piChatAgents,
  piChatAvailable,
} from "@/features/chat/pi/pi-chat-store";

const EMPTY_RECORDS: ThreadActivityRecord[] = [];

const PUSH_REFRESH_DEBOUNCE_MS = 120;
const LOAD_RETRY_BASE_MS = 1_000;
const LOAD_RETRY_MAX_ATTEMPTS = 5;
const RETAINED_CONVERSATION_LIMIT = 10;

// The worker sends `agents_changed` when anything about the chat's agents changes; this slower
// read only catches what changes with time alone (a tool call turning "long").
const PI_AGENT_POLL_MS = 30_000;
const piAgentsRunning = new Set<string>();

export const listThreadActivity = async (
  conversationId: string,
): Promise<ThreadActivityRecord[]> => {
  if (!piChatAvailable()) return EMPTY_RECORDS;
  const records = await piChatAgents(conversationId);
  if (records.some((record) => record.status === "running" && !record.waitingFor)) {
    piAgentsRunning.add(conversationId);
  } else {
    piAgentsRunning.delete(conversationId);
  }
  return records.sort(
    (a, b) => a.startedAt - b.startedAt || a.threadId.localeCompare(b.threadId),
  );
};

const subscribeToThreadActivityUpdates = (
  listener: (conversationId: string, reported: boolean) => void,
): (() => void) => {
  if (!piChatAvailable()) return () => {};
  return onPiChatEvents(({ conversationId, events }) => {
    if (
      events.some(
        (event) =>
          event.type === "agents_changed" ||
          event.type === "engine_status" ||
          event.type === "entry_appended" ||
          event.type === "message_end" ||
          event.type === "tool_execution_end",
      )
    ) {
      // What the worker says changed the agents, and reports, come in now rather than at the
      // fallback read's time.
      const reported = events.some((event) => {
        if (event.type === "agents_changed" || event.type === "engine_status") return true;
        if (event.type !== "entry_appended" && event.type !== "message_end") return false;
        const message = event.entry.model?.[0];
        return event.entry.kind === "pi.user" && message?.role === "user" && PI_REPORT_RE.test(piMessageText(message).trimStart());
      });
      listener(conversationId, reported);
    }
  });
};

export type ThreadActivitySnapshot = {
  records: ThreadActivityRecord[];
  hasLoaded: boolean;
  error: Error | null;
  /** With an error: whether another attempt is scheduled. */
  retrying?: boolean;
};

type ThreadActivityEntry = {
  conversationId: string;
  snapshot: ThreadActivitySnapshot;
  listeners: Set<(snapshot: ThreadActivitySnapshot) => void>;
  recordsByThreadId: Map<string, ThreadActivityRecord>;
  recordListeners: Map<
    string,
    Set<(record: ThreadActivityRecord | null, hasLoaded: boolean) => void>
  >;
  hasHydrated: boolean;
  loading: Promise<void> | null;
  pendingRefetch: boolean;
  lastRefreshStartedAt: number;
  refreshTimer: { id: number; due: number } | null;
  retryTimer: number | null;
  retryAttempt: number;
  requestGeneration: number;
  disposed: boolean;
};

const EMPTY_SNAPSHOT: ThreadActivitySnapshot = {
  records: EMPTY_RECORDS,
  hasLoaded: false,
  error: null,
};

const entries = new Map<string, ThreadActivityEntry>();
const retainedRecordsByConversation = new Map<string, ThreadActivityRecord[]>();
let unsubscribeUpdates: (() => void) | null = null;

const retainRecords = (
  conversationId: string,
  records: ThreadActivityRecord[],
) => {
  retainedRecordsByConversation.delete(conversationId);
  retainedRecordsByConversation.set(conversationId, records.slice());
  while (retainedRecordsByConversation.size > RETAINED_CONVERSATION_LIMIT) {
    const oldestConversationId = retainedRecordsByConversation
      .keys()
      .next().value;
    if (typeof oldestConversationId !== "string") break;
    retainedRecordsByConversation.delete(oldestConversationId);
  }
};

export const getRetainedThreadActivitySnapshot = (
  conversationId: string,
): ThreadActivitySnapshot | null => {
  const records = retainedRecordsByConversation.get(conversationId);
  if (!records) return null;
  return { records: records.slice(), hasLoaded: false, error: null };
};

const deepEqualValue = (a: unknown, b: unknown): boolean => {
  if (Object.is(a, b)) return true;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) {
    return false;
  }
  if (Array.isArray(a)) {
    if (!Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i += 1) {
      if (!deepEqualValue(a[i], b[i])) return false;
    }
    return true;
  }
  if (Array.isArray(b)) return false;
  const aObj = a as Record<string, unknown>;
  const bObj = b as Record<string, unknown>;
  const aKeys = Object.keys(aObj);
  const bKeys = Object.keys(bObj);
  let aDefined = 0;
  for (let i = 0; i < aKeys.length; i += 1) {
    const key = aKeys[i]!;
    const aVal = aObj[key];
    if (aVal === undefined) continue;
    aDefined += 1;
    if (!deepEqualValue(aVal, bObj[key])) return false;
  }
  let bDefined = 0;
  for (let i = 0; i < bKeys.length; i += 1) {
    if (bObj[bKeys[i]!] !== undefined) bDefined += 1;
  }
  return aDefined === bDefined;
};

/** Lossless record equality: fast-paths hot primitive fields, then checks every own key. */
const sameActivityRecord = (
  a: ThreadActivityRecord,
  b: ThreadActivityRecord,
): boolean => {
  if (a === b) return true;
  if (
    a.threadId !== b.threadId ||
    a.status !== b.status ||
    a.updatedAt !== b.updatedAt ||
    a.startedAt !== b.startedAt ||
    a.completedAt !== b.completedAt ||
    a.description !== b.description ||
    a.waitingFor !== b.waitingFor ||
    a.recordRevision !== b.recordRevision ||
    a.attemptGeneration !== b.attemptGeneration ||
    a.assistantMessagesUpdatedSequence !== b.assistantMessagesUpdatedSequence ||
    a.assistantMessagesUpdatedAt !== b.assistantMessagesUpdatedAt ||
    a.result !== b.result ||
    a.error !== b.error ||
    a.source !== b.source ||
    a.parentAgentId !== b.parentAgentId ||
    a.rootRunId !== b.rootRunId
  ) {
    return false;
  }
  return deepEqualValue(a, b);
};

/**
 * Reconciles fresh IPC records against the previous map, preserving exact object references for
 * unchanged records without mutating any cached record.
 */
const reconcileRecords = (
  prevRecords: readonly ThreadActivityRecord[],
  prevById: ReadonlyMap<string, ThreadActivityRecord>,
  nextRecords: ThreadActivityRecord[],
): { records: ThreadActivityRecord[]; changed: boolean } => {
  let allSame = prevRecords.length === nextRecords.length;
  const merged = new Array<ThreadActivityRecord>(nextRecords.length);
  for (let i = 0; i < nextRecords.length; i += 1) {
    const incoming = nextRecords[i]!;
    const existing = prevById.get(incoming.threadId);
    const chosen = existing && sameActivityRecord(existing, incoming) ? existing : incoming;
    merged[i] = chosen;
    if (allSame && prevRecords[i] !== chosen) {
      allSame = false;
    }
  }
  return allSame
    ? { records: prevRecords as ThreadActivityRecord[], changed: false }
    : { records: merged, changed: true };
};

const setSnapshot = (
  entry: ThreadActivityEntry,
  snapshot: ThreadActivitySnapshot,
) => {
  const prevById = entry.recordsByThreadId;
  const prevHasLoaded = entry.snapshot.hasLoaded;
  entry.snapshot = snapshot;
  const nextById = new Map<string, ThreadActivityRecord>();
  for (let i = 0; i < snapshot.records.length; i += 1) {
    const record = snapshot.records[i]!;
    nextById.set(record.threadId, record);
  }
  entry.recordsByThreadId = nextById;
  if (snapshot.hasLoaded && !snapshot.error) {
    retainRecords(entry.conversationId, snapshot.records);
  }
  for (const listener of entry.listeners) {
    listener(snapshot);
  }
  for (const [threadId, listeners] of entry.recordListeners) {
    const prevRecord = prevById.get(threadId) ?? null;
    const nextRecord = nextById.get(threadId) ?? null;
    if (prevRecord === nextRecord && prevHasLoaded === snapshot.hasLoaded) {
      continue;
    }
    for (const listener of listeners) listener(nextRecord, snapshot.hasLoaded);
  }
};

const materializeAggregateSnapshot = (entry: ThreadActivityEntry) => {
  const records = Array.from(entry.recordsByThreadId.values()).sort(
    (a, b) =>
      a.startedAt - b.startedAt || a.threadId.localeCompare(b.threadId),
  );
  entry.snapshot = { ...entry.snapshot, records };
  return entry.snapshot;
};

const refreshEntry = (entry: ThreadActivityEntry): Promise<void> => {
  if (entry.loading) {
    entry.pendingRefetch = true;
    return entry.loading;
  }
  const requestGeneration = ++entry.requestGeneration;
  entry.pendingRefetch = false;
  entry.lastRefreshStartedAt = performance.now();
  if (entry.retryTimer !== null) {
    window.clearTimeout(entry.retryTimer);
    entry.retryTimer = null;
  }
  entry.loading = listThreadActivity(entry.conversationId)
    .then((records) => {
      if (entry.disposed || requestGeneration !== entry.requestGeneration) {
        return;
      }
      entry.hasHydrated = true;
      entry.retryAttempt = 0;
      if (piAgentsRunning.has(entry.conversationId)) scheduleRefresh(entry, PI_AGENT_POLL_MS);
      const reconciled = reconcileRecords(
        entry.snapshot.records,
        entry.recordsByThreadId,
        records,
      );
      if (
        entry.snapshot.hasLoaded &&
        !entry.snapshot.error &&
        !reconciled.changed
      ) {
        return;
      }
      setSnapshot(entry, {
        records: reconciled.records,
        hasLoaded: true,
        error: null,
      });
    })
    .catch((error) => {
      if (entry.disposed || requestGeneration !== entry.requestGeneration) {
        return;
      }
      if (
        (entry.listeners.size > 0 || entry.recordListeners.size > 0) &&
        entry.retryTimer === null &&
        entry.retryAttempt < LOAD_RETRY_MAX_ATTEMPTS
      ) {
        const delayMs = LOAD_RETRY_BASE_MS * 2 ** entry.retryAttempt;
        entry.retryAttempt += 1;
        entry.retryTimer = window.setTimeout(() => {
          entry.retryTimer = null;
          if (entry.listeners.size > 0 || entry.recordListeners.size > 0) {
            void refreshEntry(entry);
          }
        }, delayMs);
      }
      entry.snapshot = {
        ...entry.snapshot,
        hasLoaded: false,
        error: error instanceof Error ? error : new Error(String(error)),
        retrying: entry.retryTimer !== null,
      };
      for (const listener of entry.listeners) listener(entry.snapshot);
      for (const [threadId, listeners] of entry.recordListeners) {
        const record = entry.recordsByThreadId.get(threadId) ?? null;
        for (const listener of listeners) listener(record, false);
      }
    })
    .finally(() => {
      if (entry.disposed || requestGeneration !== entry.requestGeneration) {
        return;
      }
      entry.loading = null;
      if (entry.pendingRefetch) {
        entry.pendingRefetch = false;
        if (entry.listeners.size > 0 || entry.recordListeners.size > 0) {
          const remaining = PUSH_REFRESH_DEBOUNCE_MS - (performance.now() - entry.lastRefreshStartedAt);
          if (remaining <= 0) {
            void refreshEntry(entry);
          } else {
            scheduleRefresh(entry, remaining, true);
          }
        }
      }
    });
  return entry.loading;
};

// Agent changes and reports advance the fallback read; ordinary chat traffic keeps its existing cadence. Keep
// the earliest due read so a burst of reports coalesces without ever pushing that read back.
function scheduleRefresh(entry: ThreadActivityEntry, delay: number, advance = false) {
  const due = performance.now() + delay;
  if (entry.refreshTimer) {
    if (!advance || entry.refreshTimer.due <= due) return;
    window.clearTimeout(entry.refreshTimer.id);
  }
  const id = window.setTimeout(() => {
    entry.refreshTimer = null;
    if (entry.listeners.size > 0 || entry.recordListeners.size > 0) void refreshEntry(entry);
  }, delay);
  entry.refreshTimer = { id, due };
}

const handleThreadActivityUpdated = (conversationId: string, reported: boolean) => {
  const entry = entries.get(conversationId);
  if (!entry) return;
  if (!reported) {
    scheduleRefresh(entry, PUSH_REFRESH_DEBOUNCE_MS, false);
    return;
  }
  // Leading-edge + trailing-edge coalescing for explicit agent changes and reports:
  // when idle past the coalesce window, fetch immediately so start/finish/progress
  // lands without a 120 ms artificial wait; bursts within the window still coalesce.
  if (entry.loading) {
    entry.pendingRefetch = true;
    return;
  }
  const remaining = PUSH_REFRESH_DEBOUNCE_MS - (performance.now() - entry.lastRefreshStartedAt);
  if (remaining <= 0) {
    if (entry.refreshTimer !== null) {
      window.clearTimeout(entry.refreshTimer.id);
      entry.refreshTimer = null;
    }
    void refreshEntry(entry);
    return;
  }
  scheduleRefresh(entry, remaining, true);
};

let runtimeReady = true;

const handleRuntimeAvailability = (snapshot: {
  connected: boolean;
  ready: boolean;
}) => {
  const ready = snapshot.connected && snapshot.ready;
  if (ready && !runtimeReady) {
    for (const entry of entries.values()) {
      if (!entry.snapshot.error) continue;
      entry.retryAttempt = 0;
      void refreshEntry(entry);
    }
  }
  runtimeReady = ready;
};

const ensureSubscription = () => {
  if (unsubscribeUpdates) return;
  const unsubscribeActivity = subscribeToThreadActivityUpdates(
    handleThreadActivityUpdated,
  );
  const unsubscribeAvailability =
    window.desktop?.agent?.onAvailability?.(handleRuntimeAvailability);
  unsubscribeUpdates = () => {
    unsubscribeActivity();
    unsubscribeAvailability?.();
  };
};

export const subscribeToThreadActivity = (
  conversationId: string,
  listener: (snapshot: ThreadActivitySnapshot) => void,
): (() => void) => {
  ensureSubscription();
  let entry = entries.get(conversationId);
  if (!entry) {
    const retainedSnapshot = getRetainedThreadActivitySnapshot(conversationId);
    entry = {
      conversationId,
      snapshot: retainedSnapshot ?? EMPTY_SNAPSHOT,
      listeners: new Set(),
      recordsByThreadId: new Map(
        (retainedSnapshot?.records ?? []).map((record) => [
          record.threadId,
          record,
        ]),
      ),
      recordListeners: new Map(),
      hasHydrated: false,
      loading: null,
      pendingRefetch: false,
      lastRefreshStartedAt: Number.NEGATIVE_INFINITY,
      refreshTimer: null,
      retryTimer: null,
      retryAttempt: 0,
      requestGeneration: 0,
      disposed: false,
    };
    entries.set(conversationId, entry);
  }
  if (entry.listeners.size === 0 && entry.snapshot.hasLoaded) {
    materializeAggregateSnapshot(entry);
  }
  entry.listeners.add(listener);
  listener(entry.snapshot);
  if (!entry.hasHydrated && !entry.loading) void refreshEntry(entry);

  return () => {
    entry.listeners.delete(listener);
    if (entry.listeners.size === 0 && entry.recordListeners.size === 0) {
      entry.disposed = true;
      entry.requestGeneration += 1;
      if (entry.refreshTimer !== null) window.clearTimeout(entry.refreshTimer.id);
      if (entry.retryTimer !== null) window.clearTimeout(entry.retryTimer);
      entries.delete(conversationId);
    }
    if (entries.size === 0 && unsubscribeUpdates) {
      unsubscribeUpdates();
      unsubscribeUpdates = null;
    }
  };
};

export const subscribeToThreadActivityRecord = (
  conversationId: string,
  threadId: string,
  listener: (record: ThreadActivityRecord | null, hasLoaded: boolean) => void,
): (() => void) => {
  ensureSubscription();
  let entry = entries.get(conversationId);
  if (!entry) {
    const retainedSnapshot = getRetainedThreadActivitySnapshot(conversationId);
    entry = {
      conversationId,
      snapshot: retainedSnapshot ?? EMPTY_SNAPSHOT,
      listeners: new Set(),
      recordsByThreadId: new Map(
        (retainedSnapshot?.records ?? []).map((record) => [
          record.threadId,
          record,
        ]),
      ),
      recordListeners: new Map(),
      hasHydrated: false,
      loading: null,
      pendingRefetch: false,
      lastRefreshStartedAt: Number.NEGATIVE_INFINITY,
      refreshTimer: null,
      retryTimer: null,
      retryAttempt: 0,
      requestGeneration: 0,
      disposed: false,
    };
    entries.set(conversationId, entry);
  }
  let listeners = entry.recordListeners.get(threadId);
  if (!listeners) {
    listeners = new Set();
    entry.recordListeners.set(threadId, listeners);
  }
  listeners.add(listener);
  listener(
    entry.recordsByThreadId.get(threadId) ?? null,
    entry.snapshot.hasLoaded,
  );
  if (!entry.hasHydrated && !entry.loading) void refreshEntry(entry);

  return () => {
    listeners?.delete(listener);
    if (listeners?.size === 0) entry!.recordListeners.delete(threadId);
    if (entry!.listeners.size === 0 && entry!.recordListeners.size === 0) {
      entry!.disposed = true;
      entry!.requestGeneration += 1;
      if (entry!.refreshTimer !== null)
        window.clearTimeout(entry!.refreshTimer.id);
      if (entry!.retryTimer !== null) window.clearTimeout(entry!.retryTimer);
      entries.delete(conversationId);
    }
    if (entries.size === 0 && unsubscribeUpdates) {
      unsubscribeUpdates();
      unsubscribeUpdates = null;
    }
  };
};

