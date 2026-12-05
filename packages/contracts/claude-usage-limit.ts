import { serverNow } from "./server-clock.js";
import type { JournalRecord } from "./conversation-protocol.js";

/**
 * Claude's monthly spend cap does not lift at the session reset Claude may name
 * alongside it.
 */
export type ClaudeUsageLimit = { resetsAt?: number; monthly?: true };

const LIMIT_PATTERN =
  /usage limit|limit reached|(?:hit|reached) your (?:[\w-]+ )?limit|out of (?:extra )?usage|\bspend(?:ing)? limit\b|\b(?:session|weekly|monthly|5-hour|opus|sonnet) limit\b/i;

const MONTHLY_PATTERN = /\bmonthly (?:spend(?:ing)? |usage |extra usage )?(?:limit|cap)\b|\bspend(?:ing)? (?:limit|cap)\b/i;

const RESET_PATTERN =
  /\bresets?\s+(?:at\s+)?(?:(?<month>[A-Za-z]{3,9})\.?\s+(?<day>\d{1,2})(?:st|nd|rd|th)?,?\s+(?:at\s+)?)?(?<hour>\d{1,2})(?::(?<minute>\d{2}))?\s*(?<meridiem>am|pm)?(?:\s*\((?<zone>[^)]+)\))?/i;

const JUST_RESET_MS = 10 * 60 * 1000;
const JUST_RESET_RECHECK_MS = 5 * 60 * 1000;
const TOMORROW_AFTER_MS = 12 * 60 * 60 * 1000;

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

const validZone = (zone: string | undefined): string | undefined => {
  if (!zone) return undefined;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: zone });
    return zone;
  } catch {
    return undefined;
  }
};

const zoneParts = (epoch: number, zone: string | undefined) => {
  const parts = new Intl.DateTimeFormat("en-US", {
    ...(zone ? { timeZone: zone } : {}),
    hourCycle: "h23",
    year: "numeric",
    month: "numeric",
    day: "numeric",
    hour: "numeric",
    minute: "numeric",
    second: "numeric",
  }).formatToParts(new Date(epoch));
  const read = (type: string) => Number(parts.find((part) => part.type === type)?.value ?? 0);
  return {
    year: read("year"),
    month: read("month"),
    day: read("day"),
    hour: read("hour") % 24,
    minute: read("minute"),
    second: read("second"),
  };
};

const zoneOffset = (epoch: number, zone: string | undefined) => {
  const wall = zoneParts(epoch, zone);
  return Date.UTC(wall.year, wall.month - 1, wall.day, wall.hour, wall.minute, wall.second) - Math.floor(epoch / 1000) * 1000;
};

const zonedEpoch = (year: number, month: number, day: number, hour: number, minute: number, zone: string | undefined) => {
  const guess = Date.UTC(year, month - 1, day, hour, minute);
  const first = guess - zoneOffset(guess, zone);
  return guess - zoneOffset(first, zone);
};

const wallClockReset = (message: string, now: number): number | undefined => {
  const match = RESET_PATTERN.exec(message);
  const groups = match?.groups;
  if (!groups) return undefined;
  if (!groups.meridiem && !groups.minute) return undefined;
  let hour = Number(groups.hour);
  const minute = groups.minute ? Number(groups.minute) : 0;
  if (groups.meridiem) {
    if (hour < 1 || hour > 12) return undefined;
    hour = (hour % 12) + (groups.meridiem.toLowerCase() === "pm" ? 12 : 0);
  } else if (hour > 23) {
    return undefined;
  }
  if (minute > 59) return undefined;
  const zone = validZone(groups.zone?.trim());
  const today = zoneParts(now, zone);
  if (groups.month && groups.day) {
    const month = MONTHS.indexOf(groups.month.slice(0, 3).toLowerCase()) + 1;
    if (month === 0) return undefined;
    const day = Number(groups.day);
    let at = zonedEpoch(today.year, month, day, hour, minute, zone);
    if (today.month === 12 && month === 1) at = zonedEpoch(today.year + 1, month, day, hour, minute, zone);
    if (today.month === 1 && month === 12) at = zonedEpoch(today.year - 1, month, day, hour, minute, zone);
    if (at > now) return at;
    return now - at < JUST_RESET_MS ? now + JUST_RESET_RECHECK_MS : undefined;
  }
  let at = zonedEpoch(today.year, today.month, today.day, hour, minute, zone);
  if (at > now) return at;
  if (now - at < JUST_RESET_MS) return now + JUST_RESET_RECHECK_MS;
  if (now - at < TOMORROW_AFTER_MS) return undefined;
  const tomorrow = zoneParts(at + 24 * 60 * 60 * 1000, zone);
  return zonedEpoch(tomorrow.year, tomorrow.month, tomorrow.day, hour, minute, zone);
};

const future = (at: number, now: number): ClaudeUsageLimit => {
  if (at > now) return { resetsAt: at };
  return now - at < JUST_RESET_MS ? { resetsAt: now + JUST_RESET_RECHECK_MS } : {};
};

export const claudeUsageLimitOf = (error: unknown, now = serverNow()): ClaudeUsageLimit | null => {
  const message = error instanceof Error ? error.message : String(error ?? "");
  if (!LIMIT_PATTERN.test(message)) return null;
  if (MONTHLY_PATTERN.test(message)) return { monthly: true };
  const epoch = /\|(\d{10})\b/.exec(message)?.[1];
  if (epoch) return future(Number(epoch) * 1000, now);
  const instant = /\bresets? at (\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?Z)/i.exec(message)?.[1];
  if (instant && Number.isFinite(Date.parse(instant))) return future(Date.parse(instant), now);
  const resetsAt = wallClockReset(message, now);
  return resetsAt !== undefined && Number.isFinite(resetsAt) ? { resetsAt } : {};
};

export const formatClaudeUsageLimitReset = (resetsAt: number, now = serverNow()) => {
  const at = new Date(resetsAt);
  const time = at.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
  const sameDay = new Date(now).toDateString() === at.toDateString();
  if (sameDay) return time;
  const day = at.toLocaleDateString(undefined, {
    weekday: "short",
    ...(resetsAt - now > 6 * 24 * 60 * 60 * 1000 ? { month: "short", day: "numeric" } : {}),
  });
  return `${day} ${time}`;
};

export type UsageLimitOffer = { plan: string; limited: string; switchTo: string };

const offerLabel = (value: unknown): string | undefined =>
  typeof value === "string" && value.trim() ? value.trim().slice(0, 80) : undefined;

export const parseUsageLimitOffer = (value: unknown): UsageLimitOffer | undefined => {
  if (!value || typeof value !== "object") return undefined;
  const raw = value as Record<string, unknown>;
  const [plan, limited, switchTo] = [offerLabel(raw.plan), offerLabel(raw.limited), offerLabel(raw.switchTo)];
  return plan && limited && switchTo ? { plan, limited, switchTo } : undefined;
};

export type UsageLimitChoice = "switch";

export type ClaudeUsageLimitCard = {
  type: "usage-limit";
  state: "held" | "resumed";
  until?: number;
  threadId?: string;
  deviceId?: string;
  monthly?: true;
  offer?: UsageLimitOffer;
  resume?: true;
  switch?: true;
  requestId?: string;
};

export const parseClaudeUsageLimitCard = (value: unknown): ClaudeUsageLimitCard | null => {
  if (!value || typeof value !== "object") return null;
  const raw = value as Record<string, unknown>;
  if (raw.type !== "usage-limit" || (raw.state !== "held" && raw.state !== "resumed")) return null;
  return {
    type: "usage-limit",
    state: raw.state,
    ...(typeof raw.until === "number" && Number.isFinite(raw.until) ? { until: raw.until } : {}),
    ...(typeof raw.threadId === "string" && raw.threadId ? { threadId: raw.threadId } : {}),
    ...(typeof raw.deviceId === "string" && raw.deviceId ? { deviceId: raw.deviceId } : {}),
    ...(raw.monthly === true ? { monthly: true as const } : {}),
    ...(parseUsageLimitOffer(raw.offer) ? { offer: parseUsageLimitOffer(raw.offer)! } : {}),
    ...(raw.resume === true ? { resume: true as const } : {}),
    ...(raw.switch === true ? { switch: true as const } : {}),
    ...(typeof raw.requestId === "string" && raw.requestId ? { requestId: raw.requestId } : {}),
  };
};

export const USAGE_LIMIT_PAUSE_STALE_MS = 15 * 60_000;
export const USAGE_LIMIT_PAUSE_UNTIMED_MS = 24 * 60 * 60_000;

export const USAGE_LIMIT_STILL_LIMITED_MS = 90_000;

export const usageLimitPauseKey = (card: Pick<ClaudeUsageLimitCard, "threadId">): string => card.threadId ?? "";

export type UsageLimitPauses = {
  held: Map<string, { until?: number; monthly?: true; offer?: UsageLimitOffer; at: number; deviceId?: string }>;
  resumedAt?: number;
  resumed: boolean;
};

export const emptyUsageLimitPauses = (): UsageLimitPauses => ({ held: new Map(), resumed: false });

export const applyUsageLimitCard = (pauses: UsageLimitPauses, card: ClaudeUsageLimitCard, at: number): void => {
  if (card.resume) {
    for (const [key, pause] of pauses.held) if (pause.at <= at) pauses.held.delete(key);
    pauses.resumedAt = Math.max(pauses.resumedAt ?? 0, at);
    pauses.resumed = pauses.held.size === 0;
    return;
  }
  const key = usageLimitPauseKey(card);
  if (card.state === "held") {
    pauses.held.set(key, {
      at,
      ...(card.until !== undefined ? { until: card.until } : {}),
      ...(card.monthly ? { monthly: true as const } : {}),
      ...(card.offer ? { offer: card.offer } : {}),
      ...(card.deviceId ? { deviceId: card.deviceId } : {}),
    });
    pauses.resumed = false;
    return;
  }
  if (pauses.held.delete(key) && pauses.held.size === 0 && pauses.resumedAt !== undefined) pauses.resumed = true;
};

export const dropStaleUsageLimitPauses = (pauses: UsageLimitPauses, now = serverNow()): void => {
  for (const [key, pause] of pauses.held) {
    const stale =
      pause.until !== undefined
        ? pause.until < now - USAGE_LIMIT_PAUSE_STALE_MS
        : pause.at < now - USAGE_LIMIT_PAUSE_UNTIMED_MS;
    if (stale) pauses.held.delete(key);
  }
  if (pauses.held.size > 0) pauses.resumed = false;
};

export const foldUsageLimitPauses = (
  cards: Iterable<{ card: ClaudeUsageLimitCard; createdAtMs: number }>,
  now = serverNow(),
): UsageLimitPauses => {
  const pauses = emptyUsageLimitPauses();
  for (const { card, createdAtMs } of cards) applyUsageLimitCard(pauses, card, createdAtMs);
  dropStaleUsageLimitPauses(pauses, now);
  return pauses;
};

const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? "" : "s"}`;

export const usageLimitPausedWhat = (pauses: { reply: boolean; tasks: number }): string =>
  [...(pauses.reply ? ["your reply"] : []), ...(pauses.tasks > 0 ? [plural(pauses.tasks, "task")] : [])].join(" and ") ||
  "your work";

export type UsageLimitSummary = {
  reply: boolean;
  tasks: number;
  until?: number;
  monthly?: true;
  offer?: UsageLimitOffer;
  stillLimited?: true;
};

export const usageLimitHoldsCloudReply = (pauses: UsageLimitPauses, now = serverNow()): boolean => {
  const reply = pauses.held.get("");
  return Boolean(reply && !reply.deviceId && (reply.until === undefined || reply.until > now));
};

export const summarizeUsageLimitPauses = (pauses: UsageLimitPauses): UsageLimitSummary | null => {
  if (pauses.held.size === 0) return null;
  const values = [...pauses.held.values()];
  const reply = pauses.held.has("");
  const times = values.flatMap((pause) => (pause.until !== undefined ? [pause.until] : []));
  const resumedAt = pauses.resumedAt;
  const offer = pauses.held.get("")?.offer ?? values.find((pause) => pause.offer)?.offer;
  const stillLimited =
    resumedAt !== undefined &&
    values.every((pause) => pause.at >= resumedAt && pause.at - resumedAt <= USAGE_LIMIT_STILL_LIMITED_MS);
  return {
    reply,
    tasks: pauses.held.size - (reply ? 1 : 0),
    ...(times.length > 0 ? { until: Math.max(...times) } : {}),
    ...(values.some((pause) => pause.monthly) ? { monthly: true as const } : {}),
    ...(offer ? { offer } : {}),
    ...(stillLimited ? { stillLimited: true as const } : {}),
  };
};

export type UsageLimitNotice = {
  title: string;
  description?: string;
  canResume: boolean;
  switchTo?: string;
};

export const USAGE_LIMIT_RESUMED_TITLE = "Resumed";

export const usageLimitNotice = (
  summary: UsageLimitSummary | "resumed",
  formatTime: (at: number) => string,
): UsageLimitNotice => {
  if (summary === "resumed") return { title: USAGE_LIMIT_RESUMED_TITLE, canResume: false };
  if (summary.offer) {
    const { plan, limited, switchTo } = summary.offer;
    const what = usageLimitPausedWhat(summary);
    const paused = `${what.charAt(0).toUpperCase()}${what.slice(1)} ${summary.tasks + (summary.reply ? 1 : 0) === 1 ? "is" : "are"} paused until ${summary.until !== undefined ? "then" : "it resets"}.`;
    return {
      title: `Your ${plan} plan's ${limited} limit is reached${summary.until !== undefined ? ` until ${formatTime(summary.until)}` : ""}`,
      description: summary.stillLimited ? `Still limited. ${paused}` : paused,
      canResume: true,
      switchTo,
    };
  }
  const base = summary.monthly
    ? "Claude's monthly spend limit is reached for this account. Switch accounts, then press Resume."
    : summary.until !== undefined
      ? `It resets at ${formatTime(summary.until)}.`
      : undefined;
  const description = summary.stillLimited ? ["Still limited.", ...(base ? [base] : [])].join(" ") : base;
  return {
    title: `Paused by the Claude usage limit: ${usageLimitPausedWhat(summary)}`,
    ...(description ? { description } : {}),
    canResume: true,
  };
};

export const usageLimitResetTime = (until: number): string => {
  const at = new Date(until);
  const time = at.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
  if (at.toDateString() === new Date().toDateString()) return time;
  const far = until - serverNow() > 6 * 24 * 60 * 60 * 1000;
  return `${at.toLocaleDateString(undefined, { weekday: "short", ...(far ? { month: "short", day: "numeric" } : {}) })} ${time}`;
};

export type UsageLimitPauseState = {
  key: string;
  summary: UsageLimitSummary | null;
  resumed: boolean;
  latestAt: number;
};

export const usageLimitPauseStateOf = (records: readonly JournalRecord[]): UsageLimitPauseState | undefined => {
  const cards: Array<{ card: ClaudeUsageLimitCard; createdAtMs: number }> = [];
  for (const record of records) {
    if (record.kind === "card" && record.card.type === "usage-limit") {
      cards.push({ card: record.card, createdAtMs: record.createdAtMs });
    }
  }
  if (cards.length === 0) return undefined;
  const pauses = foldUsageLimitPauses(cards);
  const summary = summarizeUsageLimitPauses(pauses);
  const latestAt = cards.at(-1)!.createdAtMs;
  return {
    key: summary ? JSON.stringify(summary) : pauses.resumed ? `resumed:${latestAt}` : "none",
    summary,
    resumed: pauses.resumed,
    latestAt,
  };
};

export const usageLimitNoticeId = (conversationId: string) => `claude-usage-limit:${conversationId}`;

export const USAGE_LIMIT_RESUMED_VISIBLE_MS = 3_500;

export type UsageLimitComposerNotice<Action> = {
  id: string;
  conversationId: string;
  kind: "limit";
  title: string;
  description?: string;
  action?: Action;
  secondaryAction?: Action;
};

export const showUsageLimitPaused = <Action>(args: {
  conversationId: string;
  summary: UsageLimitSummary;
  resume: (choice?: UsageLimitChoice) => Promise<unknown>;
  show: (notice: UsageLimitComposerNotice<Action>) => void;
  action: (label: string, run: () => void) => Action;
}): void => {
  const { conversationId, show, action } = args;
  const notice = usageLimitNotice(args.summary, usageLimitResetTime);
  const id = usageLimitNoticeId(conversationId);
  const actions = (): Pick<UsageLimitComposerNotice<Action>, "action" | "secondaryAction"> =>
    notice.switchTo
      ? { action: action(`Continue with ${notice.switchTo}`, () => press("switch")), secondaryAction: action("Resume", () => press()) }
      : { action: action("Resume", () => press()) };
  const press = (choice?: UsageLimitChoice) => {
    show({ id, conversationId, kind: "limit", title: choice === "switch" ? `Continuing with ${notice.switchTo}…` : "Resuming…" });
    void args.resume(choice).catch((error: unknown) => {
      show({
        id,
        conversationId,
        kind: "limit",
        title: notice.title,
        description: `${choice === "switch" ? "Switching" : "Resume"} didn't go through: ${error instanceof Error ? error.message : String(error)}`,
        ...actions(),
      });
    });
  };
  show({
    id,
    conversationId,
    kind: "limit",
    title: notice.title,
    ...(notice.description ? { description: notice.description } : {}),
    ...actions(),
  });
};
export const USAGE_LIMIT_PAUSED_STATUS = "paused: usage limit";


export const USAGE_LIMIT_BACKGROUND_NOTE =
  "Background shell commands you had started were stopped while the work was paused; check what they were doing and rerun any you still need.";

export const CLAUDE_USAGE_LIMIT_RESUME_PROMPT = `A Claude usage limit paused this work, and it is continuing now. Continue the work it interrupted, picking up where you left off. ${USAGE_LIMIT_BACKGROUND_NOTE}`;

export const CLAUDE_MODEL_LIMIT_SWITCH_RESUME_PROMPT = `A Claude model's own usage limit paused this work, and the user chose to continue it on another model of their plan until that limit resets. Continue the work it interrupted, picking up where you left off. ${USAGE_LIMIT_BACKGROUND_NOTE}`;

export const USAGE_LIMIT_SWITCH_CLIENT_MSG_PREFIX = "uls-";

const MODEL_LIMIT_OFFER_TEXT = /\bthe (Fable|Opus|Sonnet) limit, while (Opus|Sonnet|Haiku) has room\b/;

export const claudeModelLimitOfferText = (offer: UsageLimitOffer): string =>
  `the ${offer.limited} limit, while ${offer.switchTo} has room`;

export const claudeModelLimitOfferOf = (text: string | null | undefined): UsageLimitOffer | undefined => {
  const match = MODEL_LIMIT_OFFER_TEXT.exec(text ?? "");
  return match ? { plan: "Claude", limited: match[1]!, switchTo: match[2]! } : undefined;
};

export type ClaudeModelFamily = "fable" | "opus" | "sonnet" | "haiku";

export const claudeModelFamilyOf = (model: string | undefined): ClaudeModelFamily | undefined => {
  const id = (model ?? "").trim().toLowerCase();
  if (id === "best" || id === "best[1m]") return "opus";
  return /(?:^|[-/])(fable|opus|sonnet|haiku)(?:$|[-[@:.])/.exec(id)?.[1] as ClaudeModelFamily | undefined;
};

/**
 * Claude Code's `rate_limit_event.rateLimitType` for each weekly limit that covers one model family only. Fable's
 * limit is the share of the weekly limit Fable may use on Max, Ultra and Team premium seats
 * (`seven_day_overage_included`); Opus and Sonnet have their own weekly limits on some plans.
 */
const MODEL_LIMIT_TYPES: Readonly<Record<string, ClaudeModelFamily>> = {
  seven_day_overage_included: "fable",
  seven_day_opus: "opus",
  seven_day_sonnet: "sonnet",
};

/** Claude Code's wording for those limits: "You've hit your Opus limit · resets Dec 8, 12:22pm (America/Phoenix)". */
const MODEL_LIMIT_TEXT = /\b(?:hit|reached) your (fable|opus|sonnet) limit\b/i;

export const claudeModelLimitFamilyOf = (rateLimitType: string | undefined, error: unknown): ClaudeModelFamily | undefined => {
  const message = error instanceof Error ? error.message : String(error ?? "");
  // The representative claim can name a model even when the refusal is the plan’s spend or credit cap.
  // Conversely, an Opus-only refusal can append “· out of usage credits”: the main refusal still names Opus.
  if (MONTHLY_PATTERN.test(message) || /(?:hit|reached) your (?:weekly|5-hour|session|usage credit) limit|(?:you're|your org is) out of (?:extra )?usage/i.test(message)) return undefined;
  if (rateLimitType) return Object.hasOwn(MODEL_LIMIT_TYPES, rateLimitType) ? MODEL_LIMIT_TYPES[rateLimitType] : undefined;
  return MODEL_LIMIT_TEXT.exec(message)?.[1]?.toLowerCase() as ClaudeModelFamily | undefined;
};

export const CLAUDE_MODEL_LIMIT_STAND_INS: Readonly<Partial<Record<ClaudeModelFamily, readonly string[]>>> = {
  fable: ["opus", "sonnet"],
  opus: ["sonnet"],
};

/** The rejected window, from a `rate_limit_event` or from the API error's own rate-limit info (epoch seconds). */
export const claudeRejectedRateLimitOf = (event: unknown): { type?: string; resetsAt?: number } | null => {
  if (!event || typeof event !== "object") return null;
  const line = event as { type?: unknown; rate_limit_info?: unknown; api_error_params?: { rate_limit_info?: unknown } };
  const info = line.type === "rate_limit_event" ? line.rate_limit_info : line.type === "assistant" ? line.api_error_params?.rate_limit_info : undefined;
  if (!info || typeof info !== "object") return null;
  const { status, rateLimitType, resetsAt, unifiedWindows } = info as Record<string, unknown>;
  if (status !== "rejected") return null;
  const epoch = (value: unknown) => typeof value === "number" && Number.isSafeInteger(value) && value > 0 && value < 1e10 ? value * 1000 : undefined;
  for (const type of ["seven_day", "five_hour"]) {
    const window = (unifiedWindows as Record<string, { status?: unknown; resetsAt?: unknown }> | undefined)?.[type];
    if (window?.status === "rejected") return { type, resetsAt: epoch(window.resetsAt) };
  }
  return { type: typeof rateLimitType === "string" ? rateLimitType : undefined, resetsAt: epoch(resetsAt) };
};

/** A model-only limit Claude Code reports as already reset while still refusing is checked again after this long. */
const MODEL_LIMIT_RECHECK_MS = 5 * 60_000;
export const claudeModelLimitExpiry = (resetsAt: number, now = serverNow()) =>
  resetsAt > now ? resetsAt : now + MODEL_LIMIT_RECHECK_MS;

export class ClaudeModelLimits {
  private readonly byLogin = new Map<string, Map<ClaudeModelFamily, number>>();
  private readonly chosenByLogin = new Map<string, Set<ClaudeModelFamily>>();

  note(login: string, family: ClaudeModelFamily, resetsAt: number, now = serverNow()): { standIn: string; resetsAt: number } | undefined {
    const limits = this.byLogin.get(login) ?? new Map<ClaudeModelFamily, number>();
    if ((limits.get(family) ?? 0) <= now) this.chosenByLogin.get(login)?.delete(family);
    limits.set(family, claudeModelLimitExpiry(resetsAt, now));
    this.byLogin.set(login, limits);
    return this.standIn(login, family, now);
  }

  standIn(login: string, family: ClaudeModelFamily, now = serverNow()): { standIn: string; resetsAt: number } | undefined {
    const limits = this.byLogin.get(login);
    const until = limits?.get(family);
    if (!limits || until === undefined) return undefined;
    if (until <= now) {
      limits.delete(family);
      this.chosenByLogin.get(login)?.delete(family);
      return undefined;
    }
    for (const standIn of CLAUDE_MODEL_LIMIT_STAND_INS[family] ?? []) {
      const standInFamily = claudeModelFamilyOf(standIn);
      const standInUntil = standInFamily ? limits.get(standInFamily) : undefined;
      if (standInUntil === undefined || standInUntil <= now) return { standIn, resetsAt: until };
    }
    return undefined;
  }

  choose(login: string, family: ClaudeModelFamily, now = serverNow()): { standIn: string; resetsAt: number } | undefined {
    const found = this.standIn(login, family, now);
    if (!found) return undefined;
    const chosen = this.chosenByLogin.get(login) ?? new Set<ClaudeModelFamily>();
    chosen.add(family);
    this.chosenByLogin.set(login, chosen);
    return found;
  }

  chosen(login: string, family: ClaudeModelFamily, now = serverNow()): { standIn: string; resetsAt: number } | undefined {
    if (!this.chosenByLogin.get(login)?.has(family)) return undefined;
    return this.standIn(login, family, now);
  }
}

const FAMILY_NAMES: Readonly<Record<ClaudeModelFamily, string>> = { fable: "Fable", opus: "Opus", sonnet: "Sonnet", haiku: "Haiku" };

export const claudeModelFamilyName = (family: ClaudeModelFamily): string => FAMILY_NAMES[family];

export const claudeModelLimitOffer = (limited: ClaudeModelFamily, standIn: string): UsageLimitOffer => {
  const standInFamily = claudeModelFamilyOf(standIn);
  return { plan: "Claude", limited: FAMILY_NAMES[limited], switchTo: standInFamily ? FAMILY_NAMES[standInFamily] : standIn };
};

export const CLAUDE_MODEL_LIMIT_CONTINUE = "Continue the interrupted request from where you left off on the previous model. Use work already completed; do not repeat it.";

export const claudeModelLimitStandInText = (args: {
  limited: ClaudeModelFamily;
  standIn: string;
  resetsAt?: number;
  now?: number;
}): string => {
  const from = claudeModelFamilyName(args.limited);
  const standInFamily = claudeModelFamilyOf(args.standIn);
  const to = standInFamily ? claudeModelFamilyName(standInFamily) : args.standIn;
  const back =
    args.resetsAt !== undefined && Number.isFinite(args.resetsAt)
      ? `until it resets ${formatClaudeUsageLimitReset(args.resetsAt, args.now)}, then goes back to ${from}`
      : `until it resets, then goes back to ${from}`;
  return `Your Claude plan's ${from} limit is reached, so Stella is using ${to} ${back}.`;
};
