import {
  MAX_CLOUD_CONVERSATION_CACHE_RECORDS,
  type CloudConversationCacheAuthority,
  type CloudConversationCacheLifecycleAuthority,
  type CloudConversationCachePurgeResult,
  type CloudConversationCacheReplaceInput,
  type CloudConversationCacheReplaceResult,
  type CloudConversationCacheSnapshot,
  type CloudConversationCacheVersion,
} from "@stella/contracts/cloud-conversation-cache";
import {
  decodeSequencedJournalEntry,
  type JournalRecord,
} from "@stella/contracts/conversation-protocol";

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
  replace: (
    input: CloudConversationCacheReplaceInput,
  ) => Promise<CloudConversationCacheReplaceResult>;
  purgeConversation: (
    authority: CloudConversationCacheAuthority,
  ) => Promise<CloudConversationCachePurgeResult>;
};

let operationTail: Promise<void> = Promise.resolve();
let mutationEpochCounter = 0;

const bumpMutationEpoch = (): void => {
  mutationEpochCounter += 1;
};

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
    return serialized(async () => {
      bumpMutationEpoch();
      await bridge.retainAccount(accountScope);
      return true;
    }).catch(() => false);
  },

  activateAuthority(
    authority: CloudConversationCacheLifecycleAuthority,
  ): Promise<boolean> {
    const bridge = api();
    if (!bridge) return Promise.resolve(false);
    return serialized(async () => {
      bumpMutationEpoch();
      await bridge.activateAuthority(authority);
      return true;
    }).catch(() => false);
  },

  read(
    authority: CloudConversationCacheAuthority,
  ): Promise<RenderableCloudConversationCacheSnapshot | null> {
    const bridge = api();
    if (!bridge) return Promise.resolve(null);
    return serialized(async () =>
      decodeSnapshot(authority, await bridge.read(authority)),
    ).catch(() => null);
  },

  replace(
    input: Omit<CloudConversationCacheReplaceInput, "records"> & {
      records: readonly JournalRecord[];
    },
  ): Promise<CloudConversationCacheReplaceResult> {
    const bridge = api();
    if (!bridge) return Promise.resolve({ status: "inactive", current: null });
    return serialized(async () => {
      bumpMutationEpoch();
      return bridge.replace({
        ...input,
        records: Array.isArray(input.records)
          ? (input.records as unknown[])
          : [...input.records],
      });
    }).catch(() => ({ status: "inactive", current: null }));
  },

  purgeConversation(
    authority: CloudConversationCacheAuthority,
  ): Promise<boolean> {
    const bridge = api();
    if (!bridge) return Promise.resolve(false);
    return serialized(async () => {
      bumpMutationEpoch();
      await bridge.purgeConversation(authority);
      return true;
    }).catch(() => false);
  },
};

