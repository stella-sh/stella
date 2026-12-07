import { useCallback, useEffect, useReducer, useState } from "react";
import { Button, Dialog } from "@/kit";
import { font, fontSize, look, useTokens } from "@/theme";
import { useT } from "@/shared/i18n";
import { uiState } from "@/platform/ui-state";
import { useAccountPrompt } from "@/platform/account-prompts/account-prompts";
import { useAuthState } from "@/global/auth/BackendAuthProvider";
import { useAlwaysOn } from "@/features/always-on/use-always-on";
import { useUpkeepChoice } from "@/features/upkeep/use-upkeep-choice";
import { useWhatsNewOpen } from "@/features/whats-new/whats-new-store";
import { connectedPlanCount, useConnectedPlans } from "@/features/chat/connect-plan/connected-plans";
import { MultiPlanDemo } from "./MultiPlanDemo";

const TITLE = look(fontSize["2xl"], 600, { lh: 1.2, em: -0.03, family: font.display });
const BODY = look(fontSize.md, font.sansWeight, { lh: 1.5 });

const SEEN_KEY = "stella.multiPlanTip.seen";
// Connecting a plan settles over a moment (sign-in card closing, What's New or an opt-in taking its turn).
const SETTLE_MS = 1200;

/**
 * Once two or more AI subscriptions are connected (Claude, ChatGPT, Gemini), shows once how to use them together.
 * Seen is kept on the account (every device) and on this computer (signed out, or before the account answers).
 */
export function MultiPlanTipDialog() {
  const t = useT();
  const tokens = useTokens();
  const plans = useConnectedPlans();
  const { isAuthenticated } = useAuthState();
  const prompt = useAccountPrompt("multi-plan-tip");
  const { owner, record } = prompt;
  const answerOnAccount = prompt.answer;
  const [, reread] = useReducer((n: number) => n + 1, 0);
  const seenHere = Boolean(uiState.getItem(SEEN_KEY)) || (owner ? Boolean(uiState.getItem(`${SEEN_KEY}:${owner}`)) : false);
  const seen = seenHere || record != null || (isAuthenticated && record === undefined);

  const alwaysOn = useAlwaysOn().status;
  const upkeep = useUpkeepChoice();
  const whatsNewOpen = useWhatsNewOpen();
  const othersAsking = Boolean(alwaysOn?.eligible && alwaysOn.choice === null) || upkeep.loading || upkeep.choice === "ask" || whatsNewOpen;
  const wanted = connectedPlanCount(plans) >= 2 && !seen && !othersAsking;

  const [open, setOpen] = useState(false);
  useEffect(() => {
    if (!wanted) return;
    const timer = setTimeout(() => setOpen(true), SETTLE_MS);
    return () => clearTimeout(timer);
  }, [wanted]);

  const dismiss = useCallback(() => {
    setOpen(false);
    uiState.setItem(owner ? `${SEEN_KEY}:${owner}` : SEEN_KEY, "1");
    reread();
    if (owner) void answerOnAccount("seen").catch(() => undefined);
  }, [owner, answerOnAccount]);

  if (!open || (seen && !seenHere && record != null)) return null;
  return (
    <Dialog id="multi-plan-tip-dialog" open size="md" fit label={t("global.multiPlanTip.title")} onOpenChange={(next) => !next && dismiss()}>
      <col w="full" align="center" pt={24} px={28} pb={24}>
        <MultiPlanDemo plans={plans} />
        <text {...TITLE} color={tokens.c.textStrong} role="heading" textAlign="center" balance mt={22}>
          {t("global.multiPlanTip.title")}
        </text>
        <text {...BODY} color={tokens.c.mutedForeground} textAlign="center" balance maxW={400} mt={8}>
          {t("global.multiPlanTip.body")}
        </text>
        <row w="full" mt={24}>
          <col grow={1}>
            <Button id="multi-plan-tip-got-it" variant="primary" size="lg" w="full" autoFocus onPress={dismiss}>
              {t("global.multiPlanTip.gotIt")}
            </Button>
          </col>
        </row>
      </col>
    </Dialog>
  );
}