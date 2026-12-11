import { useCallback, useMemo } from "react";
import { CONNECT_PLAN_OFFER_ENABLED } from "@stella/contracts/connect-plan-offer";
import { isSelfHostedServer } from "@/platform/backend/server-discovery";
import { useT } from "@/shared/i18n";
import { STELLA_SEND_MESSAGE_EVENT } from "@/shared/lib/stella-send-message";
import { useAntigravity } from "@/features/antigravity/use-antigravity";
import { connectPlanChatGptOnly, openConnectPlan } from "./connect-plan";
import type { ConnectPlanOptionId } from "./connect-plan-types";
import { useMarkConnectChoicesShown } from "./choices-shown";
import { useOnStellaModel } from "./use-connect-plan-pill";

const K = "chat.connectPlan";

export type ConnectPlanChoice = {
  id: ConnectPlanOptionId;
  label: string;
  brand: "openai" | "anthropic" | "antigravity";
};

const LABELS: Record<ConnectPlanOptionId, Omit<ConnectPlanChoice, "id">> = {
  claude: { label: "Claude", brand: "anthropic" },
  chatgpt: { label: "ChatGPT", brand: "openai" },
  gemini: { label: "Gemini", brand: "antigravity" },
};

export function useConnectPlanChoices({
  conversationId,
  recommended,
  continueAfter,
  only,
  anyModel = false,
}: {
  conversationId: string | null;
  recommended?: ConnectPlanOptionId;
  continueAfter: boolean;
  /** Offers just these plans (say, the ones not connected yet). */
  only?: readonly ConnectPlanOptionId[];
  /** Offers them whatever model is in use, not only while Stella's own is. */
  anyModel?: boolean;
}) {
  const t = useT();
  const offered = CONNECT_PLAN_OFFER_ENABLED && !isSelfHostedServer();
  const onStella = useOnStellaModel(offered);
  const antigravity = useAntigravity();

  const choices = useMemo<ConnectPlanChoice[]>(() => {
    if (connectPlanChatGptOnly()) return [{ id: "chatgpt", ...LABELS.chatgpt }];
    const ids: ConnectPlanOptionId[] = ["claude", "chatgpt", ...(antigravity.status ? (["gemini"] as const) : [])];
    const ordered = recommended && ids.includes(recommended) ? [recommended, ...ids.filter((id) => id !== recommended)] : ids;
    return ordered.filter((id) => !only || only.includes(id)).map((id) => ({ id, ...LABELS[id] }));
  }, [antigravity.status, only, recommended]);

  const choose = useCallback(
    (id: ConnectPlanOptionId) => {
      const text = t(`${K}.continue`, { plan: LABELS[id].label });
      openConnectPlan({
        conversationId,
        reason: "stronger-model",
        autoRun: id,
        ...(continueAfter
          ? { resend: () => window.dispatchEvent(new CustomEvent(STELLA_SEND_MESSAGE_EVENT, { detail: { text } })) }
          : {}),
      });
    },
    [continueAfter, conversationId, t],
  );

  useMarkConnectChoicesShown(conversationId, offered && onStella);

  if (!offered || (!onStella && !anyModel) || choices.length === 0) return null;
  return { label: t(`${K}.chooseTitle`), choices, choose };
}

export type ConnectPlanChoices = NonNullable<ReturnType<typeof useConnectPlanChoices>>;
