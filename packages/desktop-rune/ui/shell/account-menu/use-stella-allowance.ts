import { outLimitCopy } from "@stella/contracts/billing-usage-copy";
import { isPaidBillingPlan, nextPlanUp, normalizeBillingPlan, PLAN_CATALOG } from "@stella/contracts/billing-plans";
import { useAuthSessionState } from "@/global/auth/hooks/use-auth-session-state";
import { useBackendValue } from "@/platform/backend/use-backend-view";
import { useSelfHostedServer, useServerFeature } from "@/platform/backend/server-discovery";

const NONE_LEFT_USD = 0.0001;

export type StellaAllowance = {
  shown: boolean;
  signedIn: boolean;
  planLabel?: string;
  paid: boolean;
  topPlan: boolean;
  plansOpen: boolean;
  /** Percent, for the plan's month or the one-time free usage. */
  left?: number;
  usedUp: boolean;
  backAt?: number;
  onCredit: boolean;
};

export function useStellaAllowance(): StellaAllowance {
  const { hasConnectedAccount } = useAuthSessionState();
  const selfHosted = Boolean(useSelfHostedServer());
  const managedModels = useServerFeature("managedModels");
  const status = useBackendValue("billing.status", hasConnectedAccount ? {} : "skip");
  const shown = !hasConnectedAccount || managedModels;
  const base = { shown, signedIn: hasConnectedAccount, plansOpen: hasConnectedAccount && !selfHosted, paid: false, topPlan: false, usedUp: false, onCredit: false };
  if (!hasConnectedAccount || !status || selfHosted) return base;
  const plan = normalizeBillingPlan(status.plan);
  const known = { ...base, planLabel: PLAN_CATALOG[plan].label, paid: isPaidBillingPlan(plan), topPlan: nextPlanUp(plan) === null };
  const usage = status.usage;
  if (!usage || status.usagePolicy.kind !== "managed_cost") return known;
  const once = plan === "free" && usage.lifetimeLimitUsd !== null;
  const limit = once ? (usage.lifetimeLimitUsd ?? 0) : usage.monthlyLimitUsd;
  const used = once ? usage.lifetimeUsedUsd : usage.monthlyUsedUsd;
  const left = limit > 0 ? Math.min(100, Math.max(0, (1 - used / limit) * 100)) : 0;
  const usedUp = typeof usage.availableUsd === "number" && usage.availableUsd <= NONE_LEFT_USD;
  const backAt = usedUp && !once ? (outLimitCopy(status, (key) => key)?.resetsAt ?? undefined) : undefined;
  return { ...known, left, usedUp, onCredit: !usedUp && left <= 0 && status.credits.balanceUsd > 0, ...(backAt ? { backAt } : {}) };
}