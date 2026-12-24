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
export const AGENT_SPARE_WAKE_INTERVAL_MS = 60_000;
export const WORLD_MEMORY_EMPTY_KEY = "worldMemoryEmpty";
export const AGENT_SPARE_CLAIM_PREFIX = "agentSpareClaim:";
export const AGENT_SPARE_CLAIM_RETENTION_MS = 24 * 60 * 60_000;
export const AGENT_START_PREFIX = "agentStart:";
export const AGENT_START_RETENTION_MS = 24 * 60 * 60_000;
export const AGENT_CONTAINER_USED_KEY = "agentContainerUsedAt";
export const AGENT_SPARE_RECENT_USE_MS = 30 * 60_000;
export const AGENT_SPARE_CLAUDE_CHILD_KEY = "agentSpareClaudeChild";
export const AGENT_SPARE_CLAUDE_CHILD_TTL_MS = 24 * 60 * 60_000;
export const CODE_RESTART_EVERY_MS = 10 * 60_000;
export const HOSTING_DAILY_REQUEST_CAP = 1_000_000;
export const HOSTING_BUDGET_MESSAGE =
  "Its owner's Stella budget for this period is used up. It will be back when the budget resets or the owner adds credit.";
export const HOSTING_CAP_MESSAGE =
  "It served more requests today than Stella allows for one account. It will be back tomorrow.";
export const DISPATCH_RECONCILE_MAX_MS = 3_600_000;
export const DISPATCH_STOP_HOLD_MS = 7 * 24 * 60 * 60_000;
export const DISPATCH_CLOUD_RETRY_DELAY_MS = 1_000;
/** How often a stop the conversation didn't take is sent again, until the stopped dispatch's lease runs out. */
export const DISPATCH_STOP_AGAIN_MS = 2_000;
/** Waits before each next try of a start that got no answer: a big conversation can need most of a minute to come back. */
export const DISPATCH_UNANSWERED_RETRY_DELAYS_MS = [1_000, 5_000, 15_000, 30_000, 40_000] as const;
/**
 * A computer waits 15 s for its message to be taken (HTTP_TIMEOUT_MS in the runtime's placement bridge). Older ones then
 * answer it themselves without asking, so a start that failed later than this, with room for the way back, is given back
 * instead of being sent again, unless the computer has asked who has it.
 */
export const DISPATCH_DESKTOP_WAITS_MS = 10_000;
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
export const ALARM_HOT_STREAK_BY_SOURCE_KEY = "alarmHotStreakBySource";
export const ALARM_BACKOFF_BY_SOURCE_KEY = "alarmBackoffBySource";
export const ALARM_RECENT_FIRES_KEY = "alarmRecentFires";
export type AlarmBackoffBySource = Record<string, number>;
export type AlarmHotStreakBySource = Record<string, number>;
export const ALARM_HOT_STREAK_LIMIT = 5;
export const ALARM_URGENT_HOT_STREAK_LIMIT = 10;
/**
 * Owner jobs are guarded kind by kind (`owner_store:<kind>`), so one kind that keeps re-arming
 * backs off alone while reports, reminders and every other kind stay on time. `owner_live` covers
 * the store's live-socket and running-job deadlines.
 */
export const OWNER_JOB_SOURCE_PREFIX = "owner_store:";
export const OWNER_LIVE_SOURCE = "owner_live";
/**
 * d0b0d52cd6 and earlier guarded all owner jobs as this one source. It is still written as the
 * longest hold and streak over the owner sources, so a rollback keeps holding a looping kind; a
 * hold found longer than every owner source's was written by the old code and holds every kind.
 */
export const LEGACY_OWNER_STORE_SOURCE = "owner_store";
/**
 * The whole object: consecutive wakes with something due within ALARM_HOT_REARM_MS while no owner
 * job made progress or finished. Catches several kinds spinning together; above the per-kind limit.
 */
export const OWNER_WAKE_SOURCE = "owner_wake";
export const ALARM_OBJECT_HOT_STREAK_LIMIT = 20;
/**
 * A kind that makes progress (writes rows besides job rows, or moves the cursor in its payload)
 * pages at the alarm's 1 s minimum gap instead of backing off. After this many paging runs in a
 * row (about 10 minutes) it is slowed to one run per OWNER_JOB_PAGING_SLOW_MS and warned about: a
 * long real sweep still finishes, and a job that only rewrites a timestamp costs a fifth and shows.
 * The run count is kept with the streaks under OWNER_PAGING_PREFIX, so it survives an eviction.
 */
export const OWNER_JOB_PAGING_LIMIT = 600;
export const OWNER_JOB_PAGING_SLOW_MS = 5_000;
export const OWNER_PAGING_PREFIX = "owner_paging:";
export const ALARM_WINDOW_MS = 60_000;
export const ALARM_WINDOW_SOFT_LIMIT = 6;
export const ALARM_WINDOW_HARD_LIMIT = 8;
export const ALARM_MAX_BACKOFF_MS = 60_000;
/** Pure background cleanup alarm sources that may be rate-capped by the 60s sliding-window alarm cap. */
export const BACKGROUND_ALARM_SOURCES: ReadonlySet<string> = new Set([
  "dispatch_payload",
]);
export const PRESENCE_STALE_WATCH_INTERVAL_MS = 5 * 60_000;
export const PRESENCE_STALE_BUCKET_MS = 30_000;
export const ALARM_PUSH_FORWARD_MIN_MS = 60_000;
export const PRESENCE_ATTACHMENT_PERSIST_MS = 15_000;
export const AGENT_KV_PRUNE_INTERVAL_MS = 5 * 60_000;
export const CLOUD_CANCEL_TIMEOUT_MS = 5_000;
export const GATEWAY_PREPARE_TIMEOUT_MS = 5_000;
export const DISPATCH_RENEW_WRITE_BELOW_MS = (DISPATCH_ACCEPTED_LEASE_MS * 3) / 4;
