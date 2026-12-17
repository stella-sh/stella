export const BILLING_PLANS = ["free", "plus", "pro", "max"] as const;
export type BillingPlan = (typeof BILLING_PLANS)[number];

export const PAID_BILLING_PLANS = ["plus", "pro", "max"] as const;
export type PaidBillingPlan = (typeof PAID_BILLING_PLANS)[number];

export const isBillingPlan = (value: unknown): value is BillingPlan =>
  typeof value === "string" && (BILLING_PLANS as readonly string[]).includes(value);

export const isPaidBillingPlan = (value: unknown): value is PaidBillingPlan =>
  typeof value === "string" && (PAID_BILLING_PLANS as readonly string[]).includes(value);

export const PAYING_SUBSCRIPTION_STATUSES: ReadonlySet<string> = new Set(["active", "trialing", "past_due", "complimentary"]);

export const normalizeBillingPlan = (value: unknown): BillingPlan => {
  if (isBillingPlan(value)) return value;
  if (value === "go" || value === "go_fallback") return "plus";
  if (value === "pro_fallback") return "pro";
  return "free";
};

export const LIGHTER_MODEL_AT_USED_SHARE = 0.85;

export type UsageLimitKind = "rolling" | "weekly" | "monthly" | "lifetime";

type UsageLimitShare = {
  kind: UsageLimitKind;
  share: number;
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

const usageLimitShares = (usage: UsageWindows): UsageLimitShare[] => {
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

export const limitingUsageLimit = (usage: UsageWindows, atShare: number): UsageLimitShare | null => {
  let found: UsageLimitShare | null = null;
  for (const limit of usageLimitShares(usage)) {
    if (limit.share < atShare - 1e-9) continue;
    if (!found || (limit.resetsAt ?? Infinity) > (found.resetsAt ?? Infinity)) found = limit;
  }
  return found;
};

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
    modelHoldFloorUsd: number;
    driveBytes: number;
    driveFileBytes: number;
    crewPreviewBytes: number;
    scheduleFiresPerDay: number;
    readAloudCharsPerDay: number;
  };
  tagline: string;
  includes: readonly string[];
};

const MODEL_REQUESTS_AT_ONCE = { free: 96, paid: 128 } as const;

const MB = 1024 * 1024;
const GB = 1024 * MB;
const TB = 1024 * GB;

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

const gpuLine = "Cloud GPUs at cost, billed per second";

const PAID_PLAN_INCLUDES = [
  "Stella's models included",
  "Live voice included",
  "Image, video, music and 3D included",
  "Cloud included, so tasks keep running with your computer off",
  gpuLine,
] as const;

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
      gpuLine,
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
      modelHoldFloorUsd: 0.3,
      driveBytes: DRIVE_BYTES.plus,
      driveFileBytes: 100 * MB,
      crewPreviewBytes: 1 * GB,
      scheduleFiresPerDay: 60,
      readAloudCharsPerDay: 300_000,
    },
    tagline: "More use, plus cloud tasks and live voice",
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
    tagline: "A lot more use",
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
    tagline: "The most use",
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
  "Hosted sites and previews",
  "Cloud GPUs at provider cost, billed per second",
] as const;

export const INCLUDED_IN_EVERY_PLAN = [
  "Desktop, web and mobile apps",
  "Change Stella by asking it",
  "Work with your files and apps",
  "Use your own Claude, ChatGPT or Gemini plan",
  "Bring your own models and keys",
  "Cloud GPUs use plan usage first, then credits",
  "Top up with extra credit anytime",
] as const;
