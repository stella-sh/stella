import type { UserAsk, UserAskAnswerFieldValue, UserAskSecureInputDetail } from "@stella/contracts/user-ask";

/** A device that itself keeps what a card asks to remember. */
export type RememberHere = Readonly<{
  /** Whether it can keep anything now; the card offers to remember only then. */
  offered: boolean;
  /** False where the saved value stays as it is: the card then doesn't say that the new one replaces it. */
  replaces?: boolean;
  /** Keeps the values, or gives up waiting after a few seconds. `answered` runs once the answer has gone. */
  save: (fields: readonly UserAskAnswerFieldValue[]) => Promise<{ saved: boolean; answered: () => void }>;
}>;

/** Nothing is kept here: whoever asked keeps it. The phone has its own (mobile-rune's js/replace). */
export const useRememberHere = (_ask: UserAsk, _detail: UserAskSecureInputDetail): RememberHere | null => null;
