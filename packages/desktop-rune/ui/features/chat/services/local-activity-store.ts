import type {
  EventRecord,
  LocalChatUpdatedPayload,
} from "@stella/contracts/local-chat";

const getLocalChatApi = () => window.desktop?.localChat ?? null;

export type LocalActivityWindow = {
  activities: EventRecord[];
};

const EMPTY_ACTIVITIES: EventRecord[] = [];
const EMPTY_WINDOW: LocalActivityWindow = {
  activities: EMPTY_ACTIVITIES,
};

export const listLocalActivity = async (
  conversationId: string,
  args: {
    limit?: number;
    beforeTimestampMs?: number;
    beforeId?: string;
  } = {},
): Promise<LocalActivityWindow> => {
  const api = getLocalChatApi();
  if (!api) return EMPTY_WINDOW;
  const window = await api.listActivity({
    conversationId,
    limit: args.limit,
    beforeTimestampMs: args.beforeTimestampMs,
    beforeId: args.beforeId,
  });
  return {
    activities: window.activities,
  };
};

const subscribeToLocalChatUpdates = (
  listener: (payload: LocalChatUpdatedPayload | null) => void,
): (() => void) => getLocalChatApi()?.onUpdated(listener) ?? (() => {});

export type LocalActivityWindowSnapshot = {
  window: LocalActivityWindow;
  hasLoaded: boolean;
  error: Error | null;
};

type LocalActivityWindowOptions = {
  conversationId: string;
  limit: number;
};

const MAX_RETAINED_UNUSED_ACTIVITY_WINDOWS = 8;

const ACTIVITY_EVENT_TYPES = new Set<EventRecord["type"]>([
  "agent-started",
  "agent-progress",
  "agent-completed",
  "agent-failed",
  "agent-canceled",
]);

type LocalActivityWindowEntry = LocalActivityWindowOptions & {
  key: string;
  snapshot: LocalActivityWindowSnapshot;
  knownIds: Set<string>;
  listeners: Set<(snapshot: LocalActivityWindowSnapshot) => void>;
  loading: Promise<void> | null;
  pendingRefetch: boolean;
  dirty: boolean;
  lastUsed: number;
};

const EMPTY_SNAPSHOT: LocalActivityWindowSnapshot = {
  window: EMPTY_WINDOW,
  hasLoaded: false,
  error: null,
};

const localActivityWindows = new Map<string, LocalActivityWindowEntry>();
let unsubscribeLocalChatUpdates: (() => void) | null = null;
let useCounter = 0;

const localActivityWindowKey = (options: LocalActivityWindowOptions) =>
  [options.conversationId, options.limit].join("\n");

const sameJsonValue = (left: unknown, right: unknown): boolean =>
  left === right || JSON.stringify(left) === JSON.stringify(right);

const sameEventList = (
  left: readonly EventRecord[],
  right: readonly EventRecord[],
): boolean => {
  if (left === right) return true;
  if (left.length !== right.length) return false;
  for (let i = 0; i < left.length; i += 1) {
    const a = left[i]!;
    const b = right[i]!;
    if (
      a._id !== b._id ||
      a.timestamp !== b.timestamp ||
      a.sequence !== b.sequence ||
      a.type !== b.type ||
      a.deviceId !== b.deviceId ||
      a.requestId !== b.requestId ||
      a.targetDeviceId !== b.targetDeviceId
    ) {
      return false;
    }
    if (
      !sameJsonValue(a.payload, b.payload) ||
      !sameJsonValue(a.channelEnvelope, b.channelEnvelope)
    ) {
      return false;
    }
  }
  return true;
};

const setSnapshot = (
  entry: LocalActivityWindowEntry,
  snapshot: LocalActivityWindowSnapshot,
) => {
  const prev = entry.snapshot;
  if (
    prev.hasLoaded === snapshot.hasLoaded &&
    prev.error === snapshot.error &&
    sameEventList(prev.window.activities, snapshot.window.activities)
  ) {
    return;
  }
  entry.snapshot = snapshot;
  entry.knownIds = new Set(snapshot.window.activities.map((e) => e._id));
  for (const listener of entry.listeners) {
    listener(snapshot);
  }
};

const evictUnusedEntries = () => {
  let unusedCount = 0;
  for (const entry of localActivityWindows.values()) {
    if (entry.listeners.size === 0 && entry.loading === null) unusedCount += 1;
  }
  if (unusedCount <= MAX_RETAINED_UNUSED_ACTIVITY_WINDOWS) return;
  const unused = Array.from(localActivityWindows.values())
    .filter((entry) => entry.listeners.size === 0 && entry.loading === null)
    .sort((a, b) => a.lastUsed - b.lastUsed);
  while (unused.length > MAX_RETAINED_UNUSED_ACTIVITY_WINDOWS) {
    const stale = unused.shift();
    if (stale) localActivityWindows.delete(stale.key);
  }
};

const refreshEntry = (entry: LocalActivityWindowEntry): Promise<void> => {
  if (entry.loading) {
    entry.pendingRefetch = true;
    return entry.loading;
  }
  entry.pendingRefetch = false;
  entry.dirty = false;
  entry.loading = listLocalActivity(entry.conversationId, { limit: entry.limit })
    .then((window) => {
      setSnapshot(entry, {
        window,
        hasLoaded: true,
        error: null,
      });
    })
    .catch((error) => {
      entry.dirty = true;
      setSnapshot(entry, {
        ...entry.snapshot,
        hasLoaded: false,
        error: error instanceof Error ? error : new Error(String(error)),
      });
    })
    .finally(() => {
      entry.loading = null;
      if (entry.pendingRefetch) {
        entry.pendingRefetch = false;
        if (entry.listeners.size > 0) void refreshEntry(entry);
        else entry.dirty = true;
      } else if (entry.listeners.size === 0) {
        evictUnusedEntries();
      }
    });
  return entry.loading;
};

const updateMayAffectActivityEntry = (
  entry: LocalActivityWindowEntry,
  payload: LocalChatUpdatedPayload | null,
): boolean => {
  const event = payload?.event;
  if (!event) return true;
  if (ACTIVITY_EVENT_TYPES.has(event.type)) return true;
  return entry.knownIds.has(event._id);
};

const handleLocalChatUpdated = (payload: LocalChatUpdatedPayload | null) => {
  for (const entry of localActivityWindows.values()) {
    if (
      payload?.conversationId &&
      payload.conversationId !== entry.conversationId
    ) {
      continue;
    }
    if (!updateMayAffectActivityEntry(entry, payload)) continue;
    if (entry.listeners.size > 0) {
      void refreshEntry(entry);
    } else {
      entry.dirty = true;
    }
  }
};

const ensureSubscription = () => {
  if (unsubscribeLocalChatUpdates) return;
  unsubscribeLocalChatUpdates = subscribeToLocalChatUpdates(
    handleLocalChatUpdated,
  );
};

const getOrCreateEntry = (
  options: LocalActivityWindowOptions,
): LocalActivityWindowEntry => {
  const key = localActivityWindowKey(options);
  const existing = localActivityWindows.get(key);
  if (existing) {
    existing.lastUsed = ++useCounter;
    return existing;
  }
  const seed = [...localActivityWindows.values()]
    .filter(
      (entry) =>
        entry.conversationId === options.conversationId &&
        entry.snapshot.hasLoaded &&
        entry.limit < options.limit,
    )
    .sort((a, b) => b.limit - a.limit)[0];
  const snapshot = seed
    ? { ...seed.snapshot, hasLoaded: false }
    : EMPTY_SNAPSHOT;
  const entry: LocalActivityWindowEntry = {
    ...options,
    key,
    snapshot,
    knownIds: new Set(snapshot.window.activities.map((e) => e._id)),
    listeners: new Set(),
    loading: null,
    pendingRefetch: false,
    dirty: true,
    lastUsed: ++useCounter,
  };
  localActivityWindows.set(key, entry);
  evictUnusedEntries();
  return entry;
};

export const subscribeToLocalActivityWindow = (
  options: LocalActivityWindowOptions,
  listener: (snapshot: LocalActivityWindowSnapshot) => void,
): (() => void) => {
  ensureSubscription();
  const entry = getOrCreateEntry(options);
  entry.listeners.add(listener);
  listener(entry.snapshot);
  if (
    !entry.snapshot.hasLoaded ||
    entry.dirty ||
    entry.snapshot.error !== null
  ) {
    void refreshEntry(entry);
  }

  return () => {
    entry.listeners.delete(listener);
    if (entry.listeners.size === 0) {
      evictUnusedEntries();
    }
    if (localActivityWindows.size === 0 && unsubscribeLocalChatUpdates) {
      unsubscribeLocalChatUpdates();
      unsubscribeLocalChatUpdates = null;
    }
  };
};

