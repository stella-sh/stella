import { useEffect, useState } from "react";
import { Button, Dialog, MotifIllustration } from "@/kit";
import { font, fontSize, look, useTokens } from "@/theme";
import { useT } from "@/shared/i18n";
import { useComposerFocusOnClose } from "@/chat/composer-focus-return";
import { useUpkeepChoice } from "@/features/upkeep/use-upkeep-choice";
import { useAlwaysOn, useAlwaysOnPlansText } from "./use-always-on";

const TITLE = look(fontSize["2xl"], 600, { lh: 1.2, em: -0.03, family: font.display });
const BODY = look(fontSize.md, font.sansWeight, { lh: 1.5 });

let upkeepAskedThisRun = false;

/** Asks an eligible, undecided account once; never in the same run as the upkeep question. */
export function AlwaysOnOptInDialog() {
  const { status, answer } = useAlwaysOn();
  const plansText = useAlwaysOnPlansText(status);
  const upkeep = useUpkeepChoice();
  const [busy, setBusy] = useState<"on" | "off" | null>(null);
  const [answered, setAnswered] = useState(false);
  const t = useT();
  const tokens = useTokens();
  useEffect(() => {
    if (upkeep.choice === "ask") upkeepAskedThisRun = true;
  }, [upkeep.choice]);
  const open =
    Boolean(status?.eligible && status.choice === null) &&
    !answered &&
    !upkeep.loading &&
    upkeep.choice !== "ask" &&
    !upkeepAskedThisRun;
  useComposerFocusOnClose(open);
  if (!open) return null;
  const decide = async (next: "on" | "off") => {
    if (busy) return;
    setBusy(next);
    try {
      await answer(next);
      setAnswered(true);
    } catch {
      // Left open: answered again.
    } finally {
      setBusy(null);
    }
  };
  return (
    <Dialog id="always-on-opt-in-dialog" open size="sm" fit closeOnBackdrop={false} label={t("global.alwaysOnOptIn.title")} onOpenChange={(open) => !open && void decide("off")}>
      <col w="full" align="center" pt={24} px={28} pb={24}>
        <MotifIllustration id="always-on-opt-in-art" motif="working" />
        <text {...TITLE} color={tokens.c.textStrong} role="heading" textAlign="center" balance mt={6}>
          {t("global.alwaysOnOptIn.title")}
        </text>
        <text {...BODY} color={tokens.c.mutedForeground} textAlign="center" balance maxW={340} mt={8}>
          {t("global.alwaysOnOptIn.body")}
        </text>
        {plansText ? (
          <text {...BODY} color={tokens.c.mutedForeground} textAlign="center" balance maxW={340} mt={6}>
            {plansText}
          </text>
        ) : null}
        <row w="full" gap={10} mt={24}>
          <col grow={1}>
            <Button id="always-on-opt-in-not-now" size="lg" w="full" disabled={busy !== null} busy={busy === "off"} onPress={() => void decide("off")}>
              {t("global.alwaysOnOptIn.notNow")}
            </Button>
          </col>
          <col grow={1}>
            <Button id="always-on-opt-in-turn-on" variant="primary" size="lg" w="full" autoFocus disabled={busy !== null} busy={busy === "on"} onPress={() => void decide("on")}>
              {t("global.alwaysOnOptIn.turnOn")}
            </Button>
          </col>
        </row>
      </col>
    </Dialog>
  );
}
