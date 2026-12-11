import {
  DISPATCH_ACCEPTED_LEASE_MS,
  type AgentMessageDeviceOutcome,
  type AgentStopDeviceOutcome,
} from "@stella/contracts/turn-plane/placement";

export const HEADER_PRESENCE_DEVICE_ID = "x-stella-device-id";

export const HEADER_DEVICE_REQUEST_MOBILE_ID =
  "x-stella-device-request-mobile-id";
export const HEADER_DEVICE_REQUEST_ID = "x-stella-device-request-id";
export const HEADER_DEVICE_REQUEST_METHOD = "x-stella-device-request-method";

export const OWNER_GATE_RUNNING_GRACE_MS = 60_000;
export const HOSTING_DAY_KEY = "hostingDay";
export const CODE_RESTART_KEY = "codeRestartedAt";
export const AGENT_SPARE_KEY = "agentSpare";
export const AGENT_SPARE_UNREADY_TTL_MS = 30_000;
/** A running spare is woken at most this often (it sleeps only after minutes idle). */
export const AGENT_SPARE_WAKE_INTERVAL_MS = 60_000;
export const WORLD_MEMORY_EMPTY_KEY = "worldMemoryEmpty";
export const AGENT_SPARE_CLAIM_PREFIX = "agentSpareClaim:";
/** A claimed spare's return can be replayed for this long, which outlasts any claimer's retries. */
export const AGENT_SPARE_CLAIM_RETENTION_MS = 24 * 60 * 60_000;
/** Persisted first-attempt agent start allocation keyed by turnId so retries reuse instead of leaking. */
export const AGENT_START_PREFIX = "agentStart:";
export const AGENT_START_RETENTION_MS = 24 * 60 * 60_000;
/** When one of the owner's cloud tasks last started or ended in an agent container (never the chat's own container). */
export const AGENT_CONTAINER_USED_KEY = "agentContainerUsedAt";
/**
 * Only an owner whose cloud task started or ended this recently gets a spare booted ahead of the next one. Someone who
 * only chats never has one, so a chat turn or typing costs no spare; someone working through tasks keeps the warm start.
 */
export const AGENT_SPARE_RECENT_USE_MS = 30 * 60_000;
/** Remembers recent Claude Code child spawns so Worker-hosted orchestrators also get pre-booted Claude keepers in spares. */
export const AGENT_SPARE_CLAUDE_CHILD_KEY = "agentSpareClaudeChild";
export const AGENT_SPARE_CLAUDE_CHILD_TTL_MS = 24 * 60 * 60_000;
/** An owner gate that finds its code outdated restarts at most this often. */
export const CODE_RESTART_EVERY_MS = 10 * 60_000;
export const HOSTING_DAILY_REQUEST_CAP = 1_000_000;
export const HOSTING_BUDGET_MESSAGE =
  "Its owner's Stella budget for this period is used up. It will be back when the budget resets or the owner adds credit.";
export const HOSTING_CAP_MESSAGE =
  "It served more requests today than Stella allows for one account. It will be back tomorrow.";
export const DISPATCH_RECONCILE_MAX_MS = 3_600_000;
export const DISPATCH_STOP_HOLD_MS = 7 * 24 * 60 * 60_000;
export const DISPATCH_CLOUD_RETRY_DELAY_MS = 1_000;
export const DISPATCH_CLOUD_MAX_ATTEMPTS = 2;
export const DEFAULT_TURN_TIMEOUT_MS = 900_000;
export const OWNER_MODEL_GRANT_FREEZE_TIMEOUT_MS = 5_000;
export const CLOUD_CHAT_READER_PREPARE_TIMEOUT_MS = 1_000;

export const CLOUD_CHAT_READER_PREPARE_CACHE_MAX = 128;
export const SNAPSHOT_TTL_MS = 30_000;

export const STEER_ACK_TIMEOUT_MS = 10_000;
export const LOCAL_AGENT_MESSAGE_ACK_TIMEOUT_MS = 8_000;
export const AGENT_STOP_OUTCOMES: ReadonlySet<string> =
  new Set<AgentStopDeviceOutcome>([
    "stopped",
    "paused",
    "not_running",
    "not_found",
    "refused",
  ]);
export const AGENT_MESSAGE_OUTCOMES: ReadonlySet<string> =
  new Set<AgentMessageDeviceOutcome>([
    "steered",
    "queued",
    "resumed",
    "not_found",
    "refused",
  ]);

export const ALARM_MIN_DELAY_MS = 1_000;
export const ALARM_HOT_REARM_MS = 2_000;
export const ALARM_HOT_STREAK_KEY = "alarmHotStreak";
export const ALARM_BACKOFF_KEY = "alarmBackoff";
export type AlarmBackoff = { until: number; sources: string[] };
export const ALARM_HOT_STREAK_LIMIT = 10;
export const ALARM_MAX_BACKOFF_MS = 60_000;
/**
 * When another session is watching `devices.list`, wake on this cadence (rather than every 60s
 * stale window) to catch silent half-open TCP drops; clean closes/errors drop immediately, and
 * active requests or a newly connecting `/live` client still enforce the exact 60s stale window.
 */
export const PRESENCE_STALE_WATCH_INTERVAL_MS = 5 * 60_000;
/** Align multi-device `presence_stale` watch alarms into 30s buckets so multiple idle devices wake once together. */
export const PRESENCE_STALE_BUCKET_MS = 30_000;
/** Push an existing alarm later only when the earliest deadline moved forward by at least this much. */
export const ALARM_PUSH_FORWARD_MIN_MS = 60_000;
/** Throttle `lastSeenAtMs`-only WebSocket attachment writes during busy frame bursts (well below the 60s stale window). */
export const PRESENCE_ATTACHMENT_PERSIST_MS = 15_000;
/** Minimum interval between KV prefix prunes for agent start/spare records. */
export const AGENT_KV_PRUNE_INTERVAL_MS = 5 * 60_000;
export const CLOUD_CANCEL_TIMEOUT_MS = 5_000;
export const GATEWAY_PREPARE_TIMEOUT_MS = 5_000;
export const DISPATCH_RENEW_WRITE_BELOW_MS = (DISPATCH_ACCEPTED_LEASE_MS * 3) / 4;
