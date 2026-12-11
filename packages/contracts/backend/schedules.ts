import type { LocalCronSchedule } from "../scheduling.js";
import type { ReminderActionResult, ReminderFire } from "../reminders.js";
import type { ScheduleZone, ScheduleZoneSource } from "../schedule-zone.js";
import type { CloudEventSource, ScheduleEventSource } from "../schedule-triggers.js";

export type ScheduleStatus = "active" | "paused" | "done";

export type ScheduleKind = "reminder" | "task" | "watch";

export type ScheduleRoute = "orchestrator" | "agent";

export const WATCH_SCRIPT_MAX_CHARS = 64_000;
export const WATCH_STATE_MAX_BYTES = 64_000;
export const WATCH_MIN_INTERVAL_MS = 5 * 60_000;
/** Live schedules one account (or one computer, for schedules kept on it) may have; one-time ones that already ran don't count. */
export const SCHEDULES_MAX = 300;
/** A schedule's one-line description, shown beside its name in schedule_list's index. */
export const SCHEDULE_ABOUT_MAX_CHARS = 200;

/** Where a cloud watch's check runs: always in the cloud, or on its computer while that is connected and in the cloud otherwise. */
export type ScheduleRunsOn = "cloud" | "either";

/** The cloud asks a watch's computer to run one check of an "either" watch (device request `schedules.check`). */
export type ScheduleCheckRequest = {
  scheduleId: string;
  script: string;
  stateJson: string | null;
  /** What set an event watch off. */
  event?: unknown;
};

/** `notRun`: the script never started there, so the cloud runs it instead. */
export type ScheduleCheckAnswer =
  | { ok: true; found: string; stateJson: string | null }
  | { ok: false; error: string; notRun?: true };

export type WatchCheckResult =
  | { ok: true; found: string; durationMs: number }
  | { ok: false; error: string; durationMs: number };

export type ScheduleRow = {
  scheduleId: string;
  kind: ScheduleKind;
  route: ScheduleRoute;
  targetThreadId?: string;
  once?: boolean;
  lastCheckAt?: number;
  lastFinding?: string;
  conversationId?: string;
  targetDeviceId?: string;
  prompt: string;
  /** For an event watch (`on` set) this is a placeholder older apps can read, and `nextRunAt` is not a time to show. */
  schedule: string;
  /** The event source that sets the watch off instead of a clock, without its secrets. */
  on?: ScheduleEventSource;
  zone?: string;
  nextRunAt: number;
  lastRunAt?: number;
  status: ScheduleStatus;
  /** The schedule's name (the column predates names, hence its own name). */
  description: string;
  /** What it is for, in one line, when it was given one. */
  about?: string;
  lastError?: string;
  lastErrorAt?: number;
  computerOnly?: true;
  /** A watch whose check runs on its computer (`targetDeviceId`, else the main one) while that is connected, and in the cloud while it is not. */
  runsOn?: "either";
  waitingSince?: number;
  /** The agent thread that made it, when an agent did rather than Stella. */
  createdByThreadId?: string;
  createdAt: number;
  updatedAt: number;
};

/** An agent's own follow-up (see `isAgentFollowUp`): made by an agent and waking an agent thread. */
export const isAgentFollowUpRow = (row: Pick<ScheduleRow, "kind" | "targetThreadId" | "createdByThreadId">): boolean =>
  row.kind !== "reminder" && Boolean(row.targetThreadId) && Boolean(row.createdByThreadId);

export type ScheduleToolResult = {
  ok: boolean;
  replayed: boolean;
  schedule?: ScheduleRow;
  check?: WatchCheckResult;
  /** A webhook's verification secret Stella made, shown this once. */
  secret?: string;
  removed?: boolean;
  schedules: ScheduleRow[];
};

export type ScheduleCalls = {
  "schedules.create": {
    args: {
      requestId: string;
      kind?: ScheduleKind;
      prompt: string;
      /** A clock. A watch takes `on` instead to run on events. */
      schedule?: LocalCronSchedule;
      on?: CloudEventSource;
      /** With `on` and a script: a sample of what the source delivers (a webhook's body, a mail). The script runs on it once and `check` says what it found; nothing is delivered or kept. */
      testEvent?: unknown;
      /** The name. */
      description?: string;
      /** What it is for, in one line. */
      about?: string;
      conversationId?: string;
      targetDeviceId?: string;
      route?: ScheduleRoute;
      targetThreadId?: string;
      script?: string;
      once?: boolean;
      /** A watch: "either" runs its check on its computer while that is connected and in the cloud while it is not. */
      runsOn?: ScheduleRunsOn;
      createdByThreadId?: string;
    };
    result: ScheduleRow & { check?: WatchCheckResult; secret?: string };
  };
  "schedules.tellStella": {
    args: { conversationId: string; noteId: string; text: string };
    result: { queued: boolean };
  };
  "schedules.update": {
    args: {
      requestId: string;
      scheduleId: string;
      prompt?: string;
      schedule?: LocalCronSchedule;
      /** Replaces an event watch's source settings; a webhook keeps its URL. */
      on?: CloudEventSource;
      /** Tries the watch's script (the new one, or the one it has) on a sample event, as in create. */
      testEvent?: unknown;
      /** The name. */
      description?: string;
      /** What it is for, in one line ("" clears it). */
      about?: string;
      status?: "active" | "paused";
      route?: ScheduleRoute;
      targetThreadId?: string;
      script?: string;
      once?: boolean;
    };
    result: ScheduleRow & { check?: WatchCheckResult; secret?: string };
  };
  "schedules.remove": {
    args: { requestId: string; scheduleId: string };
    result: null;
  };
  "schedules.runNow": { args: { scheduleId: string }; result: null };
  /** One schedule by id, including one that already ran (which `schedules.list` leaves out); null when there is none. */
  "schedules.get": { args: { scheduleId: string }; result: ScheduleRow | null };
  /**
   * With `requestId` (8-128 of `A-Za-z0-9._:-`) the action applies at most once and replays its first result;
   * `tappedAt` (ms) orders it against other actions on the fire and starts a snooze from the tap.
   */
  "schedules.reminderDone": {
    args: { fireId: string; requestId?: string; tappedAt?: number };
    result: ReminderActionResult;
  };
  "schedules.reminderSnooze": {
    args: { fireId: string; minutes: number; requestId?: string; tappedAt?: number };
    result: ReminderActionResult;
  };
  "schedules.reportZone": {
    args: { timeZone: string; source: ScheduleZoneSource };
    result: ScheduleZone;
  };
};

export type ScheduleViews = {
  "schedules.zone": { args: Record<string, never>; result: ScheduleZone };
  "schedules.list": { args: Record<string, never>; result: ScheduleRow[] };
  "schedules.reminders": { args: Record<string, never>; result: ReminderFire[] };
};
