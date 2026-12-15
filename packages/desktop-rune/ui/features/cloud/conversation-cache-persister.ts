import type { JournalRecord } from "@stella/contracts/conversation-protocol";
import type {
  CloudConversationCacheAuthority,
  CloudConversationCacheVersion,
} from "@stella/contracts/cloud-conversation-cache";
import { lastConversationIndex } from "./history-context";
import { cloudCacheDelta } from "./cloud-cache-delta";
import {
  cloudConversationCacheClient,
  type RenderableCloudConversationCacheSnapshot,
} from "./cloud-conversation-cache-client";

export type ConversationCacheSnapshot = {
  epoch: number;
  headSeq: number;
  floorSeq: number;
  title: string;
  records: readonly JournalRecord[];
};

const CACHE_WRITE_IDLE_TIMEOUT_MS = 1_000;

const cacheVersionsEqual = (
  left: CloudConversationCacheVersion | null,
  right: CloudConversationCacheVersion | null,
): boolean =>
  left === right ||
  (left !== null &&
    right !== null &&
    left.epoch === right.epoch &&
    left.headSeq === right.headSeq &&
    left.floorSeq === right.floorSeq &&
    left.revision === right.revision);

const versionOf = (
  snapshot: RenderableCloudConversationCacheSnapshot | null,
): CloudConversationCacheVersion | null =>
  snapshot
    ? {
        epoch: snapshot.epoch,
        headSeq: snapshot.headSeq,
        floorSeq: snapshot.floorSeq,
        revision: snapshot.revision,
      }
    : null;

const whenIdle = (callback: () => void): (() => void) => {
  if (typeof requestIdleCallback === "function") {
    const handle = requestIdleCallback(callback, {
      timeout: CACHE_WRITE_IDLE_TIMEOUT_MS,
    });
    return () => cancelIdleCallback(handle);
  }
  const handle = setTimeout(callback, CACHE_WRITE_IDLE_TIMEOUT_MS);
  return () => clearTimeout(handle);
};

const sameRecords = (
  left: readonly JournalRecord[],
  right: readonly JournalRecord[],
): boolean => {
  if (left === right) return true;
  const len = left.length;
  if (len !== right.length) return false;
  for (let i = 0; i < len; i += 1) {
    if (left[i] !== right[i]) return false;
  }
  return true;
};

export class ConversationCachePersister {
  private readonly authority: CloudConversationCacheAuthority;
  private readonly isCurrent: () => boolean;
  private readonly snapshot: () => ConversationCacheSnapshot | null;
  private version: CloudConversationCacheVersion | null = null;
  private persistedRecords: readonly JournalRecord[] = [];
  private persistedTitle: string | null = null;
  private persistedMutationEpoch = -1;
  private operationGeneration = 0;
  private cancelScheduled: (() => void) | null = null;
  private chain: Promise<void> = Promise.resolve();

  constructor(options: {
    authority: CloudConversationCacheAuthority;
    isCurrent: () => boolean;
    snapshot: () => ConversationCacheSnapshot | null;
  }) {
    this.authority = Object.freeze({ ...options.authority });
    this.isCurrent = options.isCurrent;
    this.snapshot = options.snapshot;
  }

  get generation(): number {
    return this.operationGeneration;
  }

  read(): Promise<RenderableCloudConversationCacheSnapshot | null> {
    return cloudConversationCacheClient.read(this.authority);
  }

  observe(cached: RenderableCloudConversationCacheSnapshot | null): void {
    this.version = versionOf(cached);
    this.persistedRecords = cached ? [...cached.records] : [];
    this.persistedTitle = cached ? cached.title : null;
    this.persistedMutationEpoch = cached
      ? cloudConversationCacheClient.mutationEpoch()
      : -1;
  }

  schedule(): void {
    if (this.cancelScheduled) return;
    const view = this.snapshot();
    if (view && this.isAlreadyPersisted(view)) return;
    const generation = this.operationGeneration;
    this.cancelScheduled = whenIdle(() => {
      this.cancelScheduled = null;
      this.chain = this.chain.then(() => this.persist(generation));
    });
  }

  retire(): void {
    this.operationGeneration += 1;
    this.cancelPending();
    this.version = null;
    this.persistedRecords = [];
    this.persistedTitle = null;
    this.persistedMutationEpoch = -1;
  }

  purge(): void {
    this.retire();
    const authority = this.authority;
    this.chain = this.chain.then(async () => {
      await cloudConversationCacheClient.purgeConversation(authority);
    });
  }

  private cancelPending(): void {
    this.cancelScheduled?.();
    this.cancelScheduled = null;
  }

  private isAlreadyPersisted(view: ConversationCacheSnapshot): boolean {
    const ver = this.version;
    return (
      ver !== null &&
      this.persistedMutationEpoch ===
        cloudConversationCacheClient.mutationEpoch() &&
      ver.epoch === view.epoch &&
      ver.headSeq === view.headSeq &&
      ver.floorSeq === view.floorSeq &&
      this.persistedTitle === view.title &&
      sameRecords(this.persistedRecords, view.records)
    );
  }

  private async persist(generation: number): Promise<void> {
    if (generation !== this.operationGeneration || !this.isCurrent()) return;
    const view = this.snapshot();
    if (!view) return;
    if (this.isAlreadyPersisted(view)) return;
    // A window reset can be followed by several pages of only hidden work.
    // Do not replace a usable checkpoint while its replacement is still filling.
    if (this.version?.epoch === view.epoch && this.persistedRecords[0] &&
        this.persistedRecords[0].seq >= view.floorSeq && view.records[0] &&
        view.records[0].seq > this.version.headSeq && lastConversationIndex(view.records) < 0 &&
        lastConversationIndex(this.persistedRecords) >= 0) return;
    const records = [...view.records];
    const tail = records.length > 0 ? records[records.length - 1]!.seq : -1;
    if (tail !== view.headSeq) return;
    let expected = this.version;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const result = await cloudConversationCacheClient.replace({
        ...this.authority,
        expected,
        epoch: view.epoch,
        headSeq: view.headSeq,
        floorSeq: view.floorSeq,
        title: view.title,
        ...(expected !== null &&
        cacheVersionsEqual(this.version, expected) &&
        expected.epoch === view.epoch &&
        this.persistedRecords.length > 0
          ? cloudCacheDelta(this.persistedRecords, records)
          : { records }),
      });
      if (generation !== this.operationGeneration || !this.isCurrent()) {
        return;
      }
      if (result.status === "applied") {
        this.version = result.version;
        this.persistedRecords = records;
        this.persistedTitle = view.title;
        this.persistedMutationEpoch =
          cloudConversationCacheClient.mutationEpoch();
        return;
      }
      if (result.status === "inactive") {
        const reactivated =
          await cloudConversationCacheClient.activateAuthority({
            accountScope: this.authority.accountScope,
            ownerGeneration: this.authority.ownerGeneration,
          });
        if (!reactivated || !this.isCurrent()) return;
        const currentSnapshot = await this.read();
        const currentVersion = versionOf(currentSnapshot);
        if (
          currentVersion !== null &&
          !cacheVersionsEqual(currentVersion, expected)
        ) {
          return;
        }
        expected = currentVersion;
        this.version = currentVersion;
        if (currentSnapshot === null) {
          this.persistedRecords = [];
          this.persistedTitle = null;
          this.persistedMutationEpoch = -1;
        } else {
          this.persistedRecords = [...currentSnapshot.records];
          this.persistedTitle = currentSnapshot.title;
          this.persistedMutationEpoch =
            cloudConversationCacheClient.mutationEpoch();
        }
        continue;
      }
      if (result.current !== null) return;
      this.version = null;
      this.persistedRecords = [];
      this.persistedTitle = null;
      this.persistedMutationEpoch = -1;
      expected = null;
    }
  }
}
