import { DepthRecovery } from "./depth-recovery.js";
import { ArrivingChats } from "../next-message.js";
import { storageKeks } from "../secret-rotation.js";
import type { DevicesResponse } from "@stella/contracts/turn-plane/placement";
import { DurableObject } from "cloudflare:workers";
import type {
  TurnExecution,
  TurnRetryCancellation,
} from "../turn-cancellation.js";
import { LocalOwnerModelGrants } from "../local-owner-model-grants.js";
import { verifyUserToken } from "../auth-jwt.js";
import type { OwnerModelGrant } from "../owner-model-grants.js";
import type { OwnerEvent } from "@stella/contracts/turn-plane/owner-events";
import "../conversation-hub.js";
import {
  BACKFILL_BATCH_RECORDS,
  CLOSE_DELETED,
  type ConversationHub,
  type ConversationOwnerRecord,
  createConversationHub,
  INITIAL_WINDOW_RECORDS,
  type JournalHead,
  type JournalRange,
  type JournalReader,
  type JournalRecord,
  type LiveTurnSnapshot,
} from "../conversation-types.js";
import { Journal } from "../journal.js";
import { ConversationArchive } from "../archive.js";
import { ConversationImages } from "../conversation-images.js";
import { ConversationIndex } from "../index-flush.js";
import { ExactTurnCancellationLedger } from "../execution-placement-turn-cancellation.js";
import type {
  Env,
  ChatTurnRequest,
  OwnerFencedTurn,
  LocalTurnLease,
  AgentsView,
  CloudTurnPhase,
  OwedTerminal,
} from "./types.js";
import type { TurnPhase } from "../conversation-types.js";
import {
  AGENT_RUNTIME_KEY,
  AGENTS_VIEW_KEY,
  CHAT_TURN_PHASE_KEY,
  CHAT_WATCHDOG_MS,
  LEGACY_CHAT_TURN_PHASE_KEYS,
  LOCAL_TURN_LEASE_KEY,
  JOURNAL_CHECKPOINT_KEY,
} from "./constants.js";
import {
  listedAgents,
  errorMessage,
  log,
  terminalNotice,
} from "./support.js";
import { dropOldKeptQuotes, keptQuotesUntil } from "./erased-quotes-store.js";
import type { OrchestratorOwner } from "./owner.js";
import { SlackRelay } from "../slack/relay.js";
import { ownerGateStub } from "../rpc-release.js";

// The search vocabulary backfill works in short slices this far apart, so turns are never held up for long.
const SEARCH_VOCAB_PAUSE_MS = 250;

export abstract class OrchestratorSessionCore extends DurableObject<Env> {
  protected readonly depthRecovery = new DepthRecovery(() => this.armAlarmNoLaterThan(Date.now() + 1));
  protected firstChatInIsolate = true;
  protected gatewayPreparedInInstance = false;
  protected readonly isolateId = crypto.randomUUID();
  protected readerReady?: Promise<void>;
  protected readonly localOwnerModelGrants = new LocalOwnerModelGrants(
    this.isolateId,
  );
  protected readonly admittedOwnerModelGrants = new Map<
    string,
    OwnerModelGrant
  >();
  protected wakeTiming?: {
    bootstrapMs: number;
    restoreMs: number;
    totalMs: number;
  };
  protected queue: Promise<unknown> = Promise.resolve();
  protected readonly waitingUserTurns = new Set<string>();
  protected readonly arrivingUserChats = new ArrivingChats();
  protected readonly turnExecutions = new Map<
    string,
    TurnExecution<Response>
  >();
  protected readonly ownerFencedAppends = new Map<
    string,
    { lease: OwnerFencedTurn; settled: Promise<void> }
  >();

  protected readonly journal: Journal;
  protected readonly archive: ConversationArchive;
  protected readonly images: ConversationImages;
  protected readonly index: ConversationIndex;
  protected readonly hub: ConversationHub;
  protected readonly exactTurnCancellations: ExactTurnCancellationLedger;

  protected background: Promise<unknown> = Promise.resolve();

  protected live: LiveTurnSnapshot | null = null;

  protected current: {
    turnId: string;
    execution: TurnExecution<Response> | undefined;
    offerModelSwitch?: boolean;
  } | null = null;
  protected finalizedTurnId: string | null = null;

  protected sealed = false;

  protected turnAdmissionTail: Promise<void> = Promise.resolve();
  protected eventSeqTail: Promise<unknown> = Promise.resolve();
  protected ownerGeneration?: string;

  protected currentTurnCancellation?: TurnRetryCancellation;
  protected currentPiRun?: {
    abort(): void;
    makesRoom: boolean;
  };
  protected piRuntime?: Promise<
    import("../pi-runtime.js").PiConversationRuntime
  >;
  protected piClientsAttaching = false;

  protected readonly cloudHomePreparations = new Map<
    string,
    {
      home: ReturnType<OrchestratorOwner["prepareCloudHomeContext"]>;
      destinations: Promise<DevicesResponse | null>;
    }
  >();

  protected agentsReconciledAt = 0;

  protected agentsViewStored = false;
  protected agentsView: AgentsView | null = null;
  protected agentsRefresh: Promise<void> | null = null;
  protected agentsRefreshAgain = false;
  protected agentsRefreshedAt = 0;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.exactTurnCancellations = new ExactTurnCancellationLedger(
      ctx.storage,
      async (turnId) => (await ctx.storage.get(`queued:${turnId}`)) !== undefined,
    );
    this.journal = new Journal(
      ctx,
      log,
      storageKeks(env),
    );
    this.images = new ConversationImages({
      env,
      scope: () => {
        const meta = this.journal.meta();
        return meta.owner_id && meta.conversation_id
          ? { ownerId: meta.owner_id, conversationId: meta.conversation_id }
          : null;
      },
      log: (event, fields) => log("info", event, fields),
    });
    this.archive = new ConversationArchive(
      env.CONVERSATION_ARCHIVE,
      this.journal,
      log,
      async () => {
        const stored = await ctx.storage.get<{ throughSeq?: unknown; epoch?: unknown }>(
          JOURNAL_CHECKPOINT_KEY,
        );
        return stored &&
          stored.epoch === this.journal.meta().epoch &&
          typeof stored.throughSeq === "number"
          ? stored.throughSeq
          : undefined;
      },
      ctx.storage,
    );
    this.index = new ConversationIndex(
      this.journal,
      log,
      () => this.indexIdentity(),
      {
        enqueue: (events) => this.deferOwnerEvents(events),
        purged: () => this.purged(),
      },
    );
    this.hub = createConversationHub({
      ctx,
      reader: this.reader(),
      lookupOwner: (identity) => this.resolveOwnerForCaller(identity),
      cancelTurn: (turnId) => this.cancelTurn(turnId),
      onConnect: () => {
        this.flushIndexIfLagging();
        this.reconcileRunningAgentsSoon();
      },
      onSocketAuthenticated: (ownerId) => {
        const conversationId = this.conversationId();
        this.ctx.waitUntil(
          this.ownerGate(ownerId)
            .noteConversationSocket(conversationId)
            .then((revocations) => {
              this.hub.closeRevokedSockets(revocations);
            })
            .catch((error: unknown) =>
              log("error", "conversation_socket_note_failed", {
                conversationId,
                message: error instanceof Error ? error.message : String(error),
              }),
            ),
        );
      },
      conversationId: () => this.conversationId(),
      log,
      verifyToken: (token) =>
        verifyUserToken(token, this.env as unknown as Cloudflare.Env),
      pi: {
        enabled: async () =>
          (await this.ctx.storage.get<string>(AGENT_RUNTIME_KEY)) === "pi",
        attach: () => this.attachPiClients(),
        older: async (beforeEntryId) => {
          const runtime = await this.openPiRuntime(this.piGatewayOrigin());
          const { contextFor } = await import("../pi-runtime.js");
          return await runtime.olderForClients(beforeEntryId, contextFor());
        },
        detach: () => {
          void this.piRuntime
            ?.then((runtime) => runtime.stopWatchingForClients())
            .catch(() => undefined);
        },
      },
    });
    ctx.setWebSocketAutoResponse(
      new WebSocketRequestResponsePair("ping", "pong"),
    );
    const wake = this.ctx.blockConcurrencyWhile(async () => {
      const wakeStartedAt = performance.now();
      await this.journal.bootstrap();
      const bootstrapMs = Math.round(performance.now() - wakeStartedAt);
      const restoreStartedAt = performance.now();
      this.ownerGeneration = await this.ctx.storage.get<string>(
        "ownerDataGeneration",
      );
      if (this.journal.meta().conversation_id === "" && this.ctx.id.name) {
        this.journal.setConversationId(this.ctx.id.name);
      }
      const agentsView =
        await this.ctx.storage.get<AgentsView>(AGENTS_VIEW_KEY);
      this.agentsViewStored = agentsView !== undefined;
      this.agentsView =
        agentsView ??
        ((await this.ctx.storage.get<string>(AGENT_RUNTIME_KEY)) === "pi"
          ? { pi: [], owner: [] }
          : null);
      await this.migrateLegacyTurnPhase();
      if (await this.journal.searchVocabPending()) {
        await this.armAlarmNoLaterThan(Date.now() + SEARCH_VOCAB_PAUSE_MS);
      }
      const localLease =
        await this.ctx.storage.get<LocalTurnLease>(LOCAL_TURN_LEASE_KEY);
      if (localLease) {
        await this.restoreLocalLease(localLease);
      } else {
        const orphan = await this.claimOrphanedTurnResume();
        if (orphan) this.enqueue(orphan.turn, false, { resume: orphan.resume, first: true });
        for (const turn of await this.queuedTurns()) this.enqueue(turn);
      }
      this.wakeTiming = {
        bootstrapMs,
        restoreMs: Math.round(performance.now() - restoreStartedAt),
        totalMs: Math.round(performance.now() - wakeStartedAt),
      };
      if (this.wakeTiming.totalMs >= 100) {
        log("info", "conversation_wake_timing", this.wakeTiming);
      }
    });
    this.readerReady = wake;
    // Not awaited inside blockConcurrencyWhile: OwnerGate calls back into this object while it registers.
    ctx.waitUntil(
      wake.then(async () => {
        const identity = this.indexIdentity();
        const conversationId = this.conversationId();
        if (!identity || !conversationId) return;
        try {
          await this.ownerGate(identity.ownerId).registerConversationReader({
            ...identity,
            conversationId,
            readerId: this.isolateId,
          });
        } catch (error) {
          log("info", "conversation_model_reader_registration_failed", {
            conversationId,
            message: errorMessage(error),
          });
        }
      }),
    );
  }

  protected conversationId(): string {
    return this.journal.meta().conversation_id || this.ctx.id.name || "";
  }

  protected async getTurnState<T>(key: string): Promise<T | undefined> {
    return this.ctx.storage.kv
      ? this.ctx.storage.kv.get<T>(key)
      : await this.ctx.storage.get<T>(key);
  }

  protected async turnPhase(): Promise<CloudTurnPhase | null> {
    return (
      (await this.getTurnState<CloudTurnPhase | null>(CHAT_TURN_PHASE_KEY)) ??
      null
    );
  }

  private async migrateLegacyTurnPhase(): Promise<void> {
    const legacy = await this.ctx.storage.get<unknown>([
      "turn",
      ...LEGACY_CHAT_TURN_PHASE_KEYS,
    ]);
    if (LEGACY_CHAT_TURN_PHASE_KEYS.every((key) => !legacy.has(key))) return;
    const turn = legacy.get("turn") as ChatTurnRequest | undefined;
    const existing = await this.turnPhase();
    let phase: CloudTurnPhase | null = existing;
    if (!existing && turn) {
      const now = Date.now();
      if (legacy.get("terminal") === true) {
        const recorded = this.journal.turnState(turn.turnId);
        const kind =
          recorded?.state === "terminal" && recorded.terminal_kind
            ? recorded.terminal_kind
            : "failed";
        phase = {
          s: "terminal",
          turnId: turn.turnId,
          owed:
            (legacy.get("terminalOwed") as OwedTerminal | null | undefined) ??
            { kind: kind as TurnPhase, message: terminalNotice(kind) },
          delivered: legacy.get("terminalDelivered") === true,
          attempts: (legacy.get("alarmAttempts") as number | undefined) ?? 0,
        };
      } else {
        const watchdogAt =
          (legacy.get("turnWatchdogAt") as number | undefined) ?? now;
        const resume = legacy.get("turnResume") as
          | { turnId: string; count: number }
          | null
          | undefined;
        phase = {
          s: "running",
          turnId: turn.turnId,
          watchdogAt,
          startedAt:
            (legacy.get("turnStartedAt") as number | undefined) ??
            watchdogAt - Math.max(1_000, turn.watchdogMs ?? CHAT_WATCHDOG_MS),
          resumes: resume?.turnId === turn.turnId ? resume.count : 0,
        };
      }
    }
    await this.putTurnState(
      phase ? { [CHAT_TURN_PHASE_KEY]: phase } : {},
      LEGACY_CHAT_TURN_PHASE_KEYS,
    );
    log("info", "chat_turn_phase_migrated", {
      turnId: turn?.turnId ?? null,
      phase: phase?.s ?? null,
    });
  }

  protected async putTurnState(
    entries: Record<string, unknown>,
    removals: readonly string[] = [],
  ): Promise<void> {
    const { storage } = this.ctx;
    if (storage.kv) {
      storage.transactionSync(() => {
        for (const [key, value] of Object.entries(entries))
          storage.kv.put(key, value);
        for (const key of removals) storage.kv.delete(key);
      });
    } else {
      await storage.transaction(async (txn) => {
        await txn.put(entries);
        if (removals.length > 0) await txn.delete([...removals]);
      });
    }
  }

  /** One slice of the search vocabulary backfill (journal schema 15); the alarm comes back for the rest. */
  protected async searchVocabBackfill(): Promise<void> {
    if (!(await this.journal.searchVocabStep())) return;
    await this.armAlarmNoLaterThan(Date.now() + SEARCH_VOCAB_PAUSE_MS);
  }

  protected async armAlarmNoLaterThan(at: number): Promise<void> {
    const current = await this.ctx.storage.getAlarm();
    if (current === null || current > at) await this.ctx.storage.setAlarm(at);
  }

  /** The alarm set for work to do: the one for the day a finished erase's list goes is not. */
  protected async workAlarm(): Promise<number | null> {
    const at = await this.ctx.storage.getAlarm();
    return at !== null && at === keptQuotesUntil(this.ctx.storage.sql) ? null : at;
  }

  /** With no work left, only the day a finished erase's list goes still needs the alarm. */
  protected async restAlarm(): Promise<void> {
    const at = keptQuotesUntil(this.ctx.storage.sql);
    if (at === undefined) await this.ctx.storage.deleteAlarm();
    else await this.ctx.storage.setAlarm(at);
  }

  /** Drops finished erases' lists that are old enough, and has the alarm come back for the next one. */
  protected async dropOldQuotes(): Promise<void> {
    dropOldKeptQuotes(this.ctx.storage.sql, Date.now());
    const at = keptQuotesUntil(this.ctx.storage.sql);
    if (at !== undefined) await this.armAlarmNoLaterThan(at);
  }

  protected indexIdentity(): {
    ownerId: string;
    ownerGeneration: string;
  } | null {
    const ownerId = this.journal.meta().owner_id;
    if (!ownerId || !this.ownerGeneration) return null;
    return { ownerId, ownerGeneration: this.ownerGeneration };
  }

  protected ownerGate(ownerId: string) {
    const gates = this.env.OWNER_GATES;
    if (!gates) throw new Error("Owner gate namespace is not bound.");
    return ownerGateStub(gates, ownerId);
  }

  protected reader(): JournalReader {
    return {
      head: (): JournalHead =>
        this.journal.head(this.live ? "running" : "idle"),
      ownerId: () => this.journal.ownerId(),
      bindOwner: (record) =>
        this.journal.bindOwner({
          ...record,
          conversationId: this.conversationId(),
        }),
      readRange: (fromSeq, toSeq, limit): Promise<JournalRange> =>
        this.archive.readRange(
          fromSeq,
          toSeq,
          Math.min(limit, BACKFILL_BATCH_RECORDS),
        ),
      newest: (limit): JournalRecord[] =>
        this.journal.newest(Math.min(limit, INITIAL_WINDOW_RECORDS)),
      liveTurn: () => this.live,
      runningAgents: (limit) =>
        this.agentsView
          ? listedAgents(this.agentsView, limit)
          : this.journal.runningAgents(limit),
    };
  }

  protected flushIndexIfLagging(): void {
    if (!this.index.lagging()) return;
    void this.index
      .flush({
        activity: this.live ? "running" : "idle",
        updatedAt: Date.now(),
      })
      .catch(() => undefined);
  }

  protected publish(record: JournalRecord | null | undefined): void {
    if (!record) return;
    try {
      this.hub.broadcastRecord(record);
    } catch (error) {
      log("error", "conversation_broadcast_failed", {
        seq: record.seq,
        message: errorMessage(error),
      });
    }
    this.slack().observe(record);
  }

  private slackRelay?: SlackRelay;

  protected slack(): SlackRelay {
    this.slackRelay ??= new SlackRelay(
      this.ctx.storage,
      this.env as unknown as Cloudflare.Env,
      () => this.conversationId(),
      (work) => this.ctx.waitUntil(work),
    );
    return this.slackRelay;
  }

  protected purged(): boolean {
    return this.sealed || this.journal.isDeleted();
  }

  protected sealPurged(reason: string): void {
    if (this.sealed) return;
    this.sealed = true;
    log("error", "conversation_sealed_after_purge", {
      conversationId: this.conversationId(),
      reason,
    });
    try {
      this.hub.closeAll(CLOSE_DELETED);
    } catch (error) {
      log("error", "conversation_seal_close_failed", {
        message: errorMessage(error),
      });
    }
  }

  protected abstract erasedSpan(): Promise<import("./constants.js").ErasedSpan | null>;
  protected abstract erasedForComputers(): Promise<import("@stella/contracts/journal-checkpoint").JournalErased | undefined>;
  protected abstract claimSummaryRebuild(through: string): Promise<boolean>;
  protected abstract messagesBefore(kept: { seq?: number; at: number }, maxChars: number): Promise<import("@stella/runtime/kernel/agent-core/types.js").AgentMessage[]>;
  protected abstract cancelTurn(turnId: string): Promise<void>;
  protected abstract journalStoppedPrompt(turn: ChatTurnRequest): Promise<void>;
  protected abstract publishStagedWakeCards(turnId: string): Promise<void>;
  protected abstract claimOrphanedTurnResume(): Promise<{
    turn: ChatTurnRequest;
    resume: boolean;
  } | null>;
  protected abstract deferOwnerEvents(events: OwnerEvent[]): Promise<void>;
  protected abstract enqueue(
    turn: ChatTurnRequest,
    freshAdmission?: boolean,
    options?: { resume?: boolean; first?: boolean },
  ): void;
  protected abstract queuedTurns(): Promise<ChatTurnRequest[]>;
  protected abstract waitingReportLabels(): string[];
  protected abstract resolveOwnerForCaller(
    caller: { ownerId: string },
    options?: { refreshGeneration?: boolean },
  ): Promise<ConversationOwnerRecord | null>;
  protected abstract restoreLocalLease(lease: LocalTurnLease): Promise<void>;
  protected abstract attachPiClients(): Promise<{
    snapshot: unknown;
    hasOlder: boolean;
  }>;
  protected abstract openPiRuntime(
    gatewayOrigin: string,
  ): Promise<import("../pi-runtime.js").PiConversationRuntime>;
  protected abstract piGatewayOrigin(): string;
  protected abstract reconcileRunningAgentsSoon(): void;
  protected abstract runHistoryOp(request: unknown): Promise<unknown>;
}
