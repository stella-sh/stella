import type { ManagedModelAudience } from "@stella/contracts/gateway/capability";
import type {
  OwnerEvent,
  ThreadSpawnedEvent,
  TurnStartedEvent,
} from "@stella/contracts/turn-plane/owner-events";
import type { OwnerSnapshot } from "@stella/contracts/turn-plane/owner-snapshot";
import {
  TURN_PLANE_PROTOCOL,
  isAgentWorkspaceSize,
  type CloudAgentTurnStartRequest,
  type CloudAgentTurnStartResponse,
  type CloudTurnSource,
} from "@stella/contracts/turn-plane/turn-start";

import type { ExactTurnCancellation } from "../execution-placement-turn-cancellation.js";
import {
  executionUnavailableMessage,
  snapshotAllowsExecution,
} from "../owner-gate.js";
import {
  startTurnExecution,
  type TurnExecution,
  type TurnExecutionContext,
} from "../turn-cancellation.js";
import { releaseAgentContainerSlot, returnAgentSpare } from "../agent-container.js";
import { ownerGateStub } from "../rpc-release.js";
import { agentSandboxId, agentTurnSessionId } from "../workspace.js";
import { orchestratorContainer } from "./session-sandbox.js";
import { agentContainerSize } from "../agent-container.js";
import { initialInstanceSize } from "../instance-size.js";
import type { AgentSpareClaim } from "../owner-gate/types.js";
import type { BuildSessionInternals } from "./host.js";
import { AgentTurnAuthorityLostError } from "./shared/errors.js";
import {
  AGENT_RECOVERY_PENDING_KEY,
  AGENT_THREAD_SANDBOX_KEY,
  AGENT_TURN_HEARTBEAT_MS,
  AGENT_WATCHDOG_DEADLINE_KEY,
  BUILD_SESSION_CONTAINER_SIZE_KEYS,
  LAST_ACCEPTED_TURN_KEY,
  type LastAcceptedTurn,
  agentLivenessWindowMs,
  agentRecoveryIdentity,
  CLOUD_TURN_SOURCES,
  OWNER_GATE_REFUSAL_STATUS,
  agentExecutionMarkerKey,
  builderFallbackTranscriptKey,
  errorMessage,
  durableTurnRecord,
  exactTurnIdentityMatches,
  json,
  log,
} from "./shared/keys.js";
import { storeOrchestratorCliSpec } from "../orchestrator-cli-turn-store.js";
import type {
  AgentExecutionMarker,
  BuilderFallbackTranscript,
  PendingTerminal,
  TurnRequest,
} from "./shared/types.js";

export type AdmissionHost = Pick<
  BuildSessionInternals,
  | "ctx"
  | "env"
  | "agentTurnExecutions"
  | "builderFallbackRecoveries"

  | "exactTurnCancellations"
  | "acknowledgeExactAgentTurnCancellation"
  | "agentTurnAccepted"
  | "deleteTurnStoragePreservingExactCancellations"
  | "deliverTerminal"
  | "deliverOwnerEventsDurable"
  | "exactAgentExecutionMarker"
  | "mutateExactTurn"
  | "ownerEventBase"
  | "ownerGateFor"
  | "ownsExactTurn"
  | "quiesceCurrentAgentSession"
  | "redeliverOrphan"
  | "releaseOwnerGate"
  | "runAdoptedAgentTurn"
  | "runRestartedAgentTurn"
  | "runAgentTurn"
  | "runContainerAgentTurn"
  | "startAgentTurn"
  | "terminateCurrentAgentSession"
  | "trackTurn"
  | "unregisterTurn"
>;

export const turnRequestFromAgentStart = (
  start: CloudAgentTurnStartRequest,
): TurnRequest => ({
  kind: "agent",
  ownerId: start.ownerId,
  ownerGeneration: start.ownerGeneration,
  appId: "agent",
  conversationId: start.conversationId,
  threadId: start.threadId,
  agentDepth: start.agentDepth,
  turnId: start.turnId ?? crypto.randomUUID(),
  attemptGeneration: start.attemptGeneration,
  prompt: start.prompt,
  description: start.description,
  execution: start.execution,
  audience: start.audience as ManagedModelAudience,
  budgetMicroCents: start.budgetMicroCents,
  source: start.source,
  ...(start.clientMsgId ? { clientMsgId: start.clientMsgId } : {}),
  ...(start.parentTurnId ? { parentTurnId: start.parentTurnId } : {}),
  ...(start.parentThreadId ? { parentThreadId: start.parentThreadId } : {}),
  ...(start.originDeviceId ? { originDeviceId: start.originDeviceId } : {}),
  ...(start.originConversationId
    ? { originConversationId: start.originConversationId }
    : {}),
  ...(isAgentWorkspaceSize(start.workspace) ? { workspace: start.workspace } : {}),
  ...(start.agentRole === "orchestrator" && start.orchestratorCli
    ? { agentRole: start.agentRole, orchestratorCli: start.orchestratorCli }
    : {}),
});

export const startAgentTurn = (
  host: AdmissionHost,
  turn: TurnRequest,
  sandboxId: string | undefined,
): Promise<void> => {
  const existing = host.agentTurnExecutions.get(turn.turnId);
  if (existing) return existing.settled;
  const execution = startTurnExecution({
    work: (context) => host.runAgentTurn(turn, sandboxId, context),
    ...executionHooks(host, turn),
  });
  return trackAgentExecution(host, turn, execution);
};

const executionHooks = (host: AdmissionHost, turn: TurnRequest) => ({
  onInterrupt: () =>
    host.builderFallbackRecoveries.has(turn.turnId)
      ? host.quiesceCurrentAgentSession(turn)
      : host.terminateCurrentAgentSession(turn),
  // createSession() may ignore AbortSignal and resolve after the immediate destroy.
  afterInterrupt: () =>
    host.builderFallbackRecoveries.has(turn.turnId)
      ? host.quiesceCurrentAgentSession(turn)
      : host.terminateCurrentAgentSession(turn),
});

const trackAgentExecution = (
  host: AdmissionHost,
  turn: TurnRequest,
  execution: TurnExecution<void>,
): Promise<void> => {
  host.agentTurnExecutions.set(turn.turnId, execution);
  const tracked = host.trackTurn(turn.turnId, execution.settled);
  const clear = () => {
    if (host.agentTurnExecutions.get(turn.turnId) === execution) {
      host.agentTurnExecutions.delete(turn.turnId);
    }
  };
  void tracked.then(clear, clear);
  return tracked;
};

/**
 * A fresh instance (a deploy, or a reset) holds no in-memory execution for a turn
 * whose executor may still be running in its container. It takes that executor
 * back before serving anything, so the executor's broker calls stay answered and
 * the turn finishes through the same result path. Runs inside the constructor's
 * blockConcurrencyWhile: storage reads only, no remote calls.
 */
export const adoptRunningAgentTurn = async (
  host: AdmissionHost,
): Promise<void> => {
  const loaded = await host.ctx.storage.get<unknown>([
    "turn",
    "terminal",
    "pendingTerminal",
    AGENT_RECOVERY_PENDING_KEY,
  ]);
  const turn = loaded.get("turn") as TurnRequest | undefined;
  const terminal = loaded.get("terminal") as boolean | undefined;
  const pendingTerminal = loaded.get("pendingTerminal") as PendingTerminal | undefined;
  const recoveryPending = loaded.get(AGENT_RECOVERY_PENDING_KEY) as string | undefined;
  if (
    !turn ||
    turn.kind !== "agent" ||
    !turn.threadId ||
    !turn.turnBrokerRoute ||
    !Number.isSafeInteger(turn.attemptGeneration) ||
    terminal === true ||
    pendingTerminal ||
    recoveryPending === agentRecoveryIdentity(turn) ||
    (turn.agentRole !== "orchestrator" && turn.execution?.engine === "stella") ||
    host.agentTurnExecutions.has(turn.turnId)
  ) {
    return;
  }
  const [marker, fallbackJournal] = await Promise.all([
    host.exactAgentExecutionMarker(turn).catch(() => undefined),
    host.ctx.storage.get<BuilderFallbackTranscript>(
      builderFallbackTranscriptKey(turn.turnId, turn.attemptGeneration!),
    ),
  ]);
  if (fallbackJournal) return;
  if (!marker) {
    const [sandboxId, watchdogDeadlineAt] = await Promise.all([
      host.ctx.storage.get<string>("sandboxId"),
      host.ctx.storage.get<number>(AGENT_WATCHDOG_DEADLINE_KEY),
    ]);
    if (
      !sandboxId ||
      typeof watchdogDeadlineAt !== "number" ||
      watchdogDeadlineAt <= Date.now()
    ) {
      return;
    }
    // No executor was recorded. The session may have restarted between starting it
    // and recording it, so the restart takes back one that is running and sets the
    // turn up again only when none started.
    log("info", "agent_turn_setup_restarted", {
      turnId: turn.turnId,
      threadId: turn.threadId,
      attemptGeneration: turn.attemptGeneration,
    });
    const restarted = startTurnExecution({
      work: (context) => host.runRestartedAgentTurn(turn, sandboxId, context),
      ...executionHooks(host, turn),
    });
    host.ctx.waitUntil(
      trackAgentExecution(host, turn, restarted).catch(() => undefined),
    );
    return;
  }
  log("info", "agent_turn_adoption_started", {
    turnId: turn.turnId,
    threadId: turn.threadId,
    attemptGeneration: turn.attemptGeneration,
  });
  const execution = startTurnExecution({
    work: (context) => host.runAdoptedAgentTurn(turn, marker, context),
    ...executionHooks(host, turn),
  });
  host.ctx.waitUntil(
    trackAgentExecution(host, turn, execution).catch(() => undefined),
  );
};

export const admitAgentTurnThroughOwnerGate = async (
  host: AdmissionHost,
  turn: TurnRequest,
): Promise<
  { ok: true; snapshot?: OwnerSnapshot } | { ok: false; response: Response }
> => {
  // Trusted internal callers setting HEADER_GATE_ADMITTED already admitted this turn
  // through OwnerGate, verified plan/execution eligibility, and populated audience/budget.
  if (turn.gateAdmittedByCaller) {
    return { ok: true };
  }
  const gate = host.ownerGateFor(turn.ownerId);
  const admission = await gate.admit({
    lane: "agent",
    turnId: turn.turnId,
    conversationId: turn.conversationId ?? "",
    expectedGeneration: turn.ownerGeneration,
  });
  if (!admission.ok) {
    return {
      ok: false,
      response: Response.json(
        {
          error: admission.message,
          code: admission.code,
          retryable: admission.retryable,
          ...(admission.retryAfterMs !== undefined
            ? { retryAfterMs: admission.retryAfterMs }
            : {}),
        },
        {
          status: OWNER_GATE_REFUSAL_STATUS[admission.code],
          headers: { "cache-control": "no-store" },
        },
      ),
    };
  }
  const snapshot = admission.snapshot;
  if (
    turn.execution &&
    !snapshotAllowsExecution(snapshot, turn.execution)
  ) {
    await host.releaseOwnerGate(turn);
    return {
      ok: false,
      response: json(
        {
          error: executionUnavailableMessage(turn.execution),
        },
        409,
      ),
    };
  }
  turn.audience = snapshot.allowance.audience;
  turn.budgetMicroCents = snapshot.allowance.budgetMicroCents;
  return { ok: true, snapshot };
};

export const agentTurnAccepted = (
  host: AdmissionHost,
  turn: TurnRequest,
  replayed: boolean,
  extra: Record<string, unknown> = {},
): Response => {
  const body: CloudAgentTurnStartResponse = {
    protocol: TURN_PLANE_PROTOCOL,
    threadId: turn.threadId ?? "",
    turnId: turn.turnId,
    attemptGeneration: turn.attemptGeneration ?? 1,
    accepted: true,
    replayed,
  };
  return json({ ...body, ...extra }, 202);
};

const projectAgentTurnStart = async (
  host: AdmissionHost,
  turn: TurnRequest,
): Promise<void> => {
  if (turn.agentRole === "orchestrator") return;
  const attemptGeneration = turn.attemptGeneration ?? 1;
  const createdAt = Date.now();
  const source = CLOUD_TURN_SOURCES.includes(turn.source as CloudTurnSource)
    ? (turn.source as CloudTurnSource)
    : undefined;
  const events: OwnerEvent[] = [
    {
      ...host.ownerEventBase(turn, turn.turnId),
      kind: "turn.started",
      turnId: turn.turnId,
      turnKind: "agent",
      conversationId: turn.conversationId ?? "",
      sessionId: turn.threadId ?? "",
      lane: "agent",
      ...(source ? { source } : {}),
      ...(turn.clientMsgId ? { clientMsgId: turn.clientMsgId } : {}),
      threadId: turn.threadId ?? "",
      attemptGeneration,
      agentType: "general",
      execution: turn.execution!,
      prompt: turn.prompt,
      createdAt,
    } satisfies TurnStartedEvent,
  ];
  if (attemptGeneration === 1 && !turn.gateAdmittedByCaller) {
    events.push({
      ...host.ownerEventBase(turn, `${turn.threadId}:${attemptGeneration}`),
      kind: "thread.spawned",
      threadId: turn.threadId ?? "",
      conversationId: turn.conversationId ?? "",
      parentTurnId: turn.parentTurnId ?? turn.turnId,
      ...(turn.parentThreadId ? { parentThreadId: turn.parentThreadId } : {}),
      agentDepth: turn.agentDepth,
      attemptGeneration,
      description: turn.description ?? "",
      prompt: turn.prompt,
      execution: turn.execution!,
      placement: "cloud",
      ...(turn.originDeviceId ? { originDeviceId: turn.originDeviceId } : {}),
      ...(turn.originConversationId
        ? { originConversationId: turn.originConversationId }
        : {}),
      ...(turn.workspace ? { workspace: turn.workspace } : {}),
      createdAt,
    } satisfies ThreadSpawnedEvent);
  }
  await host.deliverOwnerEventsDurable(events);
};

/**
 * A new agent thread's first turn asks for the owner's spare, unless the owner gate already did at the dispatch. The
 * gate decides whether it fits; the next one boots once the turn is accepted.
 */
const claimTaskSpare = async (
  host: Pick<BuildSessionInternals, "ctx" | "env">,
  turn: TurnRequest,
): Promise<AgentSpareClaim | null> => {
  // A thread raised to a larger size after running out of memory keeps that size.
  const asked = initialInstanceSize({ workspace: turn.workspace });
  const size =
    asked === initialInstanceSize({})
      ? await agentContainerSize(host.ctx.storage, BUILD_SESSION_CONTAINER_SIZE_KEYS, asked)
      : asked;
  const conversationId = turn.conversationId ?? turn.originConversationId;
  return await ownerGateStub(host.env.OWNER_GATES, turn.ownerId)
    .claimSpare({
      purpose: "task",
      ...(conversationId ? { conversationId } : {}),
      size,
      attempt: turn.attemptGeneration ?? 1,
    })
    .catch(() => null);
};

export const acceptAgentTurn = async (
  host: AdmissionHost,
  turn: TurnRequest,
  timing?: { receivedAt: number; admitMs: number; fenceMs: number },
): Promise<Response> => {
  const acceptStarted = performance.now();
  type Admission =
    | { response: Response }
    | {
        kind: "pre_canceled";
        cancellation: ExactTurnCancellation;
        ownsStorage: boolean;
      }
    | {
        kind: "start";
        sandboxId?: string;
        orphan?: PendingTerminal;
        orphanTurn?: TurnRequest;
      };
  const spareStarted = performance.now();
  const initialStorage = turn.threadId
    ? await host.ctx.storage.get<unknown>([AGENT_THREAD_SANDBOX_KEY, "turn"])
    : undefined;
  const pinnedContainerId = initialStorage?.get(AGENT_THREAD_SANDBOX_KEY) as
    | string
    | undefined;
  const existingTurn = initialStorage?.get("turn");
  // An orchestrator whose container is asleep pins the owner's spare first; a
  // new agent thread's first turn claims it below. An agent thread is pinned to
  // its container on its first turn, so an unpinned one has never run here.
  const orchestratorContainerId =
    turn.threadId && turn.agentRole === "orchestrator"
      ? await orchestratorContainer(host, { ...turn, threadId: turn.threadId })
      : undefined;
  const claimsSpare =
    Boolean(turn.threadId) &&
    turn.agentRole !== "orchestrator" &&
    !pinnedContainerId &&
    !existingTurn;
  const releasePreclaimedSlot = async () => {
    if (turn.preclaimed?.acquiredSandboxId) {
      await releaseAgentContainerSlot(
        host.env,
        turn.ownerId,
        turn.preclaimed.acquiredSandboxId,
        turn.preclaimed.slotHolder ?? agentTurnSessionId(turn.turnId),
      );
    }
  };
  // A spare the dispatch claimed is run on only once the gate confirms it. The gate refuses once the dispatch gave the
  // spare back (it gave up on this turn after an ambiguous send, and the gate may have stopped the spare or offered it
  // again), so the turn is refused too. If the gate can't be asked, the turn starts as if no spare were ready and leaves
  // the claim alone: an unused spare stops on its own when idle.
  const preclaimedSpare =
    claimsSpare && turn.preclaimed?.spareAttemptedByCaller ? (turn.preclaimed.spareClaim ?? null) : null;
  const preclaimedConfirm = preclaimedSpare
    ? await ownerGateStub(host.env.OWNER_GATES, turn.ownerId)
        .confirmSpare(preclaimedSpare)
        .then((confirmed) => (confirmed ? ("confirmed" as const) : ("returned" as const)), () => "unknown" as const)
    : undefined;
  if (preclaimedConfirm === "returned") {
    await host.unregisterTurn(turn);
    await releasePreclaimedSlot();
    await host.releaseOwnerGate(turn);
    log("info", "agent_turn_spare_returned", { threadId: turn.threadId ?? null, turnId: turn.turnId });
    return json({ accepted: false, reason: "spare_returned" }, 409);
  }
  const spareConfirmed = preclaimedConfirm === "confirmed";
  const spareClaim = claimsSpare
    ? turn.preclaimed?.spareAttemptedByCaller
      ? spareConfirmed
        ? preclaimedSpare
        : null
      : await claimTaskSpare(host, turn)
    : null;
  const spareClaimMs = Math.round(performance.now() - spareStarted);
  const spareContainerId = spareClaim?.sandboxId ?? null;
  const agentContainerId = turn.threadId
    ? (orchestratorContainerId ??
      pinnedContainerId ??
      spareContainerId ??
      (await agentSandboxId(turn.ownerId, turn.threadId)))
    : undefined;
  const storageStarted = performance.now();
  const admission = await host.ctx.blockConcurrencyWhile(
    async (): Promise<Admission> => {
      const current = await host.ctx.storage.get<TurnRequest>("turn");
      if (current?.kind === "agent") {
        const exactReplay = exactTurnIdentityMatches(current, turn);
        if (current.turnId !== turn.turnId) {
          const currentCancellation =
            await host.exactTurnCancellations.matching({
              turnId: current.turnId,
              ownerId: current.ownerId,
              ownerGeneration: current.ownerGeneration,
              attemptGeneration: current.attemptGeneration,
            });
          if (currentCancellation?.state === "pending") {
            return {
              response: json(
                {
                  accepted: false,
                  reason: "cancellation_join_pending",
                  currentTurnId: current.turnId,
                },
                409,
              ),
            };
          }
        }
        const currentAttempt = current.attemptGeneration;
        const [executionMarker, fallbackJournal] =
          Number.isSafeInteger(currentAttempt)
            ? await Promise.all([
                host.ctx.storage.get<AgentExecutionMarker>(
                  agentExecutionMarkerKey(current.turnId, currentAttempt!),
                ),
                host.ctx.storage.get<BuilderFallbackTranscript>(
                  builderFallbackTranscriptKey(current.turnId, currentAttempt!),
                ),
              ])
            : [undefined, undefined];
        const locallyRunning = host.agentTurnExecutions.has(current.turnId);
        if (locallyRunning || executionMarker || fallbackJournal) {
          if (!locallyRunning) {
            await host.ctx.storage.setAlarm(Date.now() + 1_000);
          }
          return {
            response: exactReplay
              ? host.agentTurnAccepted(turn, true, {
                  recovering: !locallyRunning,
                })
              : json(
                  {
                    accepted: false,
                    reason: "previous_turn_recovering",
                    currentTurnId: current.turnId,
                  },
                  409,
                ),
          };
        }
      }
      const cancellation = await host.exactTurnCancellations.matching({
        turnId: turn.turnId,
        ownerId: turn.ownerId,
        ownerGeneration: turn.ownerGeneration,
        attemptGeneration: turn.attemptGeneration,
      });
      if (cancellation) {
        const ownsStorage = !current || current.turnId === turn.turnId;
        if (ownsStorage && cancellation.state === "pending") {
          await host.ctx.storage.put({
            turn: durableTurnRecord(turn),
            turnId: turn.turnId,
            terminal: false,
            terminalDelivered: false,
            alarmAttempts: 0,
            alarmReconcile: false,
          });
        }
        return {
          kind: "pre_canceled",
          cancellation,
          ownsStorage,
        };
      }
      const pinned = await host.ctx.storage.get<string>(AGENT_THREAD_SANDBOX_KEY);
      const sandboxId = pinned ?? agentContainerId;
      const orphan =
        await host.ctx.storage.get<PendingTerminal>("pendingTerminal");
      const orphanTurn = orphan
        ? await host.ctx.storage.get<TurnRequest>("turn")
        : undefined;
      if (turn.orchestratorCli) {
        storeOrchestratorCliSpec(
          host.ctx.storage.sql,
          {
            turnId: turn.turnId,
            attemptGeneration: turn.attemptGeneration!,
          },
          turn.orchestratorCli,
        );
      }
      const watchdogDeadlineAt =
        Date.now() + agentLivenessWindowMs(turn);
      await host.ctx.storage.put({
        ...(sandboxId ? { sandboxId } : {}),
        ...(!pinned && turn.threadId && turn.agentRole !== "orchestrator" && sandboxId
          ? { [AGENT_THREAD_SANDBOX_KEY]: sandboxId }
          : {}),
        [LAST_ACCEPTED_TURN_KEY]: {
          ownerId: turn.ownerId,
          ownerGeneration: turn.ownerGeneration,
          turnId: turn.turnId,
          attemptGeneration: turn.attemptGeneration ?? 1,
        } satisfies LastAcceptedTurn,
        [AGENT_WATCHDOG_DEADLINE_KEY]: watchdogDeadlineAt,
        turn: durableTurnRecord(turn),
        turnId: turn.turnId,
        terminal: false,
        terminalDelivered: false,
        alarmAttempts: 0,
        alarmReconcile: false,
      });
      await host.ctx.storage.delete([
        "pendingTerminal",
        AGENT_RECOVERY_PENDING_KEY,
      ]);
      await host.ctx.storage.setAlarm(
        Math.min(watchdogDeadlineAt, Date.now() + AGENT_TURN_HEARTBEAT_MS),
      );
      return {
        kind: "start",
        ...(sandboxId ? { sandboxId } : {}),
        orphan,
        orphanTurn,
      };
    },
  );
  const candidateSpareClaim =
    spareClaim ?? (preclaimedConfirm === "unknown" ? null : (turn.preclaimed?.spareClaim ?? null));
  const isReplayAccepted = "response" in admission && admission.response.ok;
  const spareUsed =
    Boolean(candidateSpareClaim) &&
    "kind" in admission &&
    admission.kind === "start" &&
    admission.sandboxId === candidateSpareClaim!.sandboxId;
  let confirmSpare: Promise<unknown> | undefined;
  if (!isReplayAccepted) {
    if (spareUsed && candidateSpareClaim) {
      // A spare the dispatch claimed was confirmed before admission.
      if (!spareConfirmed) {
        confirmSpare = ownerGateStub(host.env.OWNER_GATES, turn.ownerId)
          .confirmSpare(candidateSpareClaim)
          .catch(() => false);
      }
    } else if (candidateSpareClaim) {
      host.ctx.waitUntil(
        returnAgentSpare(host.env, turn.ownerId, candidateSpareClaim).catch(
          () => undefined,
        ),
      );
    }
    // A task starting boots the owner's next spare (the gate allows it: this task just made them a recent task user),
    // whether or not it got this one. Only here, once the turn is accepted: a dispatch that never gets this far boots
    // none.
    if ("kind" in admission && admission.kind === "start" && claimsSpare) {
      host.ctx.waitUntil(
        ownerGateStub(host.env.OWNER_GATES, turn.ownerId)
          .warmSpare({ purpose: "task", trigger: "task" })
          .catch(() => undefined),
      );
    }
  }
  if ("response" in admission) {
    if (!admission.response.ok) {
      await host.unregisterTurn(turn);
      await releasePreclaimedSlot();
      await host.releaseOwnerGate(turn);
    }
    return admission.response;
  }
  if (admission.kind === "pre_canceled") {
    if (admission.cancellation.state === "pending") {
      const delivered = await host.deliverTerminal(turn, {
        turnId: turn.turnId,
        attemptGeneration: turn.attemptGeneration!,
        kind: "canceled",
        payload: { message: "Stopped. Nothing was changed." },
        threadError: "The agent was stopped.",
      });
      if (delivered) {
        if (
          !(await host.acknowledgeExactAgentTurnCancellation(
            admission.cancellation,
          ))
        ) {
          await host.unregisterTurn(turn);
          await releasePreclaimedSlot();
          return json(
            {
              accepted: false,
              canceled: true,
              reason: "cancellation_acknowledgement_lost",
            },
            503,
          );
        }
        if (admission.ownsStorage && (await host.ownsExactTurn(turn))) {
          await host.deleteTurnStoragePreservingExactCancellations(turn, true);
        }
      }
    }
    await host.unregisterTurn(turn);
    await releasePreclaimedSlot();
    await host.releaseOwnerGate(turn);
    return host.agentTurnAccepted(turn, false, {
      canceled: true,
      preAdmission: true,
      durable: true,
    });
  }
  if (
    turn.preclaimed?.acquiredSandboxId &&
    admission.sandboxId !== turn.preclaimed.acquiredSandboxId
  ) {
    await releasePreclaimedSlot();
  }
  const { orphan, orphanTurn } = admission;
  const { sandboxId } = admission;
  if (
    orphan &&
    orphanTurn &&
    orphan.turnId === orphanTurn.turnId &&
    orphan.turnId !== turn.turnId
  ) {
    host.ctx.waitUntil(
      host
        .trackTurn(orphanTurn.turnId, host.redeliverOrphan(orphanTurn, orphan))
        .catch(() => undefined),
    );
  }
  const storageMs = Math.round(performance.now() - storageStarted);
  // Kick off the container turn immediately so container slot acquisition and
  // boot/adoption overlap with durable owner-event projection.
  host.ctx.waitUntil(
    host.startAgentTurn(turn, sandboxId).catch(() => undefined),
  );
  const projectStarted = performance.now();
  await Promise.all([
    projectAgentTurnStart(host, turn),
    confirmSpare ?? Promise.resolve(),
  ]);
  const projectStartMs = Math.round(performance.now() - projectStarted);
  log("info", "agent_turn_admitted", {
    conversationId: turn.conversationId ?? null,
    threadId: turn.threadId ?? null,
    turnId: turn.turnId,
    role: turn.agentRole ?? "agent",
    attemptGeneration: turn.attemptGeneration ?? 1,
    sandbox: sandboxId?.slice(0, 16) ?? null,
    spareClaimed: Boolean(spareContainerId && sandboxId === spareContainerId),
    receivedAt: timing?.receivedAt ?? Date.now(),
    admitMs: timing?.admitMs ?? 0,
    fenceMs: timing?.fenceMs ?? 0,
    spareClaimMs,
    storageMs,
    projectStartMs,
    totalMs:
      (timing?.admitMs ?? 0) +
      (timing?.fenceMs ?? 0) +
      Math.round(performance.now() - acceptStarted),
  });
  return host.agentTurnAccepted(turn, false);
};

export const runAgentTurn = async (
  host: AdmissionHost,
  turn: TurnRequest,
  sandboxId: string | undefined,
  execution: TurnExecutionContext,
): Promise<void> => {
  execution.assertActive();
  if (!sandboxId) throw new AgentTurnAuthorityLostError();
  await host.runContainerAgentTurn(turn, sandboxId, execution);
};
