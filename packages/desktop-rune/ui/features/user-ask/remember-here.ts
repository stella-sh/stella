import type { UserAsk, UserAskAnswerFieldValue, UserAskSecureInputDetail } from "@stella/contracts/user-ask";

/** A device that itself keeps what a card asks to remember. */
export type RememberHere = Readonly<{
  /** Whether it can keep anything now; the card offers to remember only then. */
  offered: boolean;
  /**
   * Keeps the values, or gives up waiting after a few seconds. `answered` runs once the answer has
   * gone. Null when the account they were typed in is no longer the one here: then nothing may go.
   */
  save: (fields: readonly UserAskAnswerFieldValue[]) => Promise<{ saved: boolean; answered: () => void } | null>;
}>;

/** Nothing is kept here: whoever asked keeps it. The phone has its own (mobile-rune's js/replace). */
export const useRememberHere = (_ask: UserAsk, _detail: UserAskSecureInputDetail): RememberHere | null => null;
