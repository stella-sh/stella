import { useState } from "react";
import { Button, Dialog, MotifIllustration } from "@/kit";
import { font, fontSize, look, useTokens } from "@/theme";
import { useT } from "@/shared/i18n";
import { useComposerFocusOnClose } from "@/chat/composer-focus-return";
import { useUpkeepChoice } from "./use-upkeep-choice";

const TITLE = look(fontSize["2xl"], 600, { lh: 1.2, em: -0.03, family: font.display });
const BODY = look(fontSize.md, font.sansWeight, { lh: 1.5 });

export function UpkeepOptInDialog() {
  const { choice, loading, answer } = useUpkeepChoice();
  const [busy, setBusy] = useState<"on" | "off" | null>(null);
  const [answered, setAnswered] = useState(false);
  const t = useT();
  const tokens = useTokens();
  const open = !loading && choice === "ask" && !answered;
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
    <Dialog id="upkeep-opt-in-dialog" open size="sm" fit closeOnBackdrop={false} label={t("global.upkeepOptIn.title")} onOpenChange={(open) => !open && void decide("off")}>
      <col w="full" align="center" pt={24} px={28} pb={24}>
        <MotifIllustration id="upkeep-opt-in-art" motif="tidy" />
        <text {...TITLE} color={tokens.c.textStrong} role="heading" textAlign="center" balance mt={6}>
          {t("global.upkeepOptIn.title")}
        </text>
        <text {...BODY} color={tokens.c.mutedForeground} textAlign="center" balance maxW={330} mt={8}>
          {t("global.upkeepOptIn.body")}
        </text>
        <row w="full" gap={10} mt={24}>
          <col grow={1}>
            <Button id="upkeep-opt-in-not-now" size="lg" w="full" disabled={busy !== null} busy={busy === "off"} onPress={() => void decide("off")}>
              {t("global.upkeepOptIn.notNow")}
            </Button>
          </col>
          <col grow={1}>
            <Button id="upkeep-opt-in-turn-on" variant="primary" size="lg" w="full" autoFocus disabled={busy !== null} busy={busy === "on"} onPress={() => void decide("on")}>
              {t("global.upkeepOptIn.turnOn")}
            </Button>
          </col>
        </row>
      </col>
    </Dialog>
  );
}
