import { PLAN_CATALOG, formatStorageSize, type BillingPlan } from "@stella/contracts/billing-plans";

/**
 * Values the translated plan feature lines (`pricing.plans.<id>.includes`) take as
 * placeholders, read from PLAN_CATALOG so a translation can't drift from the plan:
 * `{drive}` is the plan's Drive storage ("2 GB"), `{multiple}` its usage relative
 * to Plus ("2.5", written as "{multiple}x the usage of Plus").
 */
export function planIncludeParams(id: BillingPlan): { drive: string; multiple: string } {
  const plan = PLAN_CATALOG[id];
  return {
    drive: formatStorageSize(plan.limits.driveBytes),
    multiple: String(plan.budget.monthlyUsd / PLAN_CATALOG.plus.budget.monthlyUsd),
  };
}