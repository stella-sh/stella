// A view's `<DatePicker>`, the same on every platform (desktop and web ui/views/ViewDatePicker.tsx,
// mobile src/views/ViewDatePicker.tsx): values are calendar strings ("2026-11-29", with time
// "2026-11-29T09:30"), so they mean the same day on every device and store as they are. Pure.
import { viewLocale } from "./format";

export type Ymd = { y: number; m: number; d: number };
export type DateValue = { date: Ymd | null; hour: number; minute: number };
export type DateRange = { start: string | null; end: string | null };

const pad = (n: number, w = 2) => String(n).padStart(w, "0");

export const ymdKey = (v: Ymd) => `${pad(v.y, 4)}-${pad(v.m)}-${pad(v.d)}`;
export const daysIn = (y: number, m: number) => new Date(Date.UTC(y, m, 0)).getUTCDate();
export const sameDay = (a: Ymd | null, b: Ymd | null) => !!a && !!b && a.y === b.y && a.m === b.m && a.d === b.d;
export const compareYmd = (a: Ymd, b: Ymd) => a.y - b.y || a.m - b.m || a.d - b.d;

export function todayYmd(): Ymd {
  const now = new Date();
  return { y: now.getFullYear(), m: now.getMonth() + 1, d: now.getDate() };
}

/** "2026-11-29", "2026-11-29T09:30[:00][Z|±hh:mm]", an epoch number, or a Date's JSON: the calendar day (and time) it names, read in local time when it carries a zone. */
export function parseDateValue(value: unknown): DateValue {
  const empty: DateValue = { date: null, hour: 9, minute: 0 };
  if (typeof value === "number" && Number.isFinite(value)) return fromDate(new Date(value));
  if (typeof value !== "string" || !value.trim()) return empty;
  const s = value.trim();
  const m = /^(\d{4})-(\d{1,2})-(\d{1,2})(?:[T ](\d{1,2}):(\d{2})(?::\d{2}(?:\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?)?$/u.exec(s);
  if (m) {
    if (m[6]) return fromDate(new Date(s));
    const date = { y: Number(m[1]), m: Number(m[2]), d: Number(m[3]) };
    if (date.m < 1 || date.m > 12 || date.d < 1 || date.d > daysIn(date.y, date.m)) return empty;
    return { date, hour: m[4] ? Math.min(23, Number(m[4])) : 9, minute: m[5] ? Math.min(59, Number(m[5])) : 0 };
  }
  const t = /^(\d{1,2}):(\d{2})/u.exec(s);
  if (t) return { date: null, hour: Math.min(23, Number(t[1])), minute: Math.min(59, Number(t[2])) };
  const parsed = new Date(s);
  return Number.isNaN(parsed.getTime()) ? empty : fromDate(parsed);
}

function fromDate(d: Date): DateValue {
  if (Number.isNaN(d.getTime())) return { date: null, hour: 9, minute: 0 };
  return { date: { y: d.getFullYear(), m: d.getMonth() + 1, d: d.getDate() }, hour: d.getHours(), minute: d.getMinutes() };
}

export const formatDateValue = (date: Ymd, time: boolean, hour: number, minute: number) => (time ? `${ymdKey(date)}T${pad(hour)}:${pad(minute)}` : ymdKey(date));

/** A range value: `{start, end}` or `[start, end]`. */
export function parseRange(value: unknown): { start: Ymd | null; end: Ymd | null } {
  const [a, b] = Array.isArray(value) ? value : value && typeof value === "object" ? [(value as DateRange).start, (value as DateRange).end] : [value, null];
  return { start: parseDateValue(a).date, end: parseDateValue(b).date };
}

/** The first day of the week in the user's locale: 0 Sunday, 1 Monday, 6 Saturday. */
export function weekStart(locale = viewLocale()): number {
  try {
    const Locale = (Intl as unknown as { Locale?: new (tag: string) => { getWeekInfo?: () => { firstDay: number }; weekInfo?: { firstDay: number }; maximize(): { region?: string } } }).Locale;
    if (Locale) {
      const loc = new Locale(locale);
      const info = loc.getWeekInfo?.() ?? loc.weekInfo;
      if (info && typeof info.firstDay === "number") return info.firstDay % 7;
      const region = loc.maximize().region;
      if (region) return SUNDAY_FIRST.has(region) ? 0 : region === "AE" || region === "EG" || region === "SA" ? 6 : 1;
    }
  } catch {
    // An engine without Intl.Locale: read the tag.
  }
  const region = /[-_]([A-Za-z]{2})(?:[-_]|$)/u.exec(locale)?.[1]?.toUpperCase();
  return region && !SUNDAY_FIRST.has(region) ? 1 : 0;
}

const SUNDAY_FIRST = new Set(["US", "CA", "MX", "BR", "JP", "KR", "TW", "HK", "IL", "IN", "PH", "ZA", "AU", "SA", "PE", "CO", "AR", "VE", "GT", "PR"]);

/** The six weeks a month's grid shows, from the week holding its 1st, each day with whether it's in the month. */
export function monthGrid(y: number, m: number, firstDay: number): { date: Ymd; inMonth: boolean }[] {
  const first = new Date(Date.UTC(y, m - 1, 1)).getUTCDay();
  const lead = (first - firstDay + 7) % 7;
  const out: { date: Ymd; inMonth: boolean }[] = [];
  for (let i = 0; i < 42; i++) {
    const at = new Date(Date.UTC(y, m - 1, 1 - lead + i));
    out.push({ date: { y: at.getUTCFullYear(), m: at.getUTCMonth() + 1, d: at.getUTCDate() }, inMonth: at.getUTCMonth() + 1 === m });
  }
  return out;
}

export const addMonths = (y: number, m: number, by: number) => {
  const i = y * 12 + (m - 1) + by;
  return { y: Math.floor(i / 12), m: (i % 12 + 12) % 12 + 1 };
};

const dtfCache = new Map<string, Intl.DateTimeFormat | null>();
function getDtf(key: string, locale: string, options: Intl.DateTimeFormatOptions): Intl.DateTimeFormat | null {
  let hit = dtfCache.get(key);
  if (hit === undefined) {
    try {
      hit = new Intl.DateTimeFormat(locale, options);
    } catch {
      hit = null;
    }
    if (dtfCache.size > 64) dtfCache.clear();
    dtfCache.set(key, hit);
  }
  return hit;
}

const weekdayCache = new Map<string, string[]>();
const timeLabelCache = new Map<string, string>();
const parsedBoundCache = new Map<string, Ymd | null>();

const ZONE_FREE_ISO = /^\s*\d{4}-\d{1,2}-\d{1,2}(?:[T ]\d{1,2}:\d{2}(?::\d{2}(?:\.\d+)?)?)?\s*$/u;

function parseBoundDate(value: unknown): Ymd | null {
  if (value === null || value === undefined || value === "") return null;
  // Only cache zone-independent calendar strings so zoned bounds (e.g. "...Z") always follow the live timezone.
  if (typeof value === "string" && ZONE_FREE_ISO.test(value)) {
    let hit = parsedBoundCache.get(value);
    if (hit === undefined) {
      hit = parseDateValue(value).date;
      if (parsedBoundCache.size > 128) parsedBoundCache.clear();
      parsedBoundCache.set(value, hit);
    }
    return hit;
  }
  return parseDateValue(value).date;
}

/** Short weekday names in the locale, in grid order ("M", "T", … or "Mo", "Tu", …). */
export function weekdayNames(firstDay: number, locale = viewLocale()): string[] {
  const key = `${locale}|${firstDay}`;
  const cached = weekdayCache.get(key);
  if (cached) return cached;
  const fmt = getDtf(`wd|${locale}`, locale, { weekday: "short", timeZone: "UTC" });
  const out: string[] = [];
  for (let i = 0; i < 7; i++) {
    const day = new Date(Date.UTC(2024, 0, 7 + ((firstDay + i) % 7)));
    let name: string;
    try {
      name = fmt ? fmt.format(day) : day.toLocaleDateString(locale, { weekday: "short", timeZone: "UTC" });
    } catch {
      name = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"][(firstDay + i) % 7]!;
    }
    out.push(name.replace(/\.$/u, "").slice(0, 2));
  }
  if (weekdayCache.size > 32) weekdayCache.clear();
  weekdayCache.set(key, out);
  return out;
}

export function monthTitle(y: number, m: number, locale = viewLocale()): string {
  const fmt = getDtf(`mt|${locale}`, locale, { month: "long", year: "numeric", timeZone: "UTC" });
  try {
    const d = new Date(Date.UTC(y, m - 1, 1));
    return fmt ? fmt.format(d) : d.toLocaleDateString(locale, { month: "long", year: "numeric", timeZone: "UTC" });
  } catch {
    return `${["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"][m - 1]} ${y}`;
  }
}

/** How a chosen day reads in the field: "Sun, 29 Nov 2026", with the time when there is one. */
export function dateLabel(date: Ymd, time: boolean, hour: number, minute: number, locale = viewLocale()): string {
  const at = new Date(Date.UTC(date.y, date.m - 1, date.d, hour, minute));
  const thisYear = date.y === new Date().getFullYear();
  const dayFmt = getDtf(`dl|${thisYear ? 0 : 1}|${locale}`, locale, { weekday: "short", day: "numeric", month: "short", ...(thisYear ? {} : { year: "numeric" }), timeZone: "UTC" });
  try {
    const day = dayFmt ? dayFmt.format(at) : at.toLocaleDateString(locale, { weekday: "short", day: "numeric", month: "short", ...(thisYear ? {} : { year: "numeric" }), timeZone: "UTC" });
    return time ? `${day}, ${timeLabel(hour, minute, locale)}` : day;
  } catch {
    return time ? `${ymdKey(date)} ${pad(hour)}:${pad(minute)}` : ymdKey(date);
  }
}

export function rangeLabel(start: Ymd | null, end: Ymd | null, locale = viewLocale()): string {
  if (!start) return "";
  const fmt = (v: Ymd, withYear: boolean) => {
    const dtf = getDtf(`rl|${withYear ? 1 : 0}|${locale}`, locale, { day: "numeric", month: "short", ...(withYear ? { year: "numeric" } : {}), timeZone: "UTC" });
    try {
      const d = new Date(Date.UTC(v.y, v.m - 1, v.d));
      return dtf ? dtf.format(d) : d.toLocaleDateString(locale, { day: "numeric", month: "short", ...(withYear ? { year: "numeric" } : {}), timeZone: "UTC" });
    } catch {
      return ymdKey(v);
    }
  };
  const thisYear = new Date().getFullYear();
  if (!end) return `${fmt(start, start.y !== thisYear)} –`;
  const withYear = start.y !== end.y || start.y !== thisYear;
  return `${fmt(start, withYear)} – ${fmt(end, withYear || end.y !== thisYear)}`;
}

/** A time of day as the locale writes it ("9:30 AM", "09:30"). */
export function timeLabel(hour: number, minute: number, locale = viewLocale()): string {
  const key = `${locale}|${hour}:${minute}`;
  const cached = timeLabelCache.get(key);
  if (cached !== undefined) return cached;
  const fmt = getDtf(`tl|${locale}`, locale, { hour: "numeric", minute: "2-digit", timeZone: "UTC" });
  let out: string;
  try {
    const d = new Date(Date.UTC(2024, 0, 1, hour, minute));
    out = fmt ? fmt.format(d) : d.toLocaleTimeString(locale, { hour: "numeric", minute: "2-digit", timeZone: "UTC" });
  } catch {
    out = `${pad(hour)}:${pad(minute)}`;
  }
  if (timeLabelCache.size > 512) timeLabelCache.clear();
  timeLabelCache.set(key, out);
  return out;
}

/** Whether a day is outside `min`/`max` (calendar strings or anything `parseDateValue` reads). */
export function dayBlocked(date: Ymd, min: unknown, max: unknown): boolean {
  const lo = parseBoundDate(min);
  const hi = parseBoundDate(max);
  return (!!lo && compareYmd(date, lo) < 0) || (!!hi && compareYmd(date, hi) > 0);
}

/** The times a time picker lists: every `step` minutes of the day. */
export function timeSlots(step: unknown): { hour: number; minute: number }[] {
  const s = typeof step === "number" && step >= 1 && step <= 60 ? Math.round(step) : 15;
  const out: { hour: number; minute: number }[] = [];
  for (let t = 0; t < 24 * 60; t += s) out.push({ hour: Math.floor(t / 60), minute: t % 60 });
  return out;
}

/** The next value for a press on `day`: a day (keeping the time), or the range grown or restarted. */
export function pickDay(day: Ymd, props: Record<string, unknown>, state: { start: Ymd | null; end: Ymd | null; hour: number; minute: number }): { value: unknown; done: boolean } {
  if (props.range) {
    if (!state.start || state.end || compareYmd(day, state.start) < 0) return { value: { start: ymdKey(day), end: null }, done: false };
    return { value: { start: ymdKey(state.start), end: ymdKey(day) }, done: true };
  }
  return { value: formatDateValue(day, Boolean(props.time), state.hour, state.minute), done: !props.time };
}
