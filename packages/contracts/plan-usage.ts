import { sha256Hex } from "./placement-thread-id.js";

/** A provider's account-wide allowance, not a per-request charge. Times in epoch ms. */
export type PlanWindow = {
  period: "week" | "5h" | "day" | "session";
  left: number; // percent
  resetAt: number;
  sampledAt: number;
};

/** Optional receipt on a plan-backed assistant entry. No credentials or login names. */
export type PlanUsage = {
  provider: "claude" | "chatgpt" | "gemini";
  account?: string;
  tier?: string;
  before?: PlanWindow;
  after?: PlanWindow;
};

/** The newest allowance reading of one login. `account` is the same hash a receipt carries. */
export type PlanReading = PlanWindow & { provider: PlanUsage["provider"]; account: string };

/** A reading as the account keeps it; `deviceId` is the computer that reported it, absent for the cloud. */
export type SyncedPlanReading = PlanReading & { deviceId?: string };

const SAME_READING_MS = 10 * 60_000;

/** Whether a newer reading says nothing new. */
export const samePlanReading = (known: PlanWindow, next: PlanWindow): boolean =>
  known.period === next.period &&
  known.left === next.left &&
  Math.abs(known.resetAt - next.resetAt) < 60_000 &&
  next.sampledAt - known.sampledAt < SAME_READING_MS;

export const PLAN_READINGS_FILE = "plan-readings.json";

/** Names a login without its email. */
export const planAccountKey = (provider: PlanUsage["provider"], email: string | undefined): string | undefined => {
  const login = email?.trim().toLowerCase();
  return login ? sha256Hex(`${provider}:${login}`).slice(0, 24) : undefined;
};

const PROVIDERS: ReadonlySet<unknown> = new Set<PlanUsage["provider"]>(["claude", "chatgpt", "gemini"]);
const PERIODS: ReadonlySet<unknown> = new Set<PlanWindow["period"]>(["week", "5h", "day", "session"]);
const CLOCK_SLACK_MS = 5 * 60_000;

const parsePlanReading = (value: unknown, now: number): PlanReading | undefined => {
  if (!value || typeof value !== "object") return undefined;
  const { provider, account, period, left, resetAt, sampledAt } = value as PlanReading;
  if (!PROVIDERS.has(provider) || !PERIODS.has(period)) return undefined;
  if (typeof account !== "string" || !/^[a-f0-9]{24}$/.test(account)) return undefined;
  if (!Number.isFinite(left) || left < 0 || left > 100) return undefined;
  if (!Number.isFinite(sampledAt) || sampledAt > now + CLOCK_SLACK_MS) return undefined;
  if (!Number.isFinite(resetAt) || resetAt <= now) return undefined;
  return { provider, account, period, left, resetAt, sampledAt };
};

const newestFirst = (a: PlanReading, b: PlanReading) => b.sampledAt - a.sampledAt;

/** The readings that still hold, at most one per login. */
export const currentPlanReadings = (value: unknown, now: number): PlanReading[] => {
  if (!Array.isArray(value)) return [];
  const logins = new Map<string, PlanReading>();
  for (const reading of value.flatMap((item) => parsePlanReading(item, now) ?? []).sort(newestFirst)) {
    const login = `${reading.provider}:${reading.account}`;
    if (!logins.has(login)) logins.set(login, reading);
  }
  return [...logins.values()];
};

export const planReadingOf = (receipt: PlanUsage | undefined, now: number): PlanReading | undefined => {
  if (!receipt || typeof receipt !== "object") return undefined;
  const { provider, account, before, after } = receipt;
  return currentPlanReadings([after, before].map((window) => ({ ...window, provider, account })), now)[0];
};
