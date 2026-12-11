import { memo, useEffect, useId, useMemo, useRef, useState } from "react";
import { driveLinkPath } from "@stella/contracts/cloud-world-paths";
import { driveFileLink, type DriveOwner } from "@/features/cloud/CloudFileSource";
import { useLocalMediaFailure } from "@/shared/hooks/use-local-media-failure";
import { Icon, Icons } from "../../kit";
import { radius, useTokens, fontSize } from "../../theme";
import { rune } from "../engine";

const PLOT_HEIGHT = 44;
const BAR_GAP = 1;
const CURSOR_POLL_MS = 33;

/** Builds a single SVG path string for all waveform bars so Rune draws and caches them in one GPU texture. */
const buildWaveformPath = (peaks: readonly number[], plotW: number): string => {
  if (plotW <= 0 || peaks.length === 0) return "";
  const step = plotW / peaks.length;
  const barW = Math.max(1, step - BAR_GAP);
  const parts: string[] = [];
  for (let index = 0; index < peaks.length; index += 1) {
    const barH = Math.max(0.04, peaks[index] ?? 0) * PLOT_HEIGHT;
    const x = +(index * step).toFixed(2);
    const y = +((PLOT_HEIGHT - barH) / 2).toFixed(2);
    const w = +barW.toFixed(2);
    const h = +barH.toFixed(2);
    parts.push(`M${x} ${y}h${w}v${h}h${-w}Z`);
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
  /** For a Drive link: whose Drive it is in (a paired computer's chat), as the viewer reads it. */
  driveOwner?: DriveOwner;
}) {
  const tokens = useTokens();
  const id = `waveform:${useId()}`;
  const [armed, setArmed] = useState(false);
  const [playing, setPlaying] = useState(false);
  const [polling, setPolling] = useState(false);
  const [progress, setProgress] = useState(0);
  const [plotW, setPlotW] = useState(0);
  const { failure, onError } = useLocalMediaFailure(filePath, "audio file");
  const playingRef = useRef(false);
  const startedPlaybackRef = useRef(false);
  // A Drive link (`stella://drive/…`) isn't something a player can open: it plays from the file's
  // signed link, asked for when Play is first pressed, exactly as the viewer does.
  const drivePath = driveLinkPath(filePath);
  const [playable, setPlayable] = useState<{ filePath: string; url: string } | null>(null);
  const src = drivePath ? (playable?.filePath === filePath ? playable.url : null) : filePath;
  useEffect(() => {
    if (!armed || !drivePath) return;
    let live = true;
    void driveFileLink(drivePath, driveOwner).then(
      (link) => {
        if (live) setPlayable({ filePath, url: link.url });
      },
      () => {
        if (!live) return;
        setArmed(false);
        setPolling(false);
        onError();
      },
    );
    return () => {
      live = false;
    };
  }, [armed, drivePath, driveOwner, filePath, onError]);

  // Poll playback cursor ONLY while playing (or waiting for autoplay right after Play is pressed).
  // Stops immediately when paused, ended, or errored so idle/paused audio tiles do 0 bridge IPC.
  useEffect(() => {
    if (!armed || !polling || !src) return;
    let live = true;
    const timer = setInterval(() => {
      void rune()
        .media.state(id)
        .then((state) => {
          if (!live) return;
          if (state.error) {
            clearInterval(timer);
            playingRef.current = false;
            startedPlaybackRef.current = false;
            setPlaying(false);
            setPolling(false);
            onError();
            return;
          }
          if (state.playing) startedPlaybackRef.current = true;
          const ended = !state.playing && playingRef.current && state.duration !== null && state.time >= state.duration - 0.05;
          playingRef.current = state.playing;
          setPlaying(state.playing);
          setProgress(ended ? 0 : state.duration ? Math.min(1, state.time / state.duration) : 0);
          if (!state.playing && startedPlaybackRef.current) {
            startedPlaybackRef.current = false;
            setPolling(false);
          }
        })
        .catch(() => undefined);
    }, CURSOR_POLL_MS);
    return () => {
      live = false;
      clearInterval(timer);
    };
  }, [armed, polling, src, id, onError]);

  const roundedPlotW = Math.round(plotW);
  const waveformPaths = useMemo(() => {
    const d = buildWaveformPath(peaks, roundedPlotW);
    return d ? [{ d, fill: tokens.c.mutedForeground }] : null;
  }, [peaks, roundedPlotW, tokens.c.mutedForeground]);

  return (
    <row absolute={{ left: 0, top: 0, right: 0, bottom: 0 }} align="center" gap={8} px={10}>
      <box
        role="button"
        focusable
        label={playing ? "Pause" : "Play"}
        shrink={false}
        w={24}
        h={24}
        center
        radius={radius.full}
        fill={tokens.c.background}
        border={tokens.c.panelSurfaceBorder}
        cursor="pointer"
        focusRing={{ color: tokens.c.ring, width: 2, offset: 0 }}
        onPress={() => {
          if (!armed) {
            startedPlaybackRef.current = false;
            setArmed(true);
            setPolling(true);
            return;
          }
          if (playing) {
            playingRef.current = false;
            startedPlaybackRef.current = false;
            setPlaying(false);
            setPolling(false);
            void rune().media.pause(id);
          } else {
            startedPlaybackRef.current = false;
            setPolling(true);
            void rune().media.play(id);
          }
        }}
      >
        <Icon icon={playing ? Icons.stella.Pause : Icons.stella.Play} size={12} color={tokens.c.foreground} />
      </box>
      <box grow={1} minW={0} h={PLOT_HEIGHT} inert onSize={(r) => setPlotW(Math.round(r.w))}>
        {roundedPlotW > 0 && waveformPaths ? (
          <vector
            absolute={{ left: 0, top: 0 }}
            w={roundedPlotW}
            h={PLOT_HEIGHT}
            viewBox={[roundedPlotW, PLOT_HEIGHT]}
            paths={waveformPaths}
            cache
            inert
          />
        ) : null}
        <box absolute={{ left: 0, top: 0, bottom: 0 }} w={1.5} fill={tokens.c.primary} x={progress * roundedPlotW} />
      </box>
      {failure ? (
        <text shrink={false} size={fontSize["2xs"]} features="'tnum' 1" color={tokens.c.mutedForeground} title={failure} role="status">
          Unavailable
        </text>
      ) : durationLabel ? (
        <text size={fontSize["2xs"]} features="'tnum' 1" color={tokens.c.mutedForeground}>
          {durationLabel}
        </text>
      ) : null}
      {armed && src ? <audio id={id} src={src} autoplay w={0} h={0} /> : null}
    </row>
  );
});
