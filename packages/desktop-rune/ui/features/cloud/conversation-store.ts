import { getAuthToken } from "@/global/auth/services/auth-token";
import { conversationBrainChanged } from "@/features/execution-placement/conversation-brain-signal";
import { conversationJournalAdvanced } from "./journal-advanced";
import { noteCaughtUpRecords } from "@/features/chat/lib/message-entry-animation-state";
import type { JournalRecord } from "@stella/contracts/conversation-protocol";
import {
  EMPTY_JOURNAL_RECORDS as EMPTY_RECORDS,
  MAX_READ_BACK_RECORDS,
  MAX_RETAINED_STORES,
  OLDER_EXHAUSTED_NOTICE,
  OLDER_INCOMPLETE_NOTICE,
  OLDER_LIMIT_NOTICE,
  OLDER_TIMEOUT_MS,
  TEARDOWN_GRACE_MS,
  appendJournalRecords,
  initialConversationViewState,
  liveTurnAfterRecords,
  liveTurnFromReady,
  liveTurnWithHold,
  liveTurnWithTool,
  olderPageJoins,
  olderRangeIsComplete,
  olderWouldExceedRetainedLimit,
  prependOlderRecords,
  trimRetainedRecords,
  type ConversationViewState,
} from "@stella/contracts/conversation-store-reducer";
import { MAX_CLIENT_RECORDS } from "@stella/contracts/conversation-protocol";
import { MAX_CLOUD_CONVERSATION_CACHE_RECORDS } from "@stella/contracts/cloud-conversation-cache";
import {
  ConversationSocket,
  type ConversationSocketCursor,
  type ConversationSocketEvent,
} from "./conversation-socket";
import {
  pendingPrompts,
  remotePendingPrompts,
  REMOTE_OUTBOX_AUTHORITY,
  type CloudConversationOutboxAuthority,
} from "./conversation-outbox";
import { remoteConversations } from "@stella/contracts/remote-conversations";
import type { CloudConversationCacheAuthority } from "@stella/contracts/cloud-conversation-cache";
import {
  cloudConversationCacheClient,
  type CloudConversationCachePrefetch,
  type RenderableCloudConversationCacheSnapshot,
} from "./cloud-conversation-cache-client";
import { historyContextStart, lastConversationIndex } from "./history-context";
import { ConversationCachePersister } from "./conversation-cache-persister";
import {
  cloudReadinessNow,
  reportCloudReadiness,
} from "./cloud-readiness-timing";
import { translateNow } from "@/shared/i18n";

export type ConversationState = ConversationViewState & {
  recordsSource?: "none" | "cached-stale" | "canonical";
  catchingUp?: boolean;
  /** Opened with nothing held: the head its first window runs to, until every record up to it is here. */
  openingToSeq?: number | null;
};

const initialState = (conversationId: string): ConversationState => ({
  ...initialConversationViewState(conversationId),
  recordsSource: "none",
});

const OLDER_CONTINUE_RETRY_MS = 3_500;
const CATCH_UP_HOLD_MS = 1_500;
/** A first window that keeps coming in pieces stays behind the loader this long at most. */
const OPENING_HOLD_MAX_MS = 5_000;
const OLDER_CONTINUE_RETRIES = 20;

class ConversationStore {
  readonly conversationId: string;
  readonly accountScope: string;
  readonly ownerGeneration: string;
  readonly authority: CloudConversationOutboxAuthority;
  private state: ConversationState;
  private readonly listeners = new Set<() => void>();
  private socket: ConversationSocket | null = null;
  private subscribers = 0;
  private baseUrl: string | null = null;
  private olderTimer: ReturnType<typeof setTimeout> | null = null;
  private olderPartial: {
    nextSeq: number;
    toSeq: number;
    records: JournalRecord[];
  } | null = null;
  private olderRetryTimer: ReturnType<typeof setTimeout> | null = null;
  private teardownTimer: ReturnType<typeof setTimeout> | null = null;
  private catchUpSeq: number | null = null;
  private openingHoldUntil = 0;
  private liveAsOfSeq = -1;
  private catchUpTimer: ReturnType<typeof setTimeout> | null = null;
  private authorityRetired = false;
  private paused = false;
  /** While paused: a cached window may still catch up over the socket (nothing is sent meanwhile). */
  private readAhead = false;
  private cacheHydrationStarted = false;
  private cacheHydrated = false;
  private cacheContainsUnverifiedRecords = false;
  private prefetch: CloudConversationCachePrefetch | null = null;
  private shownPrefetch: RenderableCloudConversationCacheSnapshot | null = null;
  private readBackHolds = 0;
  private readBackKeepFromSeq: number | null = null;
  private deferredKeepFromSeq: number | null = null;
  private readonly cache: ConversationCachePersister;
  private readonly remote: boolean;

  constructor(
    conversationId: string,
    accountScope: string,
    ownerGeneration: string,
  ) {
    this.conversationId = conversationId;
    this.accountScope = accountScope;
    this.ownerGeneration = ownerGeneration;
    this.authority = Object.freeze({ accountScope, ownerGeneration });
    this.remote = accountScope === REMOTE_OUTBOX_AUTHORITY.accountScope;
    if (this.remote) {
      this.cacheHydrationStarted = true;
      this.cacheHydrated = true;
    }
    this.state = initialState(conversationId);
    this.cache = new ConversationCachePersister({
      authority: this.cacheAuthority,
      isCurrent: () => this.isCurrentCacheAuthority(),
      snapshot: () => {
        const { recordsSource, epoch, headSeq, floorSeq, title, records } = this.state;
        if (recordsSource !== "canonical" || epoch === null || (records.at(-1)?.seq ?? -1) !== headSeq) return null;
        if (records.length <= MAX_CLOUD_CONVERSATION_CACHE_RECORDS) return { epoch, headSeq, floorSeq, title, records };
        // Keep the last screen when a suffix of silent work alone would evict it.
        // Checkpoint at a real cursor; never splice across a hole.
        const last = lastConversationIndex(records);
        const context = historyContextStart(records);
        const end = last >= context && last - context < MAX_CLOUD_CONVERSATION_CACHE_RECORDS
          ? Math.min(records.length, context + MAX_CLOUD_CONVERSATION_CACHE_RECORDS)
          : records.length;
        return { epoch, headSeq: records[end - 1]!.seq, floorSeq, title,
          records: records.slice(Math.max(0, end - MAX_CLOUD_CONVERSATION_CACHE_RECORDS), end) };
      },
    });
    if (!this.remote) this.takePrefetch();
  }

  private takePrefetch(): void {
    const prefetch = cloudConversationCacheClient.takePrefetch(this.cacheAuthority);
    if (!prefetch) return;
    this.prefetch = prefetch;
    if (prefetch.settled) {
      this.showPrefetch(prefetch, false);
      return;
    }
    void prefetch.promise.then(() => {
      if (this.prefetch === prefetch) this.showPrefetch(prefetch, true);
    });
  }

  private showPrefetch(
    prefetch: CloudConversationCachePrefetch,
    emit: boolean,
  ): void {
    const cached = prefetch.snapshot;
    if (
      !cached ||
      !prefetch.valid ||
      this.authorityRetired ||
      this.cacheHydrated ||
      this.state.recordsSource !== "none" ||
      this.state.epoch !== null ||
      cached.records.length === 0
    ) {
      return;
    }
    this.shownPrefetch = cached;
    this.cacheContainsUnverifiedRecords = true;
    this.state = {
      ...this.state,
      title: cached.title,
      epoch: cached.epoch,
      headSeq: cached.headSeq,
      floorSeq: cached.floorSeq,
      records: cached.records,
      recordsSource: "cached-stale",
      hasOlder: (cached.records[0]?.seq ?? cached.floorSeq) > cached.floorSeq,
      loadingOlder: false,
      olderNotice: null,
      live: null,
    };
    if (emit) this.emit();
  }

  private readCache(): Promise<RenderableCloudConversationCacheSnapshot | null> {
    const prefetch = this.prefetch;
    this.prefetch = null;
    return prefetch
      ? cloudConversationCacheClient.readPrefetched(this.cacheAuthority, prefetch)
      : this.cache.read();
  }

  private dropPrefetch(): void {
    this.prefetch?.release();
    this.prefetch = null;
    this.shownPrefetch = null;
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    this.subscribers += 1;
    if (this.teardownTimer) {
      clearTimeout(this.teardownTimer);
      this.teardownTimer = null;
    }
    this.ensureSocket();
    return () => {
      this.listeners.delete(listener);
      this.subscribers -= 1;
      if (this.subscribers > 0) return;
      if (this.teardownTimer) clearTimeout(this.teardownTimer);
      this.teardownTimer = setTimeout(() => {
        this.teardownTimer = null;
        if (this.subscribers <= 0) this.teardown();
      }, TEARDOWN_GRACE_MS);
    };
  };

  getSnapshot = (): ConversationState => this.state;

  activateCache(): void {
    if (this.authorityRetired || this.cacheHydrationStarted) return;
    this.cacheHydrationStarted = true;
    const cacheReadStartedAt = cloudReadinessNow();
    const generation = this.cache.generation;
    void this.readCache()
      .then((cached) => {
        if (this.authorityRetired || generation !== this.cache.generation) {
          return;
        }
        this.cacheHydrated = true;
        this.cache.observe(cached);
        reportCloudReadiness("cloud.cache-read", {
          startedAt: cacheReadStartedAt,
          outcome: cached ? "hit" : "miss",
        });
        const shown = this.shownPrefetch;
        this.shownPrefetch = null;
        const showingPrefetch =
          shown !== null &&
          this.state.recordsSource === "cached-stale" &&
          this.state.records === shown.records;
        if (showingPrefetch) {
          if (cached === shown) return;
          this.cacheContainsUnverifiedRecords = false;
          this.state = initialState(this.conversationId);
          if (!cached) {
            this.emit();
            return;
          }
        }
        if (this.state.recordsSource === "canonical") {
          const incompatible =
            cached !== null &&
            (this.state.epoch === null ||
              cached.epoch !== this.state.epoch ||
              cached.headSeq > this.state.headSeq ||
              (cached.records[0]?.seq ?? cached.floorSeq) <
                this.state.floorSeq);
          if (incompatible) this.purgeCache();
          else this.scheduleCacheWrite();
          return;
        }
        if (!cached) return;
        if (this.state.epoch !== null) {
          const firstCachedSeq = cached.records[0]?.seq ?? cached.floorSeq;
          const compatibleWithReady =
            cached.epoch === this.state.epoch &&
            cached.headSeq <= this.state.headSeq &&
            firstCachedSeq >= this.state.floorSeq;
          if (!compatibleWithReady) {
            this.purgeCache();
            return;
          }
          if (cached.records.length) {
            this.cacheContainsUnverifiedRecords = true;
            this.patch({
              records: cached.records,
              recordsSource: "cached-stale",
              hasOlder: firstCachedSeq > this.state.floorSeq,
              loadingOlder: false,
              olderNotice: null,
            });
          }
          return;
        }
        this.cacheContainsUnverifiedRecords = cached.records.length > 0;
        this.patch({
          title: cached.title,
          epoch: cached.epoch,
          headSeq: cached.headSeq,
          floorSeq: cached.floorSeq,
          records: cached.records,
          recordsSource: "cached-stale",
          hasOlder:
            (cached.records[0]?.seq ?? cached.floorSeq) > cached.floorSeq,
          loadingOlder: false,
          olderNotice: null,
          live: null,
        });
      })
      .catch(() => {
        reportCloudReadiness("cloud.cache-read", {
          startedAt: cacheReadStartedAt,
          outcome: "unavailable",
        });
      })
      .finally(() => {
        if (generation === this.cache.generation) {
          this.cacheHydrated = true;
          this.ensureSocket();
        }
      });
  }

  setConfig(baseUrl: string | null, resolved: boolean): void {
    if (this.authorityRetired || this.remote) return;
    const next = baseUrl?.replace(/\/+$/, "") || null;
    if (next !== this.baseUrl) {
      const replacedAuthority = this.baseUrl !== null;
      this.baseUrl = next;
      if (this.socket) {
        this.socket.stop();
        this.socket = null;
      }
      if (replacedAuthority) {
        this.purgeCache();
        this.state = initialState(this.conversationId);
        this.emit();
      }
      this.ensureSocket();
    }
    if (!next && resolved && this.state.status !== "blocked") {
      this.purgeCache();
      this.patch({
        status: "blocked",
        statusMessage: translateNow("cloudPlacement.errors.liveUnavailable"),
        statusRetryable: false,
        records: EMPTY_RECORDS,
        recordsSource: "none",
        epoch: null,
        headSeq: -1,
        live: null,
        hasOlder: false,
      });
    }
  }

  /**
   * `readAhead`: paused only for sending (the owner or the chat's selection not yet confirmed live,
   * with a live session), a chat cached on this device opens its socket at once and catches up from
   * its cached tail, in parallel with those checks instead of after them.
   */
  setPaused(paused: boolean, readAhead = false): void {
    if (this.paused === paused && this.readAhead === readAhead) return;
    this.paused = paused;
    this.readAhead = readAhead;
    if (paused && !readAhead) {
      this.socket?.stop();
      this.socket = null;
      return;
    }
    this.ensureSocket();
  }

  get idle(): boolean {
    return this.subscribers <= 0;
  }

  retry(): void {
    this.socket?.retryNow();
  }

  retireAuthority(): void {
    this.authorityRetired = true;
    this.dropPrefetch();
    this.socket?.stop();
    this.socket = null;
    this.baseUrl = null;
    if (this.olderTimer) clearTimeout(this.olderTimer);
    this.olderTimer = null;
    this.dropOlderPartial();
    this.cache.retire();
    this.endCatchUp();
    this.state = initialState(this.conversationId);
    this.emit();
  }

  cancelTurn(turnId: string): boolean {
    return this.socket?.cancelTurn(turnId) ?? false;
  }

  /** `awayMs`: how long the app was hidden before coming back (0 for a network change). */
  wake(awayMs = 0): void {
    this.socket?.wake({ awayMs });
  }

  loadOlder(): boolean {
    if (
      this.cacheContainsUnverifiedRecords ||
      this.state.loadingOlder ||
      !this.state.hasOlder
    ) {
      return false;
    }
    const oldest = this.state.records[0]?.seq;
    if (oldest === undefined || oldest <= this.state.floorSeq) {
      this.patch({ hasOlder: false });
      return false;
    }
    if (olderWouldExceedRetainedLimit(this.state.records, MAX_READ_BACK_RECORDS)) {
      this.patch({ hasOlder: false, olderNotice: OLDER_LIMIT_NOTICE });
      return false;
    }
    this.dropOlderPartial();
    if (!this.socket?.requestOlder(oldest)) return false;
    this.patch({ loadingOlder: true, olderNotice: null });
    this.armOlderTimer();
    return true;
  }

  holdReadBack(): () => void {
    if (this.readBackHolds === 0) {
      this.readBackKeepFromSeq = this.state.records[0]?.seq ?? null;
    }
    this.readBackHolds += 1;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.readBackHolds -= 1;
      if (this.readBackHolds > 0) return;
      const keepFromSeq = this.readBackKeepFromSeq;
      this.readBackKeepFromSeq = null;
      this.releaseReadBack(keepFromSeq);
    };
  }

  releaseReadBack(keepFromSeq?: number | null): void {
    if (keepFromSeq !== undefined && keepFromSeq !== null) {
      this.deferredKeepFromSeq =
        this.deferredKeepFromSeq === null ? keepFromSeq : Math.min(this.deferredKeepFromSeq, keepFromSeq);
    }
    if (this.readBackHolds > 0 || this.state.loadingOlder || this.olderPartial) {
      return;
    }
    const keep = this.deferredKeepFromSeq;
    this.deferredKeepFromSeq = null;
    const records = this.state.records;
    const context = records.length > MAX_CLIENT_RECORDS ? records[historyContextStart(records)]?.seq : undefined;
    const trimmed = trimRetainedRecords(this.state, context === undefined ? keep : Math.min(keep ?? context, context));
    if (!trimmed) {
      if (this.state.olderNotice === OLDER_LIMIT_NOTICE && !olderWouldExceedRetainedLimit(records, MAX_READ_BACK_RECORDS)) {
        this.patch({ hasOlder: true, olderNotice: null });
      }
      return;
    }
    this.patch({ ...trimmed, olderNotice: null });
  }

  /**
   * Lets go of every record before `fromSeq`, as if it had never been read back: the chat holds
   * what a fresh open plus its later pages would, says it has older history, and pages it in again
   * as the reader scrolls up. The cache follows. Refused while anything reads or fetches history,
   * or the window can't be paged back right now.
   */
  releaseBefore(fromSeq: number): boolean {
    if (
      this.readBackHolds > 0 ||
      this.state.loadingOlder ||
      this.olderPartial ||
      this.cacheContainsUnverifiedRecords ||
      this.state.status !== "live" ||
      this.state.recordsSource !== "canonical"
    ) {
      return false;
    }
    const start = this.state.records.findIndex((record) => record.seq >= fromSeq);
    if (start <= 0) return false;
    this.patch({
      records: this.state.records.slice(start),
      hasOlder: true,
      olderNotice: null,
    });
    this.scheduleCacheWrite();
    return true;
  }

  private armOlderTimer(): void {
    if (this.olderTimer) clearTimeout(this.olderTimer);
    this.olderTimer = setTimeout(() => {
      this.olderTimer = null;
      this.dropOlderPartial();
      if (this.state.loadingOlder) this.patch({ loadingOlder: false });
    }, OLDER_TIMEOUT_MS);
  }

  private dropOlderPartial(): void {
    this.olderPartial = null;
    if (this.olderRetryTimer) clearTimeout(this.olderRetryTimer);
    this.olderRetryTimer = null;
  }

  private requestOlderRemainder(attempt: number): void {
    const partial = this.olderPartial;
    if (!partial) return;
    this.armOlderTimer();
    if (this.socket?.requestOlderRange(partial.nextSeq, partial.toSeq)) return;
    if (this.socket && attempt < OLDER_CONTINUE_RETRIES) {
      this.olderRetryTimer = setTimeout(() => {
        this.olderRetryTimer = null;
        this.requestOlderRemainder(attempt + 1);
      }, OLDER_CONTINUE_RETRY_MS);
      return;
    }
    if (this.olderTimer) clearTimeout(this.olderTimer);
    this.olderTimer = null;
    this.dropOlderPartial();
    this.patch({
      hasOlder: true,
      loadingOlder: false,
      olderNotice: OLDER_INCOMPLETE_NOTICE,
    });
  }

  private ensureSocket(): void {
    if (
      this.authorityRetired ||
      (this.paused && !(this.readAhead && this.holdsCachedWindow())) ||
      this.socket ||
      this.subscribers <= 0 ||
      (!this.baseUrl && !this.remote) ||
      !this.cacheHydrated
    ) {
      return;
    }
    const channel = this.remote
      ? remoteConversations()?.channel(this.conversationId)
      : undefined;
    if (this.remote && !channel) return;
    const held = this.state.records;
    const heldFirst = held[0]?.seq;
    const heldTail = held.at(-1)?.seq;
    const initialCursor: ConversationSocketCursor | undefined =
      this.state.recordsSource === "cached-stale" &&
      this.state.epoch !== null &&
      heldFirst !== undefined &&
      heldTail !== undefined &&
      heldTail - heldFirst + 1 === held.length &&
      heldFirst >= this.state.floorSeq
        ? {
            epoch: this.state.epoch,
            lastSeq: heldTail,
            headSeq: heldTail,
            floorSeq: this.state.floorSeq,
            windowStartSeq: heldFirst,
          }
        : undefined;
    this.socket = new ConversationSocket({
      conversationId: this.conversationId,
      baseUrl: this.baseUrl ?? "",
      getToken: (options) =>
        channel ? Promise.resolve(null) : getAuthToken(options ?? {}),
      ...(channel ? { channel } : {}),
      onEvent: (event) => this.onEvent(event),
      ...(initialCursor ? { initialCursor } : {}),
    });
    this.socket.start();
  }

  evict(): void {
    this.dropPrefetch();
    if (this.teardownTimer) {
      clearTimeout(this.teardownTimer);
      this.teardownTimer = null;
    }
    if (this.subscribers <= 0) this.teardown();
  }

  private teardown(): void {
    this.socket?.stop();
    this.socket = null;
    if (this.olderTimer) clearTimeout(this.olderTimer);
    this.olderTimer = null;
    this.dropOlderPartial();
    this.endCatchUp();
    this.patch({
      status: "idle",
      catchingUp: false,
      live: null,
      loadingOlder: false,
      recordsSource:
        this.state.recordsSource === "none" ? "none" : "cached-stale",
    });
    this.releaseReadBack();
  }

  /** A window read from this device's cache for this authority, not yet checked against the server. */
  private holdsCachedWindow(): boolean {
    return this.state.recordsSource === "cached-stale" && this.state.epoch !== null && this.state.records.length > 0;
  }

  private emit(): void {
    for (const listener of this.listeners) listener();
  }

  private patch(next: Partial<ConversationState>): void {
    this.state = { ...this.state, ...next };
    this.emit();
  }

  private holdCatchUp(ms: number): void {
    if (this.catchUpTimer) clearTimeout(this.catchUpTimer);
    this.catchUpTimer = setTimeout(() => {
      this.catchUpTimer = null;
      if (this.catchUpSeq === null) return;
      this.catchUpSeq = null;
      this.patch({ catchingUp: false });
    }, ms);
  }

  private endCatchUp(): void {
    this.catchUpSeq = null;
    if (this.catchUpTimer) clearTimeout(this.catchUpTimer);
    this.catchUpTimer = null;
  }

  private onEvent(event: ConversationSocketEvent): void {
    if (this.authorityRetired) return;
    switch (event.type) {
      case "status": {
        const message = event.message ?? null;
        if (
          this.state.status === event.status &&
          this.state.statusMessage === message &&
          this.state.statusRetryable === event.retryable
        ) {
          return;
        }
        const terminal = event.status === "blocked" && !event.retryable;
        if (terminal) this.purgeCache();
        if (terminal) this.endCatchUp();
        this.patch({
          status: event.status,
          statusMessage: message,
          statusRetryable: event.retryable,
          ...(terminal
            ? {
                records: EMPTY_RECORDS,
                catchingUp: false,
                openingToSeq: null,
                recordsSource: "none" as const,
                epoch: null,
                headSeq: -1,
                live: null,
                hasOlder: false,
              }
            : event.status === "live"
              ? {}
              : this.state.recordsSource === "none"
                ? { recordsSource: "none" as const }
                : { recordsSource: "cached-stale" as const }),
        });
        return;
      }
      case "ready": {
        const epochChanged =
          this.state.epoch !== null && this.state.epoch !== event.ready.epoch;
        const cachedOutsideCanonicalWindow =
          this.state.recordsSource === "cached-stale" &&
          (this.state.headSeq > event.ready.headSeq ||
            (this.state.records[0]?.seq ?? event.ready.floorSeq) <
              event.ready.floorSeq);
        const dropCached = epochChanged || cachedOutsideCanonicalWindow;
        const records = dropCached ? EMPTY_RECORDS : this.state.records;
        if (dropCached) this.purgeCache();
        const oldest = records[0]?.seq ?? event.ready.windowStartSeq;
        this.cacheContainsUnverifiedRecords = false;
        this.endCatchUp();
        const catchingUp = (records.at(-1)?.seq ?? -1) < event.ready.headSeq;
        if (catchingUp) {
          this.catchUpSeq = event.ready.headSeq;
          this.openingHoldUntil = performance.now() + OPENING_HOLD_MAX_MS;
          this.holdCatchUp(CATCH_UP_HOLD_MS);
        }
        this.patch({
          catchingUp,
          openingToSeq: catchingUp && (records.length === 0 || (!dropCached && (this.state.openingToSeq ?? null) !== null))
            ? event.ready.headSeq
            : null,
          title: event.ready.title,
          epoch: event.ready.epoch,
          headSeq: event.ready.headSeq,
          floorSeq: event.ready.floorSeq,
          recordsSource: "canonical",
          hasOlder: oldest > event.ready.floorSeq,
          ...(dropCached
            ? {
                records,
                loadingOlder: false,
                olderNotice: null,
              }
            : {}),
          live: liveTurnFromReady(event.ready.live),
        });
        this.liveAsOfSeq = event.ready.headSeq;
        this.scheduleCacheWrite();
        conversationBrainChanged(this.conversationId);
        conversationJournalAdvanced(this.conversationId);
        return;
      }
      case "brain":
        conversationBrainChanged(this.conversationId);
        return;
      case "records":
        // Caught-up records land settled, without the entrance a live message plays.
        if (event.catchUp) noteCaughtUpRecords(this.conversationId, event.records);
        this.appendRecords(event.records);
        conversationJournalAdvanced(this.conversationId);
        return;
      case "older":
        this.prependRecords(event.records, {
          complete: event.complete,
          fromSeq: event.fromSeq,
          toSeq: event.toSeq,
        });
        return;
      case "reset":
        this.liveAsOfSeq = -1;
        this.dropOlderPartial();
        this.endCatchUp();
        if (event.reason === "window" && this.state.epoch !== null && this.state.records.length > 0) {
          // Same history, only no longer joined to the server's window: what is on screen stays
          // until that window lands and replaces it in one commit (records that don't join the
          // ones held start over, `appendJournalRecords`), and the device keeps its copy until
          // then. Clearing here showed an empty chat in between, and for good when the window
          // that came had no visible message.
          this.patch({
            catchingUp: false,
            recordsSource: "cached-stale",
            live: null,
            hasOlder: true,
            loadingOlder: false,
            olderNotice: null,
          });
          return;
        }
        this.purgeCache();
        this.patch({
          catchingUp: false,
          openingToSeq: null,
          records: EMPTY_RECORDS,
          recordsSource: "none",
          live: null,
          epoch: null,
          headSeq: -1,
          hasOlder: false,
          loadingOlder: false,
          olderNotice: null,
        });
        return;
      case "gap":
        this.patch({ hasOlder: true });
        return;
      case "tool":
        this.patch({ live: liveTurnWithTool(this.state.live, event) });
        return;
      case "hold":
        this.patch({ live: liveTurnWithHold(this.state.live, event) });
        return;
    }
  }

  private appendRecords(incoming: readonly JournalRecord[]): void {
    // A raw count is not a safe cut. Apply the same context floor as releaseReadBack
    // after a burst, when the new messages (if any) can contribute to it.
    const autoTrim = (this.state.records.length <= MAX_CLIENT_RECORDS ||
      this.state.records.length + incoming.length > MAX_READ_BACK_RECORDS) &&
      !this.readBackHolds && !this.state.loadingOlder && !this.olderPartial;
    const appended = appendJournalRecords(this.state, incoming, {
      replaceRetained: this.cacheContainsUnverifiedRecords,
      overflow: Number.POSITIVE_INFINITY,
    });
    if (!appended) return;
    if (autoTrim && appended.records.length > MAX_CLIENT_RECORDS) {
      const start = Math.max(appended.records.length - MAX_READ_BACK_RECORDS,
        Math.min(appended.records.length - MAX_CLIENT_RECORDS, historyContextStart(appended.records)));
      if (start > 0) {
        appended.records = appended.records.slice(start);
        appended.hasOlder = true;
      }
    }
    for (const record of appended.fresh) {
      (this.remote ? remotePendingPrompts : pendingPrompts).resolve(
        this.authority,
        record,
      );
    }
    this.cacheContainsUnverifiedRecords = false;
    const next: Partial<ConversationState> = {
      records: appended.records,
      recordsSource: "canonical",
      hasOlder: appended.hasOlder,
      live: liveTurnAfterRecords(this.state.live, appended.fresh, this.liveAsOfSeq),
      headSeq: appended.headSeq,
    };
    const openingToSeq = this.state.openingToSeq ?? null;
    if (openingToSeq !== null && (appended.records.at(-1)?.seq ?? -1) >= openingToSeq) next.openingToSeq = null;
    if (this.catchUpSeq !== null && (appended.records.at(-1)?.seq ?? -1) < this.catchUpSeq) {
      this.state = { ...this.state, ...next };
      const left = this.openingHoldUntil - performance.now();
      if (openingToSeq !== null && left > 0) this.holdCatchUp(Math.min(CATCH_UP_HOLD_MS, left));
    } else {
      if (this.catchUpSeq !== null) this.endCatchUp();
      this.patch({ ...next, catchingUp: false });
    }
    this.scheduleCacheWrite();
  }

  private prependRecords(
    incoming: readonly JournalRecord[],
    range?: { complete?: boolean; fromSeq?: number; toSeq?: number },
  ): void {
    const partial = this.olderPartial;
    const continuesPartial =
      partial !== null &&
      range?.fromSeq === partial.nextSeq &&
      range.toSeq === partial.toSeq;
    if (partial !== null && !continuesPartial) return;
    if (this.olderTimer) clearTimeout(this.olderTimer);
    this.olderTimer = null;
    if (this.cacheContainsUnverifiedRecords || !olderPageJoins(this.state, range)) {
      this.dropOlderPartial();
      this.patch({ loadingOlder: false });
      return;
    }
    if (continuesPartial) this.dropOlderPartial();
    const fromSeq = range?.fromSeq;
    const toSeq = range?.toSeq;
    const lastSeq = incoming.at(-1)?.seq;
    if (
      range?.complete === false &&
      fromSeq !== undefined &&
      toSeq !== undefined &&
      incoming.every((record, index) => record.seq === fromSeq + index) &&
      lastSeq !== undefined &&
      lastSeq < toSeq
    ) {
      this.dropOlderPartial();
      this.olderPartial = {
        nextSeq: lastSeq + 1,
        toSeq,
        records: (continuesPartial ? partial.records : []).concat(incoming),
      };
      this.requestOlderRemainder(0);
      return;
    }
    if (!olderRangeIsComplete(incoming, range)) {
      this.patch({
        hasOlder: true,
        loadingOlder: false,
        olderNotice: OLDER_INCOMPLETE_NOTICE,
      });
      return;
    }
    const prepended = prependOlderRecords(
      this.state,
      continuesPartial ? partial.records.concat(incoming) : incoming,
    );
    if (prepended.kind === "stale") {
      this.patch({ loadingOlder: false });
      return;
    }
    if (prepended.kind === "exhausted") {
      this.patch({
        hasOlder: false,
        loadingOlder: false,
        olderNotice: OLDER_EXHAUSTED_NOTICE,
      });
      return;
    }
    this.patch({
      records: prepended.records,
      recordsSource: "canonical",
      hasOlder: prepended.hasOlder,
      loadingOlder: false,
      olderNotice: null,
    });
    this.scheduleCacheWrite();
  }

  private get cacheAuthority(): CloudConversationCacheAuthority {
    return {
      accountScope: this.accountScope,
      ownerGeneration: this.ownerGeneration,
      conversationId: this.conversationId,
    };
  }

  private isCurrentCacheAuthority(): boolean {
    return (
      !this.authorityRetired &&
      activeOwnerGenerationByAccount.get(this.accountScope) ===
        this.ownerGeneration
    );
  }

  private scheduleCacheWrite(): void {
    if (
      this.remote ||
      !this.cacheHydrated ||
      !this.isCurrentCacheAuthority() ||
      this.state.recordsSource !== "canonical"
    ) {
      return;
    }
    this.cache.schedule();
  }

  private purgeCache(): void {
    if (!this.remote) this.cache.purge();
    this.cacheContainsUnverifiedRecords = false;
    this.cacheHydrated = true;
  }
}

const stores = new Map<string, ConversationStore>();
const activeOwnerGenerationByAccount = new Map<string, string>();
const UNRESOLVED_OWNER_GENERATION = "__unresolved_owner_generation__";

export const conversationStore = (
  conversationId: string,
  accountScope: string,
  ownerGeneration = activeOwnerGenerationByAccount.get(accountScope) ??
    UNRESOLVED_OWNER_GENERATION,
): ConversationStore => {
  const storeKey = `${accountScope}\u0000${ownerGeneration}\u0000${conversationId}`;
  const existing = stores.get(storeKey);
  if (existing) {
    stores.delete(storeKey);
    stores.set(storeKey, existing);
    if (activeOwnerGenerationByAccount.get(accountScope) === ownerGeneration) {
      existing.activateCache();
    }
    return existing;
  }
  const created = new ConversationStore(
    conversationId,
    accountScope,
    ownerGeneration,
  );
  stores.set(storeKey, created);
  if (activeOwnerGenerationByAccount.get(accountScope) === ownerGeneration) {
    created.activateCache();
  }
  if (stores.size > MAX_RETAINED_STORES) {
    for (const [id, store] of stores) {
      if (stores.size <= MAX_RETAINED_STORES) break;
      if (id !== storeKey && store.idle) {
        stores.delete(id);
        store.evict();
      }
    }
  }
  return created;
};

export const retireCloudConversationClientAuthority = (
  accountScope: string,
): void => {
  for (const [key, store] of stores) {
    if (
      store.accountScope === accountScope ||
      store.accountScope === REMOTE_OUTBOX_AUTHORITY.accountScope
    ) {
      continue;
    }
    store.retireAuthority();
    stores.delete(key);
  }
  for (const scope of activeOwnerGenerationByAccount.keys()) {
    if (scope !== accountScope) activeOwnerGenerationByAccount.delete(scope);
  }
  if (accountScope === "signed-out") return;
  pendingPrompts.retainAccountScope(accountScope);
  void cloudConversationCacheClient.retainAccount(accountScope);
};

export const activateCloudConversationClientAuthority = (
  authority: CloudConversationOutboxAuthority,
): boolean => {
  activeOwnerGenerationByAccount.set(
    authority.accountScope,
    authority.ownerGeneration,
  );
  for (const [key, store] of stores) {
    if (
      (store.accountScope === authority.accountScope &&
        store.ownerGeneration === authority.ownerGeneration) ||
      store.accountScope === REMOTE_OUTBOX_AUTHORITY.accountScope
    ) {
      continue;
    }
    store.retireAuthority();
    stores.delete(key);
  }
  void cloudConversationCacheClient.activateAuthority(authority).then(() => {
    if (
      activeOwnerGenerationByAccount.get(authority.accountScope) !==
      authority.ownerGeneration
    ) {
      return;
    }
    for (const store of stores.values()) {
      if (
        store.accountScope === authority.accountScope &&
        store.ownerGeneration === authority.ownerGeneration
      ) {
        store.activateCache();
      }
    }
  });
  return pendingPrompts.activateAuthority(authority);
};

export type { ConversationStore };
