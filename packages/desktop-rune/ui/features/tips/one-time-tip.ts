import { useCallback, useContext, useEffect, useReducer, useState, useSyncExternalStore } from "react";
import type { AccountPromptId } from "@stella/contracts/account-prompts";
import { uiState } from "@/platform/ui-state";
import { useAccountPrompt } from "@/platform/account-prompts/account-prompts";
import { useAuthState } from "@/global/auth/BackendAuthProvider";
import { useAlwaysOn } from "@/features/always-on/use-always-on";
import { useUpkeepChoice } from "@/features/upkeep/use-upkeep-choice";
import { useWhatsNewOpen } from "@/features/whats-new/whats-new-store";
import { startedFirstRun } from "@/features/welcome/first-run";
import { ChatComposerContext } from "@/context/chat-runtime-context";
import { isActivity, sinceActivity, watchActivity } from "./typing";

// One tip per app run: the first to open keeps the run, so two tips never follow each other.
let claimed: string | null = null;
const listeners = new Set<() => void>();
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};
const readClaim = () => claimed;

const TYPING_QUIET_MS = 5000;
const noDraft = () => () => {};

/** `withdraw` closes it unseen: someone typed as it opened, so it comes back at the next quiet moment. */
export type OneTimeTip = { open: boolean; dismiss: () => void; withdraw: () => void };

/**
 * A tip shown once, after setup, when `wanted` has held for `settleMs`: never while What's New, the Always-on or upkeep
 * question is asking, never in a new install's first run (its first minute belongs to the welcome), and never in the same run as another tip. Never
 * while the composer holds words not yet sent, nor until nobody has typed or pressed anything for a moment. Seen is kept on the account (every
 * device) and on this computer (signed out, or before the account answers).
 */
export function useOneTimeTip({ id, seenKey, wanted, settleMs = 1200 }: { id: AccountPromptId; seenKey: string; wanted: boolean; settleMs?: number }): OneTimeTip {
  const { isAuthenticated } = useAuthState();
  const prompt = useAccountPrompt(id);
  const { owner, record } = prompt;
  const answerOnAccount = prompt.answer;
  const [, reread] = useReducer((n: number) => n + 1, 0);
  const seenHere = Boolean(uiState.getItem(seenKey)) || (owner ? Boolean(uiState.getItem(`${seenKey}:${owner}`)) : false);
  const seen = seenHere || record != null || (isAuthenticated && record === undefined);

  const alwaysOn = useAlwaysOn().status;
  const upkeep = useUpkeepChoice();
  const whatsNewOpen = useWhatsNewOpen();
  const claim = useSyncExternalStore(subscribe, readClaim, readClaim);
  const composer = useContext(ChatComposerContext);
  const messages = composer?.messageStore;
  const drafting = useSyncExternalStore(
    messages?.subscribe ?? noDraft,
    () => (messages ? messages.getSnapshot().trim().length > 0 : false),
  );
  const othersAsking =
    Boolean(alwaysOn?.eligible && alwaysOn.choice === null) || upkeep.loading || upkeep.choice === "ask" || whatsNewOpen || startedFirstRun() || (claim !== null && claim !== id);
  const ready = wanted && !seen && !othersAsking && !drafting;

  const [open, setOpen] = useState(false);
  useEffect(() => watchActivity(), []);
  useEffect(() => {
    if (!ready || open) return;
    const waitMs = Math.max(settleMs, TYPING_QUIET_MS - sinceActivity());
    const show = () => {
      if (claimed !== null && claimed !== id) return;
      claimed = id;
      for (const listener of listeners) listener();
      setOpen(true);
    };
    let timer = setTimeout(show, waitMs);
    // The dialog takes the keyboard: opened mid-sentence, it would eat the words and a space would press its button.
    const stopListening = globalThis.stella?.on?.("ev", (event) => {
      if (!isActivity(event)) return;
      clearTimeout(timer);
      timer = setTimeout(show, Math.max(settleMs, TYPING_QUIET_MS));
    });
    return () => {
      clearTimeout(timer);
      stopListening?.();
    };
  }, [id, open, ready, settleMs]);

  const withdraw = useCallback(() => setOpen(false), []);

  const dismiss = useCallback(() => {
    setOpen(false);
    uiState.setItem(owner ? `${seenKey}:${owner}` : seenKey, "1");
    reread();
    if (owner) void answerOnAccount("seen").catch(() => undefined);
  }, [answerOnAccount, owner, seenKey]);

  // Answered on another device while open here: it closes.
  return { open: open && !(record != null && !seenHere), dismiss, withdraw };
}