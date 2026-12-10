import { presentComposerNotice, dismissComposerNotice } from "@/features/chat/composer-notice-store";
import type { OwnAiEntry } from "@/features/chat/connect-plan/connect-plan-types";
import { openModelPickerAt } from "@/global/billing/byok-action";
import { translateNow } from "@/shared/i18n/active-translator";

export const CONNECT_AI_NOTICE_ID = "connect-ai";

export type OpenConnectAiInput = {
  conversationId: string | null;
  entry: OwnAiEntry;
  /** Sends what the person was sending, once an AI is connected. */
  resend?: () => void;
};

/** The one "Connect your AI" card, in place above the composer: what Stella shows wherever something needs an AI and none is connected. */
export const openConnectAi = ({ conversationId, entry, resend }: OpenConnectAiInput): void => {
  const title = translateNow("chat.ownAi.title");
  const description = translateNow(entry === "launch" || entry === "settings" ? "chat.ownAi.body" : "chat.ownAi.bodyKept");
  presentComposerNotice(
    {
      id: CONNECT_AI_NOTICE_ID,
      conversationId,
      kind: "provider",
      title,
      description,
      connectPlan: { reason: "own-ai", entry, ...(resend ? { resend } : {}) },
    },
    {
      title,
      description,
      variant: "default",
      duration: 10000,
      action: { label: translateNow("chat.ownAi.connect"), onClick: () => openModelPickerAt() },
    },
  );
};

export const dismissConnectAi = (): void => dismissComposerNotice(CONNECT_AI_NOTICE_ID);