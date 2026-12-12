import { Button, Dialog } from "@/kit";
import { font, fontSize, look, useTokens } from "@/theme";
import { useT } from "@/shared/i18n";
import { useReducedMotion } from "@/shared/lib/interface-preferences";
import { formatShortcut } from "@/shell/dock/StellaOptionsMenu";
import { useShowStellaIntro, useShowStellaStatus } from "./use-show-stella";
import introClip from "../../../public/record-screen-intro.mp4";
import introStill from "../../../public/record-screen-intro.jpg";

const TITLE = look(fontSize["2xl"], 600, { lh: 1.2, em: -0.03, family: font.display });
const BODY = look(fontSize.md, font.sansWeight, { lh: 1.5 });
const NOTE = look(fontSize.sm, font.sansWeight, { lh: 1.45 });
const DIALOG_W = 480;
const CLIP_INSET = 12;
// The clip is 16:9, inset like a screen; its recording edge is drawn with this same corner (40px at 1280 wide).
const CLIP_RADIUS = 14;
const CLIP_W = DIALOG_W - 2 - CLIP_INSET * 2;
const CLIP_H = Math.round((CLIP_W * 9) / 16);
// The clip's own backdrop, so the frame never flashes the dialog fill before the first frame.
const CLIP_BACKDROP = "#0d1426";

/** Record screen's first use on this computer: what it is, then start or close. */
export function ShowStellaIntroDialog() {
  const { intro, answer } = useShowStellaIntro();
  const status = useShowStellaStatus();
  const reduced = useReducedMotion();
  const t = useT();
  const tokens = useTokens();
  if (!intro?.open) return null;
  const shortcut = status?.shortcut ? formatShortcut(status.shortcut) : "";
  // What happens next first (macOS's own permission prompt), then how to do it again later.
  const notes = [
    intro.asksScreenPermission ? t("features.showStella.intro.permission") : "",
    shortcut ? t("features.showStella.intro.shortcut", { shortcut }) : "",
  ].filter(Boolean);
  return (
    <Dialog id="show-stella-intro" open size="md" fit closeOnBackdrop={false} label={t("features.showStella.intro.title")} onOpenChange={(open) => !open && answer(false)}>
      <col w="full">
        <box id="show-stella-intro-clip" w={CLIP_W} h={CLIP_H} mt={CLIP_INSET} mx={CLIP_INSET} radius={CLIP_RADIUS} fill={CLIP_BACKDROP} clip={CLIP_RADIUS} inert>
          {reduced ? (
            <image src={introStill} w={CLIP_W} h={CLIP_H} fit="cover" />
          ) : (
            <video src={introClip} autoplay muted loopMedia fit="cover" w={CLIP_W} h={CLIP_H} />
          )}
        </box>
        <col w="full" pt={20} px={24} pb={24}>
          <text {...TITLE} color={tokens.c.textStrong} role="heading" balance>
            {t("features.showStella.intro.title")}
          </text>
          <text {...BODY} color={tokens.c.mutedForeground} mt={8}>
            {t("features.showStella.intro.body")}
          </text>
          {notes.length ? (
            <text {...NOTE} color={tokens.c.textWeak} mt={10}>
              {notes.join(" ")}
            </text>
          ) : null}
          <row w="full" gap={10} mt={22}>
            <col grow={1}>
              <Button id="show-stella-intro-not-now" size="lg" w="full" onPress={() => answer(false)}>
                {t("features.showStella.intro.notNow")}
              </Button>
            </col>
            <col grow={1}>
              <Button id="show-stella-intro-start" variant="primary" size="lg" w="full" autoFocus onPress={() => answer(true)}>
                {t("features.showStella.intro.start")}
              </Button>
            </col>
          </row>
        </col>
      </col>
    </Dialog>
  );
}