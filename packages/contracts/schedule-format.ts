import type { LocalCronSchedule } from "./scheduling.js";
import type { ScheduleTiming } from "./schedule-notice.js";
import { isEventIdle, type ScheduleEventSource } from "./schedule-triggers.js";

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

const SHORT_WEEKDAYS = [
  "Sun",
  "Mon",
  "Tue",
  "Wed",
  "Thu",
  "Fri",
  "Sat",
] as const;
const SHORT_MONTHS = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
] as const;

const padTime = (h: number, m: number): string =>
  `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`;

const formatClock12 = (h: number, m: number): string => {
  const period = h >= 12 ? "PM" : "AM";
  const displayHour = h % 12 === 0 ? 12 : h % 12;
  return `${displayHour}:${String(m).padStart(2, "0")} ${period}`;
};

let deviceHourCycle: () => "h12" | "h23" | null = () => null;

const chosenHourCycle = (): "h12" | "h23" | null => {
  try {
    return deviceHourCycle();
  } catch {
    return null;
  }
};

const uses12HourClock = (): boolean => {
  const chosen = chosenHourCycle();
  if (chosen) return chosen === "h12";
  try {
    const options = new Intl.DateTimeFormat(undefined, {
      hour: "numeric",
    }).resolvedOptions();
    if (options.hourCycle) {
      return options.hourCycle === "h11" || options.hourCycle === "h12";
    }
    return options.hour12 !== false;
  } catch {
    return true;
  }
};

const formatClock = (h: number, m: number): string =>
  uses12HourClock() ? formatClock12(h, m) : padTime(h, m);

const isSameCalendarDay = (a: Date, b: Date): boolean =>
  a.getFullYear() === b.getFullYear() &&
  a.getMonth() === b.getMonth() &&
  a.getDate() === b.getDate();

export const formatNextRun = (nextRunAtMs: number, nowMs: number): string => {
  if (!Number.isFinite(nextRunAtMs) || isEventIdle(nextRunAtMs)) return "";
  const delta = nextRunAtMs - nowMs;
  if (delta <= -MINUTE_MS) return "due";
  if (delta < MINUTE_MS) return "now";
  const totalMins = Math.round(delta / MINUTE_MS);
  if (totalMins < 60) return `in ${totalMins}m`;
  if (totalMins < 6 * 60) {
    const hours = Math.floor(totalMins / 60);
    const mins = totalMins % 60;
    return mins > 0 ? `in ${hours}h ${mins}m` : `in ${hours}h`;
  }

  const next = new Date(nextRunAtMs);
  const now = new Date(nowMs);
  if (isSameCalendarDay(next, now)) {
    return formatClock(next.getHours(), next.getMinutes());
  }
  const tomorrow = new Date(now);
  tomorrow.setDate(tomorrow.getDate() + 1);
  if (isSameCalendarDay(next, tomorrow)) {
    return `tomorrow ${formatClock(next.getHours(), next.getMinutes())}`;
  }
  if (delta < 7 * DAY_MS) {
    return `${SHORT_WEEKDAYS[next.getDay()]} ${formatClock(next.getHours(), next.getMinutes())}`;
  }
  return `${SHORT_MONTHS[next.getMonth()]} ${next.getDate()}`;
};

const formatIntervalEvery = (everyMs: number): string => {
  if (everyMs >= DAY_MS && everyMs % DAY_MS === 0) {
    const days = everyMs / DAY_MS;
    return days === 1 ? "Daily" : `Every ${days} days`;
  }
  if (everyMs >= HOUR_MS && everyMs % HOUR_MS === 0) {
    const hours = everyMs / HOUR_MS;
    return hours === 1 ? "Hourly" : `Every ${hours}h`;
  }
  const minutes = Math.max(1, Math.round(everyMs / MINUTE_MS));
  return `Every ${minutes} min`;
};

const isAllOrStar = (value: string): boolean => value === "*" || value === "?";

const parseClockTimeFromCron = (
  minute: string,
  hour: string,
): { h: number; m: number } | null => {
  const h = Number(hour);
  const m = Number(minute);
  if (!Number.isInteger(h) || !Number.isInteger(m)) return null;
  if (h < 0 || h > 23 || m < 0 || m > 59) return null;
  return { h, m };
};

const ALL_DAYS = [0, 1, 2, 3, 4, 5, 6] as const;

const parseWeekdays = (dow: string): Set<number> | null => {
  if (isAllOrStar(dow)) return new Set(ALL_DAYS);
  if (dow.toUpperCase() === "MON-FRI") return new Set([1, 2, 3, 4, 5]);
  const days = new Set<number>();
  for (const part of dow.split(",")) {
    const match = part.match(/^([0-7])(?:-([0-7]))?$/);
    if (!match) return null;
    const start = Number(match[1]);
    const end = match[2] === undefined ? start : Number(match[2]);
    if (end < start) return null;
    for (let day = start; day <= end; day += 1) days.add(day % 7);
  }
  return days.size > 0 ? days : null;
};

const shiftWeekdays = (days: Set<number>, delta: number): Set<number> =>
  delta === 0
    ? days
    : new Set([...days].map((day) => (((day + delta) % 7) + 7) % 7));

const describeWeekdays = (days: Set<number>): string => {
  if (days.size === 7) return "Daily";
  if (days.size === 2 && days.has(0) && days.has(6)) return "Weekends";
  if (days.size === 1) return SHORT_WEEKDAYS[[...days][0]!];
  const starts = ALL_DAYS.filter(
    (day) => days.has(day) && !days.has((day + 6) % 7),
  );
  if (starts.length === 1 && days.size >= 3) {
    const start = starts[0]!;
    const end = (start + days.size - 1) % 7;
    return `${SHORT_WEEKDAYS[start]}–${SHORT_WEEKDAYS[end]}`;
  }
  return ALL_DAYS.filter((day) => days.has(day))
    .map((day) => SHORT_WEEKDAYS[day])
    .join(", ");
};

const UTC_ZONES = new Set(["UTC", "ETC/UTC", "GMT", "ETC/GMT", "Z"]);

type WallClock = { dayIndex: number; h: number; m: number };

const dayIndexOf = (year: number, month: number, day: number): number =>
  Math.floor(Date.UTC(year, month, day) / DAY_MS);

const zoneFormats = new Map<string, Intl.DateTimeFormat>();

const wallClockInZone = (atMs: number, tz: string): WallClock | null => {
  if (!tz || UTC_ZONES.has(tz.toUpperCase())) {
    const date = new Date(atMs);
    return {
      dayIndex: Math.floor(atMs / DAY_MS),
      h: date.getUTCHours(),
      m: date.getUTCMinutes(),
    };
  }
  try {
    let format = zoneFormats.get(tz);
    if (!format) {
      format = new Intl.DateTimeFormat("en-US", {
        timeZone: tz,
        year: "numeric",
        month: "numeric",
        day: "numeric",
        hour: "numeric",
        minute: "numeric",
        hourCycle: "h23",
      });
      if (zoneFormats.size >= 64) zoneFormats.clear();
      zoneFormats.set(tz, format);
    }
    const parts = format.formatToParts(new Date(atMs));
    const part = (type: Intl.DateTimeFormatPartTypes): number =>
      Number(parts.find((entry) => entry.type === type)?.value);
    const year = part("year");
    const month = part("month");
    const day = part("day");
    const h = part("hour") % 24;
    const m = part("minute");
    if (![year, month, day, h, m].every(Number.isFinite)) return null;
    return { dayIndex: dayIndexOf(year, month - 1, day), h, m };
  } catch {
    return null;
  }
};

const localWallClock = (atMs: number): WallClock => {
  const date = new Date(atMs);
  return {
    dayIndex: dayIndexOf(date.getFullYear(), date.getMonth(), date.getDate()),
    h: date.getHours(),
    m: date.getMinutes(),
  };
};

const toLocalClock = (
  time: { h: number; m: number },
  tz: string | undefined,
  nextRunAtMs: number | undefined,
): { h: number; m: number; dayDelta: number } => {
  if (nextRunAtMs === undefined || !Number.isFinite(nextRunAtMs)) {
    return { ...time, dayDelta: 0 };
  }
  const zone = wallClockInZone(nextRunAtMs, tz?.trim() ?? "");
  if (!zone || zone.h !== time.h || zone.m !== time.m) {
    return { ...time, dayDelta: 0 };
  }
  const local = localWallClock(nextRunAtMs);
  return { h: local.h, m: local.m, dayDelta: local.dayIndex - zone.dayIndex };
};

const summarizeCron = (
  expr: string,
  tz: string | undefined,
  nextRunAtMs: number | undefined,
): string => {
  const parts = expr.trim().split(/\s+/);
  const fields = parts.length === 6 ? parts.slice(1) : parts;
  if (fields.length !== 5) return expr;
  const [minute, hour, dom, mon, dow] = fields;
  const time = parseClockTimeFromCron(minute, hour);
  if (!time || !isAllOrStar(dom) || !isAllOrStar(mon)) return expr;
  const days = parseWeekdays(dow);
  if (!days) return expr;
  const local = toLocalClock(time, tz, nextRunAtMs);
  const clock = formatClock(local.h, local.m);
  return `${describeWeekdays(shiftWeekdays(days, local.dayDelta))} ${clock}`;
};

export const summarizeSchedule = (
  schedule: LocalCronSchedule | null | undefined,
  intervalMs?: number,
  nextRunAtMs?: number,
  zone?: string,
): string => {
  if (!schedule) {
    if (typeof intervalMs === "number" && intervalMs > 0) {
      return formatIntervalEvery(intervalMs);
    }
    return "";
  }
  if (schedule.kind === "every") return formatIntervalEvery(schedule.everyMs);
  if (schedule.kind === "at") {
    if (isEventIdle(schedule.atMs)) return "";
    const date = new Date(schedule.atMs);
    return `Once at ${SHORT_MONTHS[date.getMonth()]} ${date.getDate()}, ${formatClock(date.getHours(), date.getMinutes())}`;
  }
  return summarizeCron(schedule.expr, schedule.tz || zone, nextRunAtMs);
};

const startOfLocalDay = (ms: number): number => {
  const date = new Date(ms);
  return new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
};

const timingOfOnce = (atMs: number, nowMs: number): ScheduleTiming => {
  const at = new Date(atMs);
  const time = formatClock(at.getHours(), at.getMinutes());
  const days = Math.round((startOfLocalDay(atMs) - startOfLocalDay(nowMs)) / DAY_MS);
  if (days === 0) return { kind: "today", time };
  if (days === 1) return { kind: "tomorrow", time };
  if (days > 1 && days < 7) return { kind: "weekday", day: at.getDay(), time };
  return { kind: "date", atMs, time };
};

const timingOfInterval = (everyMs: number): ScheduleTiming => {
  if (everyMs >= DAY_MS && everyMs % DAY_MS === 0) {
    return { kind: "interval", unit: "days", count: everyMs / DAY_MS };
  }
  if (everyMs >= HOUR_MS && everyMs % HOUR_MS === 0) {
    return { kind: "interval", unit: "hours", count: everyMs / HOUR_MS };
  }
  return { kind: "interval", unit: "minutes", count: Math.max(1, Math.round(everyMs / MINUTE_MS)) };
};

type Clock = { h: number; m: number };

const MONTH_NAMES = ["JAN", "FEB", "MAR", "APR", "MAY", "JUN", "JUL", "AUG", "SEP", "OCT", "NOV", "DEC"];
const DAY_NAMES = ["SUN", "MON", "TUE", "WED", "THU", "FRI", "SAT"];

const expandCronField = (
  field: string,
  min: number,
  max: number,
  names?: readonly string[],
  nameBase = 0,
): number[] | null => {
  const value = (token: string): number | null => {
    const upper = token.toUpperCase();
    const named = names ? names.indexOf(upper) : -1;
    if (named >= 0) return named + nameBase;
    if (!/^\d+$/.test(token)) return null;
    const n = Number(token);
    return n >= min && n <= max ? n : null;
  };
  const out = new Set<number>();
  for (const part of field.split(",")) {
    const match = part.match(/^([^/]+)(?:\/(\d+))?$/);
    if (!match) return null;
    const step = match[2] === undefined ? 1 : Number(match[2]);
    if (!Number.isInteger(step) || step < 1) return null;
    let start: number | null;
    let end: number | null;
    if (match[1] === "*" || match[1] === "?") {
      start = min;
      end = max;
    } else {
      const [a, b, extra] = match[1]!.split("-");
      if (extra !== undefined) return null;
      start = value(a!);
      end = b === undefined ? (match[2] === undefined ? start : max) : value(b);
    }
    if (start === null || end === null || end < start) return null;
    for (let n = start; n <= end; n += step) out.add(n);
  }
  return out.size > 0 ? [...out].sort((x, y) => x - y) : null;
};

const evenStep = (field: string, span: number): number | null => {
  if (isAllOrStar(field)) return 1;
  const match = field.match(/^\*\/(\d+)$/);
  if (match) {
    const step = Number(match[1]);
    return step >= 1 && step < span && span % step === 0 ? step : null;
  }
  if (!/^\d+(?:,\d+)+$/.test(field)) return null;
  const values = field.split(",").map(Number);
  const step = span / values.length;
  return Number.isInteger(step) && values.every((value, index) => value === index * step) ? step : null;
};

const MAX_LISTED_TIMES = 4;
const MAX_LISTED_DATES = 4;

const mod = (value: number, by: number): number => ((value % by) + by) % by;

const zoneOffsetMinutes = (zone: string, atMs: number): number | null => {
  const wall = wallClockInZone(atMs, zone);
  if (!wall) return null;
  return wall.dayIndex * 1440 + wall.h * 60 + wall.m - Math.floor(atMs / MINUTE_MS);
};

const viewerOffsetMinutes = (atMs: number): number => -new Date(atMs).getTimezoneOffset();

const viewerZoneName = (): string => {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone ?? "";
  } catch {
    return "";
  }
};

const SHIFT_HORIZON_DAYS = 400;
type ZoneShifts = {
  shifts: number[];
  steady: boolean;
};

const shiftCache = new Map<string, ZoneShifts | null>();
const SHIFT_CACHE_MAX = 64;

const offsetChangeAt = (beforeMs: number, afterMs: number, offsetOf: (atMs: number) => number | null): number => {
  const changed = offsetOf(afterMs);
  let low = beforeMs;
  let high = afterMs;
  while (high - low > MINUTE_MS) {
    const middle = low + Math.floor((high - low) / 2 / MINUTE_MS) * MINUTE_MS;
    if (offsetOf(middle) === changed) high = middle;
    else low = middle;
  }
  return high;
};

const viewerShifts = (zone: string, fromMs: number): ZoneShifts | null => {
  const start = Math.floor(fromMs / DAY_MS) * DAY_MS;
  const key = `${zone}|${viewerZoneName()}|${viewerOffsetMinutes(start)}|${start}`;
  if (shiftCache.has(key)) return shiftCache.get(key)!;
  const theirs = (atMs: number) => zoneOffsetMinutes(zone, atMs);
  const shifts = new Set<number>();
  let steady = true;
  let readable = true;
  const visit = (atMs: number) => {
    const there = theirs(atMs);
    if (there === null) readable = false;
    else shifts.add(viewerOffsetMinutes(atMs) - there);
  };
  let previous = start;
  let previousTheirs = theirs(previous);
  let previousOurs = viewerOffsetMinutes(previous);
  visit(previous);
  for (let day = 1; day <= SHIFT_HORIZON_DAYS && readable; day += 1) {
    const at = start + day * DAY_MS;
    const there = theirs(at);
    const here = viewerOffsetMinutes(at);
    if (there !== previousTheirs) {
      steady = false;
      const change = offsetChangeAt(previous, at, theirs);
      visit(change - MINUTE_MS);
      visit(change);
    }
    if (here !== previousOurs) {
      const change = offsetChangeAt(previous, at, viewerOffsetMinutes);
      visit(change - MINUTE_MS);
      visit(change);
    }
    visit(at);
    previous = at;
    previousTheirs = there;
    previousOurs = here;
  }
  const result = readable ? { shifts: [...shifts].sort((a, b) => a - b), steady } : null;
  if (shiftCache.size >= SHIFT_CACHE_MAX) shiftCache.clear();
  shiftCache.set(key, result);
  return result;
};

type ShiftedClock = Clock & { dayDelta: number };

const shiftClock = ({ h, m }: Clock, offset: number): ShiftedClock => {
  const total = h * 60 + m + offset;
  const dayDelta = Math.floor(total / 1440);
  const within = total - dayDelta * 1440;
  return { h: Math.floor(within / 60), m: within % 60, dayDelta };
};

const byClock = (a: Clock, b: Clock): number => a.h * 60 + a.m - (b.h * 60 + b.m);

const timeList = (clocks: Clock[]): string => [...clocks].sort(byClock).map(({ h, m }) => formatClock(h, m)).join(", ");

const weekdayTiming = (days: Set<number>, time: string): ScheduleTiming => {
  if (days.size === 7) return { kind: "daily", time };
  if (days.size === 5 && [1, 2, 3, 4, 5].every((day) => days.has(day))) return { kind: "weekdays", time };
  if (days.size === 2 && days.has(0) && days.has(6)) return { kind: "weekends", time };
  if (days.size === 1) return { kind: "weekly", day: [...days][0]!, time };
  return { kind: "days", days: ALL_DAYS.filter((day) => days.has(day)), time };
};

const MONTH_MAX_DAYS = [31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31] as const;
const MONTH_ALWAYS_DAYS = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31] as const;

const shiftYearlyDate = (month: number, day: number, dayDelta: number): { month: number; day: number } | null => {
  if (dayDelta === 0) return { month, day };
  if (day > MONTH_ALWAYS_DAYS[month]!) return null;
  const common = new Date(Date.UTC(2023, month, day + dayDelta));
  const leap = new Date(Date.UTC(2024, month, day + dayDelta));
  if (common.getUTCMonth() !== leap.getUTCMonth() || common.getUTCDate() !== leap.getUTCDate()) return null;
  return { month: common.getUTCMonth(), day: common.getUTCDate() };
};

type CronFields = {
  minute: string;
  hour: string;
  dom: string;
  mon: string;
  anyDom: boolean;
  anyMon: boolean;
  weekdays: Set<number>;
};

const UNREADABLE: ScheduleTiming = { kind: "raw", text: "" };

const describeCronFields = (cron: CronFields, shift: number | null, zone: ZoneShifts): ScheduleTiming | null => {
  const { shifts } = zone;
  const { minute, hour, dom, mon, anyDom, anyMon, weekdays } = cron;
  const allDays = weekdays.size === 7;
  const scopedDays = (dayDelta: number): number[] => ALL_DAYS.filter((day) => shiftWeekdays(weekdays, dayDelta).has(day));

  const minuteStep = evenStep(minute, 60);
  const hourStep = evenStep(hour, 24);
  const fixedMinute = /^\d+$/.test(minute) && Number(minute) <= 59 ? Number(minute) : null;
  if (anyDom && anyMon) {
    if (minuteStep !== null && hourStep === 1) {
      if (allDays) return { kind: "interval", unit: "minutes", count: minuteStep };
      return shift === 0 ? { kind: "repeat", every: { unit: "minutes", count: minuteStep }, days: scopedDays(0) } : null;
    }
    if (fixedMinute !== null && hourStep !== null) {
      if (fixedMinute === 0) {
        if (allDays) return { kind: "interval", unit: "hours", count: hourStep };
        return shift === 0 ? { kind: "repeat", every: { unit: "hours", count: hourStep }, days: scopedDays(0) } : null;
      }
      if (hourStep === 1 && allDays) {
        if (shift !== 0 && !zone.steady) return null;
        const minutes = new Set(shifts.map((offset) => mod(fixedMinute + offset, 60)));
        return minutes.size === 1 ? { kind: "hourlyAt", minute: [...minutes][0]! } : null;
      }
      return UNREADABLE;
    }
    const rangeMatch = hour.match(/^(\d+)-(\d+)(?:\/(\d+))?$/);
    if (rangeMatch && (minuteStep !== null || fixedMinute !== null)) {
      const hours = expandCronField(hour, 0, 23);
      if (!hours || hours.length < 2) return UNREADABLE;
      const step = rangeMatch[3] === undefined ? 1 : Number(rangeMatch[3]);
      if (minuteStep !== null && step !== 1) return UNREADABLE;
      if (shift === null) return null;
      const every = minuteStep !== null
        ? ({ unit: "minutes", count: minuteStep } as const)
        : ({ unit: "hours", count: step } as const);
      const first = shiftClock({ h: hours[0]!, m: fixedMinute ?? 0 }, shift);
      const last = shiftClock({ h: hours[hours.length - 1]!, m: fixedMinute ?? 60 - (minuteStep ?? 1) }, shift);
      if (first.dayDelta !== last.dayDelta && !allDays) return null;
      return {
        kind: "repeat",
        every,
        from: formatClock(first.h, first.m),
        to: formatClock(last.h, last.m),
        ...(allDays ? {} : { days: scopedDays(first.dayDelta) }),
      };
    }
  }

  const minutes = expandCronField(minute, 0, 59);
  const hours = expandCronField(hour, 0, 23);
  if (!minutes || !hours || minutes.length * hours.length > MAX_LISTED_TIMES) return UNREADABLE;
  if (shift === null) return null;
  const clocks = hours.flatMap((h) => minutes.map((m) => shiftClock({ h, m }, shift)));
  const dayDeltas = new Set(clocks.map((clock) => clock.dayDelta));
  const sharedDelta = dayDeltas.size === 1 ? [...dayDeltas][0]! : null;

  if (anyDom && anyMon) {
    if (sharedDelta !== null) return weekdayTiming(shiftWeekdays(weekdays, sharedDelta), timeList(clocks));
    return allDays ? { kind: "daily", time: timeList(clocks) } : null;
  }

  const zoneDates = expandCronField(dom, 1, 31);
  if (!zoneDates || zoneDates.length > MAX_LISTED_DATES) return UNREADABLE;
  if (sharedDelta === null) return null;
  const time = timeList(clocks);
  if (anyMon) {
    if (sharedDelta === 0) return { kind: "monthly", days: zoneDates, time };
    const moved = zoneDates.map((day) => day + sharedDelta);
    if (zoneDates.some((day) => day > 28) || moved.some((day) => day < 1 || day > 28)) return null;
    return { kind: "monthly", days: moved, time };
  }
  const months = expandCronField(mon, 1, 12, MONTH_NAMES, 1);
  if (!months) return UNREADABLE;
  const zonePairs = months.flatMap((month) =>
    zoneDates.filter((day) => day <= MONTH_MAX_DAYS[month - 1]!).map((day) => ({ month: month - 1, day })),
  );
  if (zonePairs.length === 0 || zonePairs.length > MAX_LISTED_DATES) return UNREADABLE;
  const dates: Array<{ month: number; day: number }> = [];
  for (const pair of zonePairs) {
    const moved = shiftYearlyDate(pair.month, pair.day, sharedDelta);
    if (!moved) return null;
    dates.push(moved);
  }
  dates.sort((a, b) => a.month - b.month || a.day - b.day);
  return { kind: "yearly", dates, time };
};

const OWN_ZONE: ZoneShifts = { shifts: [0], steady: true };

const sameAsViewer = (zone: ZoneShifts | null): boolean => zone !== null && zone.shifts.length === 1 && zone.shifts[0] === 0;

const timingOfCron = (
  expr: string,
  tz: string | undefined,
  nextRunAtMs: number | undefined,
  nowMs: number,
): ScheduleTiming => {
  const raw: ScheduleTiming = { kind: "raw", text: expr.trim() };
  const parts = expr.trim().split(/\s+/);
  // A six-field expression leads with seconds; only a whole-minute one reads like a five-field one.
  if (parts.length === 6 && parts[0] !== "0") return withZone(raw, tz, nowMs, nextRunAtMs);
  const fields = parts.length === 6 ? parts.slice(1) : parts;
  if (fields.length !== 5) return withZone(raw, tz, nowMs, nextRunAtMs);
  const [minute, hour, dom, mon, dow] = fields as [string, string, string, string, string];
  const anyDom = isAllOrStar(dom);
  const anyMon = isAllOrStar(mon);
  const anyDow = isAllOrStar(dow);
  // With both a day of the month and a weekday, cron runs on either one: too unusual to put in words.
  if (!anyDom && !anyDow) return withZone(raw, tz, nowMs, nextRunAtMs);
  const weekdays = anyDow ? new Set<number>(ALL_DAYS) : (() => {
    const list = expandCronField(dow, 0, 7, DAY_NAMES);
    return list ? new Set(list.map((day) => day % 7)) : null;
  })();
  if (!weekdays) return withZone(raw, tz, nowMs, nextRunAtMs);
  const cron: CronFields = { minute, hour, dom, mon, anyDom, anyMon, weekdays };
  const ownWords = (): ScheduleTiming => {
    const own = describeCronFields(cron, 0, OWN_ZONE);
    return own && own.kind !== "raw" ? own : raw;
  };

  const zone = tz?.trim();
  const shifts = zone && zone !== viewerZoneName() ? viewerShifts(zone, fromInstant(nowMs, nextRunAtMs)) : OWN_ZONE;
  if (!zone || shifts === null || sameAsViewer(shifts)) return ownWords();
  const converted = describeCronFields(cron, shifts.shifts.length === 1 ? shifts.shifts[0]! : null, shifts);
  if (converted && converted.kind !== "raw") return converted;
  return { ...ownWords(), zone };
};

const fromInstant = (nowMs: number, nextRunAtMs: number | undefined): number =>
  nextRunAtMs !== undefined && Number.isFinite(nextRunAtMs) && !isEventIdle(nextRunAtMs) ? Math.min(nowMs, nextRunAtMs) : nowMs;

const withZone = (timing: ScheduleTiming, tz: string | undefined, nowMs: number, nextRunAtMs: number | undefined): ScheduleTiming => {
  const zone = tz?.trim();
  if (!zone || zone === viewerZoneName()) return timing;
  const shifts = viewerShifts(zone, fromInstant(nowMs, nextRunAtMs));
  return shifts === null || sameAsViewer(shifts) ? timing : { ...timing, zone };
};export const describeScheduleTiming = (
  schedule: LocalCronSchedule,
  options: { nextRunAtMs?: number; zone?: string; nowMs: number },
): ScheduleTiming => {
  if (schedule.kind === "at") return timingOfOnce(schedule.atMs, options.nowMs);
  if (schedule.kind === "every") return timingOfInterval(schedule.everyMs);
  return timingOfCron(schedule.expr, schedule.tz || options.zone, options.nextRunAtMs, options.nowMs);
};

export const describeTriggerTiming = (
  trigger: { schedule?: LocalCronSchedule | null; on?: ScheduleEventSource },
  options: { nextRunAtMs?: number; zone?: string; nowMs: number },
): ScheduleTiming | null => {
  if (trigger.on) return { kind: "event", on: trigger.on };
  return trigger.schedule ? describeScheduleTiming(trigger.schedule, options) : null;
};

const RUN_ERROR_SUMMARY_CHARS = 160;
const RUN_STATUS_LINE = /^(?:exit -?\d+|script timed out after \d+ms)$/;
const RUN_ERROR_LINE = /^(?:[A-Z]\w*(?:Error|Exception)\b|E[A-Z0-9]{2,}:|(?:error|Error|ERROR|fatal|Fatal|FATAL|panic|PANIC)\b)/;
const RUN_NOISE_LINE = [
  /^\d+\s*\|/,
  /^[\s^~]+$/,
  /^at\s/,
  /^Bun v\d/,
  /^Traceback \(most recent call last\)/,
  /^(?:\.\.\.|…)/,
];

const plainRunErrorLines = (raw: string): string[] =>
  raw
    .split(/\r?\n/)
    .filter((line) => line.trim() !== "" && !/^\s/.test(line))
    .map((line) => line.trim())
    .filter((line) => !RUN_NOISE_LINE.some((noise) => noise.test(line)));

export const runErrorCauseLine = (raw: string): string | undefined => {
  const lines = plainRunErrorLines(raw);
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index]!;
    if (!RUN_STATUS_LINE.test(line) && RUN_ERROR_LINE.test(line)) return line;
  }
  return undefined;
};

export const summarizeRunError = (raw: string): string => {
  const plain = plainRunErrorLines(raw);
  const line =
    runErrorCauseLine(raw) ??
    plain.find((candidate) => !RUN_STATUS_LINE.test(candidate)) ??
    plain.find((candidate) => RUN_STATUS_LINE.test(candidate)) ??
    raw.trim().split(/\r?\n/)[0]?.trim() ??
    "";
  const flat = line.replace(/\s+/g, " ");
  return flat.length > RUN_ERROR_SUMMARY_CHARS ? `${flat.slice(0, RUN_ERROR_SUMMARY_CHARS - 1).trimEnd()}…` : flat;
};
