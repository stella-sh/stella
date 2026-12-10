import { planUsageDialog } from "@/global/billing/plan-usage-dialog-store";
import { CONVERSATION_ID_PATTERN } from "@stella/contracts/turn-plane/turn-start";
import { translateNow } from "@/shared/i18n";

const openBilling = () => planUsageDialog.openPlans();

export const notifyCloudSubscriptionRequired = (message?: string): void => {
  void import("@/kit").then(({ showToast }) => {
    showToast({
      title: message?.trim() || translateNow("cloudPlacement.errors.subscriptionRequired"),
      description: translateNow("cloudPlacement.subscription.computerFree"),
      variant: "error",
      duration: 10_000,
      action: { label: translateNow("billing.modelRestriction.upgrade"), onClick: openBilling },
    });
  });
};

export const newCloudConversationId = (): string => {
  const id = crypto.randomUUID();
  if (!CONVERSATION_ID_PATTERN.test(id)) {
    throw new Error("Minted conversation id does not satisfy the contract.");
  }
  return id;
};
