import { PLAN_CATALOG, formatStorageSize, type BillingPlan } from "@stella/contracts/billing-plans";

/**
 * Values the translated plan feature lines (`pricing.plans.<id>.includes`) take as
 * placeholders, read from PLAN_CATALOG so a translation can't drift from the plan:
 * `{drive}` is the plan's Drive storage ("2 GB").
 */
export function planIncludeParams(id: BillingPlan): { drive: string } {
  return { drive: formatStorageSize(PLAN_CATALOG[id].limits.driveBytes) };
}