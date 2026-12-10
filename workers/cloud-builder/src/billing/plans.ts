import type {
  BillingPlan,
  BillingPlanConfig,
  CloudSandboxAccess,
  PaidBillingPlan,
} from "@stella/contracts/backend/billing";
import {
  BILLING_PLANS,
  LEGACY_BILLING_PLANS,
  PAID_BILLING_PLANS,
  PLAN_CATALOG,
  type PlanBudget,
  type PlanDefinition,
} from "@stella/contracts/billing-plans";

export type PlanCatalog = Record<BillingPlan, BillingPlanConfig>;

export type BillingConfig = {
  enabled: boolean;
  plans: PlanCatalog;
  freeEmailAllowanceShare: number;
  /** Price ids by plan; "" when that plan's price isn't configured (Stella Cloud before STRIPE_PRICE_CLOUD is set). */
  stripePrices: Record<PaidBillingPlan, string>;
  /**
   * The staged-rollout hold: true while `STELLA_HOSTED_MODELS=everyone`, which keeps Stella's hosted models (the Free
   * allowance, the signed-out trial and its search) the way they were before they were retired, for apps that haven't
   * updated yet. Unset (the default) = retired: only paying legacy plans and pre-change credit reach them.
   */
  hostedModelsForEveryone: boolean;
};

/** The rollout switch's only value that keeps hosted models open to non-legacy accounts. Anything else = retired. */
export const HOSTED_MODELS_FOR_EVERYONE = "everyone";

export const hostedModelsForEveryone = (env: Cloudflare.Env): boolean =>
  reader(env)("STELLA_HOSTED_MODELS")?.toLowerCase() === HOSTED_MODELS_FOR_EVERYONE;

/**
 * Free's allowance of Stella's hosted models before they were retired: $0.50 once, 40% of it for email-only accounts.
 * Used only while the rollout switch holds hosted models open (the catalog's Free plan has none).
 */
const LEGACY_FREE_BUDGET: PlanBudget = {
  rollingUsd: 0.5,
  rollingWindowHours: 5,
  weeklyUsd: 0.5,
  monthlyUsd: 0.5,
  oneTimeUsd: 0.5,
};
const LEGACY_FREE_EMAIL_ONLY_SHARE = 0.4;

/**
 * The Billing Portal configuration (a `bpc_` id) whose only change is the switch from a legacy plan to Stella Cloud.
 * Kept apart from the default configuration so the everyday portal still offers no plan changes. Unset = Stripe's
 * default configuration, which then has to allow subscription updates for the switch to open.
 */
export const stripeSwitchPortalConfig = (env: Cloudflare.Env): string | undefined =>
  reader(env)("STRIPE_PORTAL_CONFIG_SWITCH") || undefined;

export class BillingConfigError extends Error {}

type EnvReader = (name: string) => string | undefined;

const reader = (env: Cloudflare.Env): EnvReader => {
  const values = env as unknown as Record<string, unknown>;
  return (name) => {
    const value = values[name];
    return typeof value === "string" && value.trim() ? value.trim() : undefined;
  };
};

const planConfig = (definition: PlanDefinition): BillingPlanConfig => ({
  label: definition.label,
  monthlyPriceCents: definition.monthlyPriceCents,
  rollingLimitUsd: definition.budget.rollingUsd,
  rollingWindowHours: definition.budget.rollingWindowHours,
  weeklyLimitUsd: definition.budget.weeklyUsd,
  monthlyLimitUsd: definition.budget.monthlyUsd,
  ...(definition.budget.oneTimeUsd !== undefined ? { lifetimeLimitUsd: definition.budget.oneTimeUsd } : {}),
  cloudSandbox: { enabled: definition.cloudContainers } satisfies CloudSandboxAccess,
  mediaGeneration: definition.mediaGeneration,
  includes: definition.includes,
});

const STRIPE_PRICE_SECRETS: Record<PaidBillingPlan, string> = {
  cloud: "STRIPE_PRICE_CLOUD",
  plus: "STRIPE_PRICE_PLUS",
  pro: "STRIPE_PRICE_PRO",
  max: "STRIPE_PRICE_MAX",
};

/**
 * Billing is on when the Stripe key and the legacy plans' prices are set: those keep existing subscriptions resolving.
 * STRIPE_PRICE_CLOUD is not one of the switches, so a deploy that lands before it is set keeps billing working and only
 * refuses Stella Cloud checkouts until it is.
 */
const BILLING_SWITCHES = [
  "STRIPE_SECRET_KEY",
  ...LEGACY_BILLING_PLANS.map((plan) => STRIPE_PRICE_SECRETS[plan]),
] as const;

const OPEN_LIMIT_USD = 1_000_000;
const openPlan = (definition: PlanDefinition): BillingPlanConfig => ({
  ...planConfig(definition),
  rollingLimitUsd: OPEN_LIMIT_USD,
  weeklyLimitUsd: OPEN_LIMIT_USD,
  monthlyLimitUsd: OPEN_LIMIT_USD,
  cloudSandbox: { enabled: true },
  mediaGeneration: true,
});

const openPlans = (): PlanCatalog => {
  const plans = {} as PlanCatalog;
  for (const plan of BILLING_PLANS) {
    const { lifetimeLimitUsd: _lifetime, ...open } = openPlan(PLAN_CATALOG[plan]);
    plans[plan] = open;
  }
  return plans;
};

const OPEN_BILLING_CONFIG: BillingConfig = {
  enabled: false,
  plans: openPlans(),
  freeEmailAllowanceShare: 1,
  stripePrices: { cloud: "", plus: "", pro: "", max: "" },
  hostedModelsForEveryone: true,
};

const loadBillingConfig = (env: Cloudflare.Env): BillingConfig => {
  const read = reader(env);
  if (read("STELLA_OWNER_MODE") === "1" || BILLING_SWITCHES.every((name) => read(name) === undefined)) {
    return OPEN_BILLING_CONFIG;
  }
  const missing = BILLING_SWITCHES.filter((name) => read(name) === undefined);
  if (missing.length > 0) {
    throw new BillingConfigError(`Missing billing secret ${missing.join(", ")}.`);
  }
  const forEveryone = hostedModelsForEveryone(env);
  const plans = {} as PlanCatalog;
  for (const plan of BILLING_PLANS) plans[plan] = planConfig(PLAN_CATALOG[plan]);
  if (forEveryone) plans.free = planConfig({ ...PLAN_CATALOG.free, budget: LEGACY_FREE_BUDGET });
  const stripePrices = {} as Record<PaidBillingPlan, string>;
  for (const plan of PAID_BILLING_PLANS) stripePrices[plan] = read(STRIPE_PRICE_SECRETS[plan]) ?? "";
  return {
    enabled: true,
    plans,
    freeEmailAllowanceShare: forEveryone ? LEGACY_FREE_EMAIL_ONLY_SHARE : 1,
    stripePrices,
    hostedModelsForEveryone: forEveryone,
  };
};

let cached: { env: Cloudflare.Env; config: BillingConfig } | undefined;

export const billingMetered = (env: Cloudflare.Env): boolean => {
  try {
    return billingConfig(env).enabled;
  } catch {
    return false;
  }
};

export const billingConfig = (env: Cloudflare.Env): BillingConfig => {
  if (cached?.env === env) return cached.config;
  const config = loadBillingConfig(env);
  cached = { env, config };
  return config;
};

const sharedPriceIds = (config: BillingConfig): ReadonlySet<string> => {
  const seen = new Set<string>();
  const shared = new Set<string>();
  for (const plan of PAID_BILLING_PLANS) {
    const id = config.stripePrices[plan];
    if (!id) continue;
    if (seen.has(id)) shared.add(id);
    seen.add(id);
  }
  return shared;
};

export const planForStripePrice = (
  config: BillingConfig,
  priceId: string | null | undefined,
): PaidBillingPlan | null => {
  if (!priceId || !config.enabled) return null;
  if (sharedPriceIds(config).has(priceId)) {
    console.error(JSON.stringify({ level: "error", event: "billing_stripe_price_shared", priceId }));
    return null;
  }
  for (const plan of PAID_BILLING_PLANS) {
    if (config.stripePrices[plan] === priceId) return plan;
  }
  return null;
};

type StripePrice = {
  id: string;
  active: boolean;
  currency: string;
  unit_amount: number | null;
  type: string;
  recurring?: { interval?: string; interval_count?: number; usage_type?: string } | null;
};

export class StripePriceMismatchError extends Error {}

const PRICE_CHECK_TTL_MS = 10 * 60_000;
const verifiedPrices = new Map<string, number>();

export const priceMismatch = (plan: PaidBillingPlan, price: StripePrice): string | null => {
  const definition = PLAN_CATALOG[plan];
  if (!price.active) return `${price.id} is archived`;
  if (price.type !== "recurring") return `${price.id} is not recurring`;
  if (price.currency.toLowerCase() !== definition.currency) return `${price.id} is in ${price.currency}`;
  if (price.unit_amount !== definition.monthlyPriceCents) {
    return `${price.id} is ${price.unit_amount} cents, ${definition.label} is ${definition.monthlyPriceCents}`;
  }
  if (price.recurring?.interval !== definition.interval || (price.recurring?.interval_count ?? 1) !== 1) {
    return `${price.id} bills every ${price.recurring?.interval_count ?? 1} ${price.recurring?.interval}`;
  }
  if (price.recurring?.usage_type && price.recurring.usage_type !== "licensed") {
    return `${price.id} is metered`;
  }
  return null;
};

export const verifyStripePrice = async (
  env: Cloudflare.Env,
  config: BillingConfig,
  plan: PaidBillingPlan,
): Promise<string> => {
  const priceId = config.stripePrices[plan];
  if (!priceId) {
    console.error(JSON.stringify({ level: "error", event: "billing_stripe_price_missing", plan }));
    throw new StripePriceMismatchError(`STRIPE_PRICE_${plan.toUpperCase()} is not set`);
  }
  if (sharedPriceIds(config).has(priceId)) {
    throw new StripePriceMismatchError(`STRIPE_PRICE_${plan.toUpperCase()} ${priceId} is also another plan's price`);
  }
  const cacheKey = `${plan}:${priceId}`;
  const checked = verifiedPrices.get(cacheKey);
  if (checked !== undefined && Date.now() - checked < PRICE_CHECK_TTL_MS) return priceId;
  const { stripeRequest, StripeError } = await import("./stripe.js");
  let price: StripePrice;
  try {
    price = await stripeRequest<StripePrice>(env, "GET", `/prices/${encodeURIComponent(priceId)}`);
  } catch (error) {
    if (error instanceof StripeError && error.status === 404) {
      throw new StripePriceMismatchError(`STRIPE_PRICE_${plan.toUpperCase()} ${priceId} does not exist`);
    }
    throw error;
  }
  const mismatch = priceMismatch(plan, price);
  if (mismatch) {
    console.error(JSON.stringify({ event: "billing_stripe_price_mismatch", plan, priceId, mismatch }));
    throw new StripePriceMismatchError(mismatch);
  }
  verifiedPrices.set(cacheKey, Date.now());
  return priceId;
};
