import { useEffect, useMemo } from "react";
import {
  CONNECT_PLAN_NEAR_SHARE,
  CONNECT_PLAN_OFFER_ENABLED,
} from "@stella/contracts/connect-plan-offer";
import { useDesktopAuthSession } from "@/global/auth/services/auth-session";
import { resolveFreeAllowance } from "@/global/billing/audience";
import { useBackendValue } from "@/platform/backend/use-backend-view";
import { uiState } from "@/platform/ui-state";
import { notify } from "@/features/notifications/notification-store";
import { translateNow } from "@/shared/i18n/active-translator";
import { connectPlanCopy, openConnectPlan } from "./connect-plan";

const SHOWN_KEY = "stella.connectPlan.nearShown";

let shownThisRun = false;

export function useConnectPlanHeadsUp(conversationId: string | null): void {
  const session = useDesktopAuthSession();
  const user = (session.data as { user?: { id?: string | null; isAnonymous?: boolean | null } | null } | null)
    ?.user;
  const userId = user && user.isAnonymous !== true ? (user.id ?? null) : null;
  const billingStatus = useBackendValue(
    "billing.status",
    CONNECT_PLAN_OFFER_ENABLED && userId ? {} : "skip",
  );
  const allowance = useMemo(() => resolveFreeAllowance(billingStatus), [billingStatus]);
  const near =
    allowance !== null &&
    !allowance.exhausted &&
    allowance.usedUsd >= allowance.limitUsd * CONNECT_PLAN_NEAR_SHARE;

  useEffect(() => {
    if (!CONNECT_PLAN_OFFER_ENABLED || !near || !userId || shownThisRun) return;
    const key = `${SHOWN_KEY}:${userId}`;
    if (uiState.getItem(key)) return;
    shownThisRun = true;
    const copy = connectPlanCopy("allowance-near");
    notify({
      id: `connect-plan-near:${userId}`,
      kind: "plan",
      title: copy.title,
      detail: copy.description,
      actions: [
        {
          label: translateNow("chat.connectPlan.plans"),
          primary: true,
          lasting: { open: "connect-plan" },
          run: () => openConnectPlan({ conversationId, reason: "allowance-near" }),
        },
      ],
    });
    // A heads-up stays in the bell's history once raised (nothing there is dismissed), so it is raised once.
    uiState.setItem(key, "1");
  }, [conversationId, near, userId]);
}
