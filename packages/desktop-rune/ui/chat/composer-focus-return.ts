import { createContext, useCallback, useContext, useEffect, useRef, type MutableRefObject } from "react";
import { ChatComposerContext } from "@/context/chat-runtime-context";
import { isMobileRuneHost } from "@/platform/capabilities";

/** Puts the keyboard in the chat's composer. Null where no composer sits under the cards. */
export const ComposerFocusContext = createContext<(() => void) | null>(null);

/**
 * For a card above the composer: when it goes away while the keyboard is in it (its X or a button was pressed), the
 * composer gets the keyboard. The engine would give it to the nearest control instead, so what is typed or pasted next
 * was lost and Enter pressed that control: a starter suggestion went out in place of the person's words.
 */
export function useComposerFocusReturn(): (within: boolean) => void {
  const within = useRef(false);
  useReturnWhenGone(within);
  return useCallback((next: boolean) => {
    within.current = next;
  }, []);
}

/** The same for part of a component: render it beside what goes away, with a ref that says whether the keyboard is in it. */
export function ReturnFocusWhenGone({ within }: { within: MutableRefObject<boolean> }) {
  useReturnWhenGone(within);
  return null;
}

/**
 * For a question that opens by itself over the chat, often at launch before the composer has the keyboard: once it
 * closes, the composer gets it. The engine would return it to what had it, which was nothing, and the next words typed
 * were lost. Not on a touch screen, where this would raise the on-screen keyboard.
 */
export function useComposerFocusOnClose(open: boolean) {
  const focusComposer = useContext(ChatComposerContext)?.requestFocus;
  const focusRef = useRef(focusComposer);
  focusRef.current = focusComposer;
  const wasOpen = useRef(false);
  useEffect(() => {
    if (open === wasOpen.current) return;
    wasOpen.current = open;
    if (open || isMobileRuneHost() || window.matchMedia?.("(pointer: coarse)").matches) return;
    focusRef.current?.();
  }, [open]);
}

function useReturnWhenGone(within: MutableRefObject<boolean>) {
  const focusComposer = useContext(ComposerFocusContext);
  const focusRef = useRef(focusComposer);
  focusRef.current = focusComposer;
  useEffect(
    () => () => {
      if (within.current) focusRef.current?.();
    },
    [within],
  );
}