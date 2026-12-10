const DAY = 24 * 60 * 60_000;

const formatters = new Map<string, Intl.DateTimeFormat>();
const format = (locale: string | undefined, kind: "clock" | "day" | "date", at: number) => {
  const key = `${locale ?? ""}|${kind}`;
  let f = formatters.get(key);
  if (!f) {
    f = new Intl.DateTimeFormat(locale, kind === "clock" ? { hour: "numeric", minute: "2-digit" } : kind === "day" ? { weekday: "short" } : { month: "short", day: "numeric" });
    formatters.set(key, f);
  }
  return f.format(at);
};

/** The time of day in the app's language (pass `useLocale()`). */
export const clockTime = (at: number, locale?: string) => format(locale, "clock", at);

/** A list row's time: the clock today, the weekday this week, else the date. */
export const shortTime = (at: number, locale?: string, now = Date.now()) => {
  const start = new Date(now);
  start.setHours(0, 0, 0, 0);
  if (at >= start.getTime()) return clockTime(at, locale);
  if (at >= start.getTime() - 6 * DAY) return format(locale, "day", at);
  return format(locale, "date", at);
};

export const sameDay = (a: number, b: number) => new Date(a).toDateString() === new Date(b).toDateString();