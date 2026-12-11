import type {
  EventRecord,
  LocalChatUpdatedPayload,
} from "@stella/contracts/local-chat";

const getLocalChatApi = () => window.desktop?.localChat ?? null;

export type LocalFilesWindow = {
  files: EventRecord[];
};

const EMPTY_FILES: EventRecord[] = [];
const EMPTY_WINDOW: LocalFilesWindow = { files: EMPTY_FILES };

export const listLocalFiles = async (
  conversationId: string,
  args: {
    limit?: number;
    beforeTimestampMs?: number;
    beforeId?: string;
  } = {},
): Promise<LocalFilesWindow> => {
  const api = getLocalChatApi();
  if (!api) return EMPTY_WINDOW;
  const window = await api.listFiles({
    conversationId,
    limit: args.limit,
    beforeTimestampMs: args.beforeTimestampMs,
    beforeId: args.beforeId,
  });
  return { files: window.files };
};

const subscribeToLocalChatUpdates = (
  listener: (payload: LocalChatUpdatedPayload | null) => void,
): (() => void) => getLocalChatApi()?.onUpdated(listener) ?? (() => {});

export type LocalFilesWindowSnapshot = {
  window: LocalFilesWindow;
  hasLoaded: boolean;
  error: Error | null;
};

type LocalFilesWindowOptions = {
  conversationId: string;
  limit: number;
};

const MAX_RETAINED_UNUSED_FILES_WINDOWS = 8;

type LocalFilesWindowEntry = LocalFilesWindowOptions & {
  key: string;
  snapshot: LocalFilesWindowSnapshot;
  knownIds: Set<string>;
  listeners: Set<(snapshot: LocalFilesWindowSnapshot) => void>;
  loading: Promise<void> | null;
  pendingRefetch: boolean;
  dirty: boolean;
  lastUsed: number;
};

const EMPTY_SNAPSHOT: LocalFilesWindowSnapshot = {
  window: EMPTY_WINDOW,
  hasLoaded: false,
  error: null,
};

const localFilesWindows = new Map<string, LocalFilesWindowEntry>();
let unsubscribeLocalChatUpdates: (() => void) | null = null;
let useCounter = 0;

const localFilesWindowKey = (options: LocalFilesWindowOptions) =>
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
  entry: LocalFilesWindowEntry,
  snapshot: LocalFilesWindowSnapshot,
) => {
  const prev = entry.snapshot;
  if (
    prev.hasLoaded === snapshot.hasLoaded &&
    prev.error === snapshot.error &&
    sameEventList(prev.window.files, snapshot.window.files)
  ) {
    return;
  }
  entry.snapshot = snapshot;
  entry.knownIds = new Set(snapshot.window.files.map((e) => e._id));
  for (const listener of entry.listeners) {
    listener(snapshot);
  }
};

const evictUnusedEntries = () => {
  let unusedCount = 0;
  for (const entry of localFilesWindows.values()) {
    if (entry.listeners.size === 0 && entry.loading === null) unusedCount += 1;
  }
  if (unusedCount <= MAX_RETAINED_UNUSED_FILES_WINDOWS) return;
  const unused = Array.from(localFilesWindows.values())
    .filter((entry) => entry.listeners.size === 0 && entry.loading === null)
    .sort((a, b) => a.lastUsed - b.lastUsed);
  while (unused.length > MAX_RETAINED_UNUSED_FILES_WINDOWS) {
    const stale = unused.shift();
    if (stale) localFilesWindows.delete(stale.key);
  }
};

const refreshEntry = (entry: LocalFilesWindowEntry): Promise<void> => {
  if (entry.loading) {
    entry.pendingRefetch = true;
    return entry.loading;
  }
  entry.pendingRefetch = false;
  entry.dirty = false;
  entry.loading = listLocalFiles(entry.conversationId, { limit: entry.limit })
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

const FILE_BEARING_EVENT_TYPES = new Set<EventRecord["type"]>([
  "assistant_message",
  "agent-completed",
]);

const updateMayAffectFilesEntry = (
  entry: LocalFilesWindowEntry,
  payload: LocalChatUpdatedPayload | null,
): boolean => {
  const event = payload?.event;
  if (!event) return true;
  // In-place upsert of an event already in this window (e.g. removing a link or changing type).
  if (entry.knownIds.has(event._id)) return true;
  if (!FILE_BEARING_EVENT_TYPES.has(event.type)) return false;
  const record = event.payload as
    | {
        text?: unknown;
        result?: unknown;
        detailOmitted?: unknown;
        __stellaEagerProjection?: { truncated?: unknown };
      }
    | null
    | undefined;
  if (!record || typeof record !== "object") return true;
  // Eager projection may have truncated a link that exists in SQLite.
  if (
    record.detailOmitted === true ||
    record.__stellaEagerProjection?.truncated === true
  ) {
    return true;
  }
  if (
    (typeof record.text === "string" && record.text.includes("](")) ||
    (typeof record.result === "string" && record.result.includes("]("))
  ) {
    return true;
  }
  // If agent-completed carries non-string/ambiguous payload fields, refresh conservatively.
  if (
    event.type === "agent-completed" &&
    record.result !== undefined &&
    typeof record.result !== "string"
  ) {
    return true;
  }
  return false;
};

const handleLocalChatUpdated = (payload: LocalChatUpdatedPayload | null) => {
  for (const entry of localFilesWindows.values()) {
    if (
      payload?.conversationId &&
      payload.conversationId !== entry.conversationId
    ) {
      continue;
    }
    if (!updateMayAffectFilesEntry(entry, payload)) continue;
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
  options: LocalFilesWindowOptions,
): LocalFilesWindowEntry => {
  const key = localFilesWindowKey(options);
  const existing = localFilesWindows.get(key);
  if (existing) {
    existing.lastUsed = ++useCounter;
    return existing;
  }
  const seed = [...localFilesWindows.values()]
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
  const entry: LocalFilesWindowEntry = {
    ...options,
    key,
    snapshot,
    knownIds: new Set(snapshot.window.files.map((e) => e._id)),
    listeners: new Set(),
    loading: null,
    pendingRefetch: false,
    dirty: true,
    lastUsed: ++useCounter,
  };
  localFilesWindows.set(key, entry);
  evictUnusedEntries();
  return entry;
};

export const subscribeToLocalFilesWindow = (
  options: LocalFilesWindowOptions,
  listener: (snapshot: LocalFilesWindowSnapshot) => void,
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
    if (localFilesWindows.size === 0 && unsubscribeLocalChatUpdates) {
      unsubscribeLocalChatUpdates();
      unsubscribeLocalChatUpdates = null;
    }
  };
};

