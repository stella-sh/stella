import { Button, Dialog, DialogBody, DialogHeader, DialogTitle } from "../../kit";
import { useSubscriptionUpgradeDialog } from "./SubscriptionUpgradeDialog.styles";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useBackendValue } from "@/platform/backend/use-backend-view";
import { useAuthSessionState } from "@/global/auth/hooks/use-auth-session-state";
import { useCurrentUser } from "@/global/auth/hooks/use-current-user";
import { uiState } from "@/platform/ui-state";
import { useT } from "@/shared/i18n";
import { isPaidBillingPlan, normalizeBillingPlan, planLabel, planRank, } from "@stella/contracts/billing-plans";
const storageKeyFor = (accountKey) => `stella-billing-last-seen-plan:${accountKey}`;
export const SUBSCRIPTION_UPGRADED_EVENT = "stella:subscription-upgraded";
export function SubscriptionUpgradeDialog() {
  const s = useSubscriptionUpgradeDialog();
    const t = useT();
    const { hasConnectedAccount } = useAuthSessionState();
    const { user } = useCurrentUser();
    const accountKey = user?.email?.toLowerCase() ?? "";
    const billingStatus = useBackendValue("billing.status", hasConnectedAccount ? {} : "skip");
    const [shownPlan, setShownPlan] = useState(null);
    const lastProcessedRef = useRef(null);
    useEffect(() => {
        if (!hasConnectedAccount) {
            lastProcessedRef.current = null;
            return;
        }
        if (!accountKey)
            return;
        if (billingStatus && billingStatus.authenticated === false)
            return;
        if (!billingStatus?.plan)
            return;
        const plan = normalizeBillingPlan(billingStatus.plan);
        const fingerprint = `${accountKey}|${plan}`;
        if (lastProcessedRef.current === fingerprint)
            return;
        lastProcessedRef.current = fingerprint;
        const storageKey = storageKeyFor(accountKey);
        let stored = null;
        const raw = uiState.getItem(storageKey);
        if (raw) {
            stored = normalizeBillingPlan(raw);
        }
        if (stored === plan)
            return;
        uiState.setItem(storageKey, plan);
        if (stored === null)
            return;
        if (!isPaidBillingPlan(plan) || planRank(plan) <= planRank(stored))
            return;
        setShownPlan(plan);
        window.dispatchEvent(new CustomEvent(SUBSCRIPTION_UPGRADED_EVENT));
    }, [accountKey, billingStatus, hasConnectedAccount]);
    const onClose = useCallback(() => setShownPlan(null), []);
    const message = useMemo(() => {
        if (!shownPlan)
            return null;
        const label = planLabel(shownPlan).startsWith("Stella") ? planLabel(shownPlan) : `Stella ${planLabel(shownPlan)}`;
        return {
            title: t("billing.upgradeDialog.title", { plan: label }),
            description: t("billing.upgradeDialog.description"),
        };
    }, [shownPlan, t]);
    if (!message)
        return null;
    return (<Dialog id="subscription-upgrade-dialog" open onOpenChange={(open) => (open ? null : onClose())} size="sm" fit>
        <DialogHeader>
          <col w="full">
            <DialogTitle>{message.title}</DialogTitle>
            <text w="full" {...s.subscriptionUpgradeDialog_dialogDescription}>{message.description}</text>
          </col>
        </DialogHeader>
        <DialogBody><col w="full" {...s.subscriptionUpgradeDialog_dialogBody} {...s.subscriptionUpgradeDialogBody}>
          <row {...s.subscriptionUpgradeActions}>
            <Button variant="primary" size="lg" onPress={onClose}>{t("billing.upgradeDialog.cta")}</Button>
          </row>
        </col></DialogBody>
    </Dialog>);
}
