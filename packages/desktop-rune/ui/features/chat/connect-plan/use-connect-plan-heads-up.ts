import { useEffect, useMemo } from "react";
import {
  CONNECT_PLAN_NEAR_SHARE,
  CONNECT_PLAN_OFFER_ENABLED,
} from "@stella/contracts/connect-plan-offer";
import { useDesktopAuthSession } from "@/global/auth/services/auth-session";
import { resolveFreeAllowance } from "@/global/billing/audience";
import { useBackendValue } from "@/platform/backend/use-backend-view";
import { uiState } from "@/platform/ui-state";
import { claimAccountPrompt, useAccountPrompt } from "@/platform/account-prompts/account-prompts";
import { notify } from "@/features/notifications/notification-store";
import { translateNow } from "@/shared/i18n/active-translator";
import { connectPlanCopy, openConnectPlan } from "./connect-plan";

const SHOWN_KEY = "stella.connectPlan.nearShown";

let shownThisRunFor: string | null = null;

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
  const shownHere = userId !== null && Boolean(uiState.getItem(`${SHOWN_KEY}:${userId}`));
  const prompt = useAccountPrompt("connect-plan-near", shownHere ? "shown" : null);
  const shownOnAccount = prompt.record === undefined ? undefined : prompt.record !== null;
  const owner = prompt.owner;
  const near =
    allowance !== null &&
    !allowance.exhausted &&
    allowance.usedUsd >= allowance.limitUsd * CONNECT_PLAN_NEAR_SHARE;

  useEffect(() => {
    // Waits for the account's answer, and raises it only on the device whose claim holds, so it shows once per account.
    if (!CONNECT_PLAN_OFFER_ENABLED || !near || !userId || shownThisRunFor === userId || shownOnAccount !== false) return;
    const key = `${SHOWN_KEY}:${userId}`;
    if (uiState.getItem(key)) return;
    shownThisRunFor = userId;
    void claimAccountPrompt("connect-plan-near", owner).then((won) => {
      if (!won) return;
      uiState.setItem(key, "1");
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
    });
  }, [conversationId, near, userId, shownOnAccount, owner]);
}
