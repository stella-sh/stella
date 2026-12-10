import {
  BUDGET_COVERS,
  INCLUDED_IN_EVERY_PLAN,
  LEGACY_BUDGET_COVERS,
  PAID_BILLING_PLANS,
  PLAN_CATALOG,
  PLAN_ORDER,
  SOLD_PLAN_ORDER,
  formatPlanPrice,
  isLegacyBillingPlan,
  isPaidBillingPlan,
  isSoldBillingPlan,
  nextPlanUp,
  normalizeBillingPlan,
  planLabel,
  planRank,
  type BillingPlan,
  type LegacyBillingPlan,
  type PaidBillingPlan,
  type PlanDefinition,
} from "@stella/contracts/billing-plans";

export {
  BUDGET_COVERS,
  INCLUDED_IN_EVERY_PLAN,
  LEGACY_BUDGET_COVERS,
  PAID_BILLING_PLANS,
  PLAN_CATALOG,
  PLAN_ORDER,
  SOLD_PLAN_ORDER,
  formatPlanPrice,
  isLegacyBillingPlan,
  isPaidBillingPlan,
  isSoldBillingPlan,
  nextPlanUp,
  normalizeBillingPlan,
  planLabel,
  planRank,
  type BillingPlan,
  type LegacyBillingPlan,
  type PaidBillingPlan,
  type PlanDefinition,
};

/** The one paid plan on sale. */
export const CLOUD_PLAN = "cloud" as const satisfies BillingPlan;

export const formatUsd = (usd: number): string =>
  Number.isInteger(usd) ? `$${usd}` : `$${usd.toFixed(2)}`;

export const planPriceLabel = (plan: BillingPlan): string => {
  const def = PLAN_CATALOG[plan];
  return def.interval ? `${formatPlanPrice(def.monthlyPriceCents)}/mo` : formatPlanPrice(0);
};

/** "Stella Cloud ($20 a month)": how running text names the paid plan. */
export const CLOUD_PRICE_TEXT = `${PLAN_CATALOG.cloud.label} (${formatPlanPrice(PLAN_CATALOG.cloud.monthlyPriceCents)} a month)`;

export const planSummary = (plan: BillingPlan): string => {
  const def = PLAN_CATALOG[plan];
  return `${def.label} — ${def.interval ? planPriceLabel(plan) : "$0"}, ${def.tagline.toLowerCase()}`;
};