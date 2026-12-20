import { gpuRentalsAvailable } from "../gpu/settings.js";
import { journalPromptMetadata } from "@stella/contracts/pasted-text";
import {
  MODEL_UNAVAILABLE_CODE,
  STELLA_COULDNT_ANSWER_MESSAGE,
  executionMismatchText,
  modelUnavailableNotice,
} from "@stella/contracts/gateway/model-unavailable";
import { presenceAwayLine, type UserPresence } from "@stella/contracts/backend/presence";
import { wrapSystemReminder } from "@stella/contracts/system-reminders";
import { noteCutOffs } from "./cut-off-asks.js";
import {
  BILLING_UNAVAILABLE_CODE,
  BILLING_UNAVAILABLE_MESSAGE,
  STELLA_USAGE_LIMIT_CODE,
  STELLA_USAGE_LIMIT_MESSAGES,
  markStellaGatewayRefusal,
  markStellaUsageLimit,
  type StellaUsageLimit,
  type StellaUsageLimitReason,
} from "@stella/contracts/stella-usage-limit";
import type { DevicesResponse } from "@stella/contracts/turn-plane/placement";
import { piBrainArrival, type PiBrainRecord } from "@stella/contracts/turn-plane/pi-brain";
import { claudeUsageLimitOf } from "@stella/contracts/claude-usage-limit";
import {
  isSafeguardBlockText,
  SAFEGUARD_TERMINAL_NOTICE,
} from "@stella/contracts/safeguard-block";
import { clockStamp } from "@stella/agent/stella/clock-stamp";
import { attachedFilesText } from "../prompt-context.js";
import { formatMessageRefTag, reactionEntryData, reactionReply } from "@stella/contracts/reply-refs";
import { buildCloudSkillsBlock } from "../cloud-skills.js";
import { unwrapRpc } from "../owner-store/errors.js";
import {
  isSlackConversationId,
  renderSlackSystemPrompt,
  slackSkillCatalog,
} from "../slack/workspace.js";
import { crewScopeForConversation, ownerCallFor } from "../slack/scope.js";
import type { AgentMessage } from "@stella/runtime/kernel/agent-core/types.js";
import {
  assertTurnExecutionActive,
  type TurnRetryCancellation,
} from "../turn-cancellation.js";
import { guardedModelFetch } from "../guarded-model-fetch.js";
import {
  fetchWithManagedCancellation,
  type ModelGatewayControl,
} from "../managed-request-cancellation.js";
import {
  type LocalOwnerModelGrantExpectation,
  releaseOwnerModelGrantAfterBody,
  renewingOwnerModelGrant,
} from "../local-owner-model-grants.js";
import {
  GATEWAY_PREPARE_PATH,
  GATEWAY_RESOLVE_PATH,
  GATEWAY_SUBSCRIPTION_LIMIT_HEADER,
  nativeSubscriptionLimitNotice,
  byokRejectionNotice,
  GATEWAY_BYOK_REJECTION_HEADER,
  budgetRequiredMicroCents,
} from "@stella/contracts/gateway/api";
import type { CloudExecutionSelection } from "@stella/contracts/agent-engine";
import { getProviderDisplayName } from "@stella/contracts/provider-display";
import type { CanonicalPrompts } from "../cloud-prompt.js";
import type { ExactTurnCancellation } from "../execution-placement-turn-cancellation.js";
import type {
  ChatTurnRequest,
  LocalTurnLease,
  PersistedChatTurnModelCapability,
  OwedTerminal,
  CloudTurnPhase,
} from "./types.js";
import {
  CHAT_WATCHDOG_MS,
  PI_JOURNAL_IMPORT_BATCH,
  PI_MIRRORED_KEY,
  PI_BRAIN_KEY,
  CHECKPOINT_TURN_SCAN,
  CHAT_TURN_HEARTBEAT_MS,
  CHAT_TURN_PHASE_KEY,
  CHAT_TURN_MODEL_CAPABILITY_KEY,
  LOCAL_TURN_LEASE_KEY,
  LOCAL_TURN_LEASE_MS,
  TERMINAL_NOTICE,
  CLOUD_CONTEXT_NOTICE,
} from "./constants.js";
import {
  OwnerPurgeFenceError,
  mintOrchestratorTurnCapability,
  CliTurnFailedError,
  ModelUnavailableTurnError,
  SafeguardBlockedError,
  cloudExecutionContext,
  piModelSpec,
  ChatTurnNotResumableError,
  measureInto,
  localTurnRetirementDeadline,
  json,
  errorMessage,
  log,
  requireCloudContext,
  sharesUserChat,
  cloudContextFailure,
} from "./support.js";
import { OrchestratorCliTurn } from "./cli-turn.js";
import type { OrchestratorOwner } from "./owner.js";

const isUsageLimitReply = (message: unknown): boolean => {
  const reply = message as { role?: unknown; stopReason?: unknown; errorMessage?: unknown };
  return (
    reply.role === "assistant" &&
    reply.stopReason === "error" &&
    typeof reply.errorMessage === "string" &&
    claudeUsageLimitOf(reply.errorMessage) !== null
  );
};

type GatewayPlanRefusal = "budget_exhausted" | "reply_budget_spent" | "usage_limit" | "tier_paused";

const gatewayPlanRefusalOf = async (
  response: Response,
): Promise<GatewayPlanRefusal | undefined> => {
  if (response.status !== 402 && response.status !== 429) return undefined;
  try {
    const body = (await response.clone().json()) as {
      error?: { code?: unknown };
    } | null;
    const code = body?.error?.code;
    return code === "budget_exhausted" ||
      code === "reply_budget_spent" ||
      code === "usage_limit" ||
      code === "tier_paused"
      ? code
      : undefined;
  } catch {
    return undefined;
  }
};

type PlanRefusalNotice = {
  message: string;
  code?: typeof STELLA_USAGE_LIMIT_CODE | typeof BILLING_UNAVAILABLE_CODE;
  reason?: StellaUsageLimitReason;
};

const TIER_PAUSED_NOTICE =
  "Stella's models are paused for your plan right now. Upgrade to keep going, or try again later.";
const TURN_BUDGET_SPENT_NOTICE =
  "This reply reached its spending limit before it finished. Send a message to continue.";
const ALLOWANCE_IN_USE_NOTICE =
  "Other work you have running is using what's left of your allowance. Try again when it finishes.";

const TOO_MUCH_AT_ONCE_NOTICE =
  "Your account has too much running at once. Wait a minute, then send your message again.";

// Clients show the saved model error: an allowance limit by its mark, and any other plain sentence
// under the code below. Every other refusal body would reach the person as raw JSON.
const refusalResponse = (code: string, message: string): Response =>
  Response.json({ error: { code, message, retryable: false } }, { status: 402 });

// Keeps the 429, which the engine retries by itself before the person sees anything.
const plainBusy = async (response: Response): Promise<Response> => {
  const body = (await response.json().catch(() => null)) as { error?: { code?: unknown } } | null;
  const code = body?.error?.code;
  const message =
    code === "rate_limited" || code === "concurrency_limit" ? TOO_MUCH_AT_ONCE_NOTICE : STELLA_COULDNT_ANSWER_MESSAGE;
  const retryAfter = response.headers.get("retry-after");
  return Response.json(
    { error: { code: MODEL_UNAVAILABLE_CODE, message, retryable: true } },
    { status: 429, ...(retryAfter ? { headers: { "retry-after": retryAfter } } : {}) },
  );
};

const plainRefusal = async (response: Response, requestUrl: string, notice: string): Promise<Response> => {
  const marked = await markStellaGatewayRefusal(response, requestUrl);
  if (marked !== response) return marked;
  if (response.status === 429) return plainBusy(response);
  if (response.status !== 402) return response;
  void response.body?.cancel().catch(() => undefined);
  return refusalResponse(MODEL_UNAVAILABLE_CODE, notice);
};

export abstract class OrchestratorRunTurn extends OrchestratorCliTurn {
  protected async planRefusalNotice(
    turn: ChatTurnRequest,
    refusal: GatewayPlanRefusal,
    callLimit?: StellaUsageLimit,
    callNotice = TURN_BUDGET_SPENT_NOTICE,
  ): Promise<PlanRefusalNotice> {
    const snapshot = await this.ownerGateSnapshot(turn.ownerId).catch(
      (error: unknown) => {
        log("error", "plan_refusal_snapshot_failed", {
          turnId: turn.turnId,
          message: errorMessage(error),
        });
        return undefined;
      },
    );
    log("info", "chat_turn_plan_refused", {
      turnId: turn.turnId,
      conversationId: turn.conversationId,
      refusal,
      usageLimit: (callLimit ?? snapshot?.usageLimit)?.reason ?? null,
      billingUnavailable: snapshot?.billingUnavailable === true,
    });
    if (snapshot?.billingUnavailable) {
      return { message: BILLING_UNAVAILABLE_MESSAGE, code: BILLING_UNAVAILABLE_CODE };
    }
    const usageLimit = callLimit ?? snapshot?.usageLimit;
    if (usageLimit) {
      return {
        message: usageLimit.message,
        code: STELLA_USAGE_LIMIT_CODE,
        reason: usageLimit.reason,
      };
    }
    if (refusal === "tier_paused") {
      return {
        message: TIER_PAUSED_NOTICE,
        code: STELLA_USAGE_LIMIT_CODE,
        reason: "plan_limit",
      };
    }
    if (refusal === "usage_limit") {
      return {
        message: STELLA_USAGE_LIMIT_MESSAGES.plan_limit,
        code: STELLA_USAGE_LIMIT_CODE,
        reason: "plan_limit",
      };
    }
    return { message: callNotice };
  }

  protected async journalStoppedPrompt(turn: ChatTurnRequest): Promise<void> {
    if (this.journal.hasRow(`turn:${turn.turnId}:prompt`)) return;
    const now = Date.now();
    const report = await this.wakeReport(turn);
    const promptMessage = {
      role: "user",
      content: [{ type: "text", text: report.prompt }],
      timestamp: now,
      ...(turn.originUserMessageId
        ? { originUserMessageId: turn.originUserMessageId }
        : {}),
      ...(turn.source ? { source: turn.source } : {}),
      ...journalPromptMetadata(turn.context),
      ...(turn.sentAfterSeq !== undefined
        ? { sentAfterSeq: turn.sentAfterSeq }
        : {}),
    } as AgentMessage;
    const promptPayload = await this.spillOversizePrompt(
      turn.turnId,
      promptMessage,
    );
    this.bindConversation(turn);
    const prompt = this.journal.appendMessage({
      turnId: turn.turnId,
      writer: "orchestrator",
      writerKey: `turn:${turn.turnId}:prompt`,
      role: "user",
      hidden: turn.hiddenMessage === true,
      clientMsgId: turn.clientMsgId,
      createdAt: now,
      message: promptMessage,
      ...promptPayload,
    });
    this.journal.setTurnSpan(turn.turnId, prompt.seq);
    this.publish(prompt.record);
    this.publishAgentTerminal(turn, report);
    await this.publishStagedWakeCards(turn.turnId);
  }

  protected async finishPreCanceledTurn(
    turn: ChatTurnRequest,
    cancellation: ExactTurnCancellation,
  ): Promise<Response> {
    try {
      const now = Date.now();
      const owed: OwedTerminal = {
        kind: "canceled",
        message: TERMINAL_NOTICE.canceled,
        eventSeq: await this.nextTurnEventSeq(turn.turnId),
      };
      await this.putTurnState(
        {
          turn,
          [CHAT_TURN_PHASE_KEY]: {
            s: "terminal",
            turnId: turn.turnId,
            owed,
            delivered: false,
            attempts: 0,
          } satisfies CloudTurnPhase,
        },
        [`queued:${turn.turnId}`],
      );
      this.ownerGeneration = turn.ownerGeneration;
      this.journal.upsertTurn({
        turnId: turn.turnId,
        sessionId: turn.sessionId,
        ownerId: turn.ownerId,
        lane: turn.lane,
        source: turn.source,
        clientMsgId: turn.clientMsgId,
        state: "running",
        now,
      });
      await this.journalStoppedPrompt(turn);
      this.recordTerminal(turn, "canceled", TERMINAL_NOTICE.canceled);
      await this.deliverTerminal(turn, owed);
      await this.afterTerminal(turn);
      if (!(await this.acknowledgeExactTurnCancellation(cancellation))) {
        throw new Error("Pre-admission cancellation acknowledgement was lost.");
      }
      log("info", "chat_turn_pre_admission_canceled", {
        turnId: turn.turnId,
        conversationId: turn.conversationId,
      });
      return json({ ok: false, canceled: true, preAdmission: true });
    } finally {
      await this.unregisterOwnerTurn(turn);
      await this.releaseOwnerGate(turn);
    }
  }

  protected async runTurn(
    turn: ChatTurnRequest,
    turnCancellation: TurnRetryCancellation,
    executionSignal: AbortSignal,
    enqueuedAt = performance.now(),
    admission?: {
      leaseId: string | undefined;
      generation: string | undefined;
      at: number;
    },
    resumeTurn = false,
  ): Promise<Response> {
    const enteredAt = performance.now();
    const startupTimings: Record<string, number> = {
      queueWaitMs: Math.round(enteredAt - enqueuedAt),
    };
    if (this.journal.turnState(turn.turnId)?.state === "terminal") {
      log("info", "chat_turn_duplicate_ignored", { turnId: turn.turnId });
      await this.ctx.storage.delete(`queued:${turn.turnId}`);
      return json({ ok: false, duplicate: true });
    }
    const localLease =
      await this.getTurnState<LocalTurnLease>(LOCAL_TURN_LEASE_KEY);
    if (localLease) {
      let retirementAt = localTurnRetirementDeadline(localLease);
      let waiting = retirementAt > Date.now();
      if (!waiting) {
        if (localLease.phase.s === "cancel_pending") {
          await this.cancelLocalTurn(localLease, true);
        } else if (
          (await this.expireLocalLease(localLease, false)) === "renewed"
        ) {
          waiting = true;
          retirementAt = Date.now() + LOCAL_TURN_LEASE_MS;
        }
      }
      if (waiting) {
        await this.armLocalLeaseAlarm(retirementAt);
        log("info", "chat_turn_waiting_for_local_turn", {
          turnId: turn.turnId,
          localTurnId: localLease.turnId,
          conversationId: turn.conversationId,
        });
        return json({ ok: false, queued: true }, 202);
      }
    }
    try {
      const registrationAt = performance.now();
      turn.ownerPurgeGeneration = await this.registerOwnerTurn(turn);
      startupTimings.registrationMs = Math.round(
        performance.now() - registrationAt,
      );
      const assertionAt = performance.now();
      if (
        admission?.leaseId &&
        admission.generation &&
        admission.leaseId === turn.ownerPurgeLeaseId &&
        admission.generation === turn.ownerPurgeGeneration &&
        performance.now() - admission.at < 1_000
      ) {
        assertTurnExecutionActive(turnCancellation, executionSignal);
        await this.assertOwnerFenceLeaseReceiptActive(turn);
        startupTimings.admissionReused = 1;
      } else {
        await this.assertOwnerTurn(turn);
      }
      startupTimings.ownerAssertionMs = Math.round(
        performance.now() - assertionAt,
      );
      if (turn.agentThreadControl) {
        await this.rememberCloudAgentControlReceipt(turn.agentThreadControl);
      }
    } catch (error) {
      await this.ctx.storage.delete(`queued:${turn.turnId}`);
      await this.unregisterOwnerTurn(turn);
      await this.releaseOwnerGate(turn);
      if (error instanceof OwnerPurgeFenceError) {
        log("info", "chat_turn_dropped_owner_purge", {
          turnId: turn.turnId,
          ownerId: turn.ownerId,
        });
        return json({ ok: false, purging: true });
      }
      throw error;
    }
    if (this.purged()) {
      await this.ctx.storage.delete(`queued:${turn.turnId}`);
      await this.unregisterOwnerTurn(turn);
      await this.releaseOwnerGate(turn);
      log("info", "chat_turn_dropped_deleted", { turnId: turn.turnId });
      return json({ ok: false, deleted: true });
    }
    if (this.journal.turnState(turn.turnId)?.state === "terminal") {
      log("info", "chat_turn_duplicate_ignored", { turnId: turn.turnId });
      await this.ctx.storage.delete(`queued:${turn.turnId}`);
      await this.unregisterOwnerTurn(turn);
      await this.releaseOwnerGate(turn);
      return json({ ok: false, duplicate: true });
    }
    const stale = await this.getTurnState<ChatTurnRequest>("turn");
    const stalePhase = await this.turnPhase();
    if (
      stale &&
      stale.turnId !== turn.turnId &&
      !(stalePhase?.s === "terminal" && stalePhase.delivered)
    ) {
      const interrupted: OwedTerminal = {
        kind: "failed",
        message: TERMINAL_NOTICE.interrupted,
        eventSeq: await this.nextTurnEventSeq(stale.turnId),
      };
      const owed = await this.claimTerminal(stale.turnId, interrupted);
      if (owed === interrupted) {
        this.recordTerminal(stale, "failed", TERMINAL_NOTICE.interrupted);
      }
      await this.deliverTerminal(stale, owed);
      await this.releaseOwnerGate(stale);
    }
    const reclaimed =
      stale?.turnId === turn.turnId && stalePhase?.turnId === turn.turnId
        ? stalePhase
        : null;
    const watchdogAt =
      reclaimed?.s === "running"
        ? reclaimed.watchdogAt
        : Date.now() + Math.max(1_000, turn.watchdogMs ?? CHAT_WATCHDOG_MS);
    let preCanceled: ExactTurnCancellation | null = null;
    let alreadyDecided = false;
    const claimAt = performance.now();
    await this.ctx.blockConcurrencyWhile(async () => {
      const phase = await this.turnPhase();
      if (phase?.turnId === turn.turnId && phase.s === "terminal") {
        alreadyDecided = true;
        return;
      }
      preCanceled = await this.exactTurnCancellations.matching({
        turnId: turn.turnId,
        ownerId: turn.ownerId,
        ownerGeneration: turn.ownerGeneration,
      });
      if (preCanceled) return;
      await this.armAlarmNoLaterThan(
        Math.min(watchdogAt, Date.now() + CHAT_TURN_HEARTBEAT_MS),
      );
      const running: CloudTurnPhase =
        phase?.turnId === turn.turnId && phase.s === "running"
          ? phase
          : {
              s: "running",
              turnId: turn.turnId,
              watchdogAt,
              startedAt: Date.now(),
              resumes: 0,
            };
      await this.putTurnState(
        {
          turn,
          [CHAT_TURN_PHASE_KEY]: running,
          ...(reclaimed ? {} : { [CHAT_TURN_MODEL_CAPABILITY_KEY]: null }),
        },
        [`queued:${turn.turnId}`],
      );
    });
    if (alreadyDecided) {
      log("info", "chat_turn_duplicate_ignored", { turnId: turn.turnId });
      await this.ctx.storage.delete(`queued:${turn.turnId}`);
      await this.unregisterOwnerTurn(turn);
      await this.releaseOwnerGate(turn);
      return json({ ok: false, duplicate: true });
    }
    if (preCanceled) {
      return await this.finishPreCanceledTurn(turn, preCanceled);
    }
    startupTimings.claimMs = Math.round(performance.now() - claimAt);
    this.ownerGeneration = turn.ownerGeneration;
    this.journal.upsertTurn({
      turnId: turn.turnId,
      sessionId: turn.sessionId,
      ownerId: turn.ownerId,
      lane: turn.lane,
      source: turn.source,
      clientMsgId: turn.clientMsgId,
      state: "running",
      now: Date.now(),
    });
    const started = performance.now();
    const preparationTimings: Record<string, number> = {};
    const measurePreparation = measureInto(preparationTimings);
    log("info", "chat_turn_started", {
      turnId: turn.turnId,
      conversationId: turn.conversationId,
      sessionId: turn.sessionId,
      askReceivedAt: turn.queuedAt,
      engine: turn.execution.engine,
      model: turn.execution.model,
      startupMs: Math.round(performance.now() - enteredAt),
      startupTimings,
      firstChatInIsolate: this.firstChatInIsolate,
      isolateId: this.isolateId,
      ...(this.firstChatInIsolate ? { wakeTiming: this.wakeTiming } : {}),
    });
    this.firstChatInIsolate = false;
    const assertExactTurnActive = async (): Promise<void> => {
      assertTurnExecutionActive(turnCancellation, executionSignal);
      const [stored, phase] = await Promise.all([
        this.getTurnState<ChatTurnRequest>("turn"),
        this.turnPhase(),
      ]);
      assertTurnExecutionActive(turnCancellation, executionSignal);
      if (
        phase?.s !== "running" ||
        phase.turnId !== turn.turnId ||
        stored?.turnId !== turn.turnId ||
        stored.ownerId !== turn.ownerId ||
        stored.ownerGeneration !== turn.ownerGeneration
      ) {
        throw new Error("The chat turn is no longer active.");
      }
    };
    this.currentTurnCancellation = turnCancellation;
    let subscriptionLimitNotice: string | undefined;
    let providerRejection: string | undefined;
    let gatewayRefusal: GatewayPlanRefusal | undefined;
    let callLimit: StellaUsageLimit | undefined;
    let callNotice: string | undefined;
    try {
      await assertExactTurnActive();
      this.current = {
        turnId: turn.turnId,
        execution: this.turnExecutions.get(turn.turnId),
        offerModelSwitch: sharesUserChat(turn) || (turn.lane === "wake" && turn.source === "agent-thread" && turn.hiddenMessage === true && /^ulr-\d+$/.test(turn.clientMsgId)),
      };
      const harnessExecution =
        turn.execution.engine === "anthropic" ? undefined : turn.execution;
      this.bindConversation(turn);
      if (!resumeTurn) {
        await this.emitTurnEvent(turn, "started", {}, { deferred: true });
      }
      await assertExactTurnActive();

      const canonicalPromptsWork = measurePreparation(
        "canonicalPromptsMs",
        () =>
          requireCloudContext(
            "canonical_prompt",
            this.loadCanonicalPromptsForTurn(executionSignal),
          ),
      );
      void canonicalPromptsWork.catch(() => undefined);
      const destinationsWork = measurePreparation(
        "devicesMs",
        () =>
          this.cloudHomePreparations.get(turn.turnId)?.destinations ??
          this.ownerGate(turn.ownerId)
            .devices()
            .catch(() => null),
      );
      if (!harnessExecution) {
        const execution = turn.execution;
        return await this.runPiTurn({
          turn,
          turnCancellation,
          executionSignal,
          resumeTurn,
          started,
          execution,
          capability: "",
          relayFetch: async () => {
            throw new Error("A Claude Code turn sends no model request through the gateway.");
          },
          gatewayOrigin: this.env.MODEL_GATEWAY_URL?.trim() ?? "",
          homeWork: (() => {
            const prefetched = this.cloudHomePreparations.get(turn.turnId)?.home;
            this.cloudHomePreparations.delete(turn.turnId);
            const loadHome = () => this.prepareCloudHomeContext(turn);
            return (prefetched ? prefetched.catch(loadHome) : loadHome()).then(
              (context) => {
                Object.assign(preparationTimings, context.timings);
                return context;
              },
            );
          })(),
          canonicalPromptsWork,
          destinationsWork,
          measurePreparation,
          preparationTimings,
          assertExactTurnActive,
        });
      }
      const minted = await measurePreparation("capabilitiesMs", () =>
        mintOrchestratorTurnCapability(this.env, turn, harnessExecution),
      );
      const persistedModel = resumeTurn
        ? await this.getTurnState<PersistedChatTurnModelCapability>(
            CHAT_TURN_MODEL_CAPABILITY_KEY,
          )
        : undefined;
      const reusedModel =
        persistedModel?.turnId === turn.turnId &&
        persistedModel.capability.expiresAt > watchdogAt + 60_000
          ? persistedModel.capability
          : undefined;
      let turnCapability = reusedModel ?? minted;
      if (!reusedModel) {
        await this.putTurnState({
          [CHAT_TURN_MODEL_CAPABILITY_KEY]: {
            turnId: turn.turnId,
            capability: minted,
          } satisfies PersistedChatTurnModelCapability,
        });
      }
      if (resumeTurn) {
        log("info", "chat_turn_resume_capability", {
          turnId: turn.turnId,
          modelCapabilityReused: Boolean(reusedModel),
        });
      }
      await assertExactTurnActive();

      const executionSelection = harnessExecution;
      const modelGatewayOrigin = this.env.MODEL_GATEWAY_URL?.trim() ?? "";
      const modelGateway = this.env.MODEL_GATEWAY;
      if (!modelGatewayOrigin || !modelGateway) {
        throw new Error("Model gateway is not configured.");
      }

      if (
        executionSelection.engine === "stella" &&
        !this.gatewayPreparedInInstance &&
        !this.admittedOwnerModelGrants.has(turn.turnId)
      ) {
        this.gatewayPreparedInInstance = true;
        const gatewayPreparationStartedAt = performance.now();
        this.ctx.waitUntil(
          modelGateway
            .fetch(
              new Request(new URL(GATEWAY_PREPARE_PATH, modelGatewayOrigin), {
                method: "POST",
                headers: {
                  authorization: `Bearer ${turnCapability.token}`,
                  "content-type": "application/json",
                },
                body: JSON.stringify({
                  model: executionSelection.model,
                  agentType: "orchestrator",
                }),
                signal: AbortSignal.any([
                  executionSignal,
                  AbortSignal.timeout(10_000),
                ]),
              }),
            )
            .then(async (response) => {
              await response.arrayBuffer();
              log("info", "chat_gateway_prepared", {
                turnId: turn.turnId,
                status: response.status,
                totalMs: Math.round(
                  performance.now() - gatewayPreparationStartedAt,
                ),
              });
            })
            .catch((error: unknown) => {
              log("info", "chat_gateway_preparation_failed", {
                turnId: turn.turnId,
                message: errorMessage(error),
              });
            }),
        );
      }
      const prefetchedHome = this.cloudHomePreparations.get(turn.turnId)?.home;
      const loadHome = () => this.prepareCloudHomeContext(turn);
      const homePreparation = prefetchedHome
        ? prefetchedHome.catch(loadHome)
        : loadHome();
      this.cloudHomePreparations.delete(turn.turnId);
      const measuredHomePreparation = homePreparation.then((context) => {
        Object.assign(preparationTimings, context.timings);
        return context;
      });
      void measuredHomePreparation.catch(() => undefined);
      const acquireModelGrant = (expected: LocalOwnerModelGrantExpectation) =>
        this.acquireOwnerModelGrant(expected);
      const modelGrantWork =
        executionSelection.engine === "stella"
          ? measuredHomePreparation.then(async ({ memoryPreference }) => {
              const grantPreparationStartedAt = performance.now();
              if (!turn.ownerPurgeGeneration || !turn.ownerPurgeLeaseId)
                throw new OwnerPurgeFenceError();
              const expected: LocalOwnerModelGrantExpectation = {
                ownerId: turn.ownerId,
                ownerGeneration: turn.ownerGeneration,
                conversationId: turn.conversationId,
                turnId: turn.turnId,
                leaseId: turn.ownerPurgeLeaseId,
                fenceGeneration: turn.ownerPurgeGeneration,
                memoryPolicy: memoryPreference,
              };
              const admitted = this.admittedOwnerModelGrants.get(turn.turnId);
              this.admittedOwnerModelGrants.delete(turn.turnId);
              const local = this.localOwnerModelGrants.valid(
                admitted,
                expected,
              );
              if (local) {
                log("info", "chat_model_grant_prepared", {
                  turnId: turn.turnId,
                  source: "admitted",
                  elapsedMs: Math.round(
                    performance.now() - grantPreparationStartedAt,
                  ),
                });
                return { grant: local, expected };
              }
              const acquired = await acquireModelGrant(expected);
              log("info", "chat_model_grant_prepared", {
                turnId: turn.turnId,
                source: "owner_rpc",
                elapsedMs: Math.round(
                  performance.now() - grantPreparationStartedAt,
                ),
              });
              return acquired;
            })
          : undefined;
      void modelGrantWork?.catch(() => undefined);
      const currentModelGrant = modelGrantWork && renewingOwnerModelGrant({
        initial: modelGrantWork,
        grants: this.localOwnerModelGrants,
        // Without a first grant there is nothing to renew: fail as that did.
        renew: async (last) => await (last ? acquireModelGrant(last.expected) : modelGrantWork),
      });
      const modelGrantForPhysicalRequest = async () => await currentModelGrant?.();
      const relayFetch = async (
        input: RequestInfo | URL,
        init?: RequestInit,
      ): Promise<Response> => {
        const request = new Request(input, init);
        if (new URL(request.url).pathname === GATEWAY_RESOLVE_PATH) {
          return measurePreparation("modelResolutionTransportMs", () =>
            modelGateway.fetch(request),
          );
        }
        const execute = async (physicalRequest: Request) => {
          const localGrant = await modelGrantForPhysicalRequest();
          const activeGrant = localGrant
            ? this.localOwnerModelGrants.begin(
                localGrant.grant,
                localGrant.expected,
                physicalRequest.signal,
              )
            : undefined;
          const guardedRequest = activeGrant
            ? new Request(physicalRequest, {
                signal: activeGrant.requestSignal,
              })
            : physicalRequest;
          try {
            const relayOwners =
              executionSelection.engine === "stella" &&
              turnCapability.claims.ledgerScope === "owner-relay-v2"
                ? this.env.MODEL_GATEWAY_OWNERS
                : undefined;
            const guard = (requestToGuard: Request) =>
              guardedModelFetch({
                request: requestToGuard,
                fetch: (value) =>
                  relayOwners
                    ? relayOwners
                        .get(relayOwners.idFromName(turnCapability.claims.sub))
                        .fetch(value)
                    : modelGateway.fetch(value),
                mode: activeGrant ? "authorize-before-fetch" : "gate-body",
                authorize: async () => {
                  await assertExactTurnActive();
                  const { memoryPreference } = await measuredHomePreparation;
                  if (!turn.ownerPurgeGeneration || !turn.ownerPurgeLeaseId) {
                    throw new OwnerPurgeFenceError();
                  }
                  assertTurnExecutionActive(turnCancellation, executionSignal);
                  if (activeGrant) activeGrant.assertValid();
                  else {
                    const policyStartedAt = performance.now();
                    const generation = turn.ownerPurgeGeneration;
                    const leaseId = turn.ownerPurgeLeaseId;
                    await requireCloudContext(
                      "agent_home_memory",
                      this.depthRecovery.run("turn-policy", () =>
                        this.ownerGate(turn.ownerId).assertMemoryPolicy(memoryPreference, generation, leaseId, turn.turnId),
                      ),
                    );
                    log("info", "chat_model_dispatch_prepared", {
                      turnId: turn.turnId,
                      memoryRevalidationMs: Math.round(
                        performance.now() - policyStartedAt,
                      ),
                    });
                  }
                  assertTurnExecutionActive(turnCancellation, executionSignal);
                  activeGrant?.assertValid();
                },
              });
            const response =
              executionSelection.engine === "stella"
                ? await (() => {
                    const control = this.env.MODEL_GATEWAY_CONTROL;
                    if (!control)
                      throw new Error(
                        "Model gateway cancellation is not configured.",
                      );
                    return fetchWithManagedCancellation({
                      request: guardedRequest,
                      capability: turnCapability.token,
                      control: control as ModelGatewayControl & Fetcher,
                      waitUntil: (work) => this.ctx.waitUntil(work),
                      fetch: guard,
                    });
                  })()
                : await guard(guardedRequest);
            providerRejection =
              executionSelection.engine === "provider" && !response.ok
                ? byokRejectionNotice(
                    getProviderDisplayName(executionSelection.provider),
                    response.headers.get(GATEWAY_BYOK_REJECTION_HEADER),
                  )
                : undefined;
            const limitedEngine = response.headers.get(GATEWAY_SUBSCRIPTION_LIMIT_HEADER);
            if (!response.ok || limitedEngine) {
              subscriptionLimitNotice = nativeSubscriptionLimitNotice(limitedEngine);
            }
            if (!response.ok) {
              if (executionSelection.engine === "stella") {
                gatewayRefusal =
                  (await gatewayPlanRefusalOf(response)) ?? gatewayRefusal;
              }
            }
            return activeGrant
              ? releaseOwnerModelGrantAfterBody(response, activeGrant.release)
              : response;
          } catch (error) {
            activeGrant?.release();
            throw error;
          }
        };
        if (executionSelection.engine !== "stella") return execute(request);
        // A turn starts with a share of the allowance. A long conversation can need more than that
        // for one call, so a refusal asks for a share that covers the call and sends it again.
        const current = (value: Request): Request => {
          const headers = new Headers(value.headers);
          headers.set("authorization", `Bearer ${turnCapability.token}`);
          return new Request(value, { headers });
        };
        const again = request.clone();
        const response = await execute(current(request));
        const required =
          response.status === 402
            ? budgetRequiredMicroCents(await response.clone().json().catch(() => null))
            : undefined;
        if (required === undefined) {
          void again.body?.cancel().catch(() => undefined);
          return plainRefusal(response, request.url, TURN_BUDGET_SPENT_NOTICE);
        }
        const growth = await this.ownerGate(turn.ownerId)
          .growTurnBudget({ turnId: turn.turnId, minimumMicroCents: required })
          .catch((error: unknown) => {
            log("error", "chat_turn_budget_growth_failed", { turnId: turn.turnId, message: errorMessage(error) });
            return undefined;
          });
        if (!growth || growth.budgetMicroCents <= 0) {
          void again.body?.cancel().catch(() => undefined);
          callLimit = growth?.usageLimit;
          callNotice = growth?.heldByOthers ? ALLOWANCE_IN_USE_NOTICE : STELLA_COULDNT_ANSWER_MESSAGE;
          if (!callLimit) return plainRefusal(response, request.url, callNotice);
          void response.body?.cancel().catch(() => undefined);
          return refusalResponse(STELLA_USAGE_LIMIT_CODE, markStellaUsageLimit(callLimit.reason, callLimit.message));
        }
        callLimit = undefined;
        callNotice = undefined;
        void response.body?.cancel().catch(() => undefined);
        turnCapability = await mintOrchestratorTurnCapability(
          this.env,
          { ...turn, budgetMicroCents: growth.budgetMicroCents },
          executionSelection,
        );
        await this.putTurnState({
          [CHAT_TURN_MODEL_CAPABILITY_KEY]: {
            turnId: turn.turnId,
            capability: turnCapability,
          } satisfies PersistedChatTurnModelCapability,
        });
        gatewayRefusal = undefined;
        log("info", "chat_turn_budget_grown", {
          turnId: turn.turnId,
          requiredMicroCents: required,
          budgetMicroCents: growth.budgetMicroCents,
        });
        return plainRefusal(await execute(current(again)), request.url, TURN_BUDGET_SPENT_NOTICE);
      };
      return await this.runPiTurn({
        turn,
        turnCancellation,
        executionSignal,
        resumeTurn,
        started,
        execution: harnessExecution,
        capability: turnCapability.token,
        relayFetch,
        gatewayOrigin: modelGatewayOrigin,
        homeWork: measuredHomePreparation,
        canonicalPromptsWork,
        destinationsWork,
        measurePreparation,
        preparationTimings,
        assertExactTurnActive,
      });
    } catch (error) {
      const message = errorMessage(error);
      const contextFailure = cloudContextFailure(error);
      const planNotice =
        !contextFailure && gatewayRefusal
          ? await this.planRefusalNotice(turn, gatewayRefusal, callLimit, callNotice)
          : undefined;
      const safeguard =
        error instanceof SafeguardBlockedError ? error.info : undefined;
      const terminalNotice = contextFailure
        ? CLOUD_CONTEXT_NOTICE
        : safeguard
          ? SAFEGUARD_TERMINAL_NOTICE
          : planNotice
          ? planNotice.message
          : error instanceof CliTurnFailedError && error.userMessage
            ? error.userMessage
            : error instanceof ModelUnavailableTurnError
              ? error.notice
            : (subscriptionLimitNotice ??
              providerRejection ??
              TERMINAL_NOTICE.failed);
      const terminalPayload = contextFailure
        ? {
            message: terminalNotice,
            code: contextFailure.code,
            component: contextFailure.component,
          }
        : planNotice
          ? planNotice
          : { message: terminalNotice };
      log("error", "chat_turn_failed", {
        turnId: turn.turnId,
        conversationId: turn.conversationId,
        message,
      });
      if (contextFailure) {
        log("error", "cloud_context_blocked", {
          turnId: turn.turnId,
          conversationId: turn.conversationId,
          code: contextFailure.code,
          component: contextFailure.component,
          ...(contextFailure.repairSeq !== undefined
            ? { corruptSeq: contextFailure.repairSeq }
            : {}),
        });
      }
      const failedOwed: OwedTerminal = {
        kind: "failed",
        message: terminalNotice,
        payload: terminalPayload,
        eventSeq: await this.nextTurnEventSeq(turn.turnId),
      };
      if ((await this.claimTerminal(turn.turnId, failedOwed)) === failedOwed) {
        // A turn that fails before its run begins hasn't written the person's message yet.
        if (!turn.hiddenMessage) {
          await this.journalStoppedPrompt(turn).catch((error: unknown) =>
            log("error", "failed_turn_prompt_not_saved", { turnId: turn.turnId, message: errorMessage(error) }),
          );
        }
        this.recordTerminal(
          turn,
          "failed",
          terminalNotice,
          undefined,
          safeguard,
          planNotice?.code === STELLA_USAGE_LIMIT_CODE ? planNotice.reason : undefined,
        );
        await this.deliverTerminal(turn, failedOwed);
      }
      await this.afterTerminal(turn);
      return json(
        contextFailure
          ? {
              error: "Cloud chat turn failed.",
              code: contextFailure.code,
              component: contextFailure.component,
            }
          : { error: "Cloud chat turn failed.", detail: message },
        502,
      );
    } finally {
      this.live = null;
      this.hub.endTurn(turn.turnId);
      if (this.current?.turnId === turn.turnId) this.current = null;
      if (this.currentTurnCancellation === turnCancellation) {
        this.currentTurnCancellation = undefined;
      }
      const unregisterAt = performance.now();
      await this.unregisterOwnerTurn(turn);
      const releaseAt = performance.now();
      await this.releaseOwnerGate(turn);
      log("info", "chat_turn_released", {
        turnId: turn.turnId,
        unregisterMs: Math.round(releaseAt - unregisterAt),
        releaseGateMs: Math.round(performance.now() - releaseAt),
      });
    }
  }

  protected async claimScheduledAgentStart(
    turn: ChatTurnRequest,
    reservation: NonNullable<NonNullable<ChatTurnRequest["piAgent"]>["reservation"]>,
  ): Promise<boolean> {
    const claim = unwrapRpc(
      await this.ownerGate(turn.ownerId).ownerInternal({
        name: "alwaysOn.claimStart",
        args: reservation,
        ownerGeneration: turn.ownerGeneration,
      }),
    ) as { admitted?: unknown; replayed?: unknown; reason?: unknown } | null;
    const admitted = claim?.admitted === true;
    log("info", admitted ? "pi_scheduled_agent_admitted" : "pi_scheduled_agent_refused", {
      turnId: turn.turnId,
      conversationId: turn.conversationId,
      threadId: turn.piAgent?.threadId,
      jobId: reservation.jobId,
      epoch: reservation.epoch,
      ...(admitted ? { replayed: claim?.replayed === true } : { reason: typeof claim?.reason === "string" ? claim.reason : null }),
    });
    return admitted;
  }

  protected async runPiTurn(args: {
    turn: ChatTurnRequest;
    turnCancellation: TurnRetryCancellation;
    executionSignal: AbortSignal;
    resumeTurn: boolean;
    started: number;
    execution: import("../pi-runtime.js").PiExecution;
    capability: string;
    relayFetch: typeof fetch;
    gatewayOrigin: string;
    homeWork: ReturnType<OrchestratorOwner["prepareCloudHomeContext"]>;
    canonicalPromptsWork: Promise<CanonicalPrompts>;
    destinationsWork: Promise<DevicesResponse | null>;
    measurePreparation: <T>(name: string, work: () => Promise<T>) => Promise<T>;
    preparationTimings: Record<string, number>;
    assertExactTurnActive: () => Promise<void>;
  }): Promise<Response> {
    const { turn, turnCancellation, executionSignal, assertExactTurnActive } =
      args;
    const slackTurn = isSlackConversationId(turn.conversationId);
    const [home, canonicalPrompts, destinations, pi, emailAccounts, emotes, presence, alwaysOn] = await Promise.all([
      args.homeWork,
      args.canonicalPromptsWork,
      args.destinationsWork,
      import("../pi-runtime.js"),
      slackTurn
        ? null
        : this.ownerGate(turn.ownerId)
            .ownerInternal({ name: "email.connected", args: {}, ownerGeneration: turn.ownerGeneration })
            .then((response) => (unwrapRpc(response) as { accounts?: string[] }).accounts ?? null)
            .catch(() => null),
      slackTurn
        ? null
        : import("../emotes/access.js").then(({ emoteAccessForOwner }) =>
            emoteAccessForOwner((this.env as unknown as Cloudflare.Env).DB, async () =>
              unwrapRpc(
                await this.ownerGate(turn.ownerId).ownerInternal({
                  name: "preferences.emotesEnabled",
                  args: {},
                  ownerGeneration: turn.ownerGeneration,
                }),
              ),
            ),
          ),
      slackTurn || turn.lane === "chat"
        ? undefined
        : this.ownerGate(turn.ownerId)
            .ownerInternal({ name: "presence.get", args: {}, ownerGeneration: turn.ownerGeneration })
            .then((response) => unwrapRpc(response) as UserPresence | null)
            .catch(() => undefined),
      slackTurn
        ? false
        : this.ownerGate(turn.ownerId)
            .ownerInternal({ name: "alwaysOn.active", args: {}, ownerGeneration: turn.ownerGeneration })
            .then((response) => unwrapRpc(response) === true)
            .catch(() => false),
    ]);
    await assertExactTurnActive();
    const slack = isSlackConversationId(turn.conversationId);
    const slackPrompt = slack
      ? await renderSlackSystemPrompt(
          await this.slack().workspace(),
          ownerCallFor(
            this.env,
            turn.ownerId,
            turn.ownerGeneration,
            await crewScopeForConversation(this.env, turn.conversationId),
          ),
        )
      : null;
    const skillCatalog = slack
      ? slackSkillCatalog(home.skillCatalog)
      : home.skillCatalog;
    const placed = cloudExecutionContext(
      turn,
      slack ? null : destinations,
      emailAccounts,
      emotes,
      alwaysOn,
    );
    if (!slack && gpuRentalsAvailable(this.env as unknown as Cloudflare.Env)) placed.agentGpu = true;
    const brain = slack ? null : ((await this.ctx.storage.get<PiBrainRecord>(PI_BRAIN_KEY)) ?? null);
    const placement =
      brain?.host !== "cloud"
      ? undefined
      : piBrainArrival(
          brain,
          { host: "cloud" },
          (deviceId) => destinations?.devices.find((device) => device.deviceId === deviceId)?.label,
        );
    const executionContext = placement ? { ...placed, placement } : placed;
    const locale = await this.resolveTurnLocale(turn);
    const sources: import("../pi-runtime.js").PiTurnSources =
      slackPrompt !== null
        ? {
            orchestratorPrompt: slackPrompt,
            personality: undefined,
            memory: { enabled: false },
            history: true,
            skillsCatalog: buildCloudSkillsBlock(skillCatalog) || undefined,
            executionContext,
            locale,
          }
        : {
            orchestratorPrompt: canonicalPrompts.orchestratorBody,
            personality:
              home.personalityOverride ?? canonicalPrompts.personalityBody,
            memory: pi.memoryFromDocuments(
              home.memoryPreference.memoryEnabled,
              home.memoryDocuments,
              home.memoryErasedAt,
            ),
            skillsCatalog: buildCloudSkillsBlock(skillCatalog) || undefined,
            executionContext,
            locale,
            ...(turn.standing ? { standing: turn.standing } : {}),
          };
    const modelSpec = (
      agentType: "orchestrator" | "general",
      execution: Extract<CloudExecutionSelection, { engine: "stella" }>,
    ) => piModelSpec(agentType, execution, turn.audience);
    const binding: import("../pi-runtime.js").PiTurnBinding = {
      turnId: turn.turnId,
      capability: args.capability,
      fetch: args.relayFetch,
      authority: {
        ownerId: turn.ownerId,
        ownerGeneration: turn.ownerGeneration,
        conversationId: turn.conversationId,
        audience: turn.audience,
        budgetMicroCents: turn.budgetMicroCents,
        ...(turn.lighterUntil !== undefined ? { lighterUntil: turn.lighterUntil } : {}),
        execution: args.execution,
      },
      ...(args.execution.engine === "stella"
        ? {
            stellaModels: {
              model: modelSpec("orchestrator", args.execution),
              agentModel: modelSpec("general", args.execution),
            },
          }
        : {}),
      thinkingLevel: pi.thinkingLevelFor(args.execution.reasoningEffort),
      tools: async () =>
        (
          await this.createTools(
            turn,
            this.cloudAgentHome(turn),
            skillCatalog,
            home.memoryPreference.memoryEnabled,
            home.memoryPreference.memoryEpoch,
          )
        ).catalog,
      sources,
    };
    const runtime = await this.openPiRuntime(args.gatewayOrigin);
    const unbind = await runtime.bind(binding);
    const context = pi.contextFor(executionSignal);
    let stream: Awaited<ReturnType<typeof runtime.follow>> | undefined;
    let mirrored = (await this.ctx.storage.get<number>(PI_MIRRORED_KEY)) ?? 0;
    try {
      if (turn.piAgent?.reservation && !(await this.claimScheduledAgentStart(turn, turn.piAgent.reservation))) {
        return await this.completeChatTurn(turn, "", args.started);
      }
      const report = await this.wakeReport(turn);
      const promptKey = `turn:${turn.turnId}:prompt`;
      const promptSeq =
        args.resumeTurn && this.journal.hasRow(promptKey)
          ? this.journal.selectTurnMessages(turn.turnId).rows[0]?.seq
          : await this.journalCliPrompt(turn, executionContext, report, "pi");
      if (promptSeq === undefined) {
        throw new ChatTurnNotResumableError("prompt_row");
      }
      this.live = {
        turnId: turn.turnId,
        streamId: null,
        partialText: "",
        tools: [],
      };
      void this.index
        .flush({ activity: "running", updatedAt: Date.now() })
        .catch(() => undefined);
      if (!(turn.piAgent?.ownPlan && turn.piAgent.model)) await runtime.configureRoot(binding, context);
      let persistError: string | undefined;
      const produce = (entryId: number, message: AgentMessage) => {
        const appended = this.appendProduced(turn, message, {
          writer: "orchestrator",
          writerKey: `pi:${entryId}`,
          streamId: null,
        });
        if (appended) this.publish(appended.record);
      };
      const heldReactions: Array<{ entryId: number; message: AgentMessage }> = [];
      let followed = mirrored;
      const releaseReactions = () => {
        while (heldReactions.length > 0) {
          const held = heldReactions[0]!;
          produce(held.entryId, held.message);
          heldReactions.shift();
        }
        mirrored = Math.max(mirrored, followed);
      };
      stream = await runtime.follow(
        mirrored,
        (entry) => {
          if (persistError !== undefined) return;
          const message = entry.model?.[0];
          const reaction = reactionEntryData(entry);
          if (reaction && reaction.journalSeq === undefined) {
            heldReactions.push({ entryId: entry.id, message: reactionReply(reaction, reaction.at) as unknown as AgentMessage });
          } else if (
            message &&
            (entry.kind === "pi.assistant" ||
              entry.kind === "pi.tool-result") &&
            pi.journalSeqOf(entry) === undefined &&
            !isUsageLimitReply(message)
          ) {
            try {
              produce(entry.id, message as unknown as AgentMessage);
              if (entry.kind === "pi.tool-result") releaseReactions();
            } catch (error) {
              persistError = errorMessage(error);
              this.currentPiRun?.abort();
              return;
            }
          }
          followed = Math.max(followed, entry.id);
          mirrored = Math.max(mirrored, heldReactions.length > 0 ? heldReactions[0]!.entryId - 1 : followed);
        },
        context,
        (tool) =>
          this.noteTurnTool(
            turn,
            { toolCallId: tool.toolCallId, name: tool.name, args: tool.args },
            tool.phase,
            tool.isError,
            tool.writing,
          ),
      );
      await assertExactTurnActive();
      if (turn.piAgent) {
        this.noteScheduledAgentThread(turn.piAgent.threadId);
        await runtime.scheduledAgent(
          turn.piAgent,
          turn.prompt,
          turn.turnId,
          context,
        );
        log("info", "pi_scheduled_agent_started", {
          turnId: turn.turnId,
          conversationId: turn.conversationId,
          threadId: turn.piAgent.threadId,
        });
        return await this.completeChatTurn(turn, "", args.started);
      }
      const [, images] = await Promise.all([
        runtime.importJournal(
          (afterSeq) =>
            this.archive.readRange(
              afterSeq + 1,
              Number.MAX_SAFE_INTEGER,
              PI_JOURNAL_IMPORT_BATCH,
            ),
          turn.turnId,
          context,
        ),
        this.loadChatAttachmentImages(turn, executionSignal),
      ]);
      const { root } = await runtime.open();
      const stamp = await clockStamp(root, Date.now(), turn.timeZone, context);
      const away = presenceAwayLine(presence, Date.now());
      const waiting = !turn.hiddenMessage && sharesUserChat(turn) ? waitingReportsLine(this.waitingReportLabels()) : undefined;
      const cutOff = !turn.hiddenMessage && sharesUserChat(turn) ? await noteCutOffs(this.ctx.storage, turn.turnId) : undefined;
      const text = turn.hiddenMessage
        ? report.prompt
        : `${report.prompt.replace(/\s+$/u, "")}\n\n${formatMessageRefTag(promptSeq)}`;
      const hidden = { stella: { hidden: true as const } };
      const submission = await root.submit(
        {
          type: "input",
          requestId: `turn:${turn.turnId}`,
          whenBusy: "followUp",
          content: [
            { type: "text", text, ...(turn.hiddenMessage ? hidden : {}) },
            ...(stamp ? [{ type: "text" as const, text: stamp, ...hidden }] : []),
            ...(away ? [{ type: "text" as const, text: wrapSystemReminder(away), ...hidden }] : []),
            ...(waiting ? [{ type: "text" as const, text: wrapSystemReminder(waiting), ...hidden }] : []),
            ...(cutOff ? [{ type: "text" as const, text: wrapSystemReminder(cutOff), ...hidden }] : []),
            ...(turn.context?.text
              ? [{ type: "text" as const, text: turn.context.text, ...hidden }]
              : []),
            ...(turn.attachments?.length
              ? [
                  {
                    type: "text" as const,
                    text: attachedFilesText(turn.attachments, {
                      readableHere: true,
                    }),
                  },
                ]
              : []),
            ...images,
          ],
        },
        context,
      );
      log("info", "pi_turn_submitted", {
        turnId: turn.turnId,
        conversationId: turn.conversationId,
        submissionId: submission.id,
        resumed: args.resumeTurn,
        preparationMs: Math.round(performance.now() - args.started),
        ...args.preparationTimings,
      });
      this.currentPiRun = {
        makesRoom:
          args.execution.engine !== "anthropic" && sharesUserChat(turn),
        abort: () => {
          runtime.stopClaudeCode();
          void root.abort(pi.contextFor()).catch((error: unknown) => {
            log("error", "pi_turn_abort_failed", {
              turnId: turn.turnId,
              message: errorMessage(error),
            });
          });
        },
      };
      if (executionSignal.aborted || turnCancellation.aborted) {
        this.currentPiRun.abort();
      }
      let settled: Awaited<ReturnType<typeof submission.wait>>;
      try {
        settled = await submission.wait(context);
      } catch (error) {
        if (
          turnCancellation.aborted ||
          executionSignal.aborted ||
          (await this.turnDecided(turn.turnId))
        ) {
          this.currentPiRun?.abort();
          await this.afterTerminal(turn);
          return json({ ok: false, canceled: true });
        }
        if (persistError !== undefined) {
          throw new Error(`Persisting the reply failed: ${persistError}`);
        }
        throw error;
      } finally {
        if (persistError === undefined) {
          try {
            releaseReactions();
          } catch (error) {
            log("error", "pi_reaction_persist_failed", { turnId: turn.turnId, message: errorMessage(error) });
          }
        }
      }
      if (persistError !== undefined) {
        throw new Error(`Persisting the reply failed: ${persistError}`);
      }
      if (await this.turnDecided(turn.turnId)) {
        await this.afterTerminal(turn);
        return json({ ok: false, canceled: true });
      }
      if (settled.status !== "done") {
        const failure =
          args.execution.engine === "anthropic"
            ? this.claudeCodeTransport().takeFailure(turn.turnId)
            : undefined;
        const claudeCodeFailure = failure?.reason;
        const usageLimit = claudeCodeFailure ? claudeUsageLimitOf(claudeCodeFailure) : null;
        if (usageLimit && (await this.holdForClaudeUsageLimit(turn, usageLimit, failure?.offer))) {
          return await this.completeChatTurn(turn, "", args.started);
        }
        const safeguard =
          (await runtime
            .safeguardBlock(args.execution, context)
            .catch(() => undefined)) ??
          (isSafeguardBlockText(claudeCodeFailure)
            ? runtime.safeguardInfo(args.execution)
            : undefined);
        if (safeguard) throw new SafeguardBlockedError(safeguard);
        const unavailable =
          settled.reason === "model_error" && typeof settled.detail === "string"
            ? modelUnavailableNotice(settled.detail)
            : null;
        if (unavailable) throw new ModelUnavailableTurnError(unavailable);
        const mismatchDetail =
          settled.reason === "model_error" && typeof settled.detail === "string"
            ? settled.detail
            : undefined;
        const mismatch = executionMismatchText(mismatchDetail);
        if (mismatch) {
          log("error", "chat_turn_execution_mismatch", {
            turnId: turn.turnId,
            conversationId: turn.conversationId,
            model: args.execution.model,
            detail: mismatchDetail?.slice(0, 400),
          });
          throw new ModelUnavailableTurnError(mismatch, "execution_mismatch");
        }
        throw claudeCodeFailure
          ? new CliTurnFailedError(
              `Claude Code turn failed: ${claudeCodeFailure}`,
              claudeCodeFailure,
            )
          : new Error(`Stella could not answer this turn (${settled.reason}).`);
      }
      const finalText = (await runtime.answer(settled, context)).trim();
      log("info", "pi_turn_answered", {
        turnId: turn.turnId,
        conversationId: turn.conversationId,
        wallClockMs: Math.round(performance.now() - args.started),
      });
      return await this.completeChatTurn(turn, finalText, args.started);
    } finally {
      this.currentPiRun = undefined;
      if (args.execution.engine === "anthropic") {
        this.claudeCodeTransport().takeFailure(turn.turnId);
      }
      unbind();
      await stream?.stop().catch(() => undefined);
      await this.ctx.storage
        .put(PI_MIRRORED_KEY, mirrored)
        .catch(() => undefined);
      await this.piHeartbeat().catch(() => undefined);
      await runtime
        .publishCheckpoint(
          () =>
            this.journal.recentTurnIds("orchestrator", CHECKPOINT_TURN_SCAN),
          (summary, firstKept) =>
            this.storeJournalCheckpoint(summary, firstKept),
          pi.contextFor(),
        )
        .catch((error: unknown) =>
          log("error", "journal_checkpoint_publish_failed", {
            message: errorMessage(error),
          }),
        );
      await this.placeBrainHandoff(
        turn.turnId,
        turnCancellation.aborted || executionSignal.aborted,
      );
    }
  }
}

const WAITING_REPORT_NAMES = 8;
/** One hidden line when helper reports arrived but are answered after this message. */
const waitingReportsLine = (labels: readonly string[]): string | undefined => {
  if (labels.length === 0) return undefined;
  const named = labels.slice(0, WAITING_REPORT_NAMES).join("; ");
  const more = labels.length > WAITING_REPORT_NAMES ? `, and ${labels.length - WAITING_REPORT_NAMES} more` : "";
  return `${labels.length} helper report${labels.length === 1 ? " has" : "s have"} arrived and will each be answered right after this message, so their text isn't in this conversation yet: ${named}${more}.`;
};
