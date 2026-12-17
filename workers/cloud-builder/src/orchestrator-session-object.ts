import { TURN_BROKER_HEADERS } from "@stella/contracts/turn-credential-broker";
import type {
  AdmittedCloudChat,
  CloudChatPreparation,
} from "./cloud-chat-admission.js";
import type { OwnerModelGrantFreezeRequest } from "./owner-model-grants.js";
import {
  type CloudTurnStartRequest,
  TURN_OWNER_GENERATION_HEADER,
} from "@stella/contracts/turn-plane/turn-start";
import { HEADER_TURN_AUTH_KIND } from "./turn-start-request.js";
import { JOURNAL_CHECKPOINT_PATH } from "@stella/contracts/journal-checkpoint";
import { HEADER_OWNER, parseSocketIdentity } from "./conversation-types.js";
import { CLOUD_CLI_TURN_DO_PATHS } from "@stella/contracts/cloud-orchestrator-cli";
import { parseExactTurnCancellationRequest } from "./execution-placement-turn-cancellation.js";
import type {
  ChatTurnRequest,
  OwnerFencedTurn,
  OwnerFenceLeaseReceipt,
  LocalTurnLease,
  LocalTurnFinishReceipt,
  OwedTerminal,
} from "./orchestrator/types.js";
import { AGENT_RUNTIME_KEY, PI_LIVE_KEY, CHAT_TURN_HEARTBEAT_MS, OWNER_PURGE_STALE_LEASE_GRACE_MS, LOCAL_TURN_LEASE_KEY, localTurnReceiptKey, ownerPurgeImportedLeaseKey, orchestratorFenceLeaseReceiptKey, TERMINAL_NOTICE } from "./orchestrator/constants.js";
import {
  OwnerPurgeFenceError,
  json,
  errorMessage,
  log,
} from "./orchestrator/support.js";
import { OrchestratorTurnStart } from "./orchestrator/turn-start.js";
import { fallbackHost } from "./orchestrator/pi.js";
import { AGENT_REPORT_TARGET_PATH } from "./agent-report-target.js";
import { CONVERSATION_BACKGROUND_TURNS_PATH } from "./conversation-background-turns.js";
import type { AgentReportTarget } from "./owner-store/registry.js";
import type { PiBrainRecord } from "@stella/contracts/turn-plane/pi-brain";
import { PI_BRAIN_KEY } from "./orchestrator/constants.js";
import { composerPrewarmTargetOf } from "@stella/contracts/composer-prewarm";
import { parseCloudExecutionSelection } from "./turn-start-request.js";
import { parseSlackWorkspaceContext } from "./slack/workspace.js";
import type { SessionRevocations } from "./session-revocation.js";

export type { ChatTurnRequest } from "./orchestrator/types.js";

export class OrchestratorSessionObject extends OrchestratorTurnStart {
  async ready(): Promise<void> {
    await this.readerReady;
  }

  async prepareCloudChatReader(): Promise<string> {
    return this.isolateId;
  }

  closeRevokedSockets(revocations: SessionRevocations): { closed: number; open: number } {
    return this.hub.closeRevokedSockets(revocations);
  }

  async alarm(): Promise<void> {
    this.depthRecovery.resume();
    if (this.helpers.closed) return;
    try {
      await this.helpers.drain((input) => this.startPiThread(input));
      await this.conversationAlarm();
    } finally {
      await this.piHeartbeat().catch((error: unknown) => {
        log("error", "pi_heartbeat_failed", { message: errorMessage(error) });
      });
      await this.checkPlacedChats().catch((error: unknown) => {
        log("error", "pi_placed_check_failed", { message: errorMessage(error) });
      });
      await this.recheckUnlistedWaits().catch((error: unknown) => {
        log("error", "pi_wake_recheck_failed", { message: errorMessage(error) });
      });
      await this.searchVocabBackfill().catch((error: unknown) => {
        log("error", "journal_search_vocab_backfill_failed", { message: errorMessage(error) });
      });
      await this.depthRecovery.rearm();
      await this.helperPermits.reconcile();
      await this.helpers.rearm();
    }
  }

  private async conversationAlarm(): Promise<void> {
    await this.retryOwnerFenceLeaseRetirements();
    await this.retryOwnerEventDebt();
    const localLease =
      await this.ctx.storage.get<LocalTurnLease>(LOCAL_TURN_LEASE_KEY);
    if (localLease) {
      if (localLease.phase.s === "cancel_pending") {
        const deadline = localLease.phase.deadlineAt;
        if (Date.now() < deadline) {
          await this.ctx.storage.setAlarm(deadline);
          return;
        }
        await this.cancelLocalTurn(localLease, true);
      } else if (localLease.expiresAt <= Date.now()) {
        await this.retireLapsedLocalLease(localLease);
      } else {
        await this.armLocalLeaseAlarm(localLease.expiresAt);
      }
      return;
    }
    const turn = await this.ctx.storage.get<ChatTurnRequest>("turn");
    const phase = await this.turnPhase();
    if (
      !turn ||
      phase?.turnId !== turn.turnId ||
      (phase.s === "terminal" && phase.delivered)
    ) {
      await this.ensureQueueAlarm();
      return;
    }
    if (phase.s === "running" && this.liveExecution(turn.turnId)) {
      const now = Date.now();
      if (now < phase.watchdogAt) {
        await this.armAlarmNoLaterThan(
          Math.min(phase.watchdogAt, now + CHAT_TURN_HEARTBEAT_MS),
        );
        return;
      }
    }
    const alarmTurn = { ...turn };
    try {
      alarmTurn.ownerPurgeGeneration = await this.registerOwnerTurn(
        alarmTurn,
        true,
      );
      await this.assertOwnerTurn(alarmTurn);
      await this.runAlarm(alarmTurn);
    } catch (error) {
      if (error instanceof OwnerPurgeFenceError) {
        this.currentTurnCancellation?.abort();
        this.currentPiRun?.abort();
        return;
      }
      throw error;
    } finally {
      await this.unregisterOwnerTurn(alarmTurn);
    }
  }

  private async runAlarm(turn: ChatTurnRequest): Promise<void> {
    const phase = await this.turnPhase();
    if (phase?.turnId !== turn.turnId) return;
    let owed: OwedTerminal;
    if (phase.s === "running") {
      const live = this.liveExecution(turn.turnId) !== undefined;
      if (Date.now() < phase.watchdogAt) {
        await this.armAlarmNoLaterThan(
          live
            ? Math.min(phase.watchdogAt, Date.now() + CHAT_TURN_HEARTBEAT_MS)
            : phase.watchdogAt,
        );
        return;
      }
      const expired: OwedTerminal = live
        ? { kind: "timeout", message: TERMINAL_NOTICE.timeout }
        : { kind: "failed", message: TERMINAL_NOTICE.interrupted };
      owed = await this.claimTerminal(turn.turnId, expired);
      if (owed === expired) {
        this.currentTurnCancellation?.abort();
        this.currentPiRun?.abort();
        if (!this.currentPiRun) {
          await this.abortPiConversation().catch((error: unknown) => {
            log("error", "pi_conversation_abort_failed", {
              turnId: turn.turnId,
              message: errorMessage(error),
            });
          });
        }
        log("error", live ? "chat_turn_timed_out" : "chat_turn_interrupted", {
          turnId: turn.turnId,
          conversationId: turn.conversationId,
        });
        this.recordTerminal(turn, expired.kind, expired.message);
      }
      await this.deliverTerminal(turn, owed);
    } else {
      await this.deliverTerminal(turn, phase.owed, { retry: true });
    }
    await this.releaseOwnerGate(turn);
    await this.ensureQueueAlarm();
    await this.finalizeTerminalTurn(turn);
  }

  private async handleBackgroundTurns(request: Request): Promise<Response> {
    const ownerId = request.headers.get(HEADER_OWNER)?.trim() ?? "";
    if (!ownerId || request.headers.get(HEADER_TURN_AUTH_KIND)?.trim() !== "service") {
      return json({ error: "Service callers only." }, 403);
    }
    if (this.journal.isDeleted()) return json({ code: "deleted" }, 410);
    const bound = this.journal.ownerId();
    if (!bound) return json({ background: 0, posted: 0, running: 0 });
    if (bound !== ownerId) return json({ error: "Not this conversation's owner." }, 403);
    const body = (await request.json().catch(() => null)) as { since?: unknown; until?: unknown; clientMsgIds?: unknown } | null;
    const since = typeof body?.since === "number" ? body.since : NaN;
    const until = typeof body?.until === "number" ? body.until : NaN;
    if (!Number.isFinite(since) || !Number.isFinite(until)) return json({ error: "since and until are times." }, 400);
    const expected = Array.isArray(body?.clientMsgIds)
      ? [...new Set(body.clientMsgIds.filter((id): id is string => typeof id === "string" && id.length > 0))]
      : [];
    return json(this.journal.backgroundTurnsBetween(since, until, expected));
  }

  private async handleAgentReportTarget(request: Request): Promise<Response> {
    const ownerId = request.headers.get(HEADER_OWNER)?.trim() ?? "";
    if (!ownerId || request.headers.get(HEADER_TURN_AUTH_KIND)?.trim() !== "service") {
      return json({ error: "Service callers only." }, 403);
    }
    const home = await this.piBrainHome(ownerId);
    if (home) await this.bringPiBrainHome(home);
    for (let pass = 0; ; pass += 1) {
      const stored = (await this.ctx.storage.get<PiBrainRecord>(PI_BRAIN_KEY)) ?? null;
      const left = await this.piBrainLeavesCloudFallback(ownerId, stored);
      const brain = left === undefined ? stored : left;
      if (!brain) return json({ kind: "sender" } satisfies AgentReportTarget);
      if (brain.host === "cloud") return json({ kind: "cloud" } satisfies AgentReportTarget);
      const holder = await this.piBrainHolderState(ownerId, brain.deviceId);
      if (holder.gone || holder.refusal !== undefined) {
        const fallback = await this.piBrainFallbackDevice(ownerId, brain.deviceId);
        if (fallback) {
          const moved = await this.failOverPiBrainFrom(ownerId, brain, fallbackHost(fallback));
          if (moved?.host === "device" && moved.deviceId === fallback.deviceId && moved.epoch !== brain.epoch) {
            log("info", "agent_report_target", { target: "device", deviceId: moved.deviceId, epoch: moved.epoch, failover: true });
            return json({ kind: "device", deviceId: moved.deviceId, epoch: moved.epoch } satisfies AgentReportTarget);
          }
          if (pass < 2) continue;
        }
      }
      const claim = await this.claimPiBrain({
        claimant: { host: "cloud" },
        claimEpoch: null,
        holder: { forEpoch: brain.epoch, ...holder },
      });
      const target: AgentReportTarget =
        claim.record?.host === "device" && claim.decision.kind === "elsewhere"
          ? { kind: "device", deviceId: claim.record.deviceId, epoch: claim.record.epoch }
          : { kind: "cloud" };
      log("info", "agent_report_target", {
        target: target.kind,
        ...(target.kind === "device" ? { deviceId: target.deviceId, epoch: target.epoch } : {}),
        takenOver: claim.takenOver,
        ...(holder.reconnecting ? { holderReconnecting: holder.reconnecting } : {}),
      });
      return json(target);
    }
  }

  private async handleSlackBind(request: Request): Promise<Response> {
    const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
    const text = (value: unknown, max = 128): string | null =>
      typeof value === "string" && value.length > 0 && value.length <= max ? value : null;
    const teamId = text(body?.teamId);
    const channelId = text(body?.channelId);
    const ownerId = text(body?.ownerId, 512);
    const requesterUserId = text(body?.requesterUserId);
    const clientMsgId = text(body?.clientMsgId);
    const triggerTs = text(body?.triggerTs);
    const threadTs = body?.threadTs === null ? null : text(body?.threadTs);
    if (!teamId || !channelId || !ownerId || !requesterUserId || !clientMsgId || !triggerTs || threadTs === undefined) {
      return json({ error: "Malformed Slack binding." }, 400);
    }
    if (this.purged()) return json({ error: "Conversation deleted." }, 410);
    const owner = this.journal.meta().owner_id;
    if (owner && owner !== ownerId) return json({ error: "owner_mismatch" }, 403);
    const workspace = parseSlackWorkspaceContext(body?.workspace);
    await this.slack().bind({
      teamId,
      channelId,
      threadTs,
      ownerId,
      requesterUserId,
      shared: body?.shared === true,
      clientMsgId,
      triggerTs,
      ...(workspace ? { workspace } : {}),
    });
    return json({ bound: true });
  }

  private async handleSlackStop(request: Request): Promise<Response> {
    const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
    const ownerId = typeof body?.ownerId === "string" ? body.ownerId : "";
    const hostTurnId = typeof body?.hostTurnId === "string" ? body.hostTurnId : "";
    const slackUserId = typeof body?.slackUserId === "string" ? body.slackUserId : "";
    if (!ownerId || !hostTurnId || !slackUserId) return json({ error: "Malformed stop." }, 400);
    if (this.journal.meta().owner_id !== ownerId) return json({ error: "owner_mismatch" }, 403);
    const relay = this.slack();
    const tracked = await relay.runningAgentIds();
    relay.stopped(hostTurnId, slackUserId);
    const turnIds = new Set<string>();
    const current = await this.ctx.storage.get<{ turnId: string; ownerId: string }>("turn");
    if (current?.ownerId === ownerId) turnIds.add(current.turnId);
    for (const queued of await this.queuedTurns()) {
      if (queued.ownerId === ownerId) turnIds.add(queued.turnId);
    }
    const canceled: string[] = [];
    for (const turnId of turnIds) {
      try {
        await this.cancelTurn(turnId);
        canceled.push(turnId);
      } catch (error) {
        log("error", "slack_stop_turn_failed", { turnId, message: errorMessage(error) });
      }
    }
    const stopped = new Set<string>();
    const runtime = await this.openPiRuntime(this.piGatewayOrigin());
    const { contextFor } = await import("./pi-runtime.js");
    const stopRunning = async (extra: string[]): Promise<void> => {
      const tree = await runtime.runningAgentTree(contextFor()).catch((error: unknown) => {
        log("error", "slack_stop_tree_failed", { message: errorMessage(error) });
        return [];
      });
      for (const agent of tree.filter((entry) => entry.depth > 1)) {
        try {
          await runtime.abortAgentConversation(agent.conversationId, contextFor());
          stopped.add(agent.threadId);
        } catch (error) {
          log("error", "slack_stop_agent_failed", { threadId: agent.threadId, message: errorMessage(error) });
        }
      }
      const topLevel = tree.filter((entry) => entry.depth === 1).map((entry) => entry.threadId);
      for (const threadId of new Set([...extra, ...topLevel])) {
        try {
          if (await runtime.stopThreadAgent(threadId, contextFor())) stopped.add(threadId);
          else log("error", "slack_stop_agent_unconfirmed", { threadId });
        } catch (error) {
          log("error", "slack_stop_agent_failed", { threadId, message: errorMessage(error) });
        }
      }
    };
    await stopRunning(tracked);
    await scheduler.wait(2_000);
    await stopRunning([]);
    log("info", "slack_stop", { conversationId: this.conversationId(), canceled, agents: [...stopped] });
    return json({ stopped: true, canceled, agents: [...stopped] });
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/socket") return this.handleSocket(request);
    if (request.method === "GET") {
      if (url.pathname === "/history") {
        return this.handleCanonicalHistory(request);
      }
      if (url.pathname === "/journal") return this.handleJournalProbe(url);
      if (url.pathname === "/pi-brain") return this.handlePiBrain(request);
      return json({ error: "Not found." }, 404);
    }
    if (request.method !== "POST") {
      return json({ error: "Method not allowed." }, 405);
    }
    if (url.pathname === "/history/query") {
      return this.handleHistoryQuery(request);
    }
    if (url.pathname === JOURNAL_CHECKPOINT_PATH) {
      return this.handleJournalCheckpoint(request);
    }
    if (url.pathname === "/pi-brain") {
      return this.handlePiBrain(request);
    }
    if (url.pathname === "/prewarm") {
      const owner = request.headers.get(HEADER_OWNER);
      if (owner && owner === this.journal.ownerId()) {
        const body = (await request.json().catch(() => null)) as {
          target?: unknown;
          execution?: unknown;
        } | null;
        const target = composerPrewarmTargetOf(body?.target);
        const execution = parseCloudExecutionSelection(body?.execution);
        this.prewarmForComposer({
          ...(target ? { target } : {}),
          ...(execution ? { execution } : {}),
        });
      }
      return json({ ok: true }, 202);
    }
    if (url.pathname === AGENT_REPORT_TARGET_PATH) {
      // A report asks for the brain holder, then posts a turn. Both paths
      // call the owner back (e.g. devices). Start from here, not the owner's
      // running drain; the next report must not inherit this round trip.
      return await this.depthRecovery.start(() => this.handleAgentReportTarget(request), request.signal);
    }
    if (url.pathname === CONVERSATION_BACKGROUND_TURNS_PATH) {
      return this.handleBackgroundTurns(request);
    }
    if (url.pathname === "/pi-turn-broker") {
      // Routing is only a hint. The host still verifies the signed turn credential,
      // target and live lease with the original request before executing any tool.
      const turn = request.headers.get(TURN_BROKER_HEADERS.turnId) ?? "";
      const hint = /^pi:h:([0-9a-f-]{36}):(\d+):/.exec(turn);
      if (hint && !this.helpers.binding) {
        const host = this.helpers.host(Number(hint[2]));
        if (!host || host.incarnation !== hint[1] || this.helpers.closed) return json({ error: "Unknown turn." }, 401);
        // Forward the body over fetch. Disposing an RPC result when its
        // headers arrive also closes the response stream inside it.
        return await this.helpers.stub(host).fetch(request);
      }
      if (
        !this.piRuntime &&
        (await this.ctx.storage.get<string>(AGENT_RUNTIME_KEY)) !== "pi" &&
        !(await this.ctx.storage.get<boolean>(PI_LIVE_KEY))
      ) {
        return json({ error: "Turn broker request failed." }, 401);
      }
      const runtime = await this.openPiRuntime(this.piGatewayOrigin());
      return await runtime.handleBroker(request);
    }
    if (url.pathname === CLOUD_CLI_TURN_DO_PATHS.tool) {
      return this.handleCliTurnTool(request);
    }
    if (url.pathname === CLOUD_CLI_TURN_DO_PATHS.events) {
      return this.handleCliTurnEvents(request);
    }
    if (url.pathname === CLOUD_CLI_TURN_DO_PATHS.terminal) {
      return this.handleCliTurnTerminal(request);
    }
    if (url.pathname === "/local-turns/begin") {
      return this.handleLocalTurnBegin(request);
    }
    if (url.pathname === "/local-turns/finish") {
      return this.handleLocalTurnFinish(request);
    }
    if (url.pathname === "/local-turns/tool") {
      return this.handleLocalTurnTool(request);
    }
    if (url.pathname === "/local-turns/hold") {
      return this.handleLocalTurnHold(request);
    }
    if (url.pathname === "/journal") return this.handleJournalAppend(request);
    if (url.pathname === "/slack/bind") return this.handleSlackBind(request);
    if (url.pathname === "/slack/stop") return this.handleSlackStop(request);
    if (url.pathname === "/cards") return this.handleCard(request);
    if (url.pathname === "/safeguard") return this.handleSafeguard(request);
    if (url.pathname === "/purge") return this.handlePurge(request);
    if (url.pathname === "/erase-agent-threads") return this.handleEraseAgentThreads(request);
    if (url.pathname === "/owner-purge-cancel") {
      const body = (await request.json().catch(() => ({}))) as {
        ownerId?: string;
        ownerGeneration?: string;
        turnId?: string;
        generation?: string;
        leaseId?: string;
      };
      const turnId = body.turnId?.trim() ?? "";
      const ownerId = body.ownerId?.trim() ?? "";
      const ownerGeneration = body.ownerGeneration?.trim() ?? "";
      const generation = body.generation?.trim() ?? "";
      const leaseId = body.leaseId?.trim() ?? "";
      if (!turnId || !ownerId || !ownerGeneration || !generation || !leaseId) {
        return json({ error: "Owner purge lease identity required." }, 400);
      }
      await this.ctx.storage.put(ownerPurgeImportedLeaseKey(leaseId), {
        ownerId,
        ownerGeneration,
        turnId,
      });
      const leaseReceipt = await this.ctx.storage.get<OwnerFenceLeaseReceipt>(
        orchestratorFenceLeaseReceiptKey(leaseId),
      );
      const callbackIdentity = { ownerId, ownerGeneration, turnId };
      const receiptMatches = Boolean(
        leaseReceipt &&
          this.ownerFenceReceiptMatches(
            leaseReceipt,
            callbackIdentity,
            leaseId,
          ),
      );
      if (leaseReceipt && !receiptMatches) {
        return json({ error: "Owner purge lease identity is stale." }, 409);
      }
      const matchesExactLease = (candidate: OwnerFencedTurn): boolean =>
        candidate.turnId === turnId &&
        candidate.ownerId === ownerId &&
        candidate.ownerGeneration === ownerGeneration &&
        candidate.ownerPurgeLeaseId === leaseId;
      const [current, localLease, queuedTurn] = await Promise.all([
        this.ctx.storage.get<ChatTurnRequest>("turn"),
        this.ctx.storage.get<LocalTurnLease>(LOCAL_TURN_LEASE_KEY),
        this.ctx.storage.get<ChatTurnRequest>(`queued:${turnId}`),
      ]);
      const ownerFencedAppend = this.ownerFencedAppends.get(leaseId);
      const hasAbaSuccessor = [
        current,
        localLease,
        queuedTurn,
        ownerFencedAppend?.lease,
      ].some(
        (candidate) =>
          candidate?.turnId === turnId && !matchesExactLease(candidate),
      );
      if (hasAbaSuccessor && receiptMatches && leaseReceipt) {
        if (
          !(await this.retireOwnerFenceLeaseReceipt(leaseReceipt, generation))
        ) {
          return json(
            { error: "Owner purge lease retirement is pending." },
            409,
          );
        }
        return json({
          canceled: false,
          reason: "stale_owner_purge_identity",
          turnId,
          unregistered: true,
        });
      }
      if (hasAbaSuccessor) {
        return json({ error: "Owner purge lease identity is stale." }, 409);
      }
      const currentMatches = Boolean(current && matchesExactLease(current));
      const localMatches = Boolean(localLease && matchesExactLease(localLease));
      const queuedMatches = Boolean(
        queuedTurn && matchesExactLease(queuedTurn),
      );
      const appendMatches = Boolean(
        ownerFencedAppend && matchesExactLease(ownerFencedAppend.lease),
      );

      if (
        receiptMatches &&
        leaseReceipt &&
        !currentMatches &&
        !localMatches &&
        !queuedMatches &&
        !appendMatches
      ) {
        if (
          !(await this.retireOwnerFenceLeaseReceipt(leaseReceipt, generation))
        ) {
          return json(
            { error: "Owner purge lease retirement is pending." },
            409,
          );
        }
        return json({
          canceled: true,
          turnId,
          unregistered: true,
          orphan: true,
        });
      }

      if (localMatches && localLease) {
        try {
          await this.cancelLocalTurn(localLease, false);
        } catch {
          return json({ error: "Owner local turn is still unwinding." }, 409);
        }
        const retained =
          await this.ctx.storage.get<LocalTurnLease>(LOCAL_TURN_LEASE_KEY);
        if (
          retained?.turnId === turnId &&
          retained.leaseToken === localLease.leaseToken
        ) {
          return json(
            {
              error:
                "Waiting for the desktop provider to acknowledge cancellation.",
              retryAfterMs: 1_000,
            },
            409,
          );
        }
      }
      const completedLocal = await this.ctx.storage.get<LocalTurnFinishReceipt>(
        localTurnReceiptKey(turnId),
      );
      if (
        completedLocal?.turnId === turnId &&
        completedLocal.ownerGeneration === ownerGeneration &&
        completedLocal.externallyCanceled
      ) {
        if (
          !(await this.retireOwnerFenceLeaseByIdentity(
            callbackIdentity,
            leaseId,
            generation,
          ))
        ) {
          return json(
            { error: "Owner purge lease retirement is pending." },
            409,
          );
        }
        return json({
          canceled: true,
          turnId,
          unregistered: true,
          local: true,
        });
      }
      if (appendMatches && ownerFencedAppend) {
        await ownerFencedAppend.settled;
        if (
          !(await this.retireOwnerFenceLeaseByIdentity(
            callbackIdentity,
            leaseId,
            generation,
          ))
        ) {
          return json(
            { error: "Owner purge lease retirement is pending." },
            409,
          );
        }
        return json({
          canceled: true,
          turnId,
          unregistered: true,
          voice: true,
        });
      }
      if (queuedMatches && queuedTurn) {
        if (!(await this.unregisterOwnerTurn(queuedTurn))) {
          return json(
            { error: "Owner purge lease retirement is pending." },
            409,
          );
        }
        await this.ctx.storage.delete(`queued:${turnId}`);
        if (!currentMatches) {
          return json({ canceled: true, turnId, unregistered: true });
        }
      }

      if (currentMatches) {
        await this.claimTerminal(turnId, {
          kind: "failed",
          message: TERMINAL_NOTICE.failed,
        });
        this.currentTurnCancellation?.abort();
        this.currentPiRun?.abort();
      }
      const execution = currentMatches
        ? this.liveExecution(turnId)
        : undefined;
      if (execution) {
        try {
          await execution.interrupt(
            new Error("Owner cloud activity is being purged."),
          );
        } catch {
          return json({ error: "Owner turn is still unwinding." }, 409);
        }
      }
      if (this.current?.turnId === turnId) {
        return json({ error: "Owner turn is still unwinding." }, 409);
      }
      if (!execution) {
        const key = `ownerPurgeCancelAt:${leaseId}`;
        const startedAt =
          (await this.ctx.storage.get<number>(key)) ?? Date.now();
        await this.ctx.storage.put(key, startedAt);
        if (Date.now() - startedAt < OWNER_PURGE_STALE_LEASE_GRACE_MS) {
          return json({ error: "Reconciling stale owner turn lease." }, 409);
        }
        await this.ctx.storage.delete(key);
      }
      if (
        !(await this.retireOwnerFenceLeaseByIdentity(
          callbackIdentity,
          leaseId,
          generation,
        ))
      ) {
        return json({ error: "Owner purge lease retirement is pending." }, 409);
      }
      return json({ canceled: true, turnId, unregistered: true });
    }
    if (url.pathname === "/cancel") {
      const cancellation = parseExactTurnCancellationRequest(
        await request.json().catch(() => null),
      );
      if (!cancellation) {
        return json(
          { canceled: false, reason: "exact_turn_identity_required" },
          400,
        );
      }
      return await this.cancelExactChatTurn(cancellation);
    }
    if (url.pathname !== "/turn") return json({ error: "Not found." }, 404);
    if (request.headers.get(HEADER_TURN_AUTH_KIND) === "service") {
      return await this.depthRecovery.start(() => this.handleTurnStart(request), request.signal);
    }
    return await this.handleTurnStart(request);
  }

  async startAdmittedChat(
    start: CloudTurnStartRequest,
    authority: AdmittedCloudChat,
    preparation: CloudChatPreparation,
  ): Promise<Response> {
    const preparedGrant = authority.ownerModelGrant;
    if (preparedGrant !== undefined)
      this.admittedOwnerModelGrants.set(authority.turnId, preparedGrant);
    const response = await this.handleTurnStart(
      new Request("https://orchestrator-session/turn", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          [HEADER_OWNER]: authority.ownerId,
          [HEADER_TURN_AUTH_KIND]: "service",
          [TURN_OWNER_GENERATION_HEADER]: authority.ownerGeneration,
        },
        body: JSON.stringify(start),
      }),
      { authority, preparation },
    );
    if (response.status !== 202)
      this.admittedOwnerModelGrants.delete(authority.turnId);
    return response;
  }

  async freezeOwnerModelGrants(
    args: OwnerModelGrantFreezeRequest,
  ): Promise<{ frozen: true }> {
    this.localOwnerModelGrants.freeze(args);
    return { frozen: true };
  }

  private async handleSocket(request: Request): Promise<Response> {
    if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") {
      return json({ error: "Expected a WebSocket upgrade." }, 426);
    }
    // A Durable Object namespace is not publicly addressable.
    const identity = parseSocketIdentity(request);
    if (!identity) return json({ error: "Unauthorized." }, 401);
    // A plain 4xx before the 101 reaches a browser as close code 1006 with no detail.
    return this.hub.upgrade(request, identity);
  }

  async webSocketMessage(
    ws: WebSocket,
    message: string | ArrayBuffer,
  ): Promise<void> {
    await this.hub.onMessage(ws, message);
  }

  async webSocketClose(
    ws: WebSocket,
    code: number,
    reason: string,
    wasClean: boolean,
  ): Promise<void> {
    await this.hub.onClose(ws, code, reason, wasClean);
  }

  async webSocketError(ws: WebSocket, error: unknown): Promise<void> {
    await this.hub.onError(ws, error);
  }

  async queryHistory(ownerId: string, request: unknown): Promise<unknown> {
    if (this.purged() || !ownerId || this.journal.ownerId() !== ownerId) {
      throw new Error("history is unavailable in this session.");
    }
    return await this.runHistoryOp(request);
  }
}
