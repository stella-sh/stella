import type { BillingStatus } from "./backend/billing.js";
import { PLAN_CATALOG, normalizeBillingPlan, type BillingPlan } from "./billing-plans.js";

export const LOW_USAGE_LEFT_SHARE = 0.2;

export type AccountUsageLevel = "low" | "exhausted";

export type AccountStanding = { plan: BillingPlan; usage?: AccountUsageLevel };

export const STELLA_USAGE_TOOL_NAME = "stella_usage";

export const STELLA_USAGE_TOOL_DESCRIPTION =
  "Exact live Stella plan usage: the plan, percent used and left in each usage window (5-hour, weekly, monthly, or the Free allowance), when each resets, and the credit balance. Use it when the user asks how much Stella usage they have left, or before heavy media or cloud work while usage is low.";

export const STELLA_USAGE_TOOL_PARAMETERS: Record<string, unknown> = {
  type: "object",
  properties: {},
  additionalProperties: false,
};

export const STELLA_USAGE_SEARCH_TERMS = [
  "usage",
  "limit",
  "limits",
  "plan",
  "subscription",
  "credit",
  "credits",
  "balance",
  "quota",
  "allowance",
  "left",
  "remaining",
  "reset",
] as const;

type UsageWindow = { used: number; limit: number };

export const accountUsageLevel = (
  windows: readonly UsageWindow[],
  credit: number,
  blocked: boolean,
): AccountUsageLevel | undefined => {
  if (blocked) return "exhausted";
  const low = windows.some(
    (window) => window.limit > 0 && Math.max(0, window.limit - window.used) + Math.max(0, credit) < window.limit * LOW_USAGE_LEFT_SHARE,
  );
  return low ? "low" : undefined;
};

export const accountStandingLines = (standing: AccountStanding): string[] => {
  const plan = PLAN_CATALOG[normalizeBillingPlan(standing.plan)].label;
  const lines = [`Their Stella plan is ${plan}.`];
  if (standing.usage === "low") {
    lines.push(
      `Their Stella usage is low: under ${Math.round(LOW_USAGE_LEFT_SHARE * 100)}% left in a usage window. \`${STELLA_USAGE_TOOL_NAME}\` in code has the exact figures and reset times.`,
    );
  } else if (standing.usage === "exhausted") {
    lines.push(
      standing.plan === "free"
        ? `Their free Stella allowance is used up, so Stella's own AI refuses requests until they add credit or upgrade (it doesn't reset).`
        : `Their Stella usage is used up, so Stella's own AI refuses requests until a usage window resets or they add credit. \`${STELLA_USAGE_TOOL_NAME}\` in code has the reset times.`,
    );
  }
  return lines;
};

const MINUTE = 60 * 1000;

const percent = (share: number): string => `${(Math.round(Math.min(1, Math.max(0, share)) * 1000) / 10).toFixed(1)}%`;

const resetIn = (at: number, now: number): string => {
  const total = Math.ceil(Math.max(0, at - now) / MINUTE);
  const days = Math.floor(total / (24 * 60));
  const hours = Math.floor((total % (24 * 60)) / 60);
  const minutes = total % 60;
  if (days > 0) return `${days}d ${hours}h`;
  if (hours > 0) return `${hours}h ${minutes}m`;
  return `${minutes}m`;
};

const usd = (value: number): string => `$${value.toFixed(2)}`;

const usageLevelOf = (usage: NonNullable<BillingStatus["usage"]>, status: BillingStatus): AccountUsageLevel | undefined =>
  accountUsageLevel(
    usage.lifetimeLimitUsd !== null
      ? [{ used: usage.lifetimeUsedUsd, limit: usage.lifetimeLimitUsd }]
      : [
          { used: usage.rollingUsedUsd, limit: usage.rollingLimitUsd },
          { used: usage.weeklyUsedUsd, limit: usage.weeklyLimitUsd },
          { used: usage.monthlyUsedUsd, limit: usage.monthlyLimitUsd },
        ],
    status.credits.balanceUsd,
    status.usageLimit !== undefined,
  );

export const stellaUsageText = (status: BillingStatus, now: number): string => {
  if (!status.authenticated || status.isAnonymous) return "The user isn't signed in to a Stella account, so there is no Stella plan or usage.";
  const usage = status.usage;
  if (!status.standing && (!usage || usage.availableUsd === null)) return "This Stella server doesn't meter usage for this account, so there is no plan limit to report.";
  const plan = PLAN_CATALOG[normalizeBillingPlan(status.standing?.plan ?? status.plan)];
  const level = status.standing ? status.standing.usage : usage ? usageLevelOf(usage, status) : undefined;
  const state = level === "exhausted" ? "used up" : level === "low" ? "low" : "ok";
  const lines = [`Plan: ${plan.label} (usage ${state})`];
  if (!usage || usage.availableUsd === null) {
    lines.push("Usage: unmetered on this account (no limits apply).");
  } else if (usage.lifetimeLimitUsd !== null) {
    const share = usage.lifetimeLimitUsd > 0 ? usage.lifetimeUsedUsd / usage.lifetimeLimitUsd : 1;
    lines.push(`Free allowance: ${percent(share)} used, ${percent(1 - share)} left (does not reset; upgrading to a paid plan adds more)`);
  } else {
    const windows: Array<[string, number, number, number]> = [
      [`${plan.budget.rollingWindowHours}-hour window`, usage.rollingUsedUsd, usage.rollingLimitUsd, usage.rollingResetsAt],
      ["Weekly", usage.weeklyUsedUsd, usage.weeklyLimitUsd, usage.weeklyResetsAt],
      ["Monthly", usage.monthlyUsedUsd, usage.monthlyLimitUsd, usage.monthlyResetsAt],
    ];
    for (const [label, used, limit, resetsAt] of windows) {
      if (!(limit > 0)) continue;
      const share = used / limit;
      // The 5-hour window reports a past (or 0) reset while idle: it starts with the next use.
      const reset =
        resetsAt > now
          ? `resets ${new Date(resetsAt).toISOString()} (in ${resetIn(resetsAt, now)})`
          : "not started (starts with the next use)";
      lines.push(`${label}: ${percent(share)} used, ${percent(1 - share)} left, ${reset}`);
    }
  }
  lines.push(`Credit balance: ${usd(status.credits.balanceUsd)} (spent once a window runs out)`);
  if (typeof usage?.lighterModelUntil === "number" && usage.lighterModelUntil > now) {
    lines.push(`New conversations use a lighter model until ${new Date(usage.lighterModelUntil).toISOString()}.`);
  }
  if (status.usageLimit) lines.push(`Limit reached: ${status.usageLimit.message}`);
  return lines.join("\n");
};