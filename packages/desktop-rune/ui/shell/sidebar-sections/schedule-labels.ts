import { splitFastMode } from "@stella/contracts/agent-engine";
import type { ReasoningEffortLevel } from "@stella/contracts/reasoning-effort";
import type { LocalCronPayload } from "@stella/contracts/scheduling";
import { getModelPickerDisplayLabel } from "@/global/settings/lib/model-defaults";
import type { ScheduleTiming } from "@stella/contracts/schedule-notice";
import { isEventIdle, type ScheduleEventSource } from "@stella/contracts/schedule-triggers";

type Translate = (key: string, params?: Record<string, string | number>) => string;
type TranslatePlural = (key: string, count: number, params?: Record<string, string | number>) => string;

const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;
const SHORT_LIMIT = 40;

const short = (value: string): string => (value.length > SHORT_LIMIT ? `${value.slice(0, SHORT_LIMIT - 1)}…` : value);

const sameDay = (a: Date, b: Date): boolean =>
  a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();

export const nextRunText = (
  nextRunAtMs: number,
  nowMs: number,
  i18n: { t: Translate; tPlural: TranslatePlural; locale: string },
): string => {
  const { t, tPlural, locale } = i18n;
  if (!Number.isFinite(nextRunAtMs) || isEventIdle(nextRunAtMs)) return "";
  const delta = nextRunAtMs - nowMs;
  if (delta <= -MINUTE_MS) return t("schedule.nextRun.due");
  if (delta < MINUTE_MS) return t("schedule.nextRun.now");
  const totalMins = Math.round(delta / MINUTE_MS);
  if (totalMins < 60) return tPlural("schedule.nextRun.inMinutes", totalMins);
  if (totalMins < 6 * 60) {
    const hours = Math.floor(totalMins / 60);
    const minutes = totalMins % 60;
    return minutes > 0 ? t("schedule.nextRun.inHoursMinutes", { hours, minutes }) : tPlural("schedule.nextRun.inHours", hours);
  }
  const next = new Date(nextRunAtMs);
  const now = new Date(nowMs);
  const time = new Intl.DateTimeFormat(locale, { hour: "numeric", minute: "2-digit" }).format(next);
  if (sameDay(next, now)) return time;
  const tomorrow = new Date(now);
  tomorrow.setDate(tomorrow.getDate() + 1);
  if (sameDay(next, tomorrow)) return t("schedule.nextRun.tomorrow", { time });
  if (delta < 7 * DAY_MS) {
    return t("schedule.nextRun.onDay", { day: new Intl.DateTimeFormat(locale, { weekday: "short" }).format(next), time });
  }
  return new Intl.DateTimeFormat(locale, { month: "short", day: "numeric" }).format(next);
};

export const eventSourceText = (on: ScheduleEventSource, t: Translate): string => {
  switch (on.source) {
    case "webhook":
      return t("schedule.eventSource.webhook");
    case "gmail": {
      const filters = [
        on.from ? t("schedule.eventSource.mailFrom", { from: short(on.from) }) : "",
        on.subject ? t("schedule.eventSource.mailAbout", { subject: short(on.subject) }) : "",
        on.query ? t("schedule.eventSource.mailMatching", { query: short(on.query) }) : "",
      ].filter(Boolean);
      return filters.length > 0 ? t("schedule.eventSource.mail", { filters: filters.join(" ") }) : t("schedule.eventSource.newMail");
    }
    case "command":
      return t("schedule.eventSource.command", { command: short(on.command) });
    case "file":
      return t("schedule.eventSource.file", { path: short(on.path) });
    case "stream":
      return t("schedule.eventSource.stream", { url: short(on.url) });
    case "mcp":
      return on.event
        ? t("schedule.eventSource.mcpEvent", { event: short(on.event), server: short(on.server) })
        : t("schedule.eventSource.mcp", { server: short(on.server) });
  }
};
const CLOCK = /\b(\d{1,2}):(\d{2})(?:\s?(AM|PM))?/g;

const localClocks = (text: string, locale: string): string => {
  const format = new Intl.DateTimeFormat(locale, { hour: "numeric", minute: "2-digit", timeZone: "UTC" });
  return text.replace(CLOCK, (_, h: string, m: string, period: string | undefined) => {
    const hour = Number(h) % (period ? 12 : 24) + (period === "PM" ? 12 : 0);
    return format.format(Date.UTC(2023, 0, 1, hour, Number(m)));
  });
};

export const localizeTimingClocks = (timing: ScheduleTiming, locale: string): ScheduleTiming => {
  if ("time" in timing) return { ...timing, time: localClocks(timing.time, locale) };
  if (timing.kind === "repeat" && (timing.from || timing.to)) {
    return { ...timing, ...(timing.from ? { from: localClocks(timing.from, locale) } : {}), ...(timing.to ? { to: localClocks(timing.to, locale) } : {}) };
  }
  return timing;
};

/** The model a schedule's agent runs on, when it has one of its own. */
export const scheduleModelText = (payload: LocalCronPayload, t: Translate): string | undefined => {
  if ((payload.kind !== "task" && payload.kind !== "watch") || !payload.model) return undefined;
  if (!payload.threadId && payload.route !== "agent") return undefined;
  const [reference, effort] = splitFastMode(payload.model).reference.split(/:(?=(?:low|medium|high|xhigh|max)$)/u) as [string, ReasoningEffortLevel?];
  const name = /^claude(-code)?$/u.test(reference) ? "Claude Code" : getModelPickerDisplayLabel(reference, new Map()).replace(/^.* · /u, "");
  const label = name.slice(name.indexOf("/") + 1);
  return effort ? `${label} ${t(`settings.reasoningEffort.${effort}`)}` : label;
};
