import type { IdentityLevel } from "../gateway/api.js";

import type { BillingPlan, PaidBillingPlan } from "../billing-plans.js";
import type { StellaUsageLimit } from "../stella-usage-limit.js";
import type { AccountStanding } from "../account-standing.js";

export type { BillingPlan, PaidBillingPlan } from "../billing-plans.js";

export type CloudSandboxAccess = {
  enabled: boolean;
};

export const CLOUD_SANDBOX_SUBSCRIPTION_REQUIRED_MESSAGE =
  "Running in the cloud needs a Stella subscription.";

export type BillingPlanConfig = {
  label: string;
  monthlyPriceCents: number;
  rollingLimitUsd: number;
  rollingWindowHours: number;
  weeklyLimitUsd: number;
  monthlyLimitUsd: number;
  lifetimeLimitUsd?: number;
  cloudSandbox: CloudSandboxAccess;
  mediaGeneration: boolean;
  includes: readonly string[];
};

export type BillingUsage = {
  rollingUsedUsd: number;
  rollingLimitUsd: number;
  weeklyUsedUsd: number;
  weeklyLimitUsd: number;
  monthlyUsedUsd: number;
  monthlyLimitUsd: number;
  lifetimeUsedUsd: number;
  lifetimeLimitUsd: number | null;
  /**
   * The 5-hour window's end while it runs. While it is idle (it starts with the next use) this is
   * the end of the last window, in the past, or 0 if it never ran. Stable between re-reads: the
   * live value only changes when usage or the account does.
   */
  rollingResetsAt: number;
  weeklyResetsAt: number;
  /** End of the current billing month: a paid plan's period, else the UTC calendar month. */
  monthlyResetsAt: number;
  reservedUsd: number;
  availableUsd: number | null;
  lighterModelUntil?: number | null;
};

export type BillingStatus = {
  authenticated: boolean;
  isAnonymous: boolean;
  identityLevel: IdentityLevel;
  plan: BillingPlan;
  standing?: AccountStanding;
  agentGpu?: true;
  cloudSandbox?: CloudSandboxAccess;
  usageLimit?: StellaUsageLimit;
  subscriptionStatus: string;
  cancelAtPeriodEnd: boolean;
  currentPeriodEnd: number | null;
  usage: BillingUsage | null;
  usagePolicy:
    | {
        kind: "anonymous_requests";
        requestLimit: number;
        perIpRequestLimit: number;
        resetAfterInactivityDays: number;
      }
    | { kind: "managed_cost" };
  plans: Record<BillingPlan, BillingPlanConfig>;
  credits: {
    currency: string;
    balanceUsd: number;
    totalPurchasedUsd: number;
    totalConsumedUsd: number;
  };
  creditPurchase: {
    currency: string;
    minAmountCents: number;
    maxAmountCents: number;
    presetAmountCents: number[];
  };
  checkouts?: { confirming: number };
};

export type BillingCalls = {
  "billing.checkout": {
    args: {
      plan: PaidBillingPlan;
      returnUrl: string;
      source?: string;
      appStoreCountry?: string;
    };
    result: { url: string; sessionId: string };
  };
  "billing.creditCheckout": {
    args: { amountCents: number; returnUrl: string };
    result: { url: string; sessionId: string };
  };
  "billing.portal": {
    args: { returnUrl: string };
    result: { url: string };
  };
};

export type BillingViews = {
  "billing.status": { args: Record<string, never>; result: BillingStatus };
};

/** A custom purchase is an exact dollar amount. Never round a smaller entry up to the minimum. */
export function creditPurchaseInput(custom: string, preset: number | null, options: BillingStatus["creditPurchase"]) {
  const text = custom.trim().replace(",", ".");
  const amountCents = !text
    ? preset
    : /^(?:\d+(?:\.\d{0,2})?|\.\d{1,2})$/.test(text)
      ? Math.round(Number(text) * 100)
      : null;
  if (amountCents === null) return { error: "invalid", amountCents: null } as const;
  // A client may still have a cached status from before the $5 floor.
  const minAmountCents = Math.max(500, options.minAmountCents);
  if (amountCents < minAmountCents) return { error: "min", amountCents: null, minAmountCents } as const;
  if (amountCents > options.maxAmountCents) return { error: "max", amountCents: null } as const;
  return { error: null, amountCents } as const;
}
