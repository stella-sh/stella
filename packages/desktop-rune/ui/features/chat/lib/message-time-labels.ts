import { serverNow } from "@stella/contracts/server-clock";

export const TIMESTAMP_GAP_MS = 60 * 60_000;

const DAY_MS = 24 * 60 * 60_000;

const startOfDay = (ms: number): number => {
  const date = new Date(ms);
  date.setHours(0, 0, 0, 0);
  return date.getTime();
};

let cachedEnvKey = "";
const timeFormatters = new Map<string, Intl.DateTimeFormat>();
const weekdayFormatters = new Map<string, Intl.DateTimeFormat>();
const sameYearFormatters = new Map<string, Intl.DateTimeFormat>();
const otherYearFormatters = new Map<string, Intl.DateTimeFormat>();
const relativeFormatters = new Map<string, Intl.RelativeTimeFormat>();

const localeKey = (locale?: string): string => {
  const resolved = Intl.DateTimeFormat().resolvedOptions();
  const envKey = `${resolved.locale}\u0000${resolved.timeZone}`;
  if (envKey !== cachedEnvKey) {
    cachedEnvKey = envKey;
    timeFormatters.clear();
    weekdayFormatters.clear();
    sameYearFormatters.clear();
    otherYearFormatters.clear();
    relativeFormatters.clear();
  }
  return locale ?? resolved.locale;
};

const getDateTimeFormatter = (
  cache: Map<string, Intl.DateTimeFormat>,
  locale: string | undefined,
  options: Intl.DateTimeFormatOptions,
): Intl.DateTimeFormat => {
  const key = localeKey(locale);
  let formatter = cache.get(key);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat(locale, options);
    cache.set(key, formatter);
  }
  return formatter;
};

const timeOfDay = (ms: number, locale?: string): string =>
  getDateTimeFormatter(timeFormatters, locale, {
    hour: "numeric",
    minute: "2-digit",
  }).format(ms);

const daysAgo = (ms: number, now: number): number =>
  Math.round((startOfDay(now) - startOfDay(ms)) / DAY_MS);

const capitalize = (value: string): string =>
  value.length > 0 ? value[0]!.toLocaleUpperCase() + value.slice(1) : value;

const relativeDayLabel = (days: number, locale?: string): string => {
  const key = localeKey(locale);
  let formatter = relativeFormatters.get(key);
  if (!formatter) {
    formatter = new Intl.RelativeTimeFormat(locale, { numeric: "auto" });
    relativeFormatters.set(key, formatter);
  }
  return capitalize(formatter.format(-days, "day"));
};

export function formatTimestampHeader(
  ms: number,
  locale?: string,
  now = serverNow(),
): string {
  const days = daysAgo(ms, now);
  const time = timeOfDay(ms, locale);
  if (days <= 0) return `${relativeDayLabel(0, locale)} ${time}`;
  if (days === 1) return `${relativeDayLabel(1, locale)} ${time}`;
  const date = new Date(ms);
  if (days < 7) {
    return `${capitalize(
      getDateTimeFormatter(weekdayFormatters, locale, { weekday: "long" }).format(date),
    )} ${time}`;
  }
  const sameYear = date.getFullYear() === new Date(now).getFullYear();
  return getDateTimeFormatter(
    sameYear ? sameYearFormatters : otherYearFormatters,
    locale,
    {
      month: "short",
      day: "numeric",
      ...(sameYear ? {} : { year: "numeric" }),
      hour: "numeric",
      minute: "2-digit",
    },
  ).format(date);
}

export function timestampHeaders(
  entries: readonly { id: string; timestampMs?: number }[],
): Map<string, number> {
  const headers = new Map<string, number>();
  let previous: number | null = null;
  for (const entry of entries) {
    const at = entry.timestampMs;
    if (typeof at !== "number" || !Number.isFinite(at)) continue;
    if (previous === null || at - previous >= TIMESTAMP_GAP_MS) {
      headers.set(entry.id, at);
    }
    previous = at;
  }
  return headers;
}
