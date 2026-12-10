import type { IdentityLevel } from "../gateway/api.js";

import type { BillingPlan, PaidBillingPlan } from "../billing-plans.js";
import type { StellaUsageLimit } from "../stella-usage-limit.js";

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
  rollingResetsAt: number;
  weeklyResetsAt: number;
  monthlyResetsAt: number;
  reservedUsd: number;
  availableUsd: number | null;
  /** Paid plans near a limit: new conversations use the lighter model until then. */
  lighterModelUntil?: number | null;
};

export type BillingStatus = {
  authenticated: boolean;
  isAnonymous: boolean;
  identityLevel: IdentityLevel;
  plan: BillingPlan;
  /**
   * Whether this account may use Stella's own hosted models: a paying legacy plan (Plus, Pro, Max) or prepaid credit
   * from before they were retired. False for everyone else, who runs on their own AI. Absent from a backend older than
   * the change, where every account had them.
   */
  hostedModels?: boolean;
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
  /** Checkouts opened recently that Stripe hasn't confirmed to this account yet. */
  checkouts?: { confirming: number };
};

export type BillingCalls = {
  "billing.checkout": {
    args: {
      /** Only a sold plan (Stella Cloud) starts a checkout; a legacy plan is refused. */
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
    /** Like checkout, an iOS app names its App Store storefront: the portal can change plans too. */
    args: { returnUrl: string; source?: string; appStoreCountry?: string };
    result: { url: string };
  };
};

export type BillingViews = {
  "billing.status": { args: Record<string, never>; result: BillingStatus };
};
