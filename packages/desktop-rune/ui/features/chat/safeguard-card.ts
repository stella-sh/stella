import { useSyncExternalStore } from "react";
import type { SafeguardAction, SafeguardNotice } from "@stella/contracts/safeguard-block";
import { translateNow } from "@/shared/i18n";

export type SafeguardCardState = {
  notice: SafeguardNotice;
  pending?: SafeguardAction;
  problem?: string;
  choose(action: SafeguardAction): void;
};

let cards = new Map<string, SafeguardCardState>();
const listeners = new Set<() => void>();

const set = (conversationId: string, state: SafeguardCardState | null) => {
  const next = new Map(cards);
  if (state) next.set(conversationId, state);
  else if (!next.delete(conversationId)) return;
  cards = next;
  for (const listener of listeners) listener();
};

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};

type Translate = (key: string, params?: Record<string, string | number>) => string;

export const safeguardNoticeText = (notice: SafeguardNotice, t: Translate) => {
  const afterRemoval = Boolean(notice.clear);
  const switchLabel = notice.switchTo?.label;
  const description = afterRemoval
    ? t("chat.safeguard.descriptionAfterRemoval")
    : notice.model
      ? switchLabel
        ? t("chat.safeguard.descriptionModelSwitch", { model: notice.model, label: switchLabel })
        : t("chat.safeguard.descriptionModel", { model: notice.model })
      : switchLabel
        ? t("chat.safeguard.descriptionSwitch", { label: switchLabel })
        : t("chat.safeguard.description");
  return {
    title: t(afterRemoval ? "chat.safeguard.titleAfterRemoval" : "chat.safeguard.title"),
    description,
    remove: t("chat.safeguard.remove"),
    ...(switchLabel ? { switchTo: t("chat.safeguard.continueWith", { label: switchLabel }) } : {}),
    clear: t("chat.safeguard.startFresh"),
  };
};

export const useSafeguardCard = (conversationId: string | null | undefined): SafeguardCardState | null => {
  const snapshot = useSyncExternalStore(subscribe, () => cards, () => cards);
  return conversationId ? (snapshot.get(conversationId) ?? null) : null;
};

export const presentSafeguardBlock = (
  conversationId: string,
  notice: SafeguardNotice | null,
  resolve: (action: SafeguardAction) => Promise<unknown>,
) => {
  if (!notice) {
    set(conversationId, null);
    return;
  }
  const choose = (action: SafeguardAction) => {
    if (cards.get(conversationId)?.pending) return;
    set(conversationId, { notice, pending: action, choose });
    void resolve(action).catch((error: unknown) => {
      if (cards.get(conversationId)?.notice !== notice) return;
      set(conversationId, {
        notice,
        problem: translateNow("chat.safeguard.failed", { error: error instanceof Error ? error.message : String(error) }),
        choose,
      });
    });
  };
  set(conversationId, { notice, choose });
};
