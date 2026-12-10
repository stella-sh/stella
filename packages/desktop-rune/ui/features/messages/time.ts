const DAY = 24 * 60 * 60_000;

let timeFormatter: Intl.DateTimeFormat | null = null;
let dayFormatter: Intl.DateTimeFormat | null = null;
let dateFormatter: Intl.DateTimeFormat | null = null;

export const clockTime = (at: number) => (timeFormatter ??= new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" })).format(at);

/** A list row's time: the clock today, the weekday this week, else the date. */
export const shortTime = (at: number, now = Date.now()) => {
  const start = new Date(now);
  start.setHours(0, 0, 0, 0);
  if (at >= start.getTime()) return clockTime(at);
  if (at >= start.getTime() - 6 * DAY) return (dayFormatter ??= new Intl.DateTimeFormat(undefined, { weekday: "short" })).format(at);
  return (dateFormatter ??= new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" })).format(at);
};

export const sameDay = (a: number, b: number) => new Date(a).toDateString() === new Date(b).toDateString();