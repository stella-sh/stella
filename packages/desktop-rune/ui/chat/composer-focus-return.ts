import { createContext, useCallback, useContext, useEffect, useRef, type MutableRefObject } from "react";
import { ChatComposerContext } from "@/context/chat-runtime-context";
import { isMobileRuneHost } from "@/platform/capabilities";
import { rune } from "./engine";

/** How long a closed dialog may keep the keyboard before the composer stops waiting for it. */
const LET_GO_MS = 1000;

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
 * were lost. Not on a touch screen, where this would raise the on-screen keyboard. `unlessHeldOutside`: the id of a
 * dialog that opens over anything. A field that gets the keyboard back from it, or another dialog, keeps it.
 */
export function useComposerFocusOnClose(open: boolean, { unlessHeldOutside }: { unlessHeldOutside?: string } = {}) {
  const focusComposer = useContext(ChatComposerContext)?.requestFocus;
  const focusRef = useRef(focusComposer);
  focusRef.current = focusComposer;
  const wasOpen = useRef(false);
  useEffect(() => {
    if (open === wasOpen.current) return;
    wasOpen.current = open;
    if (open || isMobileRuneHost() || window.matchMedia?.("(pointer: coarse)").matches) return;
    if (!unlessHeldOutside) return focusRef.current?.();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let current = true;
    let looksFree = 0;
    const until = Date.now() + LET_GO_MS;
    const look = async () => {
      const focused = (await rune().control.elements()).filter((element) => element.focused);
      if (!current) return;
      // The closed dialog keeps the keyboard until the engine has taken it away. Only then does a field get it back, or
      // another dialog take it, so the composer waits for a second look that finds it free.
      const letGo = !focused.some((element) => element.path.split("/").includes(unlessHeldOutside));
      // In a browser the list is empty and the document knows.
      if (letGo && (focused.length || document.activeElement !== document.body)) return;
      looksFree = letGo ? looksFree + 1 : 0;
      if (looksFree === 2) focusRef.current?.();
      else if (Date.now() < until) timer = setTimeout(() => void look().catch(() => undefined), 16);
    };
    void look().catch(() => undefined);
    return () => {
      current = false;
      clearTimeout(timer);
    };
  }, [open, unlessHeldOutside]);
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