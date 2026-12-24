import { MAX_AGENT_DEPTH, type AgentLineage } from "@stella/contracts/agent-depth";
import { storedAgentStatusOf, type StoredAgentStatus } from "@stella/contracts/agent-status";
import type { CloudExecutionSelection } from "@stella/contracts/agent-engine";
import { withAgentViews } from "@stella/contracts/backend/agent-reports";
import type { ManagedModelAudience } from "@stella/contracts/gateway/capability";
import {
  OWNER_EVENT_VERSION,
  type ThreadSpawnedEvent,
} from "@stella/contracts/turn-plane/owner-events";
import {
  TURN_PLANE_PROTOCOL,
  type CloudAgentTurnSource,
  type AgentWorkspaceSize,
  type CloudAgentTurnStartRequest,
  type CloudAgentTurnStartResponse,
} from "@stella/contracts/turn-plane/turn-start";
import { CLOUD_SANDBOX_SUBSCRIPTION_REQUIRED_MESSAGE } from "@stella/contracts/backend/billing";
import type {
  OwnerGateAdmission,
  OwnerGateAdmitAgentStartInput,
  OwnerGateAdmitAgentStartResult,
  PreclaimedAgentStart,
} from "./owner-gate.js";
import {
  executionUnavailableMessage,
  snapshotAllowsCloudSandbox,
  snapshotAllowsExecution,
} from "./owner-gate.js";
import { releaseAgentContainerSlot, returnAgentSpare } from "./agent-container.js";
import { ownerFenceClient } from "./owner-fence-client.js";
import { ownerGateStub } from "./rpc-release.js";
import { agentTurnSessionId } from "./workspace.js";
import { parseCloudExecutionSelection } from "./turn-start-request.js";
import { sha256Hex } from "./hash.js";
import { CloudAgentCapError, checkContainerCaps } from "./container-cap.js";

export const CLOUD_AGENT_DEPTH_LIMIT_ERROR =
  `Task depth limit reached (${MAX_AGENT_DEPTH}). Complete work in the current task instead of creating another subtask.`;

export type CloudAgentControlStatus = StoredAgentStatus;

const controlStatusOf = storedAgentStatusOf;

export type CloudAgentControlReceipt = {
  lifecycleReport?: string;
  threadId: string;
  attemptGeneration: number;
  threadUpdatedAt: number;
  status: CloudAgentControlStatus;
  turnId?: string;
  execution?: CloudExecutionSelection;
  description?: string;
  executorDeviceId?: string;
};

export type CloudAgentToolKind = "spawn_agent" | "send_message" | "stop_agent";

export type CloudAgentToolOutcome = {
  kind: CloudAgentToolKind;
  fingerprint: string;
  control: CloudAgentControlReceipt;
  disposition?:
    | "stopped"
    | "pending"
    | "already_terminal"
    | "steered"
    | "resumed";
};

export type CloudAgentControlStorage = Pick<
  DurableObjectStorage,
  "get" | "put"
>;

const CLOUD_AGENT_CONTROL_PREFIX = "cloudAgentControl:";
const CLOUD_AGENT_TOOL_OUTCOME_PREFIX = "cloudAgentToolOutcome:";
const CLOUD_AGENT_DESCRIPTION_CHARS = 200;

export const cloudAgentControlKey = (threadId: string): string =>
  `${CLOUD_AGENT_CONTROL_PREFIX}${threadId}`;

export const cloudAgentToolOutcomeKey = (
  turnId: string,
  toolCallId: string,
): string => `${CLOUD_AGENT_TOOL_OUTCOME_PREFIX}${turnId}:${toolCallId}`;

export const isCloudAgentControlActive = (
  status: CloudAgentControlStatus,
): boolean => status === "running";

export const normalizeCloudAgentControlReceipt = (
  value: unknown,
): CloudAgentControlReceipt | null => {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const candidate = value as Partial<CloudAgentControlReceipt>;
  const threadId =
    typeof candidate.threadId === "string" ? candidate.threadId.trim() : "";
  if (
    !threadId ||
    threadId.length > 256 ||
    !Number.isSafeInteger(candidate.attemptGeneration) ||
    candidate.attemptGeneration! < 1 ||
    !Number.isSafeInteger(candidate.threadUpdatedAt) ||
    candidate.threadUpdatedAt! < 0 ||
    !controlStatusOf(candidate.status)
  ) {
    return null;
  }
  const turnId =
    typeof candidate.turnId === "string" ? candidate.turnId.trim() : "";
  if (candidate.turnId !== undefined && (!turnId || turnId.length > 128)) {
    return null;
  }
  const execution =
    candidate.execution === undefined
      ? undefined
      : parseCloudExecutionSelection(candidate.execution);
  if (candidate.execution !== undefined && !execution) return null;
  const description =
    typeof candidate.description === "string"
      ? candidate.description.trim().slice(0, CLOUD_AGENT_DESCRIPTION_CHARS)
      : "";
  return {
    ...(typeof candidate.lifecycleReport === "string"
      ? { lifecycleReport: candidate.lifecycleReport }
      : {}),
    threadId,
    attemptGeneration: candidate.attemptGeneration!,
    threadUpdatedAt: candidate.threadUpdatedAt!,
    status: controlStatusOf(candidate.status)!,
    ...(turnId ? { turnId } : {}),
    ...(execution ? { execution } : {}),
    ...(description ? { description } : {}),
    ...(typeof candidate.executorDeviceId === "string" &&
    candidate.executorDeviceId.trim() &&
    candidate.executorDeviceId.length <= 256
      ? { executorDeviceId: candidate.executorDeviceId.trim() }
      : {}),
  };
};

export const advanceCloudAgentControlReceipt = (
  existing: CloudAgentControlReceipt | null,
  receipt: CloudAgentControlReceipt,
): CloudAgentControlReceipt => {
  if (!existing) return receipt;
  if (receipt.attemptGeneration < existing.attemptGeneration) return existing;
  if (
    receipt.executorDeviceId === undefined &&
    existing.executorDeviceId !== undefined
  ) {
    receipt = { ...receipt, executorDeviceId: existing.executorDeviceId };
  }
  if (receipt.attemptGeneration > existing.attemptGeneration) {
    return {
      ...receipt,
      ...(receipt.execution === undefined && existing.execution !== undefined
        ? { execution: existing.execution }
        : {}),
      ...(receipt.description === undefined && existing.description !== undefined
        ? { description: existing.description }
        : {}),
    };
  }
  const existingTerminal = !isCloudAgentControlActive(existing.status);
  const receiptTerminal = !isCloudAgentControlActive(receipt.status);
  const merged = (
    winner: CloudAgentControlReceipt,
  ): CloudAgentControlReceipt => ({
    ...winner,
    ...(winner.turnId === undefined && existing.turnId !== undefined
      ? { turnId: existing.turnId }
      : {}),
    ...(winner.execution === undefined && existing.execution !== undefined
      ? { execution: existing.execution }
      : {}),
    ...(winner.description === undefined && existing.description !== undefined
      ? { description: existing.description }
      : {}),
    ...(winner.executorDeviceId === undefined &&
    existing.executorDeviceId !== undefined
      ? { executorDeviceId: existing.executorDeviceId }
      : {}),
  });
  if (!existingTerminal && receiptTerminal) return merged(receipt);
  if (existingTerminal && !receiptTerminal) return existing;
  if (existingTerminal && receiptTerminal) {
    return receipt.threadUpdatedAt > existing.threadUpdatedAt
      ? merged(receipt)
      : existing;
  }
  return receipt.threadUpdatedAt > existing.threadUpdatedAt
    ? merged(receipt)
    : existing;
};

export const rememberCloudAgentControlReceipt = async (
  storage: CloudAgentControlStorage,
  value: unknown,
): Promise<CloudAgentControlReceipt> => {
  const receipt = normalizeCloudAgentControlReceipt(value);
  if (!receipt)
    throw new Error("Cloud agent returned an invalid control receipt.");
  const key = cloudAgentControlKey(receipt.threadId);
  const rawExisting = await storage.get<unknown>(key);
  const existing = normalizeCloudAgentControlReceipt(rawExisting);
  if (rawExisting !== undefined && !existing) {
    throw new Error("Cloud agent control state is corrupt.");
  }
  const advanced = advanceCloudAgentControlReceipt(existing, receipt);
  if (advanced !== existing) await storage.put(key, advanced);
  return advanced;
};

export const readCloudAgentToolOutcome = async (args: {
  storage: CloudAgentControlStorage;
  parentTurnId: string;
  toolCallId: string;
  kind: CloudAgentToolKind;
  fingerprint: string;
}): Promise<CloudAgentToolOutcome | null> => {
  const raw = await args.storage.get<unknown>(
    cloudAgentToolOutcomeKey(args.parentTurnId, args.toolCallId),
  );
  if (raw === undefined) return null;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("Cloud agent tool outcome is corrupt.");
  }
  const candidate = raw as Partial<CloudAgentToolOutcome>;
  const control = normalizeCloudAgentControlReceipt(candidate.control);
  const dispositions: readonly NonNullable<
    CloudAgentToolOutcome["disposition"]
  >[] = ["stopped", "pending", "already_terminal", "steered", "resumed"];
  if ((candidate.disposition as string | undefined) === "paused") candidate.disposition = "stopped";
  if (
    candidate.kind !== args.kind ||
    typeof candidate.fingerprint !== "string" ||
    !candidate.fingerprint ||
    !control ||
    (candidate.disposition !== undefined &&
      !dispositions.includes(candidate.disposition))
  ) {
    throw new Error("Cloud agent tool outcome is corrupt.");
  }
  if (candidate.fingerprint !== args.fingerprint) {
    throw new Error("That cloud agent tool call was replayed differently.");
  }
  await rememberCloudAgentControlReceipt(args.storage, control);
  return {
    kind: args.kind,
    fingerprint: args.fingerprint,
    control,
    ...(candidate.disposition ? { disposition: candidate.disposition } : {}),
  };
};

export const commitCloudAgentToolOutcome = async (args: {
  storage: CloudAgentControlStorage;
  parentTurnId: string;
  toolCallId: string;
  kind: CloudAgentToolKind;
  fingerprint: string;
  value: unknown;
  disposition?: CloudAgentToolOutcome["disposition"];
}): Promise<CloudAgentToolOutcome> => {
  const existingOutcome = await readCloudAgentToolOutcome(args);
  if (existingOutcome) return existingOutcome;
  const receipt = normalizeCloudAgentControlReceipt(args.value);
  if (!receipt)
    throw new Error("Cloud agent returned an invalid control receipt.");
  const controlKey = cloudAgentControlKey(receipt.threadId);
  const rawExisting = await args.storage.get<unknown>(controlKey);
  const existing = normalizeCloudAgentControlReceipt(rawExisting);
  if (rawExisting !== undefined && !existing) {
    throw new Error("Cloud agent control state is corrupt.");
  }
  const control = advanceCloudAgentControlReceipt(existing, receipt);
  const outcome: CloudAgentToolOutcome = {
    kind: args.kind,
    fingerprint: args.fingerprint,
    control: receipt,
    ...(args.disposition ? { disposition: args.disposition } : {}),
  };
  await args.storage.put({
    [controlKey]: control,
    [cloudAgentToolOutcomeKey(args.parentTurnId, args.toolCallId)]: outcome,
  });
  return outcome;
};

export const requireCloudAgentControlReceipt = async (args: {
  storage: CloudAgentControlStorage;
  threadId: string;
}): Promise<CloudAgentControlReceipt> => {
  const threadId = args.threadId.trim();
  if (!threadId || threadId.length > 256) {
    throw new Error("A valid cloud agent thread id is required.");
  }
  const raw = await args.storage.get<unknown>(cloudAgentControlKey(threadId));
  const receipt = normalizeCloudAgentControlReceipt(raw);
  if (!receipt || receipt.threadId !== threadId) {
    throw new Error(
      `No exact control receipt is available for ${threadId}. Wait for its latest lifecycle update and try again.`,
    );
  }
  return receipt;
};

export type CloudAgentDispatchCaller = Readonly<{
  ownerId: string;
  ownerGeneration: string;
  conversationId: string;
  parentTurnId?: string;
  parentThreadId?: string;
  parentLabel?: string;
  agentDepth: number;
}>;

export type CloudAgentDispatchAttempt = Readonly<{
  threadId: string;
  attemptGeneration: number;
  turnId: string;
  clientMsgId: string;
  description: string;
  prompt: string;
  execution: CloudExecutionSelection;
  source?: CloudAgentTurnSource;
  originDeviceId?: string;
  originConversationId?: string;
  workspace?: AgentWorkspaceSize;
  scheduled?: true;
  allowSpareThreadId?: boolean;
  onThreadIdSelected?: (threadId: string) => Promise<void>;
}>;

export class CloudAgentDispatchRefused extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CloudAgentDispatchRefused";
  }
}

type CloudAgentDispatchEnv = Pick<
  Cloudflare.Env,
  "BUILD_SESSIONS" | "ORCHESTRATOR_SESSIONS"
> &
  Partial<
    Pick<
      Cloudflare.Env,
      "CLOUD_BUILDER_PUBLIC_URL" | "OWNER_GATES" | "AGENT_SPARES"
    >
  >;

export type CloudAgentDispatchDependencies = Readonly<{
  env: CloudAgentDispatchEnv;
  startPiThread?: (input: PiThreadStart) => Promise<void>;
  admitAgentStart?: (
    input: OwnerGateAdmitAgentStartInput,
  ) => Promise<OwnerGateAdmitAgentStartResult>;
  ownerGateAdmit: (input: {
    piPreflight?: true;
    ownerId: string;
    turnId: string;
    conversationId: string;
    expectedGeneration: string;
  }) => Promise<OwnerGateAdmission>;
  releaseOwnerGate: (input: {
    ownerId: string;
    turnId: string;
  }) => Promise<void>;
  deliverOwnerEvents: (events: readonly ThreadSpawnedEvent[]) => Promise<void>;
  now?: () => number;
}>;

export const toolScopedId = async (args: {
  ownerGeneration: string;
  parentTurnId: string;
  purpose: "thread" | "turn" | "message";
  toolCallId: string;
}): Promise<string> => {
  const hex = await sha256Hex(
    `cloud-agent\0${args.purpose}\0${args.ownerGeneration}\0${args.parentTurnId}\0${args.toolCallId}`,
  );
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
};

const errorMessage = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

type BuildSessionDispatchReconcileResult =
  | "owned_active"
  | "owned_inactive"
  | "completed"
  | "canceled"
  | "absent"
  | "unknown";

export const reconcileBuildSessionDispatch = async (
  buildSessions: Cloudflare.Env["BUILD_SESSIONS"],
  threadId: string,
  probe: {
    ownerId: string;
    ownerGeneration: string;
    turnId: string;
    attemptGeneration: number;
  },
): Promise<BuildSessionDispatchReconcileResult> => {
  try {
    const response = await buildSessions
      .getByName(threadId)
      .fetch("https://build-session/dispatch-reconcile", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(probe),
      });
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      return "unknown";
    }
    const body = (await response.json().catch(() => null)) as {
      status?: unknown;
      active?: unknown;
    } | null;
    if (body?.status === "owned") {
      return body.active === true ? "owned_active" : "owned_inactive";
    }
    if (body?.status === "completed") return "completed";
    if (body?.status === "canceled") return "canceled";
    if (body?.status === "absent") return "absent";
    return "unknown";
  } catch {
    return "unknown";
  }
};

export const dispatchCloudAgentTurn = async (args: {
  dependencies: CloudAgentDispatchDependencies;
  caller: CloudAgentDispatchCaller;
  attempt: CloudAgentDispatchAttempt;
  signal?: AbortSignal;
}): Promise<CloudAgentControlReceipt> => {
  const { dependencies, caller, attempt } = args;
  const startedAt = Date.now();
  const t0 = performance.now();
  const agentDepth = caller.agentDepth + 1;
  if (agentDepth > MAX_AGENT_DEPTH) {
    throw new Error(CLOUD_AGENT_DEPTH_LIMIT_ERROR);
  }
  let ownerSnapshot: Extract<OwnerGateAdmission, { ok: true }>["snapshot"];
  let chosenThreadId = attempt.threadId;
  let preclaimed: PreclaimedAgentStart | undefined;
  let releaseNeeded = false;
  if (dependencies.admitAgentStart && !runsAsPiAgent(attempt.execution)) {
    const started = await dependencies.admitAgentStart({
      turnId: attempt.turnId,
      conversationId: caller.conversationId,
      expectedGeneration: caller.ownerGeneration,
      attemptGeneration: attempt.attemptGeneration,
      execution: attempt.execution,
      fallbackThreadId: attempt.threadId,
      ...(attempt.allowSpareThreadId ? { allowSpareThreadId: true } : {}),
      ...(attempt.originConversationId ? { originConversationId: attempt.originConversationId } : {}),
      ...(attempt.workspace ? { workspace: attempt.workspace } : {}),
      leaseId: crypto.randomUUID(),
    });
    if (!started.ok) {
      if (started.executionUnavailable) {
        throw new CloudAgentDispatchRefused(started.executionUnavailable);
      }
      if (started.fenceRefused) {
        const retryable =
          started.fenceRefused.status === "refused" &&
          started.fenceRefused.httpStatus >= 500;
        const message =
          started.fenceRefused.status === "refused" && started.fenceRefused.error
            ? started.fenceRefused.error
            : "Owner cloud activity is being purged.";
        throw retryable
          ? new Error(message)
          : new CloudAgentDispatchRefused(message);
      }
      const refusal = started.refusal;
      if (refusal) {
        throw refusal.retryable
          ? new Error(refusal.message)
          : new CloudAgentDispatchRefused(refusal.message);
      }
      throw new Error("Starting the agent was refused.");
    }
    ownerSnapshot = started.snapshot;
    chosenThreadId = started.threadId;
    preclaimed = started.preclaimed;
    releaseNeeded = !started.replayed;
  } else {
    const admission = await dependencies.ownerGateAdmit({
      ...(runsAsPiAgent(attempt.execution) ? { piPreflight: true } : {}),
      ownerId: caller.ownerId,
      turnId: attempt.turnId,
      conversationId: caller.conversationId,
      expectedGeneration: caller.ownerGeneration,
    });
    if (!admission.ok) {
      throw admission.retryable
        ? new Error(admission.message)
        : new CloudAgentDispatchRefused(admission.message);
    }
    ownerSnapshot = admission.snapshot;
    // A pre-upgrade owner may still have issued an actual reservation.
    releaseNeeded = !admission.replayed && !admission.preflightOnly;
  }
  const admitMs = Math.round(performance.now() - t0);
  const effectiveAttempt: CloudAgentDispatchAttempt =
    chosenThreadId === attempt.threadId
      ? attempt
      : { ...attempt, threadId: chosenThreadId };
  const release = async (options?: { rollbackPreclaimed?: boolean }) => {
    if (!releaseNeeded) return;
    if (options?.rollbackPreclaimed && preclaimed && dependencies.env.OWNER_GATES) {
      const gates = dependencies.env.OWNER_GATES;
      const tasks: Promise<unknown>[] = [];
      if (preclaimed.lease) {
        tasks.push(
          ownerFenceClient(gates, caller.ownerId)
            .unregister({
              leaseId: preclaimed.lease.leaseId,
              sessionId: dependencies.env.BUILD_SESSIONS.idFromName(chosenThreadId).toString(),
              turnId: attempt.turnId,
              ownerGeneration: caller.ownerGeneration,
              generation: preclaimed.lease.generation,
            })
            .catch(() => undefined),
        );
      }
      if (preclaimed.acquiredSandboxId) {
        tasks.push(
          releaseAgentContainerSlot(
            { OWNER_GATES: gates },
            caller.ownerId,
            preclaimed.acquiredSandboxId,
            preclaimed.slotHolder ?? agentTurnSessionId(attempt.turnId),
          ).catch(() => undefined),
        );
      }
      if (preclaimed.spareClaim) {
        tasks.push(returnAgentSpare({ OWNER_GATES: gates }, caller.ownerId, preclaimed.spareClaim));
      }
      await Promise.all(tasks);
    }
    await dependencies.releaseOwnerGate({
      ownerId: caller.ownerId,
      turnId: attempt.turnId,
    });
  };
  if (!preclaimed && !snapshotAllowsExecution(ownerSnapshot, attempt.execution)) {
    await release();
    throw new CloudAgentDispatchRefused(executionUnavailableMessage(attempt.execution));
  }
  if (runsAsPiAgent(attempt.execution)) {
    await release();
    const start: PiThreadStart = {
      ownerId: caller.ownerId,
      ownerGeneration: caller.ownerGeneration,
      conversationId: caller.conversationId,
      audience: ownerSnapshot.allowance.audience,
      budgetMicroCents: ownerSnapshot.allowance.budgetMicroCents,
      ...(ownerSnapshot.allowance.lighterUntil !== undefined
        ? { lighterUntil: ownerSnapshot.allowance.lighterUntil }
        : {}),
      execution: attempt.execution,
      prompt: attempt.prompt,
      attempt: {
        threadId: effectiveAttempt.threadId,
        description: effectiveAttempt.description,
        turnId: effectiveAttempt.turnId,
        attemptGeneration: effectiveAttempt.attemptGeneration,
        ...(effectiveAttempt.originDeviceId
          ? { originDeviceId: effectiveAttempt.originDeviceId }
          : {}),
        ...(effectiveAttempt.workspace ? { workspace: effectiveAttempt.workspace } : {}),
        ...(effectiveAttempt.scheduled ? { scheduled: true as const } : {}),
        lineage: {
          depth: agentDepth,
          ...(caller.parentThreadId
            ? { startedBy: { threadId: caller.parentThreadId, label: caller.parentLabel ?? "An agent" } }
            : {}),
        },
      },
    };
    const piDispatchStarted = performance.now();
    try {
      await (dependencies.startPiThread
        ? dependencies.startPiThread(start)
        : dependencies.env.ORCHESTRATOR_SESSIONS.getByName(
            caller.conversationId,
          ).startPiThread(start));
    } catch (error) {
      throw new Error(
        `Starting the agent failed: ${errorMessage(error)}`.slice(0, 400),
      );
    }
    const dispatchMs = Math.round(performance.now() - piDispatchStarted);
    const eventsStarted = performance.now();
    const receipt = await projectSpawnedAttempt(dependencies, caller, effectiveAttempt, agentDepth);
    console.log(
      JSON.stringify({
        level: "info",
        event: "cloud_agent_dispatch_timing",
        conversationId: caller.conversationId,
        parentTurnId: caller.parentTurnId ?? null,
        threadId: effectiveAttempt.threadId,
        turnId: effectiveAttempt.turnId,
        attemptGeneration: effectiveAttempt.attemptGeneration,
        engine: effectiveAttempt.execution.engine,
        model: effectiveAttempt.execution.model,
        mode: "pi",
        startedAt,
        admitMs,
        capsMs: 0,
        dispatchMs,
        deliverEventsMs: Math.round(performance.now() - eventsStarted),
        totalMs: Math.round(performance.now() - t0),
      }),
    );
    return receipt;
  }
  if (!preclaimed && !snapshotAllowsCloudSandbox(ownerSnapshot)) {
    await release();
    throw new CloudAgentDispatchRefused(CLOUD_SANDBOX_SUBSCRIPTION_REQUIRED_MESSAGE);
  }
  const capsStarted = performance.now();
  try {
    await checkContainerCaps(dependencies.env as never);
  } catch (error) {
    await release({ rollbackPreclaimed: true });
    if (error instanceof CloudAgentCapError) throw new CloudAgentDispatchRefused(error.message);
    throw error;
  }
  const capsMs = Math.round(performance.now() - capsStarted);
  const publicOrigin = (dependencies.env.CLOUD_BUILDER_PUBLIC_URL ?? "")
    .trim()
    .replace(/\/+$/, "");
  if (!publicOrigin) {
    await release({ rollbackPreclaimed: true });
    throw new Error(
      "Cloud agents are unavailable: the builder's public origin is not configured.",
    );
  }
  if (attempt.onThreadIdSelected) {
    try {
      await attempt.onThreadIdSelected(chosenThreadId);
    } catch (error) {
      await release({ rollbackPreclaimed: true });
      throw error;
    }
  }
  const payload: CloudAgentTurnStartRequest & { preclaimed?: PreclaimedAgentStart } = {
    protocol: TURN_PLANE_PROTOCOL,
    kind: "agent",
    ownerId: caller.ownerId,
    ownerGeneration: caller.ownerGeneration,
    conversationId: caller.conversationId,
    threadId: chosenThreadId,
    ...(caller.parentThreadId ? { parentThreadId: caller.parentThreadId } : {}),
    agentDepth,
    attemptGeneration: effectiveAttempt.attemptGeneration,
    turnId: effectiveAttempt.turnId,
    prompt: effectiveAttempt.prompt,
    description: effectiveAttempt.description,
    execution: effectiveAttempt.execution,
    audience: ownerSnapshot.allowance.audience,
    budgetMicroCents: ownerSnapshot.allowance.budgetMicroCents,
    source: effectiveAttempt.source ?? "agent-thread",
    clientMsgId: effectiveAttempt.clientMsgId,
    ...(caller.parentTurnId ? { parentTurnId: caller.parentTurnId } : {}),
    ...(effectiveAttempt.originDeviceId ? { originDeviceId: effectiveAttempt.originDeviceId } : {}),
    ...(effectiveAttempt.originConversationId
      ? { originConversationId: effectiveAttempt.originConversationId }
      : {}),
    ...(effectiveAttempt.workspace ? { workspace: effectiveAttempt.workspace } : {}),
    ...(effectiveAttempt.scheduled ? { scheduled: true as const } : {}),
    ...(preclaimed ? { preclaimed } : {}),
  };
  let response: Response | undefined;
  let reconciledAccepted = false;
  const dispatchStarted = performance.now();
  const reconcileProbe = {
    ownerId: caller.ownerId,
    ownerGeneration: caller.ownerGeneration,
    turnId: effectiveAttempt.turnId,
    attemptGeneration: effectiveAttempt.attemptGeneration,
  };
  try {
    response = await dependencies.env.BUILD_SESSIONS.getByName(
      chosenThreadId,
    ).fetch("https://build-session/turn", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-stella-build-session-name": chosenThreadId,
        "x-stella-turn-broker-endpoint": `${publicOrigin}/sessions/${encodeURIComponent(chosenThreadId)}/turn-broker`,
      },
      body: JSON.stringify(payload),
      ...(args.signal ? { signal: args.signal } : {}),
    });
  } catch (error) {
    const reconciled = await reconcileBuildSessionDispatch(
      dependencies.env.BUILD_SESSIONS,
      chosenThreadId,
      reconcileProbe,
    );
    if (reconciled === "owned_active" || reconciled === "completed") {
      reconciledAccepted = true;
    } else {
      if (reconciled === "absent") {
        await release({ rollbackPreclaimed: true });
      }
      if (reconciled === "canceled") {
        throw new CloudAgentDispatchRefused("The agent was stopped.");
      }
      throw new Error(
        `Spawning the agent failed: ${errorMessage(error)}`.slice(0, 400),
      );
    }
  }
  if (!reconciledAccepted && response && !response.ok) {
    const body = (await response.json().catch(() => ({}))) as {
      error?: unknown;
      message?: unknown;
      reason?: unknown;
    };
    if (response.status === 400) {
      await release({ rollbackPreclaimed: true });
    } else if (response.status >= 500 || response.status === 429) {
      const reconciled = await reconcileBuildSessionDispatch(
        dependencies.env.BUILD_SESSIONS,
        chosenThreadId,
        reconcileProbe,
      );
      if (reconciled === "absent") {
        await release({ rollbackPreclaimed: true });
      }
    }
    if (
      response.status === 409 &&
      (body.reason === "previous_turn_recovering" || body.reason === "cancellation_join_pending")
    ) {
      throw new Error("The agent's previous turn is still finishing.");
    }
    const detail =
      typeof body.error === "string"
        ? body.error
        : typeof body.message === "string"
          ? body.message
          : `Spawning the agent failed (${response.status}).`;
    throw response.status >= 500 || response.status === 429
      ? new Error(detail)
      : new CloudAgentDispatchRefused(detail);
  }
  const accepted =
    !reconciledAccepted && response
      ? ((await response
          .json()
          .catch(() => null)) as Partial<CloudAgentTurnStartResponse> | null)
      : null;
  if (
    accepted &&
    ((typeof accepted.turnId === "string" &&
      accepted.turnId !== effectiveAttempt.turnId) ||
      (typeof accepted.attemptGeneration === "number" &&
        accepted.attemptGeneration !== effectiveAttempt.attemptGeneration))
  ) {
    await release();
    throw new Error(
      `${chosenThreadId} was continued while this request was in flight. Refresh its status and try again.`,
    );
  }
  const dispatchMs = Math.round(performance.now() - dispatchStarted);
  const eventsStarted = performance.now();
  const receipt = await projectSpawnedAttempt(dependencies, caller, effectiveAttempt, agentDepth);
  console.log(
    JSON.stringify({
      level: "info",
      event: "cloud_agent_dispatch_timing",
      conversationId: caller.conversationId,
      parentTurnId: caller.parentTurnId ?? null,
      threadId: chosenThreadId,
      turnId: effectiveAttempt.turnId,
      attemptGeneration: effectiveAttempt.attemptGeneration,
      engine: effectiveAttempt.execution.engine,
      model: effectiveAttempt.execution.model,
      mode: "container",
      preclaimed: Boolean(preclaimed),
      prewarmedThread: chosenThreadId !== attempt.threadId,
      spareClaimed: Boolean(preclaimed?.spareClaim),
      startedAt,
      admitMs,
      capsMs,
      dispatchMs,
      deliverEventsMs: Math.round(performance.now() - eventsStarted),
      totalMs: Math.round(performance.now() - t0),
    }),
  );
  return receipt;
};

const projectSpawnedAttempt = async (
  dependencies: CloudAgentDispatchDependencies,
  caller: CloudAgentDispatchCaller,
  attempt: CloudAgentDispatchAttempt,
  agentDepth: number,
): Promise<CloudAgentControlReceipt> => {
  const now = (dependencies.now ?? Date.now)();
  await dependencies.deliverOwnerEvents([
    {
      v: OWNER_EVENT_VERSION,
      key: `${attempt.threadId}:${attempt.attemptGeneration}`,
      ownerId: caller.ownerId,
      ownerGeneration: caller.ownerGeneration,
      emittedAt: now,
      kind: "thread.spawned",
      threadId: attempt.threadId,
      conversationId: caller.conversationId,
      parentTurnId: caller.parentTurnId ?? attempt.turnId,
      ...(attempt.originDeviceId ? { originDeviceId: attempt.originDeviceId } : {}),
      ...(attempt.originConversationId
        ? { originConversationId: attempt.originConversationId }
        : {}),
      ...(caller.parentThreadId
        ? { parentThreadId: caller.parentThreadId }
        : {}),
      agentDepth,
      attemptGeneration: attempt.attemptGeneration,
      description: attempt.description,
      prompt: attempt.prompt,
      execution: attempt.execution,
      placement: "cloud",
      ...(attempt.workspace ? { workspace: attempt.workspace } : {}),
      createdAt: now,
    },
  ]);
  return {
    threadId: attempt.threadId,
    attemptGeneration: attempt.attemptGeneration,
    threadUpdatedAt: now,
    status: "running",
    turnId: attempt.turnId,
    execution: attempt.execution,
    description: attempt.description,
  };
};

export type PiAgentExecution = Extract<
  CloudExecutionSelection,
  { engine: "stella" | "chatgpt" }
>;

export const runsAsPiAgent = (
  execution: CloudExecutionSelection,
): execution is PiAgentExecution =>
  execution.engine === "stella" || execution.engine === "chatgpt" || execution.engine === "provider";

export type PiThreadAttempt = Readonly<{
  threadId: string;
  description: string;
  turnId: string;
  attemptGeneration: number;
  originDeviceId?: string;
  lineage: AgentLineage;
  workspace?: AgentWorkspaceSize;
  scheduled?: true;
}>;

export type PiThreadStart = Readonly<{
  ownerId: string;
  ownerGeneration: string;
  conversationId: string;
  audience: ManagedModelAudience;
  budgetMicroCents: number;
  lighterUntil?: number;
  execution: PiAgentExecution;
  prompt: string;
  attempt: PiThreadAttempt;
}>;

export type PiThreadSteer = Readonly<{
  ownerId: string;
  ownerGeneration: string;
  threadId: string;
  messageId: string;
  text: string;
}>;

export type PiThreadSteerResult =
  | Readonly<{ accepted: true; turnId: string; attemptGeneration: number }>
  | Readonly<{ accepted: false; reason: "not_running" | "unknown" }>;

export type PiThreadStop = Readonly<{
  ownerId: string;
  ownerGeneration: string;
  threadId: string;
  turnId: string;
  attemptGeneration: number;
}>;

export type PiThreadStopResult = "stopped" | "pending" | "terminal" | "changed" | "unknown";

export type CloudAgentAttemptState =
  | "running"
  | "finishing"
  | "gone"
  | { ended: "completed" | "failed" | "canceled"; text: string };

export type CloudAgentAttemptProbe = Readonly<{
  ownerId: string;
  ownerGeneration: string;
  threadId: string;
  turnId?: string;
  attemptGeneration: number;
}>;

export type PiHarnessAgentControl = Readonly<{
  ownerId: string;
  ownerGeneration: string;
  threadId: string;
  commandId: string;
  kind: "message" | "stop";
  text?: string;
}>;

export type PiHarnessAgentControlResult =
  | "steered"
  | "resumed"
  | "stopped"
  | "pending"
  | "not_running"
  | "not_found";

export type CloudAgentSteerResult =
  | Readonly<{
      accepted: true;
      turnId: string;
      attemptGeneration: number;
      via?: "pi" | "container";
    }>
  | Readonly<{ accepted: false; reason: "not_running" | "busy" }>;

export type CloudAgentSteerExpectation = Readonly<{ turnId: string; attemptGeneration: number }>;

export const steerContainerAgent = async (
  args: PiThreadSteer & { env: Pick<Cloudflare.Env, "BUILD_SESSIONS">; expected?: CloudAgentSteerExpectation },
): Promise<CloudAgentSteerResult> => {
  const response = await args.env.BUILD_SESSIONS.getByName(args.threadId).fetch(
    "https://build-session/steer",
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        ownerId: args.ownerId,
        ownerGeneration: args.ownerGeneration,
        messageId: args.messageId,
        text: args.text,
        ...(args.expected
          ? { turnId: args.expected.turnId, attemptGeneration: args.expected.attemptGeneration }
          : {}),
      }),
    },
  );
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    throw new Error(`Messaging the agent failed (${response.status}).`);
  }
  const result = (await response.json()) as CloudAgentSteerResult;
  return result.accepted
    ? result
    : {
        accepted: false,
        reason: result.reason === "busy" ? "busy" : "not_running",
      };
};

export const steerCloudAgent = async (
  args: PiThreadSteer & {
    env: Pick<Cloudflare.Env, "BUILD_SESSIONS" | "ORCHESTRATOR_SESSIONS">;
    conversationId: string;
    expected?: CloudAgentSteerExpectation;
  },
): Promise<CloudAgentSteerResult> => {
  const steered = await args.env.ORCHESTRATOR_SESSIONS.getByName(
    args.conversationId,
  ).steerPiThread({
    ownerId: args.ownerId,
    ownerGeneration: args.ownerGeneration,
    threadId: args.threadId,
    messageId: args.messageId,
    text: args.text,
  });
  if (steered.accepted) return { ...steered, via: "pi" };
  if (steered.reason === "not_running") {
    return { accepted: false, reason: "not_running" };
  }
  const contained = await steerContainerAgent(args);
  return contained.accepted ? { ...contained, via: "container" } : contained;
};

export const cancelCloudAgentAttempt = async (args: {
  env: Pick<Cloudflare.Env, "BUILD_SESSIONS" | "ORCHESTRATOR_SESSIONS">;
  conversationId: string;
  threadId: string;
  ownerId: string;
  ownerGeneration: string;
  turnId: string;
  attemptGeneration: number;
  cancelRequestId: string;
  reason: string;
}): Promise<"canceled" | "changed" | "pending"> => {
  const stopped = await args.env.ORCHESTRATOR_SESSIONS.getByName(
    args.conversationId,
  ).stopPiThread({
    ownerId: args.ownerId,
    ownerGeneration: args.ownerGeneration,
    threadId: args.threadId,
    turnId: args.turnId,
    attemptGeneration: args.attemptGeneration,
  });
  if (stopped === "changed") return "changed";
  if (stopped === "pending") return "pending";
  if (stopped !== "unknown") return "canceled";
  const response = await args.env.BUILD_SESSIONS.getByName(args.threadId).fetch(
    "https://build-session/cancel",
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        ownerId: args.ownerId,
        ownerGeneration: args.ownerGeneration,
        turnId: args.turnId,
        attemptGeneration: args.attemptGeneration,
        cancelRequestId: args.cancelRequestId,
        ...(args.reason ? { reason: args.reason } : {}),
      }),
    },
  );
  await response.body?.cancel().catch(() => undefined);
  if (response.status === 409) return "changed";
  if (!response.ok) {
    throw new Error(`Stopping the agent failed (${response.status}).`);
  }
  return "canceled";
};

export const cloudAgentAttemptState = async (args: {
  env: Pick<Cloudflare.Env, "BUILD_SESSIONS" | "ORCHESTRATOR_SESSIONS">;
  conversationId: string;
  harness: boolean;
  execution: CloudExecutionSelection | null;
  probe: CloudAgentAttemptProbe;
}): Promise<CloudAgentAttemptState> => {
  const session = args.env.ORCHESTRATOR_SESSIONS.getByName(args.conversationId);
  if (args.harness) return await session.harnessAgentAttemptState(args.probe);
  if (!args.execution || runsAsPiAgent(args.execution)) {
    return await session.piThreadAttemptState(args.probe);
  }
  const response = await args.env.BUILD_SESSIONS.getByName(args.probe.threadId).fetch(
    "https://build-session/attempt-state",
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(args.probe),
    },
  );
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    throw new Error(`Asking the agent's container session failed (${response.status}).`);
  }
  const { state } = (await response.json()) as { state?: unknown };
  if (state !== "running" && state !== "finishing" && state !== "gone") {
    throw new Error("The agent's container session answered without a state.");
  }
  return state;
};

export const agentLifecycleReport = (completion: {
  resultJson?: string;
  errorMessage?: string;
}): string => {
  let resultText = completion.errorMessage ?? "";
  if (completion.resultJson) {
    try {
      const parsed = JSON.parse(completion.resultJson) as {
        finalText?: unknown;
      };
      resultText =
        typeof parsed.finalText === "string" && parsed.finalText.trim()
          ? parsed.finalText
          : completion.resultJson;
    } catch {
      resultText = completion.resultJson;
    }
  }
  return resultText || "No result was reported.";
};

export const agentCompletionPromptText = (args: {
  threadId: string;
  description?: string;
  status: "completed" | "failed" | "canceled";
  resultJson?: string;
  errorMessage?: string;
  views?: readonly string[];
}): string => {
  const resultText = agentLifecycleReport(args);
  const label =
    args.status === "completed"
      ? "[Agent completed]"
      : args.status === "canceled"
        ? "[Agent canceled]"
        : "[Agent failed]";
  const description = args.description?.trim() || args.threadId;
  return withAgentViews(`${label} ${description} (thread ${args.threadId})\n\n${resultText}`, args.views ?? []);
};

/** The helper's description from a report written by agentCompletionPromptText. */
export const agentCompletionLabel = (prompt: string): string | undefined => {
  const match = /^\[Agent (?:completed|failed|canceled)\] (.+?) \(thread [^)\n]+\)$/mu.exec(prompt.slice(0, 1_200));
  return match?.[1]?.trim().slice(0, 80) || undefined;
};

