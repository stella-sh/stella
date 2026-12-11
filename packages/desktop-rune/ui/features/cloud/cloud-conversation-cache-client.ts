import {
  MAX_CLOUD_CONVERSATION_CACHE_RECORDS,
  type CloudConversationCacheAuthority,
  type CloudConversationCacheLifecycleAuthority,
  type CloudConversationCachePurgeResult,
  type CloudConversationCacheReplaceInput,
  type CloudConversationCacheReplaceResult,
  type CloudConversationCacheSerializedSnapshot,
  type CloudConversationCacheSnapshot,
  type CloudConversationCacheVersion,
} from "@stella/contracts/cloud-conversation-cache";
import {
  decodeSequencedJournalEntry,
  type JournalRecord,
} from "@stella/contracts/conversation-protocol";
import {
  cloudReadinessNow,
  reportCloudReadiness,
} from "./cloud-readiness-timing";

export type RenderableCloudConversationCacheSnapshot = Omit<
  CloudConversationCacheSnapshot,
  "records"
> & { records: JournalRecord[] };

export type CloudConversationCacheRendererApi = {
  retainAccount: (
    accountScope: string,
  ) => Promise<CloudConversationCachePurgeResult>;
  activateAuthority: (
    authority: CloudConversationCacheLifecycleAuthority,
  ) => Promise<CloudConversationCachePurgeResult>;
  read: (
    authority: CloudConversationCacheAuthority,
  ) => Promise<CloudConversationCacheSnapshot | null>;
  readSerialized?: (
    authority: CloudConversationCacheAuthority,
  ) => Promise<CloudConversationCacheSerializedSnapshot | null>;
  peek?: (
    authority: CloudConversationCacheAuthority,
  ) => Promise<CloudConversationCacheSerializedSnapshot | null>;
  replace: (
    input: CloudConversationCacheReplaceInput,
  ) => Promise<CloudConversationCacheReplaceResult>;
  purgeConversation: (
    authority: CloudConversationCacheAuthority,
  ) => Promise<CloudConversationCachePurgeResult>;
};

let operationTail: Promise<void> = Promise.resolve();
let mutationEpochCounter = 0;

const api = (): CloudConversationCacheRendererApi | null => {
  if (typeof window === "undefined") return null;
  return window.desktop?.cloudConversationCache ?? null;
};

const serialized = <T>(work: () => Promise<T>): Promise<T> => {
  const result = operationTail.then(work, work);
  operationTail = result.then(
    () => undefined,
    () => undefined,
  );
  return result;
};

const isVersion = (value: unknown): value is CloudConversationCacheVersion => {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const version = value as Partial<CloudConversationCacheVersion>;
  return (
    Number.isSafeInteger(version.epoch) &&
    (version.epoch as number) >= 0 &&
    Number.isSafeInteger(version.headSeq) &&
    (version.headSeq as number) >= -1 &&
    Number.isSafeInteger(version.floorSeq) &&
    (version.floorSeq as number) >= 0 &&
    Number.isSafeInteger(version.revision) &&
    (version.revision as number) >= 1
  );
};

const decodeSnapshot = (
  authority: CloudConversationCacheAuthority,
  value: CloudConversationCacheSnapshot | null,
): RenderableCloudConversationCacheSnapshot | null => {
  if (!value) return null;
  if (
    value.accountScope !== authority.accountScope ||
    value.ownerGeneration !== authority.ownerGeneration ||
    value.conversationId !== authority.conversationId ||
    !isVersion(value) ||
    typeof value.title !== "string" ||
    !Number.isSafeInteger(value.cachedAtMs) ||
    value.cachedAtMs < 0 ||
    !Array.isArray(value.records) ||
    value.records.length > MAX_CLOUD_CONVERSATION_CACHE_RECORDS
  ) {
    return null;
  }
  const rawRecords = value.records;
  const len = rawRecords.length;
  const records = new Array<JournalRecord>(len);
  let prevSeq = -1;
  for (let i = 0; i < len; i += 1) {
    const record = decodeSequencedJournalEntry(rawRecords[i]);
    if (!record) return null;
    if (i > 0 && record.seq !== prevSeq + 1) return null;
    prevSeq = record.seq;
    records[i] = record;
  }
  if (len === 0) {
    if (value.headSeq !== -1) return null;
  } else if (
    records[0]!.seq < value.floorSeq ||
    prevSeq !== value.headSeq
  ) {
    return null;
  }
  return { ...value, records };
};

const UNDECODABLE = Symbol("undecodable");

const decodeSerializedSnapshot = (
  authority: CloudConversationCacheAuthority,
  value: CloudConversationCacheSerializedSnapshot | null,
): RenderableCloudConversationCacheSnapshot | null | typeof UNDECODABLE => {
  if (!value) return null;
  if (
    typeof value.recordsJson !== "string" ||
    !Number.isSafeInteger(value.recordCount) ||
    value.recordCount > MAX_CLOUD_CONVERSATION_CACHE_RECORDS
  ) {
    return UNDECODABLE;
  }
  let records: unknown;
  try {
    records = JSON.parse(value.recordsJson);
  } catch {
    return UNDECODABLE;
  }
  if (!Array.isArray(records) || records.length !== value.recordCount) {
    return UNDECODABLE;
  }
  const { recordsJson: _json, recordCount: _count, ...meta } = value;
  return decodeSnapshot(authority, { ...meta, records }) ?? UNDECODABLE;
};

const sameAuthority = (
  left: CloudConversationCacheAuthority,
  right: CloudConversationCacheAuthority,
): boolean =>
  left.accountScope === right.accountScope &&
  left.ownerGeneration === right.ownerGeneration &&
  left.conversationId === right.conversationId;

export type CloudConversationCachePrefetch = {
  readonly authority: CloudConversationCacheAuthority;
  readonly valid: boolean;
  readonly settled: boolean;
  readonly snapshot: RenderableCloudConversationCacheSnapshot | null;
  readonly promise: Promise<RenderableCloudConversationCacheSnapshot | null>;
  release(): void;
};

type PrefetchEntry = {
  -readonly [K in keyof Omit<CloudConversationCachePrefetch, "release">]: CloudConversationCachePrefetch[K];
} & { release(): void };

const PREFETCH_UNCLAIMED_MS = 20_000;
const livePrefetches = new Set<PrefetchEntry>();
let waitingPrefetch: PrefetchEntry | null = null;

const invalidatePrefetches = (
  keeps: (authority: CloudConversationCacheAuthority) => boolean,
): void => {
  for (const entry of livePrefetches) {
    if (keeps(entry.authority)) continue;
    entry.valid = false;
    livePrefetches.delete(entry);
    if (waitingPrefetch === entry) waitingPrefetch = null;
  }
};

const changesAny = (): boolean => false;

const queueMutation = <T>(
  keeps: (authority: CloudConversationCacheAuthority) => boolean,
  work: () => Promise<T>,
): Promise<T> => {
  invalidatePrefetches(keeps);
  return serialized(async () => {
    mutationEpochCounter += 1;
    invalidatePrefetches(keeps);
    return work();
  });
};

const readNow = async (
  bridge: CloudConversationCacheRendererApi,
  authority: CloudConversationCacheAuthority,
): Promise<RenderableCloudConversationCacheSnapshot | null> => {
  if (typeof bridge.readSerialized === "function") {
    const fast = decodeSerializedSnapshot(
      authority,
      await bridge.readSerialized(authority),
    );
    if (fast !== UNDECODABLE) return fast;
  }
  return decodeSnapshot(authority, await bridge.read(authority));
};

export const cloudConversationCacheClient = {
  available(): boolean {
    return api() !== null;
  },

  mutationEpoch(): number {
    return mutationEpochCounter;
  },

  retainAccount(accountScope: string): Promise<boolean> {
    const bridge = api();
    if (!bridge) return Promise.resolve(false);
    return queueMutation(
      (prefetched) => prefetched.accountScope === accountScope,
      async () => {
        await bridge.retainAccount(accountScope);
        return true;
      },
    ).catch(() => false);
  },

  activateAuthority(
    authority: CloudConversationCacheLifecycleAuthority,
  ): Promise<boolean> {
    const bridge = api();
    if (!bridge) return Promise.resolve(false);
    return queueMutation(
      (prefetched) =>
        prefetched.accountScope === authority.accountScope &&
        prefetched.ownerGeneration === authority.ownerGeneration,
      async () => {
        await bridge.activateAuthority(authority);
        return true;
      },
    ).catch(() => false);
  },

  read(
    authority: CloudConversationCacheAuthority,
  ): Promise<RenderableCloudConversationCacheSnapshot | null> {
    const bridge = api();
    if (!bridge) return Promise.resolve(null);
    return serialized(() => readNow(bridge, authority)).catch(() => null);
  },

  readPrefetched(
    authority: CloudConversationCacheAuthority,
    prefetch: CloudConversationCachePrefetch,
  ): Promise<RenderableCloudConversationCacheSnapshot | null> {
    const bridge = api();
    if (!bridge) {
      prefetch.release();
      return Promise.resolve(null);
    }
    return serialized(async () => {
      const snapshot = await prefetch.promise;
      const usable =
        prefetch.valid && sameAuthority(prefetch.authority, authority);
      prefetch.release();
      return usable && snapshot ? snapshot : readNow(bridge, authority);
    }).catch(() => null);
  },

  prefetch(authority: CloudConversationCacheAuthority): boolean {
    const bridge = api();
    if (!bridge || typeof bridge.peek !== "function") return false;
    if (waitingPrefetch) {
      waitingPrefetch.valid = false;
      livePrefetches.delete(waitingPrefetch);
    }
    const startedAt = cloudReadinessNow();
    const frozen = Object.freeze({ ...authority });
    const entry: PrefetchEntry = {
      authority: frozen,
      valid: true,
      settled: false,
      snapshot: null,
      promise: Promise.resolve(null),
      release: () => {
        livePrefetches.delete(entry);
        if (waitingPrefetch === entry) waitingPrefetch = null;
      },
    };
    entry.promise = bridge
      .peek(frozen)
      .then((value) => {
        const decoded = decodeSerializedSnapshot(frozen, value);
        return decoded === UNDECODABLE ? null : decoded;
      })
      .catch(() => null)
      .then((snapshot) => {
        entry.snapshot = snapshot;
        entry.settled = true;
        reportCloudReadiness("cloud.transcript-prefetch", {
          startedAt,
          outcome: snapshot ? "hit" : "miss",
        });
        return snapshot;
      });
    livePrefetches.add(entry);
    waitingPrefetch = entry;
    setTimeout(() => {
      if (waitingPrefetch !== entry) return;
      entry.valid = false;
      entry.release();
    }, PREFETCH_UNCLAIMED_MS);
    return true;
  },

  takePrefetch(
    authority: CloudConversationCacheAuthority,
  ): CloudConversationCachePrefetch | null {
    const entry = waitingPrefetch;
    if (!entry || !entry.valid || !sameAuthority(entry.authority, authority)) {
      return null;
    }
    waitingPrefetch = null;
    return entry;
  },

  replace(
    input: Omit<CloudConversationCacheReplaceInput, "records"> & {
      records: readonly JournalRecord[];
    },
  ): Promise<CloudConversationCacheReplaceResult> {
    const bridge = api();
    if (!bridge) return Promise.resolve({ status: "inactive", current: null });
    return queueMutation(changesAny, async () =>
      bridge.replace({
        ...input,
        records: Array.isArray(input.records)
          ? (input.records as unknown[])
          : [...input.records],
      }),
    ).catch(() => ({ status: "inactive", current: null }));
  },

  purgeConversation(
    authority: CloudConversationCacheAuthority,
  ): Promise<boolean> {
    const bridge = api();
    if (!bridge) return Promise.resolve(false);
    return queueMutation(changesAny, async () => {
      await bridge.purgeConversation(authority);
      return true;
    }).catch(() => false);
  },
};