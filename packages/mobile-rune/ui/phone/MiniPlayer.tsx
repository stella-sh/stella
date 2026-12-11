import { useEffect, useMemo } from "react";
import { onPhoneEvent } from "../native/app";
import { useT } from "@/shared/i18n";
import { DisplayFileSourceContext } from "@/shared/hooks/display-file-source";
import { mediaDock, useMediaDock, usePictureInPicture } from "../../../desktop-rune/ui/shell/display/media-tab/media-dock";
import { VideoPoster } from "../../../desktop-rune/ui/shell/display/media-tab/MediaTabContent";
import { formatTime } from "../../../desktop-rune/ui/shell/display/media-tab/MediaControls";
import { GlassSheen } from "../../../desktop-rune/ui/shell/glass";
import { usePhoneViewerCovers } from "../../../desktop-rune/ui/shell/phone";
import { Icon } from "../../../desktop-rune/ui/kit";
import { alpha, radius, useTokens } from "../../../desktop-rune/ui/theme";
import { PHONE_TOPBAR_H } from "../../../desktop-rune/ui/shell/metrics";
import { glyph } from "./icons";
import { phoneGlass } from "./kit";
import { held, stageFollow, type Stage } from "./stage";
import type { PhoneInsets } from "./insets";

// The mini player: a sound or video that was playing when its file closed, docked under the top
// bar's buttons on every tab (media-dock.ts has the why). Its name and where it is, play/pause and ×;
// the rest of the bar opens the file again where it is playing.

/** The bar's height; tab pages start this much (and its gap) lower while it shows. */
export const MINI_PLAYER_H = 48;
/** Between the top bar's buttons and the bar. */
export const MINI_PLAYER_GAP = 8;
const EDGE = 10;
const ART = 36;
const BUTTON = 40;
/** Above tab pages (40) and the top bar (41), under the viewer (44+) and drawers' veil (60). */
const RAISE = 42;
const INSTANT = { dur: 0 };
/** Gone with the top bar as a drawer opens (PhoneChrome's TOPBAR_FADE). */
const FADE = held([[0, 1], [0.22, 0]]);

const PLAY = `<path d="M8 5.2v13.6c0 .8.9 1.3 1.6.9l10.6-6.8c.6-.4.6-1.3 0-1.7L9.6 4.3C8.9 3.9 8 4.4 8 5.2Z" fill="currentColor"/>`;
const PAUSE = `<rect x="6.2" y="4.6" width="4.2" height="14.8" rx="1.3" fill="currentColor"/><rect x="13.6" y="4.6" width="4.2" height="14.8" rx="1.3" fill="currentColor"/>`;

/** Where the bar's top edge is, for anything laid out under it. */
export const miniPlayerTop = (insets: PhoneInsets) => insets.top + PHONE_TOPBAR_H + MINI_PLAYER_GAP;

/** The room tab pages leave at their top for the bar: none while nothing is docked. */
export function useMiniPlayerSpace(): number {
  return useMediaDock().clip ? MINI_PLAYER_H + MINI_PLAYER_GAP : 0;
}

type PipEvent = { kind: string; target?: string | null; active?: boolean };

/** The app's Picture in Picture: which clip its window shows, and a tap back into the app from it. */
function usePictureInPictureEvents() {
  useEffect(
    () =>
      onPhoneEvent<PipEvent>("media", (e) => {
        if (e.kind === "restore" && typeof e.target === "string") mediaDock.restore(e.target);
        else if (e.kind === "pip") mediaDock.notePictureInPicture(e.active && typeof e.target === "string" ? e.target : null);
      }),
    [],
  );
}

export function MiniPlayer({ insets, st, hidden }: { insets: PhoneInsets; st: Stage; hidden: boolean }) {
  usePictureInPictureEvents();
  const pip = usePictureInPicture();
  const t = useTokens();
  const tr = useT();
  const m = phoneGlass(t);
  const { clip, playing, time, duration } = useMediaDock();
  const covered = usePhoneViewerCovers();
  const top = miniPlayerTop(insets);
  const follow = useMemo(() => {
    const base = stageFollow(st, top, MINI_PLAYER_H);
    return { stage: { ...base.stage, opacity: FADE }, origin: base.origin };
  }, [st.travel, st.size.h, top]);
  if (!clip) return null;
  const progress = duration > 0 ? Math.min(1, Math.max(0, time / duration)) : 0;
  const ink = t.c.textStrong;
  const weak = alpha(t.c.textStrong, t.dark ? 0.62 : 0.56);
  return (
    <box
      id="phone-mini-player"
      fixed
      absolute={{ left: EDGE + insets.left, right: EDGE + insets.right, top }}
      h={MINI_PLAYER_H}
      raise={RAISE}
      stage={follow.stage}
      origin={follow.origin}
      motion={INSTANT}
      fadeThrough
      hidden={hidden || covered || pip === clip.id}
      inert={st.live}
    >
      <row
        id="phone-mini-player-bar"
        role="button"
        label={clip.title}
        focusable
        w="full"
        h="full"
        radius={radius.full}
        fx={m.fx}
        fill={m.fill}
        border={m.border}
        pl={6}
        pr={4}
        gap={10}
        align="center"
        pressScale={0.98}
        onPress={() => mediaDock.reopen()}
      >
        <GlassSheen radius={MINI_PLAYER_H / 2} />
        {clip.kind === "video" ? (
          <box w={ART + 18} h={ART} radius={ART / 2} clip={ART / 2} fill={alpha(ink, 0.1)} shrink={false} center inert>
            <DisplayFileSourceContext value={clip.source}>
              <VideoPoster filePath={clip.filePath} />
            </DisplayFileSourceContext>
          </box>
        ) : (
          <box w={ART} h={ART} radius={radius.full} fill={alpha(ink, t.dark ? 0.12 : 0.08)} shrink={false} center inert>
            <Icon icon={glyph("waveform")} size={18} color={ink} />
          </box>
        )}
        <col grow={1} minW={0} gap={1} inert>
          <text size={14} weight={600} tracking={-0.1} color={ink} maxLines={1} truncate>
            {clip.title}
          </text>
          <text size={12} weight={500} features="'tnum' 1" color={weak} maxLines={1}>
            {duration > 0 ? `${formatTime(time)} / ${formatTime(duration)}` : formatTime(time)}
          </text>
        </col>
        <box
          id="phone-mini-player-toggle"
          role="button"
          label={playing ? tr("shell.audioPlayer.pause") : tr("shell.audioPlayer.play")}
          focusable
          w={BUTTON}
          h={BUTTON}
          radius={radius.full}
          center
          shrink={false}
          pressFill={alpha(ink, 0.1)}
          pressScale={0.9}
          onPress={() => mediaDock.toggle()}
        >
          <icon svg={playing ? PAUSE : PLAY} view={24} size={20} color={ink} />
        </box>
        <box
          id="phone-mini-player-close"
          role="button"
          label={tr("common.close")}
          focusable
          w={BUTTON}
          h={BUTTON}
          radius={radius.full}
          center
          shrink={false}
          pressFill={alpha(ink, 0.1)}
          pressScale={0.9}
          onPress={() => mediaDock.stop()}
        >
          <Icon icon={glyph("xmark")} size={16} color={weak} />
        </box>
        <box absolute={{ left: MINI_PLAYER_H / 2, right: MINI_PLAYER_H / 2, bottom: 4 }} h={2} radius={1} fill={alpha(ink, 0.1)} inert>
          <box absolute={{ left: 0, top: 0, bottom: 0 }} w={`${progress * 100}%`} radius={1} fill={alpha(ink, 0.7)} />
        </box>
      </row>
    </box>
  );
}