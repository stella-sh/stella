import type { AgentModelReasoningEffort, CloudExecutionSelection } from "@stella/contracts/agent-engine";
import type { CloudClaudeAccountRef } from "@stella/contracts/cloud-native-state";
import type { CloudSkillCatalogSnapshot } from "../cloud-home-store.js";
import type { OwnerHomeContext } from "../owner-home-context.js";
import type { ResolvedTurnState } from "../turn-state-registry.js";
import type { OwnerSnapshot } from "@stella/contracts/turn-plane/owner-snapshot";
import type { AgentWorkspaceSize } from "@stella/contracts/turn-plane/turn-start";
import type { InstanceSize } from "../instance-size.js";
import type {
  DispatchState,
  DevicesResponse,
  DispatchError,
  DispatchStatusResponse,
  DispatchSubmitRequest,
  DispatchSubmitResponse,
} from "@stella/contracts/turn-plane/placement";
import type {
  OwnerFenceLeaseNamespace,
  OwnerFenceLeaseRole,
} from "../owner-fence-store.js";

export type OwnerGateEnv = Pick<
  Cloudflare.Env,
  "BUILDER_SERVICE_SECRET" | "BACKUP_BUCKET" | "MODEL_GATEWAY_CONTROL"
> &
  Partial<
    Pick<
      Cloudflare.Env,
      | "AGENT_HOME"
      | "AGENT_SPARES"
      | "Sandbox"
      | "DB"
      | "TURN_TIMEOUT_MS"
      | "ORCHESTRATOR_SESSIONS"
      | "BUILD_SESSIONS"
      | "CAPABILITY_SIGNING_KEY"
      | "CAPABILITY_SIGNING_KID"
      | "TELEMETRY"
      | "TELEMETRY_ENVIRONMENT"
    >
  >;

export type OwnerGateLane = "chat" | "agent";

export type OwnerGateAdmitInput = {
  lane: OwnerGateLane;
  turnId: string;
  conversationId: string;
  expectedGeneration?: string;
  deferCloudSandboxCheck?: boolean;
  now?: number;
};

export type OwnerGateRefusalCode =
  | "owner_purged"
  | "sign_in_required"
  | "subscription_required"
  | "owner_suspended"
  | "generation_stale"
  | "internal";

export type OwnerGateRefusal = {
  ok: false;
  code: OwnerGateRefusalCode;
  message: string;
  retryable: boolean;
  retryAfterMs?: number;
};

export type OwnerGateAdmission =
  | { ok: true; snapshot: OwnerSnapshot; replayed: boolean }
  | OwnerGateRefusal;

export type OwnerGateAdmissionWithLease =
  | {
      admission: Extract<OwnerGateAdmission, { ok: true }>;
      homeContext?: OwnerHomeContext;
      destinations?: DevicesResponse;
      /** Ready spare's pre-assigned thread id so OrchestratorSession can re-wake its BuildSession DO in parallel. */
      spareThreadId?: string;
      lease: OwnerGateFenceLeaseOutcome;
    }
  | {
      admission: OwnerGateRefusal;
      lease: { status: "skipped"; reason: "admission_refused" };
    };

export type OwnerGateFenceLeaseRequest = {
  leaseId: string;
  sessionId: string;
  turnId: string;
  ownerGeneration: string;
  namespace: OwnerFenceLeaseNamespace;
  role: OwnerFenceLeaseRole;
  generation?: string;
  expiresAt?: number;
};

export type OwnerGateFenceLeaseOutcome =
  | { status: "registered"; generation: string; expiresAt: number }
  | { status: "refused"; httpStatus: number; code?: string; error?: string }
  | { status: "skipped"; reason: "not_writable" | "generation_stale" };

export type OwnerGateSnapshotWithLease =
  | { snapshot: OwnerSnapshot; lease: OwnerGateFenceLeaseOutcome }
  | {
      snapshot: null;
      snapshotError: {
        code: "owner_purged" | "internal";
        message: string;
        retryable: boolean;
      };
      lease: { status: "skipped"; reason: "snapshot_unavailable" };
    };

export type DispatchRow = {
  dispatch_id: string;
  idempotency_key: string;
  owner_generation: string;
  kind: string;
  ingress: string;
  subject: string;
  requested_target_mode: string | null;
  requested_executor_device_id: string | null;
  conversation_id: string;
  parent_turn_id: string | null;
  thread_id: string | null;
  requesting_device_id: string | null;
  pair_grant_device_id: string | null;
  required_capabilities: string;
  routing_fingerprint: string;
  state: DispatchState;
  placement: string | null;
  executor_device_id: string | null;
  executor_presence_session_id: string | null;
  on_no_eligible_computer: string;
  revision: number;
  fallback_reason: string | null;
  cancel_request_id: string | null;
  cancel_reason: string | null;
  error_code: string | null;
  error_message: string | null;
  result_json?: string | null;
  cloud_turn_id: string | null;
  cloud_thread_id: string | null;
  payload_json: string | null;
  payload_hash: string;
  payload_expires_at: number | null;
  offer_deadline_at: number | null;
  lease_expires_at: number | null;
  started_at: number | null;
  cloud_attempts: number;
  cloud_retry_at: number | null;
  gate_held: number;
  created_at: number;
  updated_at: number;
};

export type DispatchPatch = Partial<
  Pick<
    DispatchRow,
    Exclude<
      keyof DispatchRow,
      | "dispatch_id"
      | "state"
      | "revision"
      | "updated_at"
      | "created_at"
      | "gate_held"
    >
  >
>;

export type DispatchTransition = { applied: boolean; row: DispatchRow };

export type OwnerGateSubmitInput = {
  request: DispatchSubmitRequest;
  expectedGeneration?: string;
  pairGrantDeviceId?: string;
  /** The sender picked an engine that runs only on a computer (dropped from the stored payload). */
  computerOnlyProvider?: string;
  /** The conversation itself is asking, from the cloud, to run its chat on a computer, and runs the chat there itself
   * when no computer can take it now. The gate then refuses instead of starting it in the cloud: that start calls
   * back into the conversation, which is waiting on this submit while it holds its turn admission. */
  cloudRunsHere?: true;
  now?: number;
};

export type OwnerGateCancelInput = {
  dispatchId: string;
  cancelRequestId: string;
  reason?: string;
  /** Withdraw it only while no computer or cloud has taken it; otherwise leave it and return it as it is. */
  onlyUnaccepted?: true;
  now?: number;
};

export type OwnerGateWithdrawKeyInput = {
  idempotencyKey: string;
  conversationId: string;
  now?: number;
};

export type OwnerGateDispatchResult =
  | { ok: true; response: DispatchSubmitResponse }
  | { ok: false; error: DispatchError["error"] };

export type OwnerGateStatusResult =
  | { ok: true; response: DispatchStatusResponse }
  | { ok: false; error: DispatchError["error"] };

/** One handout of the owner's spare agent container; only its claimer can give it back. */
export type AgentSpareClaim = {
  sandboxId: string;
  claim: string;
  threadId?: string;
  slotAcquired?: boolean;
};

export type AgentSpareReturnDisposition = "kept" | "displaced" | "consumed" | "unrecognized";

/**
 * What takes or wakes the owner's spare: a task's container (a Claude Code child or any agent turn a session admits),
 * a pi orchestrator's task, or a Claude Code orchestrator's own container. Logged with the trigger so spare cost
 * splits by path.
 */
export type SparePurpose = "task" | "pi" | "orchestrator";
/** Why the next spare is wanted: a task just started, the user sent a message, or the user is typing. */
export type SpareTrigger = "task" | "message" | "typing";

/** The owner's spare as the gate named it, for the build session that boots or wakes it. */
export type ReservedAgentSpare = {
  sandboxId: string;
  threadId?: string;
  ownerGeneration: string;
  /** Already named: a boot is under way (not ready) or it is running (ready). */
  existing: boolean;
  ready: boolean;
  claudePrewarm?: AgentSpareClaudePrewarm;
};

/** The gate's request to boot or wake the named spare. */
export type AgentSpareBoot = {
  ownerId: string;
  purpose: SparePurpose;
  trigger: SpareTrigger;
  spare: ReservedAgentSpare;
};

/** One ask for the owner's spare; the owner gate decides whether it fits and keeps the next one booting. */
export type SpareClaimRequest = {
  purpose: SparePurpose;
  /** The conversation the work belongs to: a Slack crew's works in its crew's world, which the spare never holds. */
  conversationId?: string;
  size: InstanceSize;
  attempt: number;
  /**
   * Boot the next spare now, for work the user started that has no later point where it is accepted (pi). A build
   * session refills once it accepts its turn instead, so work that never starts boots none.
   */
  refill?: boolean;
  /** Takes the container slot for this holder in the same step, making the claim final (pi). */
  holder?: string;
};

export type AgentSpareClaudePrewarm = {
  accountKey: string;
  model: string;
  reasoningEffort: AgentModelReasoningEffort;
  memoryEnabled: boolean;
  worldMemoryEmpty: boolean;
};

export type PreclaimedAgentStart = {
  lease?: {
    leaseId: string;
    generation: string;
    expiresAt: number;
  };
  spareAttemptedByCaller?: boolean;
  spareClaim?: AgentSpareClaim;
  /** Present when OwnerGate already acquired the agent_containers slot for this sandboxId. */
  acquiredSandboxId?: string;
  /** Holder recorded on the agent_containers slot so every release is holder-scoped. */
  slotHolder?: string;
  claudeAccount?: CloudClaudeAccountRef | { missing: true; email?: string };
  devices?: DevicesResponse;
  generalSkills?: CloudSkillCatalogSnapshot;
  memoryEnabled?: boolean;
  worldMemoryEmpty?: boolean;
  agentLogEmpty?: boolean;
  emptyHistoryTurnState?: ResolvedTurnState;
};

export type OwnerGateAdmitAgentStartInput = {
  turnId: string;
  conversationId: string;
  expectedGeneration: string;
  attemptGeneration?: number;
  execution: CloudExecutionSelection;
  fallbackThreadId: string;
  allowSpareThreadId?: boolean;
  /** The conversation the agent works for, when it is not `conversationId` (the spare only fits its owner's world). */
  originConversationId?: string;
  workspace?: AgentWorkspaceSize;
  leaseId?: string;
  now?: number;
};

export type OwnerGateAdmitAgentStartResult =
  | {
      ok: true;
      snapshot: OwnerSnapshot;
      replayed: boolean;
      threadId: string;
      preclaimed?: PreclaimedAgentStart;
    }
  | {
      ok: false;
      refusal?: OwnerGateRefusal;
      executionUnavailable?: string;
      fenceRefused?: Exclude<OwnerGateFenceLeaseOutcome, { status: "registered" }>;
    };
