import { pendingViewPaths, publishCloudFiles } from "../publish-cloud-files.js";
import { agentIdentityText } from "@stella/contracts/agent-messaging";
import { CLOUD_DRIVE_VIEW_MISSING_ERROR } from "@stella/contracts/cloud-tool-home";
import { parseHandoffTokens } from "@stella/contracts/context-handoff";
import {
  agentContainerSize,
  materializeAgentWorld,
  openAgentSession,
  probeAgentContainerPressure,
  unsavedWorkspaceNote,
} from "../agent-container.js";
import { containerBudgetMessage } from "../container-meter.js";
import { builderServiceSecret } from "../secret-rotation.js";
import {
  agentFailureMessage,
  classifyAgentFailureDiagnostic,
  isDurableObjectResetFailure,
} from "../agent-failure-diagnostic.js";
import { CloudHomeStore, gateHomeControl } from "../cloud-home-store.js";
import type { CloudSkillCatalogSnapshot } from "../cloud-home-store.js";
import {
  CLOUD_SKILL_HOME_ROOT,
  CLOUD_SKILL_SANDBOX_ROOT,
  materializeCloudSkillSnapshot,
  materializedCloudSkillCatalogFor,
  mirrorCloudSkillsIntoHome,
  skillsCatalogDigest,
} from "../cloud-skill-materializer.js";
import { devAcceptanceProbesEnabled } from "../dev-acceptance-probes.js";
import { executorSessionEnvironment } from "../executor-session-env.js";
import { cloudNativeStateRoot, type CloudClaudeAccountRef } from "@stella/contracts/cloud-native-state";
import {
  initialInstanceSize,
  INSTANCE_TIERS,
  isInstanceSize,
  isOutOfMemoryFailure,
  sizeAfterOutOfMemory,
} from "../instance-size.js";
import type { InstanceSize } from "../instance-size.js";
import { nativeHistoryCursorFromRows } from "../native-state-checkpoint.js";
import {
  CapturedSessionAbandonedError,
  capturedSessionExec,
} from "../strict-session-process.js";
import { emitCloudTurnTelemetry } from "../telemetry.js";
import { createTurnRetryCancellation } from "../turn-cancellation.js";
import type {
  TurnExecutionContext,
  TurnRetryCancellation,
} from "../turn-cancellation.js";
import {
  issueTurnBrokerCredential,
  revokeTurnBrokerCredential,
  TURN_BROKER_MAX_TTL_MS,
  turnBrokerStorageKey,
} from "../turn-credential-broker.js";
import type { TurnBrokerRecord } from "../turn-credential-broker.js";
import { readOrchestratorCliSpec } from "../orchestrator-cli-turn-store.js";
import { writeAdoptedClaudeSession, writeHydratedClaudeSession } from "./claude-session-adoption.js";
import { restoreTurnStateArchive } from "../turn-state-archive.js";
import type {
  TurnStateCandidate,
  TurnStateWorkspaceHead,
} from "../turn-state-registry.js";
import {
  agentTurnSessionId,
  turnSaveKey,
  WORLD_ROOT,
  worldName,
} from "../workspace.js";
import {
  issueWorldCapability,
  WORLD_CAPABILITY_TTL_MS,
} from "../world-capability.js";
import { CODE_WAKE_PATH } from "@stella/executor-cloud/code-wake-protocol";
import { issueCodeWakeCapability } from "../code-wake-capability.js";
import { conversationWorldName } from "../slack/scope.js";
import { takeBrokerCallCounts } from "./turn-broker.js";
import { isSlackConversationId } from "../slack/conversation-id.js";
import { slackSkillCatalog } from "../slack/workspace.js";
import {
  SANDBOX_EXECUTOR,
} from "../sandbox-code.js";
import type { BuildSessionInternals } from "./host.js";
import type { Env } from "./shared/env.js";
import {
  testClaudeSeedFile,
} from "../claude-cloud-login.js";
import { TEST_CLAUDE_EMAIL, testClaudeConfigured } from "../test-claude.js";
import type { RpcResponse } from "@stella/contracts/backend/protocol";
import {
  parseAgentExecutorResult,
  validTurnStateCheckpointReceipt,
} from "./public-helpers.js";
import {
  AgentTurnAuthorityLostError,
  AgentTurnError,
  OwnerFenceUnavailableError,
  OwnerPurgeFenceError,
  TurnStateRegistryBookkeepingError,
  isTurnStateAuthorityError,
} from "./shared/errors.js";
import {
  AGENT_CONTAINER_SIZE_KEY,
  AGENT_RECOVERY_PENDING_KEY,
  AGENT_STALLED_KEY,
  AGENT_TURN_HEARTBEAT_MS,
  AGENT_WATCHDOG_DEADLINE_KEY,
  agentLivenessWindowMs,
  agentExecutionMarkerKey,
  BUILD_SESSION_CONTAINER_SIZE_KEYS,
  agentRecoveryIdentity,
  errorMessage,
  exactTurnIdentityMatches,
  json,
  log,
  AGENT_DRIVE_MOVE_KEY,
  nativeStateIntegrityKeyFor,
  nativeStateIntegrityKeysFor,
  nativeStateThreadHash,
  normalizeToolWorkspaceRootLines,
  sessionName,
  turnBrokerCredentialsPath,
  withInfrastructureDeadline,
} from "./shared/keys.js";
import {
  acquireAgentContainerSlot,
  moveThreadOffStuckSandbox,
  turnSleepAfterMs,
} from "./session-sandbox.js";
import type {
  AgentExecutionMarker,
  AgentExecutorResult,
  Execution,
  PendingTerminal,
  TurnRequest,
} from "./shared/types.js";
import type { ExecutionSession } from "../sandbox-client.js";
import { CLOUD_CLI_SESSION_LOST_MARK, type CloudCliTurnRoleInput } from "@stella/contracts/cloud-orchestrator-cli";
import {
  CLOUD_TURN_ATTEMPT_ANCHOR,
  CLOUD_TURN_ATTEMPT_DIRECTORY_FLAG,
  cloudTurnAttemptPaths,
  cloudTurnInboxMessageName,
} from "@stella/contracts/cloud-turn-attempt";
import { sha256Hex } from "../hash.js";
import type { AgentHistoryRow } from "@stella/executor-cloud/agent-history";
import { attachedToolPaths } from "@stella/executor-cloud/attached-tool-protocol";
import { cloudGeneralToolNames } from "@stella/executor-cloud/cloud-general-tools";
import { renderStellaPrompt, stellaPromptTools } from "@stella/contracts/stella-prompts";
import { THREE_D_TEXT } from "@stella/contracts/execution-context";
import { WORKER_PROMPT } from "@stella/agent/stella/worker-prompt";
import {
  runToolEffect,
  sleepWithAbort,
} from "@stella/runtime/kernel/tools/effect-runtime.js";
import { Effect } from "effect";
import { ownerGateStub } from "../rpc-release.js";
import type { SandboxUnsavedHold } from "../sandbox-container.js";
import { agentSaveHold, agentStartedAt } from "./agent-save-hold.js";
import { importAgentLogIntoThread } from "./agent-log-bridge.js";
import {
  agentDevicesSection,
  formatAgentDevicesSection,
  takeAgentMove,
} from "./agent-move.js";
import { agentRulesSection } from "./agent-rules.js";
import { CLOUD_AGENT_MOVE_TOOL } from "@stella/executor-cloud/cloud-agent-move-protocol";
import { CLOUD_AGENT_MESSAGE_TOOL } from "@stella/executor-cloud/cloud-agent-message-protocol";
import { CLOUD_AGENT_HELPER_TOOLS } from "@stella/executor-cloud/cloud-agent-helpers-protocol";

export type ContainerTurnHost = Pick<
  BuildSessionInternals,
  | "ctx"
  | "env"
  | "agentTurnExecutions"
  | "builderFallbackRecoveries"
  | "appendThreadTranscript"
  | "assertAgentExecutionActive"
  | "assertAgentTurnIdentity"
  | "assertTurnWritable"
  | "attachAgentWorld"
  | "claimTerminalDecision"
  | "cleanupOwnerPurgedTurnStorage"
  | "confirmAgentTurnStateRestore"
  | "deleteTurnStoragePreservingExactCancellations"
  | "deliverTerminal"
  | "destroySandboxDurably"
  | "event"
  | "exactAgentExecutionMarker"
  | "fetchCanonicalAgentHistory"
  | "mutateExactTurn"
  | "ownsExactTurn"
  | "publishAgentTurnWorkspace"
  | "registerTurn"
  | "quiesceCurrentAgentSession"
  | "reconcileAgentCheckpointAfterQuiescence"
  | "releaseAgentSessionResources"
  | "resolveAgentTurnState"
  | "runAgentAttempt"
  | "sandbox"
  | "sandboxContainerRunning"
  | "sandboxContainerState"
  | "setExactTurnAlarm"
  | "settleTerminalTransientWrites"
  | "terminateCurrentAgentSession"
  | "unregisterTurn"
>;

const AGENT_SESSION_OPEN_DEADLINE_MS = 120_000;
const AGENT_SESSION_STUCK_MESSAGE = "Agent container session did not settle.";

const leaveSandboxWithoutDrive = async (
  host: Pick<ContainerTurnHost, "ctx">,
  turn: TurnRequest,
  sandboxId: string,
): Promise<void> => {
  const movable =
    turn.agentRole !== "orchestrator" &&
    turn.threadId !== undefined &&
    (await host.ctx.storage.get<string>(AGENT_DRIVE_MOVE_KEY)) !== sandboxId;
  const next = movable
    ? await moveThreadOffStuckSandbox(
        host.ctx.storage,
        { ownerId: turn.ownerId, threadId: turn.threadId! },
        sandboxId,
      ).catch(() => null)
    : null;
  if (next) await host.ctx.storage.put(AGENT_DRIVE_MOVE_KEY, next);
  log("error", "agent_drive_view_missing", {
    turnId: turn.turnId,
    threadId: turn.threadId,
    role: turn.agentRole ?? "agent",
    sandbox: sandboxId.slice(0, 16),
    next: next ? next.slice(0, 16) : null,
  });
};

const turnWorldName = async (
  env: { DB?: D1Database },
  turn: Pick<TurnRequest, "ownerId" | "conversationId" | "originConversationId">,
): Promise<string> =>
  await conversationWorldName(
    env,
    turn.ownerId,
    turn.conversationId ?? turn.originConversationId,
    worldName,
  );

const readCloudAgentTurnResultText = async (
  session: Pick<ExecutionSession, "readFile">,
  resultPath: string,
): Promise<string | undefined> => {
  let recorded: { content: string };
  try {
    recorded = await session.readFile(resultPath, { encoding: "base64" });
  } catch {
    return undefined;
  }
  const bytes = Uint8Array.from(atob(recorded.content), (character) =>
    character.charCodeAt(0),
  );
  try {
    if (bytes.byteLength > 4 * 1024 * 1024) {
      throw new MalformedExecutorResultError("exceeds 4 MiB");
    }
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(
      bytes,
    );
  } catch (error) {
    if (error instanceof MalformedExecutorResultError) throw error;
    throw new MalformedExecutorResultError("is not UTF-8");
  } finally {
    bytes.fill(0);
  }
};

export class MalformedExecutorResultError extends Error {
  constructor(detail: string) {
    super(`The agent executor published a result that ${detail}.`);
    this.name = "MalformedExecutorResultError";
  }
}

const parsePublishedExecutorResult = (text: string): AgentExecutorResult => {
  let decoded: unknown;
  try {
    decoded = JSON.parse(text) as unknown;
  } catch {
    throw new MalformedExecutorResultError("is not JSON");
  }
  const result = parseAgentExecutorResult(decoded);
  if (!result) {
    throw new MalformedExecutorResultError("does not match the result schema");
  }
  return result;
};

export const buildCloudGeneralAgentSystemPrompt = (options: {
  rulesSection?: string;
}): string =>
  [
    renderStellaPrompt(WORKER_PROMPT, {
      env: "cloud",
      tools: stellaPromptTools(
        [...cloudGeneralToolNames(), CLOUD_AGENT_MOVE_TOOL, CLOUD_AGENT_MESSAGE_TOOL, ...CLOUD_AGENT_HELPER_TOOLS],
        { history: true, memory: false },
      ),
    }),
    // This path only runs Claude; every other cloud agent gets its line with its media access.
    `# Media generation\n${THREE_D_TEXT}`,
    ...(options.rulesSection ? [options.rulesSection] : []),
  ].join("\n\n");

export const waitForCloudAgentTurnResultText = async (
  session: Pick<ExecutionSession, "readFile">,
  resultPath: string,
  signals: readonly AbortSignal[],
  cancellation?: TurnRetryCancellation,
): Promise<string> => {
  const abortError = (): Error | undefined => {
    if (cancellation?.aborted) {
      return cancellation.reason instanceof Error
        ? cancellation.reason
        : new Error("Agent result observation was canceled.");
    }
    const signal = signals.find((candidate) => candidate.aborted);
    if (!signal) return undefined;
    return signal.reason instanceof Error
      ? signal.reason
      : new Error("Agent result observation was canceled.");
  };
  const combinedSignal =
    signals.length > 0 ? AbortSignal.any([...signals]) : undefined;
  while (true) {
    const reason = abortError();
    if (reason) throw reason;
    const recorded = await readCloudAgentTurnResultText(session, resultPath);
    const afterReadReason = abortError();
    if (afterReadReason) throw afterReadReason;
    if (recorded !== undefined) {
      parsePublishedExecutorResult(recorded);
      return recorded;
    }
    const signalDelay = sleepWithAbort(250, combinedSignal, (activeSignal) =>
      activeSignal.reason instanceof Error
        ? activeSignal.reason
        : new Error("Agent result observation was canceled."),
    );
    await (cancellation
      ? Promise.race([signalDelay, cancellation.sleep(250)])
      : signalDelay);
  }
};

export const quiesceCurrentAgentSession = async (
  host: ContainerTurnHost,
  turn: TurnRequest,
): Promise<void> => {
  const target = await host.ctx.storage.transaction(async (transaction) => {
    const [current, sandboxId, size] = await Promise.all([
      transaction.get<TurnRequest>("turn"),
      transaction.get<string>("sandboxId"),
      transaction.get<InstanceSize>("sandboxSize"),
    ]);
    if (!sandboxId || !exactTurnIdentityMatches(current, turn)) {
      throw new AgentTurnAuthorityLostError();
    }
    return { sandboxId, size: size ?? ("large" as const) };
  });
  const sandbox = host.sandbox(
    target.sandboxId,
    target.size,
    "world",
    undefined,
    turnSleepAfterMs(host.env, turn),
  );
  if (!(await host.sandboxContainerRunning(sandbox))) return;
  await sandbox
    .killProcess(
      sessionName(`agent-executor-${turn.turnId}-${turn.attemptGeneration}`),
      "SIGKILL",
    )
    .catch(() => undefined);
  await sandbox
    .deleteSession(agentTurnSessionId(turn.turnId))
    .catch(() => undefined);
};

export const exactAgentExecutionMarker = async (
  host: ContainerTurnHost,
  turn: TurnRequest,
): Promise<AgentExecutionMarker | undefined> => {
  const marker = await host.ctx.storage.get<AgentExecutionMarker>(
    agentExecutionMarkerKey(turn.turnId, turn.attemptGeneration!),
  );
  if (!marker) return undefined;
  if (
    marker.schemaVersion !== 1 ||
    marker.turnId !== turn.turnId ||
    marker.attemptGeneration !== turn.attemptGeneration ||
    !Number.isSafeInteger(marker.startedAt) ||
    marker.startedAt < 0 ||
    !marker.sandboxId ||
    !isInstanceSize(marker.size)
  ) {
    throw new Error("Agent execution recovery marker was invalid.");
  }
  return marker;
};

export const interruptAgentForBuilderFallback = async (
  host: ContainerTurnHost,
  turn: TurnRequest,
): Promise<void> => {
  const running = host.agentTurnExecutions.get(turn.turnId);
  if (!running) {
    await host.quiesceCurrentAgentSession(turn);
    return;
  }
  host.builderFallbackRecoveries.add(turn.turnId);
  try {
    await running.interrupt(
      new Error("The Builder is recovering this turn's durable workspace."),
    );
  } finally {
    host.builderFallbackRecoveries.delete(turn.turnId);
  }
};

const AGENT_MESSAGE_MAX_CHARS = 64_000;
const SANDBOX_RESET_RETRY_DELAY_MS = 2_000;

export const steerContainerAgent = async (
  host: ContainerTurnHost,
  request: Request,
): Promise<Response> => {
  const body = (await request.json().catch(() => null)) as Record<
    string,
    unknown
  > | null;
  const messageId = body?.messageId;
  const text = body?.text;
  if (
    typeof body?.ownerId !== "string" ||
    typeof body.ownerGeneration !== "string" ||
    typeof messageId !== "string" ||
    !messageId ||
    messageId.length > 256 ||
    typeof text !== "string" ||
    !text.trim() ||
    text.length > AGENT_MESSAGE_MAX_CHARS
  ) {
    return json({ error: "Invalid agent message." }, 400);
  }
  const exact = body.turnId !== undefined || body.attemptGeneration !== undefined;
  const [turn, terminal] = await Promise.all([
    host.ctx.storage.get<TurnRequest>("turn"),
    host.ctx.storage.get<boolean>("terminal"),
  ]);
  if (
    !turn ||
    turn.kind !== "agent" ||
    (turn.agentRole === "orchestrator" && !exact) ||
    (exact && (body.turnId !== turn.turnId || body.attemptGeneration !== turn.attemptGeneration)) ||
    !turn.threadId ||
    terminal !== false ||
    !Number.isSafeInteger(turn.attemptGeneration) ||
    turn.ownerId !== body.ownerId ||
    turn.ownerGeneration !== body.ownerGeneration ||
    (turn.execution?.engine !== "anthropic" &&
      turn.execution?.engine !== "chatgpt")
  ) {
    return json({ accepted: false, reason: "not_running" });
  }
  const marker = await host
    .exactAgentExecutionMarker(turn)
    .catch(() => undefined);
  if (!marker) return json({ accepted: false, reason: "busy" });
  const paths = cloudTurnAttemptPaths(
    await nativeStateThreadHash(turn),
    turn.attemptGeneration!,
  );
  const name = cloudTurnInboxMessageName(
    Date.now(),
    await sha256Hex(messageId),
  );
  const staged = `${CLOUD_TURN_ATTEMPT_ANCHOR}/.inbox-${crypto.randomUUID()}`;
  const sandbox = host.sandbox(marker.sandboxId, marker.size, "world");
  // Any call into a stopped container starts it again.
  if (!(await host.sandboxContainerRunning(sandbox))) {
    return json({ accepted: false, reason: "busy" });
  }
  try {
    await withInfrastructureDeadline(
      sandbox.writeFile(staged, JSON.stringify({ text, messageId })),
      20_000,
      "Agent message staging did not settle.",
    );
    const moved = await withInfrastructureDeadline(
      sandbox.exec(
        `mv -T ${staged} ${paths.inbox}/${name} 2>/dev/null || { rm -f ${staged}; exit 1; }`,
      ),
      20_000,
      "Agent message delivery did not settle.",
    );
    if (!moved.success) return json({ accepted: false, reason: "busy" });
  } catch (error) {
    log("error", "agent_message_delivery_failed", {
      turnId: turn.turnId,
      threadId: turn.threadId,
      message: errorMessage(error),
    });
    return json({ accepted: false, reason: "busy" });
  }
  log("info", "agent_message_delivered", {
    turnId: turn.turnId,
    threadId: turn.threadId,
    attemptGeneration: turn.attemptGeneration,
  });
  return json({
    accepted: true,
    turnId: turn.turnId,
    attemptGeneration: turn.attemptGeneration,
  });
};

const resizeAfterOutOfMemory = async (
  host: ContainerTurnHost,
  {
    turn,
    execution,
    sandboxId,
    size,
  }: { turn: TurnRequest; execution: TurnExecutionContext; sandboxId: string; size: InstanceSize },
): Promise<InstanceSize | null> => {
  const larger = sizeAfterOutOfMemory(size);
  if (!larger || !(await host.ownsExactTurn(turn)) || (await host.ctx.storage.get<boolean>("terminal"))) {
    return null;
  }
  // Save the old container's files (or keep a disk copy the larger one starts from) before it is destroyed, so they
  // never depend on the new size starting, and no late save from the old container can follow the next turn's work.
  const save = await agentSaveHold(host, turn, "The agent ran out of memory before it could save its workspace.");
  if (save) {
    await host
      .sandbox(sandboxId, size, "world")
      .destroy({ keepSnapshot: true, save: { ...save, sandboxId, holder: `replaced:${turn.turnId}:${turn.attemptGeneration}` } })
      .catch((error: unknown) =>
        log("error", "agent_oom_resize_save_failed", { turnId: turn.turnId, message: errorMessage(error) }),
      );
  }
  await host.ctx.storage.delete(agentExecutionMarkerKey(turn.turnId, turn.attemptGeneration!));
  await host.destroySandboxDurably({ sandboxId, size, workload: "world" }, "agent_oom_resize", true);
  execution.assertActive();
  await host.ctx.storage.put({
    sandboxId,
    sandboxSize: larger,
    [AGENT_CONTAINER_SIZE_KEY]: larger,
  });
  execution.assertActive();
  await host.assertAgentExecutionActive(turn, execution);
  const watchdogDeadlineAt = Date.now() + agentLivenessWindowMs(turn);
  await host.ctx.storage.put(AGENT_WATCHDOG_DEADLINE_KEY, watchdogDeadlineAt);
  await host.ctx.storage.setAlarm(Math.min(watchdogDeadlineAt, Date.now() + AGENT_TURN_HEARTBEAT_MS));
  execution.assertActive();
  log("info", "agent_turn_resized", {
    turnId: turn.turnId,
    threadId: turn.threadId,
    instanceType: INSTANCE_TIERS[larger].instanceType,
  });
  await host
    .event(
      turn,
      "auto",
      "resized",
      { reason: "out_of_memory", instanceType: INSTANCE_TIERS[larger].instanceType },
      false,
      execution.signal,
    )
    .catch(() => undefined);
  return larger;
};

export const runContainerAgentTurn = async (
  host: ContainerTurnHost,
  turn: TurnRequest,
  sandboxId: string,
  execution: TurnExecutionContext,
): Promise<void> => {
  const commandTimeoutMs = Number(host.env.TURN_TIMEOUT_MS);
  const requestStarted = performance.now();
  const turnStartedAt = Date.now();
  const ownerWorld = await turnWorldName(host.env, turn);
  const idleTimeoutMs = turnSleepAfterMs(host.env, turn);
  let sandbox = host.sandbox(
    sandboxId,
    "large",
    "world",
    ownerWorld,
    idleTimeoutMs,
    turn.ownerId,
  );
  const sessionId = agentTurnSessionId(turn.turnId);
  const daemonDirectory = attachedToolPaths({
    turnId: turn.turnId,
    attemptGeneration: turn.attemptGeneration!,
  }).directory;
  log("info", "agent_turn_started", {
    conversationId: turn.conversationId ?? null,
    turnId: turn.turnId,
    threadId: turn.threadId,
    role: turn.agentRole ?? "agent",
    sessionId: host.ctx.id.toString(),
    sandbox: sandboxId.slice(0, 16),
    startedAt: turnStartedAt,
  });
  let prewarmed: Promise<ExecutionSession> | undefined;
  try {
    execution.assertActive();
    const proposedSize: InstanceSize = initialInstanceSize({
      workspace: turn.workspace,
    });
    let size = await agentContainerSize(
      host.ctx.storage,
      BUILD_SESSION_CONTAINER_SIZE_KEYS,
      proposedSize,
    );
    await host.ctx.storage.put({
      sandboxSize: size,
      ...(turn.agentRole !== "orchestrator" && size !== "small"
        ? { [AGENT_CONTAINER_SIZE_KEY]: size }
        : {}),
    });
    execution.assertActive();
    sandbox = host.sandbox(sandboxId, size, "world", ownerWorld, idleTimeoutMs, turn.ownerId);
    const contextStarted = performance.now();
    const slot =
      turn.preclaimed?.acquiredSandboxId === sandboxId
        ? Promise.resolve()
        : acquireAgentContainerSlot(host, turn, sandboxId, execution);
    slot.catch(() => undefined);
    const orchestrator = turn.agentRole === "orchestrator";
    const sessionOptions = {
      id: sessionId,
      ...(turn.agentRole !== "orchestrator" ? {
        saveTarget: { turnId: turn.turnId, attemptGeneration: turn.attemptGeneration!, view: turnSaveKey(turn) },
      } : {}),
      cwd: "/opt/stella",
      commandTimeoutMs,
      env: executorSessionEnvironment(),
      ...(orchestrator
        ? {
            normalize: {
              root: WORLD_ROOT,
              command: ["set -eux", ...normalizeToolWorkspaceRootLines(WORLD_ROOT)].join("; "),
            },
          }
        : {}),
    };
    let prewarmMs: number | undefined;
    prewarmed = slot.then(async () => {
      const started = performance.now();
      const opened = await withInfrastructureDeadline(
        openAgentSession(sandbox, sessionOptions),
        AGENT_SESSION_OPEN_DEADLINE_MS,
        AGENT_SESSION_STUCK_MESSAGE,
      ).catch(async (error: unknown) => {
        if (!orchestrator && turn.threadId && error instanceof Error && error.message === AGENT_SESSION_STUCK_MESSAGE) {
          const next = await moveThreadOffStuckSandbox(
            host.ctx.storage,
            { ownerId: turn.ownerId, threadId: turn.threadId },
            sandboxId,
          ).catch(() => null);
          log("error", "agent_sandbox_abandoned", {
            turnId: turn.turnId,
            threadId: turn.threadId,
            sandbox: sandboxId.slice(0, 16),
            next: next ? next.slice(0, 16) : null,
          });
        }
        throw error;
      });
      prewarmMs = Math.round(performance.now() - started);
      return opened;
    });
    prewarmed.catch(() => undefined);

    const startedEvent = host.event(
      turn,
      "auto",
      "started",
      { threadId: turn.threadId },
      false,
      execution.signal,
    );
    startedEvent.catch(() => undefined);

    const cloudSkillHome =
      host.env.AGENT_HOME && !orchestrator
        ? new CloudHomeStore(host.env.AGENT_HOME, {
            control: gateHomeControl(host.env.OWNER_GATES, turn.ownerId),
            ownerId: turn.ownerId,
            ownerGeneration: turn.ownerGeneration,
            assertExternalWrite: async () =>
              await host.assertAgentExecutionActive(turn, execution),
          })
        : undefined;
    const slackSkills = isSlackConversationId(turn.conversationId ?? turn.originConversationId ?? "");
    const cloudSkillCatalogPromise = cloudSkillHome
      ? (turn.preclaimed?.generalSkills
          ? Promise.resolve(turn.preclaimed.generalSkills)
          : cloudSkillHome.loadSkillCatalog("general")
        ).then((catalog) => (slackSkills ? slackSkillCatalog(catalog) : catalog))
      : Promise.resolve(undefined);
    cloudSkillCatalogPromise.catch(() => undefined);

    const claudeAccountPromise =
      turn.execution?.engine === "anthropic"
        ? turn.preclaimed?.claudeAccount
          ? Promise.resolve().then(() =>
              resolveClaudeCloudAccountValue(turn.preclaimed!.claudeAccount!),
            )
          : claudeCloudAccountFor(host.env, turn)
        : Promise.resolve(null);
    claudeAccountPromise.catch(() => undefined);
    const testClaudeSeedPromise =
      turn.execution?.engine === "anthropic" && testClaudeConfigured(host.env)
        ? testClaudeSeedFile(host.env, turn.ownerId)
        : Promise.resolve(null);
    testClaudeSeedPromise.catch(() => undefined);
    const devicesAndRulesPromise: Promise<[string | undefined, string | undefined]> = orchestrator
      ? Promise.resolve([undefined, undefined])
      : Promise.all([
          turn.preclaimed?.devices !== undefined
            ? Promise.resolve(formatAgentDevicesSection(turn.preclaimed.devices))
            : agentDevicesSection(host.env, turn),
          agentRulesSection(host.env, turn, turn.preclaimed),
        ]);
    devicesAndRulesPromise.catch(() => undefined);

    const turnStateTask = (async () => {
      if (!turn.preclaimed?.agentLogEmpty) {
        await importAgentLogIntoThread(host, turn, execution.signal);
        execution.assertActive();
      }
      const history = host.fetchCanonicalAgentHistory(turn, {
        excludeCurrentTurn: true,
        signal: execution.signal,
      });
      execution.assertActive();

      let resolvedTurnState =
        history.length === 0 && turn.preclaimed?.emptyHistoryTurnState
          ? turn.preclaimed.emptyHistoryTurnState
          : await host.resolveAgentTurnState(
              turn,
              await nativeHistoryCursorFromRows(history),
            );
      execution.assertActive();
      if (resolvedTurnState.workspacePublication) {
        const canonicalHistoryCursor = await nativeHistoryCursorFromRows(history);
        if (!resolvedTurnState.workspacePublication.publishable) {
          throw new AgentTurnError(
            "This workspace is still recovering a previous agent turn. Try again shortly.",
          );
        }
        host.assertAgentTurnIdentity(turn);
        await host.publishAgentTurnWorkspace(
          turn,
          canonicalHistoryCursor,
          resolvedTurnState.workspacePublication.operationId,
        );
        execution.assertActive();
        resolvedTurnState = await host.resolveAgentTurnState(
          turn,
          canonicalHistoryCursor,
        );
        execution.assertActive();
        if (resolvedTurnState.workspacePublication) {
          throw new AgentTurnError(
            "This workspace is still recovering a previous agent turn. Try again shortly.",
          );
        }
      }
      return { history, resolvedTurnState };
    })();

    const [{ history, resolvedTurnState }, cloudSkillCatalog] = await Promise.all([
      turnStateTask,
      cloudSkillCatalogPromise,
    ]);
    const turnStateWorkspaceRestore = resolvedTurnState.workspace;
    const turnStateThreadRestore = resolvedTurnState.restore;
    if (
      resolvedTurnState.threadRegistryPresent &&
      !turnStateThreadRestore &&
      turn.execution === undefined
    ) {
      throw new AgentTurnError(
        "This agent's saved session no longer matches its cloud conversation. Start a new agent thread to continue safely.",
      );
    }
    execution.assertActive();

    const contextMs = Math.round(performance.now() - contextStarted);
    await slot;
    execution.assertActive();
    const slotWaitMs = Math.round(performance.now() - contextStarted);
    log("info", "agent_container_prewarm", {
      turnId: turn.turnId,
      threadId: turn.threadId,
      contextMs,
      slotWaitMs,
      ...(prewarmMs === undefined ? {} : { prewarmMs }),
    });
    let attempt: Awaited<ReturnType<ContainerTurnHost["runAgentAttempt"]>>;
    try {
      attempt = await host.runAgentAttempt({
        turn,
        execution,
        sandbox,
        size,
        ownerWorld,
        sessionPromise: prewarmed,
        startedEvent,
        claudeAccountPromise,
        testClaudeSeedPromise,
        devicesAndRulesPromise,
        turnStateWorkspaceRestore,
        turnStateThreadRestore,
        turnStateThreadRestoreConfirmationRequired:
          resolvedTurnState.confirmationRequired,
        history,
        cloudSkillHome,
        cloudSkillCatalog,
        commandTimeoutMs,
        sessionId,
      });
    } catch (error) {
      // The sandbox's Durable Object was reset (CPU or memory budget, deploy, lost
      // connection) before the executor started, so no model work ran: start it once more.
      if (
        !isDurableObjectResetFailure(errorMessage(error)) ||
        (await host.exactAgentExecutionMarker(turn).then(
          (marker) => marker !== undefined,
          () => true,
        ))
      ) {
        throw error;
      }
      log("error", "agent_turn_sandbox_reset_retry", {
        turnId: turn.turnId,
        threadId: turn.threadId,
        message: errorMessage(error),
      });
      await Effect.runPromise(Effect.sleep(SANDBOX_RESET_RETRY_DELAY_MS));
      execution.assertActive();
      await host.assertAgentExecutionActive(turn, execution);
      sandbox = host.sandbox(sandboxId, size, "world", ownerWorld, idleTimeoutMs, turn.ownerId);
      attempt = await host.runAgentAttempt({
        turn,
        execution,
        sandbox,
        size,
        ownerWorld,
        startedEvent,
        claudeAccountPromise,
        testClaudeSeedPromise,
        devicesAndRulesPromise,
        turnStateWorkspaceRestore,
        turnStateThreadRestore,
        turnStateThreadRestoreConfirmationRequired:
          resolvedTurnState.confirmationRequired,
        history,
        cloudSkillHome,
        cloudSkillCatalog,
        commandTimeoutMs,
        sessionId,
      });
    }
    execution.assertActive();

    while (attempt.oom) {
      const resized = await resizeAfterOutOfMemory(host, { turn, execution, sandboxId, size });
      if (!resized) break;
      size = resized;
      execution.assertActive();
      sandbox = host.sandbox(sandboxId, size, "world", ownerWorld, idleTimeoutMs, turn.ownerId);
      attempt = await host.runAgentAttempt({
        turn,
        execution,
        sandbox,
        size,
        ownerWorld,
        startedEvent,
        claudeAccountPromise,
        testClaudeSeedPromise,
        devicesAndRulesPromise,
        turnStateWorkspaceRestore,
        turnStateThreadRestore,
        turnStateThreadRestoreConfirmationRequired:
          resolvedTurnState.confirmationRequired,
        history,
        cloudSkillHome,
        cloudSkillCatalog,
        commandTimeoutMs,
        sessionId,
      });
      execution.assertActive();
    }
    if (!attempt.result.ok && attempt.result.error === CLOUD_DRIVE_VIEW_MISSING_ERROR) {
      await leaveSandboxWithoutDrive(host, turn, sandboxId);
    }
    await completeAgentTurn(host, {
      turn,
      execution,
      attempt,
      sandbox,
      size,
      sandboxId,
      sessionId,
      daemonDirectory,
      requestStarted,
      turnStartedAt,
    });
  } catch (error) {
    await prewarmed?.catch(() => undefined);
    await failAgentTurn(host, turn, error);
  } finally {
    await host.unregisterTurn(turn);
  }
};

/**
 * How the container is released after a turn's end-of-turn saves: a failed save holds it and retries (the same
 * hold pi agents get, with the same note to Stella), a successful one ends an earlier turn's hold. Executors that
 * predate workspaceSave report nothing, and are released as before.
 */
const workspaceSaveRelease = async (
  host: ContainerTurnHost,
  turn: TurnRequest,
  result: AgentExecutorResult,
): Promise<{ unsaved?: Omit<SandboxUnsavedHold, "sandboxId" | "holder">; saved?: true }> => {
  const save = result.workspaceSave;
  if (!save || turn.agentRole === "orchestrator") return {};
  if (!save.world && !save.drive) return { saved: true };
  if (!turn.threadId || !Number.isSafeInteger(turn.attemptGeneration)) return {};
  const conversationId = turn.originConversationId ?? turn.conversationId;
  const worldName = await turnWorldName(host.env, turn).catch((error: unknown) => {
    log("error", "agent_turn_save_hold_failed", { turnId: turn.turnId, message: errorMessage(error) });
    return undefined;
  });
  if (!worldName) return {};
  const unsaved = {
    ownerId: turn.ownerId,
    ownerGeneration: turn.ownerGeneration,
    threadId: turn.threadId,
    worldName,
    view: turnSaveKey(turn),
    turnId: turn.turnId,
    attemptGeneration: turn.attemptGeneration!,
    ...(conversationId ? { conversationId } : {}),
    ...(save.world ? { worldError: save.world } : {}),
    ...(save.drive ? { driveError: save.drive } : {}),
  };
  log("error", "agent_turn_save_failed", {
    turnId: turn.turnId,
    threadId: turn.threadId,
    ...(save.world ? { worldError: save.world.slice(0, 500) } : {}),
    ...(save.drive ? { driveError: save.drive.slice(0, 500) } : {}),
  });
  await ownerGateStub(host.env.OWNER_GATES, turn.ownerId)
    .ownerInternal({
      name: "agentThreads.workspaceSave",
      args: {
        ownerGeneration: turn.ownerGeneration,
        threadId: turn.threadId,
        ...(conversationId ? { conversationId } : {}),
        eventId: `workspace-save:unsaved:${turn.turnId}:${turn.attemptGeneration}`.slice(0, 256),
        text: unsavedWorkspaceNote(turn.threadId, save),
      },
      ownerGeneration: turn.ownerGeneration,
    })
    .catch((error: unknown) =>
      log("error", "agent_turn_save_note_failed", { turnId: turn.turnId, message: errorMessage(error) }),
    );
  return { unsaved };
};

const agentLostRelease = async (
  host: ContainerTurnHost,
  turn: TurnRequest,
): Promise<{ unsaved?: Omit<SandboxUnsavedHold, "sandboxId" | "holder">; stopAgent?: true; agentStartedAt?: number }> => {
  const unsaved = await agentSaveHold(host, turn, "The agent stopped before it could save its workspace.");
  if (!unsaved) return {};
  const startedAt = await agentStartedAt(host.ctx.storage, turn);
  return { unsaved, stopAgent: true, ...(startedAt ? { agentStartedAt: startedAt } : {}) };
};

type AgentTurnCompletion = {
  turn: TurnRequest;
  execution: TurnExecutionContext;
  attempt: AgentAttemptOutcome;
  sandbox: ReturnType<BuildSessionInternals["sandbox"]>;
  size: InstanceSize;
  sandboxId: string;
  sessionId: string;
  daemonDirectory: string;
  requestStarted: number;
  turnStartedAt: number;
};

const completeAgentTurn = async (
  host: ContainerTurnHost,
  {
    turn,
    execution,
    attempt,
    sandbox,
    size,
    sandboxId,
    sessionId,
    daemonDirectory,
    requestStarted,
    turnStartedAt,
  }: AgentTurnCompletion,
): Promise<void> => {
  const { coldContainerStartMs, restoreMs } = attempt;
  await settleAdmittedMessages(host.env, turn, attempt.result.admitted);
  if (attempt.result.timings) {
    log("info", "agent_turn_timing", {
      conversationId: turn.conversationId ?? null,
      turnId: turn.turnId,
      threadId: turn.threadId,
      role: turn.agentRole ?? "agent",
      turnStartedAt,
      executor: attempt.result.timings,
    });
  }
  let result = attempt.result;
  if (
    !(await host.ownsExactTurn(turn)) ||
    (await host.ctx.storage.get<boolean>("terminal"))
  ) {
    await host
      .releaseAgentSessionResources({
        sandboxId,
        size,
        workload: "world",
        sessionId,
        daemonDirectory,
        ...(await workspaceSaveRelease(host, turn, attempt.result)),
      })
      .catch(() => undefined);
    log("info", "agent_turn_superseded", {
      turnId: turn.turnId,
      threadId: turn.threadId,
    });
    return;
  }

  const pressure =
    turn.agentRole === "orchestrator"
      ? undefined
      : await probeAgentContainerPressure({
          sandbox,
          size,
          storage: host.ctx.storage,
          keys: BUILD_SESSION_CONTAINER_SIZE_KEYS,
          log,
          fields: { turnId: turn.turnId, threadId: turn.threadId },
        }).catch(() => undefined);

  if (result.checkpointPolicy === "builder_fallback") {
    try {
      const marker = await host.exactAgentExecutionMarker(turn);
      if (!marker) {
        throw new Error("Agent execution recovery marker was missing.");
      }
      await host.quiesceCurrentAgentSession(turn);
      const fallbackReceipt =
        await host.reconcileAgentCheckpointAfterQuiescence(
          turn,
          marker,
          result.error ??
            "The agent stopped unexpectedly after making workspace changes.",
          result.builderFallback,
        );
      result = {
        ...result,
        checkpointPolicy: undefined,
        turnStateCheckpoint: fallbackReceipt,
      };
    } catch (error) {
      if (
        error instanceof TurnStateRegistryBookkeepingError &&
        result.builderFallback
      ) {
        await host.appendThreadTranscript(
          turn,
          result.builderFallback.messages,
        );
        const canonicalRows = host.fetchCanonicalAgentHistory(turn, {
          excludeCurrentTurn: false,
          signal: execution.signal,
        });
        if (
          (await nativeHistoryCursorFromRows(canonicalRows)) !==
          result.builderFallback.historyCursor
        ) {
          throw new Error(
            "Builder fallback transcript was not canonical after registry bookkeeping failed.",
          );
        }
        log("error", "turn_state_publish_failed", {
          turnId: turn.turnId,
          threadId: turn.threadId,
          phase: "checkpoint_registry",
          historyCursor: error.historyCursor,
          manifestId: error.manifestId,
          message: errorMessage(error.cause),
        });
        result = {
          ...result,
          checkpointPolicy: "preserve_prior",
          builderFallback: undefined,
        };
      } else {
        log("error", "agent_builder_fallback_deferred", {
          turnId: turn.turnId,
          threadId: turn.threadId,
          message: errorMessage(error),
        });
        await host.setExactTurnAlarm(turn, Date.now() + 1_000);
        return;
      }
    }
  }

  const checkpointMs =
    Number.isSafeInteger(result.checkpointMs) && result.checkpointMs! >= 0
      ? result.checkpointMs!
      : 0;
  let checkpointError: string | undefined;
  const checkpoint = result.turnStateCheckpoint;
  if (result.checkpointPolicy !== "preserve_prior") {
    if (!validTurnStateCheckpointReceipt(checkpoint)) {
      checkpointError =
        "The executor did not return a valid turn-state receipt.";
    } else {
      try {
        await host.assertAgentExecutionActive(turn, execution);
        const canonicalRows = host.fetchCanonicalAgentHistory(turn, {
          excludeCurrentTurn: false,
          signal: execution.signal,
        });
        execution.assertActive();
        if (
          (await nativeHistoryCursorFromRows(canonicalRows)) !==
          checkpoint.historyCursor
        ) {
          throw new Error(
            "The checkpoint transcript was not canonical in cloud history.",
          );
        }
        await host.publishAgentTurnWorkspace(
          turn,
          checkpoint.historyCursor,
          checkpoint.operationId,
        );
        execution.assertActive();
        const published = await host.resolveAgentTurnState(
          turn,
          checkpoint.historyCursor,
        );
        if (
          published.workspacePublication ||
          (checkpoint.manifestId !== undefined && !published.workspace) ||
          !published.restore ||
          published.restore.workspace?.manifestId !== checkpoint.manifestId
        ) {
          throw new Error(
            "The canonical turn state did not match its checkpoint receipt.",
          );
        }
      } catch (error) {
        if (!isTurnStateAuthorityError(error)) {
          log("error", "turn_state_publish_failed", {
            turnId: turn.turnId,
            threadId: turn.threadId,
            historyCursor: checkpoint.historyCursor,
            manifestId: checkpoint.manifestId,
            message: errorMessage(error),
          });
        } else {
          checkpointError = errorMessage(error);
        }
      }
    }
  }
  if (
    !(await host.ownsExactTurn(turn)) ||
    (await host.ctx.storage.get<boolean>("terminal"))
  ) {
    await host
      .releaseAgentSessionResources({
        sandboxId,
        size,
        workload: "world",
        sessionId,
        daemonDirectory,
        ...(await workspaceSaveRelease(host, turn, attempt.result)),
      })
      .catch(() => undefined);
    return;
  }
  if (checkpointError) {
    log("error", "agent_turn_state_invalid", {
      turnId: turn.turnId,
      threadId: turn.threadId,
      message: checkpointError,
    });
    await host
      .event(
        turn,
        "auto",
        "checkpoint_failed",
        {
          message:
            "Stella could not validate the durable workspace receipt for this turn.",
        },
        false,
        execution.signal,
      )
      .catch(() => undefined);
    execution.assertActive();
    if (result.ok) {
      result = {
        ...result,
        ok: false,
        error:
          "Stella could not validate the durable workspace receipt for this turn. Please retry before continuing this agent.",
        finalText:
          `${result.finalText ?? ""}\n\nHeads up: Stella could not validate the durable workspace receipt for this turn. Please retry before continuing this agent.`.trim(),
      };
    }
  }

  const wallClockMs = Math.round(performance.now() - requestStarted);
  let pending: PendingTerminal;
  if (result.ok) {
    pending = {
      turnId: turn.turnId,
      attemptGeneration: turn.attemptGeneration!,
      kind: "completed",
      payload: {
        finalText: result.finalText ?? "",
        ...(result.waitingFor ? { waitingFor: result.waitingFor, ...(result.wakers?.length ? { wakers: result.wakers } : {}) } : {}),
        ...(result.finished === true && !result.waitingFor ? { finished: true } : {}),
        usage: result.usage,
        coldContainerStartMs,
        restoreMs,
        checkpointMs,
        wallClockMs,
        instanceType: INSTANCE_TIERS[size].instanceType,
      },
    };
    if (pressure) {
      pending.payload = {
        ...pending.payload,
        finalText: `${result.finalText ?? ""}\n\n${pressure.note}`.trim(),
      };
    }
  } else {
    let message = result.error ?? "The agent failed.";
    if (pressure) message = `${message}\n\n${pressure.note}`;
    if (checkpointError) {
      message = `${message} Do not continue this agent until the turn is retried.`;
    }
    pending = {
      turnId: turn.turnId,
      attemptGeneration: turn.attemptGeneration!,
      kind: "failed",
      payload: { message },
      threadError: message,
    };
  }
  if (result.ok && turn.agentRole !== "orchestrator") {
    const viewPaths = await pendingViewPaths(host.ctx.storage, turn);
    await publishCloudFiles(host.env, turn, result.finalText ?? "", viewPaths).catch(() =>
      log("error", "agent_linked_files_failed", { turnId: turn.turnId }),
    );
    const move = await takeAgentMove(host.ctx.storage, host.env, turn);
    if (move && "failed" in move && pending.kind === "completed") {
      const finalText = (pending.payload as { finalText?: string }).finalText ?? "";
      pending = {
        ...pending,
        payload: {
          ...(pending.payload as Record<string, unknown>),
          finalText: `${finalText}\n\n[switch_to: the move did not happen: ${move.failed} The agent still runs in the cloud; message it to carry on there.]`.trim(),
        },
      } as PendingTerminal;
    }
  }
  const delivered = await host.deliverTerminal(turn, pending);
  const background =
    result.backgroundWork && turn.agentRole !== "orchestrator" && turn.threadId
      ? {
          ownerId: turn.ownerId,
          ownerGeneration: turn.ownerGeneration,
          threadId: turn.threadId,
          save: { worldName: await turnWorldName(host.env, turn), view: turnSaveKey(turn), turnId: turn.turnId,
            attemptGeneration: turn.attemptGeneration!, conversationId: turn.originConversationId ?? turn.conversationId },
          commands: result.backgroundWork.commands,
          restartEventId: result.backgroundWork.restartEventId,
          incarnation: result.backgroundWork.incarnation,
          revision: result.backgroundWork.revision,
        }
      : undefined;
  await host
    .releaseAgentSessionResources({
      sandboxId,
      size,
      workload: "world",
      sessionId,
      daemonDirectory,
      ...(pressure?.resizedTo ? { warm: false } : {}),
      ...(background ? { background } : {}),
      ...(attempt.agentLost
        ? await agentLostRelease(host, turn)
        : await workspaceSaveRelease(host, turn, attempt.result)),
    })
    .catch(() => undefined);
  if (delivered && (await host.ownsExactTurn(turn))) {
    if (await host.settleTerminalTransientWrites(turn)) {
      await host.deleteTurnStoragePreservingExactCancellations(turn, true);
    } else {
      await host.setExactTurnAlarm(turn, Date.now() + 30_000);
    }
  }
  log("info", "agent_turn_finished", {
    turnId: turn.turnId,
    threadId: turn.threadId,
    ok: result.ok,
    wallClockMs,
    ...takeBrokerCallCounts(turn.turnId),
  });
  emitCloudTurnTelemetry(host.ctx, host.env, turn, {
    type: "cloud.turn",
    workload: "agent",
    phase: result.ok ? "completed" : "failed",
    wallClockMs,
    coldContainerStartMs,
    restoreMs,
    checkpointMs,
    ...(typeof result.usage?.inputTokens === "number"
      ? { inputTokens: result.usage.inputTokens }
      : {}),
    ...(typeof result.usage?.outputTokens === "number"
      ? { outputTokens: result.usage.outputTokens }
      : {}),
    ...(typeof result.usage?.llmCalls === "number"
      ? { llmCalls: result.usage.llmCalls }
      : {}),
    instanceType: INSTANCE_TIERS[size].instanceType,
  });
};

const failAgentTurn = async (
  host: ContainerTurnHost,
  turn: TurnRequest,
  error: unknown,
): Promise<void> => {
  const message = errorMessage(error);
  if (host.builderFallbackRecoveries.has(turn.turnId)) {
    log("info", "agent_turn_yielded_to_builder_fallback", {
      turnId: turn.turnId,
      threadId: turn.threadId,
      message,
    });
    return;
  }
  let executionMarker: AgentExecutionMarker | undefined;
  try {
    executionMarker = await host.exactAgentExecutionMarker(turn);
  } catch (markerError) {
    log("error", "agent_recovery_marker_invalid", {
      turnId: turn.turnId,
      threadId: turn.threadId,
      message: errorMessage(markerError),
    });
    await host.setExactTurnAlarm(turn, Date.now() + 30_000);
    return;
  }
  if (
    executionMarker &&
    !(
      error instanceof CapturedSessionAbandonedError &&
      error.disposition === "compute_released"
    ) &&
    !(error instanceof AgentTurnAuthorityLostError) &&
    !(error instanceof OwnerPurgeFenceError) &&
    (await host.ownsExactTurn(turn)) &&
    !(await host.ctx.storage.get<boolean>("terminal"))
  ) {
    log("error", "agent_turn_recovery_scheduled", {
      turnId: turn.turnId,
      threadId: turn.threadId,
      message,
    });
    await host.mutateExactTurn(turn, async (txn) => {
      await txn.put(AGENT_RECOVERY_PENDING_KEY, agentRecoveryIdentity(turn));
      await txn.setAlarm(Date.now() + 1_000);
    });
    return;
  }
  if (await host.ctx.storage.get<boolean>("terminal")) return;
  if (
    (await host.ctx.storage.get<string>(AGENT_STALLED_KEY)) ===
      agentRecoveryIdentity(turn) &&
    (await host.ownsExactTurn(turn))
  ) {
    log("error", "agent_turn_stalled_before_executor", {
      turnId: turn.turnId,
      threadId: turn.threadId,
      message,
    });
    await host.mutateExactTurn(turn, async (txn) => {
      await txn.setAlarm(Date.now() + 1_000);
    });
    return;
  }
  try {
    await host.terminateCurrentAgentSession(turn);
  } catch (releaseError) {
    log("error", "agent_session_release_deferred", {
      turnId: turn.turnId,
      threadId: turn.threadId,
      message: errorMessage(releaseError),
    });
    await host.claimTerminalDecision(
      turn,
      {
        turnId: turn.turnId,
        attemptGeneration: turn.attemptGeneration!,
        kind: "failed",
        payload: {
          message: "The agent hit a problem and stopped. Try again.",
        },
        threadError: "The agent hit a problem and stopped. Try again.",
        terminateSandbox: true,
      },
      Date.now() + 30_000,
    );
    return;
  }
  const failureCode = classifyAgentFailureDiagnostic(message);
  log("error", "agent_turn_failed", {
    turnId: turn.turnId,
    threadId: turn.threadId,
    message,
    failureCode,
  });
  if (error instanceof AgentTurnAuthorityLostError) {
    log("info", "agent_turn_authority_lost", {
      turnId: turn.turnId,
      threadId: turn.threadId,
      attemptGeneration: turn.attemptGeneration,
    });
    return;
  }
  if (!(await host.ownsExactTurn(turn))) return;
  if (await host.ctx.storage.get<boolean>("terminal")) return;
  if (error instanceof OwnerPurgeFenceError) {
    try {
      await host.cleanupOwnerPurgedTurnStorage(turn);
    } catch (cleanupError) {
      log("error", "owner_purge_agent_cleanup_failed", {
        turnId: turn.turnId,
        message: errorMessage(cleanupError),
      });
    }
    return;
  }
  const friendly =
    error instanceof AgentTurnError
      ? error.userMessage
      : containerBudgetMessage(error) ??
        (devAcceptanceProbesEnabled(host.env)
        ? `${agentFailureMessage(failureCode, turn.turnId, message)} [diagnostic: turn.${failureCode}]`
        : agentFailureMessage(failureCode, turn.turnId, message));
  const delivered = await host.deliverTerminal(turn, {
    turnId: turn.turnId,
    attemptGeneration: turn.attemptGeneration!,
    kind: "failed",
    payload: { message: friendly },
    threadError: friendly,
  });
  if (delivered && (await host.ownsExactTurn(turn))) {
    if (await host.settleTerminalTransientWrites(turn)) {
      await host.deleteTurnStoragePreservingExactCancellations(turn, true);
    } else {
      await host.setExactTurnAlarm(turn, Date.now() + 30_000);
    }
  }
};

const EXECUTOR_ADOPTION_POLL_MS = 2_000;
const EXECUTOR_ADOPTION_MAX_UNOBSERVED = 30;
const OWNER_FENCE_ADOPTION_RETRY_MS = 5_000;

const adoptionSleep = async (
  milliseconds: number,
  execution: TurnExecutionContext,
): Promise<void> => {
  await sleepWithAbort(milliseconds, execution.signal, (signal) =>
    signal.reason instanceof Error
      ? signal.reason
      : new Error("Agent executor adoption was canceled."),
  );
  execution.assertActive();
};

const observeAdoptedAgentAttempt = async (
  host: ContainerTurnHost,
  {
    turn,
    execution: turnExecution,
    sandbox,
    size,
  }: {
    turn: TurnRequest;
    execution: TurnExecutionContext;
    sandbox: ReturnType<BuildSessionInternals["sandbox"]>;
    size: InstanceSize;
  },
): Promise<AgentAttemptOutcome> => {
  const executorProcessId = sessionName(
    `agent-executor-${turn.turnId}-${turn.attemptGeneration}`,
  );
  const attemptPaths = cloudTurnAttemptPaths(
    await nativeStateThreadHash(turn),
    turn.attemptGeneration!,
  );
  const brokerCredentialsPath = turnBrokerCredentialsPath(
    attemptPaths.directory,
  );
  const brokerRecordKey = turnBrokerStorageKey({
    turnId: turn.turnId,
    attemptGeneration: turn.attemptGeneration!,
  });
  const endPhase: Record<string, unknown> = { adoptedAt: Date.now() };
  let execution: Execution | undefined;
  let capturedExecutionError: unknown;
  let recordedExecutorResultText: string | undefined;
  let recordedResultProcessQuiesced = false;
  let containerRunning = true;
  const exitedExecution = async (process: {
    exitCode?: number;
    status: string;
    getLogs(): Promise<{ stdout: string; stderr: string }>;
  }): Promise<Execution> => {
    const logs = await withInfrastructureDeadline(
      process.getLogs(),
      60_000,
      "Adopted agent executor output exceeded its transfer deadline.",
    );
    const exitCode = Number.isSafeInteger(process.exitCode)
      ? process.exitCode!
      : process.status === "completed"
        ? 0
        : 1;
    return {
      success: exitCode === 0,
      exitCode,
      stdout: logs.stdout,
      stderr: logs.stderr,
    };
  };
  try {
    let unobserved = 0;
    while (true) {
      turnExecution.assertActive();
      let process: Awaited<ReturnType<typeof sandbox.getProcess>> | undefined;
      if (await host.sandboxContainerRunning(sandbox)) {
        process = await withInfrastructureDeadline(
          sandbox.getProcess(executorProcessId),
          20_000,
          "Adopted agent executor status did not settle.",
        ).catch((error: unknown) => {
          log("error", "agent_executor_adoption_status_failed", {
            turnId: turn.turnId,
            message: errorMessage(error),
          });
          return undefined;
        });
      }
      if (process === undefined) {
        unobserved += 1;
        if (unobserved >= EXECUTOR_ADOPTION_MAX_UNOBSERVED) {
          containerRunning = await host.sandboxContainerRunning(sandbox);
          throw new Error(
            "The agent's executor could not be observed after its session restarted.",
          );
        }
        await adoptionSleep(EXECUTOR_ADOPTION_POLL_MS, turnExecution);
        continue;
      }
      unobserved = 0;
      if (process === null) {
        throw new Error(
          "The agent's executor was gone when its session restarted.",
        );
      }
      if (
        process.status === "completed" ||
        process.status === "failed" ||
        process.status === "killed" ||
        process.status === "error"
      ) {
        endPhase.first = "execution";
        endPhase.firstAt = Date.now();
        execution = await exitedExecution(process);
        recordedResultProcessQuiesced = true;
        break;
      }
      const resultText = await readCloudAgentTurnResultText(
        sandbox,
        attemptPaths.result,
      );
      if (resultText !== undefined) {
        parsePublishedExecutorResult(resultText);
        endPhase.first = "result_file";
        endPhase.firstAt = Date.now();
        recordedExecutorResultText = resultText;
        await adoptionSleep(1_000, turnExecution);
        const settled = await withInfrastructureDeadline(
          sandbox.getProcess(executorProcessId),
          20_000,
          "Adopted agent executor status did not settle.",
        ).catch(() => undefined);
        if (
          settled &&
          (settled.status === "completed" ||
            settled.status === "failed" ||
            settled.status === "killed" ||
            settled.status === "error")
        ) {
          execution = await exitedExecution(settled);
        } else {
          await withInfrastructureDeadline(
            sandbox.killProcess(executorProcessId, "SIGKILL"),
            10_000,
            "Completed agent executor could not be quiesced.",
          );
        }
        recordedResultProcessQuiesced = true;
        break;
      }
      await adoptionSleep(EXECUTOR_ADOPTION_POLL_MS, turnExecution);
    }
    turnExecution.assertActive();
  } catch (error) {
    capturedExecutionError = error;
  } finally {
    endPhase.quiescedAt = Date.now();
    // Any call into a stopped container starts a fresh one, which holds none of this attempt.
    if (containerRunning && (await host.sandboxContainerRunning(sandbox))) {
      recordedExecutorResultText ??= await readCloudAgentTurnResultText(
        sandbox,
        attemptPaths.result,
      ).catch((error: unknown) => {
        capturedExecutionError ??= error;
        return undefined;
      });
      await sandbox.deleteFile(brokerCredentialsPath).catch(() => undefined);
      await sandbox
        .exec(`rm -rf ${attemptPaths.directory}`)
        .catch(() => undefined);
    }
    await host.ctx.storage.transaction(async (txn) => {
      const current = await txn.get<TurnBrokerRecord>(brokerRecordKey);
      if (current?.state === "active") {
        await txn.put(
          brokerRecordKey,
          revokeTurnBrokerCredential(current, Date.now()),
        );
      }
    });
  }
  return agentAttemptOutcome(host, {
    turn,
    size,
    aborted: turnExecution.signal.aborted,
    recordedExecutorResultText,
    recordedResultProcessQuiesced,
    capturedExecutionError,
    execution,
    endPhase,
    coldContainerStartMs: 0,
    restoreMs: 0,
  });
};

export const runAdoptedAgentTurn = async (
  host: ContainerTurnHost,
  turn: TurnRequest,
  marker: AgentExecutionMarker,
  execution: TurnExecutionContext,
): Promise<void> => {
  const turnStartedAt = Math.min(Date.now(), marker.startedAt);
  const requestStarted = performance.now() - (Date.now() - turnStartedAt);
  const sessionId = agentTurnSessionId(turn.turnId);
  const daemonDirectory = attachedToolPaths({
    turnId: turn.turnId,
    attemptGeneration: turn.attemptGeneration!,
  }).directory;
  const { sandboxId, size } = marker;
  let handedOff = false;
  try {
    while (true) {
      try {
        turn.ownerPurgeGeneration = await host.registerTurn(turn);
        await host.assertTurnWritable(turn);
        break;
      } catch (error) {
        if (!(error instanceof OwnerFenceUnavailableError)) throw error;
        log("error", "agent_turn_adoption_fence_deferred", {
          turnId: turn.turnId,
          threadId: turn.threadId,
          message: errorMessage(error.cause ?? error),
        });
        await adoptionSleep(OWNER_FENCE_ADOPTION_RETRY_MS, execution);
      }
    }
    host.assertAgentTurnIdentity(turn);
    execution.assertActive();
    const sandbox = host.sandbox(
      sandboxId,
      size,
      "world",
      await turnWorldName(host.env, turn),
      turnSleepAfterMs(host.env, turn),
      turn.ownerId,
    );
    log("info", "agent_turn_adopted", {
      turnId: turn.turnId,
      threadId: turn.threadId,
      attemptGeneration: turn.attemptGeneration,
      sandbox: sandboxId.slice(0, 16),
      executorStartedAt: marker.startedAt,
    });
    const attempt = await observeAdoptedAgentAttempt(host, {
      turn,
      execution,
      sandbox,
      size,
    });
    execution.assertActive();
    if (attempt.oom && (await resizeAfterOutOfMemory(host, { turn, execution, sandboxId, size }))) {
      handedOff = true;
      await runContainerAgentTurn(host, turn, sandboxId, execution);
      return;
    }
    await completeAgentTurn(host, {
      turn,
      execution,
      attempt,
      sandbox,
      size,
      sandboxId,
      sessionId,
      daemonDirectory,
      requestStarted,
      turnStartedAt,
    });
  } catch (error) {
    if (handedOff) throw error;
    await failAgentTurn(host, turn, error);
  } finally {
    if (!handedOff) await host.unregisterTurn(turn);
  }
};

export const runRestartedAgentTurn = async (
  host: ContainerTurnHost,
  turn: TurnRequest,
  sandboxId: string,
  execution: TurnExecutionContext,
): Promise<void> => {
  for (let probes = 1; ; probes += 1) {
    await host.assertAgentExecutionActive(turn, execution);
    const probe = await probeStartedExecutor(host, turn, sandboxId);
    if (probe.kind === "present") {
      log("info", "agent_turn_unrecorded_executor_adopted", {
        turnId: turn.turnId,
        threadId: turn.threadId,
        attemptGeneration: turn.attemptGeneration,
      });
      await runAdoptedAgentTurn(host, turn, probe.marker, execution);
      return;
    }
    if (probe.kind === "absent") {
      await runContainerAgentTurn(host, turn, sandboxId, execution);
      return;
    }
    log("error", "agent_turn_restart_probe_inconclusive", {
      turnId: turn.turnId,
      threadId: turn.threadId,
      attemptGeneration: turn.attemptGeneration,
      probes,
      reason: probe.reason,
    });
    await adoptionSleep(
      Math.min(RESTART_PROBE_RETRY_MAX_MS, RESTART_PROBE_RETRY_BASE_MS * 2 ** Math.min(probes - 1, 4)),
      execution,
    );
  }
};

const RESTART_PROBE_RETRY_BASE_MS = 2_000;
const RESTART_PROBE_RETRY_MAX_MS = 30_000;

type StartedExecutorProbe =
  | { kind: "present"; marker: AgentExecutionMarker }
  | { kind: "absent" }
  | { kind: "unknown"; reason: string };

const probeStartedExecutor = async (
  host: ContainerTurnHost,
  turn: TurnRequest,
  sandboxId: string,
): Promise<StartedExecutorProbe> => {
  const size = await host.ctx.storage.get<InstanceSize>("sandboxSize");
  if (!size) return { kind: "absent" };
  const sandbox = host.sandbox(
    sandboxId,
    size,
    "world",
    await turnWorldName(host.env, turn),
    turnSleepAfterMs(host.env, turn),
    turn.ownerId,
  );
  // Any call into a stopped container starts a fresh one, which holds no executor.
  const container = await host.sandboxContainerState(sandbox);
  if (container === "stopped") return { kind: "absent" };
  if (container === "unknown") return { kind: "unknown", reason: "container_state_unreadable" };
  const executorProcessId = sessionName(`agent-executor-${turn.turnId}-${turn.attemptGeneration}`);
  let process: Awaited<ReturnType<typeof sandbox.getProcess>>;
  try {
    process = await withInfrastructureDeadline(
      sandbox.getProcess(executorProcessId),
      20_000,
      "Agent executor status did not settle.",
    );
  } catch (error) {
    return { kind: "unknown", reason: errorMessage(error) };
  }
  if (process === null) return { kind: "absent" };
  const markerKey = agentExecutionMarkerKey(turn.turnId, turn.attemptGeneration!);
  const marker = await host.ctx.storage.transaction(async (transaction) => {
    if (!exactTurnIdentityMatches(await transaction.get<TurnRequest>("turn"), turn)) return undefined;
    const recorded = await transaction.get<AgentExecutionMarker>(markerKey);
    if (recorded) return recorded;
    const value: AgentExecutionMarker = {
      schemaVersion: 1,
      turnId: turn.turnId,
      attemptGeneration: turn.attemptGeneration!,
      sandboxId,
      size,
      startedAt: Date.now(),
    };
    await transaction.put(markerKey, value);
    return value;
  });
  if (!marker) throw new AgentTurnAuthorityLostError();
  return { kind: "present", marker };
};

export const attachAgentWorld = async (
  host: ContainerTurnHost,
  args: {
    turn: TurnRequest;
    execution: TurnExecutionContext;
    sandbox: ReturnType<BuildSessionInternals["sandbox"]>;
    size: InstanceSize;
    ownerWorld?: string;
    sessionPromise?: Promise<ExecutionSession>;
    turnStateWorkspaceRestore?: TurnStateWorkspaceHead;
    turnStateThreadRestore?: TurnStateCandidate;
    turnStateThreadRestoreConfirmationRequired: boolean;
    history: AgentHistoryRow[];
    commandTimeoutMs: number;
    sessionId: string;
  },
): Promise<{
  session: ExecutionSession;
  ownerWorld: string;
  coldContainerStartMs: number;
  restoreMs: number;
  adoptedSession?: { sessionId: string; cliVersion: string; hydrated?: true };
  nativeRestored: boolean;
  deferredClearStateRoot?: string;
  consumedPrewarmedKeeper?: true;
}> => {
  const { turn, execution: turnExecution, sandbox } = args;
  const worldRoot = WORLD_ROOT;
  const attachStarted = performance.now();
  const phaseMs = (started: number): number =>
    Math.min(60 * 60_000, Math.max(0, Math.round(performance.now() - started)));
  const coldStarted = performance.now();
  turnExecution.assertActive();
  const materializeWorld = turn.agentRole !== "orchestrator";
  const worldNameStarted = performance.now();
  const worldNamePreparation = (
    args.ownerWorld ? Promise.resolve(args.ownerWorld) : turnWorldName(host.env, turn)
  ).then(
    (name) => ({ ok: true as const, name }),
    (error: unknown) => ({ ok: false as const, error }),
  );
  const sessionOptions = {
    id: args.sessionId,
    ...(turn.agentRole !== "orchestrator" ? {
      saveTarget: { turnId: turn.turnId, attemptGeneration: turn.attemptGeneration!, view: turnSaveKey(turn) },
    } : {}),
    cwd: "/opt/stella",
    commandTimeoutMs: args.commandTimeoutMs,
    env: executorSessionEnvironment(),
    ...(!materializeWorld
      ? {
          normalize: {
            root: worldRoot,
            command: ["set -eux", ...normalizeToolWorkspaceRootLines(worldRoot)].join("; "),
          },
        }
      : {}),
  };
  const session = args.sessionPromise
    ? await args.sessionPromise
    : await openAgentSession(sandbox, sessionOptions);
  turnExecution.assertActive();
  const coldContainerStartMs = phaseMs(coldStarted);

  const initialNormalizeMs = 0;
  const restoreStarted = performance.now();
  const preparedName = await worldNamePreparation;
  if (!preparedName.ok) {
    await sandbox.deleteSession(args.sessionId).catch(() => undefined);
    throw preparedName.error;
  }
  const worldNameMs = phaseMs(worldNameStarted);
  const { name } = preparedName;
  let materializationMs = 0;
  if (materializeWorld) {
    if (session.sessionHints?.worldMaterialized) {
      materializationMs = 0;
    } else {
      const materializationStarted = performance.now();
      const materialized = await materializeAgentWorld(session, {
        secret: builderServiceSecret(host.env),
        origin: host.env.CLOUD_BUILDER_PUBLIC_URL,
        worldRoot,
        worldName: name,
        turnId: turn.turnId,
        attemptGeneration: turn.attemptGeneration!,
        ttlMs: Math.max(1, Math.min(30 * 60_000, args.commandTimeoutMs)),
        timeoutMs: args.commandTimeoutMs,
        view: turnSaveKey(turn),
        background: args.commandTimeoutMs >= 10 * 60_000,
      });
      if (!materialized.ok) throw new AgentTurnError(materialized.message);
      await session.markWorldMaterialized?.(name).catch(() => undefined);
      turnExecution.assertActive();
      materializationMs = phaseMs(materializationStarted);
    }
  }
  let restoreMs = phaseMs(restoreStarted);

  let nativeRestoreMs = 0;
  let clearStateMs = 0;
  let deferredClearStateRoot: string | undefined;
  let consumedPrewarmedKeeper = false;
  let nativeRestore: "current" | "restored" | undefined;
  let adoptedSession: { sessionId: string; cliVersion: string; hydrated?: true } | undefined;
  const orchestratorSpec =
    turn.agentRole === "orchestrator"
      ? (turn.orchestratorCli ??
        readOrchestratorCliSpec(host.ctx.storage.sql, {
          turnId: turn.turnId,
          attemptGeneration: turn.attemptGeneration!,
        }))
      : undefined;
  const replacesSession = Boolean(orchestratorSpec?.hydrateSession || orchestratorSpec?.startFresh);
  const nativeArchive = replacesSession ? undefined : args.turnStateThreadRestore?.native;
  if (turn.execution?.engine === "anthropic" && !nativeArchive) {
    const stateRoot = cloudNativeStateRoot(await nativeStateThreadHash(turn));
    const hydrateSession = orchestratorSpec?.hydrateSession;
    const adopt = orchestratorSpec?.startFresh || hydrateSession ? undefined : orchestratorSpec?.adoptSession;
    if (!hydrateSession && !adopt) {
      const prewarmedMatches =
        turn.agentRole !== "orchestrator" &&
        Boolean(turn.threadId) &&
        args.history.length === 0 &&
        session.sessionHints?.keeperThreadId === turn.threadId;
      if (prewarmedMatches) {
        consumedPrewarmedKeeper = true;
      } else {
        deferredClearStateRoot = stateRoot;
      }
    } else {
      const clear = async () => {
        const clearStarted = performance.now();
        const cleared = await session.exec(`rm -rf -- ${stateRoot}`, {
          timeout: args.commandTimeoutMs,
        });
        clearStateMs += phaseMs(clearStarted);
        if (!cleared.success) {
          throw new AgentTurnError(
            "Stella could not rebuild this thread's Claude session.",
          );
        }
        turnExecution.assertActive();
      };
      await clear();
      if (hydrateSession) {
        const hydrateStarted = performance.now();
        adoptedSession = turn.conversationId ? await writeHydratedClaudeSession({
          bucket: host.env.BACKUP_BUCKET,
          ownerId: turn.ownerId,
          conversationId: turn.conversationId,
          sessionId: hydrateSession,
          session,
          stateRoot,
        }).catch((error: unknown) => {
          log("error", "claude_session_hydration_failed", {
            turnId: turn.turnId,
            message: errorMessage(error),
          });
          return undefined;
        }) : undefined;
        nativeRestoreMs = phaseMs(hydrateStarted);
        if (!adoptedSession) {
          await clear();
          throw new AgentTurnError(
            `${CLOUD_CLI_SESSION_LOST_MARK} The conversation handed to Claude Code in the cloud could not be loaded.`,
          );
        }
      } else if (adopt) {
        const adoptStarted = performance.now();
        adoptedSession = await writeAdoptedClaudeSession({
          gates: host.env.OWNER_GATES,
          ownerId: turn.ownerId,
          ownerGeneration: turn.ownerGeneration,
          session,
          stateRoot,
          adopt,
        }).catch((error: unknown) => {
          log("error", "claude_session_adoption_failed", {
            turnId: turn.turnId,
            message: errorMessage(error),
          });
          return undefined;
        });
        if (!adoptedSession) await clear();
        nativeRestoreMs = phaseMs(adoptStarted);
      }
    }
  }
  if (nativeArchive) {
    const nativeRestoreStarted = performance.now();
    turnExecution.assertActive();
    nativeRestore = await restoreTurnStateArchive({
      session,
      bucket: host.env.BACKUP_BUCKET,
      archive: nativeArchive,
      target: { kind: "native", threadHash: await nativeStateThreadHash(turn) },
    });
    turnExecution.assertActive();
    nativeRestoreMs = phaseMs(nativeRestoreStarted);
    restoreMs = Math.min(60 * 60_000, restoreMs + nativeRestoreMs);
  }
  turnExecution.assertActive();
  const confirmationStarted = performance.now();
  if (args.turnStateThreadRestore) {
    await host.confirmAgentTurnStateRestore(
      turn,
      await nativeHistoryCursorFromRows(args.history),
      args.turnStateThreadRestore,
      args.turnStateThreadRestoreConfirmationRequired,
    );
    turnExecution.assertActive();
  }
  log("info", "agent_world_attached", {
    conversationId: turn.conversationId ?? null,
    turnId: turn.turnId,
    threadId: turn.threadId,
    role: turn.agentRole ?? "agent",
    coldContainerStartMs,
    worldNameMs,
    initialNormalizeMs,
    materializationMs,
    clearStateMs,
    nativeRestoreMs,
    ...(nativeRestore ? { nativeRestore } : {}),
    restoreConfirmationMs: phaseMs(confirmationStarted),
    totalAttachMs: phaseMs(attachStarted),
  });
  return {
    session,
    ownerWorld: name,
    coldContainerStartMs,
    restoreMs,
    ...(adoptedSession ? { adoptedSession } : {}),
    nativeRestored: nativeArchive !== undefined,
    ...(deferredClearStateRoot ? { deferredClearStateRoot } : {}),
    ...(consumedPrewarmedKeeper ? { consumedPrewarmedKeeper: true as const } : {}),
  };
};

export const runAgentAttempt = async (
  host: ContainerTurnHost,
  args: {
    turn: TurnRequest;
    execution: TurnExecutionContext;
    sandbox: ReturnType<BuildSessionInternals["sandbox"]>;
    size: InstanceSize;
    ownerWorld?: string;
    sessionPromise?: Promise<ExecutionSession>;
    startedEvent?: Promise<number>;
    claudeAccountPromise?: Promise<CloudClaudeAccountRef | null>;
    testClaudeSeedPromise?: Promise<{ dir: string; path: string; content: string } | null>;
    devicesAndRulesPromise?: Promise<[string | undefined, string | undefined]>;
    turnStateWorkspaceRestore?: TurnStateWorkspaceHead;
    turnStateThreadRestore?: TurnStateCandidate;
    turnStateThreadRestoreConfirmationRequired: boolean;
    history: AgentHistoryRow[];
    cloudSkillHome?: CloudHomeStore;
    cloudSkillCatalog?: CloudSkillCatalogSnapshot;
    commandTimeoutMs: number;
    sessionId: string;
  },
): Promise<{
  result: AgentExecutorResult;
  oom: boolean;
  coldContainerStartMs: number;
  restoreMs: number;
}> => {
  const { turn, execution: turnExecution, sandbox } = args;
  const setupMs: Record<string, number> = {};
  let setupMark = performance.now();
  const setupStep = (name: string) => {
    const now = performance.now();
    setupMs[name] = Math.round(now - setupMark);
    setupMark = now;
  };
  const orchestrator = turn.agentRole === "orchestrator";
  const claudeAccountPromise =
    args.claudeAccountPromise ??
    (turn.execution?.engine === "anthropic"
      ? claudeCloudAccountFor(host.env, turn)
      : Promise.resolve(null));
  const testClaudeSeedPromise =
    args.testClaudeSeedPromise ??
    (turn.execution?.engine === "anthropic" && testClaudeConfigured(host.env)
      ? testClaudeSeedFile(host.env, turn.ownerId)
      : Promise.resolve(null));
  const devicesAndRulesPromise: Promise<[string | undefined, string | undefined]> =
    args.devicesAndRulesPromise ??
    (orchestrator
      ? Promise.resolve([undefined, undefined])
      : Promise.all([agentDevicesSection(host.env, turn), agentRulesSection(host.env, turn)]));
  claudeAccountPromise.catch(() => undefined);
  testClaudeSeedPromise.catch(() => undefined);
  devicesAndRulesPromise.catch(() => undefined);

  if (!turn.turnBrokerRoute) {
    throw new AgentTurnAuthorityLostError();
  }
  const brokerIdentity = {
    sessionId: turn.turnBrokerRoute.sessionId,
    ownerId: turn.ownerId,
    ownerGeneration: turn.ownerGeneration,
    turnId: turn.turnId,
    attemptGeneration: turn.attemptGeneration!,
  };
  const handoffAtTokens = parseHandoffTokens(
    (host.env as { STELLA_HANDOFF_AT_TOKENS?: string }).STELLA_HANDOFF_AT_TOKENS,
  );
  const cryptoPrep = Promise.all([
    nativeStateIntegrityKeyFor(host.env, turn),
    nativeStateIntegrityKeysFor(host.env, turn),
    nativeStateThreadHash(turn),
    issueTurnBrokerCredential({
      identity: brokerIdentity,
      endpoint: turn.turnBrokerRoute.endpoint,
      now: Date.now(),
      ttlMs: TURN_BROKER_MAX_TTL_MS,
    }),
  ]);
  cryptoPrep.catch(() => undefined);

  const world = await host.attachAgentWorld(args);
  setupStep("attachWorld");
  const {
    session,
    ownerWorld,
    coldContainerStartMs,
    restoreMs,
    adoptedSession,
    nativeRestored,
    deferredClearStateRoot,
    consumedPrewarmedKeeper,
  } = world;
  const sandboxReadyEvent = (args.startedEvent ?? Promise.resolve(0)).then(
    () =>
      host.event(
        turn,
        "auto",
        "sandbox_ready",
        {
          coldContainerStartMs,
          restoreMs,
          restored: Boolean(args.turnStateWorkspaceRestore),
          instanceType: INSTANCE_TIERS[args.size].instanceType,
        },
        false,
        turnExecution.signal,
      ),
  );
  sandboxReadyEvent.catch(() => undefined);

  const emptySkillCatalog = Boolean(
    args.cloudSkillHome &&
      args.cloudSkillCatalog &&
      args.cloudSkillCatalog.entries.length === 0,
  );
  let skillsMs: number | undefined;
  const skillsReady = (async () => {
    if (!args.cloudSkillHome || !args.cloudSkillCatalog) return undefined;
    if (emptySkillCatalog) {
      skillsMs = 0;
      return {
        loadedAt: args.cloudSkillCatalog.loadedAt,
        root: CLOUD_SKILL_SANDBOX_ROOT,
        entries: [],
      };
    }
    const catalog = args.cloudSkillCatalog;
    const home = args.cloudSkillHome;
    const digest = skillsCatalogDigest(catalog);
    const started = performance.now();
    turnExecution.assertActive();
    const stage = async () =>
      await materializeCloudSkillSnapshot({
        home,
        snapshot: catalog,
        session,
        assertActive: () => turnExecution.assertActive(),
      });
    const mirror = async (materialized: Awaited<ReturnType<typeof stage>>) =>
      await mirrorCloudSkillsIntoHome({ session, catalog: materialized }).then(
        () => true,
        (error: unknown) => {
          log("error", "cloud_skills_home_mirror_failed", {
            turnId: turn.turnId,
            message: errorMessage(error),
          });
          return false;
        },
      );
    const staged = session.sessionHints?.skillsDigest === digest;
    let materialized = staged ? await materializedCloudSkillCatalogFor(catalog) : await stage();
    turnExecution.assertActive();
    let mirrored = await mirror(materialized);
    let fresh = !staged;
    if (!mirrored && staged) {
      materialized = await stage();
      turnExecution.assertActive();
      mirrored = await mirror(materialized);
      fresh = true;
    }
    if (mirrored && fresh) {
      await session.markSkillsMaterialized?.(digest).catch(() => undefined);
    }
    turnExecution.assertActive();
    skillsMs = Math.round(performance.now() - started);
    return mirrored ? materialized : undefined;
  })();
  skillsReady.catch(() => undefined);

  const [
    [nativeStateIntegrityKey, allIntegrityKeys, threadHash, issuedBroker],
    worldCapability,
    rawClaudeAccount,
    testClaudeSeed,
    [devicesSection, rulesSection],
  ] = await Promise.all([
    cryptoPrep,
    issueWorldCapability({
      secret: builderServiceSecret(host.env),
      worldName: ownerWorld,
      turnId: turn.turnId,
      attemptGeneration: turn.attemptGeneration!,
      now: Date.now(),
      ttlMs: WORLD_CAPABILITY_TTL_MS,
      view: turnSaveKey(turn),
    }),
    claudeAccountPromise,
    testClaudeSeedPromise,
    devicesAndRulesPromise,
  ]);
  const nativeStatePreviousIntegrityKeys = allIntegrityKeys.filter(
    (key) => key !== nativeStateIntegrityKey,
  );
  const brokerRecordKey = turnBrokerStorageKey(brokerIdentity);
  await host.ctx.storage.put(brokerRecordKey, issuedBroker.record);
  turnExecution.assertActive();
  setupStep("brokerIssue");

  const attemptPaths = cloudTurnAttemptPaths(
    threadHash,
    turn.attemptGeneration!,
  );
  const brokerCredentialsPath = turnBrokerCredentialsPath(
    attemptPaths.directory,
  );
  let credentialsPath: string | undefined;
  let execution: Execution | undefined;
  let capturedExecutionError: unknown;
  let recordedExecutorResultText: string | undefined;
  const endPhase: { first?: string; firstAt?: number; quiescedAt?: number } = {};
  let recordedResultProcessQuiesced = false;
  try {
    if (!turn.execution) throw new AgentTurnAuthorityLostError();
    const shouldSeedTestClaude = Boolean(
      rawClaudeAccount &&
        rawClaudeAccount.email === TEST_CLAUDE_EMAIL &&
        testClaudeSeed,
    );
    const claudeAccount =
      rawClaudeAccount && shouldSeedTestClaude
        ? { ...rawClaudeAccount, seeded: true as const }
        : rawClaudeAccount;
    const cloudSkills = await skillsReady;
    turnExecution.assertActive();
    setupStep("skillsWait");

    const identitySection = turn.threadId
      ? `<agent-identity>\n${agentIdentityText({
          threadId: turn.threadId,
          ...(turn.parentThreadId && turn.parentThreadId !== turn.threadId
            ? { startedBy: { threadId: turn.parentThreadId } }
            : {}),
        })}\n</agent-identity>`
      : undefined;
    const turnContext = [identitySection, devicesSection]
      .filter((section): section is string => Boolean(section && section.trim()))
      .join("\n\n");
    let roleInput: CloudCliTurnRoleInput = {
      role: "agent",
      systemPrompt: buildCloudGeneralAgentSystemPrompt({
        rulesSection,
      }),
      ...(turnContext ? { turnContext } : {}),
    };
    if (orchestrator) {
      const spec =
        turn.orchestratorCli ??
        readOrchestratorCliSpec(host.ctx.storage.sql, {
          turnId: turn.turnId,
          attemptGeneration: turn.attemptGeneration!,
        });
      if (!spec) {
        throw new AgentTurnError(
          "Stella lost this message's instructions before it could run. Try again.",
        );
      }
      roleInput = { role: "orchestrator", ...spec };
    }
    const codeWakeSandboxId = orchestrator ? undefined : await host.ctx.storage.get<string>("sandboxId");
    const codeWake =
      codeWakeSandboxId && turn.threadId
        ? {
            url: `${host.env.CLOUD_BUILDER_PUBLIC_URL.replace(/\/+$/u, "")}${CODE_WAKE_PATH}`,
            capability: await issueCodeWakeCapability({
              secret: builderServiceSecret(host.env),
              ownerId: turn.ownerId,
              ownerGeneration: turn.ownerGeneration,
              threadId: turn.threadId,
              sandboxId: codeWakeSandboxId,
              now: Date.now(),
            }),
          }
        : undefined;
    const inputPayload = JSON.stringify({
      ...roleInput,
      kind: "agent",
      ownerId: turn.ownerId,
      ownerGeneration: turn.ownerGeneration,
      conversationId: turn.conversationId,
      threadId: turn.threadId,
      turnId: turn.turnId,
      attemptGeneration: turn.attemptGeneration,
      prompt: turn.prompt,
      nativeStateIntegrityKey,
      ...(nativeStatePreviousIntegrityKeys.length > 0
        ? { nativeStatePreviousIntegrityKeys }
        : {}),
      rebuildNativeSession:
        turn.execution?.engine === "anthropic" &&
        !nativeRestored &&
        !adoptedSession,
      ...(adoptedSession ? { adoptedNativeSession: adoptedSession } : {}),
      turnBroker: { credentialsPath: brokerCredentialsPath },
      world: {
        origin: host.env.CLOUD_BUILDER_PUBLIC_URL.replace(/\/+$/u, ""),
        name: ownerWorld,
        capability: worldCapability,
      },
      ...(claudeAccount ? { claudeAccount } : {}),
      ...(handoffAtTokens !== undefined ? { handoffAtTokens } : {}),
      ...(codeWake ? { codeWake } : {}),
      resultFields: ["finished", "wakers", "admitted", "workspaceSave", ...(codeWake ? ["backgroundWork"] : [])],
      ...(turn.scheduled ? { scheduled: true as const } : {}),
      history: args.history,
      ...(cloudSkills ? { skills: cloudSkills } : {}),
      ...(turn.execution ? { execution: turn.execution } : {}),
    });
    const removePaths = [
      attemptPaths.directory,
      ...(deferredClearStateRoot ? [deferredClearStateRoot] : []),
      ...(emptySkillCatalog ? [CLOUD_SKILL_HOME_ROOT] : []),
    ];
    const dirs = [
      { path: CLOUD_TURN_ATTEMPT_ANCHOR, mode: "700" },
      { path: attemptPaths.directory, mode: "700" },
      ...(shouldSeedTestClaude && testClaudeSeed
        ? [{ path: testClaudeSeed.dir, mode: "700" }]
        : []),
    ];
    const files = [
      {
        path: brokerCredentialsPath,
        content: JSON.stringify(issuedBroker.handoff),
        mode: "600",
      },
      {
        path: attemptPaths.input,
        content: inputPayload,
      },
      ...(shouldSeedTestClaude && testClaudeSeed
        ? [
            {
              path: testClaudeSeed.path,
              content: testClaudeSeed.content,
              mode: "600",
              onlyIfChanged: true,
            },
          ]
        : []),
    ];
    await session.prepareFiles({
      removePaths,
      dirs,
      files,
      ...(consumedPrewarmedKeeper ? { clearKeeperThread: true } : {}),
    });
    turnExecution.assertActive();
    setupStep("prepareFiles");
    const markerKey = agentExecutionMarkerKey(
      turn.turnId,
      turn.attemptGeneration!,
    );
    turnExecution.assertActive();
    log("info", "agent_executor_admission_started", {
      conversationId: turn.conversationId ?? null,
      turnId: turn.turnId,
      threadId: turn.threadId,
      role: turn.agentRole ?? "agent",
      attemptGeneration: turn.attemptGeneration,
      sandboxReadyAt: Date.now(),
      coldContainerStartMs,
      restoreMs,
      setupMs,
      ...(skillsMs === undefined ? {} : { skillsMs }),
    });
    const executorProcessId = sessionName(
      `agent-executor-${turn.turnId}-${turn.attemptGeneration}`,
    );
    const resultPollCancellation = createTurnRetryCancellation();
    const captureOutcome = capturedSessionExec(
      sandbox,
      [
        SANDBOX_EXECUTOR,
        "--agent-turn",
        CLOUD_TURN_ATTEMPT_DIRECTORY_FLAG,
        attemptPaths.directory,
      ],
      null,
      {
        cwd: "/opt/stella",
        env: executorSessionEnvironment(),
        resultTimeoutMs: 10_000,
        processId: executorProcessId,
        signal: turnExecution.signal,
        onAbandon: async ({ phase, processId }) => {
          if (phase === "process_unsettled") {
            try {
              await withInfrastructureDeadline(
                sandbox.killProcess(processId, "SIGKILL"),
                35_000,
                "Captured session process kill did not settle.",
              );
              return "session_quiesced" as const;
            } catch {
            }
          }
          const teardownPending: PendingTerminal = {
            turnId: turn.turnId,
            attemptGeneration: turn.attemptGeneration!,
            kind: "failed",
            payload: {
              message: "The agent hit a problem and stopped. Try again.",
            },
            threadError: "The agent hit a problem and stopped. Try again.",
            terminateSandbox: true,
          };
          await host.claimTerminalDecision(
            turn,
            teardownPending,
            Date.now() + 1_000,
          );
          await host.terminateCurrentAgentSession(turn, { agentLost: true });
          await host.ctx.storage
            .transaction(async (transaction) => {
              if (
                exactTurnIdentityMatches(
                  await transaction.get<TurnRequest>("turn"),
                  turn,
                )
              ) {
                await transaction.delete(markerKey);
              }
            })
            .catch((error) => {
              log("error", "agent_execution_marker_cleanup_deferred", {
                turnId: turn.turnId,
                threadId: turn.threadId,
                message: errorMessage(error),
              });
            });
          return "compute_released" as const;
        },
        onStarted: async () => {
          turnExecution.assertActive();
          const marker = await host.ctx.storage.transaction(
            async (transaction): Promise<AgentExecutionMarker> => {
              const [current, currentSandboxId, currentSize] =
                await Promise.all([
                  transaction.get<TurnRequest>("turn"),
                  transaction.get<string>("sandboxId"),
                  transaction.get<InstanceSize>("sandboxSize"),
                ]);
              if (
                !exactTurnIdentityMatches(current, turn) ||
                !currentSandboxId ||
                currentSize !== args.size
              ) {
                throw new AgentTurnAuthorityLostError();
              }
              const value: AgentExecutionMarker = {
                schemaVersion: 1,
                turnId: turn.turnId,
                attemptGeneration: turn.attemptGeneration!,
                sandboxId: currentSandboxId,
                size: args.size,
                startedAt: Date.now(),
              };
              await transaction.put(markerKey, value);
              return value;
            },
          );
          if (marker.turnId !== turn.turnId) {
            throw new AgentTurnAuthorityLostError();
          }
          turnExecution.assertActive();
          log("info", "agent_executor_process_started", {
            turnId: turn.turnId,
            threadId: turn.threadId,
            attemptGeneration: turn.attemptGeneration,
          });
        },
      },
    ).then(
      (capturedExecution) =>
        ({
          kind: "execution" as const,
          execution: capturedExecution,
        }) as const,
      (error: unknown) =>
        ({ kind: "execution_error" as const, error }) as const,
    );
    const resultFileOutcome = waitForCloudAgentTurnResultText(
      session,
      attemptPaths.result,
      [turnExecution.signal],
      resultPollCancellation,
    ).then(
      (resultText) => ({ kind: "result_file" as const, resultText }) as const,
      (error: unknown) =>
        ({ kind: "result_file_error" as const, error }) as const,
    );
    const firstOutcome = await Promise.race([
      captureOutcome,
      resultFileOutcome,
    ]);
    endPhase.first = firstOutcome.kind;
    endPhase.firstAt = Date.now();
    resultPollCancellation.abort(
      new Error("Agent process observation already settled."),
    );
    if (firstOutcome.kind === "execution") {
      execution = firstOutcome.execution;
      recordedResultProcessQuiesced = true;
    } else if (firstOutcome.kind === "execution_error") {
      capturedExecutionError = firstOutcome.error;
      recordedResultProcessQuiesced = !(
        firstOutcome.error instanceof CapturedSessionAbandonedError
      );
    } else if (firstOutcome.kind === "result_file_error") {
      throw firstOutcome.error;
    } else {
      recordedExecutorResultText = firstOutcome.resultText;
      const captureAfterFile = await Promise.race([
        captureOutcome,
        runToolEffect(
          Effect.sleep(1_000).pipe(
            Effect.as({ kind: "capture_pending" as const }),
          ),
        ),
      ]);
      if (captureAfterFile.kind === "execution") {
        execution = captureAfterFile.execution;
        recordedResultProcessQuiesced = true;
      } else if (captureAfterFile.kind === "execution_error") {
        capturedExecutionError = captureAfterFile.error;
        recordedResultProcessQuiesced =
          !(captureAfterFile.error instanceof CapturedSessionAbandonedError) ||
          captureAfterFile.error.disposition === "session_quiesced";
      } else {
        await withInfrastructureDeadline(
          sandbox.killProcess(executorProcessId, "SIGKILL"),
          10_000,
          "Completed agent executor could not be quiesced.",
        );
        recordedResultProcessQuiesced = true;
      }
    }
    turnExecution.assertActive();
  } catch (error) {
    capturedExecutionError = error;
  } finally {
    endPhase.quiescedAt = Date.now();
    await sandboxReadyEvent.catch(() => undefined);
    recordedExecutorResultText ??= await readCloudAgentTurnResultText(
      session,
      attemptPaths.result,
    ).catch((error: unknown) => {
      capturedExecutionError ??= error;
      return undefined;
    });
    if (credentialsPath) {
      await session.deleteFile(credentialsPath).catch(() => undefined);
    }
    await session.deleteFile(brokerCredentialsPath).catch(() => undefined);
    await session
      .exec(`rm -rf ${attemptPaths.directory}`)
      .catch(() => undefined);
    await host.ctx.storage.transaction(async (txn) => {
      const current = await txn.get<TurnBrokerRecord>(brokerRecordKey);
      if (
        current?.capabilityHash === issuedBroker.record.capabilityHash &&
        current.state === "active"
      ) {
        await txn.put(
          brokerRecordKey,
          revokeTurnBrokerCredential(current, Date.now()),
        );
      }
    });
  }
  return agentAttemptOutcome(host, {
    turn,
    size: args.size,
    aborted: turnExecution.signal.aborted,
    recordedExecutorResultText,
    recordedResultProcessQuiesced,
    capturedExecutionError,
    execution,
    endPhase,
    coldContainerStartMs,
    restoreMs,
  });
};

type AgentAttemptOutcome = {
  result: AgentExecutorResult;
  oom: boolean;
  /** The executor exited without a readable result, so it never reported its own save: save, else hold. */
  agentLost?: true;
  coldContainerStartMs: number;
  restoreMs: number;
};

const agentAttemptOutcome = (
  host: Pick<ContainerTurnHost, "env">,
  {
    turn,
    size,
    aborted,
    recordedExecutorResultText,
    recordedResultProcessQuiesced,
    capturedExecutionError: capturedError,
    execution,
    endPhase,
    coldContainerStartMs,
    restoreMs,
  }: {
    turn: TurnRequest;
    size: InstanceSize;
    aborted: boolean;
    recordedExecutorResultText: string | undefined;
    recordedResultProcessQuiesced: boolean;
    capturedExecutionError: unknown;
    execution: Execution | undefined;
    endPhase: Record<string, unknown>;
    coldContainerStartMs: number;
    restoreMs: number;
  },
): AgentAttemptOutcome => {
  let capturedExecutionError = capturedError;
  let recordedExecutorResult: AgentExecutorResult | null = null;
  if (recordedExecutorResultText) {
    try {
      recordedExecutorResult = parsePublishedExecutorResult(
        recordedExecutorResultText,
      );
    } catch (error) {
      capturedExecutionError ??= error;
    }
  }
  if (
    recordedExecutorResult &&
    recordedResultProcessQuiesced &&
    !aborted
  ) {
    log("info", "agent_executor_result_file_recovered", {
      turnId: turn.turnId,
      threadId: turn.threadId,
      endPhase: { ...endPhase, cleanedAt: Date.now() },
    });
    return {
      result: recordedExecutorResult,
      oom: false,
      coldContainerStartMs,
      restoreMs,
    };
  }
  if (capturedExecutionError) {
    throw capturedExecutionError;
  }
  if (!execution) {
    throw new Error("Captured agent executor returned no process result.");
  }
  if (execution.success) {
    try {
      const parsed =
        recordedExecutorResult ??
        parseAgentExecutorResult(
          JSON.parse(
            execution.stdout.trim().split("\n").at(-1) ?? "{}",
          ) as unknown,
        );
      if (!parsed) throw new Error("invalid agent executor result");
      return {
        result: parsed,
        oom: false,
        coldContainerStartMs,
        restoreMs,
      };
    } catch {
      return {
        result: {
          ok: false,
          error: "The agent's report was unreadable.",
          checkpointPolicy: "builder_fallback",
        },
        oom: false,
        agentLost: true,
        coldContainerStartMs,
        restoreMs,
      };
    }
  }
  const oom = isOutOfMemoryFailure({
    exitCode: execution.exitCode,
    stdout: execution.stdout,
    stderr: execution.stderr,
  });
  const failureCode = classifyAgentFailureDiagnostic(execution.stderr);
  log("error", "agent_executor_failed", {
    turnId: turn.turnId,
    threadId: turn.threadId,
    oom,
    instanceType: INSTANCE_TIERS[size].instanceType,
    failureCode,
  });
  return {
    result: {
      ok: false,
      error: oom
        ? "The agent ran out of memory and stopped. Try again with a smaller slice of the work."
        : devAcceptanceProbesEnabled(host.env)
          ? `${agentFailureMessage(failureCode, turn.turnId, execution.stderr)} [diagnostic: executor.${failureCode}]`
          : agentFailureMessage(failureCode, turn.turnId, execution.stderr),
      checkpointPolicy: oom ? "preserve_prior" : "builder_fallback",
    },
    oom,
    agentLost: true,
    coldContainerStartMs,
    restoreMs,
  };
};

const settleAdmittedMessages = async (
  env: Env,
  turn: TurnRequest,
  admitted: readonly string[] | undefined,
): Promise<void> => {
  if (!admitted?.length || !turn.threadId || !Number.isSafeInteger(turn.attemptGeneration)) return;
  for (let tries = 0; tries < 3; tries += 1) {
    try {
      const response = (await ownerGateStub(env.OWNER_GATES, turn.ownerId).ownerInternal({
        name: "agentThreads.admitted",
        args: { threadId: turn.threadId, attemptGeneration: turn.attemptGeneration, messageIds: [...admitted] },
        ownerGeneration: turn.ownerGeneration,
      })) as unknown as RpcResponse;
      if (response.ok) return;
      log("error", "agent_message_admission_unsettled", {
        turnId: turn.turnId,
        threadId: turn.threadId,
        message: response.error.message,
      });
      if (response.error.reason === "owner_generation_stale") return;
    } catch (error) {
      log("error", "agent_message_admission_unsettled", {
        turnId: turn.turnId,
        threadId: turn.threadId,
        message: errorMessage(error),
      });
    }
  }
};

const resolveClaudeCloudAccountValue = (
  value: CloudClaudeAccountRef | { missing: true; email?: string },
): CloudClaudeAccountRef => {
  if ("missing" in value) {
    throw new AgentTurnError(
      value.email
        ? `Claude isn't signed in to ${value.email} in your cloud. Sign in in the Account menu (on the phone: the chat settings), or pick another model.`
        : "No Claude account is signed in in your cloud. Sign in in the Account menu (on the phone: the chat settings), or pick another model.",
    );
  }
  return value;
};

const claudeCloudAccountFor = async (
  env: Env,
  turn: TurnRequest,
): Promise<CloudClaudeAccountRef> => {
  const response = (await ownerGateStub(env.OWNER_GATES, turn.ownerId).ownerInternal({
    name: "engines.claudeCloudAccount",
    args: { model: turn.execution?.engine === "anthropic" ? turn.execution.model : undefined },
    ownerGeneration: turn.ownerGeneration,
  })) as unknown as RpcResponse;
  if (!response.ok) {
    if (response.error.reason === "owner_generation_stale") {
      throw new AgentTurnAuthorityLostError();
    }
    throw new Error("Your Claude account selection couldn't be read. Try again.");
  }
  const value = response.value as
    | CloudClaudeAccountRef
    | { missing: true; email?: string };
  return resolveClaudeCloudAccountValue(value);
};
