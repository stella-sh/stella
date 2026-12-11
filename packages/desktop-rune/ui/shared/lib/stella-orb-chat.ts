import type { ChatContext } from "@/shared/types/desktop";

export const STELLA_COMPOSE_TEXT_EVENT = "stella:compose-text";

export type StellaComposeTextDetail = {
  text: string;
  chatContext?: ChatContext | null;
  selectedText?: string | null;
};

export function dispatchComposeText(detail: StellaComposeTextDetail) {
  window.dispatchEvent(
    new CustomEvent<StellaComposeTextDetail>(STELLA_COMPOSE_TEXT_EVENT, {
      detail,
    }),
  );
}
