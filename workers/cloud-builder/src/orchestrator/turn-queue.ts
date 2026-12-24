import { agentCompletionLabel } from "../cloud-agent-dispatch.js";
import {
  startTurnExecution,
  type TurnRetryCancellation,
} from "../turn-cancellation.js";
import type { PiBrainRecord } from "@stella/contracts/turn-plane/pi-brain";
import type { JournalRecord } from "../conversation-types.js";
import {
  type LocalClientMessageReceipt,
  parseLocalTerminalPhase,
} from "../local-turn-protocol.js";
import type {
  ExactTurnCancellation,
  ExactTurnCancellationRequest,
} from "../execution-placement-turn-cancellation.js";
import type {
  ChatTurnRequest,
  LocalTurnLease,
  LocalTurnFinishReceipt,
  OwedTerminal,
} from "./types.js";
import { settleCutOffs } from "./cut-off-asks.js";
import {
  CHAT_WATCHDOG_MS,
  CHAT_RESUME_MAX,
  CHAT_RESUME_MAX_AGE_MS,
  CHAT_RESUME_DEADLINE_MARGIN_MS,
  CHAT_TURN_PHASE_KEY,
  LOCAL_TURN_CANCEL_GRACE_MS,
  LOCAL_TURN_LAPSE_HOLD_MS,
  LOCAL_TURN_LEASE_KEY,
  LOCAL_TURN_LEASE_MS,
  PI_BRAIN_KEY,
  localTurnReceiptKey,
  localClientMessageKey,
  TERMINAL_NOTICE,
} from "./constants.js";
import {
  OwnerPurgeFenceError,
  localTurnRetirementDeadline,
  json,
  errorMessage,
  log,
  sharesUserChat,
} from "./support.js";
import { OrchestratorTurnLifecycle } from "./turn-lifecycle.js";

export abstract class OrchestratorTurnQueue extends OrchestratorTurnLifecycle {
  protected async cancelTurn(turnId: string): Promise<void> {
    const localLease =
      await this.ctx.storage.get<LocalTurnLease>(LOCAL_TURN_LEASE_KEY);
    if (localLease?.turnId === turnId) {
      await this.cancelLocalTurn(localLease);
      return;
    }
    const current = await this.ctx.storage.get<ChatTurnRequest>("turn");
    const queued = await this.ctx.storage.get<ChatTurnRequest>(
      `queued:${turnId}`,
    );
    const target = current?.turnId === turnId ? current : queued;
    if (!target) return;
    const response = await this.cancelExactChatTurn({
      turnId,
      cancelRequestId: `interactive:${turnId}`.slice(0, 128),
      ownerId: target.ownerId,
      ownerGeneration: target.ownerGeneration,
    });
    if (response.status === 409) {
      const refusal = (await response.json().catch(() => null)) as {
        reason?: string;
      } | null;
      if (refusal?.reason === "terminal_already_decided") return;
    }
    if (!response.ok) {
      throw new Error(
        `Exact turn cancellation failed with ${response.status}.`,
      );
    }
  }

  protected enqueue(
    turn: ChatTurnRequest,
    freshAdmission = false,
    options: { resume?: boolean; first?: boolean } = {},
  ): void {
    if (this.turnExecutions.has(turn.turnId)) return;
    // Hidden turns the user set off (a button, a late answer, a resume) count as theirs;
    // only helper reports and notes, schedules, probes and Slack wait behind a later message.
    const userTurn = sharesUserChat(turn) || turn.userTurn === true;
    if (this.turnExecutions.size > 0 && !turn.hiddenMessage && userTurn) {
      this.waitingUserTurns.add(turn.turnId);
    }
    const enqueuedAt = performance.now();
    const admission =
      freshAdmission && this.turnExecutions.size === 0 && !this.current
        ? {
            leaseId: turn.ownerPurgeLeaseId,
            generation: turn.ownerPurgeGeneration,
            at: enqueuedAt,
          }
        : undefined;
    const slot = this.#turnSlots.take(userTurn, options.first === true, reportLabel(turn));
    const execution = startTurnExecution({
      work: ({ cancellation, signal }) =>
        slot.granted
          .then(() => {
            this.waitingUserTurns.delete(turn.turnId);
            return this.runTurn(
              turn,
              cancellation,
              signal,
              enqueuedAt,
              admission,
              options.resume === true,
            );
          }),
      onInterrupt: () => {
        if (this.current?.turnId === turn.turnId) this.currentPiRun?.abort();
      },
    });
    this.turnExecutions.set(turn.turnId, execution);
    const clear = () => {
      this.waitingUserTurns.delete(turn.turnId);
      this.cloudHomePreparations.delete(turn.turnId);
      this.admittedOwnerModelGrants.delete(turn.turnId);
      if (this.turnExecutions.get(turn.turnId) === execution) {
        this.turnExecutions.delete(turn.turnId);
      }
    };
    void execution.settled.then(clear, clear);
    void execution.settled.then(slot.release, slot.release);
    this.queue = execution.settled.catch(() => undefined);
    this.ctx.waitUntil(this.queue);
  }

  readonly #turnSlots = new TurnSlots();

  /** Helper reports that arrived but wait behind the turn about to run. */
  protected waitingReportLabels(): string[] {
    return this.#turnSlots.waitingLabels();
  }

  protected async cancelExactChatTurn(
    request: ExactTurnCancellationRequest,
  ): Promise<Response> {
    type Target =
      | { kind: "unknown" }
      | { kind: "queued"; turn: ChatTurnRequest }
      | {
          kind: "current";
          turn: ChatTurnRequest;
          terminalKind?: string;
        };
    type Admission =
      | { response: Response }
      | { staged: ExactTurnCancellation; target: Target };

    const admission = await this.ctx.blockConcurrencyWhile(
      async (): Promise<Admission> => {
        const current = await this.ctx.storage.get<ChatTurnRequest>("turn");
        const queued = await this.ctx.storage.get<ChatTurnRequest>(
          `queued:${request.turnId}`,
        );
        const exact = current?.turnId === request.turnId ? current : queued;
        if (
          exact &&
          (exact.ownerId !== request.ownerId ||
            exact.ownerGeneration !== request.ownerGeneration)
        ) {
          return {
            response: json(
              {
                canceled: false,
                reason: "stale_owner_generation",
                turnId: request.turnId,
              },
              409,
            ),
          };
        }

        let terminalKind: string | undefined;
        const decided =
          current?.turnId === request.turnId
            ? await this.owedTerminal(current)
            : null;
        if (decided) {
          terminalKind = decided.kind;
          if (terminalKind !== "canceled") {
            return {
              response: json(
                {
                  canceled: false,
                  reason: "terminal_already_decided",
                  turnId: request.turnId,
                },
                409,
              ),
            };
          }
        }

        const result = await this.exactTurnCancellations.stage(request);
        if (result.status === "conflict") {
          return {
            response: json(
              {
                canceled: false,
                reason: "cancellation_identity_conflict",
                turnId: request.turnId,
              },
              409,
            ),
          };
        }
        if (result.status === "saturated") {
          return {
            response: json(
              {
                canceled: false,
                reason: "cancellation_ledger_saturated",
                turnId: request.turnId,
              },
              503,
            ),
          };
        }
        if (!("cancellation" in result)) {
          return {
            response: json(
              { canceled: false, reason: "cancellation_not_staged" },
              503,
            ),
          };
        }
        const target: Target =
          current?.turnId === request.turnId
            ? { kind: "current", turn: current, terminalKind }
            : queued
              ? { kind: "queued", turn: queued }
              : { kind: "unknown" };
        return { staged: result.cancellation, target };
      },
    );

    if ("response" in admission) return admission.response;
    const { staged, target } = admission;
    if (staged.state === "acknowledged") {
      return json({ canceled: true, turnId: request.turnId, replayed: true });
    }
    if (target.kind === "unknown" || target.kind === "queued") {
      this.waitingUserTurns.delete(request.turnId);
      return json(
        {
          canceled: true,
          turnId: request.turnId,
          pending: true,
          durable: true,
        },
        202,
      );
    }
    if (target.terminalKind === "canceled") {
      const execution = this.liveExecution(request.turnId);
      if (execution) await execution.join();
      await this.acknowledgeExactTurnCancellation(request);
      return json({
        canceled: true,
        turnId: request.turnId,
        replayed: true,
        joined: true,
      });
    }
    return await this.cancelCurrentChatTurn(target.turn, request);
  }

  protected async acknowledgeExactTurnCancellation(
    request: ExactTurnCancellationRequest,
  ): Promise<boolean> {
    return await this.ctx.blockConcurrencyWhile(
      async () => await this.exactTurnCancellations.acknowledge(request),
    );
  }

  protected async cancelCurrentChatTurn(
    turn: ChatTurnRequest,
    request: ExactTurnCancellationRequest,
  ): Promise<Response> {
    const execution = this.liveExecution(turn.turnId);
    const stored = await this.ctx.storage.get<ChatTurnRequest>("turn");
    if (
      !stored ||
      stored.turnId !== request.turnId ||
      stored.ownerId !== request.ownerId ||
      stored.ownerGeneration !== request.ownerGeneration
    ) {
      return json(
        {
          canceled: false,
          reason: "stale_turn",
          turnId: request.turnId,
          currentTurnId: stored?.turnId ?? null,
        },
        409,
      );
    }

    const exactTurn = { ...stored };
    try {
      exactTurn.ownerPurgeGeneration = await this.registerOwnerTurn(
        exactTurn,
        true,
      );
      await this.assertOwnerTurn(exactTurn);
      const owed: OwedTerminal = {
        kind: "canceled",
        message: TERMINAL_NOTICE.canceled,
        eventSeq: await this.nextTurnEventSeq(exactTurn.turnId),
      };
      const decided = await this.claimTerminal(exactTurn.turnId, owed);
      if (decided !== owed) {
        if (decided.kind !== "canceled") {
          return json(
            {
              canceled: false,
              reason: "terminal_already_decided",
              turnId: request.turnId,
            },
            409,
          );
        }
        if (execution) await execution.join();
        await this.acknowledgeExactTurnCancellation(request);
        return json({
          canceled: true,
          turnId: request.turnId,
          replayed: true,
          joined: true,
        });
      }
      if (execution) await execution.interrupt(new Error("The chat turn was stopped."));
      else await this.endInterruptedRun(exactTurn.turnId);
      await this.releaseClaudeUsageLimitHold(exactTurn);
      await this.journalStoppedPrompt(exactTurn);
      this.recordTerminal(exactTurn, "canceled", TERMINAL_NOTICE.canceled);
      await settleCutOffs(this.ctx.storage, exactTurn, true);
      await this.deliverTerminal(exactTurn, owed);
      await this.finalizeTerminalTurn(exactTurn);
      if (execution) await execution.join();
      if (!(await this.acknowledgeExactTurnCancellation(request))) {
        throw new Error("Exact turn cancellation acknowledgement was lost.");
      }
      return json({
        canceled: true,
        turnId: request.turnId,
        joined: true,
      });
    } catch (error) {
      if (error instanceof OwnerPurgeFenceError) {
        return json(
          {
            canceled: false,
            reason: "owner_fence_closed",
            turnId: request.turnId,
          },
          409,
        );
      }
      throw error;
    } finally {
      await this.unregisterOwnerTurn(exactTurn);
    }
  }

  /** Ends the model run a stopped turn left behind when the conversation restarted; the next message would answer it too. */
  protected async endInterruptedRun(turnId: string): Promise<void> {
    await this.abortPiConversation().catch((error: unknown) => {
      log("error", "pi_conversation_abort_failed", { turnId, message: errorMessage(error) });
    });
  }

  protected liveExecution(turnId: string) {
    return this.current?.turnId === turnId
      ? this.current.execution
      : this.turnExecutions.get(turnId);
  }

  protected async claimOrphanedTurnResume(): Promise<{
    turn: ChatTurnRequest;
    resume: boolean;
  } | null> {
    const turn = await this.getTurnState<ChatTurnRequest>("turn");
    if (!turn) return null;
    const [phase, queued] = await Promise.all([
      this.turnPhase(),
      this.getTurnState<ChatTurnRequest>(`queued:${turn.turnId}`),
    ]);
    if (phase?.s !== "running" || phase.turnId !== turn.turnId || queued) {
      return null;
    }
    if (this.journal.turnState(turn.turnId)?.state === "terminal") return null;
    const now = Date.now();
    const ageMs = now - phase.startedAt;
    const refusal =
      phase.resumes >= CHAT_RESUME_MAX
        ? "resume_cap"
        : ageMs >= CHAT_RESUME_MAX_AGE_MS
          ? "too_old"
          : phase.watchdogAt - now <= CHAT_RESUME_DEADLINE_MARGIN_MS
            ? "watchdog"
            : undefined;
    if (refusal) {
      log("info", "chat_turn_not_resumable", {
        turnId: turn.turnId,
        conversationId: turn.conversationId,
        reason: refusal,
        resumeCount: phase.resumes,
        ageMs,
      });
      await this.putTurnState({
        [CHAT_TURN_PHASE_KEY]: { ...phase, watchdogAt: now },
      });
      await this.ctx.storage.setAlarm(now);
      return null;
    }
    const count = phase.resumes + 1;
    await this.putTurnState({
      [CHAT_TURN_PHASE_KEY]: { ...phase, resumes: count },
    });
    const promptJournaled = this.journal.hasRow(`turn:${turn.turnId}:prompt`);
    log("info", "chat_turn_resumed", {
      turnId: turn.turnId,
      conversationId: turn.conversationId,
      resumeCount: count,
      promptJournaled,
      ageMs,
    });
    return { turn, resume: promptJournaled };
  }

  protected async queuedTurns(): Promise<ChatTurnRequest[]> {
    const queued = await this.ctx.storage.list<ChatTurnRequest>({
      prefix: "queued:",
    });
    return [...queued.values()].sort(
      (left, right) =>
        (left.queuedAt ?? Number.MAX_SAFE_INTEGER) -
          (right.queuedAt ?? Number.MAX_SAFE_INTEGER) ||
        left.turnId.localeCompare(right.turnId),
    );
  }

  protected async withTurnAdmissionLock<T>(work: () => Promise<T>): Promise<T> {
    const preceding = this.turnAdmissionTail;
    let release!: () => void;
    this.turnAdmissionTail = new Promise<void>((resolve) => {
      release = resolve;
    });
    await preceding;
    try {
      return await work();
    } finally {
      release();
    }
  }

  protected async restoreLocalLease(lease: LocalTurnLease): Promise<void> {
    this.live = {
      turnId: lease.turnId,
      streamId: null,
      partialText: "",
      tools: [],
    };
    if (!lease.phase) {
      lease.phase = lease.cancelRequested
        ? {
            s: "cancel_pending",
            deadlineAt:
              Number.isFinite(lease.cancelDeadlineAt) && lease.cancelDeadlineAt! > 0
                ? lease.cancelDeadlineAt!
                : Date.now() + LOCAL_TURN_CANCEL_GRACE_MS,
          }
        : { s: "leased" };
      delete lease.cancelRequested;
      delete lease.cancelDeadlineAt;
      await this.ctx.storage.put(LOCAL_TURN_LEASE_KEY, lease);
    }
    const retirementAt = localTurnRetirementDeadline(lease);
    const alarmAt = await this.ctx.storage.getAlarm();
    if (
      lease.phase.s === "cancel_pending"
        ? alarmAt !== retirementAt
        : alarmAt === null || alarmAt > retirementAt
    ) {
      await this.ctx.storage.setAlarm(retirementAt);
    }
  }

  protected async armLocalLeaseAlarm(expiresAt: number): Promise<void> {
    await this.ctx.blockConcurrencyWhile(async () => {
      await this.armAlarmNoLaterThan(expiresAt);
    });
  }

  protected async storeLocalTurnReceipt(
    lease: LocalTurnLease,
    receipt: LocalTurnFinishReceipt,
  ): Promise<void> {
    const records: Record<string, unknown> = {
      [localTurnReceiptKey(lease.turnId)]: receipt,
    };
    if (lease.clientMsgId) {
      records[localClientMessageKey(lease.clientMsgId)] = {
        ownerGeneration: lease.ownerGeneration,
        clientMsgId: lease.clientMsgId,
        beginFingerprint: lease.beginFingerprint,
        turnId: lease.turnId,
        phase: receipt.phase,
      } satisfies LocalClientMessageReceipt;
    }
    await this.ctx.storage.put(records);
  }

  protected async cancelLocalTurn(
    lease: LocalTurnLease,
    forceRelease = false,
  ): Promise<boolean> {
    let claimed: LocalTurnLease | undefined;
    let terminalRecord: JournalRecord | undefined;
    await this.ctx.blockConcurrencyWhile(async () => {
      const current =
        await this.ctx.storage.get<LocalTurnLease>(LOCAL_TURN_LEASE_KEY);
      if (
        !current ||
        current.turnId !== lease.turnId ||
        current.leaseToken !== lease.leaseToken
      ) {
        return;
      }
      const state = this.journal.turnState(current.turnId);
      const wasExternallyCanceled = current.phase.s === "cancel_pending";
      if (current.phase.s !== "cancel_pending") {
        current.phase = {
          s: "cancel_pending",
          deadlineAt: Date.now() + LOCAL_TURN_CANCEL_GRACE_MS,
        };
      }
      const cancelDeadlineAt = current.phase.deadlineAt;
      await this.ctx.storage.put(LOCAL_TURN_LEASE_KEY, current);
      await this.ctx.storage.setAlarm(cancelDeadlineAt);

      let phase =
        state?.state === "terminal"
          ? (parseLocalTerminalPhase(state.terminal_kind) ?? "canceled")
          : "canceled";
      let terminalSeq = this.journal.head("idle").headSeq;
      let externallyCanceled = wasExternallyCanceled;
      if (state?.state !== "terminal") {
        const now = Date.now();
        const terminal = this.journal.appendTurn({
          turnId: current.turnId,
          writer: `desktop:${current.deviceId}`,
          writerKey: `turn:${current.turnId}:phase:canceled`,
          phase: "canceled",
          lane: "chat",
          source: "desktop",
          notice: TERMINAL_NOTICE.canceled,
          createdAt: now,
        });
        terminalSeq = terminal.seq;
        terminalRecord = terminal.record;
        phase = "canceled";
        externallyCanceled = true;
        this.journal.setTurnSpan(current.turnId, terminal.seq);
        this.journal.setTurnTerminal(current.turnId, "canceled", now);
      }
      const receipt: LocalTurnFinishReceipt = {
        ownerGeneration: current.ownerGeneration,
        turnId: current.turnId,
        deviceId: current.deviceId,
        localTurnId: current.localTurnId,
        leaseToken: current.leaseToken,
        phase,
        firstSeq: terminalSeq,
        lastSeq: terminalSeq,
        epoch: this.journal.meta().epoch,
        ...(externallyCanceled
          ? { externallyCanceled: true }
          : current.finishFingerprint
            ? { finishFingerprint: current.finishFingerprint }
            : {}),
      };
      await this.storeLocalTurnReceipt(current, receipt);
      claimed = current;
    });
    if (!claimed) return false;
    if (terminalRecord) this.publish(terminalRecord);
    this.live = null;
    this.hub.endTurn(claimed.turnId);
    if (forceRelease) {
      await this.unregisterOwnerTurn(claimed);
      await this.releaseLocalLeaseAndResume(claimed);
    }
    const now = Date.now();
    await this.index
      .flush({ activity: "idle", updatedAt: now })
      .catch(() => undefined);
    try {
      this.drainInbox();
    } catch (error) {
      log("error", "conversation_local_turn_cancel_drain_failed", {
        turnId: claimed.turnId,
        message: errorMessage(error),
      });
    }
    await this.archive.maybeRollover(now).catch((error) => {
      log("error", "conversation_local_turn_cancel_rollover_failed", {
        turnId: claimed!.turnId,
        message: errorMessage(error),
      });
    });
    return true;
  }

  protected async releaseLocalLeaseAndResume(
    lease: LocalTurnLease,
    resumeQueued = true,
  ): Promise<void> {
    let queued: ChatTurnRequest[] = [];
    await this.ctx.blockConcurrencyWhile(async () => {
      const current =
        await this.ctx.storage.get<LocalTurnLease>(LOCAL_TURN_LEASE_KEY);
      if (
        !current ||
        current.turnId !== lease.turnId ||
        current.leaseToken !== lease.leaseToken
      ) {
        return;
      }
      await this.ctx.storage.delete(LOCAL_TURN_LEASE_KEY);
      if (resumeQueued) {
        queued = await this.queuedTurns();
        if (queued.length === 0) {
          if (await this.hasMaintenanceDebt()) {
            const retryAt = Date.now() + 30_000;
            await this.armAlarmNoLaterThan(retryAt);
          } else {
            await this.ctx.storage.deleteAlarm().catch(() => undefined);
          }
        }
      }
    });
    for (const turn of queued) this.enqueue(turn);
    if (queued.length > 0) await this.ensureQueueAlarm();
  }

  /** Cloudflare consumes an alarm when it delivers it and never re-arms it. */
  protected async ensureQueueAlarm(): Promise<void> {
    await this.ctx.blockConcurrencyWhile(async () => {
      if ((await this.ctx.storage.getAlarm()) !== null) return;
      const queued = await this.ctx.storage.list<ChatTurnRequest>({
        prefix: "queued:",
        limit: 1,
      });
      const next = [...queued.values()][0];
      if (!next) return;
      await this.ctx.storage.setAlarm(
        Date.now() + Math.max(1_000, next.watchdogMs ?? CHAT_WATCHDOG_MS),
      );
      log("info", "chat_queue_alarm_rearmed", {
        turnId: next.turnId,
        conversationId: next.conversationId,
      });
    });
  }

  protected async expireLocalLease(
    lease: LocalTurnLease,
    resumeQueued: boolean,
    cause: "lapsed" | "taken_over" = "lapsed",
  ): Promise<"retired" | "renewed"> {
    const notice = `Stella lost touch with ${await this.localTurnHostName(lease)} before this was answered.`;
    const current =
      await this.ctx.storage.get<LocalTurnLease>(LOCAL_TURN_LEASE_KEY);
    if (
      !current ||
      current.turnId !== lease.turnId ||
      current.leaseToken !== lease.leaseToken
    ) {
      return "retired";
    }
    if (cause === "lapsed" && current.expiresAt > Date.now()) return "renewed";
    log("info", "conversation_local_turn_lease_expired", {
      conversationId: this.conversationId(),
      turnId: lease.turnId,
      deviceId: lease.deviceId,
      cause,
      lapsedMs: Date.now() - current.expiresAt,
    });
    const priorState = this.journal.turnState(lease.turnId);
    const phase =
      priorState?.state === "terminal"
        ? (parseLocalTerminalPhase(priorState.terminal_kind) ?? "timeout")
        : "timeout";
    let terminalSeq = this.journal.head("idle").headSeq;
    try {
      if (priorState?.state !== "terminal") {
        const now = Date.now();
        const row = this.journal.appendTurn({
          turnId: lease.turnId,
          writer: `desktop:${lease.deviceId}`,
          writerKey: `turn:${lease.turnId}:phase:timeout`,
          phase: "timeout",
          lane: "chat",
          source: "desktop",
          notice,
          createdAt: now,
        });
        terminalSeq = row.seq;
        this.journal.setTurnSpan(lease.turnId, row.seq);
        this.journal.setTurnTerminal(lease.turnId, "timeout", now);
        this.publish(row.record);
      }
    } catch (error) {
      log("error", "conversation_local_turn_timeout_failed", {
        turnId: lease.turnId,
        message: errorMessage(error),
      });
      throw error;
    }
    const receipt: LocalTurnFinishReceipt = {
      ownerGeneration: lease.ownerGeneration,
      turnId: lease.turnId,
      deviceId: lease.deviceId,
      localTurnId: lease.localTurnId,
      leaseToken: lease.leaseToken,
      phase,
      firstSeq: terminalSeq,
      lastSeq: terminalSeq,
      epoch: this.journal.meta().epoch,
    };
    await this.storeLocalTurnReceipt(lease, receipt);
    await this.unregisterOwnerTurn(lease);
    await this.releaseLocalLeaseAndResume(lease, resumeQueued);
    this.live = null;
    this.hub.endTurn(lease.turnId);
    const now = Date.now();
    await this.index
      .flush({ activity: "idle", updatedAt: now })
      .catch(() => undefined);
    try {
      this.drainInbox();
    } catch (error) {
      log("error", "conversation_local_turn_timeout_drain_failed", {
        turnId: lease.turnId,
        message: errorMessage(error),
      });
    }
    await this.archive.maybeRollover(now).catch((error) => {
      log("error", "conversation_local_turn_timeout_rollover_failed", {
        turnId: lease.turnId,
        message: errorMessage(error),
      });
    });
    return "retired";
  }

  protected async localTurnHostName(lease: LocalTurnLease): Promise<string> {
    const listed = await this.ownerGate(lease.ownerId)
      .devices()
      .catch(() => undefined);
    const label = listed?.devices
      .find((device) => device.deviceId === lease.deviceId)
      ?.label?.trim();
    if (label) return label;
    const record = await this.ctx.storage.get<PiBrainRecord>(PI_BRAIN_KEY);
    const held = [record, record?.previous].find(
      (host) => host?.host === "device" && host.deviceId === lease.deviceId,
    );
    return (
      (held?.host === "device" && held.label?.trim()) ||
      "the computer it was running on"
    );
  }

  protected async localTurnStillHeld(lease: LocalTurnLease): Promise<boolean> {
    if (lease.phase.s === "cancel_pending") return false;
    if (lease.expiresAt > Date.now()) return true;
    const record = await this.ctx.storage.get<PiBrainRecord>(PI_BRAIN_KEY);
    return (
      !record ||
      (record.host === "device" && record.deviceId === lease.deviceId)
    );
  }

  protected async retireLapsedLocalLease(lease: LocalTurnLease): Promise<void> {
    const holdUntil = lease.expiresAt + LOCAL_TURN_LAPSE_HOLD_MS;
    const contended =
      !(await this.localTurnStillHeld(lease)) ||
      (
        await this.ctx.storage.list<ChatTurnRequest>({
          prefix: "queued:",
          limit: 1,
        })
      ).size > 0;
    if (!contended && Date.now() < holdUntil) {
      await this.armLocalLeaseAlarm(holdUntil);
      return;
    }
    const outcome = await this.expireLocalLease(lease, true);
    if (outcome === "renewed") {
      await this.armLocalLeaseAlarm(Date.now() + LOCAL_TURN_LEASE_MS);
    }
  }

  protected abstract runTurn(
    turn: ChatTurnRequest,
    turnCancellation: TurnRetryCancellation,
    executionSignal: AbortSignal,
    enqueuedAt?: number,
    admission?: {
      leaseId: string | undefined;
      generation: string | undefined;
      at: number;
    },
    resumeTurn?: boolean,
  ): Promise<Response>;
}

/**
 * One turn runs at a time. A visible user turn goes ahead of waiting hidden turns
 * (helper reports, wakes, schedules), so a user waits for at most the turn running
 * now. Users keep their order, and so does everything else. A waiting hidden turn
 * lets at most USERS_AHEAD_OF_HIDDEN user turns pass before it runs. The pick is
 * deferred one microtask, so a restart that enqueues its persisted queue in one loop
 * is ordered by the same rule. An orphaned turn being resumed goes first.
 * Nothing is persisted: older code replays the same queued:<id> rows in queuedAt order.
 */
export const USERS_AHEAD_OF_HIDDEN = 4;

type TurnSlotWaiter = { user: boolean; first: boolean; label?: string; grant: () => void };

const reportLabel = (turn: ChatTurnRequest): string | undefined => {
  if (turn.source !== "agent-thread" || !turn.hiddenMessage) return undefined;
  return agentCompletionLabel(turn.prompt);
};

export class TurnSlots {
  readonly #waiting: TurnSlotWaiter[] = [];
  #busy = false;
  #picking = false;
  #usersAhead = 0;

  take(user: boolean, first: boolean, label?: string): { granted: Promise<void>; release: () => void } {
    let released = false;
    const granted = new Promise<void>((grant) => {
      this.#waiting.push({ user, first, ...(label ? { label } : {}), grant });
    });
    this.#schedule();
    return {
      granted,
      release: () => {
        if (released) return;
        released = true;
        this.#busy = false;
        this.#schedule();
      },
    };
  }

  waitingLabels(): string[] {
    return this.#waiting.flatMap((waiter) => (waiter.label ? [waiter.label] : []));
  }

  #schedule(): void {
    if (this.#busy || this.#picking || this.#waiting.length === 0) return;
    this.#picking = true;
    queueMicrotask(() => {
      this.#picking = false;
      this.#pick();
    });
  }

  #pick(): void {
    if (this.#busy || this.#waiting.length === 0) return;
    let index = this.#waiting.findIndex((waiter) => waiter.first);
    if (index < 0) {
      const oldest = this.#waiting[0]!;
      const user = oldest.user ? -1 : this.#waiting.findIndex((waiter) => waiter.user);
      if (user >= 0 && this.#usersAhead < USERS_AHEAD_OF_HIDDEN) {
        index = user;
        this.#usersAhead++;
      } else {
        index = 0;
        if (!oldest.user) this.#usersAhead = 0;
      }
    }
    const [next] = this.#waiting.splice(index, 1);
    this.#busy = true;
    next!.grant();
  }
}
