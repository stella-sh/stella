// The phone's connect-plan: the desktop's own (its copy and its plans), except that whatever asks to
// connect an AI opens the phone's connect card (ui/phone/connect-ai) instead of the desktop's
// connect flows (Claude Code installs, local sign-ins), and a request refused because the account
// has no Stella models (`own_ai`) says so plainly, with that card one tap away.
import { stellaOwnAiNeeded } from "@stella/contracts/stella-usage-limit";
import { presentComposerNotice } from "@/features/chat/composer-notice-store";
import { translateNow } from "@/shared/i18n/active-translator";
import {
  connectPlanActionLabel,
  connectPlanChatGptOnly,
  connectPlanCopy,
  connectPlanOfferEnabled,
  openPlans,
  presentAllowanceConnectPlan as presentDesktopAllowanceConnectPlan,
  type OpenConnectPlanInput,
} from "@/features/chat/connect-plan/connect-plan";
import { openConnectAi } from "../../../../../../ui/phone/connect-ai/ai-ready";

export type { ConnectPlanNoticeState, ConnectPlanReason, OpenConnectPlanInput } from "@/features/chat/connect-plan/connect-plan";
export { connectPlanActionLabel, connectPlanChatGptOnly, connectPlanCopy, connectPlanOfferEnabled, openPlans };

export const openOtherModels = (): void => openConnectAi();

export const openEngineConnectFallback = (): void => openConnectAi();

const connectAction = () => ({ label: translateNow("mobile.connectAi.noticeAction"), onClick: openConnectAi });

export const openConnectPlan = (input: OpenConnectPlanInput): void => {
  const copy = connectPlanCopy(input.reason);
  const title = input.title ?? copy.title;
  const description = input.description ?? copy.description;
  const allowance = input.reason === "allowance" || input.reason === "allowance-near";
  presentComposerNotice(
    {
      conversationId: input.conversationId,
      kind: allowance ? "upgrade" : "provider",
      title,
      ...(description ? { description } : {}),
      action: connectAction(),
      ...(allowance ? { secondaryAction: { label: translateNow("chat.connectPlan.plans"), onClick: openPlans } } : {}),
    },
    { title, description, variant: "default", duration: 10000, action: connectAction() },
  );
};

/** The account has no Stella models: one notice, titled for it, whose one action opens the connect card. */
export const presentOwnAiNeeded = (conversationId: string | null): void => {
  const title = translateNow("mobile.connectAi.title");
  const description = translateNow("mobile.connectAi.body");
  presentComposerNotice(
    { conversationId, kind: "provider", title, description, action: connectAction() },
    { title, description, variant: "default", duration: 10000, action: connectAction() },
  );
};

export const presentAllowanceConnectPlan = (reason: string | null | undefined, conversationId: string | null): boolean => {
  if (stellaOwnAiNeeded(reason)) {
    presentOwnAiNeeded(conversationId);
    return true;
  }
  return presentDesktopAllowanceConnectPlan(reason, conversationId);
};
