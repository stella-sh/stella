// Where the user last used Stella, across every device: one timestamp and the device it was on, kept
// by the account (`presence.*`). Opening, foregrounding or using Stella on any device (desktop, phone,
// web) moves it. Stella's turns read it as a plain fact: a turn the user didn't start says how long
// they've been away, and coming back after background work was held while they were gone wakes one
// turn with what arrived. Nothing here ever starts a turn by itself while the user is away.

export type PresenceSurface = "desktop" | "phone" | "web";

export const PRESENCE_SURFACES: readonly PresenceSurface[] = ["desktop", "phone", "web"];

export type UserPresence = {
  /** When the user last opened, foregrounded or used Stella anywhere. */
  activeAt: number;
  surface: PresenceSurface;
  /** The device as the user knows it: a computer's name, "iPhone", "web". */
  label: string;
};

export const PRESENCE_LABEL_MAX = 60;

/** Gone this long and the user is away: turns they didn't start say so, and coming back can wake Stella. */
export const PRESENCE_AWAY_MS = 20 * 60_000;

/** While the user keeps using Stella, a device says so at most this often (opening or foregrounding says so at once). */
export const PRESENCE_ACTIVE_EVERY_MS = 2 * 60_000;

/** The thread id the account's return note is filed under: it is from Stella's world, not from a task. */
export const PRESENCE_NOTE_THREAD = "stella-presence";

export type PresenceCalls = {
  /** This device is in use now. */
  "presence.active": {
    args: { surface: PresenceSurface; label: string };
    result: { activeAt: number };
  };
};

export type PresenceViews = {
  "presence.get": { args: Record<string, never>; result: UserPresence | null };
};

/** "35m", "4h 12m", "2d 3h". */
export const formatAwayFor = (ms: number): string => {
  const minutes = Math.max(1, Math.floor(ms / 60_000));
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 48) return `${hours}h ${minutes % 60}m`;
  return `${Math.floor(hours / 24)}d ${hours % 24}h`;
};

/** The fact a turn the user didn't start carries while they are away; undefined while they are around. */
export const presenceAwayLine = (presence: UserPresence | null | undefined, now: number): string | undefined =>
  presence && now - presence.activeAt >= PRESENCE_AWAY_MS
    ? `User last active ${formatAwayFor(now - presence.activeAt)} ago (${presence.label}).`
    : undefined;

export type AwayArrivals = {
  /** Task reports to Stella. */
  reports: number;
  /** Messages from tasks to Stella. */
  messages: number;
  /** Scheduled tasks and watch findings that ran as Stella's own turn. */
  scheduled: number;
  /** Stella's turns while the user was away that they didn't start (one can take in several arrivals). */
  background: number;
  /** Of those turns, how many posted something to the chat. */
  posted: number;
};

export const awayArrivalCount = (arrivals: AwayArrivals): number => arrivals.reports + arrivals.messages + arrivals.scheduled;

/** Stella's turns while the user was away that told them nothing. */
export const awayHeldCount = (arrivals: AwayArrivals): number => Math.max(0, arrivals.background - arrivals.posted);

const counted = (n: number, one: string, many: string): string | undefined => (n > 0 ? `${n} ${n === 1 ? one : many}` : undefined);

const listed = (parts: readonly string[]): string =>
  parts.length <= 1 ? (parts[0] ?? "") : `${parts.slice(0, -1).join(", ")} and ${parts.at(-1)}`;

/** The note that wakes Stella when the user comes back to background work held while they were away. */
export const presenceReturnText = (args: { label: string; awayMs: number; arrivals: AwayArrivals }): string => {
  const held = awayHeldCount(args.arrivals);
  const posted = args.arrivals.background - held;
  const what = listed(
    [
      counted(args.arrivals.reports, "task report", "task reports"),
      counted(args.arrivals.messages, "task message", "task messages"),
      counted(args.arrivals.scheduled, "scheduled run", "scheduled runs"),
    ].filter((part): part is string => part !== undefined),
  );
  const turns = `${held} ${held === 1 ? "turn" : "turns"} held silently, ${posted} posted`;
  return what
    ? `[User returned] User returned on ${args.label} after ${formatAwayFor(args.awayMs)} away; ${what} arrived while away (${turns}).`
    : `[User returned] User returned on ${args.label} after ${formatAwayFor(args.awayMs)} away; you ran ${args.arrivals.background} background ${args.arrivals.background === 1 ? "turn" : "turns"} while they were away (${turns}).`;
};

export const isPresenceSurface = (value: unknown): value is PresenceSurface =>
  typeof value === "string" && (PRESENCE_SURFACES as readonly string[]).includes(value);
