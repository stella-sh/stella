import { useEffect } from "react";
import { hasComposerNoticeSurface } from "@/features/chat/composer-notice-store";
import { uiState } from "@/platform/ui-state";
import { openConnectAi } from "./connect-ai";
import { useNeedsOwnAi } from "./own-ai-state";

/** Set once the launch step has shown on this computer, so "Not now" means not again at every start. */
const SHOWN_KEY = "stella.ownAi.launchStepShown";
const WAIT_MS = [150, 300, 600, 1_200, 2_400, 4_000];

/**
 * The one step a new install, or an account that was on Stella's own model, lands on: "Connect your AI", in place
 * above the composer of a chat that already works for everything else. "Not now" closes it.
 */
export function ConnectAiAtLaunch() {
  const needsOwnAi = useNeedsOwnAi();
  useEffect(() => {
    if (!needsOwnAi || uiState.getItem(SHOWN_KEY)) return;
    let attempt = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const show = () => {
      if (!hasComposerNoticeSurface() && attempt < WAIT_MS.length) {
        timer = setTimeout(show, WAIT_MS[attempt++]);
        return;
      }
      uiState.setItem(SHOWN_KEY, "1");
      openConnectAi({ conversationId: null, entry: "launch" });
    };
    timer = setTimeout(show, WAIT_MS[attempt++]);
    return () => {
      if (timer !== undefined) clearTimeout(timer);
    };
  }, [needsOwnAi]);
  return null;
}