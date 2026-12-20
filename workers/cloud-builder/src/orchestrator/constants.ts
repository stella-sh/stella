import type { TurnEventEvent } from "@stella/contracts/turn-plane/owner-events";
import { APPEND_WINDOW_MAX_BYTES } from "../conversation-types.js";
import { CLOUD_BUILDER_BODY_LIMITS } from "../request-ingress.js";

export const CONNECT_CARD_WAIT_MS = 5 * 60_000;
export const CONNECT_CARD_POLL_MS = 2_000;
export const BROWSER_HANDOFF_POLL_MS = 2_000;
export const BROWSER_HANDOFF_GRACE_MS = 60_000;
export const WAKE_REPORT_INLINE_MAX_BYTES = 512 * 1024;

export const CHAT_WATCHDOG_MS = 5 * 60_000;
export const AGENT_RUNTIME_KEY = "agentRuntime";

export const PI_DEVICE_AGENT_PREFIX = "pi:device-agent:";

export const piThreadKey = (threadId: string): string =>
  `pi:thread:${threadId}`;

export const PI_JOURNAL_IMPORT_BATCH = 200;
export const PI_MIRRORED_KEY = "piMirroredEntry";
export const PI_LIVE_KEY = "piLive";
export const PI_WAKE_RECHECK_KEY = "piWakeRecheck";
export const PI_WAKE_RECHECK_EVERY_MS = 60_000;
export const PI_WAKE_RECHECK_FOR_MS = 24 * 60 * 60_000;
export const PI_BRAIN_KEY = "piBrain";
export const PI_BRAIN_CLEARED_EPOCH_KEY = "piBrainClearedEpoch";
export const JOURNAL_CHECKPOINT_KEY = "journalCheckpoint";
export const ERASED_SPAN_KEY = "erasedSpan";
/** Where a conversation's erased messages begin: the first one's place, and when it was written. */
export type ErasedSpan = { seq: number; at: number };
export const CLAUDE_CODE_SESSION_KEY = "claudeCodeSession:";
export const CHECKPOINT_TURN_SCAN = 64;
export const BRAIN_HANDOFF_KEY = "brainHandoff";

export const AGENT_RECONCILE_INTERVAL_MS = 60_000;
export const AGENTS_VIEW_KEY = "runningAgentsView";

export const AGENTS_UNOWNED_SETTLED_KEY = "agentsUnownedSettledAt";
export const AGENT_OWNER_RECORD_LAG_MS = 10 * 60_000;
export const PI_HEARTBEAT_MS = 30_000;
export const CHAT_TURN_HEARTBEAT_MS = 15_000;
export const CHAT_RESUME_MAX = 2;
export const CHAT_RESUME_MAX_AGE_MS = 15 * 60_000;
export const CHAT_RESUME_DEADLINE_MARGIN_MS = 30_000;
export const CHAT_TURN_PHASE_KEY = "turnPhase";
export const TERMINAL_DELIVERY_ATTEMPTS = 5;
export const LEGACY_CHAT_TURN_PHASE_KEYS = [
  "terminal",
  "terminalOwed",
  "terminalDelivered",
  "alarmAttempts",
  "turnWatchdogAt",
  "turnStartedAt",
  "turnResume",
] as const;
export const CHAT_TURN_MODEL_CAPABILITY_KEY = "turnModelCapability";

export const OWNER_PURGE_STALE_LEASE_GRACE_MS = 35_000;
export const LOCAL_TURN_LEASE_MS = 2 * 60_000;
/** A turn whose end fails this often is saved with its largest records shortened: the rest of it matters more. */
export const LOCAL_TURN_FINISH_WHOLE_TRIES = 6;
export const LOCAL_TURN_LAPSE_HOLD_MS = 3 * 60_000;
export const LOCAL_TURN_CANCEL_GRACE_MS = 45_000;
export const LOCAL_TURN_BEGIN_MAX_BYTES = CLOUD_BUILDER_BODY_LIMITS.localTurnBegin;
export const LOCAL_TURN_FINISH_MAX_ROWS = 1_024;
export const LOCAL_TURN_FINISH_MAX_BYTES = APPEND_WINDOW_MAX_BYTES;
export const LOCAL_TURN_LEASE_KEY = "localTurnLease";
const LOCAL_TURN_RECEIPT_PREFIX = "localTurnReceipt:";
const LOCAL_CLIENT_MESSAGE_PREFIX = "localClientMessage:";
const CHAT_TURN_ADMISSION_PREFIX = "chatTurnAdmission:";
export const ORCHESTRATOR_FENCE_LEASE_RECEIPT_PREFIX =
  "orchestratorFenceLeaseReceipt:";
export const OWNER_FENCE_RUN_SLOT_PREFIX = "ownerFenceRunSlot:";
export const localTurnReceiptKey = (turnId: string): string =>
  `${LOCAL_TURN_RECEIPT_PREFIX}${turnId}`;
export const localClientMessageKey = (clientMsgId: string): string =>
  `${LOCAL_CLIENT_MESSAGE_PREFIX}${clientMsgId}`;
export const chatTurnAdmissionKey = (clientMsgId: string): string =>
  `${CHAT_TURN_ADMISSION_PREFIX}${clientMsgId}`;
const TURN_EVENT_SEQ_PREFIX = "turnEventSeq:";
export const turnEventSeqKey = (turnId: string): string =>
  `${TURN_EVENT_SEQ_PREFIX}${turnId}`;
export const CONVERSATION_PROJECTED_KEY = "conversationProjected";
export const CONVERSATION_EXECUTION_KEY = "conversationExecution";
export const OWNER_EVENT_BATCH_PREFIX = "ownerEventBatch:";
export const OWNER_EVENT_DEBT_RETRY_MS = 30_000;

export const ownerPurgeImportedLeaseKey = (leaseId: string): string =>
  `ownerPurgeImportedLease:${leaseId}`;
export const orchestratorFenceLeaseReceiptKey = (leaseId: string): string =>
  `${ORCHESTRATOR_FENCE_LEASE_RECEIPT_PREFIX}${leaseId}`;

export const TERMINAL_STATUS: Record<
  string,
  NonNullable<TurnEventEvent["terminalStatus"]>
> = {
  completed: "completed",
  failed: "failed",
  canceled: "canceled",
  timeout: "failed",
};

export const LIVE_TOOL_LIMIT = 24;

export const TERMINAL_NOTICE = {
  timeout: "This took longer than expected, so Stella stopped. Try again.",
  canceled: "Stopped.",
  failed: "Stella hit a problem answering this. Try again.",
  interrupted: "Stella was interrupted answering this. Try again.",
} as const;

export const CLOUD_CONTEXT_NOTICE =
  "Stella couldn't load the required cloud context safely. Try again.";
/** The running-agents list is read at most this often, however many agents start or finish at once. */
export const AGENTS_REFRESH_MIN_MS = 1_000;
