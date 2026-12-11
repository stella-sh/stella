/**
 * The next run of a cron schedule, strictly after a given instant, under one civil-time policy shared by the
 * cloud and the computer schedulers: a time that a spring-forward gap skips does not run that day, and a time
 * that a fall-back overlap repeats runs once, at its first occurrence.
 *
 * Croner documents that policy, but `nextRun` can return an instant before its reference while the clock is
 * inside the repeated hour, and a gap-shifted instant that its own `match` rejects. Each candidate is checked
 * here, so a schedule always moves forward and gives the same answer from any reference time.
 */
export type CronLike = {
  nextRun(reference?: Date): Date | null;
  match(date: Date): boolean;
};

const MINUTE_MS = 60_000;
const TRANSITION_WINDOW_MS = 3 * 60 * MINUTE_MS;
const MAX_STEPS = 400;

const offsetFormats = new Map<string, Intl.DateTimeFormat>();

/** The zone's offset from UTC at an instant, in ms; the host's own zone when none is named. */
export const zoneOffsetMs = (atMs: number, zone: string | undefined): number => {
  if (!zone) return -new Date(atMs).getTimezoneOffset() * MINUTE_MS;
  let format = offsetFormats.get(zone);
  if (!format) {
    format = new Intl.DateTimeFormat("en-US", { timeZone: zone, timeZoneName: "longOffset" });
    offsetFormats.set(zone, format);
  }
  const name = format.formatToParts(new Date(atMs)).find((part) => part.type === "timeZoneName")?.value ?? "";
  const match = /^GMT([+\-−])(\d{1,2})(?::?(\d{2}))?$/u.exec(name);
  if (!match) return 0;
  const sign = match[1] === "+" ? 1 : -1;
  return sign * (Number(match[2]) * 60 + Number(match[3] ?? 0)) * MINUTE_MS;
};

const inRepeatedHour = (atMs: number, zone: string | undefined): boolean => {
  const before = zoneOffsetMs(atMs - TRANSITION_WINDOW_MS, zone);
  const repeated = before - zoneOffsetMs(atMs, zone);
  return repeated > 0 && zoneOffsetMs(atMs - repeated, zone) - zoneOffsetMs(atMs, zone) === repeated;
};

const shiftedOutOfGap = (cron: CronLike, atMs: number, zone: string | undefined): boolean =>
  zoneOffsetMs(atMs, zone) > zoneOffsetMs(atMs - TRANSITION_WINDOW_MS, zone) && !cron.match(new Date(atMs));

/** The first run strictly after `afterMs`, or null when the expression has none. */
export const nextCronRunAfter = (cron: CronLike, afterMs: number, zone: string | undefined): number | null => {
  let reference = afterMs;
  for (let step = 0; step < MAX_STEPS; step += 1) {
    const next = cron.nextRun(new Date(reference));
    if (!next) return null;
    const at = next.getTime();
    if (at <= afterMs) {
      reference += MINUTE_MS;
      continue;
    }
    if (inRepeatedHour(at, zone) || shiftedOutOfGap(cron, at, zone)) {
      reference = at;
      continue;
    }
    return at;
  }
  return null;
};

export type WallClock = {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
  millisecond: number;
};

/** The wall-clock fields of an instant in a zone (the host's own when none is named). */
export const wallClockOf = (atMs: number, zone: string | undefined): WallClock => {
  const shifted = new Date(atMs + zoneOffsetMs(atMs, zone));
  return {
    year: shifted.getUTCFullYear(),
    month: shifted.getUTCMonth(),
    day: shifted.getUTCDate(),
    hour: shifted.getUTCHours(),
    minute: shifted.getUTCMinutes(),
    second: shifted.getUTCSeconds(),
    millisecond: shifted.getUTCMilliseconds(),
  };
};

const OFFSET_PROBE_MS = 18 * 60 * MINUTE_MS;

/**
 * The instant a wall-clock time names in a zone. A time a fall-back overlap repeats is its first occurrence; a time
 * a spring-forward gap skips does not exist, and resolves to the first instant after the gap.
 */
export const instantOfWallClock = (wall: WallClock, zone: string | undefined): number => {
  const naive = Date.UTC(wall.year, wall.month, wall.day, wall.hour, wall.minute, wall.second, wall.millisecond);
  const offsets = new Set(
    [naive - OFFSET_PROBE_MS, naive, naive + OFFSET_PROBE_MS].map((probe) => zoneOffsetMs(probe, zone)),
  );
  let first: number | null = null;
  for (const offset of offsets) {
    const candidate = naive - offset;
    if (zoneOffsetMs(candidate, zone) === offset && (first === null || candidate < first)) first = candidate;
  }
  if (first !== null) return first;
  const sorted = [...offsets].sort((a, b) => a - b);
  let before = naive - sorted[sorted.length - 1]!;
  let after = naive - sorted[0]!;
  const offsetBefore = zoneOffsetMs(before, zone);
  while (after - before > 1) {
    const middle = before + Math.floor((after - before) / 2);
    if (zoneOffsetMs(middle, zone) === offsetBefore) before = middle;
    else after = middle;
  }
  return after;
};
