import { useT } from "@/shared/i18n";
import { connectedPlanCount, useConnectedPlans } from "@/features/chat/connect-plan/connected-plans";
import { useOneTimeTip } from "@/features/tips/one-time-tip";
import { TipDialog } from "@/features/tips/TipDialog";
import { MultiPlanDemo } from "./MultiPlanDemo";

/** Once two or more AI subscriptions are connected (Claude, ChatGPT, Gemini), shows once how to use them together. */
export function MultiPlanTipDialog() {
  const t = useT();
  const plans = useConnectedPlans();
  const tip = useOneTimeTip({ id: "multi-plan-tip", seenKey: "stella.multiPlanTip.seen", wanted: connectedPlanCount(plans) >= 2 });
  if (!tip.open) return null;
  return (
    <TipDialog id="multi-plan-tip" title={t("global.multiPlanTip.title")} body={t("global.multiPlanTip.body")} onDismiss={tip.dismiss} onWithdraw={tip.withdraw}>
      <MultiPlanDemo plans={plans} />
    </TipDialog>
  );
}