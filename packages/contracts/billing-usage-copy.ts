import type { BillingStatus } from "./backend/billing.js";
import {
  LIGHTER_MODEL_AT_USED_SHARE,
  PLAN_CATALOG,
  limitingUsageLimit,
  normalizeBillingPlan,
} from "./billing-plans.js";

type Translate = (key: string, params?: Record<string, string | number>) => string;

const HOUR = 60 * 60 * 1000;

/** A reset time as people say it: "8:20 PM" today, "Friday 3:00 PM" this week, else "Dec 12". */
export const formatResetWhen = (ms: number, now: number, locale: string): string => {
  const options: Intl.DateTimeFormatOptions =
    ms - now < 24 * HOUR
      ? { hour: "numeric", minute: "2-digit" }
      : ms - now < 7 * 24 * HOUR
        ? { weekday: "long", hour: "numeric", minute: "2-digit" }
        : { month: "short", day: "numeric" };
  return new Intl.DateTimeFormat(locale, options).format(ms);
};

/** Whole percent used: never shows 0% once something is used, nor 100% before the limit. */
export const formatUsedShare = (share: number, locale: string): string => {
  const pct = !(share > 0) ? 0 : share >= 1 ? 100 : Math.min(99, Math.max(1, Math.floor(share * 100)));
  return new Intl.NumberFormat(locale, { style: "percent", maximumFractionDigits: 0 }).format(pct / 100);
};

const rollingHours = (status: BillingStatus): number =>
  PLAN_CATALOG[normalizeBillingPlan(status.plan)].budget.rollingWindowHours;

/**
 * "You've used 88% of your 5-hour limit, so new chats use the lighter model
 * until 8:20 PM." while a paid plan is past the lighter-model share; else null.
 */
export function lighterModelLine(
  status: BillingStatus | null | undefined,
  now: number,
  locale: string,
  t: Translate,
): string | null {
  const usage = status?.usage;
  const until = usage?.lighterModelUntil;
  if (!status || !usage || typeof until !== "number" || until <= now) return null;
  const limit = limitingUsageLimit(usage, LIGHTER_MODEL_AT_USED_SHARE);
  if (!limit || limit.kind === "lifetime") return null;
  return t(`billing.v3.usage.lighterModel.${limit.kind}`, {
    percent: formatUsedShare(limit.share, locale),
    hours: rollingHours(status),
    date: formatResetWhen(until, now, locale),
  });
}

/** The limit that has run out, named ("You've used all of your weekly limit"), and when it resets. */
export function outLimitCopy(
  status: BillingStatus,
  t: Translate,
): { title: string; resetsAt: number | null } | null {
  const usage = status.usage;
  if (!usage) return null;
  const limit = limitingUsageLimit(usage, 1);
  if (!limit || limit.kind === "lifetime") return null;
  return {
    title: t(`billing.v3.usage.outLimit.${limit.kind}`, { hours: rollingHours(status) }),
    resetsAt: limit.resetsAt,
  };
}
