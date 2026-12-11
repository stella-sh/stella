// The host's time zone, handed to each view run (`ViewInput.zone`). A view VM finds the device's zone
// itself through `TZ` or `/etc/localtime`, which a phone app can't read (the iOS and Android sandboxes
// hide it; a simulator reads its Mac's, so it never showed there): its locale date formatting then
// had no zone, and the run's thread stopped at the first `toLocaleDateString`. The views' Intl layer
// (runtime/intl.js) passes this zone to every date it formats: the IANA name when the VM can read
// the zone's file, else a POSIX rule it can always parse, built here from the host's own clock.

/** A time zone as a view run takes it. */
export type ViewZone = {
  /** The IANA name (`America/Phoenix`), when the host knows it. */
  id?: string;
  /** The same zone as a POSIX `TZ` rule (`MST7`, `<-05>5<-04>,M3.2.0,M11.1.0`), this year's offsets and changes. */
  posix: string;
};

const MINUTE = 60_000;

/** `<-07>` / `<+0530>`: a zone abbreviation POSIX takes for any offset (minutes east of UTC). */
const abbreviation = (east: number): string => {
  const sign = east < 0 ? "-" : "+";
  const abs = Math.abs(east);
  const h = String(Math.floor(abs / 60)).padStart(2, "0");
  const m = abs % 60;
  return `<${sign}${h}${m ? String(m).padStart(2, "0") : ""}>`;
};

/** A POSIX offset: hours west of UTC (`7`, `-5:30`), from JavaScript's `getTimezoneOffset` minutes (also west). */
const westOffset = (west: number): string => {
  const sign = west < 0 ? "-" : "";
  const abs = Math.abs(west);
  const m = abs % 60;
  return `${sign}${Math.floor(abs / 60)}${m ? `:${String(m).padStart(2, "0")}` : ""}`;
};

/** The first instant in (`from`, `to`] whose offset differs from `from`'s (to the minute). */
const changeIn = (from: number, to: number): number => {
  const before = new Date(from).getTimezoneOffset();
  let lo = from;
  let hi = to;
  while (hi - lo > MINUTE) {
    const mid = lo + Math.floor((hi - lo) / 2 / MINUTE) * MINUTE || lo + MINUTE;
    if (new Date(mid).getTimezoneOffset() === before) lo = mid;
    else hi = mid;
  }
  return hi;
};

/** `Mm.w.d/time`: the wall-clock moment a change happens, as POSIX names it (week 5 = the month's last). */
const ruleAt = (instant: number, westBefore: number): string => {
  const local = new Date(instant - westBefore * MINUTE);
  const year = local.getUTCFullYear();
  const month = local.getUTCMonth();
  const date = local.getUTCDate();
  const days = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
  const week = date + 7 > days ? 5 : Math.ceil(date / 7);
  const seconds = local.getUTCHours() * 3600 + local.getUTCMinutes() * 60 + local.getUTCSeconds();
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = seconds % 60;
  const time = `${h}${m || s ? `:${String(m).padStart(2, "0")}` : ""}${s ? `:${String(s).padStart(2, "0")}` : ""}`;
  return `M${month + 1}.${week}.${local.getUTCDay()}${time === "2" ? "" : `/${time}`}`;
};

/** This year's zone on the host's clock as a POSIX rule: a fixed offset, or standard and daylight time with the two changes. */
export function posixZone(now = Date.now()): string {
  const year = new Date(now).getUTCFullYear();
  const starts: number[] = [];
  for (let m = 0; m <= 12; m++) starts.push(Date.UTC(year, m, 1));
  const changes: Array<{ at: number; before: number; after: number }> = [];
  for (let m = 0; m < 12; m++) {
    const a = new Date(starts[m]!).getTimezoneOffset();
    const b = new Date(starts[m + 1]!).getTimezoneOffset();
    if (a === b) continue;
    const at = changeIn(starts[m]!, starts[m + 1]!);
    changes.push({ at, before: a, after: new Date(at).getTimezoneOffset() });
  }
  const current = new Date(now).getTimezoneOffset();
  if (changes.length !== 2) return `${abbreviation(-current)}${westOffset(current)}`;
  // Standard time is the one further west; daylight time moves the clock ahead of it.
  const std = Math.max(changes[0]!.before, changes[0]!.after);
  const dst = Math.min(changes[0]!.before, changes[0]!.after);
  const start = changes.find((c) => c.after === dst);
  const end = changes.find((c) => c.after === std);
  if (!start || !end || std === dst) return `${abbreviation(-current)}${westOffset(current)}`;
  return `${abbreviation(-std)}${westOffset(std)}${abbreviation(-dst)}${westOffset(dst)},${ruleAt(start.at, std)},${ruleAt(end.at, dst)}`;
}

let cached: { zone: ViewZone | null; until: number } | null = null;

/** The host's zone for a view run (worked out again each hour, so a trip or a clock change reaches the next run). */
export function hostZone(now = Date.now()): ViewZone | null {
  if (cached && now < cached.until) return cached.zone;
  let zone: ViewZone | null = null;
  try {
    let id: string | undefined;
    try {
      const name = new Intl.DateTimeFormat().resolvedOptions().timeZone;
      if (typeof name === "string" && name) id = name;
    } catch {
      id = undefined;
    }
    zone = { ...(id ? { id } : {}), posix: posixZone(now) };
  } catch {
    zone = null;
  }
  cached = { zone, until: now + 60 * MINUTE };
  return zone;
}