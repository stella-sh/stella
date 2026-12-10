import type { LocalCronSchedule } from "./scheduling.js";
import {
  CLOUD_EVENT_SOURCES,
  COMPUTER_EVENT_SOURCES,
  describeEventSource,
  isEventIdle,
  type ScheduleEventSource,
} from "./schedule-triggers.js";

export type ScheduleTiming = ScheduleTimingWords & { zone?: string };

type ScheduleTimingWords =
  | { kind: "today" | "tomorrow"; time: string }
  | { kind: "weekday"; day: number; time: string }
  | { kind: "date"; atMs: number; time: string }
  | { kind: "daily" | "weekdays" | "weekends"; time: string }
  | { kind: "weekly"; day: number; time: string }
  | { kind: "days"; days: number[]; time: string }
  | { kind: "interval"; unit: "minutes" | "hours" | "days"; count: number }
  | { kind: "hourlyAt"; minute: number }
  | { kind: "repeat"; every: { unit: "minutes" | "hours"; count: number }; from?: string; to?: string; days?: number[] }
  | { kind: "monthly"; days: number[]; time: string }
  | { kind: "yearly"; dates: Array<{ month: number; day: number }>; time: string }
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

export type ScheduleTimingI18n = {
  t: Translate;
  tPlural: TranslatePlural;
  locale: string;
  eventText?: (on: ScheduleEventSource) => string;
  localizeTiming?: (timing: ScheduleTiming) => ScheduleTiming;
};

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

const ordinalDay = (locale: string, day: number): string => {
  if (!/^en\b/i.test(locale)) return String(day);
  try {
    const rule = new Intl.PluralRules(locale, { type: "ordinal" }).select(day);
    const suffix = rule === "one" ? "st" : rule === "two" ? "nd" : rule === "few" ? "rd" : "th";
    return `${day}${suffix}`;
  } catch {
    return String(day);
  }
};

const joinList = (locale: string, items: string[]): string => {
  try {
    return new Intl.ListFormat(locale, { style: "long", type: "conjunction" }).format(items);
  } catch {
    return items.join(", ");
  }
};

const weekdaySpan = (locale: string, days: readonly number[]): string => {
  const set = new Set(days);
  const starts = [0, 1, 2, 3, 4, 5, 6].filter((day) => set.has(day) && !set.has((day + 6) % 7));
  if (starts.length === 1 && set.size >= 3 && set.size < 7) {
    const start = starts[0]!;
    return `${weekdayName(locale, start, "short")}–${weekdayName(locale, (start + set.size - 1) % 7, "short")}`;
  }
  return [0, 1, 2, 3, 4, 5, 6].filter((day) => set.has(day)).map((day) => weekdayName(locale, day, "short")).join(", ");
};

const MONTH_MAX_DAYS = [31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31] as const;

const monthDate = (locale: string, month: number, day: number): string => {
  const fallback = `${["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"][month] ?? ""} ${day}`;
  if (!Number.isInteger(day) || day < 1 || day > (MONTH_MAX_DAYS[month] ?? 0)) return fallback;
  try {
    return new Intl.DateTimeFormat(locale, { month: "long", day: "numeric", timeZone: "UTC" }).format(
      new Date(Date.UTC(2024, month, day, 12)),
    );
  } catch {
    return fallback;
  }
};

const UTC_NAMES = new Set(["UTC", "ETC/UTC", "ETC/UCT", "UCT", "GMT", "ETC/GMT", "ETC/GMT0", "GMT0", "ETC/ZULU", "ZULU", "Z", "ETC/UNIVERSAL", "UNIVERSAL"]);

const zoneName = (locale: string, zone: string): string => {
  if (UTC_NAMES.has(zone.toUpperCase())) return "UTC";
  try {
    const name = new Intl.DateTimeFormat(locale, { timeZone: zone, timeZoneName: "longGeneric" })
      .formatToParts(new Date())
      .find((part) => part.type === "timeZoneName")?.value;
    if (name) return name;
  } catch {}
  return zone.split("/").pop()?.replace(/_/g, " ") || zone;
};

const KEY = "schedule.notice.when";

const intervalKey = (unit: "minutes" | "hours" | "days"): string =>
  `${KEY}.${unit === "minutes" ? "everyMinutes" : unit === "hours" ? "everyHours" : "everyDays"}`;
export const scheduleTimingText = (timing: ScheduleTiming, i18n: ScheduleTimingI18n): string => {
  const shown = i18n.localizeTiming ? i18n.localizeTiming(timing) : timing;
  const words = timingWords(shown, i18n);
  return shown.zone ? i18n.t(`${KEY}.inZone`, { when: words, zone: zoneName(i18n.locale, shown.zone) }) : words;
};

const timingWords = (timing: ScheduleTiming, i18n: ScheduleTimingI18n): string => {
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
      return t(`${KEY}.onDays`, { days: weekdaySpan(locale, timing.days), time: timing.time });
    case "interval":
      return tPlural(intervalKey(timing.unit), timing.count);
    case "hourlyAt":
      return t(`${KEY}.everyHourAt`, { minute: String(timing.minute).padStart(2, "0") });
    case "repeat": {
      const every = tPlural(intervalKey(timing.every.unit), timing.every.count);
      const days = timing.days && timing.days.length > 0 && timing.days.length < 7 ? weekdaySpan(locale, timing.days) : null;
      if (timing.from && timing.to) {
        return days
          ? t(`${KEY}.betweenOnDays`, { every, from: timing.from, to: timing.to, days })
          : t(`${KEY}.between`, { every, from: timing.from, to: timing.to });
      }
      return days ? t(`${KEY}.everyOnDays`, { every, days }) : every;
    }
    case "monthly":
      return t(`${KEY}.monthly`, {
        days: joinList(locale, timing.days.map((day) => ordinalDay(locale, day))),
        time: timing.time,
      });
    case "yearly":
      return t(`${KEY}.yearly`, {
        dates: joinList(locale, timing.dates.map(({ month, day }) => monthDate(locale, month, day))),
        time: timing.time,
      });
    case "raw":
      return timing.text;
    case "event":
      return i18n.eventText ? i18n.eventText(timing.on) : describeEventSource(timing.on);
  }
};
