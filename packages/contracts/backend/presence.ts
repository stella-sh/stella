export type PresenceSurface = "desktop" | "phone" | "web";

export const PRESENCE_SURFACES: readonly PresenceSurface[] = ["desktop", "phone", "web"];

export type UserPresence = {
  activeAt: number;
  surface: PresenceSurface;
  label: string;
};

export const PRESENCE_LABEL_MAX = 60;

export const PRESENCE_AWAY_MS = 20 * 60_000;

export const PRESENCE_ACTIVE_EVERY_MS = 2 * 60_000;

export const PRESENCE_NOTE_THREAD = "stella-presence";

export type PresenceCalls = {
  "presence.active": {
    args: { surface: PresenceSurface; label: string; installId?: string };
    result: { activeAt: number };
  };
};

export type PresenceViews = {
  "presence.get": { args: Record<string, never>; result: UserPresence | null };
};

export const formatAwayFor = (ms: number): string => {
  const minutes = Math.max(1, Math.floor(ms / 60_000));
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 48) return `${hours}h ${minutes % 60}m`;
  return `${Math.floor(hours / 24)}d ${hours % 24}h`;
};

export const presenceAwayLine = (presence: UserPresence | null | undefined, now: number): string | undefined =>
  presence && now - presence.activeAt >= PRESENCE_AWAY_MS
    ? `User last active ${formatAwayFor(now - presence.activeAt)} ago (${presence.label}).`
    : undefined;

export type AwayArrivals = {
  reports: number;
  messages: number;
  scheduled: number;
  background: number;
  posted: number;
  running?: number;
};

export const awayArrivalCount = (arrivals: AwayArrivals): number => arrivals.reports + arrivals.messages + arrivals.scheduled;

export const awayHeldCount = (arrivals: AwayArrivals): number =>
  Math.max(0, arrivals.background - arrivals.posted - (arrivals.running ?? 0));

const counted = (n: number, one: string, many: string): string | undefined => (n > 0 ? `${n} ${n === 1 ? one : many}` : undefined);

const listed = (parts: readonly string[]): string =>
  parts.length <= 1 ? (parts[0] ?? "") : `${parts.slice(0, -1).join(", ")} and ${parts.at(-1)}`;

export const presenceReturnText = (args: { label: string; awayMs: number; arrivals: AwayArrivals }): string => {
  const held = awayHeldCount(args.arrivals);
  const running = args.arrivals.running ?? 0;
  const posted = args.arrivals.posted;
  const what = listed(
    [
      counted(args.arrivals.reports, "task report", "task reports"),
      counted(args.arrivals.messages, "task message", "task messages"),
      counted(args.arrivals.scheduled, "scheduled run", "scheduled runs"),
    ].filter((part): part is string => part !== undefined),
  );
  const turns = `${held} ${held === 1 ? "turn" : "turns"} held silently, ${posted} posted${running > 0 ? `, ${running} still running` : ""}`;
  return what
    ? `[User returned] User returned on ${args.label} after ${formatAwayFor(args.awayMs)} away; ${what} arrived while away (${turns}).`
    : `[User returned] User returned on ${args.label} after ${formatAwayFor(args.awayMs)} away; you ran ${args.arrivals.background} background ${args.arrivals.background === 1 ? "turn" : "turns"} while they were away (${turns}).`;
};

export const isPresenceSurface = (value: unknown): value is PresenceSurface =>
  typeof value === "string" && (PRESENCE_SURFACES as readonly string[]).includes(value);
