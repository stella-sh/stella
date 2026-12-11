import { PLAN_CATALOG, planLabel } from "@stella/contracts/billing-plans";
import { Cron } from "croner";
import type { LocalCronSchedule } from "@stella/contracts/scheduling";
import type { DeviceDestination } from "@stella/contracts/turn-plane/placement";
import {
  WATCH_MIN_INTERVAL_MS,
  SCHEDULE_ABOUT_MAX_CHARS,
  SCHEDULES_MAX,
  WATCH_SCRIPT_MAX_CHARS,
  WATCH_STATE_MAX_BYTES,
  isAgentFollowUpRow,
  type ScheduleCalls,
  type ScheduleCheckAnswer,
  type ScheduleCheckRequest,
  type ScheduleRunsOn,
  type ScheduleKind,
  type ScheduleRoute,
  type ScheduleRow,
  type ScheduleStatus,
  type ScheduleToolResult,
  type WatchCheckResult,
} from "@stella/contracts/backend/schedules";
import {
  REMINDER_CARD_TYPE,
  REMINDER_LATE_MS,
  REMINDER_MAX_SNOOZE_MINUTES,
  REMINDER_PUSH_CATEGORY,
  REMINDER_PUSH_KIND,
  type ReminderActionResult,
  type ReminderCard,
  type ReminderFire,
  type ReminderFireState,
  type ReminderPushData,
} from "@stella/contracts/reminders";
import {
  parseScheduleNoticeCard,
  SCHEDULE_NOTICE_CARD_TYPE,
  SCHEDULE_NOTICE_MESSAGE_MAX_CHARS,
  type ScheduleNoticeAction,
  type ScheduleNoticeCard,
} from "@stella/contracts/schedule-notice";
import { boolean, empty, json, literal, number, object, optional, string, type Parser } from "../args.js";
import { RpcError } from "../errors.js";
import { enforceOwnerRateLimit } from "../rate-limit.js";
import type { OwnerContext, OwnerDb, OwnerDbReader, OwnerDomain, ScheduledTurnStarted } from "../registry.js";
import { ScheduledTurnError } from "../scheduled-turn.js";
import { billingAccess, cloudSandboxAccess } from "./billing.js";
import { livePushTokens, resolveCurrentDeviceId, sendPushMessages, sendPushTickets } from "./devices.js";
import { queueAgentNote, queueStellaNote, tellWaitingScheduleGone } from "./agent-reports.js";
import { agentReportReceipt } from "@stella/contracts/backend/agent-reports";
import { deliverScheduledMessage, scheduleTargetThread } from "./agent-threads.js";
import { agentChangeHooks } from "./agent-events.js";
import { isMemoryUpkeepJob, memoryUpkeepSettled } from "./memory-upkeep.js";
import { isAgentStopReason } from "@stella/contracts/agent-status";
import type { OwnerEvent } from "@stella/contracts/turn-plane/owner-events";
import {
  scheduledThreadFallbackNote,
  scheduledThreadMessage,
  type ScheduledThreadFire,
} from "@stella/contracts/schedule-thread";
import { runWatchCheck, watchScriptRevision, type WatchBundleSource, type WatchRun } from "../watch-runner.js";
import {
  EVENT_IDLE_AT_MS,
  isEventIdle,
  publicEventSource,
  senderMakesSecret,
  type CloudEventSource,
  type GmailEventData,
  type GmailEventSource,
  type ScheduleEventSource,
  type WatchEvent,
} from "@stella/contracts/schedule-triggers";
import {
  gmailEvent,
  gmailMatchesLocally,
  hookChallenge,
  sampleEvent,
  hookUrl,
  mintHookToken,
  mintVerifySecret,
  normalizeEventSource,
  renderEvent,
  serializeWebhookEvent,
  verifyHook,
  type StoredTrigger,
  type StoredWebhookVerify,
} from "../schedule-events.js";
import { EVENT_SOURCE_WORDS, outsideData } from "@stella/contracts/schedule-triggers";
import { nextCronRunAfter } from "@stella/contracts/cron-next";
import { log } from "../../build-session/shared/keys.js";
import {
  isUsableTimeZone,
  zoneReportDecides,
  type ScheduleZone,
  type ScheduleZoneSource,
} from "@stella/contracts/schedule-zone";

export const SCHEDULE_FIRE_JOB = "schedules.fire";
export const scheduleJobId = (scheduleId: string): string => `schedule:${scheduleId}`;
export const REMINDER_RETURN_JOB = "schedules.reminderReturn";
const reminderReturnJobId = (fireId: string): string => `reminder:${fireId}`;

export const SCHEDULE_NOTICE_JOB = "schedules.notice";

const MIN_INTERVAL_MS = 15 * 60_000;
const MAX_PROMPT_CHARS = 4_000;
const MAX_DESCRIPTION_CHARS = 200;
const MAX_ERROR_CHARS = 300;
const FIRE_RETRY_DELAY_MS = 60_000;
const MAX_FIRE_RETRIES = 3;
const RUN_RETRY_DELAYS_MS = [60_000, 5 * 60_000, 15 * 60_000] as const;
const FIRE_LEASE_MS = 5 * 60_000;
const DAY_MS = 24 * 60 * 60_000;
const RECEIPT_TTL_MS = 7 * DAY_MS;
const REQUEST_ID_PATTERN = /^[A-Za-z0-9._:-]{8,128}$/u;
const ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/u;


const UNLIMITED_DAILY_FIRES = 800;

const HOUR_MS = 60 * 60_000;
/** A handled event's id is kept this long, so a sender's late retry of it is still recognised. */
const EVENT_KEEP_MS = 7 * DAY_MS;
/** Events one watch may hold unhandled; a sender past it is told to come back. */
const EVENT_PENDING_MAX = 100;
const EVENTS_PER_FIRE = 20;
const EVENT_ATTEMPTS_MAX = 3;
/** A watch wakes someone at most this often; events past it wait and arrive together in the next wake. */
const EVENT_WAKES_PER_HOUR = 12;
const EVENT_INGEST_PER_HOUR = 600;
const EVENT_BACKOFF_MS = 15 * 60_000;
const FINDING_MAX_CHARS = 4_000;
const SCHEDULE_HOOK_GONE_JOB = "schedules.hookGone";

export const SCHEDULES_MIGRATION = {
  id: "schedules.1-init",
  statements: [
    `CREATE TABLE schedules (
       schedule_id TEXT PRIMARY KEY,
       conversation_id TEXT,
       target_device_id TEXT,
       prompt TEXT NOT NULL,
       schedule_json TEXT NOT NULL,
       next_run_at INTEGER NOT NULL,
       last_run_at INTEGER,
       status TEXT NOT NULL,
       description TEXT NOT NULL,
       last_error TEXT,
       last_error_at INTEGER,
       failure_count INTEGER NOT NULL DEFAULT 0,
       active_fire_id TEXT,
       created_at INTEGER NOT NULL,
       updated_at INTEGER NOT NULL
     )`,
    `CREATE INDEX schedules_status_next ON schedules (status, next_run_at)`,
    `CREATE TABLE schedule_receipts (
       request_id TEXT PRIMARY KEY,
       action TEXT NOT NULL,
       intent_json TEXT NOT NULL,
       result_json TEXT NOT NULL,
       created_at INTEGER NOT NULL
     )`,
    `CREATE INDEX schedule_receipts_created ON schedule_receipts (created_at)`,
  ],
};

const LEGACY_REMINDER_PREFIX =
  "Reminder for the user (deliver this exact message to them now, and nothing else): ";

export const SCHEDULES_KINDS_MIGRATION = {
  id: "schedules.2-kinds",
  statements: [
    `ALTER TABLE schedules ADD COLUMN kind TEXT NOT NULL DEFAULT 'task'`,
    `UPDATE schedules SET kind = 'reminder', prompt = substr(prompt, ${LEGACY_REMINDER_PREFIX.length + 1})
      WHERE substr(prompt, 1, ${LEGACY_REMINDER_PREFIX.length}) = '${LEGACY_REMINDER_PREFIX}'`,
    `CREATE TABLE reminder_fires (
       fire_id TEXT PRIMARY KEY,
       schedule_id TEXT NOT NULL,
       conversation_id TEXT,
       text TEXT NOT NULL,
       fired_at INTEGER NOT NULL,
       state TEXT NOT NULL,
       snoozed_until INTEGER,
       pushed_at INTEGER,
       updated_at INTEGER NOT NULL
     )`,
    `CREATE INDEX reminder_fires_fired ON reminder_fires (fired_at DESC)`,
  ],
};

export const SCHEDULES_WATCHES_MIGRATION = {
  id: "schedules.3-watches",
  statements: [
    `ALTER TABLE schedules ADD COLUMN route TEXT NOT NULL DEFAULT 'orchestrator'`,
    `ALTER TABLE schedules ADD COLUMN once INTEGER NOT NULL DEFAULT 0`,
    `ALTER TABLE schedules ADD COLUMN script TEXT`,
    `ALTER TABLE schedules ADD COLUMN state_json TEXT`,
    `ALTER TABLE schedules ADD COLUMN pending_finding TEXT`,
    `ALTER TABLE schedules ADD COLUMN last_check_at INTEGER`,
    `ALTER TABLE schedules ADD COLUMN last_finding TEXT`,
    `ALTER TABLE schedules ADD COLUMN failing_since INTEGER`,
  ],
};

export const SCHEDULES_DUE_MIGRATION = {
  id: "schedules.4-due",
  statements: [`ALTER TABLE reminder_fires ADD COLUMN due_at INTEGER`],
};

export const SCHEDULES_ZONE_MIGRATION = {
  id: "schedules.5-zone",
  statements: [
    `CREATE TABLE schedule_zone (
       id INTEGER PRIMARY KEY CHECK (id = 1),
       zone TEXT,
       answered TEXT,
       updated_at INTEGER NOT NULL
     )`,
  ],
};

export const SCHEDULES_ZONE_SOURCE_MIGRATION = {
  id: "schedules.6-zone-source",
  statements: [
    `ALTER TABLE schedule_zone ADD COLUMN source TEXT`,
    `ALTER TABLE schedule_zone ADD COLUMN phone_reported_at INTEGER`,
    `UPDATE schedules SET schedule_json = json_remove(schedule_json, '$.tz')
       WHERE json_valid(schedule_json)
         AND json_extract(schedule_json, '$.kind') = 'cron'
         AND json_extract(schedule_json, '$.tz') = (SELECT zone FROM schedule_zone WHERE id = 1)`,
  ],
};

export const SCHEDULES_WATCH_REPAIR_MIGRATION = {
  id: "schedules.7-watch-repair",
  statements: [`ALTER TABLE schedules ADD COLUMN repair_sent_at INTEGER`],
};

export const SCHEDULES_WAITING_MIGRATION = {
  id: "schedules.8-waiting",
  statements: [`ALTER TABLE schedules ADD COLUMN waiting_since INTEGER`],
};

export const SCHEDULES_RUN_STATE_MIGRATION = {
  id: "schedules.9-run-state",
  statements: [
    `ALTER TABLE schedules ADD COLUMN run_state TEXT NOT NULL DEFAULT 'armed' CHECK (run_state IN ('armed', 'firing'))`,
    `ALTER TABLE schedules ADD COLUMN fire_started_at INTEGER`,
  ],
};

export const SCHEDULES_TARGET_THREAD_MIGRATION = {
  id: "schedules.10-target-thread",
  statements: [`ALTER TABLE schedules ADD COLUMN target_thread_id TEXT`],
};

export const SCHEDULES_RUNS_MIGRATION = {
  id: "schedules.11-runs",
  statements: [
    `ALTER TABLE schedules ADD COLUMN created_by_thread_id TEXT`,
    `ALTER TABLE schedules ADD COLUMN retry_of TEXT`,
    `ALTER TABLE schedules ADD COLUMN retry_attempt INTEGER`,
    `ALTER TABLE schedules ADD COLUMN failure_told_at INTEGER`,
    `CREATE TABLE schedule_runs (
       fire_id TEXT PRIMARY KEY,
       schedule_id TEXT NOT NULL,
       first_fire_id TEXT NOT NULL,
       attempt INTEGER NOT NULL,
       due_at INTEGER NOT NULL,
       handed INTEGER NOT NULL DEFAULT 0,
       outcome TEXT,
       started INTEGER,
       on_purpose INTEGER,
       device_id TEXT,
       error TEXT,
       created_at INTEGER NOT NULL,
       settled_at INTEGER
     )`,
    `CREATE INDEX schedule_runs_created ON schedule_runs (created_at)`,
  ],
};

export const SCHEDULES_CLOUD_RUNS_MIGRATION = {
  id: "schedules.12-cloud-runs",
  statements: [
    `ALTER TABLE schedule_runs ADD COLUMN dispatch_id TEXT`,
    `ALTER TABLE schedule_runs ADD COLUMN cloud_turn_id TEXT`,
    `ALTER TABLE schedule_runs ADD COLUMN cloud_thread_id TEXT`,
    `ALTER TABLE schedule_runs ADD COLUMN done_at INTEGER`,
    `CREATE INDEX schedule_runs_dispatch ON schedule_runs (dispatch_id) WHERE dispatch_id IS NOT NULL`,
    `CREATE INDEX schedule_runs_cloud_turn ON schedule_runs (cloud_turn_id) WHERE cloud_turn_id IS NOT NULL`,
    `CREATE INDEX schedule_runs_cloud_thread ON schedule_runs (cloud_thread_id) WHERE cloud_thread_id IS NOT NULL`,
  ],
};

export const SCHEDULES_REVISION_MIGRATION = {
  id: "schedules.13-revision",
  statements: [
    `ALTER TABLE schedules ADD COLUMN revision INTEGER NOT NULL DEFAULT 0`,
    `ALTER TABLE schedules ADD COLUMN fire_revision INTEGER`,
  ],
};

/**
 * Each fire owns the revision and the deadline it was claimed for (`claim_fire_id`, `fire_revision`,
 * `claim_due_at`), and a same-fire or run-level retry owns the deadline it was armed for. Rows from before
 * this pass carry claims no fire was bound to. A firing row stamped with the revision it was claimed at is bound
 * to that revision; one claimed before rows carried revisions stays unbound, so it drains on its deadline alone
 * and never arms a same-fire retry. An armed retry whose deadline is not the one its failure set, or that was
 * armed with no revision, was edited or cannot be shown not to have been (it is dropped and the schedule fires
 * fresh on its own timeline). Active or firing schedules with no fire job get one.
 */
export const SCHEDULES_FIRE_CLAIMS_MIGRATION = {
  id: "schedules.14-fire-claims",
  // A writer without fire claims would carry a retry's old fire into an edited timeline again.
  writerFloor: 1,
  statements: [
    `ALTER TABLE schedules ADD COLUMN claim_fire_id TEXT`,
    `ALTER TABLE schedules ADD COLUMN claim_due_at INTEGER`,
    `ALTER TABLE schedule_runs ADD COLUMN revision INTEGER`,
    `UPDATE schedules SET claim_fire_id = active_fire_id, claim_due_at = next_run_at
      WHERE run_state = 'firing' AND active_fire_id IS NOT NULL AND fire_revision IS NOT NULL`,
    `UPDATE schedules SET active_fire_id = NULL, failure_count = 0
      WHERE run_state = 'armed' AND active_fire_id IS NOT NULL
        AND NOT (status = 'active' AND fire_revision IS revision
                 AND last_error_at IS NOT NULL AND next_run_at = last_error_at + ${FIRE_RETRY_DELAY_MS})`,
    `UPDATE schedules SET claim_fire_id = active_fire_id, claim_due_at = next_run_at, fire_revision = revision
      WHERE run_state = 'armed' AND active_fire_id IS NOT NULL`,
    `UPDATE schedules SET retry_of = NULL, retry_attempt = NULL
      WHERE retry_of IS NOT NULL AND run_state = 'armed' AND active_fire_id IS NULL
        AND NOT (status = 'active' AND next_run_at = updated_at + CASE retry_attempt
          ${RUN_RETRY_DELAYS_MS.map((delay, index) => `WHEN ${index + 2} THEN ${delay}`).join(" ")} ELSE -1 END)`,
    `UPDATE schedules SET claim_due_at = next_run_at
      WHERE retry_of IS NOT NULL AND run_state = 'armed' AND active_fire_id IS NULL`,
    `INSERT INTO owner_jobs (id, kind, run_at, payload, attempts)
       SELECT 'schedule:' || s.schedule_id, '${SCHEDULE_FIRE_JOB}',
              CASE WHEN s.run_state = 'firing' THEN COALESCE(s.fire_started_at, 0) + ${FIRE_LEASE_MS} ELSE s.next_run_at END,
              CASE WHEN s.active_fire_id IS NULL THEN json_object('scheduleId', s.schedule_id)
                   ELSE json_object('scheduleId', s.schedule_id, 'fireId', s.active_fire_id) END,
              0
         FROM schedules s
        WHERE (s.status = 'active' OR (s.run_state = 'firing' AND s.active_fire_id IS NOT NULL))
          AND NOT EXISTS (SELECT 1 FROM owner_jobs j WHERE j.id = 'schedule:' || s.schedule_id)`,
  ],
};

/**
 * Done and Snooze carry a request id and the time they were tapped, so a retried or queued action replays its
 * first result instead of moving a snooze later, and an older tap never overrides a newer one (`action_at` is the
 * tap time of the action that last changed the row). Return pushes are tracked per phone, so a retry re-sends
 * only to the phones that have not taken it yet.
 */
export const SCHEDULES_REMINDER_ACTIONS_MIGRATION = {
  id: "schedules.15-reminder-actions",
  statements: [
    `ALTER TABLE reminder_fires ADD COLUMN action_at INTEGER`,
    `UPDATE reminder_fires SET action_at = updated_at WHERE state != 'open'`,
    `CREATE TABLE reminder_action_receipts (
       request_id TEXT PRIMARY KEY,
       fire_id TEXT NOT NULL,
       action TEXT NOT NULL,
       result_json TEXT NOT NULL,
       created_at INTEGER NOT NULL
     )`,
    `CREATE INDEX reminder_action_receipts_created ON reminder_action_receipts (created_at)`,
    `CREATE TABLE reminder_push_deliveries (
       fire_id TEXT NOT NULL,
       token TEXT NOT NULL,
       outcome TEXT NOT NULL,
       attempts INTEGER NOT NULL DEFAULT 0,
       unknown_sends INTEGER NOT NULL DEFAULT 0,
       updated_at INTEGER NOT NULL,
       PRIMARY KEY (fire_id, token)
     )`,
    `CREATE INDEX reminder_push_deliveries_updated ON reminder_push_deliveries (updated_at)`,
  ],
};

/**
 * A watch can run on events instead of a clock. Its source is `trigger_json`; `schedule_json` then holds a
 * placeholder older apps can read, and `next_run_at` rests at `EVENT_IDLE_AT_MS` until an event pulls it to now.
 * Each event is kept in `schedule_events` until a fire has handled it: `event_id` is the sender's own id when it
 * gave one, so its retry of the same event is dropped; a handled event keeps only its id.
 */
export const SCHEDULES_EVENTS_MIGRATION = {
  id: "schedules.16-events",
  statements: [
    `ALTER TABLE schedules ADD COLUMN trigger_json TEXT`,
    `CREATE TABLE schedule_events (
       schedule_id TEXT NOT NULL,
       event_id TEXT NOT NULL,
       received_at INTEGER NOT NULL,
       payload_json TEXT,
       state TEXT NOT NULL DEFAULT 'pending',
       attempts INTEGER NOT NULL DEFAULT 0,
       PRIMARY KEY (schedule_id, event_id)
     )`,
    `CREATE INDEX schedule_events_pending ON schedule_events (schedule_id, state, received_at)`,
  ],
};

/** A schedule's one-line description; `description` has always held its name. */
export const SCHEDULES_ABOUT_MIGRATION = {
  id: "schedules.17-about",
  statements: [`ALTER TABLE schedules ADD COLUMN about TEXT`],
};
/**
 * A watch script's revision (`watchScriptRevision`: its hash and length), so a check can name the account's
 * shared watch worker without reading every script. Scripts saved before it get theirs on the next check.
 */
export const SCHEDULES_SCRIPT_REV_MIGRATION = {
  id: "schedules.18-script-rev",
  statements: [`ALTER TABLE schedules ADD COLUMN script_rev TEXT`],
};

/**
 * `script_alone_rev`: a script revision that broke its shared watch worker or changed something every watch there
 * shares; while the script is unchanged it runs in a worker of its own. `schedule_watch_generation` goes up whenever
 * the account's watch scripts or which of them run do, so a check names its shared worker without reading them all.
 */
export const SCHEDULES_WATCH_WORKERS_MIGRATION = {
  id: "schedules.19-watch-workers",
  statements: [
    `ALTER TABLE schedules ADD COLUMN script_alone_rev TEXT`,
    `CREATE TABLE schedule_watch_generation (
       id INTEGER PRIMARY KEY CHECK (id = 1),
       generation INTEGER NOT NULL
     )`,
    // Starts anywhere, so a store made again under the same account never repeats an old one's numbers.
    `INSERT INTO schedule_watch_generation (id, generation) VALUES (1, abs(random() % 1000000000000))`,
    `CREATE TRIGGER schedule_watch_insert AFTER INSERT ON schedules WHEN NEW.kind = 'watch'
     BEGIN
       UPDATE schedule_watch_generation SET generation = generation + 1 WHERE id = 1;
     END`,
    `CREATE TRIGGER schedule_watch_delete AFTER DELETE ON schedules WHEN OLD.kind = 'watch'
     BEGIN
       UPDATE schedule_watch_generation SET generation = generation + 1 WHERE id = 1;
     END`,
    `CREATE TRIGGER schedule_watch_update AFTER UPDATE OF kind, status, script, script_rev, script_alone_rev ON schedules
     WHEN (OLD.kind = 'watch' OR NEW.kind = 'watch')
       AND (OLD.kind IS NOT NEW.kind OR OLD.status IS NOT NEW.status OR OLD.script_rev IS NOT NEW.script_rev
         OR OLD.script_alone_rev IS NOT NEW.script_alone_rev OR OLD.script IS NOT NEW.script)
     BEGIN
       UPDATE schedule_watch_generation SET generation = generation + 1 WHERE id = 1;
     END`,
  ],
};

/**
 * Purely additive indexes eliminating full-table scans on event pruning, open-run tracking,
 * active event/Gmail watch lookups, offline-computer waiting wakeups, orphan reconciliation,
 * snoozed reminder queries, and cold watch-bundle loads.
 */
export const SCHEDULES_PERF_INDEXES_MIGRATION = {
  id: "schedules.20-perf-indexes",
  statements: [
    `CREATE INDEX IF NOT EXISTS schedule_events_received ON schedule_events (received_at)`,
    `CREATE INDEX IF NOT EXISTS schedule_runs_open ON schedule_runs (fire_id) WHERE outcome IS NULL`,
    `CREATE INDEX IF NOT EXISTS schedules_active_triggers ON schedules (status, schedule_id, trigger_json)
       WHERE status = 'active' AND trigger_json IS NOT NULL`,
    `CREATE INDEX IF NOT EXISTS schedules_waiting ON schedules (status, run_state, schedule_id, target_device_id, next_run_at, fire_started_at, trigger_json, active_fire_id)
       WHERE status = 'active' AND waiting_since IS NOT NULL AND run_state = 'armed' AND active_fire_id IS NULL`,
    `CREATE INDEX IF NOT EXISTS schedules_firing ON schedules (schedule_id)
       WHERE run_state = 'firing' AND active_fire_id IS NOT NULL`,
    `CREATE INDEX IF NOT EXISTS reminder_fires_snoozed ON reminder_fires (snoozed_until)
       WHERE state = 'snoozed'`,
    `CREATE INDEX IF NOT EXISTS schedules_watch_bundle ON schedules (status, kind, schedule_id, script_rev, script_alone_rev)
       WHERE kind = 'watch' AND script IS NOT NULL AND status IN ('active', 'paused')`,
  ],
};

/** A watch whose check runs on its computer while that is connected, and in the cloud while it is not. */
export const SCHEDULES_RUNS_ON_MIGRATION = {
  id: "schedules.21-runs-on",
  statements: [`ALTER TABLE schedules ADD COLUMN runs_on TEXT`],
};

const MEM_OPEN_RUNS = "schedules.openRuns";
const MEM_MAIL_WATCHES = "schedules.mailWatches";
const MEM_OWNER_ZONE = "schedules.ownerZone";
const MEM_PRUNE_AT = "schedules.pruneAt";
const MEM_RECONCILED_AT = "schedules.reconciledAt";
const PRUNE_INTERVAL_MS = 15 * 60_000;
const RECONCILE_INTERVAL_MS = 60 * 60_000;
const PHONE_ZONE_REFRESH_MS = 6 * HOUR_MS;

type CachedMailWatch = { schedule_id: string; trigger_json: string; trigger: GmailEventSource };

const hasOpenRuns = (db: OwnerDbReader): boolean => {
  const cached = db.memory?.get(MEM_OPEN_RUNS);
  if (typeof cached === "boolean") return cached;
  const open = Boolean(db.one("SELECT 1 AS present FROM schedule_runs WHERE outcome IS NULL LIMIT 1"));
  db.memory?.set(MEM_OPEN_RUNS, open);
  return open;
};

const markOpenRuns = (db: OwnerDbReader): void => {
  db.memory?.set(MEM_OPEN_RUNS, true);
};

const invalidateOpenRuns = (db: OwnerDbReader): void => {
  db.memory?.delete(MEM_OPEN_RUNS);
};

const invalidateMailWatches = (db: OwnerDbReader): void => {
  db.memory?.delete(MEM_MAIL_WATCHES);
};

const invalidateOwnerZone = (db: OwnerDbReader): void => {
  db.memory?.delete(MEM_OWNER_ZONE);
};

const maybePrune = (
  db: OwnerDb,
  now: number,
  key: string,
  checkSql: string,
  checkParams: readonly (string | number | null)[],
  deleteSql: string,
  deleteParams: readonly (string | number | null)[],
): void => {
  let stamps = db.memory?.get(MEM_PRUNE_AT) as Map<string, number> | undefined;
  if (stamps) {
    const last = stamps.get(key);
    if (last !== undefined && now >= last && now - last < PRUNE_INTERVAL_MS) return;
  } else if (db.memory) {
    stamps = new Map();
    db.memory.set(MEM_PRUNE_AT, stamps);
  }
  stamps?.set(key, now);
  if (!db.one(checkSql, ...checkParams)) return;
  db.run(deleteSql, ...deleteParams);
};

/**
 * An event a watch script was given, before its answer is stored: an event found `running` later was cut off
 * mid-check (the store restarted), so it is never given to the script again.
 */
const EVENT_RUNNING = "running";

type Row = {
  schedule_id: string;
  kind: string;
  route: string;
  target_thread_id: string | null;
  once: number;
  script: string | null;
  script_rev: string | null;
  script_alone_rev: string | null;
  state_json: string | null;
  pending_finding: string | null;
  last_check_at: number | null;
  last_finding: string | null;
  failing_since: number | null;
  repair_sent_at: number | null;
  waiting_since: number | null;
  created_by_thread_id: string | null;
  retry_of: string | null;
  retry_attempt: number | null;
  failure_told_at: number | null;
  conversation_id: string | null;
  target_device_id: string | null;
  prompt: string;
  schedule_json: string;
  next_run_at: number;
  last_run_at: number | null;
  status: string;
  description: string;
  about: string | null;
  last_error: string | null;
  last_error_at: number | null;
  failure_count: number;
  active_fire_id: string | null;
  run_state: string;
  fire_started_at: number | null;
  revision: number;
  fire_revision: number | null;
  claim_fire_id: string | null;
  claim_due_at: number | null;
  trigger_json: string | null;
  /** "either": its check runs on its computer while that is connected, else in the cloud. NULL: in the cloud. */
  runs_on: string | null;
  created_at: number;
  updated_at: number;
};

const triggerOf = (row: Pick<Row, "trigger_json">): StoredTrigger | null => {
  if (!row.trigger_json) return null;
  try {
    return JSON.parse(row.trigger_json) as StoredTrigger;
  } catch {
    return null;
  }
};

const isEventRow = (row: Pick<Row, "trigger_json">): boolean => row.trigger_json !== null;

/** The source as apps and tools see it: a webhook's URL, never its secret. */
const shownTrigger = (trigger: StoredTrigger, publicUrl: string | undefined, withUrl = true): ScheduleEventSource =>
  trigger.source === "webhook"
    ? publicEventSource({
        source: "webhook",
        ...(trigger.verify ? { verify: trigger.verify } : {}),
        ...(withUrl ? { url: hookUrl(publicUrl, trigger.token) } : {}),
      })
    : trigger;

const pendingEventCount = (db: OwnerDbReader, scheduleId: string): number =>
  db.one<{ n: number }>("SELECT COUNT(*) AS n FROM schedule_events WHERE schedule_id = ? AND state = 'pending'", scheduleId)?.n ?? 0;

/** When an event watch should run next: now while it holds something unhandled, otherwise not until an event. */
const eventDue = (ctx: { db: OwnerDbReader; now: number }, row: Pick<Row, "schedule_id" | "pending_finding">): number =>
  row.pending_finding || pendingEventCount(ctx.db, row.schedule_id) > 0 ? ctx.now : EVENT_IDLE_AT_MS;

type RunState =
  | { kind: "armed"; retryFireId: string | null }
  | { kind: "firing"; fireId: string; startedAt: number };

const runStateOf = (row: Pick<Row, "run_state" | "active_fire_id" | "fire_started_at">): RunState =>
  row.run_state === "firing" && row.active_fire_id
    ? { kind: "firing", fireId: row.active_fire_id, startedAt: row.fire_started_at ?? 0 }
    : { kind: "armed", retryFireId: row.active_fire_id };

const sameRun = (a: RunState, b: RunState): boolean =>
  a.kind === "firing"
    ? b.kind === "firing" && a.fireId === b.fireId && a.startedAt === b.startedAt
    : b.kind === "armed" && a.retryFireId === b.retryFireId;

/**
 * Whether the fire `fireId` still owns the schedule's timeline: it was claimed for the current revision and
 * deadline, and nothing (an edit, a pause, an older worker's write) has moved either since. A claim made by a
 * worker that predates fire claims is judged by its deadline alone: one still at or before its start was not
 * moved.
 */
const claimHolds = (
  row: Pick<Row, "status" | "revision" | "fire_revision" | "claim_fire_id" | "claim_due_at" | "next_run_at" | "fire_started_at">,
  fireId: string,
): boolean => {
  if (row.status !== "active") return false;
  if (row.claim_fire_id === fireId) return row.fire_revision === row.revision && row.claim_due_at === row.next_run_at;
  return (row.fire_revision === null || row.fire_revision === row.revision) && row.next_run_at <= (row.fire_started_at ?? 0);
};

/** A same-fire retry is honoured only while it still owns the deadline its failure armed. */
const retryHolds = (row: Row, retryFireId: string): boolean =>
  row.claim_fire_id === retryFireId && claimHolds(row, retryFireId);

type TransitionFields = Partial<
  Pick<
    Row,
    | "status"
    | "next_run_at"
    | "last_run_at"
    | "last_error"
    | "last_error_at"
    | "failure_count"
    | "waiting_since"
    | "failure_told_at"
    | "retry_of"
    | "retry_attempt"
    | "state_json"
    | "last_check_at"
    | "failing_since"
    | "repair_sent_at"
    | "pending_finding"
    | "last_finding"
  >
>;

const DEADLINE_FIELDS = new Set<keyof TransitionFields>(["status", "next_run_at", "waiting_since"]);

/**
 * The one writer of a schedule's run state. A fire that no longer owns the timeline (see `claimHolds`) can
 * settle, but none of its deadline writes (status, next run, waiting) land. Claims bind here: a fresh fire takes
 * the current revision and deadline, a same-fire retry keeps the revision its fire was claimed for, and an armed
 * retry owns exactly the deadline it was armed for.
 */
const transitionRun = (
  ctx: OwnerContext,
  scheduleId: string,
  from: RunState,
  to: RunState,
  requested: TransitionFields = {},
  knownCurrent?: Row,
): Row | null => {
  const current = knownCurrent ?? readRow(ctx.db, scheduleId);
  if (!current || !sameRun(runStateOf(current), from)) return null;
  const fields: Record<string, string | number | null> = {};
  const owns = from.kind !== "firing" || claimHolds(current, from.fireId);
  for (const [column, value] of Object.entries(requested) as [keyof TransitionFields, string | number | null][]) {
    if (!owns && DEADLINE_FIELDS.has(column)) continue;
    fields[column] = value;
  }
  const nextRunAt = (fields.next_run_at as number | undefined) ?? current.next_run_at;
  if (to.kind === "firing") {
    if (from.kind === "armed" && !(from.retryFireId === to.fireId && retryHolds(current, to.fireId))) {
      fields.claim_fire_id = to.fireId;
      fields.fire_revision = current.revision;
      fields.claim_due_at = nextRunAt;
    }
  } else if (to.retryFireId !== null) {
    if (!owns || from.kind !== "firing" || from.fireId !== to.retryFireId) return null;
    fields.claim_due_at = nextRunAt;
  } else {
    fields.claim_fire_id = null;
    if (!owns) {
      fields.retry_of = null;
      fields.retry_attempt = null;
    }
    fields.claim_due_at = current.retry_of !== null && fields.retry_of !== null ? nextRunAt : null;
  }
  const entries = Object.entries(fields);
  const nextActiveFireId = to.kind === "firing" ? to.fireId : to.retryFireId;
  const nextFireStartedAt = to.kind === "firing" ? to.startedAt : null;
  // sql-binds: one value per schedules column being set, plus 9
  ctx.db.run(
    `UPDATE schedules SET run_state = ?, active_fire_id = ?, fire_started_at = ?,
            ${entries.map(([column]) => `${column} = ?, `).join("")}updated_at = ?
      WHERE schedule_id = ? AND run_state = ? AND active_fire_id IS ? AND revision = ? AND next_run_at = ?`,
    to.kind,
    nextActiveFireId,
    nextFireStartedAt,
    ...entries.map(([, value]) => value),
    ctx.now,
    scheduleId,
    current.run_state,
    current.active_fire_id,
    current.revision,
    current.next_run_at,
  );
  const nextRow: Row = {
    ...current,
    ...(fields as Partial<Row>),
    run_state: to.kind,
    active_fire_id: nextActiveFireId,
    fire_started_at: nextFireStartedAt,
    updated_at: ctx.now,
  };
  if (nextRow.status !== current.status && isEventRow(current)) invalidateMailWatches(ctx.db);
  arm(ctx, scheduleId, nextRow);
  return nextRow;
};

const toScheduleKind = (value: string): ScheduleKind =>
  value === "reminder" || value === "watch" ? value : "task";

const toRoute = (value: string): ScheduleRoute => (value === "agent" ? "agent" : "orchestrator");

const toScheduleRow = (row: ListedRow, ownerZone?: string, computerOnly = false, publicUrl?: string): ScheduleRow => {
  const trigger = triggerOf(row);
  return {
    scheduleId: row.schedule_id,
    kind: toScheduleKind(row.kind),
    route: toRoute(row.route),
    ...(row.target_thread_id ? { targetThreadId: row.target_thread_id } : {}),
    ...(row.once ? { once: true } : {}),
    ...(row.last_check_at !== null ? { lastCheckAt: row.last_check_at } : {}),
    ...(row.last_finding ? { lastFinding: row.last_finding } : {}),
    ...(row.conversation_id ? { conversationId: row.conversation_id } : {}),
    ...(row.target_device_id ? { targetDeviceId: row.target_device_id } : {}),
    prompt: row.prompt,
    schedule: row.schedule_json,
    ...(trigger ? { on: shownTrigger(trigger, publicUrl) } : {}),
    ...zoneField(row.schedule_json, ownerZone),
    nextRunAt: row.next_run_at,
    ...(row.last_run_at !== null ? { lastRunAt: row.last_run_at } : {}),
    status: row.status as ScheduleStatus,
    description: row.description,
    ...(row.about ? { about: row.about } : {}),
    ...(row.last_error ? { lastError: row.last_error } : {}),
    ...(row.last_error_at !== null ? { lastErrorAt: row.last_error_at } : {}),
    ...(computerOnly ? { computerOnly: true as const } : {}),
    ...(row.runs_on === "either" ? { runsOn: "either" as const } : {}),
    ...(row.waiting_since !== null ? { waitingSince: row.waiting_since } : {}),
    ...(row.created_by_thread_id ? { createdByThreadId: row.created_by_thread_id } : {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
};

const zoneField = (scheduleJson: string, ownerZone?: string): { zone?: string } => {
  if (!scheduleJson.includes('"cron"')) return {};
  try {
    const parsed = JSON.parse(scheduleJson) as { kind?: unknown; tz?: unknown };
    if (parsed.kind !== "cron") return {};
    const zone = typeof parsed.tz === "string" && parsed.tz.trim() ? parsed.tz.trim() : ownerZone;
    return zone ? { zone } : {};
  } catch {
    return {};
  }
};

const readRow = (db: OwnerDbReader, scheduleId: string): Row | null =>
  db.one<Row>("SELECT * FROM schedules WHERE schedule_id = ?", scheduleId);

type PostCheckRow = Omit<Row, "script" | "state_json"> & { script_same: number };
const POST_CHECK_COLUMNS = [
  "schedule_id", "kind", "route", "target_thread_id", "once", "script_rev", "script_alone_rev",
  "pending_finding", "last_check_at", "last_finding", "failing_since", "repair_sent_at",
  "waiting_since", "created_by_thread_id", "retry_of", "retry_attempt", "failure_told_at",
  "conversation_id", "target_device_id", "prompt", "schedule_json", "next_run_at", "last_run_at",
  "status", "description", "about", "last_error", "last_error_at", "failure_count", "active_fire_id",
  "run_state", "fire_started_at", "revision", "fire_revision", "claim_fire_id", "claim_due_at",
  "trigger_json", "runs_on", "created_at", "updated_at",
].join(", ");

const readPostCheckRow = (db: OwnerDbReader, scheduleId: string, expectedScript: string): PostCheckRow | null =>
  db.one<PostCheckRow>(
    `SELECT ${POST_CHECK_COLUMNS}, (script IS ?) AS script_same FROM schedules WHERE schedule_id = ?`,
    expectedScript,
    scheduleId,
  );

const postCheckAsRow = (row: PostCheckRow, script: string | null, stateJson: string | null): Row => ({
  ...row,
  script,
  state_json: stateJson,
});

type WatchMember = { scheduleId: string; rev: string; alone: boolean };
/** Each account's watch list as of a generation: a check reads one row, not every watch, while nothing changed. */
const watchMembers = new Map<string, { generation: number; members: WatchMember[] }>();
const WATCH_MEMBERS_OWNERS_MAX = 64;

/** The account's saved watch scripts, which share watch workers. */
const watchBundle = (ctx: OwnerContext): WatchBundleSource => ({
  members: async () => {
    const generation = ctx.db.one<{ generation: number }>(
      "SELECT generation FROM schedule_watch_generation WHERE id = 1",
    )?.generation ?? -1;
    const known = watchMembers.get(ctx.ownerId);
    if (known && known.generation === generation && generation !== -1) return known.members;
    const rows = ctx.db.all<{ schedule_id: string; script_rev: string | null; script_alone_rev: string | null }>(
      `SELECT schedule_id, script_rev, script_alone_rev FROM schedules
        WHERE kind = 'watch' AND script IS NOT NULL AND status IN ('active', 'paused')`,
    );
    const members: WatchMember[] = [];
    let backfilled = false;
    for (const row of rows) {
      let rev = row.script_rev;
      if (!rev) {
        const script = ctx.db.one<{ script: string | null }>(
          "SELECT script FROM schedules WHERE schedule_id = ?",
          row.schedule_id,
        )?.script;
        if (!script) continue;
        rev = await watchScriptRevision(script);
        ctx.db.run(
          "UPDATE schedules SET script_rev = ? WHERE schedule_id = ? AND script = ?",
          rev,
          row.schedule_id,
          script,
        );
        backfilled = true;
      }
      members.push({ scheduleId: row.schedule_id, rev, alone: row.script_alone_rev === rev });
    }
    // A backfill moved the generation on; the next check reads it again and keeps that.
    if (!backfilled && generation !== -1) {
      watchMembers.delete(ctx.ownerId);
      if (watchMembers.size >= WATCH_MEMBERS_OWNERS_MAX) {
        const oldest = watchMembers.keys().next().value;
        if (oldest !== undefined) watchMembers.delete(oldest);
      }
      watchMembers.set(ctx.ownerId, { generation, members });
    }
    return members;
  },
  scripts: (scheduleIds) => {
    const scripts = new Map<string, string>();
    for (let at = 0; at < scheduleIds.length; at += 50) {
      const ids = scheduleIds.slice(at, at + 50);
      // sql-binds: at most 50 ids per batch
      for (const row of ctx.db.all<{ schedule_id: string; script: string | null }>(
        `SELECT schedule_id, script FROM schedules WHERE schedule_id IN (${ids.map(() => "?").join(", ")})`,
        ...ids,
      )) {
        if (row.script) scripts.set(row.schedule_id, row.script);
      }
    }
    return scripts;
  },
  stale: (scheduleId) => {
    ctx.db.run("UPDATE schedules SET script_rev = NULL WHERE schedule_id = ?", scheduleId);
  },
  isolate: (scheduleId, rev) => {
    ctx.db.run("UPDATE schedules SET script_alone_rev = ? WHERE schedule_id = ?", rev, scheduleId);
  },
});

const noticeCardOf = (row: Row, action: ScheduleNoticeAction, zone?: string): ScheduleNoticeCard => {
  const kind = toScheduleKind(row.kind);
  const trigger = triggerOf(row);
  let schedule: LocalCronSchedule | undefined;
  try {
    schedule = trigger ? undefined : (JSON.parse(row.schedule_json) as LocalCronSchedule);
  } catch {
    schedule = undefined;
  }
  const message = kind === "reminder" && row.prompt.trim() !== row.description.trim() ? row.prompt.trim() : "";
  const { zone: scheduleZone } = zoneField(row.schedule_json, zone);
  return {
    type: SCHEDULE_NOTICE_CARD_TYPE,
    action,
    scheduleId: row.schedule_id,
    kind,
    name: row.description,
    ...(schedule ? { schedule } : {}),
    // A card stays in the chat, so it names the source and leaves the private URL to the schedule list.
    ...(trigger ? { on: shownTrigger(trigger, undefined, false) } : {}),
    ...(scheduleZone ? { zone: scheduleZone } : {}),
    ...(action !== "removed" && action !== "waiting" && row.status === "active" && !isEventIdle(row.next_run_at)
      ? { nextRunAt: row.next_run_at }
      : {}),
    ...(message
      ? {
          message:
            message.length > SCHEDULE_NOTICE_MESSAGE_MAX_CHARS
              ? `${message.slice(0, SCHEDULE_NOTICE_MESSAGE_MAX_CHARS - 1)}…`
              : message,
        }
      : {}),
    ...(kind !== "reminder" && row.target_thread_id ? { threadId: row.target_thread_id } : {}),
  };
};

/** An agent's own follow-up: made by an agent and waking an agent thread, so it is that agent's business, not the user's. */
const agentFollowUp = (row: Pick<Row, "kind" | "target_thread_id" | "created_by_thread_id">): boolean =>
  isAgentFollowUpRow({
    kind: toScheduleKind(row.kind),
    ...(row.target_thread_id ? { targetThreadId: row.target_thread_id } : {}),
    ...(row.created_by_thread_id ? { createdByThreadId: row.created_by_thread_id } : {}),
  });

/** Why an agent's own follow-up could not reach its agent thread, as its run error. */
const undeliveredFollowUp = (row: Pick<Row, "target_thread_id">, reason: string): string =>
  `It was set to wake agent ${row.target_thread_id}, which ${reason}`;

const queueNotice = (ctx: OwnerContext, row: Row, action: ScheduleNoticeAction): void => {
  const conversationId = row.conversation_id;
  if (!conversationId || conversationId.startsWith("local_")) return;
  // The user's chat shows the schedules made for them; an agent's own follow-ups stay with that agent.
  if (agentFollowUp(row)) return;
  const stamp = ctx.now.toString(36);
  ctx.jobs.schedule(
    SCHEDULE_NOTICE_JOB,
    ctx.now,
    {
      conversationId,
      sourceTurnId: `schedule:${row.schedule_id}:${action}:${stamp}`,
      card: noticeCardOf(row, action, ownerZone(ctx.db)),
    },
    { id: `schedule-notice:${row.schedule_id}:${action}:${stamp}` },
  );
};

const noticePayload = object({
  conversationId: string({ max: 128 }),
  sourceTurnId: string({ max: 256 }),
  card: json({ maxBytes: 16 * 1024 }),
});

const postNotice = async (ctx: OwnerContext, payload: unknown): Promise<void> => {
  const { conversationId, sourceTurnId, card: raw } = noticePayload(payload);
  const card = parseScheduleNoticeCard(raw);
  if (!card) return;
  const live = ctx.db.one<{ conversation_id: string }>(
    "SELECT conversation_id FROM conversations WHERE conversation_id = ? AND deleted_at IS NULL",
    conversationId,
  );
  if (!live) return;
  const snapshot = await ctx.host.snapshot();
  if (!snapshot.writable) return;
  const posted = await ctx.host.postConversationCard({
    conversationId,
    ownerGeneration: snapshot.ownerGeneration,
    sourceTurnId,
    card,
  });
  if (!posted) throw new Error("The schedule notice could not be posted yet.");
};

const computerOnly = (ctx: { db: OwnerDbReader; env: Cloudflare.Env; now: number }): boolean =>
  !cloudSandboxAccess(ctx).enabled;

type ListedRow = Omit<Row, "script" | "state_json" | "pending_finding">;
const LISTED_COLUMNS = [
  "schedule_id", "kind", "route", "target_thread_id", "once", "last_check_at", "last_finding", "conversation_id",
  "target_device_id", "prompt", "schedule_json", "trigger_json", "next_run_at", "last_run_at", "status", "description",
  "about", "last_error", "last_error_at", "waiting_since", "runs_on", "created_by_thread_id", "created_at", "updated_at",
].join(", ");

const listRows = (ctx: { db: OwnerDbReader; env: Cloudflare.Env; now: number }): ScheduleRow[] => {
  const { db } = ctx;
  const { zone } = readZone(db);
  const onComputer = computerOnly(ctx);
  // Every column the row shows and none it doesn't: a watch's script and state are up to 64 KB each, and this view
  // is read again after every write to the table (each watch check), so reading them would scale with the scripts.
  // 'active' sorts before 'paused' in SQLite, so ORDER BY status, next_run_at streams straight from schedules_status_next.
  return db
    .all<ListedRow>(
      `SELECT ${LISTED_COLUMNS} FROM schedules WHERE status IN ('active', 'paused')
        ORDER BY status, next_run_at
        LIMIT ?`,
      SCHEDULES_MAX * 2,
    )
    .map((row) => toScheduleRow(row, zone, onComputer, ctx.env.CLOUD_BUILDER_PUBLIC_URL));
};

/** One schedule by id, live or already ran: what a lookup by id shows. */
const listedRow = (ctx: { db: OwnerDbReader; env: Cloudflare.Env; now: number }, scheduleId: string): ScheduleRow | null => {
  const row = ctx.db.one<ListedRow>(`SELECT ${LISTED_COLUMNS} FROM schedules WHERE schedule_id = ?`, scheduleId);
  return row ? toScheduleRow(row, readZone(ctx.db).zone, computerOnly(ctx), ctx.env.CLOUD_BUILDER_PUBLIC_URL) : null;
};

const bad = (message: string): never => {
  throw new RpcError("BAD_REQUEST", message);
};

export const normalizeSchedule = (value: unknown): LocalCronSchedule => {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return bad("schedule must be an object.");
  }
  const record = value as Record<string, unknown>;
  const kind = typeof record.kind === "string" ? record.kind.trim() : "";
  if (kind === "at") {
    const atMs = Number(record.atMs);
    if (!Number.isFinite(atMs) || atMs <= 0) {
      return bad('schedule.kind="at" requires atMs (epoch ms).');
    }
    return { kind: "at", atMs: Math.floor(atMs) };
  }
  if (kind === "every") {
    const everyMs = Number(record.everyMs);
    if (!Number.isFinite(everyMs) || everyMs <= 0) {
      return bad('schedule.kind="every" requires everyMs (> 0).');
    }
    const anchorRaw = Number(record.anchorMs);
    const anchorMs = Number.isFinite(anchorRaw) && anchorRaw > 0 ? Math.floor(anchorRaw) : undefined;
    return { kind: "every", everyMs: Math.floor(everyMs), ...(anchorMs ? { anchorMs } : {}) };
  }
  if (kind === "cron") {
    const expr = typeof record.expr === "string" ? record.expr.trim() : "";
    if (!expr || expr.length > 200) return bad('schedule.kind="cron" requires expr.');
    const tz = typeof record.tz === "string" ? record.tz.trim().slice(0, 64) : "";
    return { kind: "cron", expr, ...(tz ? { tz } : {}) };
  }
  return bad('schedule.kind must be "at", "every", or "cron".');
};

const scheduleParser: Parser<LocalCronSchedule> = (value) => normalizeSchedule(value);

const eventSourceParser: Parser<CloudEventSource> = (value) => normalizeEventSource(value);

const readZone = (db: OwnerDbReader): ScheduleZone => {
  const row = db.one<{ zone: string | null; source: string | null; phone_reported_at: number | null }>(
    "SELECT zone, source, phone_reported_at FROM schedule_zone WHERE id = 1",
  );
  return {
    ...(row?.zone ? { zone: row.zone } : {}),
    ...(row?.source === "phone" || row?.source === "computer" ? { source: row.source } : {}),
    ...(row?.phone_reported_at != null ? { phoneReportedAt: row.phone_reported_at } : {}),
  };
};

const readZoneCached = (db: OwnerDbReader): ScheduleZone => {
  const cached = db.memory?.get(MEM_OWNER_ZONE) as ScheduleZone | undefined;
  if (cached !== undefined) return cached;
  const zone = readZone(db);
  db.memory?.set(MEM_OWNER_ZONE, zone);
  return zone;
};

export const ownerZone = (db: OwnerDbReader): string | undefined => readZoneCached(db).zone;

export const snapshotTimeZone = (db: OwnerDbReader): { timeZone?: string } => {
  const zone = ownerZone(db);
  return zone ? { timeZone: zone } : {};
};

const followingOwner = (db: OwnerDbReader, schedule: LocalCronSchedule): LocalCronSchedule => {
  if (schedule.kind !== "cron" || !schedule.tz) return schedule;
  return schedule.tz === readZoneCached(db).zone ? { kind: "cron", expr: schedule.expr } : schedule;
};

const zoneArgs = object({
  timeZone: string({ max: 64 }),
  source: literal("phone", "computer"),
});

const reportZone = (
  ctx: OwnerContext,
  input: { timeZone: string; source: ScheduleZoneSource },
): ScheduleZone => {
  const timeZone = input.timeZone.trim();
  if (!timeZone) bad(`"${input.timeZone}" is not a time zone Stella knows.`);
  const current = readZoneCached(ctx.db);
  if (timeZone !== current.zone && !isUsableTimeZone(timeZone)) {
    bad(`"${input.timeZone}" is not a time zone Stella knows.`);
  }
  const phoneReportedAt = input.source === "phone" ? ctx.now : (current.phoneReportedAt ?? null);
  const decides = zoneReportDecides(current, input.source, ctx.now);
  const zone = decides ? timeZone : (current.zone ?? timeZone);
  const source = decides ? input.source : (current.source ?? input.source);
  const unchanged =
    zone === current.zone &&
    source === current.source &&
    (input.source !== "phone" ||
      (current.phoneReportedAt !== undefined &&
        ctx.now >= current.phoneReportedAt &&
        ctx.now - current.phoneReportedAt < PHONE_ZONE_REFRESH_MS));
  if (unchanged) {
    reconcileFireJobs(ctx);
    return current;
  }
  ctx.db.run(
    `INSERT INTO schedule_zone (id, zone, answered, source, phone_reported_at, updated_at) VALUES (1, ?, NULL, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET zone = excluded.zone, source = excluded.source,
       phone_reported_at = excluded.phone_reported_at, updated_at = excluded.updated_at`,
    zone,
    source,
    phoneReportedAt,
    ctx.now,
  );
  const updated: ScheduleZone = {
    zone,
    source,
    ...(phoneReportedAt !== null ? { phoneReportedAt } : {}),
  };
  ctx.db.memory?.set(MEM_OWNER_ZONE, updated);
  if (zone !== current.zone) {
    retimeFollowing(ctx, zone);
    reconcileFireJobs(ctx, true);
  } else {
    reconcileFireJobs(ctx);
  }
  return updated;
};

type RetimeRow = Pick<
  Row,
  "schedule_id" | "schedule_json" | "active_fire_id" | "next_run_at" | "status" | "run_state" | "fire_started_at" | "trigger_json"
>;

const retimeFollowing = (ctx: OwnerContext, zone: string): void => {
  const rows = ctx.db.all<RetimeRow>(
    `SELECT schedule_id, schedule_json, active_fire_id, next_run_at, status, run_state, fire_started_at, trigger_json
       FROM schedules WHERE status = 'active' AND trigger_json IS NULL`,
  );
  for (const row of rows) {
    if (row.active_fire_id || row.next_run_at <= ctx.now || !row.schedule_json.includes('"cron"')) continue;
    let schedule: LocalCronSchedule;
    try {
      schedule = parseStored(row.schedule_json);
    } catch {
      continue;
    }
    if (schedule.kind !== "cron" || schedule.tz) continue;
    let nextRunAt: number;
    try {
      nextRunAt = computeNextRunAt(schedule, ctx.now, zone);
    } catch {
      continue;
    }
    if (nextRunAt === row.next_run_at) continue;
    ctx.db.run(
      "UPDATE schedules SET next_run_at = ?, updated_at = ? WHERE schedule_id = ?",
      nextRunAt,
      ctx.now,
      row.schedule_id,
    );
    arm(ctx, row.schedule_id, { ...row, next_run_at: nextRunAt });
  }
};

const CRON_CACHE_MAX = 128;
const cronCache = new Map<string, Cron>();

const buildCron = (schedule: { expr: string; tz?: string }, zone?: string): Cron => {
  const timezone = schedule.tz?.trim() || zone || undefined;
  const cacheKey = `${schedule.expr}\u0000${timezone ?? ""}`;
  const cached = cronCache.get(cacheKey);
  if (cached) return cached;
  try {
    const parsed = new Cron(schedule.expr, { timezone, catch: false });
    if (cronCache.size >= CRON_CACHE_MAX) {
      const oldest = cronCache.keys().next().value;
      if (oldest !== undefined) cronCache.delete(oldest);
    }
    cronCache.set(cacheKey, parsed);
    return parsed;
  } catch {
    return bad(`"${schedule.expr}" is not a cron expression Stella can read.`);
  }
};

/** A one-time run keeps its time; a repeating one gets its first run strictly after `afterMs`. */
export const computeNextRunAt = (schedule: LocalCronSchedule, afterMs: number, zone?: string): number => {
  if (schedule.kind === "at") return Math.max(schedule.atMs, afterMs);
  if (schedule.kind === "every") {
    const everyMs = Math.max(1, Math.floor(schedule.everyMs));
    const anchor = Math.max(0, Math.floor(schedule.anchorMs ?? afterMs));
    if (afterMs < anchor) return anchor;
    return anchor + (Math.floor((afterMs - anchor) / everyMs) + 1) * everyMs;
  }
  const next = nextCronRunAfter(buildCron(schedule, zone), afterMs, schedule.tz?.trim() || zone || undefined);
  if (next === null) return bad(`"${schedule.expr}" has no future run times. Pick a different schedule.`);
  return next;
};

const settledAt = (ctx: OwnerContext): number => Math.max(ctx.now, Date.now());

const intervalMs = (schedule: LocalCronSchedule, nowMs: number): number | null => {
  if (schedule.kind === "at") return null;
  if (schedule.kind === "every") return schedule.everyMs;
  const cron = buildCron(schedule);
  const first = cron.nextRun(new Date(nowMs));
  const second = first ? cron.nextRun(first) : null;
  return first && second ? second.getTime() - first.getTime() : null;
};

const assertAllowed = (schedule: LocalCronSchedule, nowMs: number, kind: ScheduleKind = "task"): void => {
  const interval = intervalMs(schedule, nowMs);
  const floor = kind === "watch" ? WATCH_MIN_INTERVAL_MS : MIN_INTERVAL_MS;
  if (interval !== null && interval < floor) {
    bad(`${kind === "watch" ? "Watches" : "Schedules"} can run at most once every ${floor / 60_000} minutes. Space this one out.`);
  }
  if (kind === "watch" && schedule.kind === "at") {
    bad("A watch checks again and again: give it an every or cron schedule.");
  }
};

const cleanScript = (value: string | undefined): string => {
  const script = (value ?? "").trim();
  if (!script) bad("A watch needs its check script.");
  if (script.length > WATCH_SCRIPT_MAX_CHARS) bad(`A watch script must be under ${WATCH_SCRIPT_MAX_CHARS} characters.`);
  return script;
};

const firstCheck = async (
  ctx: OwnerContext,
  scheduleId: string,
  script: string,
  /** An event watch's script has no event yet: it is loaded, not run, unless a sample event is given to try it on. */
  events: false | { sample?: WatchEvent } = false,
): Promise<{ check: WatchCheckResult; stateJson: string | null; sample: boolean }> => {
  const sample = events ? events.sample : undefined;
  const run = await runWatchCheck(ctx.env, {
    ownerId: ctx.ownerId,
    scheduleId,
    script,
    stateJson: null,
    ...(sample ? { event: sample } : events ? { loadOnly: true } : {}),
    bundle: watchBundle(ctx),
    saving: true,
  });
  if (!run.ok) {
    bad(
      sample
        ? `The watch script failed on the sample event, so it was not saved. Fix it and try again.\n${run.error}`
        : `The watch script failed its first check, so it was not saved. Fix it and try again.\n${run.error}`,
    );
  }
  const ran = run as Extract<typeof run, { ok: true }>;
  // What a script remembers from a sample is not kept: its state starts with the first real event.
  return {
    check: { ok: true, found: ran.found, durationMs: ran.durationMs },
    stateJson: sample ? null : ran.stateJson,
    sample: sample !== undefined,
  };
};

/** The sample a caller gave to try an event watch's script on. */
const sampleFor = (
  source: { source: "webhook"; verify?: unknown } | { source: "gmail" } | null | undefined,
  testEvent: unknown,
  now: number,
  hasScript: boolean,
): WatchEvent | undefined => {
  if (testEvent === undefined) return undefined;
  if (!source) bad("testEvent is for a watch that runs on events (on); a watch on a clock runs its script once when it is saved.");
  if (!hasScript) bad("testEvent needs a script to try: without one, the watch hands every event over as it is.");
  return sampleEvent(source!, testEvent, now);
};

const cleanPrompt = (value: string): string => {
  const prompt = value.trim();
  if (!prompt || prompt.length > MAX_PROMPT_CHARS) {
    bad(`A scheduled prompt needs 1–${MAX_PROMPT_CHARS} characters.`);
  }
  return prompt;
};

const cleanDescription = (value: string | undefined, prompt: string): string => {
  const description = (value ?? "").trim() || prompt;
  return description.length > MAX_DESCRIPTION_CHARS
    ? `${description.slice(0, MAX_DESCRIPTION_CHARS - 1)}…`
    : description;
};

const cleanAbout = (value: string | undefined): string | null => {
  const about = (value ?? "").trim().replace(/\s+/gu, " ");
  if (!about) return null;
  return about.length > SCHEDULE_ABOUT_MAX_CHARS ? `${about.slice(0, SCHEDULE_ABOUT_MAX_CHARS - 1)}…` : about;
};

const parseStored = (json: string): LocalCronSchedule => {
  try {
    return normalizeSchedule(JSON.parse(json));
  } catch {
    throw new RpcError("INTERNAL", "Stored schedule is unreadable.");
  }
};

type ArmRow = Pick<
  Row,
  "schedule_id" | "status" | "run_state" | "active_fire_id" | "fire_started_at" | "next_run_at" | "trigger_json"
>;

const cancelJobIfPresent = (ctx: OwnerContext, jobId: string): void => {
  if (ctx.db.one("SELECT 1 AS present FROM owner_jobs WHERE id = ?", jobId)) {
    ctx.jobs.cancel(jobId);
  }
};

const arm = (ctx: OwnerContext, scheduleId: string, knownRow?: ArmRow | null): void => {
  const row = knownRow === undefined ? readRow(ctx.db, scheduleId) : knownRow;
  const run = row ? runStateOf(row) : null;
  if (!row || !run || (run.kind === "armed" && row.status !== "active")) {
    cancelJobIfPresent(ctx, scheduleJobId(scheduleId));
    return;
  }
  if (run.kind === "armed" && isEventRow(row) && isEventIdle(row.next_run_at)) {
    // Waiting for an event: nothing is due, so no fire job is kept.
    cancelJobIfPresent(ctx, scheduleJobId(scheduleId));
    return;
  }
  const fireId = run.kind === "firing" ? run.fireId : run.retryFireId;
  ctx.jobs.schedule(
    SCHEDULE_FIRE_JOB,
    run.kind === "firing" ? run.startedAt + FIRE_LEASE_MS : row.next_run_at,
    { scheduleId, ...(fireId ? { fireId } : {}) },
    { id: scheduleJobId(scheduleId) },
  );
};

type Action = "create" | "update" | "remove";

const withReceipt = <T>(
  db: OwnerDb,
  now: number,
  requestId: string,
  action: Action,
  intent: unknown,
  write: () => T,
): { replayed: boolean; result: T } => {
  if (!REQUEST_ID_PATTERN.test(requestId)) bad("Schedule request id is invalid.");
  const intentJson = JSON.stringify(intent);
  const existing = db.one<{ action: string; intent_json: string; result_json: string }>(
    "SELECT action, intent_json, result_json FROM schedule_receipts WHERE request_id = ?",
    requestId,
  );
  if (existing) {
    if (existing.action !== action || existing.intent_json !== intentJson) {
      throw new RpcError("CONFLICT", "Schedule request id was already used for a different operation.");
    }
    return { replayed: true, result: JSON.parse(existing.result_json) as T };
  }
  const result = write();
  const cutoff = now - RECEIPT_TTL_MS;
  maybePrune(
    db,
    now,
    "schedule_receipts",
    "SELECT 1 AS present FROM schedule_receipts WHERE created_at < ? LIMIT 1",
    [cutoff],
    "DELETE FROM schedule_receipts WHERE created_at < ?",
    [cutoff],
  );
  db.run(
    `INSERT INTO schedule_receipts (request_id, action, intent_json, result_json, created_at)
     VALUES (?, ?, ?, ?, ?)`,
    requestId,
    action,
    intentJson,
    JSON.stringify(result ?? null),
    now,
  );
  return { replayed: false, result };
};

type CreateInput = {
  requestId: string;
  kind?: ScheduleKind;
  prompt: string;
  schedule?: LocalCronSchedule;
  on?: CloudEventSource;
  testEvent?: unknown;
  description?: string;
  about?: string;
  conversationId?: string;
  targetDeviceId?: string;
  route?: ScheduleRoute;
  targetThreadId?: string;
  script?: string;
  once?: boolean;
  runsOn?: ScheduleRunsOn;
  createdByThreadId?: string;
};

/** A Gmail watch rides the mail Stella already reads, so Email has to be on with the account connected. */
const assertMailReady = (db: OwnerDbReader, account: string | undefined): void => {
  let on = false;
  let accounts: string[] = [];
  try {
    on = db.one<{ enabled: number }>("SELECT enabled FROM email_state WHERE id = 1")?.enabled === 1;
    accounts = db.all<{ email: string }>("SELECT email FROM email_accounts").map((row) => row.email.toLowerCase());
  } catch {
    on = false;
  }
  if (!on || accounts.length === 0) {
    bad("A Gmail watch runs on the mail Stella reads: turn Email on with a Gmail account connected, then add it again.");
  }
  if (account && !accounts.includes(account)) {
    bad(`${account} isn't one of the connected Gmail addresses (${accounts.join(", ")}).`);
  }
};

/** A sender nobody verified may bring something to Stella's attention; it never starts work by itself. */
const assertActsOnVerified = (
  on: { source: string; verify?: unknown },
  route: ScheduleRoute,
  targetThreadId: string | null,
): void => {
  if (on.source !== "webhook" || on.verify || (route !== "agent" && !targetThreadId)) return;
  bad(
    "A webhook that wakes an agent has to verify its sender, since anything holding the URL could post to it: add verify (github, stripe, slack, standard, hmac or token), or deliver to the orchestrator.",
  );
};

const sourceShape = (source: CloudEventSource | StoredTrigger): string => {
  const { url: _url, token: _token, tokenHash: _hash, verify, ...rest } = source as Record<string, unknown>;
  const { secret: _secret, ...shown } = (verify ?? {}) as Record<string, unknown>;
  const sorted = (value: Record<string, unknown>) => Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)));
  return JSON.stringify({ ...sorted(rest), verify: sorted(shown) });
};

/** Whether `given` asks for what the watch already has: the same settings, and no new secret. */
const sameSource = (given: CloudEventSource, held: StoredTrigger): boolean =>
  !(given.source === "webhook" && given.verify?.secret) && sourceShape(given) === sourceShape(held);

const withVerifySecret = (
  on: Extract<CloudEventSource, { source: "webhook" }>,
  kept?: StoredWebhookVerify,
): { verify?: StoredWebhookVerify; made?: string } => {
  if (!on.verify) return {};
  if (on.verify.secret) return { verify: { ...on.verify, secret: on.verify.secret } };
  if (kept && kept.type === on.verify.type) return { verify: { ...on.verify, secret: kept.secret } };
  const made = mintVerifySecret(on.verify.type);
  // A sender that makes its own secret can't be given this one: every POST is refused until the real one is set.
  return { verify: { ...on.verify, secret: made }, ...(senderMakesSecret(on.verify.type) ? {} : { made }) };
};

const hookIndex = (ctx: OwnerContext): D1Database => {
  const db = ctx.env.DB;
  if (!db) throw new RpcError("UNAVAILABLE", "Webhook watches aren't set up on this server.", { retryable: false });
  return db;
};

const targetThreadOf = (ctx: OwnerContext, kind: ScheduleKind, threadId: string | undefined): string | null => {
  const wanted = threadId?.trim();
  if (!wanted) return null;
  if (kind === "reminder") bad("A reminder goes to the user as written; a task or watch can target an agent thread.");
  const thread = scheduleTargetThread(ctx.db, wanted);
  if (!thread) {
    bad(`No agent has the thread_id ${wanted}. agent_status lists the agents you can reach.`);
  }
  return thread!.thread_id;
};

const createSchedule = async (
  ctx: OwnerContext,
  input: CreateInput,
): Promise<{ replayed: boolean; result: ScheduleRow & { check?: WatchCheckResult; secret?: string } }> => {
  const kind: ScheduleKind = input.kind ?? "task";
  const prompt = cleanPrompt(input.prompt);
  const on = input.on === undefined ? null : normalizeEventSource(input.on);
  if (on && kind !== "watch") bad('Only a watch runs on events: use kind "watch" with on.');
  if (on && input.schedule) bad("A watch has one trigger: a schedule or an event source (on), not both.");
  if (!on && !input.schedule) bad("schedule is required.");
  // An event watch keeps a placeholder older apps can read; its trigger is `on`.
  const schedule: LocalCronSchedule = on
    ? { kind: "at", atMs: ctx.now }
    : followingOwner(ctx.db, normalizeSchedule(input.schedule));
  const description = cleanDescription(input.description, prompt);
  const about = cleanAbout(input.about);
  const conversationId = input.conversationId?.trim() || null;
  const targetDeviceId = kind === "reminder" ? null : input.targetDeviceId?.trim() || null;
  const route: ScheduleRoute = kind === "reminder" ? "orchestrator" : (input.route ?? "orchestrator");
  // A clock watch is its script; an event watch may hand every event on without one.
  const script = kind !== "watch" || (on && !input.script?.trim()) ? null : cleanScript(input.script);
  const once = kind === "watch" && input.once === true;
  if (input.runsOn === "either" && kind !== "watch") {
    bad('Only a watch takes runsOn "either". A scheduled task already runs on the computer while it is on, and in the cloud while it is off when the plan has cloud runs.');
  }
  const runsOn = input.runsOn === "either" ? "either" : null;
  const requestId = input.requestId.trim();
  const targetThreadId = targetThreadOf(ctx, kind, input.targetThreadId);
  if (on) assertActsOnVerified(on, route, targetThreadId);
  if (on?.source === "gmail") assertMailReady(ctx.db, on.account);
  const createdBy = input.createdByThreadId?.trim() ?? "";
  const createdByThreadId =
    kind === "reminder" || !createdBy ? null : (scheduleTargetThread(ctx.db, createdBy)?.thread_id ?? createdBy);
  const intent = {
    kind,
    prompt,
    schedule: on ? null : schedule,
    description,
    ...(about ? { about } : {}),
    conversationId,
    targetDeviceId,
    route,
    script,
    once,
    ...(targetThreadId ? { targetThreadId } : {}),
    ...(on ? { on } : {}),
    ...(runsOn ? { runsOn } : {}),
  };
  const scheduleId = `sch-${crypto.randomUUID().slice(0, 18)}`;
  const replay = ctx.db.one<{ request_id: string }>(
    "SELECT request_id FROM schedule_receipts WHERE request_id = ?",
    requestId,
  );
  if (kind !== "reminder" && !targetDeviceId && !replay && computerOnly(ctx)) {
    const computers = await ctx.host.deviceDestinations();
    if (computers.length === 0) {
      bad(
        "On the Free plan, scheduled tasks and watches run on the user's computer, never in the cloud, and no computer has Stella set up yet. Once Stella is installed on a computer, set it up from there; a paid plan runs them in the cloud. Reminders work without a computer.",
      );
    }
  }
  let first: { check: WatchCheckResult; stateJson: string | null; sample: boolean } | null = null;
  const scriptRev = script ? await watchScriptRevision(script) : null;
  const sample = replay ? undefined : sampleFor(on, input.testEvent, ctx.now, Boolean(script));
  if (script && !replay) {
    if (!on) assertAllowed(schedule, ctx.now, kind);
    first = await firstCheck(ctx, scheduleId, script, on ? { ...(sample ? { sample } : {}) } : false);
  }
  let trigger: StoredTrigger | null = on && on.source !== "webhook" ? on : null;
  let madeSecret: string | undefined;
  if (on?.source === "webhook" && !replay) {
    const hook = await mintHookToken();
    const secret = withVerifySecret(on);
    madeSecret = secret.made;
    trigger = { source: "webhook", ...hook, ...(secret.verify ? { verify: secret.verify } : {}) };
    await hookIndex(ctx)
      .prepare("INSERT INTO event_hooks (token_hash, owner_id, schedule_id, created_at) VALUES (?, ?, ?, ?)")
      .bind(hook.tokenHash, ctx.ownerId, scheduleId, ctx.now)
      .run();
  }
  const save = (): { replayed: boolean; result: ScheduleRow & { check?: WatchCheckResult; secret?: string } } => withReceipt(
    ctx.db,
    ctx.now,
    requestId,
    "create",
    intent,
    (): ScheduleRow & { check?: WatchCheckResult; secret?: string } => {
      if (!on) assertAllowed(schedule, ctx.now, kind);
      const live =
        ctx.db.one<{ n: number }>(
          "SELECT COUNT(*) AS n FROM schedules WHERE status IN ('active', 'paused')",
        )?.n ?? 0;
      if (live >= SCHEDULES_MAX) {
        bad(`You already have ${SCHEDULES_MAX} schedules. Remove one before adding another.`);
      }
      const row: Row = {
        schedule_id: scheduleId,
        kind,
        route,
        target_thread_id: targetThreadId,
        once: once ? 1 : 0,
        script,
        script_rev: scriptRev,
        script_alone_rev: null,
        state_json: first?.stateJson ?? null,
        pending_finding: null,
        last_check_at: first && !on ? ctx.now : null,
        last_finding: first && !first.sample && first.check.ok && first.check.found ? first.check.found : null,
        failing_since: null,
        repair_sent_at: null,
        waiting_since: null,
        created_by_thread_id: createdByThreadId,
        retry_of: null,
        retry_attempt: null,
        failure_told_at: null,
        conversation_id: conversationId,
        target_device_id: targetDeviceId,
        prompt,
        schedule_json: JSON.stringify(schedule),
        next_run_at: on ? EVENT_IDLE_AT_MS : computeNextRunAt(schedule, ctx.now, ownerZone(ctx.db)),
        last_run_at: null,
        status: "active",
        description,
        about,
        last_error: null,
        last_error_at: null,
        failure_count: 0,
        active_fire_id: null,
        run_state: "armed",
        fire_started_at: null,
        revision: 0,
        fire_revision: null,
        claim_fire_id: null,
        claim_due_at: null,
        trigger_json: trigger ? JSON.stringify(trigger) : null,
        runs_on: runsOn,
        created_at: ctx.now,
        updated_at: ctx.now,
      };
      const columns = Object.keys(row) as (keyof Row)[];
      // sql-binds: one value per schedules column
      ctx.db.run(
        `INSERT INTO schedules (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`,
        ...columns.map((column) => row[column]),
      );
      if (trigger) invalidateMailWatches(ctx.db);
      arm(ctx, row.schedule_id, row);
      queueNotice(ctx, row, "created");
      return {
        ...toScheduleRow(row, ownerZone(ctx.db), computerOnly(ctx), ctx.env.CLOUD_BUILDER_PUBLIC_URL),
        ...(first ? { check: first.check } : {}),
        ...(madeSecret ? { secret: madeSecret } : {}),
      };
    },
  );
  try {
    return save();
  } catch (error) {
    // The watch was not saved, so its URL must not stay registered.
    if (trigger?.source === "webhook") queueHookGone(ctx, trigger.tokenHash);
    throw error;
  }
};

const queueHookGone = (ctx: OwnerContext, tokenHash: string): void => {
  ctx.jobs.schedule(SCHEDULE_HOOK_GONE_JOB, ctx.now, { tokenHash }, { id: `schedule-hook-gone:${tokenHash.slice(0, 32)}` });
};

/** Revokes a webhook URL: without its row in the index, a post to it finds nobody. */
const hookGone = async (ctx: OwnerContext, payload: unknown): Promise<void> => {
  const { tokenHash } = object({ tokenHash: string({ max: 128 }) })(payload);
  await hookIndex(ctx).prepare("DELETE FROM event_hooks WHERE token_hash = ? AND owner_id = ?").bind(tokenHash, ctx.ownerId).run();
};

type UpdateInput = {
  requestId: string;
  scheduleId: string;
  prompt?: string;
  schedule?: LocalCronSchedule;
  on?: CloudEventSource;
  testEvent?: unknown;
  description?: string;
  about?: string;
  status?: "active" | "paused";
  route?: ScheduleRoute;
  targetThreadId?: string;
  script?: string;
  once?: boolean;
};

const updateSchedule = async (
  ctx: OwnerContext,
  input: UpdateInput,
): Promise<{ replayed: boolean; result: ScheduleRow & { check?: WatchCheckResult; secret?: string } }> => {
  const prompt = input.prompt === undefined ? undefined : cleanPrompt(input.prompt);
  const schedule = input.schedule === undefined ? undefined : followingOwner(ctx.db, normalizeSchedule(input.schedule));
  const requestId = input.requestId.trim();
  const existing = readRow(ctx.db, input.scheduleId);
  const onEvents = existing ? isEventRow(existing) : false;
  // An event watch may drop its script (an empty one) and hand every event on.
  const dropScript = onEvents && input.script !== undefined && !input.script.trim();
  const script = input.script === undefined || dropScript ? undefined : cleanScript(input.script);
  const scriptRev = script ? await watchScriptRevision(script) : undefined;
  if ((script !== undefined || dropScript) && existing && toScheduleKind(existing.kind) !== "watch") {
    bad("Only a watch has a check script.");
  }
  const held = existing ? triggerOf(existing) : null;
  // An app saving a name or a prompt sends the source back as it was shown; only a different one is a change.
  const given = input.on === undefined ? undefined : normalizeEventSource(input.on);
  const on = given && held && sameSource(given, held) ? undefined : given;
  if (existing && schedule && onEvents) bad("This watch runs on events and has no clock. Change what it listens to with on.");
  if (existing && on && !held) bad("This watch runs on a clock. Remove it and add one with on to run on events.");
  if (on && held && on.source !== held.source) {
    bad(`This watch listens to ${held.source}. Remove it and add another to listen to ${on.source}.`);
  }
  if (on?.source === "gmail") assertMailReady(ctx.db, on.account);
  let trigger: StoredTrigger | undefined;
  let madeSecret: string | undefined;
  if (on?.source === "webhook" && held?.source === "webhook") {
    const secret = withVerifySecret(on, held.verify);
    madeSecret = secret.made;
    trigger = { source: "webhook", token: held.token, tokenHash: held.tokenHash, ...(secret.verify ? { verify: secret.verify } : {}) };
  } else if (on && on.source !== "webhook") {
    trigger = on;
  }
  const replay = ctx.db.one<{ request_id: string }>(
    "SELECT request_id FROM schedule_receipts WHERE request_id = ?",
    requestId,
  );
  const targetThreadId =
    input.targetThreadId === undefined || !existing || replay
      ? input.targetThreadId?.trim()
      : (targetThreadOf(ctx, toScheduleKind(existing.kind), input.targetThreadId) ?? undefined);
  const sample =
    existing && !replay
      ? sampleFor(
          onEvents ? (given ?? held) : null,
          input.testEvent,
          ctx.now,
          !dropScript && Boolean(script ?? existing.script),
        )
      : undefined;
  const first =
    script !== undefined && existing && !replay
      ? await firstCheck(ctx, existing.schedule_id, script, onEvents ? { ...(sample ? { sample } : {}) } : false)
      : null;
  // A sample given without a new script tries the one the watch has, and changes nothing.
  const tried =
    !first && sample && existing?.script ? await firstCheck(ctx, existing.schedule_id, existing.script, { sample }) : null;
  return withReceipt(
    ctx.db,
    ctx.now,
    requestId,
    "update",
    {
      scheduleId: input.scheduleId,
      prompt: prompt ?? null,
      schedule: schedule ?? null,
      description: input.description === undefined ? null : input.description.trim(),
      ...(input.about !== undefined ? { about: input.about.trim() } : {}),
      status: input.status ?? null,
      route: input.route ?? null,
      script: dropScript ? "" : (script ?? null),
      once: input.once ?? null,
      ...(targetThreadId ? { targetThreadId } : {}),
      ...(on ? { on } : {}),
    },
    (): ScheduleRow & { check?: WatchCheckResult; secret?: string } => {
      const row = readRow(ctx.db, input.scheduleId);
      if (!row) throw new RpcError("NOT_FOUND", `No schedule with id ${input.scheduleId}.`);
      const kind = toScheduleKind(row.kind);
      const event = isEventRow(row);
      const nextPrompt = prompt ?? row.prompt;
      let scheduleJson = row.schedule_json;
      let nextRunAt = row.next_run_at;
      if (schedule) {
        assertAllowed(schedule, ctx.now, kind);
        scheduleJson = JSON.stringify(schedule);
        nextRunAt = computeNextRunAt(schedule, ctx.now, ownerZone(ctx.db));
      }
      const ran = row.status === "done";
      if (ran && input.status !== undefined && !schedule && !event) {
        bad("This one already ran. Give it a new time to run it again.");
      }
      const status = input.status ?? (ran && schedule ? "active" : row.status);
      if (ran && status !== "done") {
        // Running again puts it back among the live ones, which the limit counts.
        const live =
          ctx.db.one<{ n: number }>("SELECT COUNT(*) AS n FROM schedules WHERE status IN ('active', 'paused')")?.n ?? 0;
        if (live >= SCHEDULES_MAX) {
          bad(`You already have ${SCHEDULES_MAX} schedules. Remove one before running this one again.`);
        }
      }
      if (event) {
        // What a paused watch held is not delivered late: it starts listening afresh.
        if (status !== "active") ctx.db.run("DELETE FROM schedule_events WHERE schedule_id = ? AND state = 'pending'", row.schedule_id);
        if (status !== row.status || first || dropScript) {
          nextRunAt =
            status === "active"
              ? eventDue(ctx, { schedule_id: row.schedule_id, pending_finding: first || status !== row.status ? null : row.pending_finding })
              : EVENT_IDLE_AT_MS;
        }
      } else if (status === "active" && row.status === "paused") {
        nextRunAt = computeNextRunAt(parseStored(scheduleJson), ctx.now, ownerZone(ctx.db));
      }
      const nextRoute = kind === "reminder" ? row.route : (input.route ?? row.route);
      const nextThread =
        kind === "reminder" ? null : targetThreadId ? targetThreadId : input.route !== undefined ? null : row.target_thread_id;
      const nextTrigger = trigger ?? triggerOf(row);
      if (nextTrigger) assertActsOnVerified(nextTrigger, toRoute(nextRoute), nextThread);
      const next: Row = {
        ...row,
        prompt: nextPrompt,
        trigger_json: trigger ? JSON.stringify(trigger) : row.trigger_json,
        schedule_json: scheduleJson,
        next_run_at: nextRunAt,
        status,
        description:
          input.description === undefined ? row.description : cleanDescription(input.description, nextPrompt),
        about: input.about === undefined ? row.about : cleanAbout(input.about),
        route: nextRoute,
        target_thread_id: nextThread,
        once: kind === "watch" && input.once !== undefined ? (input.once ? 1 : 0) : row.once,
        waiting_since: schedule || input.status === "paused" ? null : row.waiting_since,
        ...(first
          ? {
              script: script ?? row.script,
              script_rev: script ? scriptRev : row.script_rev,
              state_json: first.stateJson,
              pending_finding: null,
              last_check_at: ctx.now,
              last_finding: !first.sample && first.check.ok && first.check.found ? first.check.found : null,
              failing_since: null,
              repair_sent_at: null,
              last_error: null,
              last_error_at: null,
            }
          : {}),
        ...(event && first ? { last_check_at: row.last_check_at } : {}),
        ...(event && status !== "active" ? { pending_finding: null } : {}),
        ...(dropScript ? { script: null, script_rev: null, state_json: null, failing_since: null, repair_sent_at: null } : {}),
        updated_at: ctx.now,
      };
      const retimed =
        next.schedule_json !== row.schedule_json || next.next_run_at !== row.next_run_at || next.status !== row.status;
      if (retimed) {
        // A new timeline: retries of runs from the old one (same-fire or run-level) no longer apply.
        next.revision = row.revision + 1;
        next.retry_of = null;
        next.retry_attempt = null;
      }
      ctx.db.run(
        `UPDATE schedules SET prompt = ?, schedule_json = ?, trigger_json = ?, next_run_at = ?, status = ?, revision = ?,
                retry_of = ?, retry_attempt = ?,
                description = ?, about = ?, route = ?, target_thread_id = ?, once = ?, script = ?, script_rev = ?,
                state_json = ?, pending_finding = ?,
                last_check_at = ?, last_finding = ?, failing_since = ?, repair_sent_at = ?, last_error = ?,
                last_error_at = ?, waiting_since = ?, updated_at = ? WHERE schedule_id = ?`,
        next.prompt,
        next.schedule_json,
        next.trigger_json,
        next.next_run_at,
        next.status,
        next.revision,
        next.retry_of,
        next.retry_attempt,
        next.description,
        next.about,
        next.route,
        next.target_thread_id,
        next.once,
        next.script,
        next.script_rev ?? null,
        next.state_json,
        next.pending_finding,
        next.last_check_at,
        next.last_finding,
        next.failing_since,
        next.repair_sent_at,
        next.last_error,
        next.last_error_at,
        next.waiting_since,
        next.updated_at,
        next.schedule_id,
      );
      if (isEventRow(row) || isEventRow(next)) invalidateMailWatches(ctx.db);
      const run = runStateOf(row);
      if (retimed && run.kind === "armed" && run.retryFireId !== null) {
        transitionRun(ctx, next.schedule_id, run, { kind: "armed", retryFireId: null }, { failure_count: 0 }, next);
      } else if (next.status !== row.status || next.next_run_at !== row.next_run_at) {
        arm(ctx, next.schedule_id, next);
      }
      const edited =
        next.prompt !== row.prompt ||
        next.schedule_json !== row.schedule_json ||
        next.description !== row.description ||
        next.about !== row.about ||
        next.route !== row.route ||
        next.target_thread_id !== row.target_thread_id ||
        next.once !== row.once ||
        next.script !== row.script ||
        next.trigger_json !== row.trigger_json;
      if (edited) queueNotice(ctx, next, "updated");
      else if (next.status !== row.status) queueNotice(ctx, next, next.status === "active" ? "resumed" : "paused");
      if (row.status === "active" && row.target_thread_id && (next.status !== "active" || next.target_thread_id !== row.target_thread_id)) {
        tellWaitingScheduleGone(ctx, {
          threadId: row.target_thread_id,
          name: row.description || row.prompt,
          change: next.status !== "active" ? "paused" : "removed",
          key: `${row.schedule_id}:${ctx.now}`,
        });
      }
      return {
        ...toScheduleRow(next, ownerZone(ctx.db), computerOnly(ctx), ctx.env.CLOUD_BUILDER_PUBLIC_URL),
        ...(first ? { check: first.check } : tried ? { check: tried.check } : {}),
        ...(madeSecret ? { secret: madeSecret } : {}),
      };
    },
  );
};

const removeSchedule = (ctx: OwnerContext, input: { requestId: string; scheduleId: string }) =>
  withReceipt(
    ctx.db,
    ctx.now,
    input.requestId.trim(),
    "remove",
    { scheduleId: input.scheduleId },
    (): { removed: boolean } => {
      const row = readRow(ctx.db, input.scheduleId);
      cancelJobIfPresent(ctx, scheduleJobId(input.scheduleId));
      if (!row) return { removed: false };
      ctx.db.run("DELETE FROM schedules WHERE schedule_id = ?", input.scheduleId);
      if (isEventRow(row)) {
        invalidateMailWatches(ctx.db);
        ctx.db.run("DELETE FROM schedule_events WHERE schedule_id = ?", input.scheduleId);
        ctx.db.run(
          "DELETE FROM owner_rate_limits WHERE scope IN (?, ?)",
          eventWakeScope(input.scheduleId),
          eventIngestScope(input.scheduleId),
        );
      }
      const trigger = triggerOf(row);
      if (trigger?.source === "webhook") queueHookGone(ctx, trigger.tokenHash);
      queueNotice(ctx, row, "removed");
      if (row.status === "active" && row.target_thread_id) {
        tellWaitingScheduleGone(ctx, {
          threadId: row.target_thread_id,
          name: row.description || row.prompt,
          change: "removed",
          key: `${row.schedule_id}:${ctx.now}`,
        });
      }
      return { removed: true };
    },
  );

const runNow = (ctx: OwnerContext, scheduleId: string): null => {
  const row = readRow(ctx.db, scheduleId);
  if (!row || row.status !== "active") {
    throw new RpcError("NOT_FOUND", `No active schedule with id ${scheduleId}.`);
  }
  if (runStateOf(row).kind === "firing") throw new RpcError("CONFLICT", "It's running right now.");
  if (isEventRow(row)) bad("This watch runs when its event arrives; there is nothing to run before that.");
  ctx.db.run(
    "UPDATE schedules SET next_run_at = ?, updated_at = ? WHERE schedule_id = ?",
    ctx.now,
    ctx.now,
    scheduleId,
  );
  arm(ctx, scheduleId, { ...row, next_run_at: ctx.now });
  return null;
};

const eventWakeScope = (scheduleId: string): string => `schedules.event:${scheduleId}`;
const eventIngestScope = (scheduleId: string): string => `schedules.hook:${scheduleId}`;

/** How long until the hourly limit lets `scope` through again; 0 takes one of its turns now. */
const rateWait = (ctx: OwnerContext, scope: string, count: number): number => {
  try {
    enforceOwnerRateLimit(ctx.db, ctx.now, scope, { count, windowMs: HOUR_MS }, "Too many events this hour.");
    return 0;
  } catch (error) {
    if (!(error instanceof RpcError) || error.code !== "RATE_LIMITED") throw error;
    return Math.max(1_000, error.retryAfterMs ?? HOUR_MS);
  }
};

type WakeRow = Pick<
  Row,
  "schedule_id" | "status" | "trigger_json" | "run_state" | "active_fire_id" | "fire_started_at" | "retry_of" | "waiting_since" | "next_run_at"
>;

const WAKE_COLUMNS =
  "schedule_id, status, trigger_json, run_state, active_fire_id, fire_started_at, retry_of, waiting_since, next_run_at";

const readWakeRow = (db: OwnerDbReader, scheduleId: string): WakeRow | null =>
  db.one<WakeRow>(`SELECT ${WAKE_COLUMNS} FROM schedules WHERE schedule_id = ?`, scheduleId);

const isRestingEventRow = (row: WakeRow): boolean =>
  row.status === "active" &&
  row.run_state === "armed" &&
  row.active_fire_id === null &&
  row.retry_of === null &&
  row.waiting_since === null &&
  row.next_run_at >= EVENT_IDLE_AT_MS;

/**
 * Keeps an event for its watch and, when the watch is resting, pulls its run to now. A run in progress, a
 * retry or a wait keeps its own deadline: the event is picked up when that run ends (see `eventDue`).
 * Returns `{ accepted: false, woke: false }` for an event already held (a sender's retry).
 */
const takeEvent = (
  ctx: OwnerContext,
  scheduleId: string,
  event: WatchEvent,
  options?: { eventJson?: string; wakeRow?: WakeRow },
): { accepted: boolean; woke: boolean } => {
  const cutoff = ctx.now - EVENT_KEEP_MS;
  const known = ctx.db.one<{ received_at: number }>(
    "SELECT received_at FROM schedule_events WHERE schedule_id = ? AND event_id = ?",
    scheduleId,
    event.id,
  );
  if (known && known.received_at >= cutoff) return { accepted: false, woke: false };
  const payloadJson = options?.eventJson ?? JSON.stringify(event);
  if (known) {
    ctx.db.run(
      "UPDATE schedule_events SET received_at = ?, payload_json = ?, state = 'pending', attempts = 0 WHERE schedule_id = ? AND event_id = ?",
      ctx.now,
      payloadJson,
      scheduleId,
      event.id,
    );
  } else {
    ctx.db.run(
      "INSERT INTO schedule_events (schedule_id, event_id, received_at, payload_json, state, attempts) VALUES (?, ?, ?, ?, 'pending', 0)",
      scheduleId,
      event.id,
      ctx.now,
      payloadJson,
    );
  }
  maybePrune(
    ctx.db,
    ctx.now,
    "schedule_events",
    "SELECT 1 AS present FROM schedule_events WHERE received_at < ? LIMIT 1",
    [cutoff],
    "DELETE FROM schedule_events WHERE received_at < ?",
    [cutoff],
  );
  const woke = wakeResting(ctx, scheduleId, options?.wakeRow);
  return { accepted: true, woke };
};

/** Pulls a resting event watch's run to now. One that is running, retrying or waiting keeps its deadline. */
const wakeResting = (ctx: OwnerContext, scheduleId: string, knownRow?: WakeRow): boolean => {
  const row = knownRow ?? readWakeRow(ctx.db, scheduleId);
  if (!row || !isRestingEventRow(row)) return false;
  ctx.db.run(
    `UPDATE schedules SET next_run_at = ?, updated_at = ?
      WHERE schedule_id = ? AND status = 'active' AND run_state = 'armed' AND active_fire_id IS NULL
        AND retry_of IS NULL AND waiting_since IS NULL AND next_run_at >= ?`,
    ctx.now,
    ctx.now,
    scheduleId,
    EVENT_IDLE_AT_MS,
  );
  arm(ctx, scheduleId, { ...row, next_run_at: ctx.now });
  return true;
};

const hookArgs = object({
  scheduleId: string({ max: 128, pattern: ID_PATTERN }),
  tokenHash: string({ max: 128 }),
  headers: json({ maxBytes: 64 * 1024 }),
  query: json({ maxBytes: 16 * 1024 }),
  body: string({ max: 300_000 }),
});

export type HookOutcome =
  /** `revoke`: nothing holds this URL any more, so its index row can go. */
  | { outcome: "gone"; revoke: boolean }
  | { outcome: "unauthorized" }
  | { outcome: "challenge"; challenge: string }
  | { outcome: "busy"; retryAfterMs: number }
  | { outcome: "accepted" | "duplicate" | "dropped" };

const stringMap = (value: unknown): Record<string, string> =>
  value && typeof value === "object" && !Array.isArray(value)
    ? Object.fromEntries(Object.entries(value).filter((entry): entry is [string, string] => typeof entry[1] === "string"))
    : {};

/**
 * One post to a watch's private URL. A sender that fails the watch's verification learns nothing and changes
 * nothing. A verified event is only kept here; the fire that follows runs the script and decides who is woken.
 */
const hookEvent = async (ctx: OwnerContext, raw: unknown): Promise<HookOutcome> => {
  const args = hookArgs(raw);
  const row = readWakeRow(ctx.db, args.scheduleId);
  const trigger = row ? triggerOf(row) : null;
  if (!row || trigger?.source !== "webhook" || trigger.tokenHash !== args.tokenHash) return { outcome: "gone", revoke: true };
  if (row.status === "done") return { outcome: "gone", revoke: false };
  const headers = stringMap(args.headers);
  const verified = trigger.verify ? await verifyHook(trigger.verify, { headers, body: args.body }, ctx.now) : false;
  if (trigger.verify && !verified) {
    log("info", "schedule_hook_rejected", { scheduleId: row.schedule_id });
    return { outcome: "unauthorized" };
  }
  const { event, json: eventJson } = serializeWebhookEvent({
    headers,
    query: stringMap(args.query),
    body: args.body,
    receivedAt: ctx.now,
    verify: trigger.verify,
    verified,
  });
  const challenge = hookChallenge(event.data);
  if (challenge !== null) return { outcome: "challenge", challenge };
  // Re-read lightweight row only if verifyHook awaited async WebCrypto; avoids stale resting state.
  const current = trigger.verify ? readWakeRow(ctx.db, args.scheduleId) : row;
  if (!current || current.status !== "active") return { outcome: "dropped" };
  const wait = rateWait(ctx, eventIngestScope(current.schedule_id), EVENT_INGEST_PER_HOUR);
  if (wait > 0) return { outcome: "busy", retryAfterMs: wait };
  if (pendingEventCount(ctx.db, current.schedule_id) >= EVENT_PENDING_MAX) return { outcome: "busy", retryAfterMs: 60_000 };
  const taken = takeEvent(ctx, current.schedule_id, event, { eventJson, wakeRow: current });
  if (!taken.accepted) return { outcome: "duplicate" };
  if (taken.woke) ctx.jobs.soon();
  return { outcome: "accepted" };
};

const activeMailWatches = (db: OwnerDbReader): readonly CachedMailWatch[] => {
  const cached = db.memory?.get(MEM_MAIL_WATCHES) as CachedMailWatch[] | undefined;
  if (cached !== undefined) return cached;
  const rows = db.all<{ schedule_id: string; trigger_json: string }>(
    "SELECT schedule_id, trigger_json FROM schedules WHERE status = 'active' AND trigger_json IS NOT NULL",
  );
  const watches: CachedMailWatch[] = [];
  for (const row of rows) {
    const trigger = triggerOf(row);
    if (trigger?.source === "gmail") {
      watches.push({ schedule_id: row.schedule_id, trigger_json: row.trigger_json, trigger });
    }
  }
  db.memory?.set(MEM_MAIL_WATCHES, watches);
  return watches;
};

/** Whether any watch is waiting on new mail, so the mail sync only does the matching work when one is. */
export const hasMailWatches = (db: OwnerDbReader): boolean => activeMailWatches(db).length > 0;

/**
 * A new incoming message, offered to every Gmail watch. Sender and subject are matched here; a watch's Gmail
 * search is answered by Gmail itself through `matchesQuery`. No model is involved before a watch's own script.
 * Returns false when a watch that may want the message could not be settled (its search failed, or its queue of
 * events is full): the caller offers the message again later, and watches that already took it drop the repeat.
 */
export const offerMailEvent = async (
  ctx: OwnerContext,
  mail: GmailEventData,
  matchesQuery: (query: string) => Promise<boolean>,
): Promise<boolean> => {
  const watches = activeMailWatches(ctx.db);
  if (watches.length === 0) return true;
  // Watches with the same Gmail search share one answer per mail, so many of them cost one search, not one each.
  const answers = new Map<string, Promise<boolean | null>>();
  let settled = true;
  let mailEvent: WatchEvent | undefined;
  let mailEventJson: string | undefined;
  for (const watch of watches) {
    if (!gmailMatchesLocally(watch.trigger, mail.account, mail)) continue;
    if (watch.trigger.query) {
      let answer = answers.get(watch.trigger.query);
      if (!answer) {
        answer = matchesQuery(watch.trigger.query).catch((error: unknown) => {
          log("error", "schedule_mail_query_failed", {
            scheduleId: watch.schedule_id,
            message: error instanceof Error ? error.message : String(error),
          });
          return null;
        });
        answers.set(watch.trigger.query, answer);
      }
      const matched = await answer;
      if (matched === null) settled = false;
      if (!matched) continue;
    }
    const current = readWakeRow(ctx.db, watch.schedule_id);
    if (!current || current.status !== "active" || current.trigger_json !== watch.trigger_json) continue;
    if (pendingEventCount(ctx.db, watch.schedule_id) >= EVENT_PENDING_MAX) {
      // A watch that already holds this message (from an earlier offer) is settled, however full it is now.
      const held = ctx.db.one<{ received_at: number }>(
        "SELECT received_at FROM schedule_events WHERE schedule_id = ? AND event_id = ?",
        watch.schedule_id,
        mail.messageId,
      );
      if (!held || held.received_at < ctx.now - EVENT_KEEP_MS) settled = false;
      continue;
    }
    mailEvent ??= gmailEvent(mail, ctx.now);
    mailEventJson ??= JSON.stringify(mailEvent);
    takeEvent(ctx, watch.schedule_id, mailEvent, { eventJson: mailEventJson, wakeRow: current });
  }
  return settled;
};

const toolParser = object({
  action: literal("list", "create", "update", "remove"),
  kind: optional(literal("reminder", "task", "watch")),
  route: optional(literal("orchestrator", "agent")),
  targetThreadId: optional(string({ max: 128, pattern: ID_PATTERN })),
  script: optional(string({ max: WATCH_SCRIPT_MAX_CHARS + 1_000 })),
  once: optional(boolean()),
  requestId: optional(string({ max: 128 })),
  scheduleId: optional(string({ max: 128, pattern: ID_PATTERN })),
  prompt: optional(string({ max: MAX_PROMPT_CHARS * 2 })),
  description: optional(string({ max: 1_000 })),
  about: optional(string({ max: 1_000 })),
  conversationId: optional(string({ max: 128 })),
  status: optional(literal("active", "paused")),
  schedule: optional(scheduleParser),
  on: optional(eventSourceParser),
  testEvent: optional(json({ maxBytes: 64 * 1024 })),
  runsOn: optional(literal("cloud", "either")),
  createdByThreadId: optional(string({ max: 128, pattern: ID_PATTERN })),
});

const scheduleTool = async (ctx: OwnerContext, raw: unknown): Promise<ScheduleToolResult> => {
  const args = toolParser(raw);
  const list = (): ScheduleRow[] => listRows(ctx);
  if (args.action === "list") {
    if (args.scheduleId) {
      const one = listedRow(ctx, args.scheduleId);
      return { ok: true, replayed: false, schedules: one ? [one] : [] };
    }
    return { ok: true, replayed: false, schedules: list() };
  }
  if (!args.requestId) bad("requestId is required for schedule changes.");
  const requestId = args.requestId!;
  if (args.action === "create") {
    if (!args.prompt) bad("prompt is required.");
    if (!args.schedule && !args.on) bad("schedule is required (a watch can take on instead, to run on events).");
    const created = await createSchedule(
      ctx,
      {
        requestId,
        ...(args.kind ? { kind: args.kind } : {}),
        prompt: args.prompt!,
        ...(args.schedule ? { schedule: args.schedule } : {}),
        ...(args.on ? { on: args.on } : {}),
        ...(args.testEvent !== undefined ? { testEvent: args.testEvent } : {}),
        ...(args.description !== undefined ? { description: args.description } : {}),
        ...(args.about !== undefined ? { about: args.about } : {}),
        ...(args.conversationId !== undefined ? { conversationId: args.conversationId } : {}),
        ...(args.route !== undefined ? { route: args.route } : {}),
        ...(args.targetThreadId !== undefined ? { targetThreadId: args.targetThreadId } : {}),
        ...(args.script !== undefined ? { script: args.script } : {}),
        ...(args.once !== undefined ? { once: args.once } : {}),
        ...(args.runsOn !== undefined ? { runsOn: args.runsOn } : {}),
        ...(args.createdByThreadId ? { createdByThreadId: args.createdByThreadId } : {}),
      },
    );
    const { check, secret, ...schedule } = created.result;
    return {
      ok: true,
      replayed: created.replayed,
      schedule,
      ...(check ? { check } : {}),
      ...(secret ? { secret } : {}),
      schedules: list(),
    };
  }
  if (!args.scheduleId) bad("scheduleId is required.");
  if (args.action === "update") {
    const updated = await updateSchedule(
      ctx,
      {
        requestId,
        scheduleId: args.scheduleId!,
        ...(args.prompt !== undefined ? { prompt: args.prompt } : {}),
        ...(args.schedule !== undefined ? { schedule: args.schedule } : {}),
        ...(args.on !== undefined ? { on: args.on } : {}),
        ...(args.testEvent !== undefined ? { testEvent: args.testEvent } : {}),
        ...(args.description !== undefined ? { description: args.description } : {}),
        ...(args.about !== undefined ? { about: args.about } : {}),
        ...(args.status !== undefined ? { status: args.status } : {}),
        ...(args.route !== undefined ? { route: args.route } : {}),
        ...(args.targetThreadId !== undefined ? { targetThreadId: args.targetThreadId } : {}),
        ...(args.script !== undefined ? { script: args.script } : {}),
        ...(args.once !== undefined ? { once: args.once } : {}),
      },
    );
    const { check, secret, ...schedule } = updated.result;
    return {
      ok: true,
      replayed: updated.replayed,
      schedule,
      ...(check ? { check } : {}),
      ...(secret ? { secret } : {}),
      schedules: list(),
    };
  }
  const removed = removeSchedule(ctx, { requestId, scheduleId: args.scheduleId! });
  return {
    ok: removed.result.removed,
    replayed: removed.replayed,
    removed: removed.result.removed,
    schedules: list(),
  };
};

const REMINDER_KEEP_MS = 30 * DAY_MS;
const REMINDER_LIST_MS = 7 * DAY_MS;
const REMINDER_LIST_LIMIT = 100;
const REMINDER_PUSH_TITLE = "Reminder";

type FireRow = {
  fire_id: string;
  schedule_id: string;
  conversation_id: string | null;
  text: string;
  fired_at: number;
  state: string;
  snoozed_until: number | null;
  pushed_at: number | null;
  due_at: number | null;
  action_at: number | null;
  updated_at: number;
};

const toFireState = (value: string): ReminderFireState =>
  value === "done" || value === "snoozed" ? value : "open";

const toReminderFire = (row: FireRow): ReminderFire => ({
  fireId: row.fire_id,
  scheduleId: row.schedule_id,
  ...(row.conversation_id ? { conversationId: row.conversation_id } : {}),
  text: row.text,
  firedAt: row.fired_at,
  ...(row.due_at !== null ? { dueAt: row.due_at } : {}),
  state: toFireState(row.state),
  ...(row.snoozed_until !== null ? { snoozedUntil: row.snoozed_until } : {}),
  updatedAt: row.updated_at,
});

const readFire = (db: OwnerDbReader, fireId: string): FireRow | null =>
  db.one<FireRow>("SELECT * FROM reminder_fires WHERE fire_id = ?", fireId);

const listFires = (db: OwnerDbReader, now: number): ReminderFire[] => {
  // Split OR into two indexed sub-queries (reminder_fires_fired + reminder_fires_snoozed) to avoid a full-table scan.
  const recent = db.all<FireRow>(
    "SELECT * FROM reminder_fires WHERE fired_at >= ? ORDER BY fired_at DESC LIMIT ?",
    now - REMINDER_LIST_MS,
    REMINDER_LIST_LIMIT,
  );
  const snoozed = db.all<FireRow>(
    "SELECT * FROM reminder_fires WHERE state = 'snoozed' AND snoozed_until >= ?",
    now,
  );
  if (snoozed.length === 0) return recent.map(toReminderFire);
  const byId = new Map<string, FireRow>();
  for (const row of recent) byId.set(row.fire_id, row);
  for (const row of snoozed) byId.set(row.fire_id, row);
  return [...byId.values()]
    .sort((a, b) => b.fired_at - a.fired_at)
    .slice(0, REMINDER_LIST_LIMIT)
    .map(toReminderFire);
};

const recordFire = (
  ctx: OwnerContext,
  fire: { fireId: string; scheduleId: string; conversationId: string | null; text: string; dueAt?: number },
): FireRow => {
  const dueAt = fire.dueAt !== undefined && ctx.now - fire.dueAt > REMINDER_LATE_MS ? fire.dueAt : null;
  ctx.db.run(
    `INSERT OR IGNORE INTO reminder_fires
       (fire_id, schedule_id, conversation_id, text, fired_at, due_at, state, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, 'open', ?)`,
    fire.fireId,
    fire.scheduleId,
    fire.conversationId,
    fire.text,
    ctx.now,
    dueAt,
    ctx.now,
  );
  const cutoff = ctx.now - REMINDER_KEEP_MS;
  maybePrune(
    ctx.db,
    ctx.now,
    "reminder_fires",
    "SELECT 1 AS present FROM reminder_fires WHERE fired_at < ? AND (state != 'snoozed' OR snoozed_until < ?) LIMIT 1",
    [cutoff, ctx.now],
    "DELETE FROM reminder_fires WHERE fired_at < ? AND (state != 'snoozed' OR snoozed_until < ?)",
    [cutoff, ctx.now],
  );
  maybePrune(
    ctx.db,
    ctx.now,
    "reminder_push_deliveries",
    "SELECT 1 AS present FROM reminder_push_deliveries WHERE updated_at < ? LIMIT 1",
    [cutoff],
    "DELETE FROM reminder_push_deliveries WHERE updated_at < ?",
    [cutoff],
  );
  return readFire(ctx.db, fire.fireId)!;
};

const buildReminderPushMessages = (
  fire: FireRow,
  tokens: ReturnType<typeof livePushTokens>,
) => {
  const data: ReminderPushData = {
    kind: REMINDER_PUSH_KIND,
    fireId: fire.fire_id,
    scheduleId: fire.schedule_id,
    ...(fire.conversation_id ? { conversationId: fire.conversation_id } : {}),
  };
  const collapse = `reminder:${fire.fire_id}`.slice(0, 64);
  const body = fire.text.length > 600 ? `${fire.text.slice(0, 599)}…` : fire.text;
  return tokens.map((token) => ({
    to: token.token,
    title: REMINDER_PUSH_TITLE,
    body,
    data,
    sound: "default",
    priority: "high",
    categoryId: REMINDER_PUSH_CATEGORY,
    ...(token.platform === "android"
      ? { tag: collapse }
      : { threadId: REMINDER_PUSH_CATEGORY, collapseId: collapse, interruptionLevel: "time-sensitive" }),
  }));
};

const fireClosed = (ctx: OwnerContext, fireId: string): boolean => {
  const current = readFire(ctx.db, fireId);
  return !current || toFireState(current.state) !== "open";
};

type ReminderPushDelivery = { token: string; outcome: string; unknown_sends: number };

/** A phone that took the push, or never will, is done; `failed` and `misconfigured` may work on a later try. */
const REMINDER_PUSH_FINAL = new Set<string>(["accepted", "rejected", "unregistered", "disabled"]);
/** A batch whose reply was lost may have reached Expo: send it once more, since a duplicate collapses but a miss is silent. */
const REMINDER_PUSH_UNKNOWN_SENDS = 2;
const REMINDER_PUSH_BATCH_ROWS = 15; // 15 * 6 params = 90 < 100 DO SQLite bind cap

const reminderPushSettled = (row: ReminderPushDelivery | undefined): boolean =>
  !!row &&
  (REMINDER_PUSH_FINAL.has(row.outcome) || (row.outcome === "unknown" && row.unknown_sends >= REMINDER_PUSH_UNKNOWN_SENDS));

const reminderPushDeliveries = (ctx: OwnerContext, fireId: string): Map<string, ReminderPushDelivery> =>
  new Map(
    ctx.db
      .all<ReminderPushDelivery>(
        "SELECT token, outcome, unknown_sends FROM reminder_push_deliveries WHERE fire_id = ?",
        fireId,
      )
      .map((row) => [row.token, row]),
  );

/**
 * Sends the reminder to each phone that has not settled yet and records each phone's outcome, so a retry never
 * re-sends to a phone that already took it. `pushed_at` is set once every live phone has settled.
 */
const pushReminder = async (ctx: OwnerContext, fire: FireRow): Promise<{ settled: boolean; awaited: boolean }> => {
  const tokens = livePushTokens(ctx);
  if (tokens.length === 0) {
    ctx.db.run("UPDATE reminder_fires SET pushed_at = ? WHERE fire_id = ? AND pushed_at IS NULL", ctx.now, fire.fire_id);
    return { settled: true, awaited: false };
  }
  const before = reminderPushDeliveries(ctx, fire.fire_id);
  const dueTokens = tokens.filter((entry) => !reminderPushSettled(before.get(entry.token)));
  let awaited = false;
  if (dueTokens.length > 0) {
    awaited = true;
    const sent = await sendPushTickets(ctx, dueTokens, buildReminderPushMessages(fire, dueTokens));
    const at = ctx.now;
    for (let offset = 0; offset < dueTokens.length; offset += REMINDER_PUSH_BATCH_ROWS) {
      const slice = dueTokens.slice(offset, offset + REMINDER_PUSH_BATCH_ROWS);
      const placeholders: string[] = [];
      const params: (string | number)[] = [];
      // sql-binds: REMINDER_PUSH_BATCH_ROWS (15) rows x 5 values = 75
      slice.forEach((entry, index) => {
        const position = offset + index;
        const outcome = sent.replyLost ? "unknown" : (sent.outcomes[position] ?? "failed");
        const unknownInc = outcome === "unknown" ? 1 : 0;
        placeholders.push("(?, ?, ?, 1, ?, ?)");
        params.push(fire.fire_id, entry.token, outcome, unknownInc, at);
        const prev = before.get(entry.token);
        before.set(entry.token, {
          token: entry.token,
          outcome,
          unknown_sends: (prev?.unknown_sends ?? 0) + unknownInc,
        });
      });
      ctx.db.run(
        `INSERT INTO reminder_push_deliveries (fire_id, token, outcome, attempts, unknown_sends, updated_at)
         VALUES ${placeholders.join(", ")}
         ON CONFLICT (fire_id, token) DO UPDATE SET outcome = excluded.outcome,
           attempts = reminder_push_deliveries.attempts + 1,
           unknown_sends = reminder_push_deliveries.unknown_sends + excluded.unknown_sends,
           updated_at = excluded.updated_at`,
        ...params,
      );
    }
  }
  const currentTokens = awaited ? livePushTokens(ctx) : tokens;
  if (!currentTokens.every((entry) => reminderPushSettled(before.get(entry.token)))) {
    return { settled: false, awaited };
  }
  ctx.db.run("UPDATE reminder_fires SET pushed_at = ? WHERE fire_id = ? AND pushed_at IS NULL", ctx.now, fire.fire_id);
  return { settled: true, awaited };
};

const deliverReminder = async (ctx: OwnerContext, ownerGeneration: string, fire: FireRow): Promise<boolean> => {
  if (toFireState(fire.state) !== "open") return true;
  let delivered = true;
  let awaitedPush = false;
  if (fire.pushed_at === null) {
    const pushed = await pushReminder(ctx, fire);
    awaitedPush = pushed.awaited;
    if (!pushed.settled) delivered = false;
  }
  const conversationId = fire.conversation_id;
  if (conversationId && !conversationId.startsWith("local_") && (!awaitedPush || !fireClosed(ctx, fire.fire_id))) {
    const card: ReminderCard = {
      type: REMINDER_CARD_TYPE,
      fireId: fire.fire_id,
      scheduleId: fire.schedule_id,
      text: fire.text,
      ...(fire.due_at !== null ? { dueAt: fire.due_at } : {}),
    };
    const posted = await ctx.host.postConversationCard({
      conversationId,
      ownerGeneration,
      sourceTurnId: `reminder:${fire.fire_id}`,
      card,
    });
    if (!posted) delivered = false;
  }
  return delivered;
};

type ReminderNext = { state: "done" } | { state: "snoozed"; minutes: number };
type ReminderRequest = { requestId: string; tappedAt?: number };

const REMINDER_RECEIPT_TTL_MS = 7 * DAY_MS;
const REMINDER_MIN_SNOOZE_MS = 60_000;

const writeReminderState = (
  ctx: OwnerContext,
  fireId: string,
  state: "done" | "snoozed",
  snoozedUntil: number | null,
  actionAt: number,
): void => {
  ctx.db.run(
    "UPDATE reminder_fires SET state = ?, snoozed_until = ?, action_at = ?, updated_at = ? WHERE fire_id = ?",
    state,
    snoozedUntil,
    actionAt,
    ctx.now,
    fireId,
  );
  if (snoozedUntil !== null) {
    ctx.jobs.schedule(REMINDER_RETURN_JOB, snoozedUntil, { fireId }, { id: reminderReturnJobId(fireId) });
  } else {
    ctx.jobs.cancel(reminderReturnJobId(fireId));
  }
};

const setReminderState = (
  ctx: OwnerContext,
  fireId: string,
  next: ReminderNext,
  request?: ReminderRequest,
): ReminderActionResult => {
  enforceOwnerRateLimit(ctx.db, ctx.now, "schedules.reminder", { count: 60, windowMs: 60_000 }, "Slow down a moment and try again.");
  if (request) return applyReminderRequest(ctx, fireId, next, request);
  let row = readFire(ctx.db, fireId);
  while (row?.state === "snoozed" && row.snoozed_until !== null && row.snoozed_until <= ctx.now) {
    const returned = readFire(ctx.db, returnedFireId(row));
    if (!returned) break;
    row = returned;
    fireId = returned.fire_id;
  }
  if (!row) throw new RpcError("NOT_FOUND", "That reminder is gone.");
  const snoozedUntil = next.state === "snoozed" ? ctx.now + Math.round(next.minutes) * 60_000 : null;
  writeReminderState(ctx, fireId, next.state, snoozedUntil, ctx.now);
  return toReminderFire(readFire(ctx.db, fireId)!);
};

/**
 * Done or Snooze sent with a request id may arrive late (queued on a phone that was offline) or more than once
 * (a retry after a lost reply). Each request applies at most once and its first result replays; it acts on the
 * fire as of the tap: a snooze counts from the tap, a tap older than the action that last changed the fire is
 * stale, and a tap made before a snoozed fire came back never lands on the returned fire.
 */
const applyReminderRequest = (
  ctx: OwnerContext,
  fireId: string,
  next: ReminderNext,
  request: ReminderRequest,
): ReminderActionResult => {
  const action = next.state === "done" ? "done" : `snooze:${Math.round(next.minutes)}`;
  const receipt = ctx.db.one<{ fire_id: string; action: string; result_json: string }>(
    "SELECT fire_id, action, result_json FROM reminder_action_receipts WHERE request_id = ?",
    request.requestId,
  );
  if (receipt) {
    if (receipt.fire_id !== fireId || receipt.action !== action) {
      throw new RpcError("CONFLICT", "Reminder request id was already used for a different action.");
    }
    return { ...(JSON.parse(receipt.result_json) as ReminderFire), outcome: "replayed" };
  }
  const tappedAt = Math.min(
    ctx.now,
    Math.max(ctx.now - REMINDER_MAX_SNOOZE_MINUTES * 60_000, Math.round(request.tappedAt ?? ctx.now)),
  );
  let row = readFire(ctx.db, fireId);
  if (!row) throw new RpcError("NOT_FOUND", "That reminder is gone.");
  let stale = false;
  while (row.state === "snoozed" && row.snoozed_until !== null && row.snoozed_until <= ctx.now) {
    const returned = readFire(ctx.db, returnedFireId(row));
    if (!returned) break;
    row = returned;
    if (tappedAt < returned.fired_at) {
      stale = true;
      break;
    }
  }
  if (!stale && row.action_at !== null && row.action_at > tappedAt) stale = true;
  if (!stale) {
    const snoozedUntil =
      next.state === "snoozed"
        ? Math.max(ctx.now + REMINDER_MIN_SNOOZE_MS, tappedAt + Math.round(next.minutes) * 60_000)
        : null;
    writeReminderState(ctx, row.fire_id, next.state, snoozedUntil, tappedAt);
  }
  const result = toReminderFire(readFire(ctx.db, row.fire_id)!);
  const receiptCutoff = ctx.now - REMINDER_RECEIPT_TTL_MS;
  maybePrune(
    ctx.db,
    ctx.now,
    "reminder_action_receipts",
    "SELECT 1 AS present FROM reminder_action_receipts WHERE created_at < ? LIMIT 1",
    [receiptCutoff],
    "DELETE FROM reminder_action_receipts WHERE created_at < ?",
    [receiptCutoff],
  );
  ctx.db.run(
    `INSERT INTO reminder_action_receipts (request_id, fire_id, action, result_json, created_at)
     VALUES (?, ?, ?, ?, ?)`,
    request.requestId,
    fireId,
    action,
    JSON.stringify(result),
    ctx.now,
  );
  return { ...result, outcome: stale ? "stale" : "applied" };
};

const returnedFireId = (snoozed: FireRow): string =>
  `${snoozed.fire_id.slice(0, 64)}.${(snoozed.snoozed_until ?? 0).toString(36)}`;

const reminderRequestOf = (args: { requestId?: string; tappedAt?: number }): ReminderRequest | undefined =>
  args.requestId
    ? { requestId: args.requestId, ...(args.tappedAt !== undefined ? { tappedAt: args.tappedAt } : {}) }
    : undefined;

const REMINDER_RETURN_RETRY_BASE_MS = 5_000;
const REMINDER_RETURN_RETRY_MAX_MS = 60 * 60_000;
/** A returned reminder keeps trying to reach the user this long past its snooze time before it is left in the list. */
const REMINDER_RETURN_DEADLINE_MS = DAY_MS;

const reminderReturnPayload = object({
  fireId: string({ max: 128 }),
  attempt: optional(number({ int: true, min: 0, max: 10_000 })),
});

const reminderReturn = async (ctx: OwnerContext, payload: unknown): Promise<void> => {
  const { fireId, attempt = 0 } = reminderReturnPayload(payload);
  const old = readFire(ctx.db, fireId);
  if (!old || old.state !== "snoozed" || old.snoozed_until === null) return;
  if (old.snoozed_until > ctx.now) {
    ctx.jobs.schedule(REMINDER_RETURN_JOB, old.snoozed_until, { fireId }, { id: reminderReturnJobId(fireId) });
    return;
  }
  const snapshot = await ctx.host.snapshot();
  if (!snapshot.writable) return;
  // A Done or a new Snooze that landed while this waited wins; a new Snooze already armed its own return.
  const current = readFire(ctx.db, fireId);
  if (!current || current.state !== "snoozed" || current.snoozed_until !== old.snoozed_until) return;
  const fresh = recordFire(ctx, {
    fireId: returnedFireId(old),
    scheduleId: old.schedule_id,
    conversationId: old.conversation_id,
    text: old.text,
  });
  let delivered = false;
  try {
    delivered = await deliverReminder(ctx, snapshot.ownerGeneration, fresh);
  } catch (error) {
    log("error", "reminder_return_delivery_failed", {
      fireId,
      message: error instanceof Error ? error.message : String(error),
    });
  }
  if (delivered || fireClosed(ctx, fresh.fire_id)) return;
  // Keep trying on a deadline rather than a fixed count, so a push outage of minutes can't drop the return.
  const retryAt = ctx.now + Math.min(REMINDER_RETURN_RETRY_MAX_MS, REMINDER_RETURN_RETRY_BASE_MS * 2 ** Math.min(attempt, 20));
  if (retryAt > old.snoozed_until + REMINDER_RETURN_DEADLINE_MS) {
    log("error", "reminder_return_undelivered", { fireId, returnedFireId: fresh.fire_id, attempts: attempt + 1 });
    return;
  }
  ctx.jobs.schedule(REMINDER_RETURN_JOB, retryAt, { fireId, attempt: attempt + 1 }, { id: reminderReturnJobId(fireId) });
};

const firePayload = object({
  scheduleId: string({ max: 128 }),
  fireId: optional(string({ max: 64 })),
});

const dailyFires = (ctx: OwnerContext): { plan: string; count: number } => {
  const access = billingAccess(ctx);
  return {
    plan: access.plan,
    count: access.unlimited ? UNLIMITED_DAILY_FIRES : PLAN_CATALOG[access.plan].limits.scheduleFiresPerDay,
  };
};



type FireOutcome = {
  error?: string;
  retry?: { sameFire: boolean };
  pause?: boolean;
  last?: boolean;
  quiet?: boolean;
  tracked?: boolean;
  /** An event watch only: when it runs again, for what it still holds (its hourly wakes are used up). */
  nextAt?: number;
  /** Extra watch fields merged into the settle UPDATE, avoiding a second write to `schedules`. */
  watchFields?: Pick<
    TransitionFields,
    "state_json" | "last_check_at" | "failing_since" | "repair_sent_at" | "pending_finding" | "last_finding"
  >;
};

const finishFire = (
  ctx: OwnerContext,
  scheduleId: string,
  fireId: string,
  outcome: FireOutcome,
  knownRow?: Row,
): void => {
  const row = knownRow ?? readRow(ctx.db, scheduleId);
  if (!row) return;
  const run = runStateOf(row);
  if (run.kind !== "firing" || run.fireId !== fireId) return;
  const armed = (retryFireId: string | null): RunState => ({ kind: "armed", retryFireId });
  const watchFields = outcome.watchFields ?? {};
  if (!claimHolds(row, fireId)) {
    // The user gave it a new time or state while this run was out: the run settles, and the edit stands.
    const moved = transitionRun(
      ctx,
      scheduleId,
      run,
      armed(null),
      {
        ...watchFields,
        ...(outcome.error
          ? { last_error: outcome.error.slice(0, MAX_ERROR_CHARS), last_error_at: ctx.now }
          : { last_error: null, last_error_at: null, failure_count: 0 }),
      },
      row,
    );
    if (moved && outcome.error && !outcome.quiet) {
      tellRunFailed(ctx, scheduleId, { fireId, error: outcome.error, attempts: row.failure_count + 1, after: "continues" });
    }
    // An event that came in while this run was out is not left waiting for the next one.
    if (moved && isEventRow(moved) && !isEventIdle(eventDue(ctx, moved))) wakeResting(ctx, scheduleId, moved);
    return;
  }
  let upcoming = row.next_run_at;
  let last = Boolean(outcome.last);
  let error = outcome.error;
  let pause = Boolean(outcome.pause);
  try {
    if (isEventRow(row)) {
      // No clock: it runs again at once for what it still holds, and otherwise rests until its next event. After a
      // failure it backs off instead, so something it cannot deliver is not tried in a loop.
      if (error && row.pending_finding && row.failure_count + 1 > MAX_FIRE_RETRIES) {
        // A finding that could not be delivered this many times running is let go, so it stops spending runs.
        log("error", "schedule_event_finding_dropped", { scheduleId, fireId });
        ctx.db.run("UPDATE schedules SET pending_finding = NULL WHERE schedule_id = ?", scheduleId);
        row.pending_finding = null;
      }
      const due = eventDue(ctx, row);
      upcoming = isEventIdle(due) ? due : (outcome.nextAt ?? (error ? ctx.now + EVENT_BACKOFF_MS : due));
    } else {
      const schedule = parseStored(row.schedule_json);
      last ||= schedule.kind === "at";
      if (!last) upcoming = computeNextRunAt(schedule, Math.max(settledAt(ctx), row.next_run_at), ownerZone(ctx.db));
    }
  } catch (parseError) {
    error ??= parseError instanceof Error ? parseError.message : String(parseError);
    pause = true;
  }
  if (!error) {
    transitionRun(
      ctx,
      scheduleId,
      run,
      armed(null),
      {
        ...watchFields,
        status: last ? "done" : row.status,
        next_run_at: upcoming,
        last_error: null,
        last_error_at: null,
        failure_count: 0,
        waiting_since: null,
        ...(outcome.tracked ? {} : { failure_told_at: null }),
      },
      row,
    );
    return;
  }
  const failureCount = row.failure_count + 1;
  const retryAt = ctx.now + FIRE_RETRY_DELAY_MS;
  const sameFire = outcome.retry?.sameFire === true;
  const retry =
    !pause &&
    outcome.retry !== undefined &&
    (!sameFire || row.claim_fire_id === fireId) &&
    failureCount <= MAX_FIRE_RETRIES &&
    (last || retryAt < upcoming);
  const moved = transitionRun(
    ctx,
    scheduleId,
    run,
    armed(retry && sameFire ? fireId : null),
    {
      ...watchFields,
      status: pause ? "paused" : retry || !last ? row.status : "done",
      next_run_at: retry ? retryAt : upcoming,
      last_error: error.slice(0, MAX_ERROR_CHARS),
      last_error_at: ctx.now,
      failure_count: failureCount,
    },
    row,
  );
  if (moved && !retry && !outcome.quiet) {
    tellRunFailed(ctx, scheduleId, {
      fireId,
      error,
      attempts: failureCount,
      after: pause ? "paused" : last ? "ended" : "continues",
    });
  }
};

const RUN_RECORD_TTL_MS = 7 * DAY_MS;
const RUN_RECORD_MAX_MS = 30 * DAY_MS;
const CLOUD_RUN_CHECK_MS = 12 * 60 * 60_000;
export const SCHEDULE_FAILED_JOB = "schedules.tellFailed";
const SCHEDULE_SETTLE_JOB = "schedules.settleRun";
const SCHEDULE_CHECK_RUN_JOB = "schedules.checkRun";

type RunRecord = {
  fire_id: string;
  schedule_id: string;
  first_fire_id: string;
  attempt: number;
  due_at: number;
  handed: number;
  outcome: string | null;
  started: number | null;
  on_purpose: number | null;
  device_id: string | null;
  error: string | null;
  created_at: number;
  settled_at: number | null;
  dispatch_id: string | null;
  cloud_turn_id: string | null;
  cloud_thread_id: string | null;
  done_at: number | null;
  revision: number | null;
};

const readRun = (db: OwnerDbReader, fireId: string): RunRecord | null =>
  db.one<RunRecord>("SELECT * FROM schedule_runs WHERE fire_id = ?", fireId);

const recordRun = (ctx: OwnerContext, row: Row, fireId: string): void => {
  const doneCutoff = ctx.now - RUN_RECORD_TTL_MS;
  const maxCutoff = ctx.now - RUN_RECORD_MAX_MS;
  // Factor `created_at < doneCutoff` first so SQLite uses schedule_runs_created instead of a full scan.
  maybePrune(
    ctx.db,
    ctx.now,
    "schedule_runs",
    "SELECT 1 AS present FROM schedule_runs WHERE created_at < ? AND (done_at IS NOT NULL OR created_at < ?) LIMIT 1",
    [doneCutoff, maxCutoff],
    "DELETE FROM schedule_runs WHERE created_at < ? AND (done_at IS NOT NULL OR created_at < ?)",
    [doneCutoff, maxCutoff],
  );
  ctx.db.run(
    `INSERT INTO schedule_runs (fire_id, schedule_id, first_fire_id, attempt, due_at, handed, created_at, revision)
     VALUES (?, ?, ?, ?, ?, 0, ?, ?) ON CONFLICT (fire_id) DO NOTHING`,
    fireId,
    row.schedule_id,
    row.retry_of ?? fireId,
    row.retry_attempt ?? 1,
    row.waiting_since ?? row.next_run_at,
    ctx.now,
    row.claim_fire_id === fireId ? row.fire_revision : null,
  );
  markOpenRuns(ctx.db);
};

const runHandedOver = (ctx: OwnerContext, fireId: string, started: ScheduledTurnStarted): void => {
  ctx.db.run(
    `UPDATE schedule_runs SET handed = 1,
       dispatch_id = COALESCE(dispatch_id, ?),
       cloud_turn_id = COALESCE(cloud_turn_id, ?),
       cloud_thread_id = COALESCE(cloud_thread_id, ?)
     WHERE fire_id = ?`,
    started.dispatchId ?? null,
    started.cloudTurnId ?? null,
    started.agentThreadId ?? null,
    fireId,
  );
  if (started.cloudTurnId) {
    ctx.jobs.schedule(SCHEDULE_CHECK_RUN_JOB, ctx.now + CLOUD_RUN_CHECK_MS, { fireId }, { id: checkRunJobId(fireId) });
  }
  const run = readRun(ctx.db, fireId);
  if (run?.outcome) settleRun(ctx, run);
};

const checkRunJobId = (fireId: string): string => `schedule-check:${fireId}`;

const runNotHandedOver = (ctx: OwnerContext, fireId: string): void => {
  ctx.db.run("DELETE FROM schedule_runs WHERE fire_id = ? AND handed = 0", fireId);
  invalidateOpenRuns(ctx.db);
};

const runSettledArgs = object({
  clientMsgId: string({ max: 256 }),
  state: string({ max: 64 }),
  started: boolean(),
  onPurpose: optional(boolean()),
  deviceId: optional(string({ max: 256 })),
  errorCode: optional(string({ max: 256 })),
  errorMessage: optional(string({ max: 4_000 })),
});

const runSettled = (ctx: OwnerContext, raw: unknown): { known: boolean } => {
  const args = runSettledArgs(raw);
  if (isMemoryUpkeepJob(args.clientMsgId)) {
    memoryUpkeepSettled(ctx, args.clientMsgId, args.state);
    return { known: true };
  }
  const fireId = args.clientMsgId.startsWith("schedule:") ? args.clientMsgId.slice("schedule:".length) : "";
  const run = fireId ? readRun(ctx.db, fireId) : null;
  if (!run) {
    log("info", "schedule_run_settled_unknown", { clientMsgId: args.clientMsgId, state: args.state });
    return { known: false };
  }
  if (run.outcome !== null) return { known: true };
  const error =
    args.state === "completed"
      ? null
      : (args.errorMessage?.trim() || args.errorCode?.trim() || `It ended ${args.state}.`).slice(0, 2_000);
  ctx.db.run(
    `UPDATE schedule_runs SET outcome = ?, started = ?, on_purpose = ?, device_id = ?, error = ?, settled_at = ?
      WHERE fire_id = ? AND outcome IS NULL`,
    args.state,
    args.started ? 1 : 0,
    args.onPurpose ? 1 : 0,
    args.deviceId ?? null,
    error,
    ctx.now,
    fireId,
  );
  invalidateOpenRuns(ctx.db);
  const settled = readRun(ctx.db, fireId);
  if (settled?.handed) settleRun(ctx, settled);
  return { known: true };
};

const SCHEDULE_TURN_KEY = /^(?:pia:)?schedule:(.+)$/u;

const queueSettle = (db: OwnerDb, fireId: string, now: number): void => {
  db.run(
    `INSERT INTO owner_jobs (id, kind, run_at, payload, attempts) VALUES (?, ?, ?, ?, 0)
     ON CONFLICT (id) DO UPDATE SET kind = excluded.kind, run_at = excluded.run_at,
       payload = excluded.payload, attempts = 0`,
    `schedule-settle:${fireId}`,
    SCHEDULE_SETTLE_JOB,
    Math.max(0, Math.floor(now)),
    JSON.stringify({ fireId }),
  );
};

const noteRunOutcome = (
  db: OwnerDb,
  fireId: string,
  end: { outcome: string; started: boolean; onPurpose?: boolean; error?: string | null },
  now: number,
): void => {
  const error =
    end.outcome === "completed" ? null : (end.error?.trim() || `It ended ${end.outcome}.`).slice(0, 2_000);
  db.run(
    `UPDATE schedule_runs SET outcome = ?, started = ?, on_purpose = ?, error = ?, settled_at = ?
      WHERE fire_id = ? AND outcome IS NULL`,
    end.outcome,
    end.started ? 1 : 0,
    end.onPurpose ? 1 : 0,
    error,
    now,
    fireId,
  );
  invalidateOpenRuns(db);
  queueSettle(db, fireId, now);
};

export const followScheduledRuns = (
  ctx: Pick<OwnerContext, "db" | "now">,
  events: readonly OwnerEvent[],
): void => {
  if (!hasOpenRuns(ctx.db)) return;
  for (const event of events) {
    if (event.kind === "turn.started") {
      const clientMsgId = event.clientMsgId ?? "";
      if (!clientMsgId) continue;
      const fireId = SCHEDULE_TURN_KEY.exec(clientMsgId)?.[1] ?? "";
      // Probe read-only before UPDATE so ordinary chat turns never dirty OwnerStore's view tracker.
      const matched =
        (fireId
          ? ctx.db.one<{ fire_id: string }>(
              "SELECT fire_id FROM schedule_runs WHERE fire_id = ? AND cloud_turn_id IS NULL AND outcome IS NULL",
              fireId,
            )
          : null) ??
        ctx.db.one<{ fire_id: string }>(
          "SELECT fire_id FROM schedule_runs WHERE dispatch_id = ? AND cloud_turn_id IS NULL AND outcome IS NULL",
          clientMsgId,
        );
      if (matched) {
        ctx.db.run(
          "UPDATE schedule_runs SET cloud_turn_id = ? WHERE fire_id = ? AND cloud_turn_id IS NULL AND outcome IS NULL",
          event.turnId,
          matched.fire_id,
        );
      }
      continue;
    }
    if (event.kind !== "turn.event" || !event.terminal || !event.terminalStatus) continue;
    const run = ctx.db.one<RunRecord>(
      "SELECT * FROM schedule_runs WHERE cloud_turn_id = ? AND outcome IS NULL",
      event.turnId,
    );
    if (!run) continue;
    const status = event.terminalStatus;
    if (run.cloud_thread_id) {
      if (status === "completed" || status === "waiting_for_user") continue;
      const agent = ctx.db.one<{ status: string }>(
        "SELECT status FROM agent_threads WHERE thread_id = ?",
        run.cloud_thread_id,
      );
      if (agent) continue;
      noteRunOutcome(
        ctx.db,
        run.fire_id,
        { outcome: status, started: false, error: event.errorMessage ?? null },
        ctx.now,
      );
      continue;
    }
    noteRunOutcome(
      ctx.db,
      run.fire_id,
      {
        outcome: status === "waiting_for_user" ? "completed" : status,
        started: event.began !== false,
        error: event.errorMessage ?? null,
      },
      ctx.now,
    );
  }
};

const AGENT_ENDED = new Set(["completed", "failed", "canceled"]);

agentChangeHooks.push((db, threadId, now, applied) => {
  const status = typeof applied.thread?.status === "string" ? applied.thread.status : null;
  if (!status || !AGENT_ENDED.has(status)) return;
  if (!hasOpenRuns(db)) return;
  const run = db.one<{ fire_id: string }>(
    "SELECT fire_id FROM schedule_runs WHERE cloud_thread_id = ? AND outcome IS NULL",
    threadId,
  );
  if (!run) return;
  const errorMessage = typeof applied.thread?.error_message === "string" ? applied.thread.error_message : null;
  noteRunOutcome(
    db,
    run.fire_id,
    {
      outcome: status,
      started: true,
      onPurpose: status === "canceled" && isAgentStopReason(errorMessage),
      error: errorMessage,
    },
    now,
  );
});

const fireIdPayload = object({ fireId: string({ max: 128 }) });

const settleQueued = (ctx: OwnerContext, payload: unknown): void => {
  const run = readRun(ctx.db, fireIdPayload(payload).fireId);
  if (run?.handed) settleRun(ctx, run);
};

const checkRun = (ctx: OwnerContext, payload: unknown): void => {
  const { fireId } = fireIdPayload(payload);
  const run = readRun(ctx.db, fireId);
  if (!run || run.outcome !== null) return;
  if (run.cloud_thread_id) {
    const agent = ctx.db.one<{ status: string }>(
      "SELECT status FROM agent_threads WHERE thread_id = ?",
      run.cloud_thread_id,
    );
    if (agent && !AGENT_ENDED.has(agent.status) && ctx.now - run.created_at < RUN_RECORD_MAX_MS) {
      ctx.jobs.schedule(SCHEDULE_CHECK_RUN_JOB, ctx.now + CLOUD_RUN_CHECK_MS, { fireId }, { id: checkRunJobId(fireId) });
      return;
    }
  }
  log("error", "schedule_run_unheard", { scheduleId: run.schedule_id, fireId, cloudTurnId: run.cloud_turn_id });
  noteRunOutcome(
    ctx.db,
    fireId,
    { outcome: "failed", started: true, error: "No word came back on how it ended" },
    ctx.now,
  );
};

const settleRun = (ctx: OwnerContext, run: RunRecord): void => {
  if (run.done_at !== null || run.outcome === null) return;
  ctx.db.run("UPDATE schedule_runs SET done_at = ? WHERE fire_id = ? AND done_at IS NULL", ctx.now, run.fire_id);
  if (run.cloud_turn_id !== null) cancelJobIfPresent(ctx, checkRunJobId(run.fire_id));
  const row = readRow(ctx.db, run.schedule_id);
  if (run.outcome === "completed") {
    if (row?.failure_told_at !== null && row?.failure_told_at !== undefined) {
      ctx.db.run("UPDATE schedules SET failure_told_at = NULL WHERE schedule_id = ?", run.schedule_id);
    }
    return;
  }
  if (run.outcome === "canceled" && run.on_purpose) return;
  const error = run.error ?? `It ended ${run.outcome ?? "without finishing"}.`;
  log("error", "schedule_run_failed", {
    scheduleId: run.schedule_id,
    fireId: run.fire_id,
    attempt: run.attempt,
    outcome: run.outcome,
    started: Boolean(run.started),
    error: error.slice(0, 300),
  });
  if (!row) return;
  ctx.db.run(
    "UPDATE schedules SET last_error = ?, last_error_at = ?, updated_at = ? WHERE schedule_id = ?",
    error.slice(0, MAX_ERROR_CHARS),
    ctx.now,
    ctx.now,
    row.schedule_id,
  );
  const stoppedInCloud = run.outcome === "canceled" && run.cloud_turn_id !== null;
  if (!run.started && !stoppedInCloud && retryRun(ctx, row, run)) return;
  let after: "ended" | "continues" | "paused" = "ended";
  try {
    after =
      row.status === "paused"
        ? "paused"
        : isEventRow(row)
          ? row.status === "done" ? "ended" : "continues"
          : parseStored(row.schedule_json).kind === "at" ? "ended" : "continues";
  } catch {
    after = "ended";
  }
  tellRunFailed(ctx, row.schedule_id, {
    fireId: run.fire_id,
    error,
    started: Boolean(run.started),
    attempts: run.attempt,
    after,
    dueAt: run.due_at,
    ...(run.device_id ? { deviceId: run.device_id } : run.cloud_turn_id ? { inCloud: true } : {}),
  });
};

const retryRun = (ctx: OwnerContext, row: Row, run: RunRecord): boolean => {
  const delay = RUN_RETRY_DELAYS_MS[run.attempt - 1];
  if (delay === undefined) return false;
  const state = runStateOf(row);
  if (state.kind !== "armed" || state.retryFireId !== null) return false;
  // A run retries only on the timeline it was claimed for: after an edit, or for a run claimed before runs
  // carried their revision, it is reported instead of rerun.
  if (run.revision === null || run.revision !== row.revision) return false;
  let oneTime: boolean;
  try {
    oneTime = !isEventRow(row) && parseStored(row.schedule_json).kind === "at";
  } catch {
    return false;
  }
  const retryAt = ctx.now + delay;
  if (oneTime ? row.status !== "done" : row.status !== "active" || retryAt >= row.next_run_at) return false;
  ctx.db.run(
    `UPDATE schedules SET status = 'active', next_run_at = ?, retry_of = ?, retry_attempt = ?, claim_due_at = ?,
            updated_at = ?
      WHERE schedule_id = ? AND run_state = 'armed' AND active_fire_id IS NULL AND revision = ?`,
    retryAt,
    run.first_fire_id,
    run.attempt + 1,
    retryAt,
    ctx.now,
    row.schedule_id,
    run.revision,
  );
  arm(ctx, row.schedule_id, { ...row, status: "active", next_run_at: retryAt });
  log("info", "schedule_run_retry", {
    scheduleId: row.schedule_id,
    fireId: run.fire_id,
    attempt: run.attempt + 1,
    retryAt,
  });
  return true;
};

type FailedRun = {
  fireId: string;
  error: string;
  started?: boolean;
  attempts: number;
  after: "ended" | "continues" | "paused";
  dueAt?: number;
  deviceId?: string;
  inCloud?: boolean;
};

const tellRunFailed = (ctx: OwnerContext, scheduleId: string, failed: FailedRun): void => {
  const row = readRow(ctx.db, scheduleId);
  if (!row) return;
  if (failed.after === "continues" && row.failure_told_at !== null) return;
  ctx.db.run("UPDATE schedules SET failure_told_at = ? WHERE schedule_id = ?", ctx.now, scheduleId);
  ctx.jobs.schedule(
    SCHEDULE_FAILED_JOB,
    ctx.now,
    { scheduleId, ...failed, error: failed.error.slice(0, 2_000) },
    { id: `schedule-failed:${failed.fireId}` },
  );
};

const failedPayload = object({
  scheduleId: string({ max: 128 }),
  fireId: string({ max: 128 }),
  error: string({ max: 4_000 }),
  started: optional(boolean()),
  attempts: number({ min: 1, max: 1_000 }),
  after: literal("ended", "continues", "paused"),
  dueAt: optional(number({ min: 0 })),
  deviceId: optional(string({ max: 256 })),
  inCloud: optional(boolean()),
});

const isoMinute = (ms: number): string => `${new Date(ms).toISOString().slice(0, 16).replace("T", " ")} UTC`;

const tellFailed = async (ctx: OwnerContext, payload: unknown): Promise<void> => {
  const failed = failedPayload(payload);
  const row = readRow(ctx.db, failed.scheduleId);
  if (!row) return;
  const snapshot = await ctx.host.snapshot();
  const kind = toScheduleKind(row.kind);
  let where = "";
  if (failed.deviceId) {
    const devices = await ctx.host.deviceDestinations().catch(() => []);
    const device = devices.find((candidate) => candidate.deviceId === failed.deviceId);
    where = ` on ${device?.label?.trim() || "the computer it was sent to"}`;
  } else if (failed.inCloud) {
    where = " in the cloud";
  }
  const error = failed.error.trim().replace(/\.$/u, "");
  const how =
    failed.started === true
      ? `It started${where} but ended before finishing (${error}); what it did before that is not known.`
      : failed.started === false
        ? `It never started${where}: ${error}.`
        : `Its run failed${where}: ${error}.`;
  const tries = failed.attempts > 1 ? ` It was tried ${failed.attempts} times.` : "";
  const after =
    failed.after === "paused"
      ? "The schedule is paused now."
      : failed.after === "continues"
        ? isEventRow(row)
          ? "The watch stays on and runs again on its next event."
          : `The schedule stays on; its next run is at ${isoMinute(row.next_run_at)}.`
        : "It won't run again by itself.";
  const due = failed.dueAt ?? row.last_run_at ?? row.next_run_at;
  const what = kind === "reminder" ? "Its message" : "Its instructions";
  const creator =
    row.created_by_thread_id && kind !== "reminder" ? scheduleTargetThread(ctx.db, row.created_by_thread_id) : null;
  const reachable =
    creator && (creator.owner_generation === null || creator.owner_generation === snapshot.ownerGeneration)
      ? creator
      : null;
  const name = row.description.trim() || row.schedule_id;
  const label = kind === "reminder" ? "Reminder" : kind === "watch" ? "Watch" : "Scheduled task";
  const facts = [`It was due at ${isoMinute(due)}. ${how}${tries}`, after];
  const instructions = `${what}:\n${row.prompt}`;
  const from = `schedule:${row.schedule_id}`;
  const conversationId = row.conversation_id;
  // An agent's own follow-up that failed is that agent's to handle; Stella hears of it only when the agent can't.
  const stellaToo = !(reachable && agentFollowUp(row));
  if (stellaToo && conversationId && !conversationId.startsWith("local_")) {
    const live = ctx.db.one<{ conversation_id: string }>(
      "SELECT conversation_id FROM conversations WHERE conversation_id = ? AND deleted_at IS NULL",
      conversationId,
    );
    if (live) {
      queueStellaNote(ctx, {
        noteId: agentReportReceipt(`schedule-failed:${failed.fireId}`),
        conversationId,
        ownerGeneration: snapshot.ownerGeneration,
        fromThreadId: from,
        text: [
          `[${label} "${name}" didn't run] (${row.schedule_id})`,
          ...facts,
          reachable
            ? `The task that set it up (${reachable.thread_id}) was told too and handles it; it's yours only if that task can't.`
            : "Nobody else was told.",
          "",
          instructions,
        ].join("\n"),
      });
    }
  }
  if (reachable) {
    queueAgentNote(ctx, {
      noteId: agentReportReceipt(`schedule:failed:${failed.fireId}:by`),
      parentThreadId: reachable.thread_id,
      conversationId: reachable.conversation_id,
      ownerGeneration: snapshot.ownerGeneration,
      fromThreadId: from,
      text: [
        `[Your ${label.toLowerCase()} "${name}" didn't run] (${row.schedule_id})`,
        ...facts,
        stellaToo ? "You set it up, so it's yours to handle; Stella was told too." : "You set it up, so it's yours to handle.",
        "",
        instructions,
      ].join("\n"),
    });
  }
};

const INTERRUPTED_RUN = "This run was cut off before it finished starting.";

const claimRun = (
  ctx: OwnerContext,
  row: Row,
  payloadFireId: string | undefined,
): { fireId: string; retrying: boolean; row: Row } | null => {
  const run = runStateOf(row);
  if (run.kind === "firing") {
    if (run.startedAt + FIRE_LEASE_MS > ctx.now) {
      arm(ctx, row.schedule_id, row);
      return null;
    }
    log("error", "schedule_fire_interrupted", { scheduleId: row.schedule_id, fireId: run.fireId });
    // A cut-off fire whose timeline was edited meanwhile is settled, not resumed: the edit stands.
    if (!claimHolds(row, run.fireId) || row.failure_count + 1 > MAX_FIRE_RETRIES) {
      finishFire(ctx, row.schedule_id, run.fireId, { error: INTERRUPTED_RUN }, row);
      return null;
    }
    const resumed: RunState = { kind: "firing", fireId: run.fireId, startedAt: ctx.now };
    const updated = transitionRun(ctx, row.schedule_id, run, resumed, { failure_count: row.failure_count + 1 }, row);
    if (!updated) return null;
    return { fireId: run.fireId, retrying: true, row: updated };
  }
  if (row.status !== "active") return null;
  if (row.next_run_at > ctx.now) {
    arm(ctx, row.schedule_id, row);
    return null;
  }
  const retrying =
    payloadFireId !== undefined && payloadFireId === run.retryFireId && retryHolds(row, payloadFireId);
  const fireId = retrying ? payloadFireId : crypto.randomUUID();
  const firing: RunState = { kind: "firing", fireId, startedAt: ctx.now };
  // A run-level retry marker counts only for the deadline its retry armed; anything else is a fresh run.
  const staleRetry = !retrying && row.retry_of !== null && row.claim_due_at !== row.next_run_at;
  const updated = transitionRun(
    ctx,
    row.schedule_id,
    run,
    firing,
    {
      last_run_at: ctx.now,
      ...(staleRetry ? { retry_of: null, retry_attempt: null } : {}),
    },
    row,
  );
  if (!updated) return null;
  return { fireId, retrying, row: updated };
};

const fire = async (ctx: OwnerContext, payload: unknown): Promise<void> => {
  const { scheduleId, fireId: payloadFireId } = firePayload(payload);
  const snapshot = await ctx.host.snapshot();
  const row = readRow(ctx.db, scheduleId);
  if (!row) return;
  // Already waiting for an offline computer: verify availability before churning firing/armed state and owner_jobs.
  if (
    row.waiting_since !== null &&
    row.status === "active" &&
    row.run_state === "armed" &&
    row.active_fire_id === null &&
    row.next_run_at <= ctx.now &&
    !row.target_thread_id &&
    toScheduleKind(row.kind) === "task" &&
    snapshot.writable
  ) {
    const placement = await placementOf(ctx, row);
    if (placement.away) {
      const nextRunAt = nextWaitRecheckAt(ctx.now, row.waiting_since);
      ctx.db.run(
        `UPDATE schedules SET next_run_at = ?, updated_at = ?
          WHERE schedule_id = ? AND status = 'active' AND run_state = 'armed' AND active_fire_id IS NULL
            AND waiting_since IS NOT NULL AND next_run_at = ?`,
        nextRunAt,
        ctx.now,
        scheduleId,
        row.next_run_at,
      );
      const after = readWakeRow(ctx.db, scheduleId);
      if (after) arm(ctx, scheduleId, after);
      return;
    }
  }
  const claimed = claimRun(ctx, row, payloadFireId);
  if (!claimed) return;
  const { fireId, retrying, row: owned } = claimed;
  try {
    await runFire(ctx, owned, fireId, retrying, snapshot);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    log("error", "schedule_fire_failed", { scheduleId, fireId, message });
    finishFire(ctx, scheduleId, fireId, { error: message.slice(0, MAX_ERROR_CHARS), retry: { sameFire: true } });
  }
};

const runFire = async (
  ctx: OwnerContext,
  row: Row,
  fireId: string,
  retrying: boolean,
  snapshot: { writable: boolean; ownerGeneration: string },
): Promise<void> => {
  const scheduleId = row.schedule_id;
  if (!snapshot.writable) {
    finishFire(ctx, scheduleId, fireId, {
      error: "This run was skipped: your cloud account isn't accepting work right now.",
      quiet: true,
    });
    return;
  }
  if (toScheduleKind(row.kind) === "reminder") {
    const delivery = recordFire(ctx, {
      fireId,
      scheduleId,
      conversationId: row.conversation_id,
      text: row.prompt,
      dueAt: row.next_run_at,
    });
    const delivered = await deliverReminder(ctx, snapshot.ownerGeneration, delivery);
    finishFire(
      ctx,
      scheduleId,
      fireId,
      delivered ? {} : { error: "The reminder could not be delivered everywhere yet.", retry: { sameFire: true } },
    );
    return;
  }
  if (toScheduleKind(row.kind) === "watch") {
    await fireWatch(ctx, row, fireId, retrying, snapshot.ownerGeneration);
    return;
  }
  const late = retrying ? "" : lateNote(row.waiting_since ?? row.next_run_at, ctx.now);
  let spent = retrying;
  let fallback = "";
  if (row.target_thread_id) {
    if (!spent && !spendRun(ctx, scheduleId, fireId)) return;
    spent = true;
    const sent = await sendToThread(ctx, row, fireId, snapshot.ownerGeneration, {
      kind: "task",
      prompt: row.prompt,
      ...(late ? { note: late.trim() } : {}),
    });
    if (sent.kind !== "fallback") {
      finishFire(ctx, scheduleId, fireId, sent.kind === "retry" ? { error: sent.error, retry: { sameFire: true } } : {});
      return;
    }
    // An agent's own follow-up never becomes a turn in the user's chat: it fails, and its maker (else Stella) is told.
    if (agentFollowUp(row)) {
      finishFire(ctx, scheduleId, fireId, { error: undeliveredFollowUp(row, sent.reason), pause: true });
      return;
    }
    fallback = `${sent.note}\n\n`;
  }
  const placement = await placementOf(ctx, row);
  if (placement.away) {
    await waitForComputer(ctx, row, fireId, placement.device);
    return;
  }
  if (!spent && !spendRun(ctx, scheduleId, fireId)) return;
  const started = await startRun(
    ctx,
    row,
    fireId,
    snapshot.ownerGeneration,
    {
      prompt: `${fallback}${row.prompt}${late}${retryNote(row)}`,
      ...(toRoute(row.route) === "agent" && !row.target_thread_id
        ? { agent: { description: row.description } }
        : {}),
    },
    placement,
  );
  if (!started.ok && started.computerAway) {
    await waitForComputer(ctx, row, fireId, placement.device);
    return;
  }
  finishFire(ctx, scheduleId, fireId, started.ok ? { tracked: started.tracked } : started.outcome);
};

const retryNote = (row: Row): string =>
  row.retry_of && row.retry_attempt
    ? `\n\n(Try ${row.retry_attempt}: the earlier try never started${row.last_error ? ` (${row.last_error})` : ""}, so nothing of it was done.)`
    : "";

type Placement =
  | { computerOnly: false; away: false; device?: undefined }
  | { computerOnly: true; away: boolean; device?: DeviceDestination; ownDevice: boolean };

/**
 * Safety-net recheck while waiting for an offline computer (`schedules.computerBack` wakes immediately on
 * reconnect). Exponentially backs off from 30m to 6h and aligns onto a coarse clock grid so multiple waiting
 * schedules coalesce into one Durable Object alarm instead of waking separately every 15-30m.
 */
const WAIT_RECHECK_BASE_MS = 30 * 60_000;
const WAIT_RECHECK_MAX_MS = 6 * HOUR_MS;

const nextWaitRecheckAt = (now: number, dueAt: number): number => {
  const elapsed = Math.max(0, now - dueAt);
  const delay = Math.min(WAIT_RECHECK_MAX_MS, Math.max(WAIT_RECHECK_BASE_MS, elapsed));
  const align = delay >= 2 * HOUR_MS ? HOUR_MS : WAIT_RECHECK_BASE_MS;
  return Math.ceil((now + delay) / align) * align;
};

const placementOf = async (ctx: OwnerContext, row: Row): Promise<Placement> => {
  if (!computerOnly(ctx)) return { computerOnly: false, away: false };
  const computers = await ctx.host.deviceDestinations();
  const own = row.target_device_id
    ? computers.find((device) => device.deviceId === row.target_device_id)
    : undefined;
  const device =
    own ??
    [...computers].sort(
      (a, b) =>
        Number(Boolean(b.brainHome)) - Number(Boolean(a.brainHome)) ||
        Number(b.online) - Number(a.online) ||
        (b.lastSeenAt ?? 0) - (a.lastSeenAt ?? 0),
    )[0];
  return { computerOnly: true, away: !device?.online, ownDevice: Boolean(own), ...(device ? { device } : {}) };
};

const waitForComputer = async (
  ctx: OwnerContext,
  row: Row,
  fireId: string,
  device: DeviceDestination | undefined,
): Promise<void> => {
  const current = readRow(ctx.db, row.schedule_id);
  if (!current) return;
  const run = runStateOf(current);
  if (run.kind !== "firing" || run.fireId !== fireId) return;
  if (!claimHolds(current, fireId)) {
    // Edited while this fire looked for a computer: the run ends here and the edited deadline stands.
    transitionRun(ctx, row.schedule_id, run, { kind: "armed", retryFireId: null }, {}, current);
    return;
  }
  const dueAt = row.waiting_since ?? row.next_run_at;
  const nextRunAt = nextWaitRecheckAt(ctx.now, dueAt);
  const waited = transitionRun(
    ctx,
    row.schedule_id,
    run,
    { kind: "armed", retryFireId: null },
    {
      waiting_since: dueAt,
      next_run_at: nextRunAt,
      last_error: null,
      last_error_at: null,
      failure_count: 0,
    },
    current,
  );
  if (!waited || row.waiting_since !== null) return;
  queueNotice(ctx, waited, "waiting");
  if (agentFollowUp(row)) return;
  const tokens = livePushTokens(ctx);
  if (tokens.length === 0) return;
  const computer = device?.label?.trim() || "your computer";
  const body = `"${row.description}" is due, but ${computer} is off or asleep. It runs as soon as ${computer} is back.`;
  await sendPushMessages(
    ctx,
    tokens,
    tokens.map((token) => ({
      to: token.token,
      title: "Waiting for your computer",
      body,
      data: {
        kind: SCHEDULE_WAITING_PUSH_KIND,
        scheduleId: row.schedule_id,
        ...(row.conversation_id ? { conversationId: row.conversation_id } : {}),
      },
      sound: "default",
    })),
  ).catch(() => false);
};

const SCHEDULE_WAITING_PUSH_KIND = "schedule-waiting";

/** Arms any active or firing schedule that has lost its fire job (a dropped job, an older worker's write). */
const reconcileFireJobs = (ctx: OwnerContext, force = false): void => {
  if (!force) {
    const last = ctx.db.memory?.get(MEM_RECONCILED_AT);
    if (typeof last === "number" && ctx.now >= last && ctx.now - last < RECONCILE_INTERVAL_MS) return;
  }
  ctx.db.memory?.set(MEM_RECONCILED_AT, ctx.now);
  // Split OR into two indexed queries (schedules_status_next + schedules_firing) to avoid full-table scans.
  const activeOrphans = ctx.db.all<ArmRow>(
    `SELECT s.schedule_id, s.status, s.run_state, s.active_fire_id, s.fire_started_at, s.next_run_at, s.trigger_json
       FROM schedules s
      WHERE s.status = 'active'
        AND NOT (s.trigger_json IS NOT NULL AND s.run_state = 'armed' AND s.next_run_at >= ${EVENT_IDLE_AT_MS})
        AND NOT EXISTS (SELECT 1 FROM owner_jobs j WHERE j.id = 'schedule:' || s.schedule_id)`,
  );
  const firingOrphans = ctx.db.all<ArmRow>(
    `SELECT s.schedule_id, s.status, s.run_state, s.active_fire_id, s.fire_started_at, s.next_run_at, s.trigger_json
       FROM schedules s
      WHERE s.run_state = 'firing' AND s.active_fire_id IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM owner_jobs j WHERE j.id = 'schedule:' || s.schedule_id)`,
  );
  const seen = new Set<string>();
  for (const row of [...activeOrphans, ...firingOrphans]) {
    if (seen.has(row.schedule_id)) continue;
    seen.add(row.schedule_id);
    log("error", "schedule_job_missing", { scheduleId: row.schedule_id });
    arm(ctx, row.schedule_id, row);
  }
};

const computerBack = (ctx: OwnerContext, raw: unknown): { woke: number } => {
  reconcileFireJobs(ctx);
  const { deviceId } = object({ deviceId: string({ max: 256 }) })(raw);
  const rows = ctx.db.all<ArmRow & { target_device_id: string | null }>(
    `SELECT schedule_id, status, run_state, active_fire_id, fire_started_at, next_run_at, trigger_json, target_device_id
       FROM schedules
      WHERE status = 'active' AND waiting_since IS NOT NULL
        AND run_state = 'armed' AND active_fire_id IS NULL`,
  );
  let woke = 0;
  let armedNow = false;
  for (const row of rows) {
    if (row.target_device_id !== null && row.target_device_id !== deviceId) continue;
    woke += 1;
    if (row.next_run_at <= ctx.now) continue;
    ctx.db.run("UPDATE schedules SET next_run_at = ?, updated_at = ? WHERE schedule_id = ?", ctx.now, ctx.now, row.schedule_id);
    arm(ctx, row.schedule_id, { ...row, next_run_at: ctx.now });
    armedNow = true;
  }
  if (armedNow) ctx.jobs.soon();
  return { woke };
};

const lateNote = (dueAt: number, now: number): string =>
  now - dueAt > REMINDER_LATE_MS
    ? `\n\n(This was due at ${new Date(dueAt).toISOString()} and runs now instead, once, in place of any runs it missed.)`
    : "";

const spendRun = (ctx: OwnerContext, scheduleId: string, fireId: string): boolean => {
  const budget = dailyFires(ctx);
  try {
    enforceOwnerRateLimit(
      ctx.db,
      ctx.now,
      SCHEDULE_FIRE_JOB,
      { count: budget.count, windowMs: DAY_MS },
      "Daily scheduled runs are used up.",
    );
    return true;
  } catch (error) {
    if (!(error instanceof RpcError) || error.code !== "RATE_LIMITED") throw error;
    finishFire(ctx, scheduleId, fireId, {
      error: `This run was skipped: today's ${budget.count} scheduled runs on the ${planLabel(budget.plan)} plan are used up.`,
      quiet: true,
    });
    return false;
  }
};

type StartOutcome =
  | { ok: true; tracked: boolean }
  | { ok: false; computerAway: boolean; outcome: { error: string; retry?: { sameFire: boolean } } };

const startRun = async (
  ctx: OwnerContext,
  row: Row,
  fireId: string,
  ownerGeneration: string,
  run: { prompt: string; agent?: { description: string } },
  placement: Placement,
): Promise<StartOutcome> => {
  const scheduleId = row.schedule_id;
  let conversationId = row.conversation_id ?? crypto.randomUUID();
  if (!row.conversation_id) {
    ctx.db.run("UPDATE schedules SET conversation_id = ? WHERE schedule_id = ?", conversationId, scheduleId);
  }
  const ownDeviceId = placement.computerOnly ? placement.device?.deviceId : row.target_device_id;
  const targetDeviceId = run.agent
    ? ownDeviceId
    : await whereStellaRuns(ctx, { conversationId, ownerGeneration, fallback: ownDeviceId ?? undefined, placement });
  const tracked = true;
  recordRun(ctx, row, fireId);
  const start = async (id: string): Promise<ScheduledTurnStarted> =>
    await ctx.host.startScheduledTurn({
      ownerGeneration,
      conversationId: id,
      clientMsgId: `schedule:${fireId}`,
      prompt: run.prompt,
      title: row.description,
      ...(targetDeviceId ? { targetDeviceId } : {}),
      ...(placement.computerOnly
        ? { computerOnly: { ownDevice: placement.ownDevice && targetDeviceId === placement.device?.deviceId } }
        : {}),
      ...(run.agent ? { agent: run.agent } : {}),
    });
  let started: ScheduledTurnStarted;
  try {
    try {
      started = await start(conversationId);
    } catch (error) {
      if (!(error instanceof ScheduledTurnError) || !error.conversationGone || !row.conversation_id) throw error;
      conversationId = crypto.randomUUID();
      started = await start(conversationId);
      const current = readRow(ctx.db, scheduleId);
      if (current && current.active_fire_id === fireId) {
        ctx.db.run("UPDATE schedules SET conversation_id = ? WHERE schedule_id = ?", conversationId, scheduleId);
      }
    }
  } catch (error) {
    runNotHandedOver(ctx, fireId);
    const message = error instanceof Error ? error.message : String(error);
    const definite = error instanceof ScheduledTurnError;
    return {
      ok: false,
      computerAway: definite && error.computerAway,
      outcome: {
        error: message,
        ...(!definite || error.retryable ? { retry: { sameFire: !definite } } : {}),
      },
    };
  }
  if (row.retry_of !== null) {
    ctx.db.run(
      "UPDATE schedules SET retry_of = NULL, retry_attempt = NULL WHERE schedule_id = ? AND retry_of = ?",
      scheduleId,
      row.retry_of,
    );
  }
  runHandedOver(ctx, fireId, started);
  return { ok: true, tracked };
};

const whereStellaRuns = async (
  ctx: OwnerContext,
  args: { conversationId: string; ownerGeneration: string; fallback: string | undefined; placement: Placement },
): Promise<string | undefined> => {
  const target = await ctx.host
    .agentReportTarget({ conversationId: args.conversationId, ownerGeneration: args.ownerGeneration })
    .catch((error: unknown) => {
      log("error", "schedule_brain_lookup_failed", {
        conversationId: args.conversationId,
        message: error instanceof Error ? error.message : String(error),
      });
      return null;
    });
  if (target?.kind === "device") return resolveCurrentDeviceId(ctx.db, target.deviceId);
  if (target?.kind === "cloud" && !args.placement.computerOnly) return undefined;
  return args.fallback;
};

type ThreadSend =
  | { kind: "delivered" }
  | { kind: "retry"; error: string }
  | { kind: "fallback"; note: string; reason: string };

const sendToThread = async (
  ctx: OwnerContext,
  row: Row,
  fireId: string,
  ownerGeneration: string,
  fire: ScheduledThreadFire,
): Promise<ThreadSend> => {
  const threadId = row.target_thread_id!;
  try {
    const result = await deliverScheduledMessage(ctx, {
      scheduleId: row.schedule_id,
      name: row.description,
      fireId,
      ownerGeneration,
      threadId,
      text: scheduledThreadMessage({ scheduleId: row.schedule_id, name: row.description }, fire),
    });
    log("info", "schedule_thread_delivered", {
      scheduleId: row.schedule_id,
      fireId,
      threadId,
      outcome: result.outcome,
    });
    return { kind: "delivered" };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    log("info", "schedule_thread_undelivered", { scheduleId: row.schedule_id, fireId, threadId, message });
    if (error instanceof RpcError && error.retryable) return { kind: "retry", error: message.slice(0, MAX_ERROR_CHARS) };
    if (!(error instanceof RpcError)) return { kind: "retry", error: message.slice(0, MAX_ERROR_CHARS) };
    const reason = error.code === "NOT_FOUND" ? "no longer exists" : `could not take it (${message})`;
    return { kind: "fallback", note: scheduledThreadFallbackNote(threadId, reason), reason };
  }
};

const watchFoundPrompt = (row: Row, found: string): string =>
  [
    `[Watch "${row.description}" found something] (${row.schedule_id})`,
    `What it found: ${found}`,
    "",
    `When it was set up, the user asked: ${row.prompt}`,
    row.once
      ? "It has done its job and stops checking now."
      : isEventRow(row)
        ? "It keeps listening for its next event."
        : "It keeps checking on its schedule.",
    "Handle the finding as they asked: tell them, ask them, or act.",
  ].join("\n");

const watchAgentPrompt = (row: Row, found: string): string =>
  [
    row.prompt,
    "",
    `A watch ("${row.description}") just found what the user was waiting for:`,
    found,
    "",
    "The user approved this when they set the watch up, so go ahead now, then report what you did.",
  ].join("\n");

const watchFailedPrompt = (row: Row, error: string): string =>
  [
    `[Watch "${row.description}" failed] (${row.schedule_id})`,
    error,
    "",
    `It was set up for: ${row.prompt}`,
    watchRepairNote(row, "jobId"),
  ].join("\n");

const watchRepairNote = (row: Row, jobId: string): string =>
  isEventRow(row)
    ? `Its script broke on an event, which it tries again later. Repair it: find out what the event looked like, rewrite the script (it gets { event, state }) and replace it with schedule_update({ jobId: ${jobId}, script }). Tell the user only if it can't be fixed.`
    : `It keeps trying on its schedule. Repair it: find out what changed, rewrite the check script and replace it with schedule_update({ jobId: ${jobId}, script }), which checks it once before saving. Tell the user only if it can't be fixed.`;

/** The computer an "either" watch's check runs on: its own, else the main one, when it is connected. */
const eitherComputer = async (ctx: OwnerContext, row: Row): Promise<DeviceDestination | null> => {
  const computers = await ctx.host.deviceDestinations().catch(() => []);
  const ownId = row.target_device_id ? resolveCurrentDeviceId(ctx.db, row.target_device_id) : null;
  const own = computers.find((candidate) => candidate.deviceId === ownId);
  // Its own computer runs it like the rest of its scheduled work, unless that computer said no to work from
  // elsewhere; any other computer only once it allows that work.
  if (own) return own.online && own.remoteExecution !== "declined" ? own : null;
  const main = [...computers].sort(
    (a, b) =>
      Number(Boolean(b.brainHome)) - Number(Boolean(a.brainHome)) ||
      Number(b.online) - Number(a.online) ||
      (b.lastSeenAt ?? 0) - (a.lastSeenAt ?? 0),
  )[0];
  return main?.online && main.remoteExecutionEnabled ? main : null;
};

/**
 * The computer's own refusals that come before a check starts there: an older Stella that doesn't know the request
 * (bad_request), or one that won't take it (forbidden). Anything else after it was sent may have run.
 */
const NEVER_RAN_ON_COMPUTER = new Set(["bad_request", "forbidden"]);

/**
 * What the computer's answer to a check means: a run, or null when the script never started there (an older
 * Stella, a full request queue, no Bun), so the cloud runs it instead.
 */
const computerCheckRun = (
  answer: Awaited<ReturnType<OwnerContext["host"]["relayDeviceRequest"]>>,
  label: string,
  started: number,
): WatchRun | null => {
  const durationMs = Date.now() - started;
  if (!answer.ok) {
    if (answer.notSent || NEVER_RAN_ON_COMPUTER.has(answer.code)) return null;
    // It may have run there: like a cloud check cut off, it is not run again.
    return { ok: false, error: `The check on ${label} went unanswered (${answer.message}).`, durationMs };
  }
  const body = (answer.value ?? {}) as Partial<ScheduleCheckAnswer> & { found?: unknown; stateJson?: unknown; error?: unknown };
  if (body.ok === true) {
    const stateJson = typeof body.stateJson === "string" ? body.stateJson : null;
    if (stateJson && stateJson.length > WATCH_STATE_MAX_BYTES) {
      return { ok: false, error: `The check's state is larger than ${WATCH_STATE_MAX_BYTES} bytes; keep only what the next check compares against.`, durationMs };
    }
    return { ok: true, found: typeof body.found === "string" ? clipFinding(body.found.trim()) : "", stateJson, durationMs };
  }
  if (body.ok === false && body.notRun === true) return null;
  return {
    ok: false,
    error: typeof body.error === "string" && body.error ? body.error.slice(0, 1_000) : `The check failed on ${label}.`,
    durationMs,
  };
};

/**
 * One check of a watch's script. An "either" watch's check runs on its computer while that is connected and in the
 * cloud while it is not. The cloud keeps its clock, its events and its state either way, so each run is placed
 * once and its state follows it. Only a check that never started on the computer moves to the cloud; one that may
 * have run there and went unanswered fails like a cloud check cut off, and is never run twice.
 */
const checkWatch = async (
  ctx: OwnerContext,
  row: Row,
  input: { script: string; stateJson: string | null; event?: WatchEvent },
): Promise<WatchRun> => {
  const scheduleId = row.schedule_id;
  if (row.runs_on === "either") {
    const device = await eitherComputer(ctx, row);
    if (device) {
      const started = Date.now();
      const request: ScheduleCheckRequest = {
        scheduleId,
        script: input.script,
        stateJson: input.stateJson,
        ...(input.event !== undefined ? { event: input.event } : {}),
      };
      const answer = await ctx.host.relayDeviceRequest({
        deviceId: device.deviceId,
        method: "schedules.check",
        params: request,
      });
      const ran = computerCheckRun(answer, device.label?.trim() || "your computer", started);
      log("info", "watch_check_placed", {
        scheduleId,
        on: ran ? "computer" : "cloud",
        deviceId: device.deviceId,
        ...(ran ? { ok: ran.ok } : { reason: answer.ok ? "not_run" : answer.notSent ? "not_sent" : answer.code }),
      });
      if (ran) return ran;
    } else {
      log("info", "watch_check_placed", { scheduleId, on: "cloud", reason: "computer_away" });
    }
  }
  return await runWatchCheck(ctx.env, {
    ownerId: ctx.ownerId,
    scheduleId,
    script: input.script,
    stateJson: input.stateJson,
    ...(input.event !== undefined ? { event: input.event } : {}),
    bundle: watchBundle(ctx),
  });
};

type Drained = { stop: true } | { stop: false; found: string; failure: string };

const clipFinding = (value: string): string =>
  value.length > FINDING_MAX_CHARS ? `${value.slice(0, FINDING_MAX_CHARS - 1)}…` : value;

/**
 * An event watch's check: every event it holds goes through its script (or, without one, straight on), oldest
 * first, and what they found is one finding. An event is done once its script has answered; one whose script
 * broke stays for a later run, a few times, then is dropped. The finding is saved as it grows, so a run cut off
 * here delivers what it already had.
 */
const drainEvents = async (ctx: OwnerContext, row: Row, fireId: string): Promise<Drained> => {
  const scheduleId = row.schedule_id;
  const parts = row.pending_finding ? [row.pending_finding] : [];
  let stateJson = row.state_json;
  let failure = "";
  // Given to the script by a check the store never heard back from: it may have acted on them, so they aren't
  // given again.
  const cut = ctx.db.all<{ event_id: string }>(
    "SELECT event_id FROM schedule_events WHERE schedule_id = ? AND state = ?",
    scheduleId,
    EVENT_RUNNING,
  );
  if (cut.length > 0) {
    ctx.db.run(
      "UPDATE schedule_events SET state = 'done', payload_json = NULL WHERE schedule_id = ? AND state = ?",
      scheduleId,
      EVENT_RUNNING,
    );
    failure = `The check of ${cut.length === 1 ? "an event" : `${cut.length} events`} was cut off before it answered; ${cut.length === 1 ? "it isn't" : "they aren't"} checked again, since the script may already have acted on ${cut.length === 1 ? "it" : "them"}.`;
  }
  const events = ctx.db.all<{ event_id: string; payload_json: string | null; attempts: number }>(
    `SELECT event_id, payload_json, attempts FROM schedule_events
      WHERE schedule_id = ? AND state = 'pending' ORDER BY received_at, rowid LIMIT ?`,
    scheduleId,
    EVENTS_PER_FIRE,
  );
  const done = (eventId: string): void => {
    ctx.db.run(
      "UPDATE schedule_events SET state = 'done', payload_json = NULL WHERE schedule_id = ? AND event_id = ?",
      scheduleId,
      eventId,
    );
  };
  if (!row.script) {
    // Scriptless event watch: process the entire batch synchronously and persist in one batched UPDATE each.
    const doneIds: string[] = [];
    let renderedAny = false;
    for (const entry of events) {
      let event: (WatchEvent & { truncated?: true }) | null = null;
      try {
        event = entry.payload_json ? (JSON.parse(entry.payload_json) as WatchEvent) : null;
      } catch {
        event = null;
      }
      doneIds.push(entry.event_id);
      if (!event) continue;
      renderedAny = true;
      const part = renderEvent(event);
      if (part) parts.push(part);
    }
    if (doneIds.length > 0) {
      // sql-binds: at most EVENTS_PER_FIRE (20) events, plus 1
      ctx.db.run(
        `UPDATE schedule_events SET state = 'done', payload_json = NULL
          WHERE schedule_id = ? AND event_id IN (${doneIds.map(() => "?").join(", ")})`,
        scheduleId,
        ...doneIds,
      );
    }
    const found = clipFinding(parts.join("\n\n"));
    if (renderedAny) {
      if (found) {
        ctx.db.run(
          "UPDATE schedules SET last_check_at = ?, pending_finding = ?, last_finding = ? WHERE schedule_id = ?",
          ctx.now,
          found,
          found,
          scheduleId,
        );
      } else {
        ctx.db.run("UPDATE schedules SET last_check_at = ? WHERE schedule_id = ?", ctx.now, scheduleId);
      }
    }
    return { stop: false, found, failure };
  }
  for (const entry of events) {
    let event: (WatchEvent & { truncated?: true }) | null = null;
    try {
      event = entry.payload_json ? (JSON.parse(entry.payload_json) as WatchEvent) : null;
    } catch {
      event = null;
    }
    if (!event) {
      done(entry.event_id);
      continue;
    }
    // Stored before the script sees the event: whatever happens next, it is given to the script at most once.
    // A fire taken over after its lease may still be checking: an event it already took is left to it.
    const claimed = ctx.db.one<{ state: string }>(
      "SELECT state FROM schedule_events WHERE schedule_id = ? AND event_id = ?",
      scheduleId,
      entry.event_id,
    );
    if (claimed?.state !== "pending") continue;
    ctx.db.run(
      "UPDATE schedule_events SET state = ?, attempts = attempts + 1 WHERE schedule_id = ? AND event_id = ?",
      EVENT_RUNNING,
      scheduleId,
      entry.event_id,
    );
    const run = await checkWatch(ctx, row, { script: row.script, stateJson, event });
    const current = readPostCheckRow(ctx.db, scheduleId, row.script);
    if (!current) return { stop: true };
    if (current.script_same !== 1) {
      // Its script was replaced meanwhile: this event was handled by the old one, and the events it still holds
      // go through the new one.
      if (run.ok || !run.notRun) done(entry.event_id);
      else ctx.db.run("UPDATE schedule_events SET state = 'pending' WHERE schedule_id = ? AND event_id = ?", scheduleId, entry.event_id);
      if (run.ok && run.found) {
        const found = clipFinding([...parts, run.found].join("\n\n"));
        ctx.db.run("UPDATE schedules SET pending_finding = ?, last_finding = ? WHERE schedule_id = ?", found, found, scheduleId);
      }
      finishFire(ctx, scheduleId, fireId, {});
      return { stop: true };
    }
    if (!run.ok) {
      // Only a check that never reached the script is tried again; one that did may have acted on the event.
      if (run.notRun && entry.attempts + 1 < EVENT_ATTEMPTS_MAX) {
        ctx.db.run("UPDATE schedule_events SET state = 'pending' WHERE schedule_id = ? AND event_id = ?", scheduleId, entry.event_id);
      } else {
        done(entry.event_id);
      }
      ctx.db.run(
        "UPDATE schedules SET last_check_at = ?, failing_since = COALESCE(failing_since, ?) WHERE schedule_id = ?",
        ctx.now,
        ctx.now,
        scheduleId,
      );
      failure = run.error;
      break;
    }
    const prevStateJson = stateJson;
    stateJson = run.stateJson;
    const part = run.found;
    done(entry.event_id);
    if (part) {
      parts.push(part);
      const found = clipFinding(parts.join("\n\n"));
      if (stateJson !== prevStateJson) {
        ctx.db.run(
          "UPDATE schedules SET state_json = ?, last_check_at = ?, failing_since = NULL, repair_sent_at = NULL, pending_finding = ?, last_finding = ? WHERE schedule_id = ?",
          stateJson,
          ctx.now,
          found,
          found,
          scheduleId,
        );
      } else {
        ctx.db.run(
          "UPDATE schedules SET last_check_at = ?, failing_since = NULL, repair_sent_at = NULL, pending_finding = ?, last_finding = ? WHERE schedule_id = ?",
          ctx.now,
          found,
          found,
          scheduleId,
        );
      }
    } else if (stateJson !== prevStateJson) {
      ctx.db.run(
        "UPDATE schedules SET state_json = ?, last_check_at = ?, failing_since = NULL, repair_sent_at = NULL WHERE schedule_id = ?",
        stateJson,
        ctx.now,
        scheduleId,
      );
    } else {
      ctx.db.run(
        "UPDATE schedules SET last_check_at = ?, failing_since = NULL, repair_sent_at = NULL WHERE schedule_id = ?",
        ctx.now,
        scheduleId,
      );
    }
  }
  return { stop: false, found: clipFinding(parts.join("\n\n")), failure };
};

const fireWatch = async (
  ctx: OwnerContext,
  row: Row,
  fireId: string,
  retrying: boolean,
  ownerGeneration: string,
): Promise<void> => {
  const scheduleId = row.schedule_id;
  const trigger = triggerOf(row);
  let found = row.pending_finding ?? "";
  let failure = "";
  if (trigger) {
    const drained = await drainEvents(ctx, row, fireId);
    if (drained.stop) return;
    found = drained.found;
    // A finding goes out now; the event that broke the script is reported by the run that follows it.
    failure = found ? "" : drained.failure;
    // A run tried again after it never started has nothing new to check: it carries the finding it had.
    if (!found && !failure && row.retry_of && row.last_finding) found = row.last_finding;
    if (!found && !failure) {
      finishFire(ctx, scheduleId, fireId, {});
      return;
    }
    if (failure && readRow(ctx.db, scheduleId)?.repair_sent_at != null) {
      finishFire(ctx, scheduleId, fireId, { error: failure, quiet: true });
      return;
    }
    if (found && !retrying && !row.retry_of) {
      const wait = rateWait(ctx, eventWakeScope(scheduleId), EVENT_WAKES_PER_HOUR);
      if (wait > 0) {
        // Its wakes for this hour are used up. The finding is kept, and events that arrive meanwhile join it.
        finishFire(ctx, scheduleId, fireId, { nextAt: ctx.now + wait });
        return;
      }
    }
  } else if (!found) {
    if (!row.script) {
      finishFire(ctx, scheduleId, fireId, { error: "This watch has no check script.", pause: true });
      return;
    }
    const run = await checkWatch(ctx, row, { script: row.script, stateJson: row.state_json });
    const current = readPostCheckRow(ctx.db, scheduleId, row.script);
    if (!current) return;
    if (current.script_same !== 1) {
      finishFire(ctx, scheduleId, fireId, {}, postCheckAsRow(current, null, row.state_json));
      return;
    }
    if (run.ok) {
      const stateChanged = run.stateJson !== row.state_json;
      if (!run.found) {
        // Quiet check (the common case): merge watch metadata into finishFire's single settle UPDATE.
        finishFire(
          ctx,
          scheduleId,
          fireId,
          {
            watchFields: {
              ...(stateChanged ? { state_json: run.stateJson } : {}),
              last_check_at: ctx.now,
              failing_since: null,
              repair_sent_at: null,
              pending_finding: null,
            },
          },
          postCheckAsRow(current, row.script, row.state_json),
        );
        return;
      }
      if (stateChanged) {
        ctx.db.run(
          `UPDATE schedules SET state_json = ?, last_check_at = ?, failing_since = NULL, repair_sent_at = NULL,
                  pending_finding = ?, last_finding = ? WHERE schedule_id = ?`,
          run.stateJson,
          ctx.now,
          run.found,
          run.found,
          scheduleId,
        );
      } else {
        ctx.db.run(
          `UPDATE schedules SET last_check_at = ?, failing_since = NULL, repair_sent_at = NULL,
                  pending_finding = ?, last_finding = ? WHERE schedule_id = ?`,
          ctx.now,
          run.found,
          run.found,
          scheduleId,
        );
      }
      found = run.found;
    } else {
      if (current.repair_sent_at !== null) {
        finishFire(
          ctx,
          scheduleId,
          fireId,
          {
            error: run.error,
            quiet: true,
            watchFields: {
              last_check_at: ctx.now,
              ...(current.failing_since === null ? { failing_since: ctx.now } : {}),
            },
          },
          postCheckAsRow(current, row.script, row.state_json),
        );
        return;
      }
      ctx.db.run(
        "UPDATE schedules SET last_check_at = ?, failing_since = COALESCE(failing_since, ?) WHERE schedule_id = ?",
        ctx.now,
        ctx.now,
        scheduleId,
      );
      failure = run.error;
    }
  }
  // What an event carries was written by its sender: a model gets it marked as data.
  const shown = trigger && found ? outsideData(EVENT_SOURCE_WORDS[trigger.source], found) : found;
  let spent = retrying;
  let fallback = "";
  if (row.target_thread_id) {
    if (!spent && !spendRun(ctx, scheduleId, fireId)) return;
    spent = true;
    const sent = await sendToThread(
      ctx,
      row,
      fireId,
      ownerGeneration,
      found
        ? { kind: "finding", found: shown, instructions: row.prompt, once: row.once === 1, ...(trigger ? { listening: true } : {}) }
        : {
            kind: "failure",
            error: failure,
            instructions: row.prompt,
            repair: watchRepairNote(row, `"${scheduleId}"`),
          },
    );
    if (sent.kind === "retry") {
      finishFire(ctx, scheduleId, fireId, { error: sent.error, retry: { sameFire: true } });
      return;
    }
    if (sent.kind === "fallback") {
      if (agentFollowUp(row)) {
        ctx.db.run("UPDATE schedules SET pending_finding = NULL WHERE schedule_id = ?", scheduleId);
        finishFire(ctx, scheduleId, fireId, { error: undeliveredFollowUp(row, sent.reason), pause: true });
        return;
      }
      fallback = `${sent.note}\n\n`;
    }
  }
  let tracked = false;
  if (!row.target_thread_id || fallback) {
    const placement = await placementOf(ctx, row);
    if (placement.away) {
      await waitForComputer(ctx, row, fireId, placement.device);
      return;
    }
    if (!spent && !spendRun(ctx, scheduleId, fireId)) return;
    const toAgent = Boolean(found) && toRoute(row.route) === "agent" && !row.target_thread_id;
    const started = await startRun(
      ctx,
      row,
      fireId,
      ownerGeneration,
      found
        ? {
            prompt: `${fallback}${toAgent ? watchAgentPrompt(row, shown) : watchFoundPrompt(row, shown)}`,
            ...(toAgent ? { agent: { description: row.description } } : {}),
          }
        : { prompt: `${fallback}${watchFailedPrompt(row, failure)}` },
      placement,
    );
    if (!started.ok && started.computerAway) {
      await waitForComputer(ctx, row, fireId, placement.device);
      return;
    }
    if (!started.ok) {
      finishFire(ctx, scheduleId, fireId, started.outcome);
      return;
    }
    tracked = started.tracked;
  }
  if (found) {
    ctx.db.run("UPDATE schedules SET pending_finding = NULL WHERE schedule_id = ?", scheduleId);
  } else {
    ctx.db.run(
      "UPDATE schedules SET repair_sent_at = ? WHERE schedule_id = ? AND failing_since IS NOT NULL",
      ctx.now,
      scheduleId,
    );
  }
  finishFire(
    ctx,
    scheduleId,
    fireId,
    failure ? { error: failure, quiet: true } : { last: Boolean(found) && row.once === 1, tracked },
  );
};

const tellStellaArgs = object({
  conversationId: string({ max: 128, pattern: ID_PATTERN }),
  noteId: string({ max: 64, pattern: /^[A-Za-z0-9._:-]{8,64}$/u }),
  text: string({ max: 16_000 }),
});

const tellStella = async (
  ctx: OwnerContext,
  args: ScheduleCalls["schedules.tellStella"]["args"],
): Promise<{ queued: boolean }> => {
  const live = ctx.db.one<{ conversation_id: string }>(
    "SELECT conversation_id FROM conversations WHERE conversation_id = ? AND deleted_at IS NULL",
    args.conversationId,
  );
  if (!live) throw new RpcError("NOT_FOUND", "That conversation is gone.");
  const text = args.text.trim();
  if (!text) bad("A message for Stella needs text.");
  const snapshot = await ctx.host.snapshot();
  queueStellaNote(ctx, {
    noteId: args.noteId,
    conversationId: args.conversationId,
    ownerGeneration: snapshot.ownerGeneration,
    fromThreadId: `schedule:${args.noteId}`.slice(0, 128),
    text,
  });
  return { queued: true };
};

const createArgs = object({
  requestId: string({ max: 128 }),
  kind: optional(literal("reminder", "task", "watch")),
  prompt: string({ max: MAX_PROMPT_CHARS * 2 }),
  schedule: optional(scheduleParser),
  on: optional(eventSourceParser),
  testEvent: optional(json({ maxBytes: 64 * 1024 })),
  description: optional(string({ max: 1_000 })),
  about: optional(string({ max: 1_000 })),
  conversationId: optional(string({ max: 128 })),
  targetDeviceId: optional(string({ max: 256 })),
  route: optional(literal("orchestrator", "agent")),
  targetThreadId: optional(string({ max: 128, pattern: ID_PATTERN })),
  script: optional(string({ max: WATCH_SCRIPT_MAX_CHARS + 1_000 })),
  once: optional(boolean()),
  runsOn: optional(literal("cloud", "either")),
  createdByThreadId: optional(string({ max: 128, pattern: ID_PATTERN })),
});

const updateArgs = object({
  requestId: string({ max: 128 }),
  scheduleId: string({ max: 128, pattern: ID_PATTERN }),
  prompt: optional(string({ max: MAX_PROMPT_CHARS * 2 })),
  schedule: optional(scheduleParser),
  on: optional(eventSourceParser),
  testEvent: optional(json({ maxBytes: 64 * 1024 })),
  description: optional(string({ max: 1_000 })),
  about: optional(string({ max: 1_000 })),
  status: optional(literal("active", "paused")),
  route: optional(literal("orchestrator", "agent")),
  targetThreadId: optional(string({ max: 128, pattern: ID_PATTERN })),
  script: optional(string({ max: WATCH_SCRIPT_MAX_CHARS + 1_000 })),
  once: optional(boolean()),
});

const removeArgs = object({
  requestId: string({ max: 128 }),
  scheduleId: string({ max: 128, pattern: ID_PATTERN }),
});

export const schedulesDomain = {
  name: "schedules",
  migrations: [
    SCHEDULES_MIGRATION,
    SCHEDULES_KINDS_MIGRATION,
    SCHEDULES_WATCHES_MIGRATION,
    SCHEDULES_DUE_MIGRATION,
    SCHEDULES_ZONE_MIGRATION,
    SCHEDULES_ZONE_SOURCE_MIGRATION,
    SCHEDULES_WATCH_REPAIR_MIGRATION,
    SCHEDULES_WAITING_MIGRATION,
    SCHEDULES_RUN_STATE_MIGRATION,
    SCHEDULES_TARGET_THREAD_MIGRATION,
    SCHEDULES_RUNS_MIGRATION,
    SCHEDULES_CLOUD_RUNS_MIGRATION,
    SCHEDULES_REVISION_MIGRATION,
    SCHEDULES_FIRE_CLAIMS_MIGRATION,
    SCHEDULES_REMINDER_ACTIONS_MIGRATION,
    SCHEDULES_EVENTS_MIGRATION,
    SCHEDULES_ABOUT_MIGRATION,
    SCHEDULES_SCRIPT_REV_MIGRATION,
    SCHEDULES_WATCH_WORKERS_MIGRATION,
    SCHEDULES_PERF_INDEXES_MIGRATION,
    SCHEDULES_RUNS_ON_MIGRATION,
  ],
  views: {
    "schedules.list": {
      parse: empty(),
      // Each watch check moves its row: open screens get that row, not all of them again.
      key: "scheduleId",
      read: (ctx) => listRows(ctx),
    },
    "schedules.reminders": {
      parse: empty(),
      read: (ctx) => listFires(ctx.db, ctx.now),
    },
  },
  calls: {
    "schedules.create": {
      scope: "owner",
      parse: createArgs,
      handler: async (ctx: OwnerContext, args: ScheduleCalls["schedules.create"]["args"]) =>
        (await createSchedule(ctx, args)).result,
    },
    "schedules.update": {
      scope: "owner",
      parse: updateArgs,
      handler: async (ctx: OwnerContext, args: ScheduleCalls["schedules.update"]["args"]) =>
        (await updateSchedule(ctx, args)).result,
    },
    "schedules.remove": {
      scope: "owner",
      parse: removeArgs,
      handler: (ctx: OwnerContext, args: ScheduleCalls["schedules.remove"]["args"]) => {
        removeSchedule(ctx, args);
        return null;
      },
    },
    "schedules.get": {
      scope: "owner",
      parse: object({ scheduleId: string({ max: 128, pattern: ID_PATTERN }) }),
      handler: (ctx: OwnerContext, args: ScheduleCalls["schedules.get"]["args"]) => listedRow(ctx, args.scheduleId),
    },
    "schedules.runNow": {
      scope: "owner",
      parse: object({ scheduleId: string({ max: 128, pattern: ID_PATTERN }) }),
      handler: (ctx: OwnerContext, args: ScheduleCalls["schedules.runNow"]["args"]) =>
        runNow(ctx, args.scheduleId),
    },
    "schedules.reminderDone": {
      scope: "owner",
      parse: object({
        fireId: string({ max: 128, pattern: ID_PATTERN }),
        requestId: optional(string({ max: 128, pattern: REQUEST_ID_PATTERN })),
        tappedAt: optional(number({ int: true, min: 0 })),
      }),
      handler: (ctx: OwnerContext, args: ScheduleCalls["schedules.reminderDone"]["args"]) =>
        setReminderState(ctx, args.fireId, { state: "done" }, reminderRequestOf(args)),
    },
    "schedules.reminderSnooze": {
      scope: "owner",
      parse: object({
        fireId: string({ max: 128, pattern: ID_PATTERN }),
        minutes: number({ min: 1, max: REMINDER_MAX_SNOOZE_MINUTES }),
        requestId: optional(string({ max: 128, pattern: REQUEST_ID_PATTERN })),
        tappedAt: optional(number({ int: true, min: 0 })),
      }),
      handler: (ctx: OwnerContext, args: ScheduleCalls["schedules.reminderSnooze"]["args"]) =>
        setReminderState(ctx, args.fireId, { state: "snoozed", minutes: args.minutes }, reminderRequestOf(args)),
    },
    "schedules.reportZone": {
      scope: "owner",
      parse: zoneArgs,
      handler: (ctx: OwnerContext, args: ScheduleCalls["schedules.reportZone"]["args"]) => reportZone(ctx, args),
    },
    "schedules.tellStella": {
      scope: "owner",
      parse: tellStellaArgs,
      handler: async (ctx: OwnerContext, args: ScheduleCalls["schedules.tellStella"]["args"]) =>
        await tellStella(ctx, args),
    },
  },
  internal: {
    "schedules.tool": (ctx: OwnerContext, args: unknown) => scheduleTool(ctx, args),
    "schedules.computerBack": (ctx: OwnerContext, args: unknown) => computerBack(ctx, args),
    "schedules.runSettled": (ctx: OwnerContext, args: unknown) => runSettled(ctx, args),
    "schedules.hookEvent": (ctx: OwnerContext, args: unknown) => hookEvent(ctx, args),
  },
  jobs: {
    [SCHEDULE_FIRE_JOB]: {
      run: fire,
      maxAttempts: 10,
    },
    [REMINDER_RETURN_JOB]: {
      run: reminderReturn,
      maxAttempts: 6,
    },
    [SCHEDULE_NOTICE_JOB]: {
      run: postNotice,
      maxAttempts: 5,
    },
    [SCHEDULE_FAILED_JOB]: {
      run: tellFailed,
      maxAttempts: 8,
    },
    [SCHEDULE_SETTLE_JOB]: {
      run: settleQueued,
      maxAttempts: 8,
    },
    [SCHEDULE_CHECK_RUN_JOB]: {
      run: checkRun,
      maxAttempts: 8,
    },
    [SCHEDULE_HOOK_GONE_JOB]: {
      run: hookGone,
      maxAttempts: 8,
    },
  },
  purge: async (ctx) => {
    // Every webhook URL of this owner stops finding anybody.
    await ctx.env.DB?.prepare("DELETE FROM event_hooks WHERE owner_id = ?").bind(ctx.ownerId).run();
    ctx.db.run("DELETE FROM schedule_events");
    for (const { schedule_id } of ctx.db.all<{ schedule_id: string }>("SELECT schedule_id FROM schedules")) {
      ctx.jobs.cancel(scheduleJobId(schedule_id));
    }
    for (const { fire_id } of ctx.db.all<{ fire_id: string }>(
      "SELECT fire_id FROM reminder_fires WHERE state = 'snoozed'",
    )) {
      ctx.jobs.cancel(reminderReturnJobId(fire_id));
    }
    ctx.db.run("DELETE FROM schedules");
    ctx.db.run("DELETE FROM schedule_runs");
    ctx.db.run("DELETE FROM schedule_receipts");
    ctx.db.run("DELETE FROM reminder_fires");
    ctx.db.run("DELETE FROM reminder_action_receipts");
    ctx.db.run("DELETE FROM reminder_push_deliveries");
    ctx.db.run("DELETE FROM schedule_zone");
    invalidateOpenRuns(ctx.db);
    invalidateMailWatches(ctx.db);
    invalidateOwnerZone(ctx.db);
    ctx.db.memory?.delete(MEM_PRUNE_AT);
    ctx.db.memory?.delete(MEM_RECONCILED_AT);
    watchMembers.delete(ctx.ownerId);
    return { pending: false };
  },
} satisfies OwnerDomain;
