import type {
  TurnBrokerTurnStateCheckpointReceipt,
  TurnBrokerTurnStateCheckpointRequest,
} from "@stella/contracts/turn-credential-broker";
import { sha256Hex } from "../hash.js";
import {
  nativeHistoryCursorFromRows,
  validNativeStateCheckpointMac,
} from "../native-state-checkpoint.js";
import {
  SandboxLifecycleDeferredError,
  sandboxLifecycleFailureFields,
} from "../sandbox-lifecycle.js";
import type { AgentHistoryRow } from "@stella/executor-cloud/agent-history";
import { acquireAgentContainerSlot } from "../agent-container.js";
import { agentTurnSessionId } from "../workspace.js";
import type { BuildSessionInternals } from "./host.js";
import { retireLegacyAppTurn } from "./session-core.js";
import { validBuilderFallbackMessages } from "./public-helpers.js";
import {
  AgentTurnAuthorityLostError,
  OwnerFenceUnavailableError,
  OwnerPurgeFenceError,
} from "./shared/errors.js";
import {
  TURN_BROKER_MAX_TTL_MS,
  renewTurnBrokerCredential,
  turnBrokerStorageKey,
  type TurnBrokerRecord,
} from "../turn-credential-broker.js";
import {
  AGENT_RECOVERY_PENDING_KEY,
  AGENT_STALLED_KEY,
  AGENT_TURN_HEARTBEAT_MS,
  AGENT_WATCHDOG_DEADLINE_KEY,
  agentLivenessWindowMs,
  BUILDER_FALLBACK_MAX_RETRIES,
  OWNER_FENCE_LEASE_RETRY_MS,
  agentExecutionMarkerKey,
  agentRecoveryIdentity,
  builderFallbackRetryKey,
  builderFallbackTranscriptKey,
  errorMessage,
  exactTurnIdentityMatches,
  log,
  nativeStateIntegrityKeysFor,
  turnStateCheckpointOperationKey,
} from "./shared/keys.js";
import type {
  AgentExecutionMarker,
  BuilderFallbackInput,
  BuilderFallbackTranscript,
  PendingTerminal,
  TurnRequest,
  TurnStateCheckpointOperation,
} from "./shared/types.js";

export type AlarmsRecoveryHost = Pick<
  BuildSessionInternals,
  | "ctx"
  | "env"
  | "agentTurnExecutions"
  | "exactTurnCancellations"
  | "abortUnpublishedTurnStateOperation"
  | "acknowledgeExactCancellationFromAlarm"
  | "advanceBuilderFallback"
  | "appendThreadTranscript"
  | "assertAgentTurnIdentity"
  | "assertTurnWritable"
  | "claimTerminalDecision"
  | "cleanupOwnerPurgedTurnStorage"
  | "currentSandboxTarget"
  | "deleteTurnStoragePreservingExactCancellations"
  | "deliverExecutorLossTerminal"
  | "deliverTerminal"
  | "ensureBuilderFallbackTranscript"
  | "exactAgentExecutionMarker"
  | "exactTurnStateCheckpointOperations"
  | "executeTurnStateCheckpoint"
  | "fetchCanonicalAgentHistory"
  | "interruptAgentForBuilderFallback"
  | "mutateExactTurn"
  | "ownsExactTurn"
  | "publishAgentTurnWorkspace"
  | "quiesceCurrentAgentSession"
  | "reconcileAgentCheckpointAfterQuiescence"
  | "recoverAgentTurnAfterExecutorLoss"
  | "registerTurn"
  | "runAlarm"
  | "runAlarmWithLease"
  | "setExactTurnAlarm"
  | "settleTerminalTransientWrites"
  | "terminateCurrentAgentSession"
  | "trackTurn"
  | "unregisterTurnLease"
>;

const WATCHDOG_REARM_SLOW_LOG_MS = 1_000;
const WATCHDOG_REARM_SAMPLE_RATE = 0.02;
const WATCHDOG_REARM_TRACKED_TURNS = 64;
const watchdogRearmCounts = new WeakMap<
  AlarmsRecoveryHost,
  Map<string, number>
>();

const recordWatchdogRearm = (
  host: AlarmsRecoveryHost,
  turnId: string,
): number => {
  let counts = watchdogRearmCounts.get(host);
  if (!counts) {
    counts = new Map<string, number>();
    watchdogRearmCounts.set(host, counts);
  }
  const next = (counts.get(turnId) ?? 0) + 1;
  counts.set(turnId, next);
  if (counts.size > WATCHDOG_REARM_TRACKED_TURNS) {
    const oldest = counts.keys().next().value;
    if (oldest !== undefined) counts.delete(oldest);
  }
  return next;
};

export const runScheduledTurnAlarm = async (
  host: AlarmsRecoveryHost,
): Promise<void> => {
  const turn = await host.ctx.storage.get<TurnRequest>("turn");
  if (!turn) return;
  if (turn.kind !== "agent") {
    await retireLegacyAppTurn(host, turn);
    return;
  }
  if (host.agentTurnExecutions.has(turn.turnId)) {
    const [watchdogDeadlineAt, recoveryPending] = await Promise.all([
      host.ctx.storage.get<number>(AGENT_WATCHDOG_DEADLINE_KEY),
      host.ctx.storage.get<string>(AGENT_RECOVERY_PENDING_KEY),
    ]);
    if (
      recoveryPending !== agentRecoveryIdentity(turn) &&
      typeof watchdogDeadlineAt === "number" &&
      Number.isFinite(watchdogDeadlineAt) &&
      watchdogDeadlineAt > Date.now()
    ) {
      const rearmStartedAt = Date.now();
      await renewRunningAgentCredentials(host, turn);
      // setAlarm() can race an alarm delivery that Cloudflare has already begun.
      await host.setExactTurnAlarm(
        turn,
        Math.min(watchdogDeadlineAt, Date.now() + AGENT_TURN_HEARTBEAT_MS),
      );
      const rearmMs = Date.now() - rearmStartedAt;
      const rearmCount = recordWatchdogRearm(host, turn.turnId);
      if (
        rearmCount === 1 ||
        rearmMs >= WATCHDOG_REARM_SLOW_LOG_MS ||
        Math.random() < WATCHDOG_REARM_SAMPLE_RATE
      ) {
        log("info", "agent_watchdog_alarm_rearmed", {
          turnId: turn.turnId,
          threadId: turn.threadId,
          watchdogDeadlineAt,
          rearmCount,
          ms: rearmMs,
        });
      }
      return;
    }
    const running = host.agentTurnExecutions.get(turn.turnId);
    if (
      running &&
      typeof watchdogDeadlineAt === "number" &&
      Number.isFinite(watchdogDeadlineAt) &&
      watchdogDeadlineAt <= Date.now()
    ) {
      log("error", "agent_watchdog_interrupting_hung_execution", {
        turnId: turn.turnId,
        threadId: turn.threadId,
        watchdogDeadlineAt,
      });
      await host.ctx.storage.put(AGENT_STALLED_KEY, agentRecoveryIdentity(turn));
      await running
        .interrupt(new Error(stalledText(turn, null).threadError))
        .catch((error) => {
          log("error", "agent_watchdog_hung_execution_interrupt_failed", {
            turnId: turn.turnId,
            message: errorMessage(error),
          });
        });
      if (host.agentTurnExecutions.get(turn.turnId) === running) {
        host.agentTurnExecutions.delete(turn.turnId);
      }
    }
  }
  const alarmTurn = { ...turn };
  await host.trackTurn(turn.turnId, host.runAlarmWithLease(alarmTurn));
};

const CREDENTIAL_RENEW_MARGIN_MS = 20 * 60_000;

const renewRunningAgentCredentials = async (
  host: AlarmsRecoveryHost,
  turn: TurnRequest,
): Promise<void> => {
  if (!Number.isSafeInteger(turn.attemptGeneration)) return;
  const key = turnBrokerStorageKey({
    turnId: turn.turnId,
    attemptGeneration: turn.attemptGeneration!,
  });
  const record = await host.ctx.storage.get<TurnBrokerRecord>(key);
  if (
    !record ||
    record.state !== "active" ||
    record.expiresAt - Date.now() > CREDENTIAL_RENEW_MARGIN_MS
  ) {
    return;
  }
  try {
    const leased = { ...turn };
    leased.ownerPurgeGeneration = await host.registerTurn(leased);
    await host.assertTurnWritable(leased);
    const sandboxId = await host.ctx.storage.get<string>("sandboxId");
    if (sandboxId && turn.agentRole !== "orchestrator") {
      await acquireAgentContainerSlot(
        host.env,
        turn.ownerId,
        sandboxId,
        agentTurnSessionId(turn.turnId),
      );
    }
  } catch (error) {
    log("error", "agent_turn_lease_renewal_failed", {
      turnId: turn.turnId,
      threadId: turn.threadId,
      message: errorMessage(error),
    });
    return;
  }
  const renewed = await host.ctx.storage.transaction(async (txn) => {
    const current = await txn.get<TurnBrokerRecord>(key);
    if (!current || current.capabilityHash !== record.capabilityHash) {
      return null;
    }
    const next = renewTurnBrokerCredential(
      current,
      Date.now(),
      TURN_BROKER_MAX_TTL_MS,
    );
    if (next) await txn.put(key, next);
    return next;
  });
  log(renewed ? "info" : "error", "agent_turn_credentials_renewed", {
    turnId: turn.turnId,
    threadId: turn.threadId,
    renewed: Boolean(renewed),
    ...(renewed ? { brokerExpiresAt: renewed.expiresAt } : {}),
  });
};

type RecoveredText = { text: string; finished: boolean };

const recoveredLead = (recovered: RecoveredText): string =>
  recovered.finished
    ? "this is the report it had finished"
    : "this is its last update, so the work may be incomplete";

const stalledText = (
  turn: Pick<TurnRequest, "watchdogMs">,
  recovered: RecoveredText | null,
): { message: string; threadError: string } => {
  const minutes = Math.round(agentLivenessWindowMs(turn) / 60_000);
  const stopped = `The agent made no progress for ${minutes} minutes, so Stella stopped it.`;
  return {
    message: recovered
      ? `${stopped} Its workspace is saved separately (you are told if it cannot be), and ${recoveredLead(recovered)}:\n\n${recovered.text}`
      : `${stopped} Its workspace is saved separately (you are told if it cannot be). Try again.`,
    threadError: stopped,
  };
};

export const runAlarmWithLease = async (
  host: AlarmsRecoveryHost,
  turn: TurnRequest,
): Promise<void> => {
  const originalLeaseId = turn.ownerPurgeLeaseId;
  const originalGeneration = turn.ownerPurgeGeneration;
  let auxiliaryLeaseId: string | undefined;
  let auxiliaryGeneration: string | undefined;
  let retireOriginalLease = false;
  try {
    const useRunLeaseForRecovery =
      Boolean(
        await host.ctx.storage.get<AgentExecutionMarker>(
          agentExecutionMarkerKey(turn.turnId, turn.attemptGeneration!),
        ),
      ) ||
      Boolean(
        await host.ctx.storage.get<BuilderFallbackTranscript>(
          builderFallbackTranscriptKey(turn.turnId, turn.attemptGeneration!),
        ),
      );
    if (useRunLeaseForRecovery) {
      turn.ownerPurgeGeneration = await host.registerTurn(turn);
    } else {
      turn.ownerPurgeGeneration = await host.registerTurn(turn, true);
      auxiliaryLeaseId = turn.ownerPurgeLeaseId;
      auxiliaryGeneration = turn.ownerPurgeGeneration;
    }
    await host.assertTurnWritable(turn);
    await host.runAlarm(turn);
    retireOriginalLease = !(await host.ctx.storage.get<TurnRequest>("turn"));
  } catch (error) {
    if (error instanceof OwnerFenceUnavailableError) {
      log("error", "owner_fence_unavailable_alarm_deferred", {
        turnId: turn.turnId,
        threadId: turn.threadId,
        message: errorMessage(error.cause ?? error),
      });
      if (await host.ownsExactTurn(turn)) {
        await host.setExactTurnAlarm(turn, Date.now() + OWNER_FENCE_LEASE_RETRY_MS);
      }
      return;
    }
    if (error instanceof OwnerPurgeFenceError) {
      if (!(await host.ownsExactTurn(turn))) return;
      const target = await host.currentSandboxTarget();
      if (target && (await host.ownsExactTurn(turn))) {
        await host.terminateCurrentAgentSession(turn);
      }
      try {
        retireOriginalLease = await host.cleanupOwnerPurgedTurnStorage(turn);
      } catch (cleanupError) {
        log("error", "owner_purge_alarm_cleanup_failed", {
          turnId: turn.turnId,
          message: errorMessage(cleanupError),
        });
      }
      return;
    }
    throw error;
  } finally {
    if (auxiliaryLeaseId && auxiliaryGeneration) {
      await host.unregisterTurnLease(
        turn,
        auxiliaryLeaseId,
        auxiliaryGeneration,
      );
    }
    if (retireOriginalLease && originalLeaseId && originalGeneration) {
      await host.unregisterTurnLease(turn, originalLeaseId, originalGeneration);
    }
  }
};

const STOPPED_BY_UPDATE = {
  message: "Stopped by an update before it finished.",
  threadError: "Stopped by an update.",
};

export const runAlarm = async (
  host: AlarmsRecoveryHost,
  turn: TurnRequest,
): Promise<void> => {
  if (!(await host.ownsExactTurn(turn))) return;
  if (await host.ctx.storage.get<boolean>("terminalDelivered")) {
    const pending =
      await host.ctx.storage.get<PendingTerminal>("pendingTerminal");
    const exactCancellation =
      pending?.kind === "canceled" && pending.turnId === turn.turnId
        ? await host.exactTurnCancellations.matching({
            turnId: turn.turnId,
            ownerId: turn.ownerId,
            ownerGeneration: turn.ownerGeneration,
            attemptGeneration: turn.attemptGeneration,
          })
        : null;
    if (exactCancellation?.state === "pending") {
      if (
        !(await host.acknowledgeExactCancellationFromAlarm(
          turn,
          exactCancellation,
        ))
      ) {
        return;
      }
    }
    if (!(await host.settleTerminalTransientWrites(turn))) {
      await host.setExactTurnAlarm(turn, Date.now() + 30_000);
      return;
    }
    await host.deleteTurnStoragePreservingExactCancellations(turn);
    return;
  }
  const pending =
    await host.ctx.storage.get<PendingTerminal>("pendingTerminal");
  if (pending) {
    if (pending.turnId !== turn.turnId) {
      await host.mutateExactTurn(turn, async (txn) => {
        await txn.delete("pendingTerminal");
      });
    } else {
      let deliverable = pending;
      if (pending.terminateSandbox) {
        try {
          await host.terminateCurrentAgentSession(turn);
        } catch (error) {
          log("error", "pending_terminal_sandbox_termination_failed", {
            turnId: turn.turnId,
            ...sandboxLifecycleFailureFields(error),
          });
          await host.setExactTurnAlarm(turn, Date.now() + 30_000);
          return;
        }
        deliverable = { ...pending, terminateSandbox: false };
        if (
          !(await host.mutateExactTurn(turn, async (txn) => {
            await txn.put("pendingTerminal", deliverable);
          }))
        ) {
          return;
        }
      }
      const exactCancellation =
        deliverable.kind === "canceled"
          ? await host.exactTurnCancellations.matching({
              turnId: turn.turnId,
              ownerId: turn.ownerId,
              ownerGeneration: turn.ownerGeneration,
              attemptGeneration: turn.attemptGeneration,
            })
          : null;
      if (
        (await host.deliverTerminal(turn, deliverable, {
          preservePendingTerminal: exactCancellation?.state === "pending",
        })) &&
        (await host.ownsExactTurn(turn))
      ) {
        if (
          exactCancellation?.state === "pending" &&
          !(await host.acknowledgeExactCancellationFromAlarm(
            turn,
            exactCancellation,
          ))
        ) {
          return;
        }
        if (await host.settleTerminalTransientWrites(turn)) {
          await host.deleteTurnStoragePreservingExactCancellations(turn);
        } else {
          await host.setExactTurnAlarm(turn, Date.now() + 30_000);
        }
      }
      return;
    }
  }
  const residentLeftover =
    turn.agentRole !== "orchestrator" && turn.execution?.engine === "stella";
  let marker: AgentExecutionMarker | undefined;
  try {
    marker = await host.exactAgentExecutionMarker(turn);
  } catch (error) {
    log("error", "agent_recovery_marker_invalid", {
      turnId: turn.turnId,
      message: errorMessage(error),
    });
    await host.setExactTurnAlarm(turn, Date.now() + 30_000);
    return;
  }
  const stalled =
    (await host.ctx.storage.get<string>(AGENT_STALLED_KEY)) ===
    agentRecoveryIdentity(turn);
  if (marker) {
    const lost = stalled
      ? stalledText(turn, null).threadError
      : "The agent stopped unexpectedly. Its workspace is saved separately (you are told if it cannot be), but its report could not be recovered.";
    try {
      await host.recoverAgentTurnAfterExecutorLoss(
        turn,
        marker,
        lost,
      );
    } catch (error) {
      const retries = await recordBuilderFallbackRetry(host, turn);
      log("error", "agent_builder_fallback_alarm_retry", {
        turnId: turn.turnId,
        threadId: turn.threadId,
        retries,
        message: errorMessage(error),
      });
      if (retries < BUILDER_FALLBACK_MAX_RETRIES) {
        await host.setExactTurnAlarm(turn, Date.now() + 30_000);
        return;
      }
      log("error", "agent_builder_fallback_abandoned", {
        turnId: turn.turnId,
        threadId: turn.threadId,
        retries,
      });
      await host.deliverExecutorLossTerminal(turn, {
        message:
          "The agent stopped unexpectedly and its workspace could not be recovered afterwards. Its report was lost.",
        threadError:
          "The agent stopped unexpectedly and its workspace could not be recovered.",
      }, { agentLost: true });
      return;
    }
    await host.deliverExecutorLossTerminal(
      turn,
      residentLeftover
        ? STOPPED_BY_UPDATE
        : stalled
          ? stalledText(turn, recoveredAgentReport(host, turn))
          : executorLossText(recoveredAgentReport(host, turn)),
      residentLeftover ? {} : { agentLost: true },
    );
    return;
  }
  if (residentLeftover) {
    log("info", "resident_agent_turn_settled", {
      turnId: turn.turnId,
      threadId: turn.threadId,
    });
    await host.deliverExecutorLossTerminal(turn, STOPPED_BY_UPDATE);
    return;
  }

  const sandboxId = await host.ctx.storage.get<string>("sandboxId");
  let timeoutPending: PendingTerminal = {
    turnId: turn.turnId,
    attemptGeneration: turn.attemptGeneration!,
    kind: "failed",
    payload: {
      message: "The agent couldn't get started, so Stella stopped it. Try again.",
      reason: "timeout",
    },
    threadError: "The agent couldn't get started.",
    terminateSandbox: true,
  };
  if (!(await host.claimTerminalDecision(turn, timeoutPending))) {
    await host.setExactTurnAlarm(turn, Date.now() + 1_000);
    return;
  }
  try {
    await host.terminateCurrentAgentSession(turn);
  } catch (error) {
    if (!(error instanceof SandboxLifecycleDeferredError)) {
      log("error", "timeout_sandbox_termination_failed", {
        turnId: turn.turnId,
        sandboxId,
        ...sandboxLifecycleFailureFields(error),
      });
      await host.setExactTurnAlarm(turn, Date.now() + 30_000);
      return;
    }
    log("error", "timeout_sandbox_termination_deferred", {
      turnId: turn.turnId,
      sandboxId,
      ...sandboxLifecycleFailureFields(error),
    });
  }
  timeoutPending = { ...timeoutPending, terminateSandbox: false };
  if (
    !(await host.mutateExactTurn(turn, async (txn) => {
      await txn.put("pendingTerminal", timeoutPending);
    }))
  ) {
    return;
  }
  log("error", "turn_timed_out", {
    turnId: turn.turnId,
    appId: turn.appId,
    sandboxId,
  });
  const delivered = await host.deliverTerminal(turn, timeoutPending);
  if (delivered && (await host.ownsExactTurn(turn))) {
    if (await host.settleTerminalTransientWrites(turn)) {
      await host.deleteTurnStoragePreservingExactCancellations(turn);
    } else {
      await host.setExactTurnAlarm(turn, Date.now() + 30_000);
    }
  }
};

const recoveredAgentReport = (
  host: AlarmsRecoveryHost,
  turn: TurnRequest,
): RecoveredText | null => {
  let rows: AgentHistoryRow[];
  try {
    rows = host.fetchCanonicalAgentHistory(turn, { excludeCurrentTurn: false });
  } catch {
    return null;
  }
  let workAfter = false;
  for (let index = rows.length - 1; index >= 0; index -= 1) {
    const row = rows[index];
    if (!row || row.turnId !== turn.turnId) continue;
    if (row.role !== "assistant") {
      workAfter = true;
      continue;
    }
    let payload: unknown;
    try {
      payload = JSON.parse(row.payloadJson);
    } catch {
      workAfter = true;
      continue;
    }
    const content = (payload as { content?: unknown })?.content;
    if (!Array.isArray(content)) continue;
    const text = content
      .flatMap((block) => {
        const value = (block as { type?: unknown; text?: unknown })?.text;
        return (block as { type?: unknown })?.type === "text" &&
          typeof value === "string" &&
          value.trim()
          ? [value.trim()]
          : [];
      })
      .join("\n\n")
      .trim();
    if (text) {
      return { text, finished: !workAfter && (payload as { stopReason?: unknown }).stopReason === "stop" };
    }
    workAfter = true;
  }
  return null;
};

const executorLossText = (
  recovered: RecoveredText | null,
): { message: string; threadError: string } =>
  recovered
    ? {
        message: `The agent stopped unexpectedly before it could publish its report. Its workspace is saved separately (you are told if it cannot be), and ${recoveredLead(recovered)}:\n\n${recovered.text}`,
        threadError: recovered.finished
          ? "The agent stopped unexpectedly. Its finished report was recovered from its transcript."
          : "The agent stopped unexpectedly before it finished; its last update was recovered from its transcript.",
      }
    : {
        message:
          "The agent stopped unexpectedly. Its workspace is saved separately (you are told if it cannot be), but its report could not be recovered.",
        threadError:
          "The agent stopped unexpectedly after saving its workspace changes.",
      };

export const recoverAgentTurnAfterExecutorLoss = async (
  host: AlarmsRecoveryHost,
  turn: TurnRequest,
  marker: AgentExecutionMarker,
  error: string,
): Promise<TurnBrokerTurnStateCheckpointReceipt> => {
  await host.interruptAgentForBuilderFallback(turn);
  return await host.reconcileAgentCheckpointAfterQuiescence(turn, marker, error);
};

export const reconcileAgentCheckpointAfterQuiescence = async (
  host: AlarmsRecoveryHost,
  turn: TurnRequest,
  marker: AgentExecutionMarker,
  error: string,
  input?: BuilderFallbackInput,
): Promise<TurnBrokerTurnStateCheckpointReceipt> => {
  await host.assertTurnWritable(turn);
  host.assertAgentTurnIdentity(turn);

  const fallbackKey = builderFallbackTranscriptKey(
    turn.turnId,
    turn.attemptGeneration!,
  );
  const existingFallback =
    await host.ctx.storage.get<BuilderFallbackTranscript>(fallbackKey);
  if (existingFallback) {
    return await host.advanceBuilderFallback(turn, existingFallback);
  }

  const canonicalRows = host.fetchCanonicalAgentHistory(turn, {
    excludeCurrentTurn: false,
  });
  const canonicalCursor = await nativeHistoryCursorFromRows(canonicalRows);
  let operations = await host.exactTurnStateCheckpointOperations(turn);
  for (const operation of operations) {
    if (!operation.payload) {
      await host.ctx.storage.delete(
        turnStateCheckpointOperationKey(operation.requestId),
      );
      continue;
    }
    let pending:
      | (Extract<TurnStateCheckpointOperation, { state: "pending" }> & {
          payload: TurnBrokerTurnStateCheckpointRequest;
        })
      | undefined;
    if (operation.state === "pending") {
      pending = {
        ...operation,
        payload: operation.payload,
      };
    } else if (operation.state === "failed" && operation.operationId) {
      const operationKey = turnStateCheckpointOperationKey(operation.requestId);
      pending = await host.ctx.storage.transaction(async (transaction) => {
        const current =
          await transaction.get<TurnStateCheckpointOperation>(operationKey);
        if (
          !current ||
          current.state !== "failed" ||
          current.turnId !== operation.turnId ||
          current.attemptGeneration !== operation.attemptGeneration ||
          current.requestFingerprint !== operation.requestFingerprint ||
          !current.operationId ||
          !current.payload
        ) {
          throw new Error("Failed checkpoint recovery operation changed.");
        }
        const resumed: Extract<
          TurnStateCheckpointOperation,
          { state: "pending" }
        > & { payload: TurnBrokerTurnStateCheckpointRequest } = {
          state: "pending",
          turnId: current.turnId,
          attemptGeneration: current.attemptGeneration,
          requestId: current.requestId,
          requestFingerprint: current.requestFingerprint,
          createdAt: current.createdAt,
          operationId: current.operationId,
          manifestId: current.manifestId,
          payload: current.payload,
        };
        await transaction.put(operationKey, resumed);
        return resumed;
      });
    }
    if (pending) {
      await host.executeTurnStateCheckpoint({
        turn,
        operationKey: turnStateCheckpointOperationKey(pending.requestId),
        operation: pending,
      });
    }
  }
  operations = await host.exactTurnStateCheckpointOperations(turn);
  const accepted = operations.filter(
    (
      operation,
    ): operation is Extract<
      TurnStateCheckpointOperation,
      { state: "succeeded" }
    > =>
      operation.state === "succeeded" &&
      operation.receipt.historyCursor === canonicalCursor,
  );
  if (accepted.length > 1) {
    throw new Error("Multiple agent checkpoints matched canonical history.");
  }
  if (accepted[0]) {
    await host.publishAgentTurnWorkspace(
      turn,
      canonicalCursor,
      accepted[0].operationId,
    );
    return accepted[0].receipt;
  }

  for (const operation of operations) {
    await host.abortUnpublishedTurnStateOperation(
      turn,
      operation,
      canonicalCursor,
    );
  }
  const fallback = await host.ensureBuilderFallbackTranscript(turn, {
    ...(input ?? {}),
    error,
  });
  return await host.advanceBuilderFallback(turn, fallback);
};

const syntheticBuilderFallbackMessages = (
  host: AlarmsRecoveryHost,
  turn: TurnRequest,
  message: string,
  createdAt: number,
): Array<{ ordinal: number; role: string; payloadJson: string }> => {
  const execution = turn.execution;
  const rows = [
    {
      role: "user",
      content: [{ type: "text", text: turn.prompt }],
      timestamp: createdAt,
    },
    {
      role: "assistant",
      content: [{ type: "text", text: message }],
      timestamp: createdAt,
      api: "stella-cloud",
      provider: execution?.provider ?? "stella",
      model: execution?.model ?? "unknown",
      stopReason: "error",
      errorMessage: message,
    },
  ];
  return rows.map((row, ordinal) => ({
    ordinal,
    role: row.role,
    payloadJson: JSON.stringify(row),
  }));
};

export const ensureBuilderFallbackTranscript = async (
  host: AlarmsRecoveryHost,
  turn: TurnRequest,
  input?: BuilderFallbackInput & { error?: string },
): Promise<BuilderFallbackTranscript> => {
  const key = builderFallbackTranscriptKey(
    turn.turnId,
    turn.attemptGeneration!,
  );
  const validateExisting = (
    existing: BuilderFallbackTranscript,
  ): BuilderFallbackTranscript => {
    if (
      existing.schemaVersion !== 1 ||
      existing.turnId !== turn.turnId ||
      existing.attemptGeneration !== turn.attemptGeneration ||
      !validBuilderFallbackMessages(existing.messages) ||
      !Number.isSafeInteger(existing.createdAt) ||
      existing.createdAt < 0 ||
      !/^[0-9a-f]{64}$/u.test(existing.requestFingerprint)
    ) {
      throw new Error("Builder fallback journal was invalid.");
    }
    return existing;
  };
  const existing = await host.ctx.storage.get<BuilderFallbackTranscript>(key);
  if (existing) {
    return validateExisting(existing);
  }
  const createdAt = Date.now();
  const messages = input?.messages
    ? structuredClone(input.messages)
    : syntheticBuilderFallbackMessages(
        host,
        turn,
        input?.error ??
          "The agent stopped unexpectedly after making workspace changes.",
        createdAt,
      );
  if (!validBuilderFallbackMessages(messages)) {
    throw new Error("Builder fallback transcript was invalid.");
  }
  const historyCursor = await nativeHistoryCursorFromRows(
    messages.map((message) => ({ ...message, turnId: turn.turnId })),
  );
  if (input?.historyCursor && input.historyCursor !== historyCursor) {
    throw new Error("Builder fallback transcript cursor was invalid.");
  }
  if (input?.nativeCheckpoint) {
    const integrityKey = await nativeStateIntegrityKeysFor(host.env, turn);
    if (
      input.nativeCheckpoint.cursor !== historyCursor ||
      !(await validNativeStateCheckpointMac({
        checkpoint: input.nativeCheckpoint,
        threadId: turn.threadId!,
        integrityKey,
      }))
    ) {
      throw new Error("Builder fallback native checkpoint was invalid.");
    }
  }
  const payload: TurnBrokerTurnStateCheckpointRequest = {
    schemaVersion: 1,
    historyCursor,
    ...(input?.nativeCheckpoint
      ? { nativeCheckpoint: input.nativeCheckpoint }
      : {}),
  };
  const requestId = crypto.randomUUID();
  const requestFingerprint = await sha256Hex(
    JSON.stringify([
      1,
      turn.ownerGeneration,
      turn.turnId,
      turn.attemptGeneration,
      payload,
      messages,
    ]),
  );
  const fallback: BuilderFallbackTranscript = {
    schemaVersion: 1,
    turnId: turn.turnId,
    attemptGeneration: turn.attemptGeneration!,
    requestId,
    requestFingerprint,
    createdAt,
    payload,
    messages,
    transcriptCommitted: false,
    workspacePublished: false,
  };
  const operation: Extract<TurnStateCheckpointOperation, { state: "pending" }> =
    {
      state: "pending",
      turnId: turn.turnId,
      attemptGeneration: turn.attemptGeneration!,
      requestId,
      requestFingerprint,
      createdAt,
      payload,
    };
  return await host.ctx.storage.transaction(async (transaction) => {
    const current = await transaction.get<TurnRequest>("turn");
    if (!exactTurnIdentityMatches(current, turn)) {
      throw new AgentTurnAuthorityLostError();
    }
    const replay = await transaction.get<BuilderFallbackTranscript>(key);
    if (replay) {
      return validateExisting(replay);
    }
    await transaction.put({
      [key]: fallback,
      [turnStateCheckpointOperationKey(requestId)]: operation,
    });
    return fallback;
  });
};

export const advanceBuilderFallback = async (
  host: AlarmsRecoveryHost,
  turn: TurnRequest,
  fallback: BuilderFallbackTranscript,
): Promise<TurnBrokerTurnStateCheckpointReceipt> => {
  const fallbackKey = builderFallbackTranscriptKey(
    turn.turnId,
    turn.attemptGeneration!,
  );
  const storedFallback =
    await host.ctx.storage.get<BuilderFallbackTranscript>(fallbackKey);
  if (
    !storedFallback ||
    storedFallback.requestId !== fallback.requestId ||
    storedFallback.requestFingerprint !== fallback.requestFingerprint
  ) {
    throw new Error("Builder fallback journal changed before replay.");
  }
  fallback = storedFallback;
  const persistProgress = async (
    next: BuilderFallbackTranscript,
  ): Promise<BuilderFallbackTranscript> =>
    await host.ctx.storage.transaction(async (transaction) => {
      const [currentTurn, current] = await Promise.all([
        transaction.get<TurnRequest>("turn"),
        transaction.get<BuilderFallbackTranscript>(fallbackKey),
      ]);
      if (
        !exactTurnIdentityMatches(currentTurn, turn) ||
        !current ||
        current.requestId !== next.requestId ||
        current.requestFingerprint !== next.requestFingerprint ||
        (current.checkpointReceipt &&
          JSON.stringify(current.checkpointReceipt) !==
            JSON.stringify(next.checkpointReceipt)) ||
        (current.transcriptCommitted && !next.transcriptCommitted) ||
        (current.workspacePublished && !next.workspacePublished)
      ) {
        throw new Error("Builder fallback journal changed during replay.");
      }
      const merged: BuilderFallbackTranscript = {
        ...next,
        ...(current.checkpointReceipt
          ? { checkpointReceipt: current.checkpointReceipt }
          : {}),
        transcriptCommitted:
          current.transcriptCommitted || next.transcriptCommitted,
        workspacePublished:
          current.workspacePublished || next.workspacePublished,
      };
      await transaction.put(fallbackKey, merged);
      return merged;
    });
  const operationKey = turnStateCheckpointOperationKey(fallback.requestId);
  await host.quiesceCurrentAgentSession(turn);
  let receipt = fallback.checkpointReceipt;
  if (!receipt) {
    const operation =
      await host.ctx.storage.get<TurnStateCheckpointOperation>(operationKey);
    if (!operation) throw new Error("Builder fallback checkpoint is missing.");
    if (operation.state === "failed") {
      throw new Error("Builder fallback checkpoint permanently failed.");
    }
    if (operation.state === "succeeded") {
      receipt = operation.receipt;
    } else {
      receipt = await host.executeTurnStateCheckpoint({
        turn,
        operationKey,
        operation: {
          ...operation,
          payload: fallback.payload,
        },
      });
    }
    fallback = await persistProgress({
      ...fallback,
      checkpointReceipt: receipt,
    });
  }
  if (!fallback.transcriptCommitted) {
    await host.appendThreadTranscript(turn, fallback.messages);
    const canonicalRows = host.fetchCanonicalAgentHistory(turn, {
      excludeCurrentTurn: false,
    });
    if (
      (await nativeHistoryCursorFromRows(canonicalRows)) !==
      fallback.payload.historyCursor
    ) {
      throw new Error("Builder fallback transcript was not canonical.");
    }
    fallback = await persistProgress({
      ...fallback,
      transcriptCommitted: true,
    });
  }
  if (!fallback.workspacePublished) {
    await host.publishAgentTurnWorkspace(
      turn,
      fallback.payload.historyCursor,
      receipt.operationId,
    );
    fallback = await persistProgress({
      ...fallback,
      workspacePublished: true,
    });
  }
  return receipt;
};

const recordBuilderFallbackRetry = async (
  host: AlarmsRecoveryHost,
  turn: TurnRequest,
): Promise<number> => {
  const key = builderFallbackRetryKey(turn.turnId, turn.attemptGeneration!);
  const retries = ((await host.ctx.storage.get<number>(key)) ?? 0) + 1;
  await host.ctx.storage.put(key, retries);
  return retries;
};
