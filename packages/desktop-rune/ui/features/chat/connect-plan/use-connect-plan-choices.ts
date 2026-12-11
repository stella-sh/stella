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

/**
 * Buttons under a message (the welcome from a stella.sh guide, or a reply that
 * called `connect_plan`) that connect the user's Claude, ChatGPT or Gemini
 * plan. A tap opens the connect notice over the composer with that plan's
 * sign-in already started. `continueAfter`: once connected, send a short
 * message so the request goes on, now on that AI. Gone once the chat no
 * longer runs on Stella's own AI.
 */
export function useConnectPlanChoices({
  conversationId,
  recommended,
  continueAfter,
}: {
  conversationId: string | null;
  recommended?: ConnectPlanOptionId;
  continueAfter: boolean;
}) {
  const t = useT();
  const offered = CONNECT_PLAN_OFFER_ENABLED && !isSelfHostedServer();
  const onStella = useOnStellaModel(offered);
  const antigravity = useAntigravity();

  const choices = useMemo<ConnectPlanChoice[]>(() => {
    if (connectPlanChatGptOnly()) return [{ id: "chatgpt", ...LABELS.chatgpt }];
    const ids: ConnectPlanOptionId[] = ["claude", "chatgpt", ...(antigravity.status ? (["gemini"] as const) : [])];
    const ordered = recommended && ids.includes(recommended) ? [recommended, ...ids.filter((id) => id !== recommended)] : ids;
    return ordered.map((id) => ({ id, ...LABELS[id] }));
  }, [antigravity.status, recommended]);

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

  if (!offered || !onStella) return null;
  return { label: t(`${K}.chooseTitle`), choices, choose };
}

export type ConnectPlanChoices = NonNullable<ReturnType<typeof useConnectPlanChoices>>;
