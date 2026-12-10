/**
 * Stella is free and runs on the user's own AI. The one plan sold is Stella Cloud ("cloud"), for what costs Stella
 * money to run. Plus, Pro and Max are no longer sold: whoever subscribes to one keeps it unchanged, Stella's hosted
 * models included, for as long as the subscription lasts.
 */
export const BILLING_PLANS = ["free", "cloud", "plus", "pro", "max"] as const;
export type BillingPlan = (typeof BILLING_PLANS)[number];

export const PAID_BILLING_PLANS = ["cloud", "plus", "pro", "max"] as const;
export type PaidBillingPlan = (typeof PAID_BILLING_PLANS)[number];

/** Plans a new checkout can start. */
export const SOLD_BILLING_PLANS = ["cloud"] as const;
export type SoldBillingPlan = (typeof SOLD_BILLING_PLANS)[number];

/** Plans kept only for the people already subscribed to them. */
export const LEGACY_BILLING_PLANS = ["plus", "pro", "max"] as const;
export type LegacyBillingPlan = (typeof LEGACY_BILLING_PLANS)[number];

export const isBillingPlan = (value: unknown): value is BillingPlan =>
  typeof value === "string" && (BILLING_PLANS as readonly string[]).includes(value);

export const isPaidBillingPlan = (value: unknown): value is PaidBillingPlan =>
  typeof value === "string" && (PAID_BILLING_PLANS as readonly string[]).includes(value);

export const isSoldBillingPlan = (value: unknown): value is SoldBillingPlan =>
  typeof value === "string" && (SOLD_BILLING_PLANS as readonly string[]).includes(value);

export const isLegacyBillingPlan = (value: unknown): value is LegacyBillingPlan =>
  typeof value === "string" && (LEGACY_BILLING_PLANS as readonly string[]).includes(value);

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
  /** False for a plan that is no longer sold; its subscribers keep it. */
  sold: boolean;
  /** Stella's own hosted models. Only the legacy plans have them; every other account runs on its own AI. */
  hostedModels: boolean;
  cloudContainers: boolean;
  mediaGeneration: boolean;
  liveVoice: boolean;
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
  cloud: 200 * GB,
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
const LEGACY_PLAN_INCLUDES = [
  "Stella's models included",
  "Live voice included",
  "Image, video, music and 3D included",
  "Cloud included, so tasks keep running with your computer off",
] as const;

const LEGACY_PLAN_TAGLINE = "No longer sold. Yours for as long as you stay subscribed.";

/**
 * What Stella Cloud's monthly allowance is capped at, in what Stella pays its providers. Sized so the worst case
 * (allowance spent, 200 GB of Drive full, fixed infra, card, tax-handling and foreign-card fees, one step of overrun
 * per lane) still leaves about $2 of the $20: at $12 that case lost a few cents.
 */
export const STELLA_CLOUD_MONTHLY_COST_CAP_USD = 10;

const NO_BUDGET: PlanBudget = { rollingUsd: 0, rollingWindowHours: 5, weeklyUsd: 0, monthlyUsd: 0, oneTimeUsd: 0 };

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
    sold: true,
    hostedModels: false,
    budget: NO_BUDGET,
    cloudContainers: false,
    mediaGeneration: false,
    liveVoice: false,
    limits: {
      modelRequestsAtOnce: MODEL_REQUESTS_AT_ONCE.free,
      modelRequestsPerMinute: 360,
      modelBudgetChunkUsd: 0.25,
      // DeepSeek V4.1 Flash 1017 on DeepInfra: ~200K tokens of uncached input.
      modelHoldFloorUsd: 0.02,
      driveBytes: DRIVE_BYTES.free,
      driveFileBytes: 25 * MB,
      crewPreviewBytes: 250 * MB,
      scheduleFiresPerDay: 24,
      readAloudCharsPerDay: 60_000,
    },
    tagline: "Stella on your own AI",
    includes: [
      "The whole app on desktop, phone and web",
      "Runs on your Claude, ChatGPT or Gemini plan, an API key or a local model",
      "Messages, shared Views and Apps",
      driveLine("free"),
    ],
  },
  cloud: {
    id: "cloud",
    label: "Stella Cloud",
    monthlyPriceCents: 2_000,
    currency: "usd",
    interval: "month",
    sold: true,
    hostedModels: false,
    budget: paidBudget(STELLA_CLOUD_MONTHLY_COST_CAP_USD),
    cloudContainers: true,
    mediaGeneration: true,
    liveVoice: true,
    limits: {
      modelRequestsAtOnce: MODEL_REQUESTS_AT_ONCE.paid,
      modelRequestsPerMinute: 600,
      modelBudgetChunkUsd: 1,
      modelHoldFloorUsd: 0.3,
      driveBytes: DRIVE_BYTES.cloud,
      driveFileBytes: 100 * MB,
      crewPreviewBytes: 1 * GB,
      scheduleFiresPerDay: 60,
      readAloudCharsPerDay: 300_000,
    },
    tagline: "Stella keeps working with your computer off",
    includes: [
      "Tasks and schedules run in the cloud on your own AI",
      driveLine("cloud"),
      "Live voice",
      "Image, video, music and 3D",
    ],
  },
  plus: {
    id: "plus",
    label: "Plus",
    monthlyPriceCents: 2_000,
    currency: "usd",
    interval: "month",
    sold: false,
    hostedModels: true,
    budget: paidBudget(20),
    cloudContainers: true,
    mediaGeneration: true,
    liveVoice: true,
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
    tagline: LEGACY_PLAN_TAGLINE,
    includes: [...LEGACY_PLAN_INCLUDES, driveLine("plus")],
  },
  pro: {
    id: "pro",
    label: "Pro",
    monthlyPriceCents: 5_000,
    currency: "usd",
    interval: "month",
    sold: false,
    hostedModels: true,
    budget: paidBudget(50),
    cloudContainers: true,
    mediaGeneration: true,
    liveVoice: true,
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
    tagline: LEGACY_PLAN_TAGLINE,
    includes: ["2.5x the usage of Plus", "Run many tasks at once", ...LEGACY_PLAN_INCLUDES, driveLine("pro")],
  },
  max: {
    id: "max",
    label: "Max",
    monthlyPriceCents: 10_000,
    currency: "usd",
    interval: "month",
    sold: false,
    hostedModels: true,
    budget: paidBudget(100),
    cloudContainers: true,
    mediaGeneration: true,
    liveVoice: true,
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
    tagline: LEGACY_PLAN_TAGLINE,
    includes: ["5x the usage of Plus", ...LEGACY_PLAN_INCLUDES, driveLine("max")],
  },
};

export const PLAN_ORDER: readonly BillingPlan[] = BILLING_PLANS;

/** The plans a pricing page lists: what anyone can pick today. */
export const SOLD_PLAN_ORDER: readonly BillingPlan[] = BILLING_PLANS.filter((plan) => PLAN_CATALOG[plan].sold);

export const planRank = (plan: BillingPlan): number => PLAN_ORDER.indexOf(plan);

/** The plan to offer someone who needs more than `plan` gives. Only Free has one: Stella Cloud. */
export const nextPlanUp = (plan: BillingPlan): SoldBillingPlan | null => (plan === "free" ? "cloud" : null);

export const planHasHostedModels = (plan: unknown): boolean => PLAN_CATALOG[normalizeBillingPlan(plan)].hostedModels;

export const planLabel = (plan: unknown): string => PLAN_CATALOG[normalizeBillingPlan(plan)].label;

export const formatPlanPrice = (cents: number): string =>
  cents % 100 === 0 ? `$${cents / 100}` : `$${(cents / 100).toFixed(2)}`;

/** What Stella Cloud's monthly allowance pays for. */
export const BUDGET_COVERS = [
  "Tasks that run in the cloud",
  "Image, video, music and 3D",
  "Live voice and read-aloud",
  "Web search, maps and the cloud browser",
  "Hosted apps and previews",
] as const;

/** What a legacy plan's allowance pays for: Stella Cloud's list plus Stella's hosted models. */
export const LEGACY_BUDGET_COVERS = ["Stella's models", ...BUDGET_COVERS] as const;

export const INCLUDED_IN_EVERY_PLAN = [
  "Desktop, web and mobile apps",
  "Change Stella by asking it",
  "Work with your files and apps",
  "Use your own Claude, ChatGPT or Gemini plan",
  "Bring your own API keys and local models",
  "Messages, shared Views and Apps",
] as const;
