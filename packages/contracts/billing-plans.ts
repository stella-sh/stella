export const BILLING_PLANS = ["free", "plus", "pro", "max"] as const;
export type BillingPlan = (typeof BILLING_PLANS)[number];

export const PAID_BILLING_PLANS = ["plus", "pro", "max"] as const;
export type PaidBillingPlan = (typeof PAID_BILLING_PLANS)[number];

export const isBillingPlan = (value: unknown): value is BillingPlan =>
  typeof value === "string" && (BILLING_PLANS as readonly string[]).includes(value);

export const isPaidBillingPlan = (value: unknown): value is PaidBillingPlan =>
  typeof value === "string" && (PAID_BILLING_PLANS as readonly string[]).includes(value);

export const normalizeBillingPlan = (value: unknown): BillingPlan => {
  if (isBillingPlan(value)) return value;
  if (value === "go" || value === "go_fallback") return "plus";
  if (value === "pro_fallback") return "pro";
  return "free";
};

/**
 * Once this share of any paid limit (5-hour, weekly or monthly) is used, new
 * conversations start on the lighter model until that limit resets, so the rest
 * goes further; conversations already running keep their model until 100%.
 */
export const LIGHTER_MODEL_AT_USED_SHARE = 0.85;

/** One of a plan's spending limits, as the usage screens and notices name it. */
export type UsageLimitKind = "rolling" | "weekly" | "monthly" | "lifetime";

export type UsageLimitShare = {
  kind: UsageLimitKind;
  /** Exact share of the limit used, 0 to 1, from real cost. */
  share: number;
  /** When it resets; null for Free's one-time allowance. */
  resetsAt: number | null;
};

type UsageWindows = {
  rollingUsedUsd: number;
  rollingLimitUsd: number;
  rollingResetsAt: number;
  weeklyUsedUsd: number;
  weeklyLimitUsd: number;
  weeklyResetsAt: number;
  monthlyUsedUsd: number;
  monthlyLimitUsd: number;
  monthlyResetsAt: number;
  lifetimeUsedUsd: number;
  lifetimeLimitUsd: number | null;
};

const shareOf = (used: number, limit: number): number =>
  limit > 0 && Number.isFinite(used) ? Math.min(1, Math.max(0, used / limit)) : 0;

/** The monthly allowance (or Free's one-time one), then the 5-hour and weekly limits. */
export const usageLimitShares = (usage: UsageWindows): UsageLimitShare[] => {
  if (usage.lifetimeLimitUsd !== null) {
    return [{ kind: "lifetime", share: shareOf(usage.lifetimeUsedUsd, usage.lifetimeLimitUsd), resetsAt: null }];
  }
  return [
    { kind: "monthly", share: shareOf(usage.monthlyUsedUsd, usage.monthlyLimitUsd), resetsAt: usage.monthlyResetsAt },
    { kind: "rolling", share: shareOf(usage.rollingUsedUsd, usage.rollingLimitUsd), resetsAt: usage.rollingResetsAt },
    { kind: "weekly", share: shareOf(usage.weeklyUsedUsd, usage.weeklyLimitUsd), resetsAt: usage.weeklyResetsAt },
  ].filter((limit) => {
    const limitUsd =
      limit.kind === "monthly" ? usage.monthlyLimitUsd : limit.kind === "rolling" ? usage.rollingLimitUsd : usage.weeklyLimitUsd;
    return limitUsd > 0;
  }) as UsageLimitShare[];
};

/**
 * The limit that holds Stella back: of the limits at or past `atShare`, the one
 * that resets last (it decides when things are back to normal), else null.
 * `atShare` 1 gives the limit that has run out, LIGHTER_MODEL_AT_USED_SHARE the
 * one that put new chats on the lighter model.
 */
export const limitingUsageLimit = (usage: UsageWindows, atShare: number): UsageLimitShare | null => {
  let found: UsageLimitShare | null = null;
  for (const limit of usageLimitShares(usage)) {
    if (limit.share < atShare - 1e-9) continue;
    if (!found || (limit.resetsAt ?? Infinity) > (found.resetsAt ?? Infinity)) found = limit;
  }
  return found;
};

/**
 * The one limit to show when there's room for a single bar: the most used, the
 * later reset winning a tie, so someone near their 5-hour limit doesn't see a
 * near-empty month. The monthly allowance (Free's one-time one) when none is used.
 */
export const mostUsedUsageLimit = (usage: UsageWindows): UsageLimitShare | null => {
  let found: UsageLimitShare | null = null;
  for (const limit of usageLimitShares(usage)) {
    if (
      !found ||
      limit.share > found.share + 1e-9 ||
      (Math.abs(limit.share - found.share) <= 1e-9 && limit.share > 0 && (limit.resetsAt ?? Infinity) > (found.resetsAt ?? Infinity))
    ) {
      found = limit;
    }
  }
  return found;
};

export type PlanBudget = {
  rollingUsd: number;
  rollingWindowHours: number;
  weeklyUsd: number;
  monthlyUsd: number;
  oneTimeUsd?: number;
};

export type PlanDefinition = {
  id: BillingPlan;
  label: string;
  monthlyPriceCents: number;
  currency: "usd";
  interval: "month" | null;
  budget: PlanBudget;
  emailOnlyBudgetShare?: number;
  cloudContainers: boolean;
  mediaGeneration: boolean;
  limits: {
    modelRequestsAtOnce: number;
    modelRequestsPerMinute: number;
    modelBudgetChunkUsd: number;
    /**
     * The least a session capability gets while the plan has that much left:
     * one long request on the plan's main-chat model must fit in it, so a
     * capability sized at a quarter of what's left can't refuse it near a limit.
     */
    modelHoldFloorUsd: number;
    /** Drive is limited by total size only; there is no per-plan file count. */
    driveBytes: number;
    driveFileBytes: number;
    crewPreviewBytes: number;
    scheduleFiresPerDay: number;
    readAloudCharsPerDay: number;
  };
  tagline: string;
  includes: readonly string[];
};

/**
 * Request-count limits are sized for agent work, not one-shot chat: Stella's
 * default model streams ~300 tokens/s and a turn with tasks fans out into
 * dozens of tool-loop model calls a minute. Spend is capped by `budget`, so
 * these only stop runaway clients, never normal use before the budget.
 */
const MODEL_REQUESTS_AT_ONCE = { free: 96, paid: 128 } as const;

const MB = 1024 * 1024;
const GB = 1024 * MB;
const TB = 1024 * GB;

/** "2 TB", "500 GB", "2 GB", "25 MB": plan storage sizes as people read them. */
export const formatStorageSize = (bytes: number): string => {
  const unit = (size: number, label: string) => `${Math.round((bytes / size) * 10) / 10} ${label}`;
  if (bytes >= TB) return unit(TB, "TB");
  if (bytes >= GB) return unit(GB, "GB");
  return unit(MB, "MB");
};

const DRIVE_BYTES = {
  free: 2 * GB,
  plus: 100 * GB,
  pro: 500 * GB,
  max: 2 * TB,
} as const;

const driveLine = (plan: keyof typeof DRIVE_BYTES): string =>
  `${formatStorageSize(DRIVE_BYTES[plan])} of Drive storage`;

/**
 * What every paid plan gives. All of it draws on the plan's one budget, so the
 * cards name no per-feature allowance (no voice minutes): Pro and Max are
 * stated as multiples of Plus's budget, which hold for any mix of use.
 */
const PAID_PLAN_INCLUDES = [
  "Stella's models included",
  "Live voice included",
  "Image, video, music and 3D included",
  "Cloud included, so tasks keep running with your computer off",
] as const;

/** Every paid plan: a quarter of its monthly allowance per 5 hours, half per week. */
const paidBudget = (monthlyUsd: number): PlanBudget => ({
  rollingUsd: Math.round(monthlyUsd * 0.25 * 100) / 100,
  rollingWindowHours: 5,
  weeklyUsd: Math.round(monthlyUsd * 0.5 * 100) / 100,
  monthlyUsd,
});

export const PLAN_CATALOG: Readonly<Record<BillingPlan, PlanDefinition>> = {
  free: {
    id: "free",
    label: "Free",
    monthlyPriceCents: 0,
    currency: "usd",
    interval: null,
    budget: {
      rollingUsd: 0.5,
      rollingWindowHours: 5,
      weeklyUsd: 0.5,
      monthlyUsd: 0.5,
      oneTimeUsd: 0.5,
    },
    emailOnlyBudgetShare: 0.4,
    cloudContainers: false,
    mediaGeneration: false,
    limits: {
      modelRequestsAtOnce: MODEL_REQUESTS_AT_ONCE.free,
      modelRequestsPerMinute: 360,
      modelBudgetChunkUsd: 0.25,
      // Muse Ember, a signed-in account's Stella model: ~200K tokens of uncached input ($0.10/M).
      modelHoldFloorUsd: 0.02,
      driveBytes: DRIVE_BYTES.free,
      driveFileBytes: 25 * MB,
      crewPreviewBytes: 250 * MB,
      scheduleFiresPerDay: 24,
      readAloudCharsPerDay: 60_000,
    },
    tagline: "Try Stella",
    includes: [
      "One-time trial of Stella's models",
      "Dictation and read-aloud",
      "Bring your own models and keys",
      driveLine("free"),
    ],
  },
  plus: {
    id: "plus",
    label: "Plus",
    monthlyPriceCents: 2_000,
    currency: "usd",
    interval: "month",
    budget: paidBudget(20),
    cloudContainers: true,
    mediaGeneration: true,
    limits: {
      modelRequestsAtOnce: MODEL_REQUESTS_AT_ONCE.paid,
      modelRequestsPerMinute: 600,
      modelBudgetChunkUsd: 1,
      // Terra: ~200K tokens of uncached input with a 16K-token reply.
      modelHoldFloorUsd: 0.3,
      driveBytes: DRIVE_BYTES.plus,
      driveFileBytes: 100 * MB,
      crewPreviewBytes: 1 * GB,
      scheduleFiresPerDay: 60,
      readAloudCharsPerDay: 300_000,
    },
    tagline: "Smarter Stella",
    includes: [...PAID_PLAN_INCLUDES, driveLine("plus")],
  },
  pro: {
    id: "pro",
    label: "Pro",
    monthlyPriceCents: 5_000,
    currency: "usd",
    interval: "month",
    budget: paidBudget(50),
    cloudContainers: true,
    mediaGeneration: true,
    limits: {
      modelRequestsAtOnce: MODEL_REQUESTS_AT_ONCE.paid,
      modelRequestsPerMinute: 1_000,
      modelBudgetChunkUsd: 2,
      modelHoldFloorUsd: 0.3,
      driveBytes: DRIVE_BYTES.pro,
      driveFileBytes: 250 * MB,
      crewPreviewBytes: 5 * GB,
      scheduleFiresPerDay: 120,
      readAloudCharsPerDay: 1_000_000,
    },
    tagline: "Smarter Stella, more use",
    includes: ["2.5x the usage of Plus", "Run many tasks at once", ...PAID_PLAN_INCLUDES, driveLine("pro")],
  },
  max: {
    id: "max",
    label: "Max",
    monthlyPriceCents: 10_000,
    currency: "usd",
    interval: "month",
    budget: paidBudget(100),
    cloudContainers: true,
    mediaGeneration: true,
    limits: {
      modelRequestsAtOnce: MODEL_REQUESTS_AT_ONCE.paid,
      modelRequestsPerMinute: 1_500,
      modelBudgetChunkUsd: 4,
      modelHoldFloorUsd: 0.3,
      driveBytes: DRIVE_BYTES.max,
      driveFileBytes: 500 * MB,
      crewPreviewBytes: 10 * GB,
      scheduleFiresPerDay: 240,
      readAloudCharsPerDay: 2_000_000,
    },
    tagline: "Smarter Stella, highest use",
    includes: ["5x the usage of Plus", ...PAID_PLAN_INCLUDES, driveLine("max")],
  },
};

export const PLAN_ORDER: readonly BillingPlan[] = BILLING_PLANS;

export const planRank = (plan: BillingPlan): number => PLAN_ORDER.indexOf(plan);

export const nextPlanUp = (plan: BillingPlan): PaidBillingPlan | null => {
  const next = PLAN_ORDER[planRank(plan) + 1];
  return next && isPaidBillingPlan(next) ? next : null;
};

export const planLabel = (plan: unknown): string => PLAN_CATALOG[normalizeBillingPlan(plan)].label;

export const formatPlanPrice = (cents: number): string =>
  cents % 100 === 0 ? `$${cents / 100}` : `$${(cents / 100).toFixed(2)}`;

export const BUDGET_COVERS = [
  "Stella's models",
  "Tasks Stella works on for you",
  "Image, video, music and 3D",
  "Voice, read-aloud and dictation",
  "Web search, maps and the cloud browser",
  "Hosted apps and previews",
] as const;

export const INCLUDED_IN_EVERY_PLAN = [
  "Desktop, web and mobile apps",
  "Change Stella by asking it",
  "Work with your files and apps",
  "Use your own Claude, ChatGPT or Gemini plan",
  "Bring your own models and keys",
  "Top up with extra credit anytime",
] as const;
