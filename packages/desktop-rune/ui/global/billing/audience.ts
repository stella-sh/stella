import {
  normalizeBillingPlan,
  planLabel,
  type BillingPlan,
} from "@stella/contracts/billing-plans";
import { translateNow } from "@/shared/i18n";

export { toCapabilityAudience } from "@stella/contracts/capabilities";

export type ManagedModelAudience = BillingPlan;

export const isRestrictedModelOverrideAudience = (
  audience: ManagedModelAudience | null | undefined,
): boolean =>
  audience === "free";

export const getPlanLabel = (audience: ManagedModelAudience): string => planLabel(audience);

/** "Stella Cloud", "Stella Plus": the plan as a sentence names it. */
export const getStellaPlanName = (audience: ManagedModelAudience): string => {
  const label = planLabel(audience);
  return label.startsWith("Stella") ? label : `Stella ${label}`;
};

export const getRestrictionActionKind = (
  _audience: ManagedModelAudience,
): "sign-in" | "upgrade" => "upgrade";

export const getModelRestrictionActionLabel = (
  audience: ManagedModelAudience,
): string =>
  getRestrictionActionKind(audience) === "sign-in"
    ? translateNow("common.signIn")
    : translateNow("billing.modelRestriction.upgrade");

export const getModelRestrictionDescription = (args: {
  audience: ManagedModelAudience;
  modelLabel: string;
  tense: "will" | "is";
}): string => {
  const params = { model: args.modelLabel, plan: getPlanLabel(args.audience) };
  return args.tense === "will"
    ? translateNow("billing.modelRestriction.descriptionWill", params)
    : translateNow("billing.modelRestriction.descriptionIs", params);
};

type BillingUsage = {
  rollingUsedUsd: number;
  rollingLimitUsd: number;
  weeklyUsedUsd: number;
  weeklyLimitUsd: number;
  monthlyUsedUsd: number;
  monthlyLimitUsd: number;
  lifetimeUsedUsd?: number;
  lifetimeLimitUsd?: number | null;
};

type ResolvableBillingStatus = {
  plan: string;
  usage: BillingUsage | null;
  authenticated?: boolean;
};

export const resolveBillingAudience = (args: {
  hasConnectedAccount: boolean;
  billingStatus: ResolvableBillingStatus | undefined;
}): ManagedModelAudience | null => {
  if (!args.hasConnectedAccount) {
    return null;
  }
  if (!args.billingStatus) {
    return null;
  }
  if (args.billingStatus.authenticated === false) {
    return null;
  }
  return normalizeBillingPlan(args.billingStatus.plan);
};

export type FreeAllowance = {
  usedUsd: number;
  limitUsd: number;
  remainingUsd: number;
  exhausted: boolean;
};

export const resolveFreeAllowance = (
  billingStatus: ResolvableBillingStatus | null | undefined,
): FreeAllowance | null => {
  if (!billingStatus || billingStatus.plan !== "free") return null;
  const usage = billingStatus.usage;
  const limitUsd = usage?.lifetimeLimitUsd;
  if (typeof limitUsd !== "number" || !Number.isFinite(limitUsd)) return null;
  if (limitUsd <= 0) return null;
  const rawUsed = usage?.lifetimeUsedUsd;
  const usedUsd =
    typeof rawUsed === "number" && Number.isFinite(rawUsed) && rawUsed > 0
      ? rawUsed
      : 0;
  return {
    usedUsd,
    limitUsd,
    remainingUsd: Math.max(0, limitUsd - usedUsd),
    exhausted: usedUsd >= limitUsd,
  };
};
