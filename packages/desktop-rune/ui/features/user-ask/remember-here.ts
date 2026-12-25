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

/** What this device already keeps for a card, offered instead of typing it. */
export type SavedHere = Readonly<{
  choice: symbol;
  label: string;
  /** The kept value of each field it answers, by field id. */
  fills: Readonly<Record<string, string>>;
  /** Whether the account it belongs to is still the one here: asked again at the press. */
  current: () => boolean;
}>;

/** Nothing is kept here to offer. The phone has its own (mobile-rune's js/replace). */
export const useSavedHere = (_ask: UserAsk): SavedHere | null | undefined => null;

/** Nothing is kept here: whoever asked keeps it. The phone has its own (mobile-rune's js/replace). */
export const useRememberHere = (_ask: UserAsk, _detail: UserAskSecureInputDetail): RememberHere | null => null;
