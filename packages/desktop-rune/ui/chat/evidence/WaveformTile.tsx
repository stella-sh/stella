import { memo, useMemo, useState } from "react";
import { EVIDENCE_TILE_WIDTH } from "@stella/contracts/chat-evidence";
import type { DriveOwner } from "@/features/cloud/CloudFileSource";
import { useT } from "@/shared/i18n";
import { useFileAudio } from "@/shell/display/media-tab/FileAudio";
import { formatTime, ScrubArea } from "@/shell/display/media-tab/MediaControls";
import { Icon, Icons } from "../../kit";
import { radius, useTokens, fontSize } from "../../theme";

const PLOT_HEIGHT = 44;
const BUTTON = 26;
const GAP = 8;
const INSET = 10;
const TIME = 34;
const PLOT_WIDTH = EVIDENCE_TILE_WIDTH.audio - BUTTON - 2 * (INSET + GAP) - TIME;

// The tile has a fixed width. Draw on the first frame, without waiting for a
// layout callback from a recycled row, and never overlap adjacent bars.
const buildWaveformPath = (peaks: readonly number[]): string => {
  const bars = Math.min(peaks.length, Math.floor(PLOT_WIDTH / 2));
  const parts: string[] = [];
  for (let i = 0; i < bars; i++) {
    const start = Math.floor(i * peaks.length / bars);
    const end = Math.floor((i + 1) * peaks.length / bars);
    let peak = 0;
    for (let j = start; j < end; j++) peak = Math.max(peak, peaks[j] ?? 0);
    const h = Math.max(2, Math.round(peak * PLOT_HEIGHT));
    const x = Math.floor(i * PLOT_WIDTH / bars);
    const w = Math.floor((i + 1) * PLOT_WIDTH / bars) - x - 1;
    parts.push(`M${x} ${(PLOT_HEIGHT - h) / 2}h${w}v${h}h${-w}Z`);
  }
  return parts.join("");
};

export const WaveformTile = memo(function WaveformTile({
  peaks,
  filePath,
  durationLabel,
  driveOwner,
}: {
  peaks: number[];
  filePath: string;
  durationLabel?: string;
  driveOwner?: DriveOwner;
}) {
  const tokens = useTokens();
  const t = useT();
  const { playing, toggle, seekRatio, clock, failed, failure, pendingSeek } = useFileAudio(filePath, driveOwner);
  const [drag, setDrag] = useState<number | null>(null);
  const progress = drag ?? pendingSeek ?? (clock?.duration ? Math.min(1, clock.current / clock.duration) : 0);
  const paths = useMemo(() => [{ d: buildWaveformPath(peaks), fill: tokens.c.mutedForeground }], [peaks, tokens.c.mutedForeground]);
  return (
    <row absolute={{ left: 0, top: 0, right: 0, bottom: 0 }} align="center" gap={GAP} px={INSET}>
      <box
        role="button"
        focusable
        label={playing ? t("app.chat.evidence.pause") : t("app.chat.evidence.play")}
        shrink={false}
        w={BUTTON}
        h={BUTTON}
        center
        radius={radius.full}
        fill={tokens.c.background}
        border={tokens.c.panelSurfaceBorder}
        cursor="pointer"
        focusRing={{ color: tokens.c.ring, width: 2, offset: 0 }}
        onPress={toggle}
      >
        <Icon icon={playing ? Icons.stella.Pause : Icons.stella.Play} size={12} color={tokens.c.foreground} />
      </box>
      <box role="slider" label={t("shell.audioPlayer.seek")} w={PLOT_WIDTH} h={PLOT_HEIGHT}>
        <vector absolute={{ left: 0, top: 0 }} w={PLOT_WIDTH} h={PLOT_HEIGHT} viewBox={[PLOT_WIDTH, PLOT_HEIGHT]} paths={paths} cache inert />
        <box absolute={{ left: 0, top: 0, bottom: 0 }} w={2} fill={tokens.c.primary} x={progress * (PLOT_WIDTH - 2)} instant inert />
        <ScrubArea inset={{ left: 0, right: 0, top: 0, bottom: 0 }} onScrub={(x, phase) => {
          const ratio = Math.max(0, Math.min(1, x / PLOT_WIDTH));
          setDrag(phase === "end" ? null : ratio);
          seekRatio(ratio);
        }} />
      </box>
      <text w={TIME} textAlign="end" size={fontSize["2xs"]} features="'tnum' 1" color={tokens.c.mutedForeground} nowrap truncate>
        {clock?.duration && (playing || progress > 0) ? formatTime(progress * clock.duration) : durationLabel}
      </text>
      {failed ? (
        <text absolute={{ left: INSET, right: INSET, bottom: 8 }} textAlign="center" size={fontSize["2xs"]} color={tokens.c.mutedForeground} title={failure ?? undefined} maxLines={2} truncate inert>
          {failure ?? t("app.chat.evidence.unavailable")}
        </text>
      ) : null}
    </row>
  );
});
