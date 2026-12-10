import { CONNECT_PLAN_OFFER_ENABLED } from "@stella/contracts/connect-plan-offer";
import { stellaFreeAllowanceOnOtherAccount, stellaOwnAiNeeded } from "@stella/contracts/stella-usage-limit";
import { noteHostedModelsRefused } from "@/global/billing/hosted-models";
import { openConnectAi } from "@/features/own-ai/connect-ai";
import { openModelPickerAt } from "@/global/billing/byok-action";
import { planUsageDialog } from "@/global/billing/plan-usage-dialog-store";
import { isWebsiteHost } from "@/platform/capabilities";
import { presentComposerNotice } from "@/features/chat/composer-notice-store";
import { translateNow } from "@/shared/i18n/active-translator";
import type { ToastOptions } from "@/kit";
import { classifyStellaProviderError } from "@/features/chat/streaming/stella-provider-error-classifier";
import type { ConnectPlanNoticeState, ConnectPlanReason } from "./connect-plan-types";

export type { ConnectPlanNoticeState, ConnectPlanReason } from "./connect-plan-types";

const K = "chat.connectPlan";

export const connectPlanOfferEnabled = (): boolean => CONNECT_PLAN_OFFER_ENABLED;

export const connectPlanChatGptOnly = (): boolean => isWebsiteHost();

export const connectPlanCopy = (
  reason: ConnectPlanReason,
  options?: { onOtherAccount?: boolean },
): { title: string; description: string } => {
  const chatGptOnly = connectPlanChatGptOnly();
  if (reason === "allowance" && options?.onOtherAccount) {
    return {
      title: translateNow(`${K}.outComputerTitle`),
      description: translateNow(`${K}.outComputerBody`),
    };
  }
  if (reason === "allowance-near") {
    return {
      title: translateNow(`${K}.nearTitle`),
      description: translateNow(chatGptOnly ? `${K}.nearBodyChatGpt` : `${K}.nearBody`),
    };
  }
  if (reason === "no-engine" || reason === "stronger-model") {
    return {
      title: translateNow(`${K}.chooseTitle`),
      description: translateNow(`${K}.chooseBodyNoResend`),
    };
  }
  return {
    title: translateNow(`${K}.outTitle`),
    description: chatGptOnly ? translateNow(`${K}.outBodyChatGpt`) : "",
  };
};

export const connectPlanActionLabel = (): string =>
  translateNow(connectPlanChatGptOnly() ? `${K}.connectChatGpt` : `${K}.connect`);

export const openPlans = (): void => planUsageDialog.openPlans();

export const openOtherModels = (): void => openModelPickerAt();

export const openEngineConnectFallback = (): void => {
  if (typeof window === "undefined") return;
  if (connectPlanChatGptOnly()) {
    void import("@/shell/settings-dialog-store").then(({ settingsDialog }) => settingsDialog.openAt("ai"));
    return;
  }
  openModelPickerAt();
};

export type OpenConnectPlanInput = ConnectPlanNoticeState & {
  conversationId: string | null;
  title?: string;
  description?: string;
};

export const openConnectPlan = (input: OpenConnectPlanInput): void => {
  const copy = connectPlanCopy(input.reason);
  const title = input.title ?? copy.title;
  const description = input.description ?? copy.description;
  const fallback: ToastOptions = {
    title,
    description,
    variant: "default",
    duration: 10000,
    action:
      input.reason === "no-engine" || input.reason === "stronger-model"
        ? { label: connectPlanActionLabel(), onClick: openEngineConnectFallback }
        : { label: translateNow(`${K}.plans`), onClick: openPlans },
    ...(input.reason === "no-engine" || input.reason === "stronger-model"
      ? {}
      : { secondaryAction: { label: connectPlanActionLabel(), onClick: openEngineConnectFallback } }),
  };
  presentComposerNotice(
    {
      conversationId: input.conversationId,
      kind: input.reason === "no-engine" || input.reason === "stronger-model" ? "provider" : "upgrade",
      title,
      description,
      connectPlan: {
        reason: input.reason,
        ...(input.resend ? { resend: input.resend } : {}),
        ...(input.autoRun ? { autoRun: input.autoRun } : {}),
      },
    },
    fallback,
  );
};

export const presentAllowanceConnectPlan = (
  reason: string | null | undefined,
  conversationId: string | null,
): boolean => {
  if (!CONNECT_PLAN_OFFER_ENABLED) return false;
  if (classifyStellaProviderError(reason).kind !== "free-allowance-exhausted") return false;
  if (stellaOwnAiNeeded(reason)) {
    noteHostedModelsRefused();
    openConnectAi({ conversationId, entry: "refused" });
    return true;
  }
  if (stellaFreeAllowanceOnOtherAccount(reason)) {
    openConnectPlan({ conversationId, reason: "allowance", ...connectPlanCopy("allowance", { onOtherAccount: true }) });
    return true;
  }
  openConnectPlan({ conversationId, reason: "allowance" });
  return true;
};
