import { multipleSignedInClients } from "./owner-store/domains/linked-file-copies.js";
import { savesContent } from "./owner-store/saved-write.js";
import { driveObjects, type DriveObjectPage } from "./admin/drive-objects.js";
import { historyStorage, type HistoryPage } from "./admin/history-storage.js";
import { REPAIR_DELETED } from "./owner-store/domains/conversations.js";
import { contentStorage, type ContentPage } from "./admin/content-storage.js";
import { extendStage, pauseStage, releaseStage, startStage, storageStages, type StageAction, type StorageStage } from "./owner-store/storage-stages.js";
import { driveStore, pauseMovingBack, startMovingBack, storesHome } from "./owner-store/store-home.js";
import type { CostPlatform } from "@stella/contracts/billing-tariffs";
import { Effect } from "effect";
import { CloudHomeStore, isHomeControlOp, type HomeControlOp } from "./cloud-home-store.js";
import { builtinSkillsVersion } from "./builtin-skills.js";
import { admitDeviceKey, type DeviceKeyAdmission } from "./devices/device-key-pins.js";
import { DPOP_ALGORITHMS } from "@stella/contracts/gateway/dpop";
import type { OwnerHomeContext } from "./owner-home-context.js";
import {
  type CloudChatHandoff,
  cloudChatHandoffKey,
  cloudChatTurnKey,
} from "./cloud-chat-admission.js";
import { verifyUserToken } from "./auth-jwt.js";
import { releasingStub } from "./rpc-release.js";
import { computerOnlyEngineInCloudMessage, isComputerOnlyProviderId } from "@stella/contracts/backend/providers";
import { HEADER_SESSION, HEADER_TOKEN_EXP, HEADER_TOKEN_IAT } from "./conversation-types.js";
import { OwnerStore } from "./owner-store/store.js";
import { claimReflectionStart, isReflectionJob } from "./owner-store/domains/always-on.js";
import type {
  OwnerCaller,
  OwnerHost,
  OwnerCredentialKind,
  OwnerPurgeMode,
} from "./owner-store/registry.js";
import { createGateHost } from "./owner-store/gate-host.js";
import { ownerClient } from "./owner-store/writer-floor.js";
import { isUnknownOperation, RpcError, toBackendError } from "./owner-store/errors.js";
import { crewRefusal } from "./owner-store/crew-scope.js";
import type { OwnerCrewScope, OwnerDbReader } from "./owner-store/registry.js";
import { prepareDormant } from './owner-store/dormant-threads.js';
import { coldReceipts, keptEventPages } from "./owner-store/event-archive.js";
import { applyOwnerEventsToStore } from "./owner-store/owner-events.js";
import {
  LIVE_CLOSE,
  LIVE_SUBPROTOCOL,
  type RpcResponse,
} from "@stella/contracts/backend/protocol";
import {
  GATEWAY_CAPABILITY_ISSUERS,
  GATEWAY_BUDGET_UNLIMITED,
  GATEWAY_SESSION_CAPABILITY_TTL_MS,
  GATEWAY_TURN_CAPABILITY_TTL_MS,
  type GatewayCapabilityCloseRequest,
  type GatewayCapabilityCloseResult,
} from "@stella/contracts/gateway/capability";
import { signCapability } from "@stella/contracts/gateway/jwt";
import type {
  GatewaySessionCapabilityResponse,
  IdentityLevel,
} from "@stella/contracts/gateway/api";
import {
  OWNER_SNAPSHOT_VERSION,
  type OwnerSnapshot,
} from "@stella/contracts/turn-plane/owner-snapshot";
import {
  accountResettingError,
  beginOwnerPurge,
  callerSessionRevoked,
  conversationsWithSockets,
  forgetConversationSocket,
  invalidateOwnerState,
  noteCallerIdentity,
  noteConversationSocket,
  readOwnerState,
  readLiveAccountRevocations,
  readSessionRevocations,
  setDeletionHold,
} from "./owner-store/domains/account.js";
import { eraseClosedOwner } from "./owner-gate/erase-owner.js";
import { WITHDRAWN_KEY_FINGERPRINT } from "./owner-gate/schema.js";
import {
  sessionRevokedBy,
  type SessionRevocation,
  type SessionRevocations,
} from "./session-revocation.js";
import type {
  BillingControlResult,
  GatewayUsageEvent,
  OwnerEnforcementState,
  SessionCapabilityRequest,
} from "@stella/contracts/gateway/usage";
import {
  type BillingPlan,
  CLOUD_SANDBOX_SUBSCRIPTION_REQUIRED_MESSAGE,
} from "@stella/contracts/backend/billing";
import { PLAN_CATALOG } from "@stella/contracts/billing-plans";
import { reconcileVastCost, type VastActual } from "./gpu/actuals.js";
import { reserveGpu, settleGpu, type GpuReservation, type GpuSettlement } from "./gpu/billing.js";
import { TARIFF_VERSION, hostingCostMicroCents } from "@stella/contracts/billing-tariffs";
import {
  applyGatewayUsage,
  applyStripeEvent,
  billingAccess,
  type BillingAccess,
  billingPaying,
  billingPlan,
  closeStripeAccount,
  stopStripeRenewal,
  cloudSandboxAccess,
  recordBillingIdentity,
  releaseSpend,
  cancelSpend,
  openHolderGrants,
  reserveSessionGrant,
  type ReplacedGrant,
  growTurnGrant,
  reserveSpend,
  type GrownTurnGrant,
  reservationHeld,
  setAdminPlan,
  grantAdminCredit,
  settleSpend,
  type SpendReservation,
  turnAllowance,
  type UsageBatchResult,
  freeComputerStanding,
} from "./owner-store/domains/billing.js";
import { grantFreeComputer, readFreeComputer, settleFreeComputer } from "./owner-store/domains/free-computer.js";
import {
  exportCostDaily,
  ownerCostReport,
  type OwnerCostQuery,
  type OwnerCostReport,
} from "./owner-store/domains/billing-costs.js";
import {
  abuseState,
  admitSession,
  enforcementForSnapshot,
  readEnforcement,
  recordGatewayUsageRisk,
  setEnforcement,
  type SetEnforcementInput,
} from "./owner-store/domains/abuse.js";
import {
  handleMobileRoute,
  type MobileRouteInput,
  snapshotDevices,
  noteDeviceKey,
} from "./owner-store/domains/devices.js";
import {
  handleUserAskReply,
  handleUserAskRoute,
  type UserAskRouteInput,
} from "./owner-store/domains/user-asks.js";
import {
  claudeCloudAccount,
  ensureTestClaudeCloudAccount,
  snapshotEngines,
} from "./owner-store/domains/engines.js";
import { isTestAccountOwner, testClaudeConfigured } from "./test-claude.js";
import { snapshotTimeZone } from "./owner-store/domains/schedules.js";
import type { StripeEvent } from "./billing/stripe.js";
import { stripeMoneyFacts } from "./billing/stripe-money.js";
import { BillingConfigError } from "./billing/plans.js";
import { capabilitySigningKey } from "./capability-signer.js";
import {
  type AgentMessageDeviceOutcome,
  type AgentStopDeviceOutcome,
  type AgentStopDeviceReceipt,
  CLOUD_CAPABILITIES,
  DEVICE_PRESENCE_CLOSE,
  DEVICE_PRESENCE_MAX_FRAME_BYTES,
  DEVICE_PRESENCE_PING_INTERVAL_MS,
  DEVICE_PRESENCE_STALE_AFTER_MS,
  DEVICE_PRESENCE_SUBPROTOCOL,
  type DeviceDestination,
  type DevicePresenceDeviceFrame,
  type DevicesResponse,
  DISPATCH_ACCEPTED_LEASE_MS,
  DISPATCH_CLAIM_LEASE_MS,
  DISPATCH_OFFER_WINDOW_MS,
  DISPATCH_RECONNECT_GRACE_MS,
  DEVICE_PRESENCE_RESTART_CLOSE_CODE,
  DISPATCH_PAYLOAD_TTL_MS,
  type DispatchError,
  type DispatchSummary,
  type DispatchState,
  PLACEMENT_PROTOCOL,
} from "@stella/contracts/turn-plane/placement";
import {
  canonicalDispatchPayloadJson,
  legacyDispatchPayloadJsons,
  sha256Hex,
} from "@stella/contracts/turn-plane/pairing-proof";
import type { OwnerEvent } from "@stella/contracts/turn-plane/owner-events";
import {
  decideDispatchPlacement,
  type DevicePresenceState,
  FAILOVER_REASON_PREFIX,
  isOwnScheduledWork,
  isTerminalDispatchState,
  MAX_DEVICE_ID_CHARS,
  MAX_DISPATCH_PAYLOAD_BYTES,
} from "./dispatch-policy.js";
import type { OwnerModelGrant } from "./owner-model-grants.js";
import { cloudAgentCaps, ownerModeEnabled } from "./selfhost/owner-mode.js";
import { gatewayCapabilities } from "./selfhost/discovery.js";
import { MemoryPolicyError } from "./memory-policy.js";
import type {
  MemoryPolicy,
  MemoryPolicyChange,
} from "@stella/contracts/turn-plane/memory-policy";
import {
  OWNER_FENCE_LEASE_TTL_MS,
  type OwnerFenceAssertInput,
  type OwnerFenceAssertResult,
  type OwnerFenceBeginInput,
  type OwnerFenceLeaseInput,
  type OwnerFenceRegisterResult,
  type OwnerFenceUnregisterInput,
  type OwnerFenceUnregisterResult,
} from "./owner-fence.js";
import type { AgentLogCalls } from "@stella/contracts/backend/agent-logs";
import { readMemoryPolicy } from "./owner-store/domains/home.js";
import { EMPTY_NATIVE_HISTORY_CURSOR } from "./native-state-checkpoint.js";
import type { ResolvedTurnState } from "./turn-state-registry.js";
import { agentSandboxId, agentTurnSessionId } from "./workspace.js";
import { newAgentThreadId } from "@stella/contracts/backend/agent-threads";
import { containerCapsEnabled } from "./container-cap.js";
import { initialInstanceSize } from "./instance-size.js";
import { sandboxClient } from "./sandbox-client.js";
import { isSlackConversationId } from "./slack/conversation-id.js";
import type {
  TurnStateOwnerOp,
  TurnStateOwnerResult,
} from "./turn-state-owner-routes.js";
import type {
  OwnerGateAdmitInput,
  OwnerGateAdmission,
  OwnerGateAdmissionWithLease,
  OwnerGateAdmitAgentStartInput,
  OwnerGateAdmitAgentStartResult,
  OwnerGateFenceLeaseRequest,
  OwnerGateSnapshotWithLease,
  PreclaimedAgentStart,
  DispatchRow,
  OwnerGateSubmitInput,
  OwnerGateCancelInput,
  OwnerGateWithdrawKeyInput,
  OwnerGateDispatchResult,
  OwnerGateStatusResult,
  AgentSpareBoot,
  AgentSpareClaim,
  AgentSpareClaudePrewarm,
  AgentSpareReturnDisposition,
  ReservedAgentSpare,
  SpareClaimRequest,
  SparePurpose,
  SpareTrigger,
} from "./owner-gate/types.js";
import {
  HEADER_PRESENCE_DEVICE_ID,
  HOSTING_BUDGET_MESSAGE,
  HOSTING_CAP_MESSAGE,
  HOSTING_DAILY_REQUEST_CAP,
  HOSTING_DAY_KEY,
  CODE_RESTART_KEY,
  AGENT_SPARE_KEY,
  AGENT_SPARE_UNREADY_TTL_MS,
  AGENT_SPARE_CLAIM_PREFIX,
  AGENT_SPARE_CLAIM_RETENTION_MS,
  AGENT_SPARE_WAKE_INTERVAL_MS,
  AGENT_START_PREFIX,
  AGENT_START_RETENTION_MS,
  AGENT_CONTAINER_USED_KEY,
  AGENT_SPARE_RECENT_USE_MS,
  AGENT_SPARE_CLAUDE_CHILD_KEY,
  AGENT_SPARE_CLAUDE_CHILD_TTL_MS,
  AGENT_KV_PRUNE_INTERVAL_MS,
  CODE_RESTART_EVERY_MS,
  OWNER_GATE_RUNNING_GRACE_MS,
  SNAPSHOT_TTL_MS,
  STEER_ACK_TIMEOUT_MS,
  LOCAL_AGENT_MESSAGE_ACK_TIMEOUT_MS,
} from "./owner-gate/constants.js";
import {
  type PresenceAttachment,
  presenceTag,
  deviceDestination,
  presenceGraceEndsAt,
} from "./owner-gate/presence.js";
import {
  withTimeout,
  OwnerGateSnapshotError,
  log,
  isRecord,
  executionUnavailableMessage,
  snapshotAllowsCloudSandbox,
  snapshotAllowsExecution,
  snapshotAdmissionRefusal,
  refuse,
  dispatchSummary,
  fail,
  trustedOwnerCaller,
} from "./owner-gate/support.js";
import { OwnerGateCloudDispatch } from "./owner-gate/cloud-dispatch.js";
import { armArchive, readArchivedDispatch } from "./owner-store/archive-routes.js";

// Existing clients treat completed as final. A failure, cancellation or 404
// can cause the runtime or Pi to offer the work to a different executor.
const retiredSummary = (dispatchId: string, key = "", conversationId = ""): DispatchSummary => ({
  dispatchId, idempotencyKey: key, conversationId, state: "completed",
  kind: "chat", subject: "cloud", ingress: "browser", revision: 1,
  fallbackReason: "dispatch-retired", createdAt: 0, updatedAt: 0,
});

export type {
  OwnerGateAdmitInput,
  OwnerGateRefusalCode,
  OwnerGateAdmission,
  OwnerGateAdmissionWithLease,
  OwnerGateAdmitAgentStartInput,
  OwnerGateAdmitAgentStartResult,
  OwnerGateFenceLeaseRequest,
  OwnerGateSnapshotWithLease,
  PreclaimedAgentStart,
  OwnerGateSubmitInput,
  OwnerGateCancelInput,
  OwnerGateWithdrawKeyInput,
  OwnerGateDispatchResult,
  OwnerGateStatusResult,
} from "./owner-gate/types.js";
export {
  HEADER_PRESENCE_DEVICE_ID,
  HEADER_DEVICE_REQUEST_MOBILE_ID,
  HEADER_DEVICE_REQUEST_ID,
  HEADER_DEVICE_REQUEST_METHOD,
} from "./owner-gate/constants.js";
export {
  OwnerGateSnapshotError,
  cloudAgentModelRefusal,
  cloudTurnRefusal,
  executionUnavailableMessage,
  snapshotAdmissionRefusal,
  snapshotAllowsExecution,
  snapshotAllowsCloudSandbox,
} from "./owner-gate/support.js";

const turnGrantId = (turnId: string): string => `turn:${turnId}`;

const CONVERSATION_SOCKET_REVOKE_TIMEOUT_MS = 5_000;

type AgentSpare = {
  sandboxId: string;
  reservedAt: number;
  threadId?: string;
  readyAt?: number;
};
type AgentSpareClaudeChild = {
  model: string;
  reasoningEffort: AgentSpareClaudePrewarm["reasoningEffort"];
  at: number;
};
type AgentSpareClaimRecord = {
  sandboxId: string;
  claimedAt: number;
  threadId?: string;
  readyAt?: number;
  disposition?: AgentSpareReturnDisposition;
};
type AgentStartAllocation = {
  turnId: string;
  ownerGeneration: string;
  conversationId: string;
  attemptGeneration: number;
  threadId: string;
  slotHolder: string;
  spareAttemptedByCaller: boolean;
  spareClaim?: AgentSpareClaim;
  acquiredSandboxId?: string;
  lease?: PreclaimedAgentStart["lease"];
  worldMemoryEmpty: boolean;
  createdAt: number;
};

const CLOSE_CAPABILITY_TIMEOUT_MS = 2_000;

/** When account deletion's Stripe close first failed; erased with everything else once it succeeds. */
const STRIPE_CLOSE_FAILING_SINCE_KEY = "deletionStripeCloseFailingSince";
/** How long Stripe may keep failing before the waiting erase logs an error line instead of an info line. */
const STRIPE_CLOSE_STUCK_MS = 60 * 60 * 1000;

const STORAGE_REPORT_COUNT_CAP = 2_000;

export class OwnerGate extends OwnerGateCloudDispatch {
  private testClaudeChecked = false;
  private readonly holderTurns = new Map<string, Promise<unknown>>();
  private lastAgentStartPrunedAt = 0;
  private lastAgentSpareClaimPrunedAt = 0;
  private agentSpareWokenAt: { sandboxId: string; at: number } | undefined;

  private async serialByHolder<T>(holder: string, work: () => Promise<T>): Promise<T> {
    if (!holder) return await work();
    const before = this.holderTurns.get(holder) ?? Promise.resolve();
    const turn = before.catch(() => undefined).then(work);
    const settled = turn.catch(() => undefined);
    this.holderTurns.set(holder, settled);
    try {
      return await turn;
    } finally {
      if (this.holderTurns.get(holder) === settled) this.holderTurns.delete(holder);
    }
  }

  private async ensureTestClaude(): Promise<void> {
    if (this.testClaudeChecked) return;
    if (!testClaudeConfigured(this.env)) {
      this.testClaudeChecked = true;
      return;
    }
    try {
      const ownerId = this.ownerId();
      if (await isTestAccountOwner(this.env, ownerId)) {
        const store = this.ownerStore();
        try {
          ensureTestClaudeCloudAccount(store.context(null));
        } finally {
          store.flush();
        }
      }
      this.testClaudeChecked = true;
    } catch (error) {
      log("error", "test_claude_account_failed", {
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }

  // The caller has armed a durable retry before passing work here. Each
  // mover acquires the shared per-owner memory slot before its first await.
  private runArchive(work: () => Promise<void>): void {
    this.ctx.waitUntil((async () => {
      try {
        await work();
      } catch (error) {
        log("error", "owner_archive_retry", { message: String(error) });
      } finally {
        this.ownerStore().flush();
        await this.scheduleAlarm(Date.now());
      }
    })());
  }

  private async finishDispatch(id: string, from?: DispatchState): Promise<void> {
    const row = this.dispatchRow(id);
    if (!row) return;
    if (!isTerminalDispatchState(row.state)) {
      await this.dispatchStatus(id);
    } else {
      if (from && (!await this.reportDeviceAgentSettled(row) || !await this.reportScheduledRunSettled(row, from))) {
        throw new Error("Placement settlement not yet acknowledged");
      }
      if (row.gate_held) await this.releaseGate(row);
    }
  }
  private ownerHost(): OwnerHost {
    return (this.ownerHostState ??= createGateHost({
      ownerId: () => this.ownerId(),
      env: this.env as unknown as Cloudflare.Env,
      snapshot: () => this.snapshot(),
      admit: (input) => this.admit(input),
      release: (input) => this.release(input),
      submit: (input) => this.submit(input),
      runArchive: (work) => this.runArchive(work),
      finishDispatch: (id, from) => this.finishDispatch(id, from),
      cancelDispatch: (input) => this.cancelDispatch(input),
      steerDispatch: (input) => this.steerDispatch(input),
      messageLocalAgent: (input) => this.messageLocalAgent(input),
      stopLocalAgent: (input) => this.stopLocalAgent(input),
      askDeviceConsent: (input) => this.askDeviceConsent(input.deviceId, input.requestedAt),
      isDeviceOnline: (deviceId) => this.liveSocket(deviceId) !== null,
      relayDeviceRequest: (input) => this.relayCloudDeviceRequest(input),
      devices: () => this.devices(),
      waitForDeviceSettle: (deviceId, maxWaitMs) =>
        this.waitForDeviceSettle(deviceId, maxWaitMs),
      homeChanged: (ownerGeneration, revision) =>
        this.homeContextCache().changed(ownerGeneration, revision),
      changeMemoryPolicy: (change) => this.changeMemoryPolicyForCall(change),
      applyOwnerEvents: (events) => this.applyOwnerEvents(events),
      purgeOwner: (mode, requestId) => this.purgeOwnerPass(mode, requestId),
      log,
    }));
  }
  protected claimScheduledStart(row: DispatchRow): string | null {
    if (row.ingress !== "schedule" || !isReflectionJob(row.idempotency_key)) return null;
    const store = this.ownerStore();
    try {
      const claim = claimReflectionStart(store.context(null), { jobId: row.idempotency_key });
      return claim.admitted ? null : "Always-on Stella was turned off before this Reflection started.";
    } finally {
      store.flush();
    }
  }

  ownerStore(): OwnerStore {
    return (this.ownerStoreState ??= new OwnerStore({
      ctx: this.ctx,
      env: this.env as unknown as Cloudflare.Env,
      ownerId: () => this.ownerId(),
      registry: this.backendRegistry(),
      host: this.ownerHost(),
      verifyToken: async (token) => {
        const verified = await verifyUserToken(
          token,
          this.env as unknown as Cloudflare.Env,
          () => this.sessionRevocations(),
        );
        return verified.ok ? verified.token : null;
      },
      log,
    }));
  }

  async applyOwnerEvents(events: OwnerEvent[]): Promise<void> {
    const ownerId = this.ownerId();
    const state = readOwnerState(this.ownerStore().context(null).db);
    if (state.closed) {
      // The account's own purge deletes its conversations, and each one reports conversation.deleted back here:
      // expected while it runs, so not an error. Anything else sent to a closed account still is.
      const ownPurge = state.purge !== null && events.every((event) => event.kind === "conversation.deleted");
      log(ownPurge ? "info" : "error", "owner_events_refused", {
        events: events.map((event) => `${event.kind}:${event.key}`).slice(0, 20),
        reason: "owner_closed",
      });
      return;
    }
    let generation: string | null = null;
    try {
      generation = (await this.snapshot()).ownerGeneration;
    } catch {
    }
    const current = events.filter(
      (event) =>
        event.ownerId === ownerId &&
        (generation === null || event.ownerGeneration === generation),
    );
    if (current.length < events.length) {
      log("error", "owner_events_refused", {
        events: events
          .filter((event) => !current.includes(event))
          .map((event) => `${event.kind}:${event.key}`),
        ownerGeneration: generation,
      });
    }
    const store = this.ownerStore();
    const wake = prepareDormant(store.context(null),'ownerEvents.apply',current);
    if(wake) await wake;
    const done = current.filter(event => event.kind === 'thread.completed').map(event => `owner-event:thread.completed:${event.key}`);
    const receipts = done.length ? await coldReceipts(store.context(null), done) : undefined;
    const effects = applyOwnerEventsToStore(store.context(null), current, receipts);
    store.flush();
    await this.flushScheduledJobs("owner_events", Date.now(), { fromObject: true });
    for (const event of current) {
      if (event.kind !== "turn.event" || !event.terminal) continue;
      const outcome = event.terminalStatus;
      if (
        outcome !== "completed" &&
        outcome !== "failed" &&
        outcome !== "canceled"
      )
        continue;
      await this.recordCloudDispatchTerminal({
        ownerGeneration: event.ownerGeneration,
        turnId: event.turnId,
        outcome,
        ...(event.resultJson ? { resultJson: event.resultJson } : {}),
        ...(event.errorMessage ? { errorMessage: event.errorMessage } : {}),
      });
    }
    for (const card of effects.cards)
      await this.ownerHost().postConversationCard(card);
  }

  async ownerRpc(input: {
    name: string;
    args: unknown;
    caller: OwnerCaller;
    capabilities?: string[];
    platform?: CostPlatform;
  }): Promise<RpcResponse> {
    const store = this.ownerStore();
    const { db } = store.context(input.caller);
    const state = savesContent(input.name) ? readOwnerState(db) : undefined;
    await this.ensureTestClaude();
    if (callerSessionRevoked(db, input.caller)) {
      return {
        ok: false,
        error: toBackendError(
          new RpcError(
            "UNAUTHENTICATED",
            "You were signed out. Sign in again to continue.",
          ),
        ),
      };
    }
    if (readOwnerState(db).closed) {
      return { ok: false, error: toBackendError(new RpcError("FORBIDDEN", "This account was deleted.")) };
    }
    if (state?.purge?.mode === "reset") return { ok: false, error: toBackendError(accountResettingError()) };
    noteCallerIdentity(db, input.caller);
    const response = await store.call(
      input.name,
      input.args,
      input.caller,
      input.capabilities ? ownerClient(input.capabilities, input.platform) : undefined,
      state?.generation,
    );
    if (response.ok && input.name === "memory.files.write") {
      this.clearWorldMemoryEmpty();
    }
    await this.flushScheduledJobs(input.name, Date.now());
    return response;
  }

  sessionRevocations(): SessionRevocations {
    return readSessionRevocations(this.ownerStore().context(null).db);
  }

  liveAccountRevocations(): SessionRevocations | null {
    return readLiveAccountRevocations(this.ownerStore().context(null).db);
  }

  async revokeSessions(revocation: SessionRevocation): Promise<void> {
    const response =
      "minIatMs" in revocation
        ? await this.ownerStore().internalCall("account.sessionsRevoked", {
            minIatMs: revocation.minIatMs,
            sessionIds: revocation.sessionIds,
          })
        : await this.ownerStore().internalCall("account.sessionRevoked", {
            sessionId: revocation.sessionId,
          });
    if (!response.ok) throw new Error(`Session revocation failed: ${response.error.message}`);
    if ("keepSockets" in revocation && revocation.keepSockets) return;
    const revocations = this.sessionRevocations();
    const now = Date.now();
    const closed = { live: 0, presence: 0, conversation: 0 };
    for (const socket of this.ownerStore().liveSockets()) {
      if (this.ownerStore().closeLiveIfRevoked(socket, revocations)) closed.live += 1;
    }
    for (const socket of this.sockets()) {
      const attachment = this.attachment(socket);
      if (attachment && sessionRevokedBy(revocations, attachment)) {
        await this.dropSocket(
          socket,
          attachment,
          DEVICE_PRESENCE_CLOSE.unauthorized,
          "session_revoked",
          now,
        );
        closed.presence += 1;
      }
    }
    const { db } = this.ownerStore().context(null);
    const sessions = this.env.ORCHESTRATOR_SESSIONS;
    const conversations = sessions
      ? conversationsWithSockets(db, now).map((id) => ({ id, stub: releasingStub(sessions.getByName(id)) }))
      : [];
    await Promise.all(
      conversations.map(async ({ id, stub }) => {
        try {
          const result = await withTimeout(
            stub.closeRevokedSockets(revocations),
            CONVERSATION_SOCKET_REVOKE_TIMEOUT_MS,
            "Conversation socket revocation timed out.",
          );
          closed.conversation += result.closed;
          if (result.open === 0) forgetConversationSocket(db, id);
        } catch (error) {
          log("error", "conversation_socket_revoke_failed", {
            conversationId: id,
            message: error instanceof Error ? error.message : String(error),
          });
        }
      }),
    );
    log("info", "owner_sessions_revoked", {
      kind: "minIatMs" in revocation ? "all" : "session",
      conversations: conversations.length,
      closed,
    });
  }

  noteConversationSocket(conversationId: string): SessionRevocations {
    noteConversationSocket(this.ownerStore().context(null).db, conversationId, Date.now());
    return this.sessionRevocations();
  }

  /** For reports that must not open the store or apply a migration. */
  private plainReader(): OwnerDbReader {
    const { sql } = this.ctx.storage;
    return {
      all: (query, ...params) => sql.exec(query, ...params).toArray() as never,
      one: (query, ...params) => (sql.exec(query, ...params).toArray()[0] ?? null) as never,
    };
  }

  async driveObjectReport(page: DriveObjectPage) {
    if (!this.env.DRIVE) throw new Error("Drive storage unavailable");
    const { sql } = this.ctx.storage;
    const route = () => sql.exec("SELECT 1 FROM sqlite_master WHERE type='table' AND name='catalog_routes'").toArray().length
      ? sql.exec<{ incarnation: string; ticket: number }>("SELECT incarnation, ticket FROM catalog_routes WHERE scope = '*'").toArray()[0]
      : undefined;
    const active = route();
    const result = active
      ? await driveStore({ env: this.env as Cloudflare.Env, db: this.plainReader() }, active.incarnation).driveObjectReport(active.incarnation, active.ticket, page)
      : await driveObjects(sql, this.env.DRIVE, page);
    if (route()?.incarnation !== active?.incarnation) throw new Error("Drive moved during report; retry this page.");
    return result;
  }

  historyStorageReport(page: HistoryPage) {
    return historyStorage(this.ctx.storage.sql, page);
  }

  async repairDeletedContent(): Promise<{ queued: boolean }> {
    const ctx = this.ownerStore().context(null);
    const state = readOwnerState(ctx.db);
    if (state.purge || state.closed) return { queued: false };
    ctx.jobs.schedule(REPAIR_DELETED, ctx.now, { approvedGeneration: state.generation }, { id: REPAIR_DELETED });
    await this.scheduleAlarm(ctx.now);
    return { queued: true };
  }

  /** Moves one account to the next storage stage, lets go of the rows a stage kept, or pauses and resumes its mover. */
  async storageStage(stage: StorageStage, action: StageAction, minutes?: number): Promise<{ changed: boolean; stages: ReturnType<typeof storageStages> }> {
    const ctx = this.ownerStore().context(null);
    const until = minutes === undefined ? null : ctx.now + minutes * 60_000;
    const changed =
      action === "start" ? startStage(ctx, stage, until).started
      : action === "release" ? releaseStage(ctx, stage).released
      : action === "extend" ? extendStage(ctx, stage, until).changed
      : pauseStage(ctx, stage, action === "pause", until).changed;
    log("info", "owner_storage_stage", { ownerId: this.ownerId(), stage, action, changed, bytes: this.ctx.storage.sql.databaseSize });
    await this.scheduleAlarm(ctx.now);
    return { changed, stages: storageStages(ctx.db) };
  }

  /** Takes this account's histories and events out of the small stores Worker, so an older release can open it. */
  async storesBack(pause = false): Promise<{ changed: boolean; stores: ReturnType<typeof storesHome> }> {
    const ctx = this.ownerStore().context(null);
    const { changed } = pause ? pauseMovingBack(ctx) : startMovingBack(ctx);
    log("info", "owner_stores_back", { ownerId: this.ownerId(), changed, pause });
    await this.scheduleAlarm(ctx.now);
    return { changed, stores: storesHome(ctx.db, ctx.storage.kv) };
  }

  eventPagesReport() {
    return keptEventPages(this.ownerStore().context(null));
  }

  contentStorageReport(page: ContentPage) {
    return contentStorage(this.ctx.storage.sql, page);
  }

  async storageReport(): Promise<{
    databaseBytes: number;
    tables: Array<{ name: string; rows: number; rowsExact: boolean }>;
    jobs: Array<{ kind: string; count: number; nextRunAt: number }>;
    jobsCapped: boolean;
    alarmAt: number | null;
    stages: ReturnType<typeof storageStages>;
    stores: ReturnType<typeof storesHome>;
  }> {
    this.ensureSchema();
    this.ownerStore().ensureSchema();
    const sql = this.ctx.storage.sql;
    const names = sql
      .exec<{ name: string; sql: string | null }>(
        "SELECT name, sql FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%'",
      )
      .toArray();
    const quote = (name: string) => `"${name.replaceAll('"', '""')}"`;
    // A virtual table (FTS) may answer either query by scanning; its shadow tables are listed and sized instead.
    const tables = names.filter(({ sql: ddl }) => !/^\s*CREATE\s+VIRTUAL\b/iu.test(ddl ?? "")).map(({ name, sql: ddl }) => {
      if (!/\bWITHOUT\s+ROWID\b/iu.test(ddl ?? "")) {
        // Two subqueries: SQLite seeks for a lone MIN or MAX, but scans the table for both in one SELECT.
        const span = sql
          .exec<{ lo: number | null; hi: number | null }>(
            `SELECT (SELECT rowid FROM ${quote(name)} ORDER BY rowid LIMIT 1) AS lo,
                    (SELECT rowid FROM ${quote(name)} ORDER BY rowid DESC LIMIT 1) AS hi`,
          )
          .one();
        const rows = span.lo === null || span.hi === null ? 0 : span.hi - span.lo + 1;
        return { name, rows, rowsExact: rows <= 1 };
      }
      const counted = sql
        .exec<{ n: number }>(
          `SELECT COUNT(*) AS n FROM (SELECT 1 FROM ${quote(name)} LIMIT ${STORAGE_REPORT_COUNT_CAP + 1})`,
        )
        .one().n;
      return { name, rows: counted, rowsExact: counted <= STORAGE_REPORT_COUNT_CAP };
    });
    tables.sort((a, b) => b.rows - a.rows);
    const jobs = sql
      .exec<{ kind: string; count: number; next_run_at: number }>(
        `SELECT kind, COUNT(*) AS count, MIN(run_at) AS next_run_at
           FROM (SELECT kind, run_at FROM owner_jobs ORDER BY run_at LIMIT ${STORAGE_REPORT_COUNT_CAP})
          GROUP BY kind`,
      )
      .toArray()
      .map((row) => ({ kind: row.kind, count: row.count, nextRunAt: row.next_run_at }));
    return {
      databaseBytes: sql.databaseSize,
      tables,
      jobs,
      jobsCapped: jobs.reduce((sum, job) => sum + job.count, 0) >= STORAGE_REPORT_COUNT_CAP,
      alarmAt: await this.ctx.storage.getAlarm(),
      stages: storageStages(this.ownerStore().context(null).db),
      stores: storesHome(this.ownerStore().context(null).db, this.ctx.storage.kv),
    };
  }

  async claudeSessionCommit(input: {
    staged: unknown;
    caller: OwnerCaller;
  }): Promise<RpcResponse> {
    const store = this.ownerStore();
    const { db } = store.context(input.caller);
    if (callerSessionRevoked(db, input.caller)) {
      return {
        ok: false,
        error: toBackendError(
          new RpcError(
            "UNAUTHENTICATED",
            "You were signed out. Sign in again to continue.",
          ),
        ),
      };
    }
    noteCallerIdentity(db, input.caller);
    const response = await store.internalCall(
      "claudeSessions.commitStaged",
      input.staged,
    );
    await this.flushScheduledJobs("claudeSessions.commitStaged", Date.now());
    return response;
  }

  async drivePrepareDirectPut(input: {
    direct: unknown;
    caller: OwnerCaller;
  }): Promise<RpcResponse> {
    return await this.driveDirectPutStep("drive.prepareDirectPut", input);
  }

  async driveCommitDirectPut(input: {
    direct: unknown;
    caller: OwnerCaller;
  }): Promise<RpcResponse> {
    return await this.driveDirectPutStep("drive.commitDirectPut", input);
  }

  private async driveDirectPutStep(
    name: "drive.prepareDirectPut" | "drive.commitDirectPut",
    input: { direct: unknown; caller: OwnerCaller },
  ): Promise<RpcResponse> {
    const store = this.ownerStore();
    const { db } = store.context(input.caller);
    if (callerSessionRevoked(db, input.caller)) {
      return {
        ok: false,
        error: toBackendError(
          new RpcError(
            "UNAUTHENTICATED",
            "You were signed out. Sign in again to continue.",
          ),
        ),
      };
    }
    noteCallerIdentity(db, input.caller);
    const response = await store.internalCall(name, input.direct);
    await this.flushScheduledJobs(name, Date.now());
    return response;
  }

  async linkedFileCopiesAllowed(sessions: { id: string; expiresAt: string; createdAt: string }[]): Promise<boolean> {
    return multipleSignedInClients(this.ownerStore().context(null), sessions);
  }

  async ownerInternal(input: {
    name: string;
    args: unknown;
    ownerGeneration: string;
    crew?: OwnerCrewScope;
  }): Promise<RpcResponse> {
    const crew = input.crew;
    if (crew !== undefined) {
      const refused = crewRefusal(crew, input.name);
      if (refused) return { ok: false, error: toBackendError(new RpcError("FORBIDDEN", refused)) };
    }
    return await this.#atOwnerGeneration(input.ownerGeneration, input.name, async () => {
      if (crew && !crew.space.startsWith("crew:unplaced-") && !this.#adoptedCrewSpaces.has(`${crew.space}\0${crew.home}`)) {
        const adopted = await this.ownerStore().internalCall("drive.adoptCrewSpace", {}, crew);
        if (!adopted.ok) return adopted;
        this.#adoptedCrewSpaces.add(`${crew.space}\0${crew.home}`);
      }
      return await this.ownerStore().internalCall(input.name, input.args, crew);
    });
  }

  #adoptedCrewSpaces = new Set<string>();

  async ownerCredential(input: {
    kind: OwnerCredentialKind;
    args: unknown;
    ownerGeneration: string;
  }): Promise<RpcResponse> {
    return await this.#atOwnerGeneration(input.ownerGeneration, `credential:${input.kind}`, () =>
      this.ownerStore().credentialCall(input.kind, input.args),
    );
  }

  async #atOwnerGeneration(
    ownerGeneration: string,
    name: string,
    run: () => Promise<RpcResponse>,
  ): Promise<RpcResponse> {
    let current: string;
    try {
      current = (await this.snapshot()).ownerGeneration;
    } catch (error) {
      log("error", "owner_internal_snapshot_failed", {
        name,
        message: error instanceof Error ? error.message : String(error),
      });
      return {
        ok: false,
        error: toBackendError(
          new RpcError("UNAVAILABLE", "Owner state is unavailable."),
        ),
      };
    }
    const owner = readOwnerState(this.ownerStore().context(null).db);
    if (owner.closed && owner.purge === null) {
      return { ok: false, error: toBackendError(new RpcError("FORBIDDEN", "This account was deleted.")) };
    }
    if (current !== ownerGeneration) {
      return {
        ok: false,
        error: toBackendError(
          new RpcError(
            "CONFLICT",
            "This request is from before your cloud data was reset.",
            {
              reason: "owner_generation_stale",
            },
          ),
        ),
      };
    }
    const response = await run();
    if (!response.ok && isUnknownOperation(response.error)) await this.#restartOnNewerCode(name);
    await this.flushScheduledJobs(name, Date.now(), { fromObject: true });
    return response;
  }

  /**
   * A caller asked for an operation this gate's code doesn't have, so a deploy
   * hasn't reached this instance yet; it would keep the old code until it next
   * sleeps. Restarting puts it on the deployed code and the caller's retry
   * lands there. Rate-limited, so a caller that is simply wrong can't keep the
   * owner restarting.
   */
  async #restartOnNewerCode(name: string): Promise<void> {
    const last = this.ctx.storage.kv.get<number>(CODE_RESTART_KEY) ?? 0;
    if (Date.now() - last < CODE_RESTART_EVERY_MS) return;
    this.ctx.storage.kv.put(CODE_RESTART_KEY, Date.now());
    await this.ctx.storage.sync();
    log("error", "owner_gate_code_outdated", {
      name,
      version: (this.env as { CF_VERSION_METADATA?: WorkerVersionMetadata }).CF_VERSION_METADATA?.id ?? null,
    });
    this.ctx.abort("This owner's code was superseded by a deploy.");
  }

  async homeControl(input: {
    op: HomeControlOp;
    body: { ownerGeneration: string } & Record<string, unknown>;
  }): Promise<RpcResponse> {
    if (!isHomeControlOp(input.op)) {
      return {
        ok: false,
        error: toBackendError(new RpcError("NOT_FOUND", `Unknown home operation ${String(input.op)}.`)),
      };
    }
    // The epoch read here is what the turn's model calls are allowed with, and an erase under way refuses them all.
    if (input.op === "memory.context") await this.memoryPolicy().settled();
    const response = await this.ownerInternal({
      name: input.op,
      args: input.body,
      ownerGeneration: input.body.ownerGeneration,
    });
    if (
      response.ok &&
      input.op === "memory.legacyImport" &&
      typeof (response.value as { imported?: unknown } | undefined)?.imported === "number" &&
      ((response.value as { imported: number }).imported > 0)
    ) {
      this.clearWorldMemoryEmpty();
    }
    return response;
  }

  async markWorldMemoryWritten(): Promise<void> {
    this.clearWorldMemoryEmpty();
  }

  async purgeOwnerData(input: {
    mode: OwnerPurgeMode;
  }): Promise<{ pending: string[]; progressed: boolean; retryAt?: number }> {
    const pending: string[] = [];
    let progressed = false;
    // The earliest time a domain that only waits wants its next pass; dropped once any pending domain has no time.
    let retryAt: number | undefined;
    let untimed = false;
    for (const [domain, purge] of this.backendRegistry().purges) {
      const result = await this.billingWrite((ctx) => purge(ctx, input.mode));
      if (!result.pending) continue;
      pending.push(domain);
      if (result.progressed) progressed = true;
      if (result.retryAt === undefined) untimed = true;
      else retryAt = Math.min(retryAt ?? Number.POSITIVE_INFINITY, result.retryAt);
    }
    this.invalidatePresenceCache();
    this.invalidateDispatchDeadlines();
    this.invalidateAlarmAndPendingCaches();
    return { pending, progressed, ...(!untimed && retryAt !== undefined ? { retryAt } : {}) };
  }

  private ownerClosed(): boolean {
    return readOwnerState(this.ownerStore().context(null).db).closed;
  }

  async eraseOwnerDatabase(): Promise<{ done: boolean; waiting?: "stripe" }> {
    const store = this.ownerStore();
    // The billing tables hold the only record of the Stripe customer, and with it any subscription still charging.
    // Close it in Stripe before a single row goes; while Stripe fails, the erase waits and deletes nothing.
    const state = readOwnerState(store.context(null).db);
    if (!state.closed || state.purge?.mode !== "delete") {
      throw new Error("Refusing to erase the account database: this account is not being deleted.");
    }
    if (!(await this.stripeClosedForErase())) return { done: false, waiting: "stripe" };
    const progress = await eraseClosedOwner(this.ctx.storage);
    invalidateOwnerState(store.context(null).db);
    store.changed();
    this.homeContextState = undefined;
    this.memoryPolicyState = undefined;
    this.invalidatePresenceCache();
    this.invalidateDispatchDeadlines();
    this.invalidateAlarmAndPendingCaches();
    log("info", "owner_database_erase_pass", {
      done: progress.done,
      rows: progress.rows,
      keys: progress.keys,
      tables: progress.tables.slice(0, 40),
    });
    return { done: progress.done };
  }

  private async stripeClosedForErase(): Promise<boolean> {
    try {
      await this.closeBilling();
      this.ctx.storage.kv.delete(STRIPE_CLOSE_FAILING_SINCE_KEY);
      return true;
    } catch (error) {
      const now = Date.now();
      const since = this.ctx.storage.kv.get<number>(STRIPE_CLOSE_FAILING_SINCE_KEY) ?? now;
      if (since === now) this.ctx.storage.kv.put(STRIPE_CLOSE_FAILING_SINCE_KEY, now);
      // Stripe's status and error code only: its message can name the customer.
      const stripe = error instanceof Error && error.name === "StripeError" ? (error as Error & { status?: number; code?: string }) : null;
      const fields = { failingForMs: now - since, stripeStatus: stripe?.status, stripeCode: stripe?.code };
      if (now - since >= STRIPE_CLOSE_STUCK_MS) log("error", "owner_deletion_stripe_close_stuck", fields);
      else log("info", "owner_deletion_stripe_close_failed", fields);
      return false;
    }
  }

  async issueSessionCapability(
    request: SessionCapabilityRequest,
  ): Promise<BillingControlResult<GatewaySessionCapabilityResponse>> {
    const now = Date.now();
    let deviceAdmission: DeviceKeyAdmission;
    try {
      deviceAdmission = await admitDeviceKey(
        this.env.DB,
        {
          deviceKeyHash: request.deviceKeyHash,
          ...(request.devicePqKey ? { hybrid: request.devicePqKey } : {}),
        },
        now,
        this.env,
      );
    } catch (error) {
      log("error", "device_key_admission_unavailable", {
        ownerId: this.ownerId(),
        message: error instanceof Error ? error.message : String(error),
      });
      return { ok: false, status: null, code: null, retryable: true };
    }
    if (!deviceAdmission.ok) {
      log("error", "device_key_refused", { ownerId: this.ownerId(), reason: deviceAdmission.reason });
      return { ok: false, status: 400, code: "dpop_invalid", retryable: false };
    }
    if (
      typeof request.sessionId === "string" &&
      callerSessionRevoked(this.ownerStore().context(null, now).db, {
        sessionId: request.sessionId,
        ...(Number.isSafeInteger(request.sessionIssuedAtMs)
          ? { issuedAtMs: request.sessionIssuedAtMs }
          : {}),
      })
    ) {
      return { ok: false, status: 403, code: "sign_in_required", retryable: false };
    }
    if (this.ownerClosed()) {
      return { ok: false, status: 403, code: "sign_in_required", retryable: false };
    }
    const paying = billingPaying(this.ownerStore().context(null, now));
    let snapshot: OwnerSnapshot;
    try {
      snapshot = await this.snapshot({ now });
    } catch {
      return { ok: false, status: null, code: null, retryable: true };
    }
    const admission = await this.billingWrite((ctx) =>
      admitSession(ctx, { ...request, paying, snapshot }),
    );
    if (!admission.ok) return admission;
    noteDeviceKey(this.ownerStore().context(null, now), request.deviceKeyHash);
    const { ownerGeneration, identityLevel } = admission.body;
    if (!paying) {
      try {
        await this.billingWrite((ctx) =>
          settleFreeComputer(ctx, {
            deviceKeyHash: request.deviceKeyHash,
            ...(request.machine ? { machine: request.machine } : {}),
            standing: freeComputerStanding(ctx),
            final: true,
            source: "session",
          }),
        );
      } catch (error) {
        log("error", "free_computer_settle_failed", {
          ownerId: this.ownerId(),
          message: error instanceof Error ? error.message.slice(0, 200) : String(error).slice(0, 200),
        });
        return { ok: false, status: null, code: null, retryable: true };
      }
    }
    const jti = crypto.randomUUID();
    const expiresAt =
      (Math.floor(now / 1000) +
        Math.ceil(GATEWAY_SESSION_CAPABILITY_TTL_MS / 1000)) *
      1000;
    const holder = request.deviceKeyHash;
    const grant = await this.serialByHolder(holder, async () => {
      const replaced = await this.closeReplacedCapabilities(holder, ownerGeneration, now);
      return await this.billingWrite((ctx) => {
        recordBillingIdentity(ctx, { identityLevel });
        return reserveSessionGrant(ctx, {
          jti,
          expiresAt,
          holder,
          replaced,
          ...(request.minimumMicroCents !== undefined ? { minimumMicroCents: request.minimumMicroCents } : {}),
        });
      });
    });
    const signed = await signCapability(
      {
        iss: GATEWAY_CAPABILITY_ISSUERS.cloudBuilder,
        sub: this.ownerId(),
        jti,
        gen: ownerGeneration,
        dpk: request.deviceKeyHash,
        ...(deviceAdmission.pqKeyHash ? { dpq: deviceAdmission.pqKeyHash } : {}),
        kind: "session",
        ledgerScope: "owner-relay-v2",
        audience: grant.audience,
        budgetMicroCents: grant.budgetMicroCents,
        ...(grant.usageLimit ? { usageLimit: grant.usageLimit.reason } : {}),
        ...(grant.usageLimit?.cause ? { usageCause: grant.usageLimit.cause } : {}),
        ...(grant.lighterModelUntil !== null ? { lighterUntil: grant.lighterModelUntil } : {}),
      },
      await capabilitySigningKey(this.env),
      { ttlMs: GATEWAY_SESSION_CAPABILITY_TTL_MS, now },
    );
    return {
      ok: true,
      body: {
        capability: signed.token,
        expiresAt: signed.claims.exp * 1000,
        audience: grant.audience,
        budgetMicroCents: grant.budgetMicroCents,
        identityLevel: grant.identityLevel,
      },
    };
  }

  private async closeReplacedCapabilities(
    holder: string,
    generation: string,
    now: number,
  ): Promise<ReplacedGrant[]> {
    const control = this.env.MODEL_GATEWAY_CONTROL as unknown as
      | { closeSessionCapability(args: GatewayCapabilityCloseRequest): Promise<GatewayCapabilityCloseResult> }
      | undefined;
    if (!control || !holder) return [];
    const open = openHolderGrants(this.ownerStore().context(null, now), holder);
    if (open.length === 0) return [];
    const closed = await Promise.allSettled(
      open.map(async (grant): Promise<ReplacedGrant> => {
        const result = await Effect.runPromise(
          Effect.tryPromise({
            try: () =>
              control.closeSessionCapability({
                jti: grant.jti,
                budgetMicroCents: grant.budget,
                expiresAt: grant.expiresAt,
                ownerId: this.ownerId(),
                generation,
              }),
            catch: (error) => error,
          }).pipe(
            Effect.timeoutOrElse({
              duration: CLOSE_CAPABILITY_TIMEOUT_MS,
              orElse: () => Effect.fail(new Error("timed out")),
            }),
          ),
        );
        return { jti: grant.jti, keepMicroCents: result.spentMicroCents + result.reservedMicroCents };
      }),
    );
    const failed = closed.filter((result) => result.status === "rejected");
    if (failed.length > 0) {
      log("error", "session_capability_close_failed", {
        ownerId: this.ownerId(),
        failed: failed.length,
        message: String((failed[0] as PromiseRejectedResult).reason).slice(0, 200),
      });
    }
    return closed.flatMap((result) => (result.status === "fulfilled" ? [result.value] : []));
  }

  async applyGatewayUsage(
    events: GatewayUsageEvent[],
  ): Promise<UsageBatchResult> {
    return await this.billingWrite((ctx) => {
      const settled = applyGatewayUsage(ctx, events);
      const accepted = events.filter((event) =>
        settled.accepted.includes(event.requestId),
      );
      recordGatewayUsageRisk(ctx, accepted, billingAccess(ctx).identityLevel);
      return settled;
    });
  }

  async ownerEnforcement(): Promise<OwnerEnforcementState> {
    return readEnforcement(this.ownerStore().context(null));
  }

  async setOwnerEnforcement(
    input: SetEnforcementInput,
  ): Promise<OwnerEnforcementState> {
    return await this.billingWrite((ctx) => setEnforcement(ctx, input));
  }

  async abuseState(): Promise<ReturnType<typeof abuseState>> {
    return abuseState(this.ownerStore().context(null));
  }

  async applyStripeEvent(event: StripeEvent): Promise<void> {
    // A deleted account keeps no billing state. Stripe still sends events for it (a dispute or refund on an old
    // payment, the subscription ending when the customer is deleted); they are acknowledged and dropped.
    if (this.ownerClosed()) {
      const money = stripeMoneyFacts(event);
      // Money still moving for a deleted account (a dispute with a deadline, a payment that landed while it
      // closed) needs a person: it is logged loudly with Stripe's own ids, never the owner's or customer's.
      if (money) log("error", "stripe_money_event_for_deleted_account", money);
      else log("info", "stripe_event_for_deleted_account", { type: event.type, id: event.id });
      return;
    }
    await this.billingWrite((ctx) => applyStripeEvent(ctx, event));
  }

  async billingAccess(): Promise<BillingAccess> {
    return billingAccess(this.ownerStore().context(null));
  }

  async billingAccessForCaller(
    caller: OwnerCaller,
  ): Promise<{ ok: true; access: BillingAccess } | { ok: false; revoked: true }> {
    const ctx = this.ownerStore().context(caller);
    if (callerSessionRevoked(ctx.db, caller)) {
      return { ok: false, revoked: true };
    }
    return { ok: true, access: billingAccess(ctx) };
  }

  async reconcileVastCost(input: VastActual): Promise<number | null> {
    return await this.billingWrite((ctx) => reconcileVastCost(ctx, input));
  }

  async reserveGpu(input: GpuReservation): ReturnType<typeof reserveGpu> {
    return await this.billingWrite((ctx) => reserveGpu(ctx, input));
  }

  async settleGpu(input: GpuSettlement): Promise<ReturnType<typeof settleGpu>> {
    return await this.billingWrite((ctx) => settleGpu(ctx, input));
  }

  async reserveSpend(
    input: Parameters<typeof reserveSpend>[1] & { requireCloudSandbox?: boolean },
  ): Promise<SpendReservation & { cloudSandbox: boolean }> {
    const { requireCloudSandbox, ...reservation } = input;
    return await this.billingWrite((ctx) => {
      const cloudSandbox = cloudSandboxAccess(ctx).enabled;
      if (requireCloudSandbox && !cloudSandbox) {
        return {
          ...billingAccess(ctx),
          reserved: false,
          reservedMicroCents: 0,
          cloudSandbox,
          message: CLOUD_SANDBOX_SUBSCRIPTION_REQUIRED_MESSAGE,
        };
      }
      return { ...reserveSpend(ctx, reservation), cloudSandbox };
    });
  }

  async settleSpend(input: Parameters<typeof settleSpend>[1]): Promise<{ charged: boolean }> {
    return await this.billingWrite((ctx) => settleSpend(ctx, input));
  }

  async releaseSpend(id: string): Promise<void> {
    await this.billingWrite((ctx) => releaseSpend(ctx, id));
  }

  async cancelSpend(id: string): Promise<void> {
    await this.billingWrite((ctx) => cancelSpend(ctx, id));
  }

  async settleHosting(input: {
    receiptId: string;
    sku: "dynamic-worker" | "static-site";
    requests: number;
    cpuMs: number;
  }): Promise<{ serving: boolean; message: string }> {
    const requests = Math.max(0, Math.floor(input.requests));
    const cpuMs = Math.max(0, Math.round(input.cpuMs));
    const day = new Date().toISOString().slice(0, 10);
    const counted = this.ctx.storage.kv.get<{ day: string; requests: number }>(HOSTING_DAY_KEY);
    const today = (counted?.day === day ? counted.requests : 0) + requests;
    this.ctx.storage.kv.put(HOSTING_DAY_KEY, { day, requests: today });
    const microCents = hostingCostMicroCents({ requests, cpuMs });
    const access = await this.billingWrite((ctx) => {
      settleSpend(ctx, {
        receiptId: input.receiptId,
        chargeMicroCents: microCents,
        cost: {
          id: input.receiptId,
          category: "hosting",
          provider: "cloudflare",
          sku: input.sku,
          quantity: { requests, cpuMs },
          providerCostMicroCents: microCents,
          basis: "estimated",
          outcome: "succeeded",
          tariffVersion: TARIFF_VERSION,
        },
      });
      return billingAccess(ctx);
    });
    return this.hostingVerdict(access.allowed, today);
  }

  async hostingStatus(): Promise<{ serving: boolean; message: string }> {
    const day = new Date().toISOString().slice(0, 10);
    const counted = this.ctx.storage.kv.get<{ day: string; requests: number }>(HOSTING_DAY_KEY);
    return this.hostingVerdict(
      billingAccess(this.ownerStore().context(null)).allowed,
      counted?.day === day ? counted.requests : 0,
    );
  }

  private hostingVerdict(allowed: boolean, requestsToday: number): { serving: boolean; message: string } {
    if (requestsToday > HOSTING_DAILY_REQUEST_CAP) return { serving: false, message: HOSTING_CAP_MESSAGE };
    return allowed ? { serving: true, message: "" } : { serving: false, message: HOSTING_BUDGET_MESSAGE };
  }

  async setBillingPlan(input: {
    plan?: BillingPlan;
    usageMode?: "default" | "unlimited";
    resetUsage?: boolean;
    spendAllowance?: boolean;
    nearLimit?: boolean;
    complimentary?: boolean;
  }): Promise<void> {
    await this.billingWrite((ctx) => setAdminPlan(ctx, input));
  }

  async freeComputer(): Promise<ReturnType<typeof readFreeComputer>> {
    return readFreeComputer(this.ownerStore().context(null).db);
  }

  async grantFreeComputer(actor: string): Promise<void> {
    await this.billingWrite((ctx) => grantFreeComputer(ctx, actor));
  }

  async grantBillingCredit(input: { grantId: string; amountCents: number; note: string }): Promise<{ granted: boolean }> {
    return await this.billingWrite((ctx) => grantAdminCredit(ctx, input));
  }

  async billingCosts(query: OwnerCostQuery): Promise<OwnerCostReport> {
    return ownerCostReport(this.ownerStore().context(null), query);
  }

  async exportBillingCosts(): Promise<{ exported: number; remaining: boolean }> {
    return await this.billingWrite((ctx) => exportCostDaily(ctx));
  }

  /**
   * Expires every open checkout and deletes the Stripe customer, which cancels its subscriptions. Safe to repeat:
   * once done it clears the customer id and makes no further Stripe requests.
   */
  async closeBilling(): Promise<void> {
    await closeStripeAccount(this.ownerStore().context(null));
  }

  async mobileRoute(
    input: MobileRouteInput,
  ): Promise<{ status: number; json: string }> {
    const result = await this.billingWrite((ctx) =>
      handleMobileRoute(ctx, input),
    );
    return { status: result.status, json: JSON.stringify(result.body) };
  }

  async userAskRoute(
    input: UserAskRouteInput,
  ): Promise<{ status: number; json: string }> {
    const result = await this.billingWrite((ctx) =>
      handleUserAskRoute(ctx, input),
    );
    return { status: result.status, json: JSON.stringify(result.body) };
  }

  async userAskReply(input: {
    askId: string;
    body: Record<string, unknown>;
  }): Promise<{ status: number; json: string }> {
    const result = await this.billingWrite((ctx) =>
      handleUserAskReply(ctx, input),
    );
    return { status: result.status, json: JSON.stringify(result.body) };
  }

  async setDeletionHold(hold: boolean): Promise<void> {
    await this.billingWrite((ctx) => setDeletionHold(ctx.db, hold));
  }

  async deletionStatus(): Promise<{ closed: boolean; purging: boolean }> {
    const state = readOwnerState(this.ownerStore().context(null).db);
    return { closed: state.closed, purging: state.purge !== null };
  }

  async stopRenewal(): Promise<void> {
    await this.billingWrite((ctx) => stopStripeRenewal(ctx));
  }

  async closeOwner(): Promise<{ pending: string[] }> {
    await this.billingWrite((ctx) => beginOwnerPurge(ctx, "delete"));
    await this.closeBilling();
    // The purge runs in this object's own drain (started by the write above, backed by the alarm), not inside the
    // caller's request: one account whose purge is slow or stuck must not hold up the deletion sweep behind it.
    const store = this.ownerStore();
    const { purge } = readOwnerState(store.context(null).db);
    store.flush();
    return { pending: purge ? ["owner"] : [] };
  }

  async homeContext(
    ownerGeneration: string,
    fenceGeneration: string,
  ): Promise<OwnerHomeContext> {
    const context = await this.homeContextCache().load({
      ownerGeneration,
      builtins: await builtinSkillsVersion(),
      assertPolicy: (policy) =>
        this.memoryPolicy().assert(policy, fenceGeneration),
      fetch: async () => {
        if (!this.env.AGENT_HOME)
          throw new Error("Cloud home bucket unavailable");
        const store = new CloudHomeStore(this.env.AGENT_HOME, {
          ownerId: this.ownerId(),
          ownerGeneration,
          control: (op, body) => this.homeControl({ op, body }),
        });
        const [memory, skills] = await Promise.all([
          store.getMemoryContext(),
          store.loadSkillCatalog("orchestrator"),
        ]);
        return { memory, skills };
      },
    });
    return this.isWorldMemoryEmpty()
      ? { ...context, worldMemoryEmpty: true }
      : context;
  }

  async registerConversationReader(args: {
    ownerId: string;
    ownerGeneration: string;
    conversationId: string;
    readerId: string;
  }): Promise<void> {
    if (args.ownerId !== this.ownerId())
      throw new MemoryPolicyError("OWNER_MISMATCH", 403);
    await this.modelGrants().registerReader({
      conversationId: args.conversationId,
      readerId: args.readerId,
    });
  }

  async acquireModelGrant(args: {
    ownerId: string;
    ownerGeneration: string;
    conversationId: string;
    readerId: string;
    turnId: string;
    leaseId: string;
    fenceGeneration: string;
    policy: MemoryPolicy;
  }): Promise<OwnerModelGrant> {
    if (
      args.ownerId !== this.ownerId() ||
      args.ownerGeneration !== args.policy.ownerGeneration
    )
      throw new MemoryPolicyError("OWNER_MISMATCH", 403);
    const sessions = this.env.ORCHESTRATOR_SESSIONS;
    if (!sessions) throw new Error("Conversation execution is not configured.");
    const lease = await this.ownerFence().assert({
      ownerId: args.ownerId,
      ownerGeneration: args.ownerGeneration,
      generation: args.fenceGeneration,
      leaseId: args.leaseId,
    });
    if (!lease.ok) throw new MemoryPolicyError("OWNER_FENCE_CHANGED");
    return await this.issueModelGrant({ ...args, expiresAt: lease.expiresAt });
  }

  async fenceRegister(
    input: OwnerFenceLeaseInput,
  ): Promise<OwnerFenceRegisterResult> {
    return await this.ownerFence().register(input);
  }

  async fenceAssert(
    input: OwnerFenceAssertInput,
  ): Promise<OwnerFenceAssertResult> {
    return await this.ownerFence().assert(input);
  }

  async fenceUnregister(
    input: OwnerFenceUnregisterInput,
  ): Promise<OwnerFenceUnregisterResult> {
    const result = await this.ownerFence().unregister(input);
    if (!result.ok) return result;
    if (typeof input.ownerGeneration === "string") {
      await this.modelGrants().retireExactTurnLease({
        ownerGeneration: input.ownerGeneration,
        turnId: input.turnId,
        leaseId: input.leaseId,
      });
    }
    const dispatchId = await this.ctx.storage.get<string>(
      cloudChatTurnKey(input.turnId),
    );
    const handoff = dispatchId
      ? await this.ctx.storage.get<CloudChatHandoff>(
          cloudChatHandoffKey(dispatchId),
        )
      : undefined;
    const identity =
      handoff?.phase === "registered" ? handoff.authority : handoff;
    if (
      dispatchId &&
      identity?.turnId === input.turnId &&
      identity.leaseId === input.leaseId
    ) {
      await this.ctx.storage.put(cloudChatHandoffKey(dispatchId), {
        phase: "retired",
        turnId: identity.turnId,
        leaseId: identity.leaseId,
      } satisfies CloudChatHandoff);
      await this.release({ turnId: identity.turnId });
      this.setGateHeld(dispatchId, false);
    }
    return result;
  }

  async turnStateOperation(
    op: TurnStateOwnerOp,
    body: Record<string, unknown>,
  ): Promise<TurnStateOwnerResult> {
    return await this.runTurnStateOperation(op, body);
  }

  async changeMemoryPolicy(
    change: MemoryPolicyChange,
  ): Promise<
    { ok: true } | { ok: false; code: string; status: number; message: string }
  > {
    try {
      await this.memoryPolicy().change(change);
      return { ok: true };
    } catch (error) {
      return {
        ok: false,
        code:
          error instanceof MemoryPolicyError
            ? error.code
            : "MEMORY_POLICY_UNAVAILABLE",
        status: error instanceof MemoryPolicyError ? error.status : 503,
        message:
          error instanceof MemoryPolicyError
            ? error.message
            : "MEMORY_POLICY_UNAVAILABLE",
      };
    } finally {
      this.invalidateAlarmAndPendingCaches();
    }
  }

  async assertMemoryPolicy(
    policy: MemoryPolicy,
    fenceGeneration: string,
    leaseId: string,
    turnId?: string,
  ): Promise<void> {
    const invokedAt = Date.now();
    const startedAt = performance.now();
    const lease = await this.ownerFence().assert({
      ownerId: this.ownerId(),
      ownerGeneration: policy.ownerGeneration,
      generation: fenceGeneration,
      leaseId,
    });
    if (!lease.ok) throw new MemoryPolicyError("OWNER_FENCE_CHANGED");
    const fenceMs = performance.now() - startedAt;
    await this.memoryPolicy().assert(policy, fenceGeneration);
    log("info", "owner_memory_assertion_timing", {
      turnId,
      invokedAt,
      fenceMs,
      policyMs: performance.now() - startedAt - fenceMs,
      totalMs: performance.now() - startedAt,
    });
  }

  async snapshot(
    options: { refresh?: boolean; now?: number } = {},
  ): Promise<OwnerSnapshot> {
    await this.ensureTestClaude();
    const ownerMode = ownerModeEnabled(this.env);
    const managedModels = ownerMode ? (await gatewayCapabilities(this.env))?.managedModels : undefined;
    const now = options.now ?? Date.now();
    const store = this.ownerStore();
    const ctx = store.context(null, now);
    try {
      const state = readOwnerState(ctx.db);
      const enforcement = enforcementForSnapshot(ctx);
      const sandboxAccess = cloudSandboxAccess(ctx);
      const owned: OwnerSnapshot = {
        v: OWNER_SNAPSHOT_VERSION,
        ownerId: this.ownerId(),
        ownerGeneration: state.generation,
        writable: state.writable && enforcement?.status !== "suspended",
        ...(state.purge?.mode === "reset" ? { resetting: true as const } : {}),
        isAnonymous: false,
        identityLevel: state.identityLevel,
        ...(enforcement ? { enforcement } : {}),
        plan: "free",
        cloudSandbox: { enabled: false },
        allowance: {
          audience: "free",
          budgetMicroCents: 0,
        },
        ...snapshotDevices(ctx.db),
        ...snapshotEngines(ctx.db, { cloudSandbox: sandboxAccess.enabled, ownerMode, ...(managedModels === undefined ? {} : { managedModels }) }),
        ...snapshotTimeZone(ctx.db),
        fetchedAt: now,
        ttlMs: SNAPSHOT_TTL_MS,
      };
      let billing: ReturnType<typeof turnAllowance>;
      try {
        // A deleted account's billing row is gone; reading its snapshot must not create it again.
        if (!state.closed) recordBillingIdentity(ctx, { identityLevel: state.identityLevel });
        billing = turnAllowance(ctx);
      } catch (error) {
        if (!(error instanceof BillingConfigError)) throw error;
        log("error", "billing_unconfigured", {
          ownerId: this.ownerId(),
          message: error.message,
        });
        return { ...owned, billingUnavailable: true };
      }
      return {
        ...owned,
        plan: billing.plan,
        ...(billing.standing ? { standing: billing.standing } : {}),
        cloudSandbox: sandboxAccess,
        identityLevel: billing.identityLevel,
        allowance: billing.allowance,
        ...(billing.usageLimit ? { usageLimit: billing.usageLimit } : {}),
      };
    } finally {
      store.flush();
    }
  }

  async noteIdentity(input: { identityLevel?: IdentityLevel }): Promise<void> {
    const store = this.ownerStore();
    try {
      noteCallerIdentity(store.context(null).db, input);
    } finally {
      store.flush();
    }
  }

  async snapshotWithFenceLease(input: {
    lease: OwnerGateFenceLeaseRequest;
    now?: number;
  }): Promise<OwnerGateSnapshotWithLease> {
    const now = input.now ?? Date.now();
    let snapshot: OwnerSnapshot;
    try {
      snapshot = await this.snapshot({ now });
    } catch (error) {
      const failure =
        error instanceof OwnerGateSnapshotError
          ? error
          : new OwnerGateSnapshotError(
              "internal",
              error instanceof Error ? error.message : String(error),
              true,
            );
      return {
        snapshot: null,
        snapshotError: {
          code: failure.code,
          message: failure.message,
          retryable: failure.retryable,
        },
        lease: { status: "skipped", reason: "snapshot_unavailable" },
      };
    }
    if (!snapshot.writable) {
      return { snapshot, lease: { status: "skipped", reason: "not_writable" } };
    }
    if (snapshot.ownerGeneration !== input.lease.ownerGeneration) {
      return {
        snapshot,
        lease: { status: "skipped", reason: "generation_stale" },
      };
    }
    return { snapshot, lease: await this.registerFenceLease(input.lease) };
  }

  async admitWithFenceLease(input: {
    admission: OwnerGateAdmitInput;
    lease: OwnerGateFenceLeaseRequest;
    includeHomeContext?: boolean;
  }): Promise<OwnerGateAdmissionWithLease> {
    if (input.admission.turnId !== input.lease.turnId) {
      return {
        admission: refuse(
          "internal",
          "Admission and lease turn ids differ.",
          false,
        ),
        lease: { status: "skipped", reason: "admission_refused" },
      };
    }
    const admission = await this.admit(input.admission);
    if (!admission.ok) {
      return {
        admission,
        lease: { status: "skipped", reason: "admission_refused" },
      };
    }
    if (admission.snapshot.ownerGeneration !== input.lease.ownerGeneration) {
      return {
        admission,
        lease: { status: "skipped", reason: "generation_stale" },
      };
    }
    const lease = await this.registerFenceLease(input.lease);
    if (input.includeHomeContext && lease.status === "registered") {
      const [homeContext, destinations] = await Promise.all([
        // An erase under way is waited out by the turn itself: the message is taken at once.
        this.memoryPolicy()
          .pending()
          .then((pending) => (pending ? undefined : this.homeContext(input.lease.ownerGeneration, lease.generation)))
          .catch(() => undefined),
        this.devices().catch(() => undefined),
      ]);
      const readySpare = this.ctx.storage.kv.get<AgentSpare>(AGENT_SPARE_KEY);
      const spareThreadId =
        readySpare?.readyAt !== undefined && readySpare.threadId
          ? readySpare.threadId
          : undefined;
      return {
        admission,
        lease,
        ...(homeContext ? { homeContext } : {}),
        ...(destinations ? { destinations } : {}),
        ...(spareThreadId ? { spareThreadId } : {}),
      };
    }
    return { admission, lease };
  }

  async admit(input: OwnerGateAdmitInput): Promise<OwnerGateAdmission> {
    this.ensureSchema();
    const now = input.now ?? Date.now();
    const turnId = input.turnId?.trim() ?? "";
    if (!turnId || (input.lane !== "chat" && input.lane !== "agent")) {
      return refuse(
        "internal",
        "Owner gate admission requires a lane and turn id.",
        false,
      );
    }
    let snapshot: OwnerSnapshot;
    try {
      snapshot = await this.snapshot({ now });
      if (
        input.expectedGeneration &&
        input.expectedGeneration !== snapshot.ownerGeneration
      ) {
        snapshot = await this.snapshot({ refresh: true, now });
      }
    } catch (error) {
      const failure =
        error instanceof OwnerGateSnapshotError
          ? error
          : new OwnerGateSnapshotError(
              "internal",
              error instanceof Error ? error.message : String(error),
              true,
            );
      log("error", "owner_gate_snapshot_unavailable", {
        ownerId: this.ownerId(),
        code: failure.code,
        message: failure.message,
      });
      return failure.code === "owner_purged"
        ? refuse(
            "owner_purged",
            "This account's cloud data is no longer available.",
            false,
          )
        : refuse(
            "internal",
            "Stella can't check your account right now. Try again shortly.",
            true,
          );
    }
    if (
      input.expectedGeneration &&
      input.expectedGeneration !== snapshot.ownerGeneration
    ) {
      return refuse(
        "generation_stale",
        "This cloud owner generation is no longer current.",
        false,
      );
    }
    const held = snapshotAdmissionRefusal(snapshot);
    if (held) return held;
    if (
      input.lane === "agent" &&
      !input.deferCloudSandboxCheck &&
      !snapshotAllowsCloudSandbox(snapshot)
    ) {
      return refuse(
        "subscription_required",
        CLOUD_SANDBOX_SUBSCRIPTION_REQUIRED_MESSAGE,
        false,
      );
    }
    // Pi dispatch used to insert a running row only to release it before starting the
    // thread. A lost reply made the retry look like a duplicate that must not release
    // the original reservation. Keep the same eligibility checks and zero budget,
    // without taking a lease here. The Pi run still acquires its own below.
    if (input.lane === "agent" && input.piPreflight && !input.managedAgentRun) {
      return { ok: true, snapshot: this.withTurnBudget(snapshot, 0), replayed: false, preflightOnly: true };
    }
    this.prune(now);
    const existing = this.ctx.storage.sql
      .exec<{
        lane: string;
      }>(`SELECT lane FROM running WHERE turn_id = ?`, turnId)
      .toArray();
    if (existing.length > 0) {
      const held = this.ownerStore().context(null, now);
      return { ok: true, snapshot: this.withTurnBudget(snapshot, reservationHeld(held, turnGrantId(turnId))), replayed: true };
    }
    this.ctx.storage.sql.exec(
      `INSERT INTO running (turn_id, lane, conversation_id, started_at)
       VALUES (?, ?, ?, ?)`,
      turnId,
      input.lane,
      input.conversationId ?? "",
      now,
    );
    // Placement, thread admission and each Pi run are separate leases. Only the
    // last of those spends model money, and only when using Stella's models.
    // Reserving for every layer can lock all credit even on an external plan.
    const admitted = input.lane === "agent" && !input.managedAgentRun
      ? this.withTurnBudget(snapshot, 0)
      : await this.reserveTurnBudget(snapshot, turnId, now);
    return { ok: true, snapshot: admitted, replayed: false };
  }

  private async reserveTurnBudget(snapshot: OwnerSnapshot, turnId: string, now: number): Promise<OwnerSnapshot> {
    const wanted = snapshot.allowance.budgetMicroCents;
    if (wanted === GATEWAY_BUDGET_UNLIMITED || wanted <= 0) return snapshot;
    const reservation = await this.billingWrite((ctx) =>
      reserveSpend(ctx, {
        id: turnGrantId(turnId),
        microCents: wanted,
        expiresAt: now + GATEWAY_TURN_CAPABILITY_TTL_MS,
        category: "model",
        minimumMicroCents: 1,
      }),
    );
    return this.withTurnBudget(snapshot, reservation.reserved ? reservation.reservedMicroCents : 0);
  }

  async growTurnBudget(input: { turnId: string; minimumMicroCents: number }): Promise<GrownTurnGrant> {
    this.ensureSchema();
    const running = this.ctx.storage.sql
      .exec("SELECT 1 FROM running WHERE turn_id = ?", input.turnId)
      .toArray();
    if (running.length === 0) return { budgetMicroCents: 0 };
    return await this.billingWrite((ctx) =>
      growTurnGrant(ctx, {
        id: turnGrantId(input.turnId),
        expiresAt: Date.now() + GATEWAY_TURN_CAPABILITY_TTL_MS,
        minimumMicroCents: input.minimumMicroCents,
      }),
    );
  }

  private withTurnBudget(snapshot: OwnerSnapshot, budgetMicroCents: number): OwnerSnapshot {
    if (snapshot.allowance.budgetMicroCents === GATEWAY_BUDGET_UNLIMITED) return snapshot;
    return { ...snapshot, allowance: { ...snapshot.allowance, budgetMicroCents } };
  }

  async release(input: { turnId: string }): Promise<void> {
    this.ensureSchema();
    const turnId = input.turnId?.trim() ?? "";
    if (!turnId) return;
    this.ctx.storage.sql.exec(`DELETE FROM running WHERE turn_id = ?`, turnId);
    this.ctx.storage.kv.delete(AGENT_START_PREFIX + turnId);
    await this.billingWrite((ctx) => releaseSpend(ctx, turnGrantId(turnId)));
  }

  async acquireAgentContainer(input: {
    sandboxId: string;
    holder?: string;
    now?: number;
  }): Promise<{ ok: boolean; running: number }> {
    this.ensureSchema();
    const now = input.now ?? Date.now();
    const sandboxId = input.sandboxId?.trim() ?? "";
    if (!sandboxId)
      throw new TypeError("acquireAgentContainer needs a sandbox id.");
    const sql = this.ctx.storage.sql;
    sql.exec(
      `DELETE FROM agent_containers WHERE acquired_at < ?`,
      now - (this.turnTimeoutMs() + OWNER_GATE_RUNNING_GRACE_MS),
    );
    const heldBy = sql
      .exec<{ holder: string | null }>(`SELECT holder FROM agent_containers WHERE sandbox_id = ?`, sandboxId)
      .toArray()[0];
    const held = heldBy !== undefined;
    const running = sql
      .exec<{ count: number }>(`SELECT COUNT(*) AS count FROM agent_containers`)
      .one().count;
    const cloud =
      PLAN_CATALOG[billingPlan(this.ownerStore().context(null, now)).plan].cloudContainers;
    if (!held && !cloud) {
      return { ok: false, running };
    }
    sql.exec(
      `INSERT INTO agent_containers (sandbox_id, acquired_at, holder) VALUES (?, ?, ?)
       ON CONFLICT(sandbox_id) DO UPDATE SET acquired_at = excluded.acquired_at, holder = excluded.holder`,
      sandboxId,
      now,
      input.holder?.trim() || null,
    );
    if (!held || (heldBy.holder ?? null) !== (input.holder?.trim() || null)) {
      this.ctx.storage.kv.put(AGENT_CONTAINER_USED_KEY, now);
    }
    this.clearWorldMemoryEmpty();
    return {
      ok: true,
      running: held ? running : running + 1,
    };
  }

  async releaseAgentContainer(input: { sandboxId: string; holder?: string }): Promise<void> {
    this.ensureSchema();
    const sandboxId = input.sandboxId?.trim() ?? "";
    if (!sandboxId) return;
    const holder = input.holder?.trim();
    const released = holder
      ? this.ctx.storage.sql.exec(
          `DELETE FROM agent_containers WHERE sandbox_id = ? AND (holder IS NULL OR holder = ?)`,
          sandboxId,
          holder,
        ).rowsWritten
      : this.ctx.storage.sql.exec(`DELETE FROM agent_containers WHERE sandbox_id = ?`, sandboxId).rowsWritten;
    if (released > 0) this.ctx.storage.kv.put(AGENT_CONTAINER_USED_KEY, Date.now());
  }

  async agentContainers(): Promise<string[]> {
    this.ensureSchema();
    const held = this.ctx.storage.sql
      .exec<{ sandbox_id: string }>(`SELECT sandbox_id FROM agent_containers`)
      .toArray()
      .map((row) => row.sandbox_id);
    const spare = this.ctx.storage.kv.get<AgentSpare>(AGENT_SPARE_KEY)?.sandboxId;
    return spare && !held.includes(spare) ? [...held, spare] : held;
  }

  private spareFits(input: Pick<SpareClaimRequest, "conversationId" | "size" | "attempt">): boolean {
    return (
      this.env.AGENT_SPARES === "1" &&
      input.attempt === 1 &&
      input.size === initialInstanceSize({ env: this.env }) &&
      !(input.conversationId && isSlackConversationId(input.conversationId))
    );
  }

  async claimSpare(input: SpareClaimRequest & { now?: number }): Promise<AgentSpareClaim | null> {
    this.ensureSchema();
    const claimed = await this.claimFromPool(input, input.now ?? Date.now());
    if (input.refill) this.refillSpareLater(input.purpose, "task");
    return claimed;
  }

  private async claimFromPool(ask: SpareClaimRequest, now: number): Promise<AgentSpareClaim | null> {
    const fits = this.spareFits(ask);
    const claimed = fits ? await this.takeSpare(ask, now) : null;
    log("info", "agent_spare_claim", {
      purpose: ask.purpose,
      outcome: claimed ? "claimed" : fits ? "none_ready" : "unfit",
      refill: Boolean(ask.refill),
      ...(claimed ? { sandbox: claimed.sandboxId.slice(0, 16) } : {}),
      ...(claimed?.slotAcquired ? { slotAcquired: true } : {}),
    });
    return claimed;
  }

  async warmSpare(input: { purpose: SparePurpose; trigger: SpareTrigger }): Promise<{ eligible: boolean }> {
    this.ensureSchema();
    return { eligible: await this.refillSpare(input.purpose, input.trigger) };
  }

  private refillSpareLater(purpose: SparePurpose, trigger: SpareTrigger): void {
    this.ctx.waitUntil(this.refillSpare(purpose, trigger).catch(() => false));
  }

  private async refillSpare(purpose: SparePurpose, trigger: SpareTrigger): Promise<boolean> {
    const spare = await this.reserveSpare();
    if (!spare) return false;
    if (spare.existing && !spare.ready) return true;
    const now = Date.now();
    const woken = this.agentSpareWokenAt;
    if (spare.existing && woken?.sandboxId === spare.sandboxId && now - woken.at < AGENT_SPARE_WAKE_INTERVAL_MS) {
      return true;
    }
    const sessions = this.env.BUILD_SESSIONS;
    if (!sessions) return true;
    this.agentSpareWokenAt = { sandboxId: spare.sandboxId, at: now };
    const response = await sessions
      .getByName(spare.threadId ?? `spare:${spare.sandboxId}`)
      .fetch("https://build-session/agent-spare/boot", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ ownerId: this.ownerId(), purpose, trigger, spare } satisfies AgentSpareBoot),
      })
      .catch((error: unknown) => {
        log("error", "agent_spare_boot_unsent", { purpose, trigger, message: error instanceof Error ? error.message : String(error) });
        return null;
      });
    await response?.body?.cancel().catch(() => undefined);
    return true;
  }

  private async reserveSpare(): Promise<ReservedAgentSpare | null> {
    if (this.env.AGENT_SPARES !== "1") return null;
    if (containerCapsEnabled(this.env) && cloudAgentCaps(this.env).maxConcurrent === 1) return null;
    const now = Date.now();
    const kv = this.ctx.storage.kv;
    const usedAt = kv.get<number>(AGENT_CONTAINER_USED_KEY);
    if (usedAt === undefined || now - usedAt > AGENT_SPARE_RECENT_USE_MS) return null;
    await this.ensureTestClaude();
    const storeCtx = this.ownerStore().context(null, now);
    if (!PLAN_CATALOG[billingPlan(storeCtx).plan].cloudContainers || !cloudSandboxAccess(storeCtx).enabled) {
      return null;
    }
    const ownerGeneration = readOwnerState(storeCtx.db).generation;
    const named = (): ReservedAgentSpare | null => {
      const current = kv.get<AgentSpare>(AGENT_SPARE_KEY);
      if (!current || (current.readyAt === undefined && Date.now() - current.reservedAt > AGENT_SPARE_UNREADY_TTL_MS)) {
        return null;
      }
      return {
        sandboxId: current.sandboxId,
        ...(current.threadId ? { threadId: current.threadId } : {}),
        ownerGeneration,
        existing: true,
        ready: current.readyAt !== undefined,
      };
    };
    const existing = named();
    if (existing) return existing;
    const candidate = await agentSandboxId(this.ownerId(), `spare:${crypto.randomUUID()}`);
    let claudePrewarm: AgentSpareClaudePrewarm | undefined;
    try {
      const engines = snapshotEngines(storeCtx.db, {
        cloudSandbox: true,
        ownerMode: ownerModeEnabled(this.env),
      });
      const recentClaudeChild = kv.get<AgentSpareClaudeChild>(AGENT_SPARE_CLAUDE_CHILD_KEY);
      const claudeChildChoice =
        recentClaudeChild && now - recentClaudeChild.at <= AGENT_SPARE_CLAUDE_CHILD_TTL_MS
          ? recentClaudeChild
          : undefined;
      const prewarmTarget =
        engines.execution.engine === "anthropic"
          ? {
              model: engines.execution.model,
              reasoningEffort: engines.execution.reasoningEffort,
            }
          : claudeChildChoice
            ? {
                model: claudeChildChoice.model,
                reasoningEffort: claudeChildChoice.reasoningEffort,
              }
            : undefined;
      if (prewarmTarget && !engines.cloudClaudeLoginEnded) {
        const acct = await claudeCloudAccount(storeCtx);
        if ("key" in acct) {
          let memoryEnabled = true;
          try {
            memoryEnabled = readMemoryPolicy(storeCtx.db, ownerGeneration).memoryEnabled;
          } catch {}
          claudePrewarm = {
            accountKey: acct.key,
            model: prewarmTarget.model,
            reasoningEffort: prewarmTarget.reasoningEffort,
            memoryEnabled,
            worldMemoryEmpty: this.isWorldMemoryEmpty(),
          };
        }
      }
    } catch {}
    const latest = named();
    if (latest) return latest;
    const threadId = newAgentThreadId();
    kv.put(AGENT_SPARE_KEY, { sandboxId: candidate, reservedAt: Date.now(), threadId } satisfies AgentSpare);
    return {
      sandboxId: candidate,
      threadId,
      ownerGeneration,
      existing: false,
      ready: false,
      ...(claudePrewarm ? { claudePrewarm } : {}),
    };
  }

  async renewAgentSpare(input: { sandboxId: string; now?: number }): Promise<boolean> {
    this.ensureSchema();
    const sandboxId = input.sandboxId?.trim() ?? "";
    if (!sandboxId) return false;
    const kv = this.ctx.storage.kv;
    const current = kv.get<AgentSpare>(AGENT_SPARE_KEY);
    if (!current || current.sandboxId !== sandboxId || current.readyAt !== undefined) return false;
    kv.put(AGENT_SPARE_KEY, {
      ...current,
      reservedAt: input.now ?? Date.now(),
    } satisfies AgentSpare);
    return true;
  }

  async markAgentSpareReady(input: { sandboxId: string; now?: number }): Promise<boolean> {
    this.ensureSchema();
    const sandboxId = input.sandboxId?.trim() ?? "";
    if (!sandboxId) return false;
    const kv = this.ctx.storage.kv;
    const current = kv.get<AgentSpare>(AGENT_SPARE_KEY);
    if (!current || current.sandboxId !== sandboxId) return false;
    kv.put(AGENT_SPARE_KEY, {
      ...current,
      readyAt: input.now ?? Date.now(),
    } satisfies AgentSpare);
    return true;
  }

  async clearAgentSpare(input: { sandboxId: string }): Promise<boolean> {
    this.ensureSchema();
    const sandboxId = input.sandboxId?.trim() ?? "";
    if (!sandboxId) return false;
    const kv = this.ctx.storage.kv;
    const current = kv.get<AgentSpare>(AGENT_SPARE_KEY);
    if (!current || current.sandboxId !== sandboxId) return false;
    kv.delete(AGENT_SPARE_KEY);
    return true;
  }

  private async takeSpare(
    input: Pick<SpareClaimRequest, "holder">,
    now: number,
  ): Promise<AgentSpareClaim | null> {
    const kv = this.ctx.storage.kv;
    this.pruneAgentSpareClaims(now);
    const current = kv.get<AgentSpare>(AGENT_SPARE_KEY);
    if (!current) return null;
    if (current.readyAt === undefined) {
      if (now - current.reservedAt > AGENT_SPARE_UNREADY_TTL_MS) kv.delete(AGENT_SPARE_KEY);
      return null;
    }
    let slotAcquired = false;
    if (input.holder) {
      kv.delete(AGENT_SPARE_CLAUDE_CHILD_KEY);
      const slot = await this.acquireAgentContainer({
        sandboxId: current.sandboxId,
        holder: input.holder,
        now,
      });
      if (!slot.ok) return null;
      slotAcquired = true;
    }
    const claim = crypto.randomUUID();
    kv.delete(AGENT_SPARE_KEY);
    kv.put(AGENT_SPARE_CLAIM_PREFIX + claim, {
      sandboxId: current.sandboxId,
      claimedAt: now,
      ...(current.threadId ? { threadId: current.threadId } : {}),
      ...(current.readyAt !== undefined ? { readyAt: current.readyAt } : {}),
      ...(slotAcquired ? { disposition: "consumed" as const } : {}),
    } satisfies AgentSpareClaimRecord);
    return {
      sandboxId: current.sandboxId,
      claim,
      ...(current.threadId ? { threadId: current.threadId } : {}),
      ...(slotAcquired ? { slotAcquired: true } : {}),
    };
  }

  async returnSpare(input: AgentSpareClaim & { now?: number }): Promise<AgentSpareReturnDisposition> {
    this.ensureSchema();
    const sandboxId = input.sandboxId?.trim() ?? "";
    const claim = input.claim?.trim() ?? "";
    if (!sandboxId || !claim) throw new TypeError("returnSpare needs a sandbox id and its claim.");
    const now = input.now ?? Date.now();
    const kv = this.ctx.storage.kv;
    const key = AGENT_SPARE_CLAIM_PREFIX + claim;
    const record = kv.get<AgentSpareClaimRecord>(key);
    if (!record || record.sandboxId !== sandboxId) return "unrecognized";
    if (record.disposition) {
      if (record.disposition === "displaced") await this.stopDisplacedSpare(sandboxId);
      return record.disposition;
    }
    const current = kv.get<AgentSpare>(AGENT_SPARE_KEY);
    let disposition: AgentSpareReturnDisposition;
    if (!current) {
      kv.put(AGENT_SPARE_KEY, {
        sandboxId,
        reservedAt: now,
        ...(record.threadId ? { threadId: record.threadId } : {}),
        ...(record.readyAt !== undefined ? { readyAt: record.readyAt } : {}),
      } satisfies AgentSpare);
      disposition = "kept";
    } else {
      disposition = current.sandboxId === sandboxId ? "kept" : "displaced";
    }
    kv.put(key, { ...record, disposition } satisfies AgentSpareClaimRecord);
    log("info", "agent_spare_returned", { sandbox: sandboxId.slice(0, 16), disposition });
    if (disposition === "displaced") await this.stopDisplacedSpare(sandboxId);
    return disposition;
  }

  private async stopDisplacedSpare(sandboxId: string): Promise<void> {
    if (!this.env.Sandbox) return;
    await sandboxClient(this.env.Sandbox, sandboxId, { size: initialInstanceSize({ env: this.env }), workload: "world" })
      .destroy({ keepSnapshot: true })
      .catch((error: unknown) => {
        log("error", "agent_spare_stop_failed", {
          sandbox: sandboxId.slice(0, 16),
          error: error instanceof Error ? error.message : String(error),
        });
      });
  }

  async confirmSpare(input: AgentSpareClaim): Promise<boolean> {
    this.ensureSchema();
    const sandboxId = input.sandboxId?.trim() ?? "";
    const claim = input.claim?.trim() ?? "";
    if (!sandboxId || !claim) return false;
    const kv = this.ctx.storage.kv;
    const key = AGENT_SPARE_CLAIM_PREFIX + claim;
    const record = kv.get<AgentSpareClaimRecord>(key);
    if (!record || record.sandboxId !== sandboxId) return false;
    if (record.disposition && record.disposition !== "consumed") return false;
    kv.put(key, {
      ...record,
      disposition: "consumed",
    } satisfies AgentSpareClaimRecord);
    return true;
  }
  async admitAgentStart(
    input: OwnerGateAdmitAgentStartInput,
  ): Promise<OwnerGateAdmitAgentStartResult> {
    const turnId = input.turnId?.trim() ?? "";
    return await this.serialByHolder(
      turnId ? `agentStart:${turnId}` : "",
      async () => await this.admitAgentStartInner(input),
    );
  }

  private async admitAgentStartInner(
    input: OwnerGateAdmitAgentStartInput,
  ): Promise<OwnerGateAdmitAgentStartResult> {
    this.ensureSchema();
    const now = input.now ?? Date.now();
    const turnId = input.turnId?.trim() ?? "";
    const attemptGeneration = input.attemptGeneration ?? 1;
    const admission = await this.admit({
      lane: "agent",
      turnId: input.turnId,
      conversationId: input.conversationId,
      expectedGeneration: input.expectedGeneration,
      deferCloudSandboxCheck: true,
      now,
    });
    if (!admission.ok) {
      return { ok: false, refusal: admission };
    }
    const snapshot = admission.snapshot;
    if (!snapshotAllowsExecution(snapshot, input.execution)) {
      if (!admission.replayed) await this.release({ turnId: input.turnId });
      return {
        ok: false,
        executionUnavailable: executionUnavailableMessage(input.execution),
      };
    }
    if (input.execution.engine !== "anthropic") {
      return {
        ok: true,
        snapshot,
        replayed: admission.replayed,
        threadId: input.fallbackThreadId,
      };
    }
    if (!snapshotAllowsCloudSandbox(snapshot)) {
      if (!admission.replayed) await this.release({ turnId: input.turnId });
      return {
        ok: false,
        refusal: refuse(
          "subscription_required",
          CLOUD_SANDBOX_SUBSCRIPTION_REQUIRED_MESSAGE,
          false,
        ),
      };
    }
    this.pruneAgentStartAllocations(now);
    if (input.execution.engine === "anthropic") {
      this.ctx.storage.kv.put(AGENT_SPARE_CLAUDE_CHILD_KEY, {
        model: input.execution.model,
        reasoningEffort: input.execution.reasoningEffort,
        at: now,
      } satisfies AgentSpareClaudeChild);
    }
    const allocKey = AGENT_START_PREFIX + turnId;
    let threadId: string;
    let slotHolder: string;
    let spareAttemptedByCaller: boolean;
    let spareClaim: AgentSpareClaim | undefined;
    let acquiredSandboxId: string | undefined;
    let leaseInfo: PreclaimedAgentStart["lease"];
    let worldMemoryEmpty: boolean;
    let sessionId: string | undefined;

    if (admission.replayed) {
      const existing = this.ctx.storage.kv.get<AgentStartAllocation>(allocKey);
      if (
        !existing ||
        existing.turnId !== turnId ||
        existing.ownerGeneration !== snapshot.ownerGeneration ||
        existing.conversationId !== input.conversationId ||
        existing.attemptGeneration !== attemptGeneration
      ) {
        return {
          ok: true,
          snapshot,
          replayed: true,
          threadId: input.fallbackThreadId,
        };
      }
      threadId = existing.threadId;
      slotHolder = existing.slotHolder;
      spareAttemptedByCaller = existing.spareAttemptedByCaller;
      spareClaim = existing.spareClaim;
      acquiredSandboxId = existing.acquiredSandboxId;
      leaseInfo = existing.lease;
      worldMemoryEmpty = existing.worldMemoryEmpty;
      sessionId = this.env.BUILD_SESSIONS
        ? this.env.BUILD_SESSIONS.idFromName(threadId).toString()
        : undefined;
    } else {
      worldMemoryEmpty = this.isWorldMemoryEmpty();
      slotHolder = agentTurnSessionId(turnId);
      spareAttemptedByCaller = attemptGeneration === 1;
      spareClaim = spareAttemptedByCaller
        ? ((await this.claimFromPool(
            {
              purpose: "task",
              conversationId: input.originConversationId ?? input.conversationId,
              size: initialInstanceSize({ workspace: input.workspace, env: this.env }),
              attempt: attemptGeneration,
            },
            now,
          )) ?? undefined)
        : undefined;
      threadId =
        input.allowSpareThreadId && spareClaim?.threadId
          ? spareClaim.threadId
          : input.fallbackThreadId;
      if (spareAttemptedByCaller) {
        const candidateSandboxId =
          spareClaim?.sandboxId ?? (await agentSandboxId(this.ownerId(), threadId));
        const slot = await this.acquireAgentContainer({
          sandboxId: candidateSandboxId,
          holder: slotHolder,
          now,
        });
        if (!slot.ok) {
          if (spareClaim) await this.returnSpare({ ...spareClaim, now });
          await this.release({ turnId: input.turnId });
          return {
            ok: false,
            refusal: refuse(
              "subscription_required",
              CLOUD_SANDBOX_SUBSCRIPTION_REQUIRED_MESSAGE,
              false,
            ),
          };
        }
        acquiredSandboxId = candidateSandboxId;
      }
      sessionId = this.env.BUILD_SESSIONS
        ? this.env.BUILD_SESSIONS.idFromName(threadId).toString()
        : undefined;
      if (sessionId && input.leaseId) {
        const leaseOutcome = await this.registerFenceLease({
          leaseId: input.leaseId,
          sessionId,
          turnId: input.turnId,
          ownerGeneration: snapshot.ownerGeneration,
          namespace: "build",
          role: "run",
          expiresAt: now + OWNER_FENCE_LEASE_TTL_MS,
        });
        if (leaseOutcome.status !== "registered") {
          if (acquiredSandboxId) {
            await this.releaseAgentContainer({
              sandboxId: acquiredSandboxId,
              holder: slotHolder,
            });
          }
          if (spareClaim) await this.returnSpare({ ...spareClaim, now });
          await this.release({ turnId: input.turnId });
          return { ok: false, fenceRefused: leaseOutcome };
        }
        leaseInfo = {
          leaseId: input.leaseId,
          generation: leaseOutcome.generation,
          expiresAt: leaseOutcome.expiresAt,
        };
      }
      this.ctx.storage.kv.put(allocKey, {
        turnId,
        ownerGeneration: snapshot.ownerGeneration,
        conversationId: input.conversationId,
        attemptGeneration,
        threadId,
        slotHolder,
        spareAttemptedByCaller,
        ...(spareClaim ? { spareClaim } : {}),
        ...(acquiredSandboxId ? { acquiredSandboxId } : {}),
        ...(leaseInfo ? { lease: leaseInfo } : {}),
        worldMemoryEmpty,
        createdAt: now,
      } satisfies AgentStartAllocation);
    }
    const store = this.ownerStore();
    const [claudeAccountResp, generalSkills, agentLogResp, resolvedTurnStateResp] =
      await Promise.all([
        store.internalCall("engines.claudeCloudAccount", { model: input.execution.model }).catch(() => null),
        this.env.AGENT_HOME
          ? new CloudHomeStore(this.env.AGENT_HOME, {
              ownerId: this.ownerId(),
              ownerGeneration: snapshot.ownerGeneration,
              control: (op, body) => this.homeControl({ op, body }),
            })
              .loadSkillCatalog("general")
              .catch(() => undefined)
          : Promise.resolve(undefined),
        spareAttemptedByCaller
          ? store
              .internalCall("agentLogs.cloudRead", { threadId, afterSeq: -1 })
              .catch(() => null)
          : Promise.resolve(null),
        spareAttemptedByCaller && leaseInfo && sessionId
          ? this.runTurnStateOperation("resolve", {
              schemaVersion: 1,
              ownerId: this.ownerId(),
              ownerGeneration: snapshot.ownerGeneration,
              generation: leaseInfo.generation,
              leaseId: leaseInfo.leaseId,
              sessionId,
              turnId: input.turnId,
              threadId,
              canonicalHistoryCursor: EMPTY_NATIVE_HISTORY_CURSOR,
              requireNative: true,
            }).catch(() => null)
          : Promise.resolve(null),
      ]);
    const claudeAccount =
      claudeAccountResp?.ok && claudeAccountResp.value
        ? (claudeAccountResp.value as PreclaimedAgentStart["claudeAccount"])
        : undefined;
    const devices = this.devicesFromSnapshot(snapshot, now);
    let memoryEnabled: boolean | undefined;
    try {
      memoryEnabled = readMemoryPolicy(store.context(null, now).db, snapshot.ownerGeneration).memoryEnabled;
    } catch {
      memoryEnabled = undefined;
    }
    let agentLogEmpty: boolean | undefined;
    if (agentLogResp?.ok && agentLogResp.value) {
      const logRead = agentLogResp.value as AgentLogCalls["agentLogs.read"]["result"];
      if (logRead.complete && logRead.records.length === 0 && !logRead.checkpoint) {
        agentLogEmpty = true;
      }
    }
    const emptyHistoryTurnState =
      resolvedTurnStateResp?.ok
        ? (resolvedTurnStateResp.value as ResolvedTurnState)
        : undefined;
    return {
      ok: true,
      snapshot,
      replayed: admission.replayed,
      threadId,
      preclaimed: {
        ...(leaseInfo ? { lease: leaseInfo } : {}),
        ...(spareAttemptedByCaller ? { spareAttemptedByCaller: true } : {}),
        ...(spareClaim ? { spareClaim } : {}),
        ...(acquiredSandboxId ? { acquiredSandboxId } : {}),
        slotHolder,
        ...(claudeAccount ? { claudeAccount } : {}),
        devices,
        ...(generalSkills ? { generalSkills } : {}),
        ...(memoryEnabled !== undefined ? { memoryEnabled } : {}),
        ...(worldMemoryEmpty ? { worldMemoryEmpty: true } : {}),
        ...(agentLogEmpty ? { agentLogEmpty: true } : {}),
        ...(emptyHistoryTurnState ? { emptyHistoryTurnState } : {}),
      },
    };
  }

  private pruneAgentStartAllocations(now: number): void {
    if (
      this.lastAgentStartPrunedAt > 0 &&
      now - this.lastAgentStartPrunedAt < AGENT_KV_PRUNE_INTERVAL_MS
    ) {
      return;
    }
    this.lastAgentStartPrunedAt = now;
    const kv = this.ctx.storage.kv;
    for (const [key, record] of kv.list<AgentStartAllocation>({ prefix: AGENT_START_PREFIX })) {
      if (now - record.createdAt > AGENT_START_RETENTION_MS) kv.delete(key);
    }
  }

  private pruneAgentSpareClaims(now: number): void {
    if (
      this.lastAgentSpareClaimPrunedAt > 0 &&
      now - this.lastAgentSpareClaimPrunedAt < AGENT_KV_PRUNE_INTERVAL_MS
    ) {
      return;
    }
    this.lastAgentSpareClaimPrunedAt = now;
    const kv = this.ctx.storage.kv;
    for (const [key, record] of kv.list<AgentSpareClaimRecord>({ prefix: AGENT_SPARE_CLAIM_PREFIX })) {
      if (now - record.claimedAt > AGENT_SPARE_CLAIM_RETENTION_MS) kv.delete(key);
    }
  }

  async status(now = Date.now()): Promise<{
    running: Array<{
      turnId: string;
      lane: string;
      conversationId: string;
      startedAt: number;
    }>;
  }> {
    this.ensureSchema();
    this.prune(now);
    const running = this.ctx.storage.sql
      .exec<{
        turn_id: string;
        lane: string;
        conversation_id: string;
        started_at: number;
      }>(
        `SELECT turn_id, lane, conversation_id, started_at FROM running ORDER BY started_at ASC`,
      )
      .toArray()
      .map((row) => ({
        turnId: row.turn_id,
        lane: row.lane,
        conversationId: row.conversation_id,
        startedAt: row.started_at,
      }));
    return { running };
  }

  override async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/live") {
      if (
        (request.headers.get("upgrade") ?? "").toLowerCase() !== "websocket"
      ) {
        return Response.json(
          { error: "This endpoint speaks WebSocket only." },
          { status: 426 },
        );
      }
      const caller = trustedOwnerCaller(request);
      if (!caller || caller.ownerId !== this.ownerId()) {
        return Response.json(
          { error: "Missing verified identity." },
          { status: 401 },
        );
      }
      const store = this.ownerStore();
      const { db } = store.context(caller);
      if (callerSessionRevoked(db, caller)) {
        const pair = new WebSocketPair();
        const server = pair[1]!;
        server.accept();
        try {
          server.close(LIVE_CLOSE.unauthenticated, "unauthenticated");
        } catch {
        }
        return new Response(null, {
          status: 101,
          webSocket: pair[0]!,
          headers: { "sec-websocket-protocol": LIVE_SUBPROTOCOL },
        });
      }
      noteCallerIdentity(db, caller);
      const now = Date.now();
      this.ensureSchema();
      if (this.sockets().length > 0) {
        await this.expirePresence(now);
      }
      const response = store.acceptLive(caller);
      await this.scheduleAlarm(now);
      return response;
    }
    if (url.pathname === "/linked-file" && (request.method === "GET" || request.method === "HEAD")) {
      const { serveLiveFile } = await import("./linked-file.js");
      return serveLiveFile(this.ownerStore().context(null), this.deviceRequestRelay(), request);
    }
    if (url.pathname === "/device-request") {
      return await this.handleDeviceRequest(request);
    }
    if (url.pathname !== "/presence") {
      return Response.json({ error: "Not found." }, { status: 404 });
    }
    if ((request.headers.get("upgrade") ?? "").toLowerCase() !== "websocket") {
      return Response.json(
        { error: "This endpoint speaks WebSocket only." },
        { status: 426 },
      );
    }
    const ownerId = request.headers.get("x-stella-owner")?.trim() ?? "";
    const deviceId =
      request.headers.get(HEADER_PRESENCE_DEVICE_ID)?.trim() ?? "";
    const authExpiresAtMs = Number(request.headers.get(HEADER_TOKEN_EXP));
    const sessionId = request.headers.get(HEADER_SESSION)?.trim() ?? "";
    const issuedAtMs = Number(request.headers.get(HEADER_TOKEN_IAT) ?? NaN);
    const now = Date.now();
    if (
      !ownerId ||
      ownerId !== this.ownerId() ||
      !deviceId ||
      deviceId.length > MAX_DEVICE_ID_CHARS ||
      !Number.isFinite(authExpiresAtMs) ||
      authExpiresAtMs <= now
    ) {
      return Response.json(
        { error: "Missing verified device identity." },
        { status: 401 },
      );
    }
    const holder = {
      ...(sessionId ? { sessionId } : {}),
      ...(Number.isSafeInteger(issuedAtMs) ? { issuedAtMs } : {}),
    };
    if (callerSessionRevoked(this.ownerStore().context(null).db, holder)) {
      return Response.json({ error: "You were signed out." }, { status: 401 });
    }
    this.ensureSchema();
    const pair = new WebSocketPair();
    const server = pair[1]!;
    const attachment: PresenceAttachment = {
      v: 1,
      deviceId,
      authExpiresAtMs,
      ...holder,
      connectionId: crypto.randomUUID(),
      nonce: crypto.randomUUID(),
      phase: "challenged",
      lastSeenAtMs: now,
    };
    this.ctx.acceptWebSocket(server, [presenceTag(deviceId)]);
    server.serializeAttachment(attachment);
    this.send(server, {
      type: "challenge",
      connectionId: attachment.connectionId,
      nonce: attachment.nonce,
      pingIntervalMs: DEVICE_PRESENCE_PING_INTERVAL_MS,
      staleAfterMs: DEVICE_PRESENCE_STALE_AFTER_MS,
      proofAlgs: [...DPOP_ALGORITHMS],
    });
    await this.scheduleAlarm(now);
    return new Response(null, {
      status: 101,
      webSocket: pair[0]!,
      headers: { "sec-websocket-protocol": DEVICE_PRESENCE_SUBPROTOCOL },
    });
  }

  async webSocketMessage(
    socket: WebSocket,
    message: string | ArrayBuffer,
  ): Promise<void> {
    if (this.ownerStore().isLiveSocket(socket)) {
      const deadlinesMayHaveMoved = await this.ownerStore().onLiveMessage(
        socket,
        message,
      );
      if (deadlinesMayHaveMoved) await this.scheduleAlarm(Date.now());
      return;
    }
    const text =
      typeof message === "string"
        ? message
        : new TextDecoder().decode(new Uint8Array(message));
    if (
      new TextEncoder().encode(text).byteLength >
      DEVICE_PRESENCE_MAX_FRAME_BYTES
    ) {
      this.closeSocket(
        socket,
        DEVICE_PRESENCE_CLOSE.protocol,
        "frame_too_large",
      );
      return;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      this.closeSocket(socket, DEVICE_PRESENCE_CLOSE.protocol, "bad_request");
      return;
    }
    if (!isRecord(parsed)) {
      this.closeSocket(socket, DEVICE_PRESENCE_CLOSE.protocol, "bad_request");
      return;
    }
    const attachment = this.attachment(socket);
    if (!attachment) {
      this.closeSocket(
        socket,
        DEVICE_PRESENCE_CLOSE.unauthorized,
        "unauthorized",
      );
      return;
    }
    this.ensureSchema();
    const now = Date.now();
    if (parsed.type === "auth") {
      await this.reauthenticatePresence(socket, attachment, parsed.token);
      return;
    }
    if (attachment.authExpiresAtMs <= now) {
      await this.dropSocket(
        socket,
        attachment,
        DEVICE_PRESENCE_CLOSE.stale,
        "stale",
        now,
      );
      return;
    }
    const frame = parsed as DevicePresenceDeviceFrame;
    try {
      await this.handleDeviceFrame(socket, attachment, frame, now);
    } catch (error) {
      log("error", "device_presence_frame_failed", {
        ownerId: this.ownerId(),
        deviceId: attachment.deviceId,
        type: String((frame as { type?: unknown }).type ?? ""),
        message: error instanceof Error ? error.message : String(error),
      });
      this.send(socket, {
        type: "error",
        code: "internal",
        message: "Stella could not process that frame.",
        retryable: true,
      });
    }
  }

  private async reauthenticatePresence(
    socket: WebSocket,
    attachment: PresenceAttachment,
    token: unknown,
  ): Promise<void> {
    if (attachment.phase !== "connected" || typeof token !== "string" || !token) {
      this.closeSocket(socket, DEVICE_PRESENCE_CLOSE.unauthorized, "unauthorized");
      return;
    }
    const verified = await verifyUserToken(
      token,
      this.env as unknown as Cloudflare.Env,
      () => this.sessionRevocations(),
    );
    const current = this.attachment(socket);
    if (!current || current.connectionId !== attachment.connectionId || current.closedAtMs !== undefined) return;
    if (!verified.ok) {
      log("info", "device_presence_reauth_rejected", {
        ownerId: this.ownerId(),
        deviceId: current.deviceId,
        reason: verified.reason,
      });
      if (verified.retryable) {
        this.send(socket, {
          type: "error",
          code: "reauth_unavailable",
          message: "Stella couldn't refresh this connection's sign-in.",
          retryable: true,
        });
        return;
      }
      this.closeSocket(socket, DEVICE_PRESENCE_CLOSE.unauthorized, "token_rejected");
      return;
    }
    if (verified.token.ownerId !== this.ownerId()) {
      this.closeSocket(socket, DEVICE_PRESENCE_CLOSE.unauthorized, "token_rejected");
      return;
    }
    const now = Date.now();
    if (verified.token.expiresAtMs > current.authExpiresAtMs) {
      current.authExpiresAtMs = verified.token.expiresAtMs;
      if (verified.token.sessionId) current.sessionId = verified.token.sessionId;
      current.issuedAtMs = verified.token.issuedAtMs;
    }
    current.lastSeenAtMs = now;
    this.lastSeenMemory.set(socket, now);
    socket.serializeAttachment(current);
    this.send(socket, { type: "auth.ok", authExpiresAtMs: current.authExpiresAtMs });
    await this.scheduleAlarm(now);
  }

  async webSocketClose(socket: WebSocket, code: number): Promise<void> {
    const now = Date.now();
    if (this.ownerStore().isLiveSocket(socket)) {
      this.ownerStore().onLiveClose(socket);
      await this.scheduleAlarm(now);
      return;
    }
    const attachment = this.attachment(socket);
    if (attachment?.phase === "connected") {
      await this.markDisconnected(socket, attachment, now, {
        code,
        restarting: code === DEVICE_PRESENCE_RESTART_CLOSE_CODE,
      });
    }
    if (attachment) {
      this.deviceRequestRelay().onDeviceGone(attachment.deviceId, socket);
    }
    this.closeSocket(socket, code >= 3000 && code <= 4999 ? code : 1000, "");
    await this.scheduleAlarm(now);
  }

  async webSocketError(socket: WebSocket): Promise<void> {
    const now = Date.now();
    if (this.ownerStore().isLiveSocket(socket)) {
      this.ownerStore().onLiveClose(socket);
      await this.scheduleAlarm(now);
      return;
    }
    const attachment = this.attachment(socket);
    if (attachment?.phase === "connected") {
      await this.markDisconnected(socket, attachment, now);
    }
    if (attachment) {
      this.deviceRequestRelay().onDeviceGone(attachment.deviceId, socket);
    }
    this.closeSocket(socket, 1011, "socket_error");
    await this.scheduleAlarm(now);
  }

  private devicesFromSnapshot(snapshot: OwnerSnapshot, now: number): DevicesResponse {
    const devices: DeviceDestination[] = [];
    for (const device of snapshot.devices ?? []) {
      devices.push(
        deviceDestination(device, this.presenceRow(device.deviceId), now),
      );
    }
    return {
      protocol: PLACEMENT_PROTOCOL,
      devices,
      cloud: { capabilities: [...CLOUD_CAPABILITIES] },
    };
  }

  async devices(now = Date.now()): Promise<DevicesResponse> {
    this.ensureSchema();
    const snapshot = await this.snapshot({ now });
    return this.devicesFromSnapshot(snapshot, now);
  }

  async submit(input: OwnerGateSubmitInput): Promise<OwnerGateDispatchResult> {
    const receivedAt = Date.now();
    const startedAt = performance.now();
    this.ensureSchema();
    const now = input.now ?? Date.now();
    const request = input.request;
    const payloadJson = canonicalDispatchPayloadJson(request.payload);
    if (
      new TextEncoder().encode(payloadJson).byteLength >
      MAX_DISPATCH_PAYLOAD_BYTES
    ) {
      return fail(
        "bad_request",
        "Dispatch payload exceeds the durable payload limit.",
        false,
      );
    }
    const payloadHash = await sha256Hex(payloadJson);
    const targetMode = request.targetMode ?? "automatic";
    const requestingDeviceId = request.requestingDeviceId?.trim() || undefined;
    const pairGrantDeviceId = input.pairGrantDeviceId?.trim() || undefined;
    const requiredCapabilities = [...request.requiredCapabilities];
    const fingerprintOf = (hash: string) =>
      JSON.stringify([
        request.kind,
        request.ingress,
        request.subject,
        targetMode,
        request.targetDeviceId ?? "",
        request.conversationId,
        request.parentTurnId ?? "",
        request.threadId ?? "",
        requestingDeviceId ?? "",
        pairGrantDeviceId ?? "",
        requiredCapabilities,
        hash,
      ]);
    const fingerprint = fingerprintOf(payloadHash);
    const existing = await this.placementRecord(request.idempotencyKey);
    if (existing && "retired" in existing) {
      return { ok: true, response: {
        protocol: PLACEMENT_PROTOCOL, replayed: true,
        dispatch: { ...retiredSummary(existing.retired, request.idempotencyKey, request.conversationId),
          kind: request.kind, ingress: request.ingress, subject: request.subject },
      } };
    }
    if (existing?.routing_fingerprint === WITHDRAWN_KEY_FINGERPRINT) {
      return {
        ok: true,
        response: {
          protocol: PLACEMENT_PROTOCOL,
          dispatch: dispatchSummary(existing),
          replayed: true,
        },
      };
    }
    if (existing) {
      // A replay matches the bytes first stored without the fields added since, and with or without the
      // starter-debt mark, which follows the thread's ledger and may have changed between the two sends.
      const marked = request.payload.owesStarter === true ? request.payload : { ...request.payload, owesStarter: true as const };
      const legacy = await Promise.all(
        [...new Set([...legacyDispatchPayloadJsons(request.payload), canonicalDispatchPayloadJson(marked), ...legacyDispatchPayloadJsons(marked)])].map(
          async (json) => fingerprintOf(await sha256Hex(json)),
        ),
      );
      if (existing.routing_fingerprint !== fingerprint && !legacy.includes(existing.routing_fingerprint)) {
        return fail(
          "conflict",
          "This idempotency key was already used for different execution bytes or routing metadata.",
          false,
        );
      }
      return {
        ok: true,
        response: {
          protocol: PLACEMENT_PROTOCOL,
          dispatch: dispatchSummary(existing),
          replayed: true,
        },
      };
    }
    const dispatchId = `dsp:${crypto.randomUUID()}`;
    let snapshot: OwnerSnapshot;
    let gateHeld = false;
    if (request.kind === "agent") {
      const admission = await this.admit({
        lane: "agent",
        turnId: dispatchId,
        conversationId: request.conversationId,
        deferCloudSandboxCheck: true,
        ...(input.expectedGeneration
          ? { expectedGeneration: input.expectedGeneration }
          : {}),
        now,
      });
      if (!admission.ok) {
        return fail(
          admission.code,
          admission.message,
          admission.retryable,
          admission.retryAfterMs,
        );
      }
      snapshot = admission.snapshot;
      gateHeld = true;
    } else {
      const resolved = await this.submitSnapshot(input.expectedGeneration, now);
      if (!resolved.ok) return resolved;
      snapshot = resolved.snapshot;
    }
    const refuse = async (
      code: DispatchError["error"]["code"],
      message: string,
    ): Promise<OwnerGateDispatchResult> => {
      if (gateHeld) await this.release({ turnId: dispatchId });
      return fail(code, message, false);
    };
    const decision = decideDispatchPlacement({
      ingress: request.ingress,
      subject: request.subject,
      targetMode,
    });
    let candidates: DevicePresenceState[] = [];
    let awaitsReconnect = false;
    let failingOver = false;
    const ownWork = isOwnScheduledWork(
      {
        ingress: request.ingress,
        requesting_device_id: requestingDeviceId ?? null,
      },
      request.targetDeviceId,
    );
    if (decision.kind === "offer") {
      if (
        request.ingress === "mobile" &&
        Boolean(requestingDeviceId) !== Boolean(pairGrantDeviceId)
      ) {
        return await refuse(
          "bad_request",
          "Mobile execution admission requires both sides of a verified desktop pairing.",
        );
      }
      if (
        targetMode === "device" &&
        request.ingress === "mobile" &&
        request.targetDeviceId !== pairGrantDeviceId
      ) {
        return await refuse(
          "forbidden",
          "The selected computer does not match the verified pairing.",
        );
      }
      candidates = this.eligibleDevices({
        snapshot,
        deviceIds: this.offerCandidateIds(
          {
            ingress: request.ingress,
            requesting_device_id: requestingDeviceId ?? null,
            pair_grant_device_id: pairGrantDeviceId ?? null,
            requested_target_mode: targetMode,
            requested_executor_device_id: request.targetDeviceId ?? null,
          },
          snapshot,
        ),
        kind: request.kind,
        requiredCapabilities,
        now,
        ...(ownWork ? { ownWorkOf: request.targetDeviceId } : {}),
      });
      if (
        candidates.length === 0 &&
        targetMode === "device" &&
        request.targetDeviceId
      ) {
        const reconnecting = this.reconnectingDevice({
          snapshot,
          deviceId: request.targetDeviceId,
          kind: request.kind,
          requiredCapabilities,
          now,
          ownWork,
        });
        if (reconnecting) {
          candidates = [reconnecting];
          awaitsReconnect = true;
        }
      }
      if (candidates.length === 0 && decision.onNoEligibleComputer === "cloud") {
        const failover = this.failoverCandidates(
          {
            dispatch_id: dispatchId,
            kind: request.kind,
            subject: request.subject,
            ingress: request.ingress,
            requested_target_mode: targetMode,
            requested_executor_device_id: request.targetDeviceId ?? null,
            requesting_device_id: requestingDeviceId ?? null,
            required_capabilities: JSON.stringify(requiredCapabilities),
            on_no_eligible_computer: "cloud",
          },
          snapshot,
          now,
        )[0];
        if (failover) {
          candidates = [failover];
          failingOver = true;
        }
      }
    }
    const targetConsent =
      targetMode === "device" && request.targetDeviceId && !ownWork
        ? await this.deviceRemoteExecution(request.targetDeviceId, now)
        : undefined;
    if (
      targetConsent !== undefined &&
      targetConsent !== "enabled" &&
      request.targetDeviceId
    ) {
      await this.requestDeviceConsent({
        deviceId: request.targetDeviceId,
        remoteExecution: targetConsent,
        now,
      });
    }
    if (
      decision.kind === "commit" &&
      decision.placement === "computer" &&
      !requestingDeviceId
    ) {
      return await refuse(
        "bad_request",
        "A desktop dispatch must name the device that will run it.",
      );
    }

    let state: DispatchState;
    let placement: "computer" | "cloud" | null = null;
    let executorDeviceId: string | null = null;
    let executorSessionId: string | null = null;
    let onNoEligibleComputer: "cloud" | "blocked" =
      request.subject === "computer" ? "blocked" : "cloud";
    let fallbackReason: string | null = null;
    let errorCode: string | null = null;
    let errorMessage: string | null = null;
    let offerDeadlineAt: number | null = null;
    let leaseExpiresAt: number | null = null;
    let preclaimedSingle: DevicePresenceState | null = null;

    if (decision.kind === "commit") {
      placement = decision.placement;
      fallbackReason = decision.reason;
      if (decision.placement === "cloud") {
        state = "cloud_committed";
        leaseExpiresAt = now + DISPATCH_ACCEPTED_LEASE_MS;
      } else {
        state = "computer_accepted";
        executorDeviceId = requestingDeviceId!;
        executorSessionId =
          this.presenceRow(requestingDeviceId!)?.presenceSessionId ?? null;
        leaseExpiresAt = now + DISPATCH_ACCEPTED_LEASE_MS;
      }
    } else if (decision.kind === "blocked") {
      state = "blocked";
      onNoEligibleComputer = "blocked";
      fallbackReason = decision.reason;
      errorCode = "COMPUTER_REQUIRED_UNAVAILABLE";
      errorMessage =
        "This work requires a computer, but this execution surface cannot safely provide one.";
    } else {
      onNoEligibleComputer = decision.onNoEligibleComputer;
      if (candidates.length > 0) {
        fallbackReason = failingOver
          ? `${FAILOVER_REASON_PREFIX}selected-device-unavailable`
          : decision.reason;
        offerDeadlineAt = awaitsReconnect
          ? Math.max(now + DISPATCH_RECONNECT_GRACE_MS, presenceGraceEndsAt(candidates[0]) ?? 0)
          : now + DISPATCH_OFFER_WINDOW_MS;
        const single =
          !awaitsReconnect &&
          candidates.length === 1 &&
          request.ingress !== "schedule" &&
          candidates[0]?.presenceSessionId &&
          this.connectedSocket(candidates[0].deviceId)
            ? candidates[0]
            : null;
        if (single) {
          // 1-RTT single-candidate pre-claim: older clients still sending `claim` hit the idempotent sameClaim branch.
          state = "computer_claimed";
          executorDeviceId = single.deviceId;
          executorSessionId = single.presenceSessionId;
          leaseExpiresAt = now + DISPATCH_CLAIM_LEASE_MS;
          preclaimedSingle = single;
        } else {
          state = "offering";
        }
      } else if (decision.onNoEligibleComputer === "cloud") {
        state = "cloud_committed";
        placement = "cloud";
        fallbackReason = "no-eligible-paired-computer";
        leaseExpiresAt = now + DISPATCH_ACCEPTED_LEASE_MS;
      } else {
        state = "blocked";
        const explicitDevice = targetMode === "device";
        const refusal = explicitDevice
          ? this.selectedDeviceRefusal({
              deviceId: request.targetDeviceId ?? null,
              now,
              ...(targetConsent ? { remoteExecution: targetConsent } : {}),
            })
          : null;
        fallbackReason = refusal
          ? refusal.fallbackReason
          : explicitDevice
            ? "selected-device-unavailable"
            : "no-eligible-paired-computer";
        errorCode = refusal
          ? refusal.errorCode
          : explicitDevice
            ? "SELECTED_DEVICE_UNAVAILABLE"
            : "COMPUTER_REQUIRED_UNAVAILABLE";
        errorMessage = refusal
          ? refusal.errorMessage
          : explicitDevice
            ? "The selected computer is online but isn't accepting work right now. It may still be starting up, be signed out, have cloud sync off, or not allow work from other devices."
            : "This work requires your paired computer, but no eligible computer is reachable.";
      }
    }

    if (
      state === "cloud_committed" &&
      isComputerOnlyProviderId(input.computerOnlyProvider)
    ) {
      return await refuse(
        "capability_unavailable",
        computerOnlyEngineInCloudMessage(input.computerOnlyProvider),
      );
    }
    if (
      request.kind === "agent" &&
      state === "cloud_committed" &&
      !snapshotAllowsCloudSandbox(snapshot)
    ) {
      return await refuse(
        "subscription_required",
        CLOUD_SANDBOX_SUBSCRIPTION_REQUIRED_MESSAGE,
      );
    }

    const withdrawn = this.ctx.storage.sql
      .exec<DispatchRow>(
        `SELECT * FROM dispatches WHERE idempotency_key = ? AND routing_fingerprint = ?`,
        request.idempotencyKey,
        WITHDRAWN_KEY_FINGERPRINT,
      )
      .toArray()[0];
    if (withdrawn) {
      if (gateHeld) await this.release({ turnId: dispatchId });
      return {
        ok: true,
        response: { protocol: PLACEMENT_PROTOCOL, dispatch: dispatchSummary(withdrawn), replayed: true },
      };
    }
    const landed = this.ctx.storage.sql
      .exec<DispatchRow>(
        `SELECT * FROM dispatches WHERE idempotency_key = ?`,
        request.idempotencyKey,
      )
      .toArray()[0];
    if (landed) {
      if (gateHeld) await this.release({ turnId: dispatchId });
      if (landed.routing_fingerprint !== fingerprint) {
        return fail(
          "conflict",
          "This idempotency key was already used for different execution bytes or routing metadata.",
          false,
        );
      }
      return {
        ok: true,
        response: { protocol: PLACEMENT_PROTOCOL, dispatch: dispatchSummary(landed), replayed: true },
      };
    }
    if (state === "cloud_committed" && input.cloudRunsHere) {
      log("info", "dispatch_left_to_conversation", {
        dispatchId,
        conversationId: request.conversationId,
        deviceId: request.targetDeviceId,
        reason: fallbackReason,
      });
      return await refuse(
        "capability_unavailable",
        "No computer can take this chat right now, so it runs in the cloud.",
      );
    }
    const terminal = state === "blocked";
    const keepsPayload = !terminal && state !== "computer_accepted";
    let row = this.ctx.storage.sql
      .exec<DispatchRow>(
        `INSERT INTO dispatches (
           dispatch_id, idempotency_key, owner_generation, kind, ingress, subject,
           requested_target_mode, requested_executor_device_id, conversation_id,
           parent_turn_id, thread_id, requesting_device_id, pair_grant_device_id,
           required_capabilities, routing_fingerprint, state, placement,
           executor_device_id, executor_presence_session_id,
           on_no_eligible_computer, revision, fallback_reason, cancel_request_id,
           cancel_reason, error_code, error_message, cloud_turn_id,
           cloud_thread_id, payload_json, payload_hash, payload_expires_at,
           offer_deadline_at, lease_expires_at, started_at, gate_held,
           created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
                   1, ?, NULL, NULL, ?, ?, NULL, NULL, ?, ?, ?, ?, ?, NULL, ?, ?, ?)
         RETURNING *`,
        dispatchId,
        request.idempotencyKey,
        snapshot.ownerGeneration,
        request.kind,
        request.ingress,
        request.subject,
        targetMode,
        request.targetDeviceId ?? null,
        request.conversationId,
        request.parentTurnId ?? null,
        request.threadId ?? null,
        requestingDeviceId ?? null,
        pairGrantDeviceId ?? null,
        JSON.stringify(requiredCapabilities),
        fingerprint,
        state,
        placement,
        executorDeviceId,
        executorSessionId,
        onNoEligibleComputer,
        fallbackReason,
        errorCode,
        errorMessage,
        keepsPayload ? payloadJson : null,
        payloadHash,
        keepsPayload ? now + DISPATCH_PAYLOAD_TTL_MS : null,
        offerDeadlineAt,
        leaseExpiresAt,
        gateHeld && !terminal ? 1 : 0,
        now,
        now,
      )
      .one();
    armArchive(this.ownerStore().context(null));
    this.invalidateDispatchDeadlines();
    if (terminal) {
      if (gateHeld) await this.release({ turnId: dispatchId });
    } else if (state === "computer_accepted" && executorDeviceId) {
      this.notifyExecutor(row);
    } else if (
      state === "computer_claimed" &&
      preclaimedSingle &&
      offerDeadlineAt !== null &&
      leaseExpiresAt !== null
    ) {
      if (failingOver) {
        log("info", "dispatch_failover_offered", {
          dispatchId,
          fromDeviceId: request.targetDeviceId,
          deviceId: preclaimedSingle.deviceId,
          reason: "selected-device-unavailable",
        });
      }
      this.openOffer(dispatchId, preclaimedSingle, offerDeadlineAt, now);
      this.ctx.storage.sql.exec(
        `UPDATE dispatch_offers SET status = 'claimed', updated_at = ?
          WHERE dispatch_id = ? AND device_id = ?`,
        now,
        dispatchId,
        preclaimedSingle.deviceId,
      );
      this.pushOffer(row, preclaimedSingle.deviceId, offerDeadlineAt, {
        preclaimedForDeviceId: preclaimedSingle.deviceId,
        claimExpiresAt: leaseExpiresAt,
      });
    } else if (state === "offering" && offerDeadlineAt !== null) {
      if (awaitsReconnect) {
        log("info", "dispatch_offer_awaits_reconnect", {
          dispatchId,
          deviceId: request.targetDeviceId,
        });
      }
      if (failingOver) {
        log("info", "dispatch_failover_offered", {
          dispatchId,
          fromDeviceId: request.targetDeviceId,
          deviceId: candidates[0]?.deviceId,
          reason: "selected-device-unavailable",
        });
      }
      for (const candidate of candidates) {
        this.openOffer(dispatchId, candidate, offerDeadlineAt, now);
        this.pushOffer(row, candidate.deviceId, offerDeadlineAt);
      }
    } else if (state === "cloud_committed") {
      log("info", "dispatch_cloud_route_timing", {
        dispatchId,
        originUserMessageId: request.payload.userMessageEventId,
        receivedAt,
        conversationDispatchAt: Date.now(),
        preparationMs: Math.round(performance.now() - startedAt),
      });
      row = await this.runCloudBranch(row, now);
    }
    await this.scheduleAlarm(now);
    return {
      ok: true,
      response: {
        protocol: PLACEMENT_PROTOCOL,
        dispatch: dispatchSummary(row),
        replayed: false,
      },
    };
  }

  async recordCloudDispatchTerminal(input: {
    ownerGeneration: string;
    turnId: string;
    outcome: "completed" | "failed" | "canceled";
    resultJson?: string;
    errorMessage?: string;
  }): Promise<void> {
    this.ensureSchema();
    if (this.ownerClosed()) return;
    // A conversation's deleted dispatches stay only as withdrawn keys: a late completion for one is dropped.
    const withdrawn = this.ctx.storage.sql
      .exec(
        `SELECT 1 AS found FROM dispatches WHERE cloud_turn_id = ? AND routing_fingerprint = ? LIMIT 1`,
        input.turnId,
        WITHDRAWN_KEY_FINGERPRINT,
      )
      .toArray();
    if (withdrawn.length > 0) return;
    const dispatch = this.ctx.storage.sql
      .exec<{ dispatch_id: string; state: DispatchState }>(
        `SELECT dispatch_id, state FROM dispatches
       WHERE cloud_turn_id = ? AND owner_generation = ? AND placement = 'cloud'`,
        input.turnId,
        input.ownerGeneration,
      )
      .toArray()[0];
    // A start RPC can finish after its terminal. A closed dispatch cannot
    // become runnable again; a late, different result must never replace it.
    if (dispatch && isTerminalDispatchState(dispatch.state)) return;
    // Today agents use the dispatch ID; chat binds its ID before start.
    // Legacy, retried chat handoffs alone can return a new ID after start.
    if (!dispatch && !this.ctx.storage.sql.exec(
      `SELECT 1 FROM dispatches WHERE owner_generation = ? AND cloud_turn_id IS NULL
        AND state IN ('cloud_committed','cancel_pending','reconciliation_required')
        AND (dispatch_id = ? OR (kind = 'chat' AND cloud_attempts > 1)) LIMIT 1`,
      input.ownerGeneration, input.turnId,
    ).toArray().length) return;
    this.ctx.storage.sql.exec(
      `INSERT OR IGNORE INTO cloud_dispatch_terminals
       (turn_id, owner_generation, outcome, result_json, error_message, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
      input.turnId,
      input.ownerGeneration,
      input.outcome,
      input.resultJson ?? null,
      input.errorMessage ?? null,
      Date.now(),
    );
    armArchive(this.ownerStore().context(null));
    if (dispatch) await this.dispatchStatus(dispatch.dispatch_id);
    else await this.scheduleAlarm(Date.now());
  }

  // Hot hits stay local. On an archive miss, a concurrent placement still
  // wins: submit and withdrawal re-read SQL before their synchronous insert.
  private async placementRecord(key: string): ReturnType<typeof readArchivedDispatch> {
    return this.ctx.storage.sql.exec<DispatchRow>(
      "SELECT * FROM dispatches WHERE idempotency_key = ?", key,
    ).toArray()[0] ?? await readArchivedDispatch(this.ownerStore().context(null), key, false);
  }

  async dispatchKnown(idempotencyKey: string): Promise<boolean> {
    this.ensureSchema();
    return !!await this.placementRecord(idempotencyKey);
  }

  async placementByKey(idempotencyKey: string): Promise<DispatchSummary | null> {
    this.ensureSchema();
    const row = await this.placementRecord(idempotencyKey);
    if (row && "retired" in row) return retiredSummary(row.retired, idempotencyKey);
    return row && row.routing_fingerprint !== WITHDRAWN_KEY_FINGERPRINT ? dispatchSummary(row) : null;
  }

  protected async closedDispatch(
    dispatchId: string, executor?: { deviceId: string; presenceSessionId?: string },
  ): Promise<OwnerGateStatusResult> {
    const row = await readArchivedDispatch(this.ownerStore().context(null), dispatchId, true);
    if (!row) return fail("not_found", "Dispatch not found.", false);
    if (executor && !("retired" in row) && (row.executor_device_id !== executor.deviceId ||
        row.executor_presence_session_id !== executor.presenceSessionId)) {
      return fail("forbidden", "This runtime session does not own the dispatch.", false);
    }
    const dispatch = "retired" in row ? retiredSummary(row.retired) : dispatchSummary(row);
    return { ok: true, response: { protocol: PLACEMENT_PROTOCOL, dispatch } };
  }
  async dispatchStatus(dispatchId: string): Promise<OwnerGateStatusResult> {
    this.ensureSchema();
    let row = this.dispatchRow(dispatchId.trim());
    if (!row) return await this.closedDispatch(dispatchId.trim());
    const receipt =
      row.placement === "cloud" && row.cloud_turn_id
        ? this.ctx.storage.sql
            .exec<{
              outcome: "completed" | "failed" | "canceled";
              result_json: string | null;
              error_message: string | null;
            }>(
              `SELECT outcome, result_json, error_message FROM cloud_dispatch_terminals
           WHERE turn_id = ? AND owner_generation = ?`,
              row.cloud_turn_id,
              row.owner_generation,
            )
            .toArray()[0]
        : undefined;
    if (receipt && !isTerminalDispatchState(row.state)) {
      const ended = await this.transitionDispatch(
        row,
        receipt.outcome,
        {
          error_message: receipt.error_message,
          payload_json: null,
          payload_expires_at: null,
          lease_expires_at: null,
        },
        Date.now(),
      );
      row = ended.row;
      if (ended.applied) await this.releaseGate(row);
      await this.flushScheduledJobs("cloud_dispatch_terminal", Date.now(), {
        alwaysScheduleAlarm: true,
      });
    }
    return {
      ok: true,
      response: {
        protocol: PLACEMENT_PROTOCOL,
        dispatch: {
          ...dispatchSummary(row),
          ...(receipt?.result_json ? { resultJson: receipt.result_json } : {}),
        },
      },
    };
  }

  async steerDispatch(input: {
    dispatchId: string;
    messageId: string;
    text: string;
  }): Promise<{ delivered: boolean; reason?: "not_running" | "unreachable" | "timeout" }> {
    this.ensureSchema();
    const row = this.dispatchRow(input.dispatchId.trim());
    if (
      !row ||
      row.kind !== "agent" ||
      !row.executor_device_id ||
      (row.state !== "computer_accepted" && row.state !== "computer_running")
    ) {
      return { delivered: false, reason: "not_running" };
    }
    const socket = this.liveSocket(row.executor_device_id);
    if (!socket) return { delivered: false, reason: "unreachable" };
    const key = `${row.dispatch_id}:${input.messageId}`;
    const acknowledged = withTimeout(
      new Promise<boolean | "timeout">((resolve) => {
        this.steerAcks.set(key, (delivered) => {
          this.steerAcks.delete(key);
          resolve(delivered);
        });
      }),
      STEER_ACK_TIMEOUT_MS,
      "steer acknowledgement timed out",
    ).catch(() => {
      this.steerAcks.delete(key);
      return "timeout" as const;
    });
    this.send(socket, {
      type: "steer",
      dispatchId: row.dispatch_id,
      messageId: input.messageId,
      text: input.text,
    });
    const answer = await acknowledged;
    if (answer === "timeout") return { delivered: false, reason: "timeout" };
    return answer ? { delivered: true } : { delivered: false, reason: "not_running" };
  }

  async messageLocalAgent(input: {
    deviceId: string;
    threadId: string;
    ownerGeneration: string;
    messageId: string;
    text: string;
    sender?: "user" | "starter" | "other";
    model?: string;
  }): Promise<{
    outcome: AgentMessageDeviceOutcome | "unreachable" | "timeout";
  }> {
    const socket = this.liveSocket(input.deviceId);
    if (!socket) return { outcome: "unreachable" };
    const key = `${input.deviceId}:${input.messageId}`;
    const acknowledged = withTimeout(
      new Promise<AgentMessageDeviceOutcome>((resolve) => {
        this.localAgentMessageAcks.set(key, (outcome) => {
          this.localAgentMessageAcks.delete(key);
          resolve(outcome);
        });
      }),
      LOCAL_AGENT_MESSAGE_ACK_TIMEOUT_MS,
      "agent message acknowledgement timed out",
    ).catch(() => {
      this.localAgentMessageAcks.delete(key);
      return "timeout" as const;
    });
    this.send(socket, {
      type: "agent-message",
      messageId: input.messageId,
      threadId: input.threadId,
      ownerGeneration: input.ownerGeneration,
      text: input.text,
      ...(input.sender ? { sender: input.sender } : {}),
      ...(input.model ? { model: input.model } : {}),
    });
    return { outcome: await acknowledged };
  }

  async stopLocalAgent(input: {
    deviceId: string;
    threadId: string;
    ownerGeneration: string;
    commandId: string;
  }): Promise<{
    outcome: AgentStopDeviceOutcome | "unreachable" | "timeout";
    receipt?: AgentStopDeviceReceipt;
  }> {
    const socket = this.liveSocket(input.deviceId);
    if (!socket) return { outcome: "unreachable" };
    const key = `${input.deviceId}:${input.commandId}`;
    const acknowledged = withTimeout(
      new Promise<{ outcome: AgentStopDeviceOutcome; receipt?: AgentStopDeviceReceipt }>((resolve) => {
        this.localAgentStopAcks.set(key, (outcome, receipt) => {
          this.localAgentStopAcks.delete(key);
          resolve({ outcome, ...(receipt ? { receipt } : {}) });
        });
      }),
      LOCAL_AGENT_MESSAGE_ACK_TIMEOUT_MS,
      "agent stop acknowledgement timed out",
    ).catch(() => {
      this.localAgentStopAcks.delete(key);
      return { outcome: "timeout" as const };
    });
    this.send(socket, {
      type: "agent-pause",
      commandId: input.commandId,
      threadId: input.threadId,
      ownerGeneration: input.ownerGeneration,
    });
    return await acknowledged;
  }

  async withdrawDispatchKey(
    input: OwnerGateWithdrawKeyInput,
  ): Promise<OwnerGateStatusResult> {
    this.ensureSchema();
    const now = input.now ?? Date.now();
    const idempotencyKey = input.idempotencyKey.trim();
    const conversationId = input.conversationId.trim();
    if (!idempotencyKey || idempotencyKey.length > 128 || !conversationId || conversationId.length > 512) {
      return fail("bad_request", "idempotencyKey and conversationId are required.", false);
    }
    const stored = () =>
      this.ctx.storage.sql
        .exec<DispatchRow>(`SELECT * FROM dispatches WHERE idempotency_key = ?`, idempotencyKey)
        .toArray()[0];
    const found = await this.placementRecord(idempotencyKey);
    if (found && "retired" in found) {
      return { ok: true, response: { protocol: PLACEMENT_PROTOCOL, dispatch: retiredSummary(found.retired, idempotencyKey, conversationId) } };
    }
    if (found) {
      return { ok: true, response: { protocol: PLACEMENT_PROTOCOL, dispatch: dispatchSummary(found) } };
    }
    const resolved = await this.submitSnapshot(undefined, now);
    if (!resolved.ok) return resolved;
    const raced = stored();
    if (raced) {
      return { ok: true, response: { protocol: PLACEMENT_PROTOCOL, dispatch: dispatchSummary(raced) } };
    }
    const dispatchId = `dsp:${crypto.randomUUID()}`;
    const inserted = this.ctx.storage.sql
      .exec<DispatchRow>(
        `INSERT INTO dispatches (
           dispatch_id, idempotency_key, owner_generation, kind, ingress, subject,
           conversation_id, required_capabilities, routing_fingerprint, state,
           on_no_eligible_computer, revision, cancel_request_id, cancel_reason,
           payload_hash, gate_held, created_at, updated_at
         ) VALUES (?, ?, ?, 'chat', 'browser', 'cloud', ?, '[]', ?, 'canceled',
                   'blocked', 1, ?, ?, '', 0, ?, ?)
         RETURNING *`,
        dispatchId,
        idempotencyKey,
        resolved.snapshot.ownerGeneration,
        conversationId,
        WITHDRAWN_KEY_FINGERPRINT,
        `withdraw:${idempotencyKey}`,
        "Canceled by the user before Stella answered the send.",
        now,
        now,
      )
      .one();
    armArchive(this.ownerStore().context(null));
    this.invalidateDispatchDeadlines();
    await this.scheduleAlarm(now);
    return {
      ok: true,
      response: { protocol: PLACEMENT_PROTOCOL, dispatch: dispatchSummary(inserted) },
    };
  }

  async cancelDispatch(
    input: OwnerGateCancelInput,
  ): Promise<OwnerGateStatusResult> {
    this.ensureSchema();
    const now = input.now ?? Date.now();
    const row = this.dispatchRow(input.dispatchId.trim());
    if (!row) return await this.closedDispatch(input.dispatchId.trim());
    const cancelRequestId = input.cancelRequestId.trim().slice(0, 128);
    if (!cancelRequestId) {
      return fail("bad_request", "cancelRequestId is required.", false);
    }
    if (row.cancel_request_id && row.cancel_request_id !== cancelRequestId) {
      return fail(
        "conflict",
        "A different cancellation request already owns this dispatch.",
        false,
      );
    }
    if (isTerminalDispatchState(row.state)) {
      return {
        ok: true,
        response: {
          protocol: PLACEMENT_PROTOCOL,
          dispatch: dispatchSummary(row),
        },
      };
    }
    const reason = input.reason?.trim().slice(0, 512) ?? "";
    const unaccepted =
      row.state === "offering" || row.state === "computer_claimed";
    if (input.onlyUnaccepted && !unaccepted) {
      return {
        ok: true,
        response: { protocol: PLACEMENT_PROTOCOL, dispatch: dispatchSummary(row) },
      };
    }
    const cloudNeverStarted =
      row.state === "cloud_committed" && !row.cloud_turn_id;
    this.withdrawOffers(row.dispatch_id, null, "canceled", now);
    const transition = await this.transitionDispatch(
      row,
      unaccepted || cloudNeverStarted
        ? "canceled"
        : row.state === "reconciliation_required"
          ? row.state
          : "cancel_pending",
      {
        cancel_request_id: cancelRequestId,
        ...(reason ? { cancel_reason: reason } : {}),
        ...(row.state !== "reconciliation_required" && !row.lease_expires_at
          ? { lease_expires_at: now + DISPATCH_ACCEPTED_LEASE_MS }
          : {}),
        ...(unaccepted || cloudNeverStarted
          ? {
              payload_json: null,
              payload_expires_at: null,
              offer_deadline_at: null,
              lease_expires_at: null,
              executor_device_id: null,
              executor_presence_session_id: null,
            }
          : {}),
      },
      now,
      { notifyExecutor: false },
    );
    const next = transition.row;
    if (transition.applied && (unaccepted || cloudNeverStarted)) {
      await this.releaseGate(next);
    } else if (!transition.applied) {
      return {
        ok: true,
        response: { protocol: PLACEMENT_PROTOCOL, dispatch: dispatchSummary(next) },
      };
    } else if (next.placement === "computer" && next.executor_device_id) {
      const socket = this.connectedSocket(next.executor_device_id);
      if (socket) {
        this.send(socket, {
          type: "cancel",
          dispatchId: next.dispatch_id,
          cancelRequestId,
          reason: reason || "The turn was stopped.",
        });
      }
    } else if (next.placement === "cloud" && next.cloud_turn_id) {
      await this.cancelCloudDispatch(next, cancelRequestId, reason);
    }
    await this.scheduleAlarm(now);
    return {
      ok: true,
      response: {
        protocol: PLACEMENT_PROTOCOL,
        dispatch: dispatchSummary(next),
      },
    };
  }

  async alarm(): Promise<void> {
    this.invalidateCachedAlarm();
    await this.conversationCalls.alarm(
      () => this.runOwnerAlarm(),
      () => this.scheduleAlarm(Date.now(), { preserveExisting: true }),
    );
  }

  private async runOwnerAlarm(): Promise<void> {
    this.ensureSchema();
    const now = Date.now();
    try {
      const pendingFence = await this.modelGrants().pendingFenceBarrier();
      this.pendingFenceBarrierCache = Boolean(pendingFence);
      if (pendingFence?.path === "begin") {
        await this.beginOwnerFence(
          pendingFence.body as OwnerFenceBeginInput,
        ).catch((error: unknown) => {
          log("error", "owner_grant_fence_retry_pending", {
            message:
              error instanceof Error
                ? error.message
                : "Owner fence replay failed.",
          });
        });
      }
      await this.expirePresence(now);
      await this.expireDispatches(now);
      this.pruneClosedOffers(now);
      await this.drainDueJobsFromAlarm(now);
      const pendingPolicy = await this.memoryPolicy().pending();
      this.pendingMemoryPolicyCache = pendingPolicy;
      if (pendingPolicy) {
        await this.memoryPolicy()
          .retry()
          .catch((error: unknown) => {
            log("error", "memory_policy_retry_pending", {
              message:
                error instanceof Error
                  ? error.message
                  : "Memory policy retry failed.",
            });
          });
        this.pendingMemoryPolicyCache = undefined;
      }
    } finally {
      await this.scheduleAlarm(now, {
        preserveExisting: false,
        afterAlarm: true,
      });
    }
  }
}
