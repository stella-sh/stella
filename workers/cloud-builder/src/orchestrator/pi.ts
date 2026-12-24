import { retryAfterDeploy } from "../agent-failure-diagnostic.js";
import { doneResultJson, finishedAgainResultJson } from "@stella/contracts/agent-messaging";
import { Effect } from "effect";
import { releasingStub } from "../rpc-release.js";
import { AGENT_STOPPED_REASON } from "@stella/contracts/agent-status";
import { UNLISTED_SCHEDULES_WAKER, waitingResultJson } from "@stella/contracts/agent-waiting";
import {
  agentAttemptOutcomeOf,
  type AgentAttemptOutcome,
} from "@stella/contracts/agent-status";
import type {
  AdmittedCloudChat,
  CloudChatPreparation,
} from "../cloud-chat-admission.js";
import { PLACEMENT_PROTOCOL, type DeviceDestination } from "@stella/contracts/turn-plane/placement";
import type { CloudTurnContext } from "@stella/contracts/turn-plane/turn-start";
import {
  claimFreePiBrain,
  decidePiBrainClaim,
  homePiBrain,
  piBrainFailoverAllowed,
  piBrainHomeIsBack,
  piBrainPreferredDevice,
  piBrainReturnsTo,
  rankFallbackDevices,
  samePiBrainHost,
  movePiBrain,
  piBrainHandoffPrompt,
  renewPiBrainLease,
  takeOverPiBrain,
  type PiBrainClaimDecision,
  type PiBrainFailoverBasis,
  type PiBrainHome,
  type PiBrainHost,
  type PiBrainMover,
  type PiBrainRecord,
} from "@stella/contracts/turn-plane/pi-brain";
import { guardedModelFetch } from "../guarded-model-fetch.js";
import {
  AGENT_MESSAGE_FRAMED_MAX_CHARS,
  type AgentMessagingCaller,
  moveAgentThread,
  stopAgentThread,
  readAgentDirectory,
  sendAgentMessage,
} from "../agent-messaging.js";
import {
  type LocalOwnerModelGrantExpectation,
  releaseOwnerModelGrantAfterBody,
  renewingOwnerModelGrant,
} from "../local-owner-model-grants.js";
import type { AgentActivityEntry } from "@stella/contracts/conversation-agent-activity";
import {
  OWNER_EVENT_VERSION,
  type OwnerEvent,
} from "@stella/contracts/turn-plane/owner-events";
import { CLOUD_HISTORY_TOKEN_BUDGET } from "@stella/executor-cloud/prune-history";
import {
  type JournalCheckpoint,
  type JournalCheckpointFirstKept,
  parseJournalCheckpoint,
} from "@stella/contracts/journal-checkpoint";
import { isStandInSummary, standInSummary } from "@stella/contracts/erased-summary";
import type { JournalStart } from "@stella/agent/stella/journal-sync";
import {
  cancelDeviceAgent,
  continueDeviceAgent,
  type DeviceAgentCaller,
  spawnDeviceAgent,
} from "../device-agent-tools.js";
import {
  agentLifecycleReport,
  dispatchCloudAgentTurn,
  isCloudAgentControlActive,
  runsAsPiAgent,
  toolScopedId,
  type CloudAgentAttemptProbe,
  type CloudAgentAttemptState,
  type CloudAgentControlReceipt,
  type PiHarnessAgentControl,
  type PiHarnessAgentControlResult,
  type PiThreadStop,
  type PiThreadStopResult,
  type PiThreadStart,
  type PiThreadSteer,
  type PiThreadSteerResult,
} from "../cloud-agent-dispatch.js";
import type { CloudCodeSourceAgentTool } from "../cloud-code-tool.js";
import type { CloudBrowserClient } from "../cloud-browser.js";
import { createCloudWebTool } from "../cloud-web-tool.js";
import { ownerMemoryWorld, readTaskMemory } from "../world-memory.js";
import { createCloudScheduleTools } from "../cloud-schedule-tools.js";
import { unwrapRpc } from "../owner-store/errors.js";
import { sha256Hex } from "../hash.js";
import { WORKER_CODE_DESCRIPTION } from "@stella/contracts/worker-code-mode";
import { CODE_TOOL_PARAMETERS, CODE_TOOL_REPLAY } from "@stella/runtime/kernel/tools/defs/code-def.js";

import {
  ASK_USER_TOOL_DESCRIPTION,
  ASK_USER_TOOL_LABEL,
  ASK_USER_TOOL_NAME,
  ASK_USER_TOOL_PARAMETERS,
} from "@stella/runtime/kernel/tools/defs/ask-user-def.js";
import { REQUEST_SECURE_INPUT_CLOUD_DESCRIPTION, REQUEST_SECURE_INPUT_PARAMETERS } from "@stella/runtime/kernel/tools/defs/secure-input-def.js";
import { REQUEST_SECURE_INPUT_TOOL } from "@stella/contracts/stella-first";

const PI_WORKER_CODE_DESCRIPTION = `${WORKER_CODE_DESCRIPTION} In Stella's cloud there is no \`sky\` (computer use).`;

/**
 * A task's cards for the user. They are its agent's tools so Stella sees each one first (packages/agent stella-first),
 * offered only through its `code`, and run in the task's code keeper (PiConversationRuntime #workerCard).
 */
const workerCard = (tool: Pick<CloudCodeSourceAgentTool, "name" | "label" | "description"> & { parameters: unknown }): CloudCodeSourceAgentTool => ({
  ...tool,
  parameters: tool.parameters as CloudCodeSourceAgentTool["parameters"],
  replay: "unsafe",
  demoted: {},
  execute: async () => {
    throw new Error(`${tool.name} runs in this task's workspace.`);
  },
});

const workerCardTools: readonly CloudCodeSourceAgentTool[] = [
  workerCard({ name: ASK_USER_TOOL_NAME, label: ASK_USER_TOOL_LABEL, description: ASK_USER_TOOL_DESCRIPTION, parameters: ASK_USER_TOOL_PARAMETERS }),
  workerCard({
    name: REQUEST_SECURE_INPUT_TOOL,
    label: "Ask for information securely",
    description: REQUEST_SECURE_INPUT_CLOUD_DESCRIPTION,
    parameters: REQUEST_SECURE_INPUT_PARAMETERS,
  }),
];
import { sleepWithAbort } from "@stella/runtime/kernel/tools/effect-runtime.js";
import { utf8Length } from "../conversation-types.js";
import { localTurnId as makeLocalTurnId } from "../local-turn-protocol.js";
import type {
  OwnerFencedTurn,
  PiThreadOutcome,
  PiThreadRecord,
  BrainHandoff,
  AgentsView,
  ChatTurnRequest,
  LocalTurnLease,
} from "./types.js";
import { recordCutOff } from "./cut-off-asks.js";
import {
  BROWSER_HANDOFF_POLL_MS,
  BROWSER_HANDOFF_GRACE_MS,
  AGENT_RUNTIME_KEY,
  PI_DEVICE_AGENT_PREFIX,
  piThreadKey,
  PI_LIVE_KEY,
  PI_WAKE_RECHECK_EVERY_MS,
  PI_WAKE_RECHECK_FOR_MS,
  PI_WAKE_RECHECK_KEY,
  PI_BRAIN_CLEARED_EPOCH_KEY,
  PI_BRAIN_KEY,
  LOCAL_TURN_LEASE_KEY,
  JOURNAL_CHECKPOINT_KEY,
  BRAIN_HANDOFF_KEY,
  AGENT_RECONCILE_INTERVAL_MS,
  AGENTS_REFRESH_MIN_MS,
  AGENTS_VIEW_KEY,
  AGENTS_UNOWNED_SETTLED_KEY,
  AGENT_OWNER_RECORD_LAG_MS,
  PI_HEARTBEAT_MS,
} from "./constants.js";
import {
  OwnerPurgeFenceError,
  piReportOutcome,
  cloudExecutionContext,
  piModelSpec,
  errorMessage,
  log,
  PiBrainPlacementRefused,
} from "./support.js";
import { errorFields } from "../error-fields.js";
import {
  isSlackConversationId,
  SLACK_CONNECTOR_SOURCE,
} from "../slack/workspace.js";
import { crewScopeForConversation } from "../slack/scope.js";
import { OrchestratorCloudAgents } from "./cloud-agents.js";
import { resolveCloudSpawnExecution } from "../cloud-spawn-model.js";
import { deliverOwnerEvents } from "../owner-events.js";
import { runTaskHelperTool, type TaskHelperToolRequest, type TaskHelperToolResult } from "./task-helpers.js";
import type { SpareTrigger } from "../owner-gate/types.js";
import type { InstanceSize } from "../instance-size.js";


const WAKE_SCHEDULE_LIST_MS = 15_000;

export const fallbackHost = (device: DeviceDestination): Extract<PiBrainHost, { host: "device" }> => {
  const label = device.label?.trim();
  return { host: "device", deviceId: device.deviceId, ...(label ? { label } : {}) };
};

export const piBrainPlacementKey = (clientMsgId: string): string => `pi-brain:${clientMsgId}`.slice(0, 128);

const PI_HANDOFF_PREFIX = "pi-handoff:";
const PI_HANDOFF_BATCH = 4;

export abstract class OrchestratorPi extends OrchestratorCloudAgents {
  protected abstract claudeCodeTransport(): import("./claude-code-transport.js").CloudClaudeCodeTransport;

  protected readonly scheduledAgentThreads = new Map<string, number>();

  protected noteScheduledAgentThread(threadId: string): void {
    const now = Date.now();
    for (const [id, at] of this.scheduledAgentThreads) if (now - at > 60 * 60_000) this.scheduledAgentThreads.delete(id);
    this.scheduledAgentThreads.set(threadId, now);
  }

  private afterTaskStarted(ownerId: string, threadId: string): void {
    if (!this.scheduledAgentThreads.has(threadId)) this.prepareAgentSpareFor(ownerId, "task");
  }

  protected prepareAgentSpareFor(ownerId: string, trigger: SpareTrigger): void {
    const startedAt = performance.now();
    this.ctx.waitUntil(
      this.ownerGate(ownerId)
        .warmSpare({ purpose: "pi", trigger })
        .then(
          (result) => ({ eligible: result.eligible }),
          (error: unknown) => ({ error: error instanceof Error ? error.message : String(error) }),
        )
        .then((result) => {
          log("info", "orchestrator_agent_spare_requested", {
            trigger,
            ok: "eligible" in result,
            ...result,
            elapsedMs: Math.round(performance.now() - startedAt),
          });
        }),
    );
  }

  protected async claimPiAgentSpare(
    owner: import("../pi-agent-compute.js").PiComputeOwner,
    threadId: string,
    ask: { holder: string; size: InstanceSize; attempt: number },
  ): Promise<{ sandboxId: string; slotAcquired?: boolean } | null> {
    const claimed = await this.ownerGate(owner.ownerId)
      .claimSpare({
        purpose: "pi",
        conversationId: owner.conversationId,
        size: ask.size,
        attempt: ask.attempt,
        refill: !this.scheduledAgentThreads.has(threadId),
        holder: ask.holder,
      })
      .catch(() => null);
    if (!claimed) return null;
    log("info", "agent_spare_claimed", {
      conversationId: owner.conversationId,
      threadId,
      sandbox: claimed.sandboxId.slice(0, 16),
      orchestrator: "pi",
      ...(claimed.slotAcquired ? { slotAcquired: true } : {}),
    });
    return {
      sandboxId: claimed.sandboxId,
      ...(claimed.slotAcquired ? { slotAcquired: true } : {}),
    };
  }

  protected async acquireOwnerModelGrant(
    expected: LocalOwnerModelGrantExpectation,
  ) {
    const freezeEpoch = this.localOwnerModelGrants.freezeEpoch(expected);
    const issued = await this.depthRecovery.run("grant", () => retryAfterDeploy(() => this.ownerGate(expected.ownerId).acquireModelGrant({
      ownerId: expected.ownerId,
      ownerGeneration: expected.ownerGeneration,
      conversationId: expected.conversationId,
      readerId: this.isolateId,
      turnId: expected.turnId,
      leaseId: expected.leaseId,
      fenceGeneration: expected.fenceGeneration,
      policy: expected.memoryPolicy,
    })));
    const grant = this.localOwnerModelGrants.validAfter(
      issued,
      expected,
      freezeEpoch,
    );
    if (!grant) throw new OwnerPurgeFenceError();
    return { grant, expected };
  }

  /**
   * A grant for a run whose fence lease may have run out since its last request (or whose receipt outlived its lease
   * through a restart). Then the run registers again under the fence generation it started with, so a purge begun or
   * finished in between still refuses it.
   */
  protected async renewOwnerModelGrant(
    turn: OwnerFencedTurn,
    expected: LocalOwnerModelGrantExpectation,
  ) {
    try {
      return await this.acquireOwnerModelGrant(expected);
    } catch (error) {
      if (!errorMessage(error).includes("OWNER_FENCE_CHANGED")) throw error;
    }
    const fenceGeneration = expected.fenceGeneration;
    if (!(await this.unregisterOwnerTurn(turn))) throw new OwnerPurgeFenceError();
    delete turn.ownerPurgeLeaseId;
    turn.ownerPurgeGeneration = fenceGeneration;
    if ((await this.registerOwnerTurn(turn)) !== fenceGeneration || !turn.ownerPurgeLeaseId) {
      throw new OwnerPurgeFenceError();
    }
    log("info", "owner_fence_lease_registered_again", {
      turnId: turn.turnId,
      conversationId: expected.conversationId,
    });
    return await this.acquireOwnerModelGrant({ ...expected, leaseId: turn.ownerPurgeLeaseId });
  }

  protected async piAgentGuard(
    authority: import("../pi-runtime.js").PiAuthority,
    turnId: string,
  ): Promise<import("../pi-runtime.js").PiAgentGuard> {
    const fenced: OwnerFencedTurn = {
      ownerId: authority.ownerId,
      ownerGeneration: authority.ownerGeneration,
      turnId,
    };
    const fenceGeneration = await this.registerOwnerTurn(fenced).catch(async (error: unknown) => {
      await this.unregisterOwnerTurn(fenced).catch(() => undefined);
      throw error;
    });
    const leaseId = fenced.ownerPurgeLeaseId;
    try {
      if (!leaseId) throw new OwnerPurgeFenceError();
      const { memory } = await this.depthRecovery.run("home", () => retryAfterDeploy(() =>
        this.ownerGate(authority.ownerId).homeContext(authority.ownerGeneration, fenceGeneration),
      ));
      const expected: LocalOwnerModelGrantExpectation = {
        ownerId: authority.ownerId,
        ownerGeneration: authority.ownerGeneration,
        conversationId: authority.conversationId,
        turnId,
        leaseId,
        fenceGeneration,
        memoryPolicy: memory.preference,
      };
      let released = false;
      const currentGrant = renewingOwnerModelGrant({
        initial: this.acquireOwnerModelGrant(expected),
        grants: this.localOwnerModelGrants,
        renew: async () => {
          if (released || this.purged()) throw new OwnerPurgeFenceError();
          // Register again may have moved the run to another lease.
          return await this.renewOwnerModelGrant(fenced, {
            ...expected,
            leaseId: fenced.ownerPurgeLeaseId ?? leaseId,
          });
        },
      });
      const gateway = this.env.MODEL_GATEWAY;
      if (!gateway) throw new Error("Model gateway is not configured.");
      const release = async () => {
        if (released) return;
        released = true;
        await this.unregisterOwnerTurn(fenced);
      };
      let requests = 0;
      let retired = false;
      const answered = () => {
        requests -= 1;
        if (retired && requests === 0) this.ctx.waitUntil(release().catch(() => undefined));
      };
      return {
        memoryEnabled: memory.preference.memoryEnabled,
        fetch: async (request) => {
          requests += 1;
          let active: ReturnType<typeof this.localOwnerModelGrants.begin>;
          try {
            const current = await currentGrant();
            active = this.localOwnerModelGrants.begin(current.grant, current.expected, request.signal);
          } catch (error) {
            answered();
            throw error;
          }
          try {
            const response = await guardedModelFetch({
              request: new Request(request, { signal: active.requestSignal }),
              fetch: (value) => this.depthRecovery.start(() => {
                // A permit or long upload can outlive the grant. Recheck at
                // the physical send, after waiting for the alarm.
                if (this.purged()) throw new OwnerPurgeFenceError();
                active.assertValid();
                return gateway.fetch(value);
              }, value.signal),
              mode: "authorize-before-fetch",
              authorize: async () => {
                if (this.purged()) throw new OwnerPurgeFenceError();
                active.assertValid();
              },
            });
            // A ready reply can otherwise release a permit, load the next
            // transcript and send it before another helper's alarm can run.
            // Yield once to other events, never wait for the alarm itself.
            if (this.depthRecovery.waiting) await scheduler.wait(1).catch(() => undefined);
            return releaseOwnerModelGrantAfterBody(response, () => {
              active.release();
              answered();
            });
          } catch (error) {
            active.release();
            answered();
            throw error;
          }
        },
        release,
        retire: async () => {
          retired = true;
          if (requests === 0) await release();
        },
      };
    } catch (error) {
      await this.unregisterOwnerTurn(fenced).catch(() => undefined);
      throw error;
    }
  }

  protected piGatewayOrigin(): string {
    return this.env.MODEL_GATEWAY_URL?.trim() ?? "";
  }

  protected async attachPiClients(): Promise<{
    snapshot: unknown;
    hasOlder: boolean;
  }> {
    const attaching = this.piClientsAttaching;
    this.piClientsAttaching = true;
    try {
      const runtime = await this.openPiRuntime(this.piGatewayOrigin());
      const { contextFor } = await import("../pi-runtime.js");
      return await runtime.watchForClients(
        (events) => this.hub.broadcastPi(events),
        contextFor(),
      );
    } finally {
      this.piClientsAttaching = attaching;
    }
  }

  protected async openPiRuntime(
    gatewayOrigin: string,
  ): Promise<import("../pi-runtime.js").PiConversationRuntime> {
    const slack = isSlackConversationId(this.conversationId());
    // Before the store opens: a conversation whose messages were erased drops the summaries that may repeat them.
    if (!this.piRuntime) await this.erasedSpan();
    this.piRuntime ??= import("../pi-runtime.js").then(
      ({ PiConversationRuntime }) =>
        new PiConversationRuntime({
          depthRecovery: this.depthRecovery,
          storage: this.ctx.storage,
          bridgeScope: this.ctx.id.toString(),
          env: this.env,
          gatewayOrigin,
          images: this.images,
          journalStart: () => this.journalStart(),
          userWaiting: () =>
            this.currentPiRun?.makesRoom === true &&
            this.waitingUserTurns.size > 0,
          userCut: async () => {
            const turn = await this.ctx.storage.get<ChatTurnRequest>("turn");
            if (turn) await recordCutOff(this.ctx.storage, turn);
          },
          userArriving: () =>
            this.currentPiRun?.makesRoom === true ? this.arrivingUserChats : undefined,
          simulateSafeguardBlocks:
            (this.env as { STELLA_TEST_ACCOUNTS?: string })
              .STELLA_TEST_ACCOUNTS === "1",
          sessionHistory: async (conversationId, query) => {
            const ownerId = this.journal.ownerId();
            if (!ownerId) throw new Error("history is unavailable in this session.");
            const request = { ...query, forModel: true };
            if (conversationId === this.conversationId()) return await this.runHistoryOp(request);
            return await releasingStub(this.env.ORCHESTRATOR_SESSIONS.getByName(conversationId)).queryHistory(ownerId, request);
          },
          archivedEntries: {
            read: (piConversationId, options) =>
              this.archive.readPiEntries(piConversationId, options),
            has: (piConversationId, beforeId) =>
              this.archive.hasArchivedPiEntries(piConversationId, beforeId),
          },
          erasedSummary: {
            claim: (through) => this.claimSummaryRebuild(through),
            earlier: async (kept, maxChars) =>
              (await this.messagesBefore(kept, maxChars)) as import("@earendil-works/pi-ai").Message[],
            rebuilt: async () => log("info", "erased_summary_rebuilt", { conversationId: this.conversationId() }),
          },
          erased: async () => (await this.erasedSpan()) !== null,
          waitUntil: (work) => this.ctx.waitUntil(work),
          report: (error) => log("error", "pi_runtime_report", errorFields(error)),
          log: (event, fields) => log("info", event, fields),
          deliverNote: (note, authority) =>
            this.deliverPiAgentNote(note, authority),
          deliverThreadReport: (report) => this.deliverPiThreadReport(report),
          threadAttemptSettled: async (threadId, attemptGeneration) => {
            const record = await this.ctx.storage.get<PiThreadRecord>(piThreadKey(threadId));
            return record !== undefined && attemptGeneration <= record.settledThrough;
          },
          noteLedgerReport: (report, turnId, agent) => {
            if (!agent.running) {
              this.publishPiAgentTerminal(
                report.threadId,
                agent,
                piReportOutcome(report),
              );
            }
            if (agent.files?.length) {
              this.publishTurnFilesCard(
                turnId,
                `pi-files:${report.requestId}`,
                agent.files,
              );
            }
          },
          claimAgentSpare: (owner, threadId, ask) => this.claimPiAgentSpare(owner, threadId, ask),
          afterContainerSlotAcquired: (owner, threadId) => this.afterTaskStarted(owner.ownerId, threadId),
          agentStarted: (event) =>
            this.publishAgentLifecycleCard(event.turnId, Date.now(), {
              type: "agent-lifecycle",
              eventId: `pi-agent:${event.threadId}:${event.attempt}:started`,
              event: {
                type: "agent-started",
                payload: {
                  agentId: event.threadId,
                  attemptGeneration: event.attempt,
                  description: event.description,
                  agentType: "general",
                  ...(event.attempt > 1 ? { isFollowUp: true } : {}),
                },
              },
            }),
          agentStellaModel: (model, authority) =>
            piModelSpec("general", { engine: "stella", provider: "stella", model, reasoningEffort: authority.execution.reasoningEffort }, authority.audience),
          wakeSources: async (threadId, authority) => {
            const listed = (await Effect.runPromise(
              Effect.tryPromise({
                try: () => this.piOwnerCaller(authority).ownerInternal("schedules.tool", { action: "list" }),
                catch: (error) => error,
              }).pipe(
                Effect.timeoutOrElse({
                  duration: WAKE_SCHEDULE_LIST_MS,
                  orElse: () => Effect.fail(new Error("Schedules took too long to list.")),
                }),
              ),
            ).catch(async (error: unknown) => {
              log("info", "pi_wake_schedules_unlisted", { threadId, message: errorMessage(error) });
              await this.noteWakeRecheck(threadId).catch(() => undefined);
              return undefined;
            })) as {
              schedules?: Array<{ targetThreadId?: string; status?: string; description?: string; prompt?: string; nextRunAt?: number }>;
            } | null | undefined;
            const cards = await this.piOwnerCaller(authority)
              .ownerInternal("userAsks.taskOpen", { threadId })
              .then(
                (open) => ((open as { asks?: Array<{ state: string; title: string }> } | null)?.asks ?? []).map((card) => `the user's answer to your card "${card.title.replace(/\s+/g, " ").trim().slice(0, 80)}"`),
                () => [] as string[],
              );
            if (listed === undefined) return [UNLISTED_SCHEDULES_WAKER, ...cards];
            return [...cards, ...(listed?.schedules ?? [])
              .filter((row) => row.targetThreadId === threadId && row.status === "active")
              .map((row) => {
                const name = (row.description || row.prompt || "a check").replace(/\s+/g, " ").trim().slice(0, 80);
                return `the schedule "${name}"${row.nextRunAt ? ` (next ${new Date(row.nextRunAt).toISOString()})` : ""}`;
              })];
          },
          agentWaiting: (event) =>
            this.publishAgentLifecycleCard(event.turnId, Date.now(), {
              type: "agent-lifecycle",
              eventId: `pi-agent:${event.threadId}:${event.attempt}:waiting`,
              event: {
                type: "agent-progress",
                payload: { agentId: event.threadId, attemptGeneration: event.attempt, statusText: `Waiting for ${event.waitingFor}` },
              },
            }),
          agentStopped: (event) =>
            this.publishPiAgentTerminal(
              event.threadId,
              event,
              { kind: "canceled", body: AGENT_STOPPED_REASON },
              event.turnId,
            ),
          agentsChanged: () => this.refreshAgentsSoon(),
          agentLedger: (event) => {
            void this.recordPiAgentRun(event).catch((error: unknown) => {
              log("error", "pi_agent_record_failed", {
                threadId: event.threadId,
                message: errorMessage(error),
              });
            });
          },
          agentIdle: (event) => {
            const now = Date.now();
            void this.deferOwnerEvents([
              {
                v: OWNER_EVENT_VERSION,
                key: `pi-idle:${event.threadId}:${now}`,
                ownerId: event.authority.ownerId,
                ownerGeneration: event.authority.ownerGeneration,
                emittedAt: now,
                kind: "thread.idle",
                threadId: event.threadId,
                idle: event.idle,
                ...(event.waitingFor !== undefined ? { waitingFor: event.waitingFor } : {}),
                ...(event.wakers ? { wakers: event.wakers } : {}),
                at: now,
              },
            ]).catch((error: unknown) => {
              log("error", "pi_agent_idle_failed", { threadId: event.threadId, message: errorMessage(error) });
            });
          },
          agentTools: (authority, delivery) => this.createPiAgentTools(authority, delivery),
          ...(slack
            ? {}
            : {
                browserHandoff: (
                  handoff: Parameters<OrchestratorPi["awaitPiBrowserHandoff"]>[0],
                  signal: AbortSignal | undefined,
                ) => this.awaitPiBrowserHandoff(handoff, signal),
                deviceAgents: this.piDeviceAgents(),
                threadAgents: this.piThreadAgents(),
              }),
          claudeCode: this.claudeCodeTransport(),
          agentGuard: (authority, turnId) =>
            this.piAgentGuard(authority, turnId),
          ...(slack
            ? {}
            : {
                taskMemory: async (authority: { ownerId: string }) =>
                  this.worldMemoryKnownEmpty
                    ? null
                    : await this.depthRecovery.run("task-memory", async () =>
                        await readTaskMemory(await ownerMemoryWorld(this.env.WORLDS, authority.ownerId)),
                      ),
              }),
          moveBrain: slack ? undefined : async (authority, host, brief, model) => {
            const handoff: BrainHandoff = {
              turnId: this.current?.turnId ?? "",
              ownerId: authority.ownerId,
              ownerGeneration: authority.ownerGeneration,
              deviceId: host.deviceId,
              clientMsgId: `handoff-${crypto.randomUUID()}`,
              prompt: piBrainHandoffPrompt("the cloud", brief),
              ...(model ? { model } : {}),
            };
            await this.piOwnerCaller(authority).ownerInternal("devices.setBrainHome", { deviceId: host.deviceId });
            if (this.current) {
              await this.putTurnState({ [BRAIN_HANDOFF_KEY]: handoff });
              await this.setPiBrain(host, "stella", { host: "cloud" });
              return;
            }
            await this.setPiBrain(host, "stella", { host: "cloud" });
            await this.placeOnPiBrain({ ...handoff, handoff: true });
          },
          agentDirectory: {
            list: async (authority, threadIds) =>
              await readAgentDirectory(
                this.piOwnerCaller(authority),
                authority.conversationId,
                threadIds,
              ),
            message: async (authority, args) =>
              await sendAgentMessage(this.piOwnerCaller(authority), {
                ...args,
                conversationId: authority.conversationId,
              }),
            stop: async (authority, args) =>
              await stopAgentThread(this.piOwnerCaller(authority), {
                ...args,
                conversationId: authority.conversationId,
              }),
            move: async (authority, args) =>
              await moveAgentThread(this.piOwnerCaller(authority), {
                ...args,
                conversationId: authority.conversationId,
                execution: authority.execution,
              }),
          },
          heartbeat: () => {
            void (async () => {
              await this.ctx.storage.put(PI_LIVE_KEY, true);
              await this.armAlarmNoLaterThan(Date.now() + PI_HEARTBEAT_MS);
            })().catch(() => undefined);
          },
        }),
    );
    const runtime = await this.piRuntime;
    await runtime.open();
    if (!this.agentsView) {
      this.agentsView = { pi: [], owner: [] };
      this.refreshAgentsSoon();
    }
    if (
      !runtime.watchingForClients &&
      !this.piClientsAttaching &&
      this.hub.piSocketCount() > 0
    ) {
      this.piClientsAttaching = true;
      void import("../pi-runtime.js")
        .then(async ({ contextFor }) => {
          const view = await runtime.watchForClients(
            (events) => this.hub.broadcastPi(events),
            contextFor(),
          );
          this.hub.broadcastPi([view.snapshot]);
        })
        .catch((error: unknown) => {
          log("error", "pi_clients_attach_failed", {
            message: errorMessage(error),
          });
        })
        .finally(() => {
          this.piClientsAttaching = false;
        });
    }
    return runtime;
  }

  protected piOwnerCaller(
    authority: import("../pi-runtime.js").PiAuthority,
  ): AgentMessagingCaller {
    return {
      ownerGeneration: authority.ownerGeneration,
      ownerInternal: async (name, args) =>
        unwrapRpc(
          await this.ownerGate(authority.ownerId).ownerInternal({
            name,
            args,
            ownerGeneration: authority.ownerGeneration,
          }),
        ),
    };
  }

  protected piDeviceAgents(): import("../pi-runtime.js").PiDeviceAgents {
    type Authority = import("../pi-runtime.js").PiAuthority;
    const caller = (
      authority: Authority,
      parentTurnId: string,
    ): DeviceAgentCaller => ({
      ownerInternal: async (name, args) =>
        unwrapRpc(
          await this.ownerGate(authority.ownerId).ownerInternal({
            name,
            args,
            ownerGeneration: authority.ownerGeneration,
          }),
        ),
      ownerGeneration: authority.ownerGeneration,
      conversationId: authority.conversationId,
      parentTurnId,
    });
    const receiptKey = (threadId: string) =>
      `${PI_DEVICE_AGENT_PREFIX}${threadId}`;
    const receipt = async (
      threadId: string,
    ): Promise<CloudAgentControlReceipt> => {
      const prior = await this.ctx.storage.get<CloudAgentControlReceipt>(
        receiptKey(threadId),
      );
      if (!prior) throw new Error(`No agent ${threadId} here.`);
      return prior;
    };
    const requestId = (authority: Authority, key: string) =>
      `pi:${authority.conversationId}:${key}`.slice(0, 128);
    return {
      start: async (args, authority, parentTurnId) => {
        const started = await spawnDeviceAgent(
          {
            ...caller(authority, parentTurnId),
            ...(args.parentThreadId ? { parentThreadId: args.parentThreadId } : {}),
          },
          {
            clientMsgId: requestId(authority, args.key),
            targetDeviceId: args.deviceId,
            description: args.description,
            prompt: args.prompt,
            ...(args.model ? { model: args.model } : {}),
          },
        );
        await this.ctx.storage.put(receiptKey(started.threadId), started);
        return { threadId: started.threadId, ...(started.waitingForDevice ? { waiting: true } : {}) };
      },
      message: async (args, authority, parentTurnId) => {
        const { receipt: next, delivery } = await continueDeviceAgent(
          caller(authority, parentTurnId),
          await receipt(args.threadId),
          {
            controlRequestId: requestId(authority, args.key),
            message: args.message,
          },
        );
        await this.ctx.storage.put(receiptKey(args.threadId), next);
        return delivery;
      },
      stop: async (args, authority, parentTurnId) => {
        const next = await cancelDeviceAgent(
          caller(authority, parentTurnId),
          await receipt(args.threadId),
          requestId(authority, args.key),
        );
        await this.ctx.storage.put(receiptKey(args.threadId), next);
      },
    };
  }

  protected piThreadAgents(): import("../pi-runtime.js").PiThreadAgents {
    type Authority = import("../pi-runtime.js").PiAuthority;
    const executionOf = (model: string, authority: Authority) =>
      resolveCloudSpawnExecution(model, authority.execution);
    const scopedId = (
      authority: Authority,
      parentTurnId: string,
      purpose: "thread" | "turn" | "message",
      key: string,
    ) =>
      toolScopedId({
        ownerGeneration: authority.ownerGeneration,
        parentTurnId: `pi:${authority.conversationId}`,
        purpose,
        toolCallId: `${purpose === "thread" ? "" : parentTurnId}:${key}`,
      });
    const dispatch = async (
      authority: Authority,
      parentTurnId: string,
      attempt: Parameters<typeof dispatchCloudAgentTurn>[0]["attempt"],
    ) => {
      this.worldMemoryKnownEmpty = false;
      return await this.rememberCloudAgentControlReceipt(
        await dispatchCloudAgentTurn({
          dependencies: {
            env: this.env,
            admitAgentStart: async (input) =>
              await this.ownerGate(authority.ownerId).admitAgentStart(input),
            ownerGateAdmit: async (input) =>
              await this.ownerGateAdmit(input.ownerId, {
                ...(input.piPreflight ? { piPreflight: true } : {}),
                lane: "agent",
                turnId: input.turnId,
                conversationId: input.conversationId,
                expectedGeneration: input.expectedGeneration,
              }),
            releaseOwnerGate: async (input) => await this.releaseOwnerGate(input),
            deliverOwnerEvents: async (events) =>
              await this.deferOwnerEvents([...events]),
            startPiThread: async (input) => await this.startPiThread(input, input.attempt.attemptGeneration === 1 ? "enqueue" : "direct"),
          },
          caller: {
            ownerId: authority.ownerId,
            ownerGeneration: authority.ownerGeneration,
            conversationId: authority.conversationId,
            parentTurnId,
            agentDepth: 0,
          },
          attempt,
        }),
      );
    };
    const hostedPiThread = async (threadId: string, authority: Authority): Promise<PiThreadRecord | null> => {
      const record = await this.ctx.storage.get<PiThreadRecord>(piThreadKey(threadId));
      if (!record || record.ownerId !== authority.ownerId || record.ownerGeneration !== authority.ownerGeneration) {
        return null;
      }
      if (record.execution) return runsAsPiAgent(record.execution) ? record : null;
      return record.settledThrough > 0 || record.attempts.some((entry) => entry.handedOff) ? record : null;
    };
    return {
      check: (model, authority) => {
        executionOf(model, authority);
      },
      start: async (args, authority, parentTurnId) => {
        const spawnThreadKey = `piSpawnThread:${parentTurnId}:${args.key}`;
        const storedThreadId = args.threadId
          ? undefined
          : await this.ctx.storage.get<string>(spawnThreadKey);
        const threadId =
          args.threadId ??
          storedThreadId ??
          (await scopedId(authority, parentTurnId, "thread", args.key));
        const turnId = await scopedId(authority, parentTurnId, "turn", args.key);
        const allowSpareThreadId = !args.threadId && !storedThreadId;
        const control = await dispatch(authority, parentTurnId, {
          threadId,
          attemptGeneration: 1,
          turnId,
          clientMsgId: turnId,
          description: args.description,
          prompt: args.prompt,
          execution: executionOf(args.model, authority),
          ...(args.workspace ? { workspace: args.workspace } : {}),
          ...(allowSpareThreadId
            ? {
                allowSpareThreadId: true,
                onThreadIdSelected: async (selectedThreadId) => {
                  await this.ctx.storage.put(spawnThreadKey, selectedThreadId);
                },
              }
            : {}),
        });
        if (this.#handoffsPending) {
          // The caller commits its own receipt when this returns. Avoid a
          // chain of back-to-back commits starving an arriving user turn.
          if (++this.#receipts % PI_HANDOFF_BATCH === 0) {
            this.#receiptTick = this.#receiptTick.then(() => scheduler.wait(15)).catch(() => undefined);
          }
          await this.#receiptTick;
        }
        return { threadId: control.threadId };
      },
      message: async (args, authority, parentTurnId) => {
        const prior = await this.requireCloudAgentControlReceipt(args.threadId, "any");
        const messageId = await scopedId(authority, parentTurnId, "message", args.key);
        const hosted = await hostedPiThread(prior.threadId, authority);
        if (!hosted) {
          await this.piOwnerCaller(authority).ownerInternal("agentThreads.chatMessage", {
            ownerGeneration: authority.ownerGeneration,
            conversationId: authority.conversationId,
            messageId,
            threadId: prior.threadId,
            text: args.message,
          });
          return;
        }
        if (isCloudAgentControlActive(prior.status)) {
          const steered = await this.steerPiThread({
            ownerId: authority.ownerId,
            ownerGeneration: authority.ownerGeneration,
            threadId: prior.threadId,
            messageId,
            text: args.message,
          });
          if (steered.accepted) {
            await this.rememberCloudAgentControlReceipt({
              ...prior,
              turnId: steered.turnId,
              status: "running",
              threadUpdatedAt: Math.max(Date.now(), prior.threadUpdatedAt + 1),
            });
            return;
          }
        }
        const execution = prior.execution ?? hosted.execution;
        if (!execution) {
          throw new Error(`${prior.threadId} can't be continued yet: its model isn't known here. Try again shortly.`);
        }
        const turnId = await scopedId(authority, parentTurnId, "turn", args.key);
        await dispatch(authority, parentTurnId, {
          threadId: prior.threadId,
          attemptGeneration: prior.attemptGeneration + 1,
          turnId,
          clientMsgId: turnId,
          description: prior.description ?? hosted.description,
          prompt: args.message,
          execution,
        });
      },
      stop: async (args, authority, parentTurnId) => {
        const control = await this.requireCloudAgentControlReceipt(args.threadId, "any");
        const controlRequestId = `pi-stop:${(await scopedId(authority, parentTurnId, "message", args.key)).replaceAll("-", "")}`;
        if (await hostedPiThread(control.threadId, authority)) {
          if (!isCloudAgentControlActive(control.status) || !control.turnId) return;
          const { result, stop } = await this.stopPiThreadHere({
            ownerId: authority.ownerId,
            ownerGeneration: authority.ownerGeneration,
            threadId: control.threadId,
            turnId: control.turnId,
            attemptGeneration: control.attemptGeneration,
          });
          if (result === "stopped") {
            const where = "in Stella's cloud";
            const below = [
              ...(stop?.local ?? [])
                .filter((threadId) => threadId !== control.threadId)
                .map((threadId) => ({ threadId, outcome: "stopped" as const, where })),
              ...(stop?.elsewhere ?? []).flatMap((there) => [
                { threadId: there.threadId, outcome: there.outcome, where: there.where },
                ...(there.descendants ?? []),
              ]),
            ];
            return {
              threadId: control.threadId,
              outcome: "stopped",
              where,
              ...(below.length > 0 ? { descendants: below } : {}),
              ...(stop?.missed.length ? { missed: stop.missed } : {}),
            };
          }
          if (result !== "unknown") return;
        }
        return await stopAgentThread(this.piOwnerCaller(authority), {
          conversationId: authority.conversationId,
          threadId: control.threadId,
          controlRequestId,
        });
      },
    };
  }

  async taskHelperTool(input: TaskHelperToolRequest): Promise<TaskHelperToolResult> {
    if (this.purged()) return { ok: false, error: "This conversation was deleted." };
    const owner = this.journal.meta().owner_id;
    if (owner && owner !== input.ownerId) return { ok: false, error: "This conversation belongs to another account." };
    this.worldMemoryKnownEmpty = false;
    return await runTaskHelperTool(
      {
        storage: this.ctx.storage,
        owner: {
          ownerGeneration: input.ownerGeneration,
          ownerInternal: async (name, args) =>
            unwrapRpc(
              await this.ownerGate(input.ownerId).ownerInternal({ name, args, ownerGeneration: input.ownerGeneration }),
            ),
        },
        devices: async () =>
          await this.ownerGate(input.ownerId)
            .devices()
            .catch(() => undefined),
        sessionHistory: async (conversationId, query) => {
          const request = { ...query, forModel: true };
          if (conversationId === this.conversationId()) return await this.runHistoryOp(request);
          return await releasingStub(this.env.ORCHESTRATOR_SESSIONS.getByName(conversationId)).queryHistory(input.ownerId, request);
        },
        dispatch: {
          env: this.env,
          admitAgentStart: async (admit) => await this.ownerGate(input.ownerId).admitAgentStart(admit),
          ownerGateAdmit: async (admit) =>
            await this.ownerGateAdmit(admit.ownerId, {
              ...(admit.piPreflight ? { piPreflight: true } : {}),
              lane: "agent",
              turnId: admit.turnId,
              conversationId: admit.conversationId,
              expectedGeneration: admit.expectedGeneration,
            }),
          releaseOwnerGate: async (release) => await this.releaseOwnerGate(release),
          deliverOwnerEvents: async (events) => {
            await deliverOwnerEvents(this.env, [...events]).catch(async () => await this.deferOwnerEvents([...events]));
          },
          startPiThread: async (start) => await this.startPiThread(start),
        },
        rememberReceipt: async (receipt) => await this.rememberCloudAgentControlReceipt(receipt),
      },
      input,
    );
  }

  protected async deliverPiAgentNote(
    note: import("@stella/agent/stella/agents").AgentNote,
    authority: import("../pi-runtime.js").PiAuthority,
  ): Promise<void> {
    unwrapRpc(
      await this.ownerGate(authority.ownerId).ownerInternal({
        name: "agentReports.note",
        args: {
          noteId: `note:${(await sha256Hex(`${authority.conversationId}:${note.requestId}`)).slice(0, 48)}`,
          conversationId: authority.conversationId,
          ownerGeneration: authority.ownerGeneration,
          fromThreadId: note.threadId,
          text: note.text.slice(0, AGENT_MESSAGE_FRAMED_MAX_CHARS),
        },
        ownerGeneration: authority.ownerGeneration,
      }),
    );
    log("info", "pi_agent_note_queued", {
      conversationId: authority.conversationId,
      threadId: note.threadId,
      requestId: note.requestId,
    });
  }

  protected async recordPiAgentRun(
    event: import("../pi-runtime.js").PiAgentLedgerEvent,
  ): Promise<void> {
    const { authority } = event;
    const now = Date.now();
    const base = (key: string) => ({
      v: OWNER_EVENT_VERSION,
      key,
      ownerId: authority.ownerId,
      ownerGeneration: authority.ownerGeneration,
      emittedAt: now,
    });
    const events: OwnerEvent[] = [
      {
        ...base(`pi:${event.threadId}:${event.attempt}`),
        kind: "thread.spawned",
        threadId: event.threadId,
        conversationId: authority.conversationId,
        parentTurnId: event.turnId,
        ...(event.parentThreadId ? { parentThreadId: event.parentThreadId } : {}),
        agentDepth: event.depth,
        attemptGeneration: event.attempt,
        description: event.description,
        prompt: "",
        execution: authority.execution,
        placement: "cloud",
        harness: "pi",
        ...(event.workspace ? { workspace: event.workspace } : {}),
        createdAt: now,
      },
    ];
    if (event.ended) {
      const { outcome, text } = event.ended;
      events.push({
        ...base(`pi:${event.threadId}:${event.attempt}:ended`),
        kind: "thread.completed",
        threadId: event.threadId,
        conversationId: authority.conversationId,
        turnId: event.turnId,
        attemptGeneration: event.attempt,
        status: outcome,
        ...(outcome === "completed" && event.ended.waitingFor
          ? { resultJson: waitingResultJson((text ?? "").slice(0, 30_000), event.ended.waitingFor, undefined, event.ended.wakers) }
          : outcome === "completed" && event.ended.finished
            ? { resultJson: finishedAgainResultJson() }
            : outcome === "completed" && text
              ? { resultJson: doneResultJson(text.slice(0, 30_000)) }
              : {}),
        ...(outcome === "failed"
          ? { errorMessage: (text || "The agent failed.").slice(0, 2_000) }
          : {}),
        ...(outcome === "canceled"
          ? { errorMessage: (text || AGENT_STOPPED_REASON).slice(0, 2_000) }
          : {}),
        completedAt: now,
      });
    }
    await this.deferOwnerEvents(events);
  }

  protected publishPiAgentTerminal(
    threadId: string,
    agent: import("../pi-runtime.js").PiAgentInfo,
    outcome: { kind: AgentAttemptOutcome; body: string },
    turnId = `pi-agent:${threadId}`,
  ): void {
    this.publishAgentLifecycleCard(
      turnId,
      Date.now(),
      this.piAgentTerminalCard(threadId, agent, outcome),
    );
  }

  protected piAgentTerminalCard(
    threadId: string,
    agent: import("../pi-runtime.js").PiAgentInfo,
    outcome: { kind: AgentAttemptOutcome; body: string },
  ): import("@stella/contracts/cloud-agent-lifecycle").CloudAgentLifecycleCard {
    const identity = { agentId: threadId, attemptGeneration: agent.attempt };
    return {
      type: "agent-lifecycle",
      eventId: `pi-agent:${threadId}:${agent.attempt}:${outcome.kind}`,
      event:
        outcome.kind === "completed"
          ? {
              type: "agent-completed",
              payload: { ...identity, result: outcome.body, status: "completed" },
            }
          : {
              type:
                outcome.kind === "failed" ? "agent-failed" : "agent-canceled",
              payload: {
                ...identity,
                ...(outcome.body ? { error: outcome.body } : {}),
                status: outcome.kind,
              },
            },
    };
  }

  #receiptTick: Promise<void> = Promise.resolve();
  #receipts = 0;
  readonly #openedAt = Date.now();
  #nextHandoff = 0;
  #pumpingHandoffs = false;
  #handoffsPending: boolean | undefined;
  readonly #starting = new Map<string, Promise<void>>();

  protected async restorePiHandoffs(): Promise<void> {
    if (!this.purged() && [...this.ctx.storage.kv.list({ prefix: PI_HANDOFF_PREFIX, limit: 1 })].length) {
      await this.armAlarmNoLaterThan(Date.now() + 1);
    }
  }

  // A spawn tool can be one of dozens in a parallel group. A user turn
  // cannot interrupt that group until all tools have returned. Acknowledge
  // a durable inbox, not the heavyweight startup, for initial Pi spawns.
  protected async drainPiHandoffs(): Promise<void> {
    if (this.#pumpingHandoffs || this.#handoffsPending === false || this.purged()) return;
    if (this.#nextHandoff > Date.now()) {
      await this.armAlarmNoLaterThan(this.#nextHandoff);
      return;
    }
    const page = [...this.ctx.storage.kv.list<PiThreadStart & { queuedAt?: number }>({
      prefix: PI_HANDOFF_PREFIX, limit: PI_HANDOFF_BATCH,
    })];
    if (!page.length) {
      this.#handoffsPending = false;
      return;
    }
    this.#pumpingHandoffs = true;
    try {
      await this.armAlarmNoLaterThan(Date.now() + 2_000);
      // A root tool might itself be waiting for this helper. Give an
      // arriving chat one short head start, never wait for it to run.
      // Charge time from durable enqueue, including restarts and changes
      // to the page. Older entries with no timestamp are already due.
      if (this.waitingUserTurns.size && page.every(([, item]) => Date.now() < (item.queuedAt ?? 0) + 500)) return;
      const results = await Promise.allSettled(page.map(([key]) => this.#handoff(key)));
      for (const result of results) {
        if (result.status === "rejected") log("error", "pi_handoff_deferred", { message: errorMessage(result.reason) });
      }
    } finally {
      this.#pumpingHandoffs = false;
      // A new reporter still needs owner admission, a grant and a model
      // slot after startup returns. Leave a gap for those and for chat.
      this.#nextHandoff = Date.now() + 850;
      if (!this.purged()) await this.armAlarmNoLaterThan(this.#nextHandoff);
    }
  }

  // A steer can bring its own thread to the front. Share a single start
  // with the alarm, including when the steer arrived during that start.
  async #handoff(key: string): Promise<void> {
    while (this.#starting.size >= PI_HANDOFF_BATCH && !this.#starting.has(key)) {
      await Promise.race(this.#starting.values()).catch(() => undefined);
    }
    const starting = this.#starting.get(key);
    if (starting) return await starting;
    if (this.purged()) return;
    const input = this.ctx.storage.kv.get<PiThreadStart>(key);
    if (!input) return;
    const task = this.#deliverHandoff(key, input).finally(() => this.#starting.delete(key));
    this.#starting.set(key, task);
    await task;
  }

  async #deliverHandoff(key: string, input: PiThreadStart & { queuedAt?: number }): Promise<void> {
    // A rollback can outlive liveness's grace period. The old worker
    // closes an unstarted dispatch visibly but cannot delete our inbox.
    // Never start an already settled or superseded attempt on upgrade.
    if ((input.queuedAt ?? 0) <= this.#openedAt) {
      const { threadId, attemptGeneration } = input.attempt;
      const [thread] = unwrapRpc(await this.ownerGate(input.ownerId).ownerInternal({
        name: "agentThreads.statuses",
        args: { ownerGeneration: input.ownerGeneration, threadIds: [threadId] },
        ownerGeneration: input.ownerGeneration,
      })) as Array<{ status: string; attemptGeneration: number }>;
      if (this.purged()) return;
      if (thread && (thread.attemptGeneration > attemptGeneration ||
        (thread.attemptGeneration === attemptGeneration && ["completed", "failed", "canceled"].includes(thread.status)))) {
        await this.updatePiThreadRecord(threadId, (record) => ({
          ...record,
          attempts: record.attempts.filter((entry) => entry.attemptGeneration > attemptGeneration),
          settledThrough: Math.max(record.settledThrough, attemptGeneration),
        }));
        this.ctx.storage.kv.delete(key);
        return;
      }
    }
    try {
      await this.startPiThread(input, "deliver");
    } catch (error) {
      if (this.purged()) return;
      const current = this.ctx.storage.kv.get<PiThreadRecord>(piThreadKey(input.attempt.threadId));
      if (!current || current.attempts.some((entry) =>
        entry.attemptGeneration === input.attempt.attemptGeneration && entry.handedOff
      )) throw error;
      await this.settlePiThreadAttempts(current, input.attempt.attemptGeneration, {
        status: "failed",
        errorMessage: errorMessage(error),
      });
    }
    if (!this.purged()) this.ctx.storage.kv.delete(key);
  }

  async startPiThread(input: PiThreadStart, mode: "direct" | "enqueue" | "deliver" = "direct"): Promise<void> {
    const { attempt } = input;
    if (this.purged()) throw new Error("This conversation was deleted.");
    const owner = this.journal.meta().owner_id;
    if (owner && owner !== input.ownerId) {
      throw new Error("This conversation belongs to another account.");
    }
    const now = Date.now();
    const started: OwnerEvent = {
      v: OWNER_EVENT_VERSION,
      key: attempt.turnId,
      ownerId: input.ownerId,
      ownerGeneration: input.ownerGeneration,
      emittedAt: now,
      kind: "turn.started",
      turnId: attempt.turnId,
      turnKind: "agent",
      conversationId: input.conversationId,
      sessionId: attempt.threadId,
      lane: "agent",
      source: "agent-thread",
      threadId: attempt.threadId,
      attemptGeneration: attempt.attemptGeneration,
      agentType: "general",
      execution: input.execution,
      prompt: input.prompt,
      createdAt: now,
    };
    const registered = await this.ctx.blockConcurrencyWhile(async () => {
      let record =
        (await this.ctx.storage.get<PiThreadRecord>(
          piThreadKey(attempt.threadId),
        )) ??
        ({
          ownerId: input.ownerId,
          ownerGeneration: input.ownerGeneration,
          threadId: attempt.threadId,
          description: attempt.description,
          execution: input.execution,
          ...(attempt.originDeviceId
            ? { originDeviceId: attempt.originDeviceId }
            : {}),
          attempts: [],
          settledThrough: 0,
        } satisfies PiThreadRecord);
      if (attempt.attemptGeneration <= record.settledThrough) return;
      let open = record.attempts.find(
        (entry) => entry.attemptGeneration === attempt.attemptGeneration,
      );
      if (!open) {
        open = {
          turnId: attempt.turnId,
          attemptGeneration: attempt.attemptGeneration,
        };
        record = { ...record, attempts: [...record.attempts, open] };
        if (mode === "enqueue") {
          // Commit the attempt, the durable startup and the owner dispatch
          // together. A restart reuses the same Pi submission key.
          await this.armAlarmNoLaterThan(Date.now() + 1);
          const debt = await this.queueOwnerEvents([started], {
            [piThreadKey(attempt.threadId)]: record,
            [PI_HANDOFF_PREFIX + attempt.turnId]: { ...input, queuedAt: now },
          });
          this.#handoffsPending = true;
          return debt;
        }
        await this.ctx.storage.put(piThreadKey(attempt.threadId), record);
      } else if (mode === "enqueue" && this.ctx.storage.kv.get(PI_HANDOFF_PREFIX + attempt.turnId)) {
        return;
      }
      return { record, open };
    });
    if (!registered) return;
    if (typeof registered === "string") {
      this.sendQueuedOwnerEvents(registered, [started]);
      return;
    }
    const { record, open } = registered;
    if (open.pausing) {
      await this.settlePiThreadAttempts(record, attempt.attemptGeneration, {
        status: "canceled",
        errorMessage: AGENT_STOPPED_REASON,
      });
      return;
    }
    if (open.handedOff) return;
    const [runtime, { contextFor }, destinations] = await Promise.all([
      this.openPiRuntime(this.piGatewayOrigin()),
      import("../pi-runtime.js"),
      this.ownerGate(input.ownerId)
        .devices()
        .catch(() => null),
    ]);
    await runtime.threadAttempt(
      {
        threadId: attempt.threadId,
        description: attempt.description,
        attemptGeneration: attempt.attemptGeneration,
        lineage: attempt.lineage,
        ...(attempt.workspace ? { workspace: attempt.workspace } : {}),
        ...(attempt.scheduled ? { scheduled: true as const } : {}),
        authority: {
          ownerId: input.ownerId,
          ownerGeneration: input.ownerGeneration,
          conversationId: input.conversationId,
          audience: input.audience,
          budgetMicroCents: input.budgetMicroCents,
          ...(input.lighterUntil !== undefined ? { lighterUntil: input.lighterUntil } : {}),
          execution: input.execution,
        },
        ...(input.execution.engine === "stella"
          ? { model: piModelSpec("general", input.execution, input.audience) }
          : {}),
        executionContext: cloudExecutionContext(input, destinations),
      },
      input.prompt,
      contextFor(),
    );
    const handed = await this.updatePiThreadRecord(
      attempt.threadId,
      (current) => ({
        ...current,
        execution: input.execution,
        attempts: current.attempts.map((entry) =>
          entry.attemptGeneration === attempt.attemptGeneration
            ? { ...entry, handedOff: true }
            : entry,
        ),
      }),
    );
    if (mode !== "deliver") await this.deferOwnerEvents([started]);
    if (
      handed?.attempts.find(
        (entry) => entry.attemptGeneration === attempt.attemptGeneration,
      )?.pausing
    ) {
      await runtime.stopThreadAgent(attempt.threadId, contextFor());
    }
    await this.piHeartbeat().catch(() => undefined);
    log("info", "pi_thread_attempt_started", {
      threadId: attempt.threadId,
      attemptTurnId: attempt.turnId,
      attemptGeneration: attempt.attemptGeneration,
    });
  }

  protected async updatePiThreadRecord(
    threadId: string,
    change: (record: PiThreadRecord) => PiThreadRecord,
  ): Promise<PiThreadRecord | undefined> {
    return await this.ctx.blockConcurrencyWhile(async () => {
      const current = await this.ctx.storage.get<PiThreadRecord>(
        piThreadKey(threadId),
      );
      if (!current) return undefined;
      const next = change(current);
      await this.ctx.storage.put(piThreadKey(threadId), next);
      return next;
    });
  }

  protected async deliverPiThreadReport(
    report: import("../pi-runtime.js").PiThreadReport,
  ): Promise<void> {
    const record = await this.ctx.storage.get<PiThreadRecord>(
      piThreadKey(report.threadId),
    );
    const handedOff = record?.attempts.filter((entry) => entry.handedOff) ?? [];
    const answered =
      report.attemptGeneration ?? handedOff.at(-1)?.attemptGeneration;
    const attempt = record?.attempts.find(
      (entry) => entry.attemptGeneration === answered,
    );
    if (!record || !attempt) {
      // Every steer of a run registers its own reporter for the same attempt; once the first one settled it, the
      // others have nothing left to deliver.
      if (record && answered !== undefined && answered <= record.settledThrough) return;
      log("info", "pi_thread_report_unmatched", {
        threadId: report.threadId,
        requestId: report.requestId,
        attemptGeneration: report.attemptGeneration ?? null,
      });
      return;
    }
    let outcome: PiThreadOutcome;
    if (report.settled) {
      if (!attempt.pausing && report.status !== "canceled") return;
      outcome = { status: "canceled", errorMessage: AGENT_STOPPED_REASON };
    } else {
      const parsed = piReportOutcome(report);
      outcome =
        parsed.kind === "completed"
          ? {
              status: "completed",
              resultJson: JSON.stringify({ finalText: parsed.body }),
            }
          : {
              status: parsed.kind,
              errorMessage:
                parsed.body ||
                (parsed.kind === "canceled"
                  ? "The agent was stopped."
                  : "The agent hit a problem and stopped."),
            };
    }
    await this.settlePiThreadAttempts(record, attempt.attemptGeneration, {
      ...outcome,
      ...(report.files?.length ? { files: report.files } : {}),
    });
  }

  protected async settlePiThreadAttempts(
    record: PiThreadRecord,
    attemptGeneration: number,
    outcome: PiThreadOutcome,
  ): Promise<void> {
    // Several steers can observe the same terminal generation. Never resurrect
    // an attempt from the caller's snapshot, and never release the gate between
    // checking it, recording the watermark and enqueuing its terminal events.
    const decided = await this.ctx.blockConcurrencyWhile(async () => {
      const key = piThreadKey(record.threadId);
      const current = await this.ctx.storage.get<PiThreadRecord>(key);
      if (!current || current.settledThrough >= attemptGeneration) return;
      const latest = current.attempts.find((entry) => entry.attemptGeneration === attemptGeneration);
      if (!latest) return;
      // Honor a verdict durably recorded by a pre-upgrade instance.
      const terminal = latest.terminal ?? { ...outcome, completedAt: Date.now() };
      const events = this.piTerminalEvents(current, attemptGeneration, terminal);
      const next: PiThreadRecord = {
        ...current,
        attempts: current.attempts.filter((entry) => entry.attemptGeneration > attemptGeneration),
        settledThrough: attemptGeneration,
      };
      const batch = await this.queueOwnerEvents(events, { [key]: next });
      return { batch, events, terminal };
    });
    if (!decided) return;
    this.sendQueuedOwnerEvents(decided.batch, decided.events);
    log("info", "pi_thread_attempt_settled", {
      threadId: record.threadId,
      attemptGeneration,
      status: decided.terminal.status,
      woke: !record.originDeviceId,
    });
  }

  private piTerminalEvents(
    next: PiThreadRecord,
    attemptGeneration: number,
    terminal: PiThreadOutcome & { completedAt: number },
  ): OwnerEvent[] {
    const settling = next.attempts.filter(
      (entry) => entry.attemptGeneration <= attemptGeneration,
    );
    const latest = settling.find(
      (entry) => entry.attemptGeneration === attemptGeneration,
    )!;
    const base = (key: string) => ({
      v: OWNER_EVENT_VERSION,
      key,
      ownerId: next.ownerId,
      ownerGeneration: next.ownerGeneration,
      emittedAt: terminal.completedAt,
    });
    const events: OwnerEvent[] = [];
    if (terminal.files?.length) {
      events.push({
        ...base(`${latest.turnId}:${latest.attemptGeneration}:1`),
        kind: "turn.event",
        turnId: latest.turnId,
        attemptGeneration: latest.attemptGeneration,
        sessionId: next.threadId,
        eventSeq: 1,
        eventKind: "output_files",
        payload: { files: terminal.files },
        terminal: false,
        createdAt: terminal.completedAt,
      });
    }
    for (const entry of settling) {
      const settled = entry.terminal ?? terminal;
      events.push({
        ...base(`${entry.turnId}:${entry.attemptGeneration}:2`),
        kind: "turn.event",
        turnId: entry.turnId,
        attemptGeneration: entry.attemptGeneration,
        sessionId: next.threadId,
        eventSeq: 2,
        eventKind: settled.status,
        payload:
          settled.status === "completed"
            ? { finalText: agentLifecycleReport(settled) }
            : { message: settled.errorMessage ?? "The agent stopped." },
        terminal: true,
        terminalStatus: settled.status,
        ...(settled.resultJson ? { resultJson: settled.resultJson } : {}),
        ...(settled.errorMessage ? { errorMessage: settled.errorMessage } : {}),
        createdAt: settled.completedAt,
      });
    }
    events.push({
      ...base(`${next.threadId}:${latest.turnId}:${latest.attemptGeneration}`),
      kind: "thread.completed",
      threadId: next.threadId,
      turnId: latest.turnId,
      attemptGeneration: latest.attemptGeneration,
      status: agentAttemptOutcomeOf({ status: terminal.status }),
      ...(terminal.resultJson ? { resultJson: terminal.resultJson } : {}),
      ...(terminal.errorMessage ? { errorMessage: terminal.errorMessage } : {}),
      completedAt: terminal.completedAt,
    });
    return events;
  }

  async steerPiThread(input: PiThreadSteer): Promise<PiThreadSteerResult> {
    const record = await this.ctx.storage.get<PiThreadRecord>(
      piThreadKey(input.threadId),
    );
    if (
      !record ||
      record.ownerId !== input.ownerId ||
      record.ownerGeneration !== input.ownerGeneration
    ) {
      return { accepted: false, reason: "unknown" };
    }
    const pending = record.attempts.at(-1);
    if (pending && !pending.handedOff && !pending.pausing && !pending.terminal) {
      await this.#handoff(PI_HANDOFF_PREFIX + pending.turnId);
    }
    const latest = pending?.handedOff ? record : this.ctx.storage.kv.get<PiThreadRecord>(piThreadKey(input.threadId));
    if (latest?.ownerId !== input.ownerId || latest.ownerGeneration !== input.ownerGeneration) {
      return { accepted: false, reason: "unknown" };
    }
    const running = latest.attempts
      .filter((entry) => entry.handedOff && !entry.terminal && !entry.pausing)
      .at(-1);
    if (!running) return { accepted: false, reason: "not_running" };
    const runtime = await this.openPiRuntime(this.piGatewayOrigin());
    const { contextFor } = await import("../pi-runtime.js");
    await runtime.steerThreadAgent(
      {
        threadId: input.threadId,
        attemptGeneration: running.attemptGeneration,
        messageId: input.messageId,
        text: input.text,
      },
      contextFor(),
    );
    return {
      accepted: true,
      turnId: running.turnId,
      attemptGeneration: running.attemptGeneration,
    };
  }

  async stopPiThread(input: PiThreadStop): Promise<PiThreadStopResult> {
    return (await this.stopPiThreadHere(input)).result;
  }

  protected async stopPiThreadHere(
    input: PiThreadStop,
  ): Promise<{ result: PiThreadStopResult; stop?: import("@stella/agent/stella/agents").AgentSubtreeStop }> {
    const decided = await this.ctx.blockConcurrencyWhile(
      async (): Promise<PiThreadStopResult | "stop"> => {
        const record = await this.ctx.storage.get<PiThreadRecord>(
          piThreadKey(input.threadId),
        );
        if (
          !record ||
          record.ownerId !== input.ownerId ||
          record.ownerGeneration !== input.ownerGeneration
        ) {
          return "unknown";
        }
        if (input.attemptGeneration <= record.settledThrough) return "terminal";
        const attempt = record.attempts.find(
          (entry) => entry.attemptGeneration === input.attemptGeneration,
        );
        if (attempt && attempt.turnId !== input.turnId) return "changed";
        if (
          record.attempts.some(
            (entry) => entry.attemptGeneration > input.attemptGeneration,
          )
        ) {
          return "changed";
        }
        if (attempt?.terminal) return "terminal";
        await this.ctx.storage.put(piThreadKey(input.threadId), {
          ...record,
          attempts: attempt
            ? record.attempts.map((entry) =>
                entry === attempt ? { ...entry, pausing: true } : entry,
              )
            : [
                ...record.attempts,
                {
                  turnId: input.turnId,
                  attemptGeneration: input.attemptGeneration,
                  pausing: true,
                },
              ],
        } satisfies PiThreadRecord);
        return attempt?.handedOff ? "stop" : "stopped";
      },
    );
    if (decided !== "stop") return { result: decided };
    const runtime = await this.openPiRuntime(this.piGatewayOrigin());
    const { contextFor } = await import("../pi-runtime.js");
    const stop = await runtime.stopThreadAgent(input.threadId, contextFor());
    return stop ? { result: "stopped", stop } : { result: "pending" };
  }

  async piThreadAttemptState(input: CloudAgentAttemptProbe): Promise<CloudAgentAttemptState> {
    const record = await this.ctx.storage.get<PiThreadRecord>(piThreadKey(input.threadId));
    if (
      !record ||
      record.ownerId !== input.ownerId ||
      record.ownerGeneration !== input.ownerGeneration ||
      input.attemptGeneration <= record.settledThrough
    ) {
      return "gone";
    }
    const attempt = record.attempts.find((entry) => entry.attemptGeneration === input.attemptGeneration);
    if (!attempt || record.attempts.some((entry) => entry.attemptGeneration > input.attemptGeneration)) {
      return "gone";
    }
    if (attempt.terminal || !attempt.handedOff) return "finishing";
    const runtime = await this.openPiRuntime(this.piGatewayOrigin());
    const { contextFor } = await import("../pi-runtime.js");
    return (await runtime.threadAgentRunning(input.threadId, contextFor())) ? "running" : "finishing";
  }

  async harnessAgentAttemptState(input: CloudAgentAttemptProbe): Promise<CloudAgentAttemptState> {
    if (
      !this.piRuntime &&
      (await this.ctx.storage.get<string>(AGENT_RUNTIME_KEY)) !== "pi" &&
      !(await this.ctx.storage.get<boolean>(PI_LIVE_KEY))
    ) {
      return "gone";
    }
    const runtime = await this.openPiRuntime(this.piGatewayOrigin());
    const { contextFor } = await import("../pi-runtime.js");
    return await runtime.harnessAgentAttemptState(input, contextFor());
  }

  async controlPiHarnessAgent(
    input: PiHarnessAgentControl,
  ): Promise<PiHarnessAgentControlResult> {
    if (
      !this.piRuntime &&
      (await this.ctx.storage.get<string>(AGENT_RUNTIME_KEY)) !== "pi" &&
      !(await this.ctx.storage.get<boolean>(PI_LIVE_KEY))
    ) {
      return "not_found";
    }
    const runtime = await this.openPiRuntime(this.piGatewayOrigin());
    const { contextFor } = await import("../pi-runtime.js");
    return await runtime.controlHarnessAgent(input, contextFor());
  }

  protected async noteWakeRecheck(threadId: string): Promise<void> {
    await this.ctx.blockConcurrencyWhile(async () => {
      const pending = (await this.ctx.storage.get<Record<string, number>>(PI_WAKE_RECHECK_KEY)) ?? {};
      if (pending[threadId] === undefined) pending[threadId] = Date.now();
      await this.ctx.storage.put(PI_WAKE_RECHECK_KEY, pending);
      await this.armAlarmNoLaterThan(Date.now() + PI_WAKE_RECHECK_EVERY_MS);
    });
  }

  protected async recheckUnlistedWaits(): Promise<void> {
    const pending = await this.ctx.storage.get<Record<string, number>>(PI_WAKE_RECHECK_KEY);
    if (!pending || Object.keys(pending).length === 0) return;
    const runtime = await this.openPiRuntime(this.piGatewayOrigin());
    const { contextFor } = await import("../pi-runtime.js");
    const settled: string[] = [];
    for (const [threadId, since] of Object.entries(pending)) {
      if (Date.now() - since > PI_WAKE_RECHECK_FOR_MS) {
        settled.push(threadId);
        continue;
      }
      const outcome = await runtime.recheckWaiting(threadId, contextFor()).catch((error: unknown) => {
        log("error", "pi_wake_recheck_failed", { threadId, message: errorMessage(error) });
        return "unknown" as const;
      });
      log("info", "pi_wake_rechecked", { threadId, outcome });
      if (outcome !== "unknown") settled.push(threadId);
    }
    const left = await this.ctx.blockConcurrencyWhile(async () => {
      const current = (await this.ctx.storage.get<Record<string, number>>(PI_WAKE_RECHECK_KEY)) ?? {};
      for (const threadId of settled) delete current[threadId];
      if (Object.keys(current).length === 0) await this.ctx.storage.delete(PI_WAKE_RECHECK_KEY);
      else await this.ctx.storage.put(PI_WAKE_RECHECK_KEY, current);
      return Object.keys(current).length;
    });
    if (left > 0) await this.armAlarmNoLaterThan(Date.now() + PI_WAKE_RECHECK_EVERY_MS);
  }

  protected async piHeartbeat(): Promise<void> {
    const live = await this.ctx.storage.get<boolean>(PI_LIVE_KEY);
    if (!this.piRuntime && !live) return;
    const reopening = !this.piRuntime;
    const gatewayOrigin = this.env.MODEL_GATEWAY_URL?.trim() ?? "";
    const runtime = await this.openPiRuntime(gatewayOrigin);
    const { contextFor } = await import("../pi-runtime.js");
    const busy = await runtime.busy(contextFor());
    if (reopening) log("info", "pi_heartbeat_reopened", { busy });
    if (busy !== Boolean(live)) {
      if (busy) await this.ctx.storage.put(PI_LIVE_KEY, true);
      else await this.ctx.storage.delete(PI_LIVE_KEY);
    }
    if (busy) await this.armAlarmNoLaterThan(Date.now() + PI_HEARTBEAT_MS);
  }

  protected async abortPiConversation(): Promise<void> {
    if ((await this.ctx.storage.get<string>(AGENT_RUNTIME_KEY)) !== "pi")
      return;
    const gatewayOrigin = this.env.MODEL_GATEWAY_URL?.trim() ?? "";
    const runtime = await this.openPiRuntime(gatewayOrigin);
    const { root } = await runtime.open();
    const { contextFor } = await import("../pi-runtime.js");
    runtime.stopClaudeCode();
    await root.abort(contextFor());
  }

  protected async placeBrainHandoff(
    turnId: string,
    stopped: boolean,
  ): Promise<void> {
    const handoff = await this.getTurnState<BrainHandoff>(BRAIN_HANDOFF_KEY);
    if (!handoff) return;
    if (this.ctx.storage.kv) this.ctx.storage.kv.delete(BRAIN_HANDOFF_KEY);
    else await this.ctx.storage.delete(BRAIN_HANDOFF_KEY);
    if (handoff.turnId !== turnId || stopped) return;
    try {
      const dispatchId = await this.placeOnPiBrain({
        ownerId: handoff.ownerId,
        ownerGeneration: handoff.ownerGeneration,
        deviceId: handoff.deviceId,
        clientMsgId: handoff.clientMsgId,
        prompt: handoff.prompt,
        ...(handoff.model ? { model: handoff.model } : {}),
        handoff: true,
      });
      log("info", "pi_brain_handoff_placed", {
        turnId,
        deviceId: handoff.deviceId,
        dispatchId,
      });
    } catch (error) {
      log("error", "pi_brain_handoff_failed", {
        turnId,
        deviceId: handoff.deviceId,
        message: errorMessage(error),
      });
    }
  }

  protected async journalCheckpoint(): Promise<JournalCheckpoint | undefined> {
    const stored = await this.ctx.storage.get<
      JournalCheckpoint & { epoch: number }
    >(JOURNAL_CHECKPOINT_KEY);
    const meta = this.journal.meta();
    if (
      !stored ||
      stored.epoch !== meta.epoch ||
      stored.throughSeq + 1 < meta.hot_min_seq
    ) {
      return undefined;
    }
    return parseJournalCheckpoint(stored);
  }

  protected async journalStart(): Promise<JournalStart> {
    const checkpoint = await this.journalCheckpoint();
    return {
      contextStartSeq: this.journal.importStartSeq(
        this.journal.contextStartSeq("", CLOUD_HISTORY_TOKEN_BUDGET),
      ),
      ...(checkpoint ? { checkpoint } : {}),
    };
  }

  protected async storeJournalCheckpoint(
    summary: string,
    firstKept: JournalCheckpointFirstKept,
    deviceId?: string,
    erasedEpoch?: number,
  ): Promise<number | undefined> {
    const keptSeq =
      "seq" in firstKept
        ? firstKept.seq
        : this.journal.turnStartSeq(
            "turnId" in firstKept
              ? firstKept.turnId
              : makeLocalTurnId(deviceId ?? "", firstKept.localTurnId),
          );
    const meta = this.journal.meta();
    if (keptSeq === undefined || keptSeq < 1 || keptSeq >= meta.next_seq)
      return undefined;
    const throughSeq = keptSeq - 1;
    // One written after that computer cleaned its copy for this erase is as good as the cloud's own.
    if (deviceId && erasedEpoch !== meta.epoch) {
      // A computer may still hold a summary from before an erase. Taking it as delivered keeps it from sending it again.
      const erased = await this.erasedSpan();
      if (erased && throughSeq >= erased.seq) {
        // Its place is kept, or the next turn here would catch up on everything that computer said.
        const current = await this.journalCheckpoint();
        if (!current || current.throughSeq < throughSeq) {
          await this.ctx.storage.put(JOURNAL_CHECKPOINT_KEY, {
            summary: standInSummary(current?.summary, throughSeq),
            throughSeq,
            epoch: meta.epoch,
          });
        }
        log("info", "journal_checkpoint_left_out", { conversationId: this.conversationId(), throughSeq, erasedSeq: erased.seq });
        return throughSeq;
      }
    }
    const current = await this.journalCheckpoint();
    if (current && (current.throughSeq > throughSeq || (current.throughSeq === throughSeq && !isStandInSummary(current.summary)))) {
      return current.throughSeq;
    }
    await this.ctx.storage.put(JOURNAL_CHECKPOINT_KEY, {
      summary,
      throughSeq,
      epoch: meta.epoch,
    });
    log("info", "journal_checkpoint_stored", {
      conversationId: this.conversationId(),
      throughSeq,
      summaryBytes: utf8Length(summary),
      from: deviceId ? "device" : "cloud",
    });
    return throughSeq;
  }

  protected async storePiBrain(next: PiBrainRecord): Promise<PiBrainRecord> {
    const prior = await this.ctx.storage.get<PiBrainRecord>(PI_BRAIN_KEY);
    const cleared = prior
      ? undefined
      : await this.ctx.storage.get<number>(PI_BRAIN_CLEARED_EPOCH_KEY);
    const record =
      cleared !== undefined && next.epoch <= cleared
        ? { ...next, epoch: cleared + next.epoch }
        : next;
    await this.ctx.storage.put(PI_BRAIN_KEY, record);
    if (cleared !== undefined) await this.ctx.storage.delete(PI_BRAIN_CLEARED_EPOCH_KEY);
    if (
      !prior ||
      prior.epoch !== record.epoch ||
      !samePiBrainHost(prior, record) ||
      (prior.host === "device" &&
        record.host === "device" &&
        prior.label !== record.label)
    ) {
      this.hub.broadcastBrain(record);
    }
    return record;
  }

  protected async clearPiBrain(): Promise<void> {
    const prior = await this.ctx.storage.get<PiBrainRecord>(PI_BRAIN_KEY);
    if (!prior) return;
    await this.ctx.storage.put(PI_BRAIN_CLEARED_EPOCH_KEY, prior.epoch);
    await this.ctx.storage.delete(PI_BRAIN_KEY);
    log("info", "pi_brain_lease_cleared", {
      conversationId: this.conversationId(),
      epoch: prior.epoch,
      host: prior.host,
      ...(prior.host === "device" ? { deviceId: prior.deviceId } : {}),
    });
    this.hub.broadcastBrain(null);
  }

  protected async setPiBrain(host: PiBrainHost, movedBy?: PiBrainMover, from?: PiBrainHost): Promise<PiBrainRecord> {
    const prior = await this.ctx.storage.get<PiBrainRecord>(PI_BRAIN_KEY);
    const record = await this.storePiBrain(movePiBrain(prior, host, Date.now(), movedBy, from));
    this.notePiBrainLease("moved", record);
    return record;
  }

  protected async failOverPiBrainTo(
    ownerId: string,
    claimant: Extract<PiBrainHost, { host: "device" }>,
    basis?: PiBrainFailoverBasis,
  ): Promise<PiBrainRecord | null> {
    const prior = (await this.ctx.storage.get<PiBrainRecord>(PI_BRAIN_KEY)) ?? null;
    if (prior && samePiBrainHost(prior, claimant)) {
      const renewed = renewPiBrainLease(prior, Date.now());
      if (renewed) await this.storePiBrain(renewed);
      return renewed ?? prior;
    }
    const fenced = (record: PiBrainRecord | null, reason: string) => {
      log("info", "pi_brain_failover_fenced", {
        conversationId: this.conversationId(),
        claimant: claimant.deviceId,
        seenEpoch: basis ? basis.seenEpoch : null,
        epoch: record?.epoch ?? null,
        reason,
        ...(basis ? {} : { legacy: true }),
      });
      return record;
    };
    if (basis && basis.seenEpoch !== (prior?.epoch ?? null)) return fenced(prior, "moved_since_seen");
    const from =
      prior?.host === "device"
        ? await this.piBrainHolderState(ownerId, prior.deviceId)
        : undefined;
    const current = (await this.ctx.storage.get<PiBrainRecord>(PI_BRAIN_KEY)) ?? null;
    if (current?.epoch !== prior?.epoch || (current && prior && !samePiBrainHost(current, prior))) {
      return fenced(current, "moved_while_checking");
    }
    if (from?.reconnecting) return fenced(prior, "holder_reconnecting");
    const away = from !== undefined && (from.gone === true || from.refusal !== undefined);
    if (!piBrainFailoverAllowed(prior, prior?.host === "device" ? { away } : undefined, this.current === null)) {
      return fenced(prior, prior?.host === "cloud" ? "cloud_picked" : "holder_picked");
    }
    if (
      from !== undefined &&
      from.gone !== true &&
      prior?.host === "device" &&
      (await this.piBrainHolderBusy(prior.deviceId))
    ) {
      return fenced(prior, "holder_busy");
    }
    return await this.storeFailover(prior, claimant, from && !away ? { ...from, connectionId: undefined } : from);
  }


  protected async failOverPiBrainFrom(
    ownerId: string,
    seen: PiBrainRecord | null,
    claimant: Extract<PiBrainHost, { host: "device" }>,
  ): Promise<PiBrainRecord | null> {
    const from = seen?.host === "device" ? await this.piBrainHolderState(ownerId, seen.deviceId) : undefined;
    const prior = (await this.ctx.storage.get<PiBrainRecord>(PI_BRAIN_KEY)) ?? null;
    if (prior?.epoch !== seen?.epoch || (prior && seen && !samePiBrainHost(prior, seen))) return prior;
    if (prior?.host !== "device" && this.current !== null) return prior;
    if (from && from.gone !== true && (from.refusal === undefined || from.reconnecting)) {
      log("info", "pi_brain_failover_fenced", {
        conversationId: this.conversationId(),
        claimant: claimant.deviceId,
        seenEpoch: seen?.epoch ?? null,
        epoch: prior?.epoch ?? null,
        reason: from.reconnecting ? "holder_reconnecting" : "holder_back",
      });
      return prior;
    }
    return await this.storeFailover(prior, claimant, from);
  }

  private async storeFailover(
    prior: PiBrainRecord | null,
    claimant: Extract<PiBrainHost, { host: "device" }>,
    from: { gone?: true; connectionId?: string } | undefined,
  ): Promise<PiBrainRecord> {
    const record = await this.storePiBrain(takeOverPiBrain(prior, claimant, Date.now(), from?.connectionId));
    this.notePiBrainLease("taken_over", record, {
      reason: "failover",
      ...(from ? { holderOnline: from.gone !== true } : {}),
    });
    if (prior) await this.settleTakenOverTurn(prior);
    return record;
  }

  protected async piBrainPlacesChat(ownerId: string): Promise<boolean> {
    let record =
      (await this.ctx.storage.get<PiBrainRecord>(PI_BRAIN_KEY)) ?? null;
    const home = await this.piBrainHome(ownerId);
    if (home) record = homePiBrain(record, home, Date.now());
    if (await this.piBrainCloudFallbackDevice(ownerId, record)) return true;
    if (record?.host !== "device") return false;
    const holder = await this.piBrainHolderState(ownerId, record.deviceId);
    if (holder.gone === true || holder.refusal !== undefined) {
      if (await this.piBrainFailsOver(ownerId, record.deviceId)) return true;
    }
    if (holder.seenAt !== undefined) record = renewPiBrainLease(record, holder.seenAt) ?? record;
    const decision = decidePiBrainClaim({
      record,
      claimant: { host: "cloud" },
      claimEpoch: null,
      ...(holder.gone ? { holderGone: true } : {}),
      now: Date.now(),
    });
    return decision.kind === "elsewhere" && holder.refusal === undefined;
  }

  protected async piBrainFailsOver(ownerId: string, holderDeviceId: string): Promise<boolean> {
    return Boolean(await this.piBrainFallbackDevice(ownerId, holderDeviceId));
  }

  protected async piBrainFallbackDevice(
    ownerId: string,
    awayDeviceId: string,
    devices?: readonly DeviceDestination[],
  ): Promise<DeviceDestination | undefined> {
    const listed =
      devices ??
      (await this.ownerGate(ownerId)
        .devices()
        .then((list) => list.devices)
        .catch(() => undefined));
    return rankFallbackDevices(
      (listed ?? []).filter(
        (device) =>
          device.deviceId !== awayDeviceId &&
          device.online &&
          device.remoteExecutionEnabled &&
          device.availability?.ready === true &&
          device.availability.capabilities.includes("chat-failover"),
      ),
    )[0];
  }

  protected async piBrainCloudFallbackDevice(
    ownerId: string,
    record: PiBrainRecord | null | undefined,
  ): Promise<DeviceDestination | undefined> {
    if (this.current !== null || (record && (record.host !== "cloud" || !record.failedOver))) return undefined;
    const listed = await this.ownerGate(ownerId)
      .devices()
      .then((list) => list.devices)
      .catch(() => undefined);
    const away = listed ? piBrainPreferredDevice(record, listed) : undefined;
    return away ? await this.piBrainFallbackDevice(ownerId, away.deviceId, listed) : undefined;
  }

  protected async piBrainLeavesCloudFallback(
    ownerId: string,
    record: PiBrainRecord | null | undefined,
  ): Promise<PiBrainRecord | null | undefined> {
    const fallback = await this.piBrainCloudFallbackDevice(ownerId, record);
    if (!fallback) return undefined;
    return await this.failOverPiBrainFrom(ownerId, record ?? null, fallbackHost(fallback));
  }

  protected async piBrainHolderState(
    ownerId: string,
    deviceId: string,
  ): Promise<{ refusal?: string; seenAt?: number; gone?: true; connectionId?: string; reconnecting?: "updating" | "dropped" }> {
    const listed = await this.ownerGate(ownerId)
      .devices()
      .catch(() => undefined);
    if (!listed) return { refusal: "the devices list could not be read" };
    const device = listed.devices.find((entry) => entry.deviceId === deviceId);
    if (!device) return { refusal: "not connected", gone: true };
    if (device.online && device.reconnecting && device.remoteExecution === "enabled") {
      return { reconnecting: device.updating ? "updating" : "dropped", seenAt: Date.now() };
    }
    const { deviceRefusal } = await import("@stella/agent/stella/execution");
    const refusal = deviceRefusal(device, device.label?.trim() || deviceId);
    if (!device.online) return { refusal: refusal ?? "offline", gone: true };
    const ready = !device.availability || device.availability.ready === true;
    const seenAt = Math.max(device.lastSeenAt ?? 0, Date.now());
    return {
      ...(refusal ? { refusal } : {}),
      ...(ready ? { seenAt } : {}),
      ...(ready && !refusal && device.presenceConnectionId ? { connectionId: device.presenceConnectionId } : {}),
    };
  }

  protected async claimPiBrain(args: {
    claimant: PiBrainHost;
    claimEpoch: number | null;
    holder?: {
      forEpoch: number;
      refusal?: string;
      seenAt?: number;
      gone?: true;
      connectionId?: string;
    };
    turnId?: string;
    claimFree?: boolean;
    home?: PiBrainHome;
  }): Promise<{
    decision: PiBrainClaimDecision;
    record: PiBrainRecord | null;
    takenOver: boolean;
  }> {
    const now = Date.now();
    const stored =
      (await this.ctx.storage.get<PiBrainRecord>(PI_BRAIN_KEY)) ?? null;
    const holder =
      stored && args.holder?.forEpoch === stored.epoch
        ? args.holder
        : undefined;
    let record = stored;
    if (args.home) {
      const homed = await this.bringPiBrainHome(args.home, args.turnId);
      if (homed && homed.epoch !== stored?.epoch) {
        record = homed;
        if (samePiBrainHost(record, args.claimant)) {
          return { decision: { kind: "holder" }, record, takenOver: false };
        }
      }
    }
    if (record && holder?.seenAt !== undefined) {
      const renewed = renewPiBrainLease(record, holder.seenAt);
      if (renewed) {
        record = renewed;
        await this.storePiBrain(record);
      }
    }
    const decision = decidePiBrainClaim({
      record,
      claimant: args.claimant,
      claimEpoch: args.claimEpoch,
      ...(holder?.gone ? { holderGone: true } : {}),
      cloudIdle: this.current === null,
      now,
    });
    if (
      decision.kind === "free" &&
      args.claimFree &&
      args.claimant.host === "device"
    ) {
      record = await this.storePiBrain(claimFreePiBrain(args.claimant, now));
      this.notePiBrainLease("claimed", record, {
        ...(args.turnId ? { turnId: args.turnId } : {}),
      });
      return { decision: { kind: "holder" }, record, takenOver: false };
    }
    if (decision.kind === "holder" && record) {
      const renewed = renewPiBrainLease(record, now);
      if (renewed) {
        record = renewed;
        await this.storePiBrain(record);
      }
      return { decision, record, takenOver: false };
    }
    if (decision.kind === "takeover" && record) {
      const prior = record;
      record = takeOverPiBrain(prior, args.claimant, now, holder?.connectionId);
      await this.storePiBrain(record);
      this.notePiBrainLease("taken_over", record, {
        reason: decision.reason,
        ...(holder?.refusal ? { holderRefusal: holder.refusal } : {}),
        ...(args.turnId ? { turnId: args.turnId } : {}),
      });
      await this.settleTakenOverTurn(prior);
      return { decision, record, takenOver: true };
    }
    if (
      decision.kind === "elsewhere" &&
      record &&
      args.claimant.host === "device"
    ) {
      this.notePiBrainLease("refused", record, {
        reason: decision.reason,
        claimant: args.claimant.deviceId,
        claimEpoch: args.claimEpoch,
        ...(args.turnId ? { turnId: args.turnId } : {}),
      });
    }
    return { decision, record, takenOver: false };
  }

  protected async settleTakenOverTurn(prior: PiBrainRecord): Promise<void> {
    if (prior.host !== "device") return;
    const lease =
      await this.ctx.storage.get<LocalTurnLease>(LOCAL_TURN_LEASE_KEY);
    if (!lease || lease.deviceId !== prior.deviceId) return;
    log("info", "pi_brain_takeover_settles_turn", {
      conversationId: this.conversationId(),
      deviceId: lease.deviceId,
      turnId: lease.turnId,
      previousEpoch: prior.epoch,
    });
    try {
      if (lease.phase.s === "cancel_pending") await this.cancelLocalTurn(lease, true);
      else
        await this.expireLocalLease(lease, true, "taken_over");
    } catch (error) {
      log("error", "pi_brain_takeover_settle_failed", {
        conversationId: this.conversationId(),
        turnId: lease.turnId,
        message: errorMessage(error),
      });
    }
  }

  protected async piBrainHome(
    ownerId: string,
  ): Promise<PiBrainHome | undefined> {
    const [listed, record] = await Promise.all([
      this.ownerGate(ownerId)
        .devices()
        .catch(() => undefined),
      this.ctx.storage.get<PiBrainRecord>(PI_BRAIN_KEY),
    ]);
    const home = listed ? piBrainReturnsTo(record, listed.devices) : undefined;
    if (!home) return undefined;
    return {
      host: "device",
      deviceId: home.deviceId,
      ...(home.label?.trim() ? { label: home.label.trim() } : {}),
      ...(home.presenceConnectionId ? { presenceConnectionId: home.presenceConnectionId } : {}),
    };
  }

  protected async bringPiBrainHome(
    home: PiBrainHome,
    turnId?: string,
  ): Promise<PiBrainRecord | null> {
    const record =
      (await this.ctx.storage.get<PiBrainRecord>(PI_BRAIN_KEY)) ?? null;
    if (record && samePiBrainHost(record, home)) return record;
    if (!piBrainHomeIsBack(record, home)) return record;
    const busy =
      record?.host === "cloud"
        ? this.current !== null
        : record?.host === "device" &&
          (await this.piBrainHolderBusy(record.deviceId));
    if (busy) return record;
    const homed = await this.storePiBrain(homePiBrain(record, home, Date.now()));
    this.notePiBrainLease("moved", homed, {
      reason: "home",
      ...(turnId ? { turnId } : {}),
    });
    return homed;
  }

  protected async piBrainHolderBusy(deviceId: string): Promise<boolean> {
    const lease =
      await this.ctx.storage.get<LocalTurnLease>(LOCAL_TURN_LEASE_KEY);
    return Boolean(
      lease &&
        lease.deviceId === deviceId &&
        lease.phase.s !== "cancel_pending" &&
        lease.expiresAt > Date.now(),
    );
  }

  protected async renewPiBrainHolder(deviceId: string): Promise<void> {
    const record = await this.ctx.storage.get<PiBrainRecord>(PI_BRAIN_KEY);
    if (record?.host !== "device" || record.deviceId !== deviceId) return;
    const renewed = renewPiBrainLease(record, Date.now());
    if (renewed) await this.storePiBrain(renewed);
  }

  protected notePiBrainLease(
    kind: "claimed" | "moved" | "taken_over" | "refused",
    record: PiBrainRecord,
    detail: Record<string, unknown> = {},
  ): void {
    const conversationId = this.conversationId();
    const fields = {
      host: record.host === "cloud" ? "cloud" : record.deviceId,
      ...(record.previous
        ? {
            previousHost:
              record.previous.host === "cloud"
                ? "cloud"
                : record.previous.deviceId,
            previousEpoch: record.previous.epoch,
          }
        : {}),
      ...(record.leaseExpiresAt !== undefined
        ? { leaseExpiresAt: record.leaseExpiresAt }
        : {}),
      ...detail,
    };
    log("info", `pi_brain_lease_${kind}`, {
      conversationId,
      epoch: record.epoch,
      ...fields,
    });
    const ownerId = this.journal.ownerId();
    if (!ownerId) return;
    const key =
      kind === "refused"
        ? `brain_lease:${conversationId}:${record.epoch}:refused:${String(detail.claimant ?? "")}:${String(detail.turnId ?? detail.claimEpoch ?? "")}`
        : `brain_lease:${conversationId}:${record.epoch}:${kind}`;
    const append = async () => {
      const owner = await this.resolveOwnerForCaller({ ownerId });
      if (!owner) return;
      unwrapRpc(
        await this.ownerGate(ownerId).ownerInternal({
          name: "agentEvents.append",
          args: {
            key: key.slice(0, 512),
            kind: `brain_lease_${kind}`,
            source: `conversation:${conversationId}`.slice(0, 512),
            conversationId,
            brainEpoch: record.epoch,
            detail: fields,
          },
          ownerGeneration: owner.ownerGeneration,
        }),
      );
    };
    this.ctx.waitUntil(
      append().catch((error: unknown) => {
        log("error", "pi_brain_lease_event_failed", {
          conversationId,
          kind,
          message: errorMessage(error),
        });
      }),
    );
  }

  protected async placeOnPiBrain(args: {
    ownerId: string;
    ownerGeneration?: string;
    deviceId: string;
    clientMsgId: string;
    prompt: string;
    attachments?: string[];
    context?: CloudTurnContext;
    locale?: string;
    handoff?: true;
    model?: string;
    cloudRunsHere?: true;
    brainEpoch?: number;
  }): Promise<string> {
    const conversationId = this.conversationId();
    const idempotencyKey = piBrainPlacementKey(args.clientMsgId);
    const placed = await this.ownerGate(args.ownerId).submit({
      request: {
        protocol: PLACEMENT_PROTOCOL,
        idempotencyKey,
        kind: "chat",
        ingress: "cloud",
        subject: "portable",
        targetMode: "device",
        targetDeviceId: args.deviceId,
        conversationId,
        requiredCapabilities: [
          "chat",
          ...(args.attachments?.length ? (["attachments"] as const) : []),
        ],
        payload: {
          schemaVersion: 1,
          prompt: args.prompt,
          conversationId,
          clientMsgId: args.clientMsgId,
          userMessageEventId: args.clientMsgId,
          ...(args.locale ? { locale: args.locale } : {}),
          ...(args.attachments?.length
            ? { attachments: args.attachments }
            : {}),
          ...(args.context ? { context: args.context } : {}),
          ...(args.handoff ? { handoff: true as const } : {}),
          ...(args.handoff && args.model ? { model: args.model } : {}),
          ...(args.brainEpoch !== undefined ? { brainEpoch: args.brainEpoch } : {}),
        },
      },
      ...(args.ownerGeneration
        ? { expectedGeneration: args.ownerGeneration }
        : {}),
      ...(args.cloudRunsHere ? { cloudRunsHere: true as const } : {}),
    });
    if (!placed.ok && placed.error.code === "conflict") {
      const earlier = await this.ownerGate(args.ownerId).placementByKey(idempotencyKey);
      if (earlier) return earlier.dispatchId;
      throw new Error(placed.error.message);
    }
    if (!placed.ok) throw new PiBrainPlacementRefused(placed.error.message);
    return placed.response.dispatch.dispatchId;
  }

  protected reconcileRunningAgentsSoon(): void {
    const now = Date.now();
    if (now - this.agentsReconciledAt < AGENT_RECONCILE_INTERVAL_MS) return;
    this.agentsReconciledAt = now;
    if (this.agentsView) {
      this.refreshAgentsSoon();
      return;
    }
    this.ctx.waitUntil(
      this.reconcileRunningAgents().catch((error: unknown) => {
        log("error", "conversation_agent_reconcile_failed", {
          conversationId: this.conversationId(),
          message: errorMessage(error),
        });
      }),
    );
  }

  protected refreshAgentsSoon(): void {
    if (!this.agentsView || this.purged()) return;
    if (this.agentsRefresh) {
      this.agentsRefreshAgain = true;
      return;
    }
    const refresh = (async () => {
      do {
        // Many helpers starting or finishing together ask once each: the list is read at most once a second.
        const wait = this.agentsRefreshedAt + AGENTS_REFRESH_MIN_MS - Date.now();
        if (wait > 0) await scheduler.wait(wait);
        this.agentsRefreshAgain = false;
        this.agentsRefreshedAt = Date.now();
        await this.refreshAgents();
      } while (this.agentsRefreshAgain);
    })()
      .catch((error: unknown) => {
        log("error", "conversation_agents_refresh_failed", {
          conversationId: this.conversationId(),
          message: errorMessage(error),
        });
      })
      .finally(() => {
        this.agentsRefresh = null;
      });
    this.agentsRefresh = refresh;
    this.ctx.waitUntil(refresh);
  }

  protected async refreshAgents(): Promise<void> {
    const pi =
      this.piRuntime || this.agentsView?.pi.length
        ? await (async () => {
            const runtime = await this.openPiRuntime(this.piGatewayOrigin());
            const { contextFor } = await import("../pi-runtime.js");
            return await runtime.runningAgents(contextFor());
          })()
        : [];
    const owner = await this.ownerRunningAgents().catch((error: unknown) => {
      log("error", "conversation_owner_agents_failed", {
        conversationId: this.conversationId(),
        message: errorMessage(error),
      });
      return this.agentsView?.owner ?? [];
    });
    if (this.purged()) return;
    const next: AgentsView = { pi, owner };
    const changed = JSON.stringify(next) !== JSON.stringify(this.agentsView);
    this.agentsView = next;
    if (changed || !this.agentsViewStored) {
      await this.ctx.storage.put(AGENTS_VIEW_KEY, next);
      this.agentsViewStored = true;
    }
    this.hub.agentsChanged();
  }

  protected async ownerRunningAgents(): Promise<AgentActivityEntry[]> {
    const ownerId = this.journal.ownerId();
    if (!ownerId) return [];
    const owner = await this.resolveOwnerForCaller({ ownerId });
    if (!owner) return [];
    const threads = unwrapRpc(
      await this.ownerGate(ownerId).ownerInternal({
        name: "agentThreads.runningIn",
        args: {
          ownerGeneration: owner.ownerGeneration,
          conversationId: this.conversationId(),
        },
        ownerGeneration: owner.ownerGeneration,
      }),
    ) as Array<{
      threadId: string;
      description: string;
      agentType: string;
      attemptGeneration: number;
      createdAt: number;
      updatedAt: number;
    }>;
    return threads.map((thread) => ({
      agentId: thread.threadId,
      title: thread.description,
      agentType: thread.agentType,
      status: "running" as const,
      createdAtMs: thread.createdAt,
      updatedAtMs: thread.updatedAt,
      attemptGeneration: thread.attemptGeneration,
    }));
  }

  protected async reconcileRunningAgents(): Promise<void> {
    if (this.purged()) return;
    const running = this.journal.runningAgents();
    const ownerId = this.journal.ownerId();
    if (running.length === 0 || !ownerId || (await this.turnRunning())) return;
    const owner = await this.resolveOwnerForCaller({ ownerId });
    if (!owner) return;
    const startedAt = Date.now();
    const threads = new Map(
      (
        unwrapRpc(
          await this.ownerGate(ownerId).ownerInternal({
            name: "agentThreads.statuses",
            args: {
              ownerGeneration: owner.ownerGeneration,
              threadIds: running.map((entry) => entry.agentId),
            },
            ownerGeneration: owner.ownerGeneration,
          }),
        ) as Array<{
          threadId: string;
          status: string;
          attemptGeneration: number;
          errorMessage?: string;
        }>
      ).map((thread) => [thread.threadId, thread]),
    );
    const unownedSettled = Boolean(
      await this.ctx.storage.get<number>(AGENTS_UNOWNED_SETTLED_KEY),
    );
    if (this.purged() || (await this.turnRunning())) return;
    for (const entry of running) {
      const thread = threads.get(entry.agentId);
      let ended: {
        kind: "completed" | "failed" | "canceled";
        attempt: number;
        body: string;
      } | null = null;
      if (thread) {
        if (
          (thread.status === "completed" ||
            thread.status === "failed" ||
            thread.status === "canceled") &&
          thread.attemptGeneration >= (entry.attemptGeneration ?? 0)
        ) {
          ended = {
            kind: thread.status,
            attempt: entry.attemptGeneration ?? thread.attemptGeneration,
            body: thread.errorMessage ?? "",
          };
        }
      } else if (
        !unownedSettled &&
        entry.createdAtMs < startedAt - AGENT_OWNER_RECORD_LAG_MS
      ) {
        ended = {
          kind: "canceled",
          attempt: entry.attemptGeneration ?? 1,
          body: "No longer running: Stella lost track of this task when it stopped.",
        };
      }
      if (!ended) continue;
      const identity = {
        agentId: entry.agentId,
        attemptGeneration: ended.attempt,
      };
      this.publishAgentLifecycleCard(`settle:${entry.agentId}`, Date.now(), {
        type: "agent-lifecycle",
        eventId: `settle:${entry.agentId}:${ended.attempt}`,
        event:
          ended.kind === "completed"
            ? { type: "agent-completed", payload: { ...identity, result: "" } }
            : {
                type:
                  ended.kind === "failed" ? "agent-failed" : "agent-canceled",
                payload: {
                  ...identity,
                  ...(ended.body ? { error: ended.body } : {}),
                },
              },
      });
      log("info", "conversation_agent_settled", {
        conversationId: this.conversationId(),
        agentId: entry.agentId,
        status: ended.kind,
        by: thread ? "owner" : "unowned",
      });
    }
    if (!unownedSettled)
      await this.ctx.storage.put(AGENTS_UNOWNED_SETTLED_KEY, startedAt);
  }

  protected async createPiAgentTools(
    authority: {
      ownerId: string;
      ownerGeneration: string;
      conversationId: string;
    },
    delivery?: import("../pi-runtime.js").PiAgentFileDelivery,
  ): Promise<CloudCodeSourceAgentTool[]> {
    const crewScope = await crewScopeForConversation(this.env, authority.conversationId);
    const ownerInternal = async (name: string, args: unknown) =>
      unwrapRpc(
        await this.ownerGate(authority.ownerId).ownerInternal({
          name,
          args,
          ownerGeneration: authority.ownerGeneration,
          ...(crewScope ? { crew: crewScope } : {}),
        }),
      );
    const web = createCloudWebTool({ ownerInternal });
    const schedules = isSlackConversationId(authority.conversationId)
      ? []
      : createCloudScheduleTools({
          ownerId: authority.ownerId,
          ownerGeneration: authority.ownerGeneration,
          conversationId: authority.conversationId,
          ownerInternal,
          ...(delivery?.threadId ? { threadId: delivery.threadId } : {}),
        });
    const code: CloudCodeSourceAgentTool = {
      name: "code",
      label: "code",
      description: PI_WORKER_CODE_DESCRIPTION,
      parameters: CODE_TOOL_PARAMETERS as unknown as CloudCodeSourceAgentTool["parameters"],
      replay: CODE_TOOL_REPLAY,
      execute: async () => {
        throw new Error("code runs in this task's workspace.");
      },
    };
    return [code, web, ...schedules, ...workerCardTools];
  }

  protected async awaitPiBrowserHandoff(
    handoff: import("../pi-runtime.js").PiBrowserHandoff,
    signal: AbortSignal | undefined,
  ): Promise<import("../pi-runtime.js").PiBrowserHandoffEnd> {
    const { authority, browser, suspension } = handoff;
    const ownerInternal = async (name: string, args: unknown) =>
      unwrapRpc(
        await this.ownerGate(authority.ownerId).ownerInternal({
          name,
          args,
          ownerGeneration: authority.ownerGeneration,
        }),
      );
    const interaction = { interactionId: suspension.interactionId };
    await ownerInternal("browser.handoffOpen", {
      conversationId: browser.conversationId,
      threadId: browser.threadId,
      turnId: browser.turnId,
      attemptGeneration: browser.attemptGeneration,
      toolCallId: handoff.toolCallId,
      suspension,
    });
    const deadline = suspension.expiresAt + BROWSER_HANDOFF_GRACE_MS;
    while (true) {
      if (signal?.aborted || Date.now() >= deadline) {
        await ownerInternal("browser.handoffCancel", interaction).catch(
          () => undefined,
        );
        if (signal?.aborted) throw new Error("Browser handoff withdrawn.");
        return { result: "expired", safeMessage: "Browser access expired." };
      }
      const state = (await ownerInternal(
        "browser.handoffState",
        interaction,
      ).catch(() => undefined)) as
        | { state: string; result?: string; safeMessage?: string }
        | undefined;
      if (
        state &&
        state.state !== "pending" &&
        state.state !== "human_control" &&
        state.result
      ) {
        return {
          result:
            state.result as import("../pi-runtime.js").PiBrowserHandoffEnd["result"],
          safeMessage: state.safeMessage ?? "Browser access ended.",
        };
      }
      await sleepWithAbort(
        BROWSER_HANDOFF_POLL_MS,
        signal,
        () => new Error("Browser handoff wait aborted."),
      ).catch(() => undefined);
    }
  }

  protected abstract handleTurnStart(
    request: Request,
    handoff?: {
      authority: AdmittedCloudChat;
      preparation: CloudChatPreparation;
    },
  ): Promise<Response>;
}
