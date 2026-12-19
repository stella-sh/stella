import { retryAfterDeploy } from "../agent-failure-diagnostic.js";
import type { RpcResponse } from "@stella/contracts/backend/protocol";
import {
  parseClaudeUsageLimitCard,
  type ClaudeUsageLimitCard,
  type UsageLimitHold,
} from "@stella/contracts/claude-usage-limit";
import type { OwnerHomeContext } from "../owner-home-context.js";
import {
  OWNER_EVENT_VERSION,
  type OwnerEvent,
} from "@stella/contracts/turn-plane/owner-events";
import type { OwnerSnapshot } from "@stella/contracts/turn-plane/owner-snapshot";
import {
  type OwnerGateAdmission,
  type OwnerGateAdmitInput,
  OwnerGateSnapshotError,
} from "../owner-gate.js";
import { deliverOwnerEvents } from "../owner-events.js";
import { AgentHome } from "../agent-home.js";
import { ownerMemoryWorld } from "../world-memory.js";
import { sha256Hex } from "../hash.js";
import type { ConversationOwnerRecord } from "../conversation-types.js";
import type {
  ChatTurnRequest,
  OwnerFencedTurn,
  OwnerFenceLeaseReceipt,
  OwnerFenceRunSlot,
  OwnerFenceRegisterRequest,
  OwnerFenceRegisterTransport,
} from "./types.js";
import {
  ORCHESTRATOR_FENCE_LEASE_RECEIPT_PREFIX,
  OWNER_FENCE_RUN_SLOT_PREFIX,
  OWNER_EVENT_BATCH_PREFIX,
  OWNER_EVENT_DEBT_RETRY_MS,
  ownerPurgeImportedLeaseKey,
  orchestratorFenceLeaseReceiptKey,
} from "./constants.js";
import {
  OwnerFenceBusyError,
  OwnerPurgeFenceError,
  ownerFenceRefused,
  OwnerFenceLeaseConflictError,
  OwnerFenceRegistrationUncertainError,
  measureInto,
  errorMessage,
  log,
  requireCloudContext,
} from "./support.js";
import { OrchestratorSessionCore } from "./session-core.js";
import { ownerGateStub } from "../rpc-release.js";
import {
  ownerFenceClient,
  type OwnerFenceClient,
} from "../owner-fence-client.js";

const USAGE_LIMIT_HOLD_SCAN = 200;

export abstract class OrchestratorOwner extends OrchestratorSessionCore {
  protected worldMemoryKnownEmpty = false;

  protected ownerFence(ownerId: string): OwnerFenceClient {
    return ownerFenceClient(this.env.OWNER_GATES, ownerId);
  }

  protected ownerFenceReceiptMatches(
    receipt: OwnerFenceLeaseReceipt,
    target: Pick<OwnerFencedTurn, "ownerId" | "ownerGeneration" | "turnId">,
    leaseId: string,
  ): boolean {
    return (
      receipt.schemaVersion === 1 &&
      receipt.ownerId === target.ownerId &&
      receipt.ownerGeneration === target.ownerGeneration &&
      receipt.turnId === target.turnId &&
      receipt.leaseId === leaseId
    );
  }

  protected async ownerFenceRunSlotKey(turn: OwnerFencedTurn): Promise<string> {
    const identityHash = await sha256Hex(
      JSON.stringify({
        ownerId: turn.ownerId,
        ownerGeneration: turn.ownerGeneration,
        turnId: turn.turnId,
      }),
    );
    return `${OWNER_FENCE_RUN_SLOT_PREFIX}${identityHash}`;
  }

  protected async armOwnerFenceLeaseReconciliationAlarm(): Promise<void> {
    await this.ctx.blockConcurrencyWhile(async () => {
      const retryAt = Date.now() + 30_000;
      await this.armAlarmNoLaterThan(retryAt);
    });
  }

  protected async hasOwnerFenceLeaseRetirementDebt(): Promise<boolean> {
    const receipts = await this.ctx.storage.list<OwnerFenceLeaseReceipt>({
      prefix: ORCHESTRATOR_FENCE_LEASE_RECEIPT_PREFIX,
      limit: 100,
    });
    return [...receipts.values()].some(
      (receipt) => receipt.phase === "unregister_pending",
    );
  }

  protected async hasMaintenanceDebt(): Promise<boolean> {
    return (
      this.depthRecovery.waiting ||
      (await this.hasOwnerFenceLeaseRetirementDebt()) ||
      (await this.hasOwnerEventDebt())
    );
  }

  protected async retryOwnerFenceLeaseRetirements(): Promise<void> {
    const receipts = await this.ctx.storage.list<OwnerFenceLeaseReceipt>({
      prefix: ORCHESTRATOR_FENCE_LEASE_RECEIPT_PREFIX,
      limit: 100,
    });
    for (const receipt of receipts.values()) {
      if (receipt.phase !== "unregister_pending") continue;
      await this.retireOwnerFenceLeaseReceipt(receipt);
    }
    if (await this.hasMaintenanceDebt()) {
      await this.armOwnerFenceLeaseReconciliationAlarm();
    }
  }

  protected async retireOwnerFenceLeaseReceipt(
    receipt: OwnerFenceLeaseReceipt,
    generation = receipt.registrationGeneration,
  ): Promise<boolean> {
    const receiptKey = orchestratorFenceLeaseReceiptKey(receipt.leaseId);
    let pending = receipt;
    await this.ctx.blockConcurrencyWhile(async () => {
      const current =
        await this.ctx.storage.get<OwnerFenceLeaseReceipt>(receiptKey);
      if (
        current &&
        !this.ownerFenceReceiptMatches(current, receipt, receipt.leaseId)
      ) {
        throw new OwnerPurgeFenceError();
      }
      pending = {
        ...(current ?? receipt),
        phase: "unregister_pending",
        updatedAt: Date.now(),
      };
      await this.ctx.storage.put(receiptKey, pending);
    });

    let response: Awaited<ReturnType<OwnerFenceClient["unregister"]>>;
    try {
      response = await this.ownerFence(pending.ownerId).unregister({
        ownerGeneration: pending.ownerGeneration,
        leaseId: pending.leaseId,
        sessionId: this.ctx.id.toString(),
        turnId: pending.turnId,
        ...(generation ? { generation } : {}),
      });
    } catch (error) {
      log("error", "owner_fence_unregister_deferred", {
        turnId: pending.turnId,
        leaseId: pending.leaseId,
        message: errorMessage(error),
      });
      await this.armOwnerFenceLeaseReconciliationAlarm();
      return false;
    }
    if (!response.ok) {
      log("error", "owner_fence_unregister_deferred", {
        turnId: pending.turnId,
        leaseId: pending.leaseId,
        status: response.status,
      });
      await this.armOwnerFenceLeaseReconciliationAlarm();
      return false;
    }

    await this.ctx.blockConcurrencyWhile(async () => {
      const current =
        await this.ctx.storage.get<OwnerFenceLeaseReceipt>(receiptKey);
      if (
        current &&
        this.ownerFenceReceiptMatches(current, pending, pending.leaseId)
      ) {
        await this.ctx.storage.delete(receiptKey);
      }
      if (pending.runSlotKey) {
        const slot = await this.ctx.storage.get<OwnerFenceRunSlot>(
          pending.runSlotKey,
        );
        if (slot?.leaseId === pending.leaseId) {
          await this.ctx.storage.delete(pending.runSlotKey);
        }
      }
    });
    return true;
  }

  protected async registerOwnerTurn(
    turn: OwnerFencedTurn,
    freshLease = false,
    operationFingerprint?: string,
    transport: OwnerFenceRegisterTransport = (ownerId, body) =>
      this.registerOwnerFenceLease(ownerId, body),
  ): Promise<string> {
    const runSlotKey = freshLease
      ? undefined
      : await this.ownerFenceRunSlotKey(turn);
    let receipt!: OwnerFenceLeaseReceipt;
    await this.ctx.blockConcurrencyWhile(async () => {
      const slot = runSlotKey
        ? await this.getTurnState<OwnerFenceRunSlot>(runSlotKey)
        : undefined;
      if (
        slot &&
        (slot.schemaVersion !== 1 ||
          slot.ownerId !== turn.ownerId ||
          slot.ownerGeneration !== turn.ownerGeneration ||
          slot.turnId !== turn.turnId)
      ) {
        throw new OwnerPurgeFenceError();
      }
      const leaseId = freshLease
        ? crypto.randomUUID()
        : (turn.ownerPurgeLeaseId ?? slot?.leaseId ?? crypto.randomUUID());
      const receiptKey = orchestratorFenceLeaseReceiptKey(leaseId);
      const current =
        await this.getTurnState<OwnerFenceLeaseReceipt>(receiptKey);
      if (await this.getTurnState(ownerPurgeImportedLeaseKey(leaseId)))
        throw new OwnerPurgeFenceError();
      if (current && !this.ownerFenceReceiptMatches(current, turn, leaseId)) {
        throw new OwnerPurgeFenceError();
      }
      if (
        current?.operationFingerprint &&
        operationFingerprint &&
        current.operationFingerprint !== operationFingerprint
      ) {
        throw new OwnerFenceLeaseConflictError();
      }
      if (
        current?.phase === "registered" &&
        current.registrationGeneration &&
        (!operationFingerprint ||
          current.operationFingerprint === operationFingerprint) &&
        (!runSlotKey || slot?.leaseId === current.leaseId)
      ) {
        receipt = current;
        return;
      }
      const now = Date.now();
      receipt = current
        ? {
            ...current,
            ...(operationFingerprint && !current.operationFingerprint
              ? { operationFingerprint }
              : {}),
          }
        : {
            schemaVersion: 1,
            ownerId: turn.ownerId,
            ownerGeneration: turn.ownerGeneration,
            turnId: turn.turnId,
            leaseId,
            kind: freshLease ? "aux" : "run",
            phase: "registering",
            ...(turn.ownerPurgeGeneration
              ? { registrationGeneration: turn.ownerPurgeGeneration }
              : {}),
            ...(runSlotKey ? { runSlotKey } : {}),
            ...(operationFingerprint ? { operationFingerprint } : {}),
            createdAt: now,
            updatedAt: now,
          };
      turn.ownerPurgeLeaseId = leaseId;
      if (receipt.registrationGeneration) {
        turn.ownerPurgeGeneration = receipt.registrationGeneration;
      }
      const writes: Record<string, unknown> = { [receiptKey]: receipt };
      if (runSlotKey) {
        writes[runSlotKey] = {
          schemaVersion: 1,
          ownerId: turn.ownerId,
          ownerGeneration: turn.ownerGeneration,
          turnId: turn.turnId,
          leaseId,
        } satisfies OwnerFenceRunSlot;
      }
      await this.putTurnState(writes);
    });

    if (receipt.phase === "unregister_pending") {
      if (!(await this.retireOwnerFenceLeaseReceipt(receipt))) {
        throw new OwnerPurgeFenceError();
      }
      delete turn.ownerPurgeLeaseId;
      delete turn.ownerPurgeGeneration;
      return await this.registerOwnerTurn(
        turn,
        freshLease,
        operationFingerprint,
        transport,
      );
    }
    if (receipt.phase === "registered" && receipt.registrationGeneration) {
      turn.ownerPurgeLeaseId = receipt.leaseId;
      turn.ownerPurgeGeneration = receipt.registrationGeneration;
      return receipt.registrationGeneration;
    }

    let body: { generation: string } | null;
    try {
      body = await transport(turn.ownerId, {
        ownerGeneration: receipt.ownerGeneration,
        leaseId: receipt.leaseId,
        sessionId: this.ctx.id.toString(),
        turnId: receipt.turnId,
        namespace: "orchestrator",
        role: "orchestrator",
        ...(receipt.registrationGeneration
          ? { generation: receipt.registrationGeneration }
          : {}),
      });
    } catch (error) {
      if (error instanceof OwnerFenceBusyError) throw error;
      throw new OwnerFenceRegistrationUncertainError();
    }
    if (!body) throw new OwnerPurgeFenceError();

    let committed = false;
    await this.ctx.blockConcurrencyWhile(async () => {
      const receiptKey = orchestratorFenceLeaseReceiptKey(receipt.leaseId);
      const current =
        await this.getTurnState<OwnerFenceLeaseReceipt>(receiptKey);
      if (
        !current ||
        current.phase === "unregister_pending" ||
        (await this.getTurnState(
          ownerPurgeImportedLeaseKey(receipt.leaseId),
        )) ||
        !this.ownerFenceReceiptMatches(current, receipt, receipt.leaseId)
      ) {
        return;
      }
      receipt = {
        ...current,
        phase: "registered",
        registrationGeneration: body.generation,
        updatedAt: Date.now(),
      };
      await this.putTurnState({ [receiptKey]: receipt });
      committed = true;
    });
    if (!committed) {
      await this.ownerFence(receipt.ownerId).unregister({
        ownerGeneration: receipt.ownerGeneration,
        leaseId: receipt.leaseId,
        sessionId: this.ctx.id.toString(),
        turnId: receipt.turnId,
        generation: body.generation,
      }).catch(() => undefined);
      throw new OwnerPurgeFenceError();
    }
    turn.ownerPurgeLeaseId = receipt.leaseId;
    turn.ownerPurgeGeneration = body.generation;
    return body.generation;
  }

  protected async registerOwnerFenceLease(
    ownerId: string,
    body: OwnerFenceRegisterRequest,
  ): Promise<{ generation: string } | null> {
    const result = await this.depthRecovery.run("fence", () =>
      retryAfterDeploy(() => this.ownerFence(ownerId).register(body)),
    );
    if (result.ok) return { generation: result.generation };
    const refused = ownerFenceRefused(result);
    if (refused instanceof OwnerFenceBusyError) throw refused;
    return null;
  }

  protected async registerOwnerTurnWithSnapshot(
    turn: OwnerFencedTurn,
    operationFingerprint: string,
  ): Promise<
    | { registered: true; generation: string; snapshot: OwnerSnapshot }
    | {
        registered: false;
        reason: "not_writable" | "generation_stale";
        snapshot: OwnerSnapshot;
      }
  > {
    const observed: {
      snapshot?: OwnerSnapshot;
      skipped?: "not_writable" | "generation_stale";
      snapshotError?: OwnerGateSnapshotError;
    } = {};
    let generation: string;
    try {
      generation = await this.registerOwnerTurn(
        turn,
        false,
        operationFingerprint,
        async (ownerId, body) => {
          const outcome = await this.ownerGate(ownerId).snapshotWithFenceLease({
            lease: body,
          });
          if (!outcome.snapshot) {
            observed.snapshotError = new OwnerGateSnapshotError(
              outcome.snapshotError.code,
              outcome.snapshotError.message,
              outcome.snapshotError.retryable,
            );
            return null;
          }
          observed.snapshot = outcome.snapshot;
          if (outcome.lease.status === "registered") {
            return { generation: outcome.lease.generation };
          }
          if (outcome.lease.status === "skipped") {
            observed.skipped = outcome.lease.reason;
          } else {
            const refused = ownerFenceRefused({ status: outcome.lease.httpStatus, code: outcome.lease.code });
            if (refused instanceof OwnerFenceBusyError) throw refused;
          }
          return null;
        },
      );
    } catch (error) {
      if (error instanceof OwnerPurgeFenceError) {
        if (observed.snapshotError) throw observed.snapshotError;
        if (observed.skipped && observed.snapshot) {
          return {
            registered: false,
            reason: observed.skipped,
            snapshot: observed.snapshot,
          };
        }
      }
      throw error;
    }
    const snapshot =
      observed.snapshot ?? (await this.ownerGateSnapshot(turn.ownerId));
    return { registered: true, generation, snapshot };
  }

  protected async assertOwnerTurn(turn: OwnerFencedTurn): Promise<void> {
    if (!turn.ownerPurgeGeneration || !turn.ownerPurgeLeaseId) {
      throw new OwnerPurgeFenceError();
    }
    const result = await this.ownerFence(turn.ownerId).assert({
      ownerGeneration: turn.ownerGeneration,
      generation: turn.ownerPurgeGeneration,
      leaseId: turn.ownerPurgeLeaseId,
    });
    if (!result.ok) throw new OwnerPurgeFenceError();
  }

  protected async assertOwnerFenceLeaseReceiptActive(
    turn: OwnerFencedTurn,
  ): Promise<void> {
    if (!turn.ownerPurgeGeneration || !turn.ownerPurgeLeaseId) {
      throw new OwnerPurgeFenceError();
    }
    const receipt = await this.ctx.storage.get<OwnerFenceLeaseReceipt>(
      orchestratorFenceLeaseReceiptKey(turn.ownerPurgeLeaseId),
    );
    if (
      !receipt ||
      receipt.phase !== "registered" ||
      receipt.registrationGeneration !== turn.ownerPurgeGeneration ||
      !this.ownerFenceReceiptMatches(receipt, turn, turn.ownerPurgeLeaseId)
    ) {
      throw new OwnerPurgeFenceError();
    }
  }

  protected async retireOwnerFenceLeaseByIdentity(
    turn: Pick<OwnerFencedTurn, "ownerId" | "ownerGeneration" | "turnId">,
    leaseId: string,
    generation?: string,
  ): Promise<boolean> {
    const receiptKey = orchestratorFenceLeaseReceiptKey(leaseId);
    let receipt =
      await this.ctx.storage.get<OwnerFenceLeaseReceipt>(receiptKey);
    if (receipt && !this.ownerFenceReceiptMatches(receipt, turn, leaseId)) {
      log("error", "owner_fence_unregister_identity_conflict", {
        turnId: turn.turnId,
        leaseId,
      });
      return false;
    }
    if (!receipt) {
      const now = Date.now();
      const possibleRunSlotKey = await this.ownerFenceRunSlotKey(turn);
      const possibleRunSlot =
        await this.ctx.storage.get<OwnerFenceRunSlot>(possibleRunSlotKey);
      const runSlotKey =
        possibleRunSlot?.leaseId === leaseId ? possibleRunSlotKey : undefined;
      receipt = {
        schemaVersion: 1,
        ownerId: turn.ownerId,
        ownerGeneration: turn.ownerGeneration,
        turnId: turn.turnId,
        leaseId,
        kind: runSlotKey ? "run" : "aux",
        phase: "unregister_pending",
        ...(generation ? { registrationGeneration: generation } : {}),
        ...(runSlotKey ? { runSlotKey } : {}),
        createdAt: now,
        updatedAt: now,
      };
      await this.ctx.storage.put(receiptKey, receipt);
    }
    return await this.retireOwnerFenceLeaseReceipt(receipt, generation);
  }

  protected async unregisterOwnerTurn(turn: OwnerFencedTurn): Promise<boolean> {
    const leaseId = turn.ownerPurgeLeaseId;
    if (!leaseId) return true;
    return await this.retireOwnerFenceLeaseByIdentity(
      turn,
      leaseId,
      turn.ownerPurgeGeneration,
    );
  }

  protected async ownerGateSnapshot(ownerId: string): Promise<OwnerSnapshot> {
    return await this.ownerGate(ownerId).snapshot();
  }

  readonly #piPreflights = new Map<string, Promise<OwnerGateAdmission>>();

  protected async ownerGateAdmit(
    ownerId: string,
    input: OwnerGateAdmitInput,
  ): Promise<OwnerGateAdmission> {
    if (input.lane !== "agent" || !input.piPreflight || input.managedAgentRun || !input.turnId?.trim()) {
      return await this.#requestAdmission(ownerId, input);
    }
    // Only a Pi preflight has no per-turn reservation. Concurrent tools
    // ask the same eligibility question; each actual run still admits
    // independently. Never cache an answer after its request settles.
    const key = JSON.stringify([
      ownerId, input.conversationId, input.expectedGeneration,
      input.deferCloudSandboxCheck, input.now,
    ]);
    const pending = this.#piPreflights.get(key);
    if (pending) {
      const result = await pending;
      if (!result.ok || result.preflightOnly) return result;
      // An older owner worker may have taken a real turn-specific lease.
      return await this.#requestAdmission(ownerId, input);
    }
    const request = this.#requestAdmission(ownerId, input);
    this.#piPreflights.set(key, request);
    try {
      return await request;
    } finally {
      this.#piPreflights.delete(key);
    }
  }

  async #requestAdmission(
    ownerId: string,
    input: OwnerGateAdmitInput,
  ): Promise<OwnerGateAdmission> {
    try {
      return await this.depthRecovery.run("turn-admit", () =>
        retryAfterDeploy(async () => await this.ownerGate(ownerId).admit(input)),
      );
    } catch (error) {
      log("error", "owner_gate_admit_failed", {
        turnId: input.turnId,
        lane: input.lane,
        message: errorMessage(error),
      });
      return {
        ok: false,
        code: "internal",
        message: "Stella can't check your plan right now. Try again shortly.",
        retryable: true,
      };
    }
  }

  protected async releaseOwnerGate(
    turn: Pick<ChatTurnRequest, "ownerId" | "turnId">,
  ): Promise<void> {
    try {
      await this.depthRecovery.run("turn-release", () =>
        this.ownerGate(turn.ownerId).release({ turnId: turn.turnId }),
      );
    } catch (error) {
      log("error", "owner_gate_release_failed", {
        turnId: turn.turnId,
        message: errorMessage(error),
      });
    }
  }

  // Called under blockConcurrencyWhile. Persist any state transition and its
  // delivery debt together: after a restart either both exist or neither does.
  protected async queueOwnerEvents(events: OwnerEvent[], writes: Record<string, unknown> = {}): Promise<string> {
    const key = `${OWNER_EVENT_BATCH_PREFIX}${crypto.randomUUID()}`;
    await this.armAlarmNoLaterThan(Date.now() + OWNER_EVENT_DEBT_RETRY_MS);
    await this.putTurnState({ ...writes, [key]: events });
    return key;
  }

  protected async deferOwnerEvents(events: OwnerEvent[]): Promise<void> {
    if (events.length === 0) return;
    const key = await this.ctx.blockConcurrencyWhile(() => this.queueOwnerEvents(events));
    this.sendQueuedOwnerEvents(key, events);
  }

  protected sendQueuedOwnerEvents(key: string, events: OwnerEvent[]): void {
    void this.deliverDeferredOwnerEvents(key, events).catch(
      (error: unknown) => {
        log("error", "owner_events_delivery_failed", {
          message: errorMessage(error),
        });
      },
    );
  }

  protected async deliverDeferredOwnerEvents(
    key: string,
    events: OwnerEvent[],
  ): Promise<void> {
    try {
      await deliverOwnerEvents(this.env, events);
      if (this.ctx.storage.kv) this.ctx.storage.kv.delete(key);
      else await this.ctx.storage.delete(key);
    } catch (error) {
      log("error", "owner_events_deferred", {
        events: events.map((event) => `${event.kind}:${event.key}`),
        message: errorMessage(error),
      });
      await this.ctx.blockConcurrencyWhile(async () => {
        if (!(await this.ctx.storage.get(key))) return;
        const retryAt = Date.now() + OWNER_EVENT_DEBT_RETRY_MS;
        await this.armAlarmNoLaterThan(retryAt);
      });
    }
  }

  protected async hasOwnerEventDebt(): Promise<boolean> {
    const batches = await this.ctx.storage.list({
      prefix: OWNER_EVENT_BATCH_PREFIX,
      limit: 1,
    });
    return batches.size > 0;
  }

  protected async retryOwnerEventDebt(): Promise<void> {
    const batches = await this.ctx.storage.list<OwnerEvent[]>({
      prefix: OWNER_EVENT_BATCH_PREFIX,
    });
    await Promise.all(
      [...batches].map(([key, events]) =>
        this.deliverDeferredOwnerEvents(key, events),
      ),
    );
  }

  protected ownerEventBase(
    turn: Pick<ChatTurnRequest, "ownerId" | "ownerGeneration">,
    key: string,
  ) {
    return {
      v: OWNER_EVENT_VERSION,
      key,
      ownerId: turn.ownerId,
      ownerGeneration: turn.ownerGeneration,
      emittedAt: Date.now(),
    } as const;
  }

  protected async resolveOwnerForCaller(
    caller: { ownerId: string },
    options: { refreshGeneration?: boolean } = {},
  ): Promise<ConversationOwnerRecord | null> {
    const callerId = caller.ownerId.trim();
    if (!callerId || this.purged()) return null;
    const meta = this.journal.meta();
    if (meta.owner_id && meta.owner_id !== callerId) return null;
    if (meta.owner_id && this.ownerGeneration && !options.refreshGeneration) {
      return {
        ownerId: meta.owner_id,
        ownerGeneration: this.ownerGeneration,
        createdAt: meta.created_at,
        title: meta.title,
      };
    }
    const snapshot = await this.ownerGateSnapshot(callerId);
    return await this.adoptOwnerSnapshot(callerId, snapshot);
  }

  protected async adoptOwnerSnapshot(
    callerId: string,
    snapshot: OwnerSnapshot,
  ): Promise<ConversationOwnerRecord | null> {
    if (!snapshot.writable) return null;
    if (this.purged()) return null;
    if (!this.journal.meta().owner_id) {
      const conversationId = this.conversationId();
      this.journal.bindOwner({
        ownerId: callerId,
        ownerGeneration: snapshot.ownerGeneration,
        createdAt: Date.now(),
        title: "",
        conversationId,
      });
      log("info", "conversation_adopted", { conversationId, via: "connect" });
    }
    if (this.ownerGeneration !== snapshot.ownerGeneration) {
      this.ownerGeneration = snapshot.ownerGeneration;
      await this.ctx.storage.put(
        "ownerDataGeneration",
        snapshot.ownerGeneration,
      );
    }
    const bound = this.journal.meta();
    return {
      ownerId: bound.owner_id,
      ownerGeneration: snapshot.ownerGeneration,
      createdAt: bound.created_at,
      title: bound.title,
    };
  }

  protected async prepareCloudHomeContext(
    turn: ChatTurnRequest,
    admittedContext?: OwnerHomeContext,
  ) {
    const timings: Record<string, number> = {};
    const measure = measureInto(timings);
    const home = this.cloudAgentHome(turn);
    const metadata: OwnerHomeContext =
      admittedContext ??
      (await measure("homeMetadataMs", async (): Promise<OwnerHomeContext> => {
        if (!turn.ownerPurgeGeneration) {
          const [memory, skills] = await Promise.all([
            home.cloudStore().getMemoryContext(),
            home.loadSkillCatalog("orchestrator"),
          ]);
          return { revision: 0, memory, skills };
        }
        const generation = turn.ownerPurgeGeneration;
        return await this.depthRecovery.run("turn-home", () =>
          this.ownerGate(turn.ownerId).homeContext(turn.ownerGeneration, generation),
        );
      }));
    timings.homeMetadataRevision = metadata.revision;
    if (this.purged()) throw new Error("Conversation was purged.");
    const memoryPreference = metadata.memory.preference;
    const worldMemoryEmpty = metadata.worldMemoryEmpty === true;
    this.worldMemoryKnownEmpty = worldMemoryEmpty;
    const { memoryDocuments, personalityOverride } =
      memoryPreference.memoryEnabled && !worldMemoryEmpty
        ? await measure("memoryDocumentsMs", () =>
            requireCloudContext(
              "agent_home_memory",
              home.readResidentContext({
                legacyImportNeeded: metadata.memory.legacyMemoryPending !== false,
              }),
            ),
          )
        : { memoryDocuments: [], personalityOverride: null };
    return {
      memoryPreference,
      ...(metadata.memory.erasedAt !== undefined ? { memoryErasedAt: metadata.memory.erasedAt } : {}),
      memoryDocuments,
      personalityOverride,
      skillCatalog: metadata.skills,
      timings,
    };
  }

  protected usageLimitCards(): Map<string, { card: ClaudeUsageLimitCard; createdAtMs: number; turnId: string }> {
    const rows = this.ctx.storage.sql
      .exec<{ turn_id: string; created_at: number; payload_json: string }>(
        `SELECT turn_id, created_at, payload_json FROM journal
          WHERE kind = 'card' AND writer_key LIKE '%:usage-limit'
          ORDER BY seq DESC LIMIT ?`,
        USAGE_LIMIT_HOLD_SCAN,
      )
      .toArray();
    const latest = new Map<string, { card: ClaudeUsageLimitCard; createdAtMs: number; turnId: string }>();
    for (const row of rows) {
      let card: ClaudeUsageLimitCard | null = null;
      try {
        card = parseClaudeUsageLimitCard(JSON.parse(this.journal.decodePayload(row.payload_json)));
      } catch {
        card = null;
      }
      if (!card) continue;
      if (card.resume) break;
      const key = card.threadId ?? "";
      if (!latest.has(key)) latest.set(key, { card, createdAtMs: row.created_at, turnId: row.turn_id });
    }
    return latest;
  }

  protected usageLimitHolds(): UsageLimitHold[] {
    return [...this.usageLimitCards().values()]
      .filter(({ card }) => card.state === "held")
      .map(({ card, createdAtMs }) => ({
        ...(card.threadId ? { threadId: card.threadId } : {}),
        ...(card.until !== undefined ? { until: card.until } : {}),
        ...(card.deviceId ? { deviceId: card.deviceId } : {}),
        ...(card.monthly ? { monthly: true as const } : {}),
        ...(card.offer ? { offer: card.offer } : {}),
        createdAtMs,
      }));
  }

  protected async releaseSupersededReplyHold(
    turn: Pick<ChatTurnRequest, "ownerId" | "ownerGeneration" | "turnId">,
    finishedOn: { deviceId: string } | null,
  ): Promise<void> {
    try {
      const reply = this.usageLimitCards().get("");
      if (!reply || reply.card.state !== "held" || reply.turnId === turn.turnId) return;
      const heldBy = reply.card.deviceId;
      if (heldBy && heldBy !== finishedOn?.deviceId) return;
      const conversationId = this.conversationId();
      if (!heldBy) await this.releaseClaudeUsageLimitHold({ ...turn, conversationId });
      const appended = this.journal.appendCard({
        turnId: turn.turnId,
        card: { type: "usage-limit", state: "resumed" } satisfies ClaudeUsageLimitCard,
        writer: "orchestrator",
        writerKey: `turn:${turn.turnId}:reply-finished:usage-limit`,
      });
      if (appended.inserted) this.publish(appended.record);
      log("info", "claude_usage_limit_superseded", {
        turnId: turn.turnId,
        conversationId,
        heldByTurnId: reply.turnId,
        ...(heldBy ? { heldByDevice: heldBy } : {}),
      });
    } catch (error) {
      log("error", "claude_usage_limit_supersede_failed", {
        turnId: turn.turnId,
        message: errorMessage(error),
      });
    }
  }

  protected async releaseClaudeUsageLimitHold(turn: Pick<ChatTurnRequest, "ownerId" | "ownerGeneration" | "conversationId" | "turnId">): Promise<void> {
    try {
      const response = (await ownerGateStub(this.env.OWNER_GATES, turn.ownerId).ownerInternal({
        name: "agentThreads.releaseUsageLimitHold",
        args: { conversationId: turn.conversationId, ownerGeneration: turn.ownerGeneration },
        ownerGeneration: turn.ownerGeneration,
      })) as RpcResponse;
      if (!response.ok) throw new Error(response.error.message);
    } catch (error) {
      log("error", "claude_usage_limit_release_failed", {
        turnId: turn.turnId,
        conversationId: turn.conversationId,
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }

  protected cloudAgentHome(turn: ChatTurnRequest): AgentHome {
    const worlds = this.env.WORLDS as typeof this.env.WORLDS | undefined;
    return new AgentHome(
      this.env.AGENT_HOME,
      turn.ownerId,
      {
        control: (op, body) =>
          this.ownerGate(turn.ownerId).homeControl({ op, body }),
        ownerGeneration: turn.ownerGeneration,
      },
      worlds ? () => ownerMemoryWorld(worlds, turn.ownerId) : undefined,
    );
  }
}
