import type { LocalCronSchedule } from "./scheduling.js";
import {
  CLOUD_EVENT_SOURCES,
  COMPUTER_EVENT_SOURCES,
  describeEventSource,
  isEventIdle,
  type ScheduleEventSource,
} from "./schedule-triggers.js";

export type ScheduleTiming =
  | { kind: "today" | "tomorrow"; time: string }
  | { kind: "weekday"; day: number; time: string }
  | { kind: "date"; atMs: number; time: string }
  | { kind: "daily" | "weekdays" | "weekends"; time: string }
  | { kind: "weekly"; day: number; time: string }
  | { kind: "days"; days: number[]; time: string }
  | { kind: "interval"; unit: "minutes" | "hours" | "days"; count: number }
  | { kind: "raw"; text: string }
  | { kind: "event"; on: ScheduleEventSource };

export const SCHEDULE_NOTICE_CARD_TYPE = "schedule-notice";
export const SCHEDULE_NOTICE_MESSAGE_MAX_CHARS = 600;

export type ScheduleNoticeAction = "created" | "updated" | "paused" | "resumed" | "removed" | "waiting";
export type ScheduleNoticeKind = "reminder" | "task" | "watch";

export type ScheduleNoticeCard = {
  type: typeof SCHEDULE_NOTICE_CARD_TYPE;
  action: ScheduleNoticeAction;
  scheduleId: string;
  kind: ScheduleNoticeKind;
  name: string;
  schedule?: LocalCronSchedule;
  /** An event watch's trigger; its card has no `schedule` or `nextRunAt`. */
  on?: ScheduleEventSource;
  zone?: string;
  nextRunAt?: number;
  message?: string;
  threadId?: string;
};

const ACTIONS: readonly ScheduleNoticeAction[] = ["created", "updated", "paused", "resumed", "removed", "waiting"];
const KINDS: readonly ScheduleNoticeKind[] = ["reminder", "task", "watch"];

const nonEmpty = (value: unknown): string | null =>
  typeof value === "string" && value.trim() ? value : null;

const finite = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) ? value : undefined;

const parseSchedule = (value: unknown): LocalCronSchedule | undefined => {
  if (!value || typeof value !== "object") return undefined;
  const raw = value as Record<string, unknown>;
  if (raw.kind === "at") {
    const atMs = finite(raw.atMs);
    return atMs === undefined ? undefined : { kind: "at", atMs };
  }
  if (raw.kind === "every") {
    const everyMs = finite(raw.everyMs);
    const anchorMs = finite(raw.anchorMs);
    return everyMs === undefined || everyMs <= 0
      ? undefined
      : { kind: "every", everyMs, ...(anchorMs !== undefined ? { anchorMs } : {}) };
  }
  if (raw.kind === "cron") {
    const expr = nonEmpty(raw.expr);
    const tz = nonEmpty(raw.tz);
    return expr ? { kind: "cron", expr, ...(tz ? { tz } : {}) } : undefined;
  }
  return undefined;
};

const EVENT_SOURCES: readonly string[] = [...CLOUD_EVENT_SOURCES, ...COMPUTER_EVENT_SOURCES];

const REQUIRED_EVENT_FIELD: Partial<Record<ScheduleEventSource["source"], string>> = {
  command: "command",
  file: "path",
  stream: "url",
  mcp: "server",
};

const parseEventSource = (value: unknown): ScheduleEventSource | undefined => {
  if (!value || typeof value !== "object") return undefined;
  const raw = value as Record<string, unknown>;
  if (typeof raw.source !== "string" || !EVENT_SOURCES.includes(raw.source)) return undefined;
  const required = REQUIRED_EVENT_FIELD[raw.source as ScheduleEventSource["source"]];
  if (required && !nonEmpty(raw[required])) return undefined;
  return raw as ScheduleEventSource;
};

export const parseScheduleNoticeCard = (value: unknown): ScheduleNoticeCard | null => {
  if (!value || typeof value !== "object") return null;
  const raw = value as Record<string, unknown>;
  if (raw.type !== SCHEDULE_NOTICE_CARD_TYPE) return null;
  const action = ACTIONS.find((entry) => entry === raw.action);
  const kind = KINDS.find((entry) => entry === raw.kind);
  const scheduleId = nonEmpty(raw.scheduleId);
  const name = nonEmpty(raw.name);
  if (!action || !kind || !scheduleId || !name) return null;
  const on = kind === "watch" ? parseEventSource(raw.on) : undefined;
  const schedule = on ? undefined : parseSchedule(raw.schedule);
  const zone = nonEmpty(raw.zone);
  const nextRunAt = finite(raw.nextRunAt);
  const shownNextRunAt = nextRunAt !== undefined && !isEventIdle(nextRunAt) ? nextRunAt : undefined;
  const message = nonEmpty(raw.message);
  const threadId = kind === "reminder" ? null : nonEmpty(raw.threadId);
  return {
    type: SCHEDULE_NOTICE_CARD_TYPE,
    action,
    scheduleId,
    kind,
    name,
    ...(schedule ? { schedule } : {}),
    ...(on ? { on } : {}),
    ...(zone ? { zone } : {}),
    ...(shownNextRunAt !== undefined ? { nextRunAt: shownNextRunAt } : {}),
    ...(message ? { message } : {}),
    ...(threadId ? { threadId } : {}),
  };
};

export const scheduleNoticeTitleKey = (card: Pick<ScheduleNoticeCard, "action" | "kind">): string =>
  `${card.action}.${card.kind}`;

type Translate = (key: string, params?: Record<string, string | number>) => string;
type TranslatePlural = (key: string, count: number, params?: Record<string, string | number>) => string;

const SUNDAY_NOON_UTC = Date.UTC(2023, 0, 1, 12);

const weekdayName = (locale: string, day: number, width: "long" | "short"): string => {
  try {
    return new Intl.DateTimeFormat(locale, { weekday: width, timeZone: "UTC" }).format(
      new Date(SUNDAY_NOON_UTC + day * 86_400_000),
    );
  } catch {
    return ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"][day] ?? "";
  }
};

const monthDay = (locale: string, atMs: number): string => {
  try {
    const sameYear = new Date(atMs).getFullYear() === new Date().getFullYear();
    return new Intl.DateTimeFormat(locale, {
      month: "short",
      day: "numeric",
      ...(sameYear ? {} : { year: "numeric" }),
    }).format(new Date(atMs));
  } catch {
    return new Date(atMs).toDateString();
  }
};

const KEY = "schedule.notice.when";

export const scheduleTimingText = (
  timing: ScheduleTiming,
  i18n: { t: Translate; tPlural: TranslatePlural; locale: string },
): string => {
  const { t, tPlural, locale } = i18n;
  switch (timing.kind) {
    case "today":
      return t(`${KEY}.today`, { time: timing.time });
    case "tomorrow":
      return t(`${KEY}.tomorrow`, { time: timing.time });
    case "weekday":
      return t(`${KEY}.onDay`, { day: weekdayName(locale, timing.day, "long"), time: timing.time });
    case "date":
      return t(`${KEY}.onDate`, { date: monthDay(locale, timing.atMs), time: timing.time });
    case "daily":
      return t(`${KEY}.daily`, { time: timing.time });
    case "weekdays":
      return t(`${KEY}.weekdays`, { time: timing.time });
    case "weekends":
      return t(`${KEY}.weekends`, { time: timing.time });
    case "weekly":
      return t(`${KEY}.weekly`, { day: weekdayName(locale, timing.day, "long"), time: timing.time });
    case "days":
      return t(`${KEY}.onDays`, {
        days: timing.days.map((day) => weekdayName(locale, day, "short")).join(", "),
        time: timing.time,
      });
    case "interval":
      return tPlural(
        `${KEY}.${timing.unit === "minutes" ? "everyMinutes" : timing.unit === "hours" ? "everyHours" : "everyDays"}`,
        timing.count,
      );
    case "raw":
      return timing.text;
    case "event":
      return describeEventSource(timing.on);
  }
};
