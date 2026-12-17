import { onPhone } from "../../phone";
import type { NowPlaying } from "@/shell/media-session";
import { memo, useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import type { Insets, KeyEvent, SurfacePointer } from "../../../../host/rune-jsx/props";
import { useT } from "@/shared/i18n";
import { Icon, Icons, useRetainedSurfaceActive } from "../../../kit";
import { alpha, look, radius, useTokens, fixed, fontSize } from "../../../theme";
import { systemFontFamily } from "../../../theme/system-font";
import { useViewerPager } from "../../workspace-stage/viewer-pager";

/** The phone audio panel's corner. */
const MEDIA_PANEL_RADIUS = 16;

const PLAYING_POLL_MS = 33;
const IDLE_POLL_MS = 250;
const PAUSED_SETTLED_POLL_MS = 500;
const HIDDEN_CONTROLS_POLL_MS = 500;
const VIDEO_CONTROLS_IDLE_MS = 2500;
const EASE = { dur: 0.18, bounce: 0 };

const PLAY_FILLED = `<path d="M8.25 5.6v12.8c0 .87.96 1.4 1.7.93l10.06-6.4a1.1 1.1 0 0 0 0-1.86L9.95 4.67c-.74-.47-1.7.06-1.7.93Z" fill="currentColor"/>`;
const CHROME_PLAY = `<path d="M8 5v14l11-7z" fill="currentColor"/>`;
const CHROME_PAUSE = `<path d="M6 19h4V5H6v14zm8-14v14h4V5h-4z" fill="currentColor"/>`;
const CHROME_VOLUME = `<path d="M3 9v6h4l5 5V4L7 9H3zm13.5 3A4.5 4.5 0 0 0 14 7.97v8.05c1.48-.73 2.5-2.25 2.5-4.02zM14 3.23v2.06c2.89.86 5 3.54 5 6.71s-2.11 5.85-5 6.71v2.06c4.01-.91 7-4.49 7-8.77s-2.99-7.86-7-8.77z" fill="currentColor"/>`;
const CHROME_MUTED = `<path d="M16.5 12A4.5 4.5 0 0 0 14 7.97v2.21l2.45 2.45c.03-.2.05-.41.05-.63zm2.5 0c0 .94-.2 1.82-.54 2.64l1.51 1.51A8.8 8.8 0 0 0 21 12c0-4.28-2.99-7.86-7-8.77v2.06c2.89.86 5 3.54 5 6.71zM4.27 3 3 4.27 7.73 9H3v6h4l5 5v-6.73l4.25 4.25c-.67.52-1.42.93-2.25 1.18v2.06a8.99 8.99 0 0 0 3.69-1.81L19.73 21 21 19.73l-9-9L4.27 3zM12 4 9.91 6.09 12 8.18V4z" fill="currentColor"/>`;
const CHROME_FULLSCREEN = `<path d="M7 14H5v5h5v-2H7v-3zm-2-4h2V7h3V5H5v5zm12 7h-3v2h5v-5h-2v3zM14 5v2h3v3h2V5h-5z" fill="currentColor"/>`;
const CHROME_FULLSCREEN_EXIT = `<path d="M5 16h3v3h2v-5H5v2zm3-8H5v2h5V5H8v3zm6 11h2v-3h3v-2h-5v5zm2-11V5h-2v5h5V8h-3z" fill="currentColor"/>`;
const CHROME_MORE = `<path d="M12 8c1.1 0 2-.9 2-2s-.9-2-2-2-2 .9-2 2 .9 2 2 2zm0 2c-1.1 0-2 .9-2 2s.9 2 2 2 2-.9 2-2-.9-2-2-2zm0 6c-1.1 0-2 .9-2 2s.9 2 2 2 2-.9 2-2-.9-2-2-2z" fill="currentColor"/>`;

export const formatTime = (seconds: number): string => {
  if (!Number.isFinite(seconds) || seconds < 0) seconds = 0;
  const hours = Math.floor(seconds / 3600);
  const mins = Math.floor((seconds % 3600) / 60);
  const secs = Math.floor(seconds % 60).toString().padStart(2, "0");
  return hours > 0 ? `${hours}:${mins.toString().padStart(2, "0")}:${secs}` : `${mins}:${secs}`;
};

type Clock = { playing: boolean; current: number; duration: number; buffered: [number, number][]; error: string | null };

const sameRanges = (a: [number, number][], b: [number, number][]) => a.length === b.length && a.every((r, i) => r[0] === b[i]![0] && r[1] === b[i]![1]);

type MediaClockOptions = {
  /** False when this media tab lives in a hidden retained surface: pause polling completely. */
  active: boolean;
  /** True when the component renders interactive playback controls (timeline/time). */
  hasControls: boolean;
  /** True when controls are currently visible during playback (hover/awake/scrubbing, or always for AudioPlayer). */
  controlsVisibleWhenPlaying: boolean;
  /** True when the caller needs error notifications even without controls. */
  needsErrors: boolean;
};

/** The engine player's position: fast while visible controls play, quiet when controls are faded out, silent when hidden. */
function useMediaClock(
  id: string,
  options: MediaClockOptions,
): readonly [Clock, (next: Partial<Clock>) => void, () => Promise<number>, () => void, () => number] {
  const [clock, setClock] = useState<Clock>({ playing: false, current: 0, duration: 0, buffered: [], error: null });
  const playingRef = useRef(false);
  const durationRef = useRef(0);
  const zeroReads = useRef(0);
  const latestTimeRef = useRef(0);
  const actionEpochRef = useRef(0);
  const optsRef = useRef(options);
  optsRef.current = options;
  const triggerReadRef = useRef<(() => void) | null>(null);
  const pollEnabled = options.active && (options.hasControls || options.needsErrors);

  useEffect(() => {
    if (!pollEnabled) {
      triggerReadRef.current = null;
      return;
    }
    let live = true;
    let inFlight = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const schedule = () => {
      if (!live) return;
      if (timer) clearTimeout(timer);
      const o = optsRef.current;
      const delay = playingRef.current
        ? o.hasControls && o.controlsVisibleWhenPlaying
          ? PLAYING_POLL_MS
          : HIDDEN_CONTROLS_POLL_MS
        : durationRef.current > 0
          ? PAUSED_SETTLED_POLL_MS
          : IDLE_POLL_MS;
      timer = setTimeout(read, delay);
    };
    const read = () => {
      if (!live || inFlight) return;
      inFlight = true;
      const readEpoch = actionEpochRef.current;
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      void stella.engine.media
        .state(id)
        .then((state) => {
          if (!live || readEpoch !== actionEpochRef.current) return;
          playingRef.current = state.playing;
          if (state.duration) durationRef.current = state.duration;
          // A player that has just paused can answer 0 for a moment while it settles (GStreamer
          // loses its position for a read): hold the last time unless 0 is still there next read.
          zeroReads.current = state.time === 0 ? zeroReads.current + 1 : 0;
          const settledTime =
            state.time === 0 && !state.playing && latestTimeRef.current > 0.5 && zeroReads.current < 3
              ? latestTimeRef.current
              : state.time;
          latestTimeRef.current = settledTime;

          const o = optsRef.current;
          const showTimeline = o.hasControls && (!state.playing || o.controlsVisibleWhenPlaying);
          setClock((prev) => {
            const duration = state.duration ?? prev.duration;
            const nextError = state.error ?? null;
            if (!showTimeline) {
              // Controls are faded out (or controls=false): avoid React commits on time/buffer ticks,
              // updating only if play state, error, or initial duration changed.
              if (prev.playing === state.playing && prev.error === nextError && prev.duration === duration) {
                return prev;
              }
              return { ...prev, playing: state.playing, duration, error: nextError };
            }
            const buffered = sameRanges(prev.buffered, state.buffered ?? []) ? prev.buffered : (state.buffered ?? []);
            const time = state.time === 0 && !state.playing && prev.current > 0.5 && zeroReads.current < 3 ? prev.current : state.time;
            const next = { playing: state.playing, current: time, duration, buffered, error: nextError };
            return prev.playing === next.playing && prev.current === next.current && prev.duration === next.duration && prev.buffered === next.buffered && prev.error === next.error
              ? prev
              : next;
          });
        })
        .catch(() => undefined)
        .finally(() => {
          inFlight = false;
          schedule();
        });
    };
    triggerReadRef.current = read;
    read();
    return () => {
      live = false;
      triggerReadRef.current = null;
      if (timer) clearTimeout(timer);
    };
  }, [id, pollEnabled]);

  // Snap playhead/time immediately when faded controls wake up.
  useEffect(() => {
    if (options.active && options.hasControls && options.controlsVisibleWhenPlaying) {
      triggerReadRef.current?.();
    }
  }, [options.active, options.hasControls, options.controlsVisibleWhenPlaying]);

  const bumpEpoch = useCallback(() => {
    actionEpochRef.current += 1;
  }, []);

  const patch = useCallback((next: Partial<Clock>) => {
    actionEpochRef.current += 1;
    if (next.playing !== undefined) playingRef.current = next.playing;
    if (next.current !== undefined) latestTimeRef.current = next.current;
    setClock((prev) => ({ ...prev, ...next }));
  }, []);

  /** Authoritative playback position from the engine (handles looping wraps, pauses and faded controls). */
  const readCurrentTime = useCallback(async (): Promise<number> => {
    try {
      const state = await stella.engine.media.state(id);
      if (state.duration) durationRef.current = state.duration;
      const time =
        state.time === 0 && !state.playing && latestTimeRef.current > 0.5
          ? latestTimeRef.current
          : state.time;
      latestTimeRef.current = time;
      return time;
    } catch {
      return latestTimeRef.current;
    }
  }, [id]);

  const getLastKnownTime = useCallback(() => latestTimeRef.current, []);

  return [clock, patch, readCurrentTime, bumpEpoch, getLastKnownTime] as const;
}

/** The engine player's transport; `onError` hears once why a clip can't play. */
export function useTransport(
  id: string,
  options: MediaClockOptions,
  onError?: (message: string) => void,
) {
  const [clock, patch, readCurrentTime, bumpEpoch, getLastKnownTime] = useMediaClock(id, options);
  const reported = useRef<string | null>(null);
  const actionSeq = useRef(0);
  useEffect(() => {
    if (!clock.error || reported.current === clock.error) return;
    reported.current = clock.error;
    onError?.(clock.error);
  }, [clock.error, onError]);
  const toggle = useCallback(() => {
    const seq = ++actionSeq.current;
    if (clock.playing) {
      patch({ playing: false });
      void stella.engine.media
        .pause(id)
        .then(() => readCurrentTime())
        .then((time) => {
          if (actionSeq.current === seq) patch({ current: time });
        })
        .catch(() => undefined);
    } else {
      bumpEpoch();
      void readCurrentTime().then((now) => {
        if (actionSeq.current !== seq) return;
        const restart = clock.duration > 0 && now >= clock.duration - 0.05;
        patch({ playing: true, ...(restart ? { current: 0 } : { current: now }) });
        void (restart ? stella.engine.media.seek(id, 0) : Promise.resolve())
          .then(() => stella.engine.media.play(id))
          .catch(() => {
            if (actionSeq.current === seq) patch({ playing: false });
          });
      });
    }
  }, [bumpEpoch, clock.duration, clock.playing, id, patch, readCurrentTime]);
  const seekTo = useCallback(
    (seconds: number) => {
      if (clock.duration <= 0) return;
      actionSeq.current += 1;
      const time = Math.min(clock.duration, Math.max(0, seconds));
      patch({ current: time });
      void stella.engine.media.seek(id, time).catch(() => undefined);
    },
    [clock.duration, id, patch],
  );
  const seekBy = useCallback(
    (deltaSeconds: number) => {
      if (clock.duration <= 0) return;
      const seq = ++actionSeq.current;
      bumpEpoch();
      void readCurrentTime().then((now) => {
        if (actionSeq.current !== seq) return;
        const time = Math.min(clock.duration, Math.max(0, now + deltaSeconds));
        patch({ current: time });
        void stella.engine.media.seek(id, time).catch(() => undefined);
      });
    },
    [bumpEpoch, clock.duration, id, patch, readCurrentTime],
  );
  const seekRatio = useCallback((ratio: number) => seekTo(Math.min(1, Math.max(0, ratio)) * clock.duration), [clock.duration, seekTo]);
  return { clock, readCurrentTime, getLastKnownTime, toggle, seekTo, seekBy, seekRatio };
}

/** Mute and volume, as the player's own state: the engine takes them as props. */
export function useVolume(startMuted: boolean) {
  const [muted, setMuted] = useState(startMuted);
  const [volume, setVolumeState] = useState(1);
  const setVolume = useCallback((v: number) => {
    const next = Math.min(1, Math.max(0, v));
    setVolumeState(next);
    setMuted(next === 0);
  }, []);
  const toggleMute = useCallback(() => {
    if (!muted) return setMuted(true);
    if (volume === 0) setVolumeState(0.5);
    setMuted(false);
  }, [muted, volume]);
  const nudge = useCallback((delta: number) => setVolume((muted ? 0 : volume) + delta), [muted, volume, setVolume]);
  return { muted, volume, setVolume, toggleMute, nudge, level: muted ? 0 : volume };
}
type Volume = ReturnType<typeof useVolume>;

/** The keys every media player takes, as in a browser's and YouTube's players. */
const PLAYER_KEYS = ["Space", "k", "ArrowLeft", "ArrowRight", "j", "l", "ArrowUp", "ArrowDown", "m", "f", "Home", "End", "0", "1", "2", "3", "4", "5", "6", "7", "8", "9"];

function playerKey(
  key: string,
  { clock, toggle, seekTo, seekBy, volume, onFullSize }: { clock: Clock; toggle: () => void; seekTo: (seconds: number) => void; seekBy: (deltaSeconds: number) => void; volume: Volume; onFullSize?: () => void },
) {
  key = key === " " || key === "Spacebar" ? "Space" : key.length === 1 ? key.toLowerCase() : key;
  if (key === "Space" || key === "k") toggle();
  else if (key === "ArrowLeft") seekBy(-5);
  else if (key === "ArrowRight") seekBy(5);
  else if (key === "j") seekBy(-10);
  else if (key === "l") seekBy(10);
  else if (key === "ArrowUp") volume.nudge(0.1);
  else if (key === "ArrowDown") volume.nudge(-0.1);
  else if (key === "m") volume.toggleMute();
  else if (key === "f") onFullSize?.();
  else if (key === "Home") seekTo(0);
  else if (key === "End") seekTo(clock.duration);
  else if (/^[0-9]$/u.test(key)) seekTo((Number(key) / 10) * clock.duration);
}

/**
 * The hit area of a timeline or volume bar: a press lands the playhead where it is and a drag
 * follows the pointer, also past the bar's ends (the surface keeps the pointer while held).
 */
export function ScrubArea({ inset, onScrub }: { inset: Insets; onScrub: (x: number, phase: "start" | "move" | "end") => void }) {
  const held = useRef(false);
  const pending = useRef<{ x: number; y: number } | null>(null);
  return (
    <surface
      absolute={inset}
      touch="pan-y"
      cursor="pointer"
      onPointer={(e: SurfacePointer) => {
        if (e.kind === "down" && e.button === "left") {
          // On the phone a vertical pan here still scrolls the chat. Wait for
          // horizontal intent (or a tap) before touching the playback position.
          if (onPhone()) {
            pending.current = { x: e.x, y: e.y };
            return;
          }
          held.current = true;
          onScrub(e.x, "start");
        } else if (pending.current) {
          const dx = Math.abs(e.x - pending.current.x);
          const dy = Math.abs(e.y - pending.current.y);
          if (e.kind === "move" && !e.cancelled && Math.max(dx, dy) < 6) return;
          pending.current = null;
          if (e.cancelled || (dy >= 6 && dy >= dx)) return;
          if (e.kind === "up") onScrub(e.x, "end");
          else if (e.kind === "move" && e.buttons & 1) {
            held.current = true;
            onScrub(e.x, "start");
          }
        } else if (e.kind === "move" && held.current) {
          if (e.buttons & 1) onScrub(e.x, "move");
          else {
            held.current = false;
            onScrub(e.x, "end");
          }
        } else if (e.kind === "up" && held.current) {
          held.current = false;
          onScrub(e.x, "end");
        }
      }}
    />
  );
}

/** A mute button that grows a volume slider while the pointer is over it, as Chromium's does. */
const VolumeControl = memo(function VolumeControl({ id, volume, color, track, size = 40, iconSize = 21 }: { id: string; volume: Volume; color: string; track: string; size?: number; iconSize?: number }) {
  const t = useT();
  const pageDrag = useViewerPager()?.drag;
  const [hover, setHover] = useState(false);
  const [dragging, setDragging] = useState(false);
  const open = hover || dragging;
  const SLIDER_W = 56;
  return (
    <row align="center" onHover={setHover} shrink={false}>
      <box role="button" id={`${id}-mute`} label={volume.muted ? t("shell.audioPlayer.unmute") : t("shell.audioPlayer.mute")} focusable shrink={false} w={size} h={size} center radius={radius.full} onPress={volume.toggleMute} onDrag={pageDrag}>
        <icon svg={volume.level === 0 ? CHROME_MUTED : CHROME_VOLUME} view={24} size={iconSize} color={color} />
      </box>
      <col w={open ? SLIDER_W + 14 : 0} h={size} clip={0} motion={EASE} inert={!open} justify="center">
        <box
          role="slider"
          label={t("shell.audioPlayer.volume")}
          ml={7}
          w={SLIDER_W}
          h={3}
          radius={radius.full}
          fill={track}
        >
          <box absolute={{ left: 0, top: 0, bottom: 0 }} w={volume.level * SLIDER_W} radius={radius.full} fill={color} instant inert />
          <box absolute={{ left: 0, top: -4.5 }} x={volume.level * SLIDER_W - 6} w={12} h={12} radius={radius.full} fill={color} instant inert />
          <ScrubArea
            inset={{ left: -6, right: -6, top: -12, bottom: -12 }}
            onScrub={(x, phase) => {
              setDragging(phase !== "end");
              volume.setVolume((x - 6) / SLIDER_W);
            }}
          />
        </box>
      </col>
    </row>
  );
});

export type AudioPlayerProps = {
  id: string;
  src: string;
  onError?: (message: string) => void;
  /** Shown above the timeline. */
  title?: string;
  autoplay?: boolean;
  loop?: boolean;
  muted?: boolean;
  /** `"none"`: loaded with no Referer (a View's media; see the element's `referrer`). */
  referrer?: "none";
  /** What the system's media controls show (the phone's lock screen); defaults to `title`. */
  nowPlaying?: NowPlaying;
};

/** desktop-ui's `AudioPlayer`: round play button, scrubber with a knob on hover, elapsed and remaining time, and mute with a volume slider. Keys: Space/K play and pause, arrows and J/L seek, ↑/↓ volume, M mute. */
export function AudioPlayer({ id, src, onError, title, autoplay, loop, muted: startMuted = false, referrer, nowPlaying }: AudioPlayerProps) {
  const playing = nowPlaying ?? (title ? { title } : undefined);
  const surfaceActive = useRetainedSurfaceActive();
  const transport = useTransport(
    id,
    { active: surfaceActive, hasControls: true, controlsVisibleWhenPlaying: true, needsErrors: Boolean(onError) },
    onError,
  );
  const volume = useVolume(startMuted);
  return (
    <AudioControls id={id} title={title} transport={transport} volume={volume} press={transport.toggle} playing={transport.clock.playing}>
      <audio id={id} src={src} {...(referrer ? { referrer } : {})} {...(playing ? { nowPlaying: playing } : {})} absolute={{ left: 0, top: 0 }} w={1} h={1} inert muted={volume.muted} volume={volume.volume} {...(autoplay ? { autoplay: true } : {})} {...(loop ? { loopMedia: true } : {})} />
    </AudioControls>
  );
}

export function AudioControls({ id, title, transport, volume, press, playing, children }: {
  id: string;
  title?: string;
  transport: ReturnType<typeof useTransport>;
  volume: Volume;
  press: () => void;
  playing: boolean;
  children?: ReactNode;
}) {
  const t = useT();
  const tk = useTokens();
  const { clock, seekTo, seekBy, seekRatio } = transport;
  // In the phone viewer a sideways drag anywhere on the card but its timeline turns the page.
  const pageDrag = useViewerPager()?.drag;
  const [hover, setHover] = useState(false);
  const [scrubbing, setScrubbing] = useState(false);
  const trackW = useRef(0);
  const progress = clock.duration > 0 ? Math.min(1, clock.current / clock.duration) : 0;
  const remaining = Math.max(0, clock.duration - clock.current);
  const lifted = hover || scrubbing;
  return (
    <row
      w="full"
      align="center"
      gap={16}
      pl={18}
      pr={10}
      py={16}
      radius={MEDIA_PANEL_RADIUS}
      fill={alpha(tk.c.foreground, 0.04)}
      onDrag={pageDrag}
      keys={PLAYER_KEYS}
      onKey={({ key }: KeyEvent) => playerKey(key, { clock, toggle: press, seekTo, seekBy, volume })}
    >
      {children}
      <box
        role="button"
        focusable
        label={playing ? t("shell.audioPlayer.pause") : t("shell.audioPlayer.play")}
        shrink={false}
        w={42}
        h={42}
        radius={radius.full}
        center
        fill={alpha(tk.c.foreground, 0.09)}
        hoverFill={alpha(tk.c.foreground, 0.14)}
        pressScale={0.93}
        motion={EASE}
        onPress={press}
        onDrag={pageDrag}
      >
        {playing ? <Icon icon={Icons.stella.Pause} size={17} color={tk.c.textStrong} /> : <icon svg={PLAY_FILLED} view={24} size={17} color={tk.c.textStrong} />}
      </box>
      <col grow={1} minW={0} gap={9}>
        {title ? (
          <text {...look(fontSize.base, 500)} color={tk.c.textStrong} truncate>
            {title}
          </text>
        ) : null}
        <box
          role="slider"
          label={t("shell.audioPlayer.seek")}
          focusable
          w="full"
          h={4}
          center
          onHover={setHover}
          onSize={(r) => (trackW.current = r.w)}
        >
          <box w="full" h={lifted ? 6 : 4} radius={radius.full} fill={alpha(tk.c.foreground, 0.14)} motion={EASE}>
            <box absolute={{ left: 0, top: 0, bottom: 0 }} w={`${progress * 100}%`} radius={radius.full} fill={tk.c.textStrong} instant />
            <box
              absolute={{ left: 0, top: -3 }}
              x={progress * trackW.current - 6}
              y={lifted ? 0 : -1}
              w={12}
              h={12}
              radius={radius.full}
              fill={tk.c.textStrong}
              shadow={[1, 4, alpha(tk.c.background, 0.55)]}
              scale={lifted ? 1 : 0}
              motion={EASE}
            />
          </box>
          <ScrubArea
            inset={{ left: 0, right: 0, top: -8, bottom: -8 }}
            onScrub={(x, phase) => {
              setScrubbing(phase !== "end");
              seekRatio(x / (trackW.current || 1));
            }}
          />
        </box>
        <row justify="between">
          <text {...look(fontSize.xs, 400, { em: 0.01 })} features="'tnum' 1" color={tk.c.textWeak}>
            {formatTime(clock.current)}
          </text>
          <text {...look(fontSize.xs, 400, { em: 0.01 })} features="'tnum' 1" color={tk.c.textWeak}>
            -{formatTime(remaining)}
          </text>
        </row>
      </col>
      <VolumeControl id={id} volume={volume} color={tk.c.textStrong} track={alpha(tk.c.foreground, 0.14)} size={34} iconSize={19} />
    </row>
  );
}

/**
 * The phone viewer's stand-in for a sound that is about to page in: `AudioPlayer` as it first
 * draws (stopped, at 0:00), with nothing to load or press, so the real player lands on it exactly.
 */
export function AudioPlayerFace({ title }: { title?: string }) {
  const tk = useTokens();
  return (
    <row w="full" align="center" gap={16} pl={18} pr={10} py={16} radius={MEDIA_PANEL_RADIUS} fill={alpha(tk.c.foreground, 0.04)} inert>
      <box shrink={false} w={42} h={42} radius={radius.full} center fill={alpha(tk.c.foreground, 0.09)}>
        <icon svg={PLAY_FILLED} view={24} size={17} color={tk.c.textStrong} />
      </box>
      <col grow={1} minW={0} gap={9}>
        {title ? (
          <text {...look(fontSize.base, 500)} color={tk.c.textStrong} truncate>
            {title}
          </text>
        ) : null}
        <box w="full" h={4} center>
          <box w="full" h={4} radius={radius.full} fill={alpha(tk.c.foreground, 0.14)} />
        </box>
        <row justify="between">
          <text {...look(fontSize.xs, 400, { em: 0.01 })} features="'tnum' 1" color={tk.c.textWeak}>
            {formatTime(0)}
          </text>
          <text {...look(fontSize.xs, 400, { em: 0.01 })} features="'tnum' 1" color={tk.c.textWeak}>
            -{formatTime(0)}
          </text>
        </row>
      </col>
      <box shrink={false} w={34} h={34} center radius={radius.full}>
        <icon svg={CHROME_VOLUME} view={24} size={19} color={tk.c.textStrong} />
      </box>
    </row>
  );
}

/** `VideoPlayer`'s big play button as it rests on a stopped clip, for the phone viewer's page beside. */
export function VideoPlayFace() {
  return (
    <box w={CENTER_PLAY} h={CENTER_PLAY} center radius={radius.full} fill="rgba(0,0,0,0.55)" inert>
      <icon svg={PLAY_FILLED} view={24} size={26} color={fixed.white} x={1.5} />
    </box>
  );
}

/** The system player's chrome label size, matched to iOS. */
const CHROME_LABEL_SIZE = 13.2;
const CHROME_LABEL = look(CHROME_LABEL_SIZE, 400, { family: systemFontFamily() });
const CHROME_THUMB_RADIUS = 6;
const CENTER_PLAY = 56;

/** Chromium's timeline segments (`MediaControlTimelineElement::RenderBarSegments`): what has played, and after it the loaded range that holds the playhead. */
function timelineSegments({ current, duration, playing, buffered }: Clock, width: number) {
  if (!(duration > 0) || !Number.isFinite(duration)) return { played: 0, loadedLeft: 0, loadedWidth: 0 };
  let played = current / duration;
  if (width > 0 && played !== 0 && playing) {
    const offset = CHROME_THUMB_RADIUS / width;
    played += offset - 2 * offset * played;
  }
  let loadedLeft = 0;
  let loadedWidth = 0;
  const range = buffered.find(([start, end]) => start <= current && end >= current);
  if (range) {
    if (played > range[0] / duration) loadedLeft = played;
    loadedWidth = Math.max(0, range[1] / duration - loadedLeft);
  }
  return { played, loadedLeft, loadedWidth };
}

const ChromeButton = memo(function ChromeButton({ id, svg, size, label, onPress }: { id?: string; svg: string; size: number; label: string; onPress: () => void }) {
  const pageDrag = useViewerPager()?.drag;
  return (
    <box id={id} role="button" label={label} focusable shrink={false} w={40} h={40} center radius={radius.full} onPress={onPress} onDrag={pageDrag}>
      <icon svg={svg} view={24} size={size} color={fixed.white} />
    </box>
  );
});

export type VideoPlayerProps = {
  id: string;
  src: string;
  /** The full-screen button, double-press and F; left out, there is no full-screen button. */
  onFullSize?: () => void;
  /** Whether it is full screen now: the button then reads "Exit full screen". */
  fullSized?: boolean;
  onMore?: () => void;
  onError?: (message: string) => void;
  autoplay?: boolean;
  /** Default true. */
  loop?: boolean;
  /** Starts muted (the volume button unmutes). */
  muted?: boolean;
  fit?: "cover" | "contain";
  /** false: no controls, no keys, presses pass through (a decorative clip). Default true. */
  controls?: boolean;
  /** The player box's own props (size, corners, a full-screen layer); by default it fills its parent with 8 pt corners. */
  frame?: Record<string, unknown>;
  /** `"none"`: loaded with no Referer (a View's media; see the element's `referrer`). */
  referrer?: "none";
  /** Drawn under the picture until the clip has loaded (a poster), so a player that just mounted is never an empty frame. */
  underlay?: ReactNode;
  /** What the phone's media controls (shade, lock screen) show while the app's player plays it in the background. */
  nowPlaying?: NowPlaying;
};

/**
 * A `<video controls>` element: the engine player under Chromium's bottom bar (play, time, seek,
 * volume, full size, more), shown while paused, hovered or just touched, with a centred play
 * button while paused. Press the picture to play or pause, double-press for full size. Keys:
 * Space/K play and pause, ←/→ 5 s, J/L 10 s, ↑/↓ volume, M mute, F full size, 0–9 jump.
 */
export function VideoPlayer({ id, src, onFullSize, fullSized, onMore, onError, autoplay, loop = true, muted: startMuted = false, fit = "contain", controls = true, frame, referrer, underlay, nowPlaying }: VideoPlayerProps) {
  const t = useT();
  const surfaceActive = useRetainedSurfaceActive();
  const [hover, setHover] = useState(false);
  const [awake, setAwake] = useState(false);
  const [scrubbing, setScrubbing] = useState(false);
  const [touched, setTouched] = useState(false);
  const [box, setBox] = useState({ w: 0, h: 0 });
  const { clock, readCurrentTime, getLastKnownTime, toggle, seekTo, seekBy, seekRatio } = useTransport(
    id,
    {
      active: surfaceActive,
      hasControls: controls,
      controlsVisibleWhenPlaying: hover || awake || scrubbing,
      needsErrors: Boolean(onError),
    },
    onError,
  );
  const volume = useVolume(startMuted);
  // In the phone viewer a sideways drag anywhere on the player but its timeline and volume bar
  // turns the page: the picture, its play button and the bar's buttons all hand it over.
  const pager = useViewerPager();
  const pageDrag = controls ? pager?.drag : undefined;
  const idleTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const wake = useCallback(() => {
    setAwake(true);
    if (idleTimer.current) clearTimeout(idleTimer.current);
    idleTimer.current = setTimeout(() => setAwake(false), VIDEO_CONTROLS_IDLE_MS);
  }, []);
  useEffect(() => () => void (idleTimer.current && clearTimeout(idleTimer.current)), []);
  useEffect(() => {
    if (clock.playing) setTouched(true);
  }, [clock.playing]);
  const press = useCallback(() => {
    setTouched(true);
    wake();
    toggle();
  }, [toggle, wake]);
  // Moving the player into or out of a full-screen layer can make a new picture element (the web
  // portals a top layer): carry the position and play state over, so it goes on where it was.
  const layered = Boolean(frame?.fixed);
  const lastPlaying = useRef(clock.playing);
  lastPlaying.current = clock.playing;
  const firstLayer = useRef(true);
  useEffect(() => {
    if (firstLayer.current) {
      firstLayer.current = false;
      return;
    }
    let cancelled = false;
    const savedPlaying = lastPlaying.current;
    const preTransitionTime = getLastKnownTime();
    const capturedTime = readCurrentTime().then((t) =>
      t <= 0.5 && preTransitionTime > 0.75 ? preTransitionTime : t,
    );
    const timer = setTimeout(() => {
      void Promise.all([capturedTime, stella.engine.media.state(id)])
        .then(([savedCurrent, now]) => {
          if (cancelled) return;
          if (Math.abs(now.time - savedCurrent) > 0.75) void stella.engine.media.seek(id, savedCurrent).catch(() => undefined);
          if (savedPlaying && !now.playing) void stella.engine.media.play(id).catch(() => undefined);
        })
        .catch(() => undefined);
    }, 120);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [layered, id, getLastKnownTime, readCurrentTime]);
  const shown = controls && (!clock.playing || hover || awake || scrubbing);
  // An autoplaying clip shows no big play button while it starts; once it has played or been touched, it does whenever it rests.
  const centrePlay = controls && !clock.playing && !scrubbing && !clock.error && (!autoplay || touched) && box.w >= 120 && box.h >= 90;
  const [barWidth, setBarWidth] = useState(0);
  const { played, loadedLeft, loadedWidth } = timelineSegments(clock, barWidth);
  const roomy = box.w === 0 || box.w >= 240;
  const compact = box.h > 0 && box.h < 200;
  return (
    <box
      id={`${id}-player`}
      role="group"
      label={t("shell.audioPlayer.video")}
      {...(frame ?? { grow: 1, minH: 0, w: "full", radius: radius.md, clip: 8 })}
      onSize={(r: { w: number; h: number }) => setBox((b) => (b.w === r.w && b.h === r.h ? b : { w: r.w, h: r.h }))}
      {...(controls
        ? {
            focusable: true,
            keys: PLAYER_KEYS,
            onKey: ({ key }: KeyEvent) => {
              wake();
              setTouched(true);
              playerKey(key, { clock, toggle, seekTo, seekBy, volume, ...(onFullSize ? { onFullSize } : {}) });
            },
            onHover: (inside: boolean) => {
              setHover(inside);
              if (inside) wake();
            },
            ...(pageDrag ? { onDrag: pageDrag } : {}),
          }
        : { inert: true })}
    >
      {/* Duration can arrive before the first decoded frame. Keep the poster behind the paused picture until playback advances. */}
      {underlay && !(clock.current > 0) ? (
        <box absolute={{ left: 0, top: 0, right: 0, bottom: 0 }} inert>
          {underlay}
        </box>
      ) : null}
      <video
        id={id}
        src={src}
        {...(referrer ? { referrer } : {})}
        {...(nowPlaying ? { nowPlaying } : {})}
        fit={fit}
        loopMedia={loop}
        muted={volume.muted}
        volume={volume.volume}
        {...(autoplay ? { autoplay: true } : {})}
        w="full"
        h="full"
        {...(controls ? { onPress: press, ...(onFullSize ? { onDoublePress: onFullSize } : {}), ...(pageDrag ? { onDrag: pageDrag } : {}) } : {})}
      />
      {centrePlay ? (
        <box
          role="button"
          label={t("shell.audioPlayer.play")}
          absolute={{ left: box.w / 2 - CENTER_PLAY / 2, top: (box.h - (shown ? 40 : 0)) / 2 - CENTER_PLAY / 2 }}
          w={CENTER_PLAY}
          h={CENTER_PLAY}
          center
          radius={radius.full}
          fill="rgba(0,0,0,0.55)"
          hoverFill="rgba(0,0,0,0.7)"
          pressScale={0.94}
          motion={EASE}
          enter="fade"
          exit="fade"
          onPress={press}
          onDrag={pageDrag}
        >
          <icon svg={PLAY_FILLED} view={24} size={26} color={fixed.white} x={1.5} />
        </box>
      ) : null}
      {controls ? (
        <col absolute={{ left: 0, right: 0, bottom: 0 }} h={compact ? 76 : 105} opacity={shown ? 1 : 0} motion={EASE} inert={!shown}>
          <box
            absolute={{ left: 0, right: 0, top: 0, bottom: 0 }}
            inert
            gradient={{ angle: 180, stops: [[0, "rgba(0,0,0,0)"], [0.43, "rgba(0,0,0,0.45)"], [0.62, "rgba(0,0,0,0.74)"], [0.81, "rgba(0,0,0,0.94)"], [1, "rgba(0,0,0,0.99)"]] }}
          />
          <box grow={1} />
          <row h={40} align="center" pl={5} pr={4}>
            <ChromeButton id={`${id}-play`} svg={clock.playing ? CHROME_PAUSE : CHROME_PLAY} size={22} label={clock.playing ? t("shell.audioPlayer.pause") : t("shell.audioPlayer.play")} onPress={press} />
            {roomy ? (
              <text {...CHROME_LABEL} color={fixed.white} features="'tnum' 1" ml={3} nowrap>
                {`${formatTime(clock.current)} / ${formatTime(clock.duration)}`}
              </text>
            ) : null}
            <box grow={1} />
            <VolumeControl id={id} volume={volume} color={fixed.white} track="rgba(255,255,255,0.3)" />
            {onFullSize ? (
              <>
                <box w={4} />
                <ChromeButton id={`${id}-fullscreen`} svg={fullSized ? CHROME_FULLSCREEN_EXIT : CHROME_FULLSCREEN} size={fullSized ? 21 : 19} label={fullSized ? t("shell.audioPlayer.exitFullScreen") : t("shell.audioPlayer.fullScreen")} onPress={onFullSize} />
              </>
            ) : null}
            {onMore ? (
              <>
                <box w={4} />
                <ChromeButton svg={CHROME_MORE} size={21} label={t("shell.audioPlayer.moreOptions")} onPress={onMore} />
              </>
            ) : null}
          </row>
          <box
            role="slider"
            id={`${id}-timeline`}
            label={t("shell.audioPlayer.seek")}
            mx={16}
            mt={4}
            mb={compact ? 14 : 20}
            h={4}
            radius={radius.full}
            fill="rgba(255,255,255,0.3)"
            onSize={(r) => setBarWidth((prev) => (prev === r.w ? prev : r.w))}
          >
            <box absolute={{ left: Math.max(0, loadedLeft * barWidth - 2), top: 0, bottom: 0 }} w={loadedWidth * barWidth + Math.min(2, loadedLeft * barWidth)} corners={loadedLeft * barWidth > 2 ? [0, 2, 2, 0] : [2, 2, 2, 2]} fill="rgba(255,255,255,0.54)" instant />
            <box absolute={{ left: 0, top: 0, bottom: 0 }} w={`${played * 100}%`} radius={radius.full} fill={fixed.white} instant />
            <box absolute={{ left: 0, top: -4 }} x={played * barWidth - CHROME_THUMB_RADIUS} w={CHROME_THUMB_RADIUS * 2} h={CHROME_THUMB_RADIUS * 2} radius={radius.full} fill={fixed.white} instant />
            <ScrubArea
              inset={{ left: 0, right: 0, top: -12, bottom: -12 }}
              onScrub={(x, phase) => {
                wake();
                setTouched(true);
                setScrubbing(phase !== "end");
                seekRatio(x / (barWidth || 1));
              }}
            />
          </box>
        </col>
      ) : null}
    </box>
  );
}
