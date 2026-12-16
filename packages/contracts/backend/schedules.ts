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
export const SCHEDULES_MAX = 300;
export const SCHEDULE_ABOUT_MAX_CHARS = 200;

export type ScheduleRunsOn = "cloud" | "either";

export type ScheduleCheckRequest = {
  scheduleId: string;
  script: string;
  stateJson: string | null;
  event?: unknown;
};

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
  model?: string;
  once?: boolean;
  lastCheckAt?: number;
  lastFinding?: string;
  conversationId?: string;
  targetDeviceId?: string;
  prompt: string;
  /** For an event watch (`on` set) this is a placeholder older apps can read, and `nextRunAt` is not a time to show. */
  schedule: string;
  on?: ScheduleEventSource;
  zone?: string;
  nextRunAt: number;
  lastRunAt?: number;
  status: ScheduleStatus;
  description: string;
  about?: string;
  lastError?: string;
  lastErrorAt?: number;
  computerOnly?: true;
  runsOn?: "either";
  waitingSince?: number;
  createdByThreadId?: string;
  createdAt: number;
  updatedAt: number;
};

export const isAgentFollowUpRow = (row: Pick<ScheduleRow, "kind" | "targetThreadId" | "createdByThreadId">): boolean =>
  row.kind !== "reminder" && Boolean(row.targetThreadId) && Boolean(row.createdByThreadId);

export type ScheduleToolResult = {
  ok: boolean;
  replayed: boolean;
  schedule?: ScheduleRow;
  check?: WatchCheckResult;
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
      schedule?: LocalCronSchedule;
      on?: CloudEventSource;
      testEvent?: unknown;
      description?: string;
      about?: string;
      conversationId?: string;
      targetDeviceId?: string;
      route?: ScheduleRoute;
      targetThreadId?: string;
      /** The model its agent runs on; on update, "" goes back to the configured one. */
      model?: string;
      script?: string;
      once?: boolean;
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
      on?: CloudEventSource;
      testEvent?: unknown;
      description?: string;
      about?: string;
      status?: "active" | "paused";
      route?: ScheduleRoute;
      targetThreadId?: string;
      /** The model its agent runs on; on update, "" goes back to the configured one. */
      model?: string;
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
  "schedules.get": { args: { scheduleId: string }; result: ScheduleRow | null };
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
  "schedules.list": { args: Record<string, never>; result: ScheduleRow[] };
  "schedules.reminders": { args: Record<string, never>; result: ReminderFire[] };
};
