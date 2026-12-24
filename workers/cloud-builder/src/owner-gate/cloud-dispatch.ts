import { defaultAgentExecution } from "../cloud-spawn-model.js";
import { releasingStub } from "../rpc-release.js";
import { readAgentLineage, type AgentLineage } from "@stella/contracts/agent-depth";
import {
  type AdmittedCloudChat,
  chatTurnFingerprintSource,
  type CloudChatHandoff,
  cloudChatHandoffKey,
  cloudChatHandoffModelKey,
  type CloudChatPreparation,
  cloudChatTurnKey,
} from "../cloud-chat-admission.js";
import {
  HEADER_TURN_AUTH_KIND,
  turnStartErrorResponse,
} from "../turn-start-request.js";
import {
  cancelCloudAgentAttempt,
  type PiAgentExecution,
  reconcileBuildSessionDispatch,
  runsAsPiAgent,
} from "../cloud-agent-dispatch.js";
import type { ManagedModelAudience } from "@stella/contracts/gateway/capability";
import type { CloudExecutionSelection } from "@stella/contracts/agent-engine";
import {
  DISPATCH_ACCEPTED_LEASE_MS,
  type DispatchPayload,
  type ExecutionCapability,
  UNSTARTED_CANCEL_PREFIX,
} from "@stella/contracts/turn-plane/placement";
import { sha256Hex } from "@stella/contracts/turn-plane/pairing-proof";
import {
  OWNER_EVENT_VERSION,
  type OwnerEvent,
} from "@stella/contracts/turn-plane/owner-events";
import {
  type CloudAgentTurnStartRequest,
  type CloudAgentTurnStartResponse,
  type CloudTurnStartRequest,
  type CloudTurnStartResponse,
  TURN_OWNER_GENERATION_HEADER,
  TURN_PLANE_PROTOCOL,
} from "@stella/contracts/turn-plane/turn-start";
import {
  cloudUnsupportedCapabilities,
  isTerminalDispatchState,
} from "../dispatch-policy.js";
import type {
  OwnerGateAdmitInput,
  OwnerGateAdmissionWithLease,
  OwnerGateFenceLeaseRequest,
  DispatchPatch,
  DispatchRow,
  DispatchTransition,
} from "./types.js";
import {
  DISPATCH_CLOUD_RETRY_DELAY_MS,
  DISPATCH_DESKTOP_WAITS_MS,
  DISPATCH_STOP_AGAIN_MS,
  DISPATCH_UNANSWERED_RETRY_DELAYS_MS,
} from "./constants.js";
import { CLOUD_SANDBOX_SUBSCRIPTION_REQUIRED_MESSAGE } from "@stella/contracts/backend/billing";
import {
  executionUnavailableMessage,
  log,
  snapshotAllowsCloudSandbox,
  snapshotAllowsExecution,
} from "./support.js";
import { PASTED_TEXT_ONLY_PROMPT } from "@stella/contracts/pasted-text";
import {
  ATTACHED_FILES_ONLY_PROMPT,
  withAttachmentsOnlyDisplay,
} from "@stella/contracts/chat-attachments";
import { OwnerGateDispatch } from "./dispatch.js";

type CloudChatHandoffModel = { execution: CloudExecutionSelection } | { note: string };

/** The same thread each time a dispatch is started, so a start sent again finds the agent an earlier one may have made. */
const dispatchThreadId = (dispatchId: string): string =>
  `thr-${dispatchId.replace(/[^A-Za-z0-9]/g, "").slice(-24)}`;

const promptAndContext = (
  payload: DispatchPayload,
): { prompt: string; context: DispatchPayload["context"] } =>
  payload.prompt
    ? { prompt: payload.prompt, context: payload.context }
    : payload.context?.text
      ? { prompt: PASTED_TEXT_ONLY_PROMPT, context: payload.context }
      : {
          prompt: ATTACHED_FILES_ONLY_PROMPT,
          context: withAttachmentsOnlyDisplay(payload.context),
        };

export abstract class OwnerGateCloudDispatch extends OwnerGateDispatch {
  private readonly cloudStartsUnderWay = new Set<string>();
  /** Dispatches whose computer asked who has the message and was told the cloud does. */
  private readonly leftToCloud = new Set<string>();

  protected cloudPayload(row: DispatchRow): DispatchPayload | null {
    if (!row.payload_json) return null;
    try {
      return JSON.parse(row.payload_json) as DispatchPayload;
    } catch {
      return null;
    }
  }

  protected async markCloudRunning(
    row: DispatchRow,
    patch: DispatchPatch,
    now: number,
  ): Promise<DispatchTransition> {
    const current = this.dispatchRow(row.dispatch_id) ?? row;
    const wanted =
      current.state === "cloud_committed" ||
      (current.state === "reconciliation_required" &&
        !current.cancel_request_id);
    if (!wanted) return { applied: false, row: current };
    const running = await this.transitionDispatch(
      current,
      "cloud_running",
      {
        placement: "cloud",
        cloud_retry_at: null,
        error_code: null,
        error_message: null,
        payload_json: null,
        payload_expires_at: null,
        lease_expires_at: null,
        started_at: now,
        ...patch,
      },
      now,
    );
    // A terminal may already have arrived before the start RPC replied.
    // Converge even when no client polls status. On a crash before this
    // checkpoint, the archive sweep also joins every outstanding receipt.
    const bound = running.row;
    if (running.applied && bound.cloud_turn_id && this.ctx.storage.sql.exec(
      "SELECT 1 FROM cloud_dispatch_terminals WHERE turn_id = ? AND owner_generation = ?",
      bound.cloud_turn_id, bound.owner_generation,
    ).toArray().length) {
      this.ownerStore().context(null).jobs.schedule("archive.report", Date.now(),
        { dispatchId: bound.dispatch_id }, { id: `archive.report:${bound.dispatch_id}` });
      await this.scheduleAlarm(Date.now());
    }
    return running;
  }

  protected async stopUnwantedCloudAgent(
    row: DispatchRow,
    threadId: string,
    turnId: string,
  ): Promise<void> {
    await cancelCloudAgentAttempt({
      env: this.env as unknown as Cloudflare.Env,
      conversationId: row.conversation_id,
      threadId,
      ownerId: this.ownerId(),
      ownerGeneration: row.owner_generation,
      turnId,
      attemptGeneration: 1,
      cancelRequestId: row.cancel_request_id ?? `dispatch-ended:${row.dispatch_id}`,
      reason: row.cancel_reason ?? "The turn was stopped.",
    }).catch((error: unknown) => {
      log("error", "dispatch_unwanted_cloud_agent_stop_failed", {
        dispatchId: row.dispatch_id,
        threadId,
        message: error instanceof Error ? error.message : String(error),
      });
    });
  }

  protected async runCloudBranch(
    row: DispatchRow,
    now: number,
  ): Promise<DispatchRow> {
    if (row.state !== "cloud_committed") return row;
    if (row.cloud_attempts > DISPATCH_UNANSWERED_RETRY_DELAYS_MS.length) return await this.giveUpStart(row);
    const required = JSON.parse(
      row.required_capabilities,
    ) as ExecutionCapability[];
    const unsupported = cloudUnsupportedCapabilities(required);
    if (unsupported.length > 0) {
      const failed = await this.transitionDispatch(
        row,
        "failed",
        {
          payload_json: null,
          payload_expires_at: null,
          lease_expires_at: null,
          error_code: "CLOUD_CAPABILITY_UNAVAILABLE",
          error_message: `The cloud sandbox cannot provide the required device capability: ${unsupported.join(", ")}.`,
        },
        now,
      );
      if (failed.applied) await this.releaseGate(failed.row);
      return failed.row;
    }
    const payload = this.cloudPayload(row);
    if (!payload) {
      const failed = await this.transitionDispatch(
        row,
        "failed",
        {
          lease_expires_at: null,
          error_code: "CLOUD_PAYLOAD_UNAVAILABLE",
          error_message: "The dispatch payload is no longer available.",
        },
        now,
      );
      if (failed.applied) await this.releaseGate(failed.row);
      return failed.row;
    }
    const attempt = await this.transitionDispatch(
      row,
      "cloud_committed",
      { cloud_attempts: row.cloud_attempts + 1, cloud_retry_at: null },
      now,
      { notifyExecutor: false },
    );
    if (!attempt.applied) return attempt.row;
    const attempting = attempt.row;
    this.cloudStartsUnderWay.add(row.dispatch_id);
    try {
      return row.kind === "chat"
        ? await this.startCloudChat(attempting, payload, now)
        : await this.startCloudAgent(attempting, payload, now);
    } catch (error) {
      this.cloudStartsUnderWay.delete(row.dispatch_id);
      log("error", "dispatch_cloud_start_unresolved", {
        dispatchId: row.dispatch_id,
        kind: row.kind,
        attempt: attempting.cloud_attempts,
        message: error instanceof Error ? error.message : String(error),
      });
      return await this.retryUnansweredStart(attempting, now);
    } finally {
      this.cloudStartsUnderWay.delete(row.dispatch_id);
      if (this.dispatchRow(row.dispatch_id)?.state !== "cloud_committed") this.leftToCloud.delete(row.dispatch_id);
    }
  }

  /** The computer asks who has its message. From here on the cloud does, so its start is tried again like any other. */
  protected async leaveToCloud(row: DispatchRow): Promise<DispatchRow> {
    if (row.ingress !== "desktop" || row.state !== "cloud_committed") return row;
    this.leftToCloud.add(row.dispatch_id);
    return row.cloud_retry_at !== null || this.cloudStartsUnderWay.has(row.dispatch_id)
      ? row
      : await this.retryUnansweredStart(row, row.created_at);
  }

  /**
   * The start got no answer: the conversation died, or only its answer was lost. It may have the message, so the next
   * attempt carries the same ids and gets the first start back if there was one.
   */
  protected async retryUnansweredStart(row: DispatchRow, attemptedAt: number): Promise<DispatchRow> {
    const now = Date.now();
    const current = this.dispatchRow(row.dispatch_id) ?? row;
    if (current.cancel_request_id) return await this.stopUnansweredStart(current, now);
    if (current.state !== "cloud_committed") return current;
    // Attempted as it was submitted, so the computer that sent it is still waiting for this answer, or just stopped.
    if (
      current.ingress === "desktop" &&
      !this.leftToCloud.has(current.dispatch_id) &&
      attemptedAt === current.created_at &&
      now - attemptedAt >= DISPATCH_DESKTOP_WAITS_MS
    ) {
      return await this.giveBackToComputer(current, now);
    }
    const delay = DISPATCH_UNANSWERED_RETRY_DELAYS_MS[Math.max(0, current.cloud_attempts - 1)];
    if (delay === undefined) return await this.giveUpStart(current);
    const waiting = await this.transitionDispatch(
      current,
      "cloud_committed",
      {
        cloud_retry_at: now + delay,
        lease_expires_at: now + DISPATCH_ACCEPTED_LEASE_MS,
        // Named, a stop and the agent's own end both find it.
        ...(current.kind === "agent"
          ? { cloud_turn_id: current.dispatch_id, cloud_thread_id: dispatchThreadId(current.dispatch_id) }
          : {}),
      },
      now,
      { notifyExecutor: false },
    );
    if (waiting.applied) await this.scheduleAlarm(now);
    return waiting.row;
  }

  /**
   * No try got an answer. One of them may still have arrived, so the conversation is stopped first: once it has taken
   * that, the sender hears the message failed and can send it again without getting two answers.
   */
  private async giveUpStart(row: DispatchRow): Promise<DispatchRow> {
    const stopped =
      (row.kind === "chat" && !row.cloud_turn_id) ||
      (await this.cancelCloudDispatch(
        row,
        `${UNSTARTED_CANCEL_PREFIX}${row.dispatch_id}`.slice(0, 128),
        "The cloud couldn't start this.",
      ));
    const now = Date.now();
    const current = this.dispatchRow(row.dispatch_id) ?? row;
    if (current.cancel_request_id) return stopped ? await this.settleStoppedStart(current, now) : await this.stopAgain(current);
    if (current.state !== "cloud_committed") return current;
    const lapsed = current.lease_expires_at === null || current.lease_expires_at <= now;
    const next =
      stopped || lapsed
        ? await this.transitionDispatch(
            current,
            "failed",
            {
              payload_json: null,
              payload_expires_at: null,
              lease_expires_at: null,
              error_code: "CLOUD_START_UNANSWERED",
              error_message: "Stella's cloud couldn't start this. Send it again.",
            },
            now,
          )
        : await this.transitionDispatch(
            current,
            "cloud_committed",
            { cloud_retry_at: now + DISPATCH_STOP_AGAIN_MS },
            now,
            { notifyExecutor: false },
          );
    if (!next.applied) return next.row;
    if (isTerminalDispatchState(next.row.state)) await this.releaseGate(next.row);
    else await this.scheduleAlarm(now);
    return next.row;
  }

  /** Its computer answers it, whether it still hears so or has given up waiting: a start that did arrive is stopped. */
  private async giveBackToComputer(row: DispatchRow, now: number): Promise<DispatchRow> {
    const given = await this.transitionDispatch(
      row,
      "cancel_pending",
      {
        cancel_request_id: `${UNSTARTED_CANCEL_PREFIX}${row.dispatch_id}`.slice(0, 128),
        cancel_reason: "The cloud couldn't start this in time, so the computer it came from answers it.",
        // Stored before the stop is sent: this account's object may restart in between, and the stop must still go out.
        cloud_retry_at: now + DISPATCH_STOP_AGAIN_MS,
        ...(row.kind === "agent"
          ? { cloud_turn_id: row.dispatch_id, cloud_thread_id: dispatchThreadId(row.dispatch_id) }
          : {}),
      },
      now,
      { notifyExecutor: false },
    );
    if (!given.applied) return given.row;
    await this.scheduleAlarm(now);
    return await this.stopUnansweredStart(given.row, now);
  }

  /** It was stopped while the start was on its way, and that start may have arrived after the stop. */
  protected async stopUnansweredStart(row: DispatchRow, now: number): Promise<DispatchRow> {
    if (isTerminalDispatchState(row.state)) {
      if (row.kind === "agent") {
        await this.stopUnwantedCloudAgent(row, dispatchThreadId(row.dispatch_id), row.dispatch_id);
      }
      return row;
    }
    if (row.state !== "cancel_pending") return row;
    // A chat gets its turn id before its start is sent.
    if (row.kind === "chat" && !row.cloud_turn_id) return await this.settleStoppedStart(row, now);
    const stopped = await this.cancelCloudDispatch(row, row.cancel_request_id!, row.cancel_reason ?? "");
    if (stopped) return await this.settleStoppedStart(row, now);
    return await this.stopAgain(this.dispatchRow(row.dispatch_id) ?? row);
  }

  /** The conversation didn't take the stop. It may hold the message and answer it once it's back, so keep telling it. */
  protected async stopAgain(row: DispatchRow): Promise<DispatchRow> {
    if (row.state !== "cancel_pending") return row;
    const now = Date.now();
    const waiting = await this.transitionDispatch(
      row,
      "cancel_pending",
      { cloud_retry_at: now + DISPATCH_STOP_AGAIN_MS },
      now,
      { notifyExecutor: false },
    );
    if (waiting.applied) await this.scheduleAlarm(now);
    return waiting.row;
  }

  protected async cloudRefusal(
    row: DispatchRow,
    response: Response,
    now: number,
  ): Promise<DispatchRow> {
    const body = (await response.json().catch(() => null)) as {
      error?: { code?: unknown; message?: unknown };
    } | null;
    const code =
      typeof body?.error?.code === "string" ? body.error.code : "internal";
    const message =
      typeof body?.error?.message === "string"
        ? body.error.message
        : `The cloud refused this dispatch (${response.status}).`;
    if (
      response.status === 503 &&
      // Only a 503 leaves an error on a dispatch that is still to start, and starts without an answer have their own limit.
      row.error_code === null
    ) {
      const retrying = await this.transitionDispatch(
        row,
        "cloud_committed",
        {
          cloud_retry_at: now + DISPATCH_CLOUD_RETRY_DELAY_MS,
          lease_expires_at: now + DISPATCH_ACCEPTED_LEASE_MS,
          error_code: code,
          error_message: message,
        },
        now,
        { notifyExecutor: false },
      );
      if (retrying.applied) await this.scheduleAlarm(now);
      else if (isTerminalDispatchState(retrying.row.state)) {
        await this.releaseGate(retrying.row);
      }
      return retrying.row;
    }
    const failed = await this.transitionDispatch(
      row,
      "failed",
      {
        payload_json: null,
        payload_expires_at: null,
        lease_expires_at: null,
        error_code: code,
        error_message: message,
      },
      now,
    );
    if (isTerminalDispatchState(failed.row.state)) {
      await this.releaseGate(failed.row);
    }
    return failed.row;
  }

  protected async startCloudChat(
    row: DispatchRow,
    payload: DispatchPayload,
    now: number,
  ): Promise<DispatchRow> {
    this.prepareGatewayOwner();
    const sessions = this.env.ORCHESTRATOR_SESSIONS;
    if (!sessions)
      throw new Error("Orchestrator session namespace is not bound.");
    const preparedReader = this.prepareCloudChatReader(
      sessions,
      row.conversation_id,
    );
    const moved = await this.handoffModel(row, payload);
    const { prompt, context } = promptAndContext(payload);
    const request: CloudTurnStartRequest = {
      protocol: TURN_PLANE_PROTOCOL,
      clientMsgId: row.dispatch_id,
      ...(payload.userMessageEventId
        ? { originUserMessageId: payload.userMessageEventId }
        : {}),
      prompt: moved && "note" in moved ? `${prompt}\n\n${moved.note}` : prompt,
      lane: "chat",
      source: row.ingress === "schedule" ? "schedule" : "placement",
      ...(payload.locale ? { locale: payload.locale } : {}),
      ...(payload.attachments ? { attachments: payload.attachments } : {}),
      ...(context && row.ingress !== "schedule" ? { context } : {}),
      ...(moved && "execution" in moved
        ? { execution: moved.execution }
        : payload.execution
          ? { execution: payload.execution }
          : {}),
      ...(payload.handoff || payload.hidden || row.ingress === "schedule"
        ? { hiddenMessage: true }
        : {}),
      ...(row.ingress === "schedule" && payload.scheduledAgent
        ? {
            piAgent: {
              op: "start" as const,
              threadId: dispatchThreadId(row.dispatch_id),
              description: payload.scheduledAgent.description.slice(0, 1_000),
              ...(payload.scheduledAgent.model ? { model: payload.scheduledAgent.model } : {}),
            },
          }
        : {}),
    };
    const handoffKey = cloudChatHandoffKey(row.dispatch_id);
    let handoff = await this.ctx.storage.get<CloudChatHandoff>(handoffKey);
    if (!handoff && row.cloud_attempts === 1) {
      const allocating: CloudChatHandoff = {
        phase: "allocating",
        turnId: crypto.randomUUID(),
        leaseId: crypto.randomUUID(),
      };
      await this.ctx.storage.transaction(async (txn) => {
        await txn.put(handoffKey, allocating);
        await txn.put(cloudChatTurnKey(allocating.turnId), row.dispatch_id);
      });
      handoff = allocating;
    }
    let preparation: CloudChatPreparation = {};
    if (handoff?.phase === "retired")
      return this.cloudRefusal(
        row,
        turnStartErrorResponse(
          "owner_purged",
          "This cloud admission was retired.",
          false,
        ),
        now,
      );
    if (handoff?.phase === "allocating") {
      const startedAt = performance.now();
      const result = await this.admitWithFenceLease({
        admission: {
          lane: "chat",
          turnId: handoff.turnId,
          conversationId: row.conversation_id,
          expectedGeneration: row.owner_generation,
        },
        lease: {
          leaseId: handoff.leaseId,
          turnId: handoff.turnId,
          ownerGeneration: row.owner_generation,
          sessionId: sessions.idFromName(row.conversation_id).toString(),
          namespace: "orchestrator",
          role: "orchestrator",
        },
        includeHomeContext: true,
      });
      if (!result.admission.ok)
        return this.cloudRefusal(
          row,
          turnStartErrorResponse(
            result.admission.code,
            result.admission.message,
            result.admission.retryable,
            result.admission.retryAfterMs,
          ),
          now,
        );
      this.setGateHeld(row.dispatch_id, true);
      row.gate_held = 1;
      if (result.lease.status !== "registered")
        return this.cloudRefusal(
          row,
          turnStartErrorResponse(
            "owner_purged",
            "This account's cloud admission is unavailable.",
            false,
          ),
          now,
        );
      const authority: AdmittedCloudChat = {
        version: 1,
        ownerId: this.ownerId(),
        ownerGeneration: row.owner_generation,
        conversationId: row.conversation_id,
        clientMsgId: request.clientMsgId,
        turnId: handoff.turnId,
        leaseId: handoff.leaseId,
        fenceGeneration: result.lease.generation,
        admittedAt: Date.now(),
        snapshot: result.admission.snapshot,
        fingerprint: await sha256Hex(
          chatTurnFingerprintSource(
            this.ownerId(),
            row.conversation_id,
            request,
          ),
        ),
      };
      if ("homeContext" in result && result.homeContext) {
        const preparedReaderId = await preparedReader;
        const reader = preparedReaderId
          ? { readerId: preparedReaderId }
          : await this.modelGrants().latestReader(row.conversation_id);
        if (reader) {
          authority.ownerModelGrant = await this.issueModelGrant({
            ownerId: authority.ownerId,
            ownerGeneration: authority.ownerGeneration,
            conversationId: authority.conversationId,
            readerId: reader.readerId,
            turnId: authority.turnId,
            leaseId: authority.leaseId,
            fenceGeneration: authority.fenceGeneration,
            policy: result.homeContext.memory.preference,
            expiresAt: result.lease.expiresAt,
          });
        }
      }
      handoff = { phase: "registered", authority };
      const latest = await this.ctx.storage.get<CloudChatHandoff>(handoffKey);
      if (latest?.phase === "retired") {
        await this.release({ turnId: authority.turnId });
        return this.cloudRefusal(
          row,
          turnStartErrorResponse(
            "owner_purged",
            "This cloud admission was retired.",
            false,
          ),
          now,
        );
      }
      await this.ctx.storage.put(handoffKey, handoff);
      preparation = {
        ...("homeContext" in result ? { homeContext: result.homeContext } : {}),
        ...("destinations" in result
          ? { destinations: result.destinations }
          : {}),
        ...("spareThreadId" in result
          ? { spareThreadId: result.spareThreadId }
          : {}),
      };
      log("info", "owner_chat_admission_timing", {
        dispatchId: row.dispatch_id,
        turnId: authority.turnId,
        totalMs: Math.round(performance.now() - startedAt),
      });
    }
    if (handoff?.phase === "registered") {
      const current = this.dispatchRow(row.dispatch_id);
      const named =
        current?.state === "cloud_committed"
          ? await this.transitionDispatch(
              current,
              "cloud_committed",
              { cloud_turn_id: handoff.authority.turnId },
              now,
              { notifyExecutor: false },
            )
          : null;
      if (!named?.applied) {
        await this.retireCloudChatHandoff(handoff.authority);
        await this.releaseGate(row);
        return this.dispatchRow(row.dispatch_id) ?? row;
      }
      row = named.row;
    }
    const response =
      handoff?.phase === "registered"
        ? await releasingStub(sessions.getByName(row.conversation_id))
            .startAdmittedChat(request, handoff.authority, preparation)
        : await sessions
            .getByName(row.conversation_id)
            .fetch("https://orchestrator-session/turn", {
              method: "POST",
              headers: {
                "content-type": "application/json",
                "x-stella-owner": this.ownerId(),
                [HEADER_TURN_AUTH_KIND]: "service",
                "x-stella-conversation-id": row.conversation_id,
                [TURN_OWNER_GENERATION_HEADER]: row.owner_generation,
              },
              body: JSON.stringify(request),
            });
    if (!response.ok) {
      if (
        handoff?.phase === "registered" &&
        response.status >= 400 &&
        response.status < 500
      ) {
        await this.retireCloudChatHandoff(handoff.authority);
      }
      return await this.cloudRefusal(row, response, now);
    }
    const started = (await response.json()) as CloudTurnStartResponse;
    if (
      handoff?.phase === "registered" &&
      started.turnId !== handoff.authority.turnId
    )
      throw new Error("Cloud admission response identity changed.");
    const running = await this.markCloudRunning(
      row,
      { cloud_turn_id: started.turnId },
      now,
    );
    return running.row;
  }

  protected async handoffModel(
    row: DispatchRow,
    payload: DispatchPayload,
  ): Promise<CloudChatHandoffModel | undefined> {
    const pick = payload.handoff ? payload.model?.trim() : undefined;
    if (!pick) return undefined;
    const key = cloudChatHandoffModelKey(row.dispatch_id);
    const known = await this.ctx.storage.get<CloudChatHandoffModel>(key);
    if (known) return known;
    const response = await this.ownerStore().internalCall("agentThreads.switchOwnModel", {
      ownerGeneration: row.owner_generation,
      conversationId: row.conversation_id,
      requestId: row.dispatch_id.slice(0, 128),
      pick,
    });
    const outcome: CloudChatHandoffModel = response.ok
      ? { execution: (response.value as { execution: CloudExecutionSelection }).execution }
      : {
          note: `[Your switch to "${pick}" didn't take in the cloud (${response.error.message}), so you carry on on the cloud's current model. Tell the user if it matters.]`,
        };
    await this.ctx.storage.put(key, outcome);
    return outcome;
  }

  protected async retireCloudChatHandoff(a: AdmittedCloudChat): Promise<void> {
    const sessions = this.env.ORCHESTRATOR_SESSIONS;
    if (!sessions) throw new Error("Orchestrator sessions unavailable.");
    const retired = await this.ownerFence().unregister({
      ownerId: a.ownerId,
      ownerGeneration: a.ownerGeneration,
      leaseId: a.leaseId,
      turnId: a.turnId,
      sessionId: sessions.idFromName(a.conversationId).toString(),
      generation: a.fenceGeneration,
    });
    if (!retired.ok) throw new Error("Cloud admission retirement is pending.");
    await this.modelGrants().retireExactTurnLease({
      ownerGeneration: a.ownerGeneration,
      conversationId: a.conversationId,
      turnId: a.turnId,
      leaseId: a.leaseId,
    });
    await this.ctx.storage.put(cloudChatHandoffKey(a.clientMsgId), {
      phase: "retired",
      turnId: a.turnId,
      leaseId: a.leaseId,
    } satisfies CloudChatHandoff);
  }

  protected async startCloudAgent(
    row: DispatchRow,
    payload: DispatchPayload,
    now: number,
  ): Promise<DispatchRow> {
    const sessions = this.env.BUILD_SESSIONS;
    if (!sessions) throw new Error("Build session namespace is not bound.");
    const snapshot = await this.snapshot({ now });
    const threadId = dispatchThreadId(row.dispatch_id);
    const lineage = readAgentLineage(payload.lineage) ?? { depth: 1 };
    const request: CloudAgentTurnStartRequest = {
      protocol: TURN_PLANE_PROTOCOL,
      kind: "agent",
      ownerId: this.ownerId(),
      ownerGeneration: row.owner_generation,
      conversationId: row.conversation_id,
      threadId,
      ...(lineage.startedBy ? { parentThreadId: lineage.startedBy.threadId } : {}),
      agentDepth: lineage.depth,
      attemptGeneration: 1,
      turnId: row.dispatch_id,
      prompt: payload.prompt,
      description: payload.description ?? "Placed agent run",
      execution: payload.execution ?? defaultAgentExecution(snapshot.execution),
      audience: snapshot.allowance.audience,
      budgetMicroCents: snapshot.allowance.budgetMicroCents,
      source: "placement",
      clientMsgId: row.dispatch_id,
      ...(row.parent_turn_id ? { parentTurnId: row.parent_turn_id } : {}),
    };
    if (runsAsPiAgent(request.execution)) {
      const started = await this.startPiPlacedAgent(
        row,
        {
          ...request,
          execution: request.execution,
        },
        lineage,
        now,
      );
      if (started.state === "cloud_running") {
        await this.recordPlacedAgent(started, request, now);
      }
      return started;
    }
    if (row.cloud_attempts > 1) {
      // Its session ends a turn it already has when that turn is sent again, so ask before sending.
      const earlier = await reconcileBuildSessionDispatch(sessions, threadId, {
        ownerId: this.ownerId(),
        ownerGeneration: row.owner_generation,
        turnId: row.dispatch_id,
        attemptGeneration: 1,
      });
      if (earlier === "unknown") throw new Error("The agent's session didn't say whether it already has this start.");
      if (earlier !== "absent") return await this.containerAgentStarted(row, request, {}, now);
    }
    if (!snapshot.writable || snapshot.enforcement?.status === "suspended") {
      return await this.cloudRefusal(
        row,
        Response.json(
          { error: { code: "owner_unavailable", message: "This account can't use Stella's cloud right now." } },
          { status: 403 },
        ),
        now,
      );
    }
    if (!snapshotAllowsCloudSandbox(snapshot)) {
      return await this.cloudRefusal(
        row,
        Response.json(
          {
            error: {
              code: "subscription_required",
              message: CLOUD_SANDBOX_SUBSCRIPTION_REQUIRED_MESSAGE,
            },
          },
          { status: 403 },
        ),
        now,
      );
    }
    if (request.execution && !snapshotAllowsExecution(snapshot, request.execution)) {
      return await this.cloudRefusal(
        row,
        Response.json(
          {
            error: {
              code: "execution_unavailable",
              message: executionUnavailableMessage(request.execution),
            },
          },
          { status: 409 },
        ),
        now,
      );
    }
    const response = await sessions
      .getByName(threadId)
      .fetch("https://build-session/turn", {
        method: "POST",
        headers: {
          "content-type": "application/json",
        },
        body: JSON.stringify(request),
      });
    if (!response.ok) return await this.cloudRefusal(row, response, now);
    const started = (await response.json()) as CloudAgentTurnStartResponse;
    return await this.containerAgentStarted(row, request, started, now);
  }

  private async containerAgentStarted(
    row: DispatchRow,
    request: CloudAgentTurnStartRequest,
    started: Partial<CloudAgentTurnStartResponse>,
    now: number,
  ): Promise<DispatchRow> {
    const { threadId } = request;
    const running = await this.markCloudRunning(
      row,
      {
        cloud_turn_id: started.turnId ?? row.dispatch_id,
        cloud_thread_id: started.threadId ?? threadId,
      },
      now,
    );
    if (!running.applied) {
      await this.stopUnwantedCloudAgent(
        running.row,
        started.threadId ?? threadId,
        started.turnId ?? row.dispatch_id,
      );
      return running.row;
    }
    await this.recordPlacedAgent(
      running.row,
      { ...request, threadId: started.threadId ?? threadId },
      now,
    );
    return running.row;
  }

  protected async startPiPlacedAgent(
    row: DispatchRow,
    request: CloudAgentTurnStartRequest & { execution: PiAgentExecution },
    lineage: AgentLineage,
    now: number,
  ): Promise<DispatchRow> {
    const sessions = this.env.ORCHESTRATOR_SESSIONS;
    if (!sessions) throw new Error("Orchestrator sessions unavailable.");
    await releasingStub(sessions.getByName(row.conversation_id)).startPiThread({
      ownerId: request.ownerId,
      ownerGeneration: request.ownerGeneration,
      conversationId: row.conversation_id,
      audience: request.audience as ManagedModelAudience,
      budgetMicroCents: request.budgetMicroCents,
      execution: request.execution,
      prompt: request.prompt,
      attempt: {
        threadId: request.threadId,
        description: request.description,
        turnId: row.dispatch_id,
        attemptGeneration: 1,
        lineage,
        ...(request.workspace ? { workspace: request.workspace } : {}),
      },
    });
    const running = await this.markCloudRunning(
      row,
      { cloud_turn_id: row.dispatch_id, cloud_thread_id: request.threadId },
      now,
    );
    if (!running.applied) {
      await this.stopUnwantedCloudAgent(
        running.row,
        request.threadId,
        row.dispatch_id,
      );
    }
    await this.releaseGate(running.row);
    return running.row;
  }

  protected async recordPlacedAgent(
    row: DispatchRow,
    request: CloudAgentTurnStartRequest,
    now: number,
  ): Promise<void> {
    try {
      await this.applyOwnerEvents([
        {
          v: OWNER_EVENT_VERSION,
          key: `${request.threadId}:1`,
          ownerId: this.ownerId(),
          ownerGeneration: row.owner_generation,
          emittedAt: now,
          kind: "thread.spawned",
          threadId: request.threadId,
          conversationId: row.conversation_id,
          parentTurnId: row.parent_turn_id ?? row.dispatch_id,
          agentDepth: 1,
          attemptGeneration: 1,
          description: request.description,
          prompt: request.prompt,
          execution: request.execution,
          placement: "cloud",
          ...(request.workspace ? { workspace: request.workspace } : {}),
          createdAt: now,
        },
      ]);
    } catch (error) {
      log("error", "dispatch_cloud_agent_record_failed", {
        dispatchId: row.dispatch_id,
        threadId: request.threadId,
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }

  abstract applyOwnerEvents(events: OwnerEvent[]): Promise<void>;
  abstract admitWithFenceLease(input: {
    admission: OwnerGateAdmitInput;
    lease: OwnerGateFenceLeaseRequest;
    includeHomeContext?: boolean;
  }): Promise<OwnerGateAdmissionWithLease>;
}
