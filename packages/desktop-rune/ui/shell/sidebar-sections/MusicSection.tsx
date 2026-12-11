import { memo, useCallback, useEffect, useRef, useState } from "react";
import { MUSIC_GENRES, type MusicGenre } from "@/features/music/genres";
import { MusicField, type MusicClock } from "@/features/music/MusicField";
import { music, syncMusicLibrary, useMusic, type MusicProblem, type MusicSong } from "@/features/music/music-store";
import { planUsageDialog } from "@/global/billing/plan-usage-dialog-store";
import { useDocumentVisible } from "@/shared/hooks/use-document-visible";
import { useT } from "@/shared/i18n";
import { SIGN_IN_TOAST_ACTION } from "@/shared/lib/auth-cta";
import { useAuthSessionState } from "@/global/auth/hooks/use-auth-session-state";
import { useReducedMotion } from "@/shared/lib/interface-preferences";
import { useMediaSession } from "@/shell/media-session";
import type { SurfacePointer } from "../../../host/rune-jsx/props";
import { Button, Icon, Icons, TextField, useRetainedSurfaceActive, useSurfaceCovered, type IconData } from "../../kit";
import { derive, mixOklch, useTokens } from "../../theme";

const TNUM = "'tnum' 1";
const FIELD_H = 200;
/** The phone's field is shorter, so the steering field sits whole above the tab bar on a phone's first screen instead of cut through by it. */
const PHONE_FIELD_H = 140;
const POLL_MS = 250;
/** Below this width the library leaves the side and sits under the player. */
const SIDEBAR_MIN_W = 700;
const SIDEBAR_W = 264;
/** How often a drag along the timeline moves the player (the line itself follows every move). */
const SCRUB_SEEK_MS = 80;

const SKIP_ICON: IconData = {
  name: "stella/SkipForward",
  view: 24,
  body: '<g fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M6 5.6v12.8c0 .8.9 1.3 1.6.9l9-6.4a1.1 1.1 0 0 0 0-1.8l-9-6.4C6.9 4.3 6 4.8 6 5.6ZM19 5v14"></path></g>',
};

const useMusicLook = () =>
  derive(useTokens(), "music:section", (k) => ({
    strong: k.c.textStrong,
    base: k.c.textBase,
    weak: k.c.textWeak,
    field: mixOklch(k.c.textStrong, 78, "transparent"),
    ground: k.c.background,
    track: mixOklch(k.c.textBase, 14, "transparent"),
    chipOn: mixOklch(k.c.foreground, 9, "transparent"),
    chipHover: mixOklch(k.c.foreground, 5, "transparent"),
    control: mixOklch(k.c.foreground, 7, "transparent"),
    primary: k.c.primary,
    primaryFg: k.c.primaryForeground,
    ring: k.c.ring,
    rule: mixOklch(k.c.textBase, 10, "transparent"),
  }));

const clockTime = (seconds: number): string => {
  const total = Math.max(0, Math.floor(seconds));
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, "0")}`;
};

/**
 * The built-in Music app: pick a genre and press Start, and songs keep coming (each made by
 * Stella's music model while the one before plays); steer them with one hint, watch them move in the
 * field above, and play any earlier one again from the library. On a wide window the library is a
 * sidebar on the left; narrower, it sits under the player; on the phone (`onOpenLibrary`) it's a
 * page of its own, opened from a row here. Signed out it shows the whole player and asks for a
 * sign-in only on Start.
 */
export function MusicSection({ active, onOpenLibrary }: { active: boolean; onOpenLibrary?: () => void }) {
  const t = useT();
  const look = useMusicLook();
  const state = useMusic();
  // Each hook runs on every render; only then are they combined.
  const retained = useRetainedSurfaceActive();
  const covered = useSurfaceCovered();
  const documentVisible = useDocumentVisible();
  const shown = retained && active && !covered && documentVisible;
  const reducedMotion = useReducedMotion();
  const clock = useRef<MusicClock>({ time: 0, at: 0, playing: false });
  const [time, setTime] = useState(0);
  const [width, setWidth] = useState(0);
  const [playerDuration, setPlayerDuration] = useState(0);
  const { hasConnectedAccount } = useAuthSessionState();
  const current = state.current;
  const audioId = current ? `music-player-${current.id}` : null;

  // Each time Music comes on screen, and on a sign-in while it shows: songs made elsewhere join the library.
  useEffect(() => {
    if (active && hasConnectedAccount) syncMusicLibrary();
  }, [active, hasConnectedAccount]);

  // Follow the engine's player: the field's clock, the time label, and the end of the song.
  useEffect(() => {
    if (!audioId || !current) return;
    clock.current = { time: 0, at: performance.now(), playing: false };
    setTime(0);
    setPlayerDuration(0);
    let stopped = false;
    let endedOnce = false;
    const tick = async () => {
      try {
        const s = await stella.engine.media.state(audioId);
        if (stopped) return;
        clock.current = { time: s.time, at: performance.now(), playing: s.playing };
        setTime(s.time);
        if (s.duration && s.duration > 0) setPlayerDuration(s.duration);
        // The end comes from the media session (pushed on the phone, even locked); this only catches errors.
        if (!endedOnce && s.error) {
          endedOnce = true;
          music.playbackFailed();
        }
      } catch {
        // The player is still loading.
      }
    };
    void tick();
    const timer = setInterval(() => void tick(), POLL_MS);
    return () => {
      stopped = true;
      clearInterval(timer);
    };
  }, [audioId, current]);

  // Play and pause follow the store.
  useEffect(() => {
    if (!audioId) return;
    const media = stella.engine.media;
    void (state.playing ? media.play(audioId) : media.pause(audioId)).catch(() => undefined);
  }, [audioId, state.playing]);

  // The system's media controls (lock screen, headphones) and the end of each song.
  const ended = useCallback(() => music.ended(), []);
  const next = useCallback(() => music.skip(), []);
  const paused = useCallback(() => music.followPlayer(false), []);
  const resumed = useCallback(() => music.followPlayer(true), []);
  useMediaSession(audioId, { onEnded: ended, onNext: next, onPause: paused, onPlay: resumed });
  const nowPlaying = current
    ? { title: current.steer ? `${t(`music.genres.${current.genre}`)} · ${current.steer}` : t(`music.genres.${current.genre}`), artist: "Stella Music", album: t(`music.genres.${current.genre}`) }
    : undefined;

  const duration = current?.duration ?? playerDuration;

  const seek = useCallback(
    (seconds: number) => {
      if (!audioId) return;
      // Short of the very end, which the media session would take for the song ending (and play on).
      const to = Math.max(0, duration > 0 ? Math.min(duration - 1, seconds) : seconds);
      clock.current = { time: to, at: performance.now(), playing: clock.current.playing };
      setTime(to);
      void stella.engine.media.seek(audioId, to).catch(() => undefined);
    },
    [audioId, duration],
  );

  const toggle = useCallback(() => {
    // Play after the song ran out starts it again.
    if (!state.playing && duration > 0 && time >= duration - 0.5) seek(0);
    music.toggle();
  }, [duration, seek, state.playing, time]);

  const loaded = current?.src !== undefined;
  const canSkip = current !== null && (state.station !== null || nextInLibrary(state.library, current.id) !== null);
  const sidebar = !onOpenLibrary && width >= SIDEBAR_MIN_W;
  const stationOn = state.genre !== null && state.station === state.genre && state.problem === null;

  const player = (
    <col w="full" maxW={680} selfAlign="center" px={28} pt={16} pb={40} gap={onOpenLibrary ? 20 : 24}>
      <col w="full" gap={18}>
        <MusicField
          envelope={current ? current.envelope ?? null : undefined}
          clock={clock}
          live={shown && !reducedMotion}
          playing={state.playing}
          color={look.field}
          ground={look.ground}
          height={onOpenLibrary ? PHONE_FIELD_H : FIELD_H}
        />
        <row w="full" align="start" gap={16}>
          <NowPlaying song={current} genre={state.genre} making={state.next?.state === "making"} waiting={state.advanceWhenReady} problem={state.problem} />
          {state.genre && !stationOn ? <StartButton genre={state.genre} /> : null}
        </row>
        {/* Drawn before a song too (empty), so nothing below moves when one arrives. */}
        <Timeline time={current ? time : 0} duration={current ? duration : 0} onSeek={seek} />
        <Transport loaded={loaded} playing={state.playing} canSkip={canSkip} onToggle={toggle} />
        {state.problem ? <ProblemRow problem={state.problem} /> : null}
      </col>
      <GenrePicker selected={state.genre} />
      {/* Only while Music shows: on the phone the field is a native view, which would stay on screen over other pages. */}
      {active ? <SteerField steer={state.steer} /> : null}
      {onOpenLibrary ? (
        <LibraryEntry count={state.library.length} onPress={onOpenLibrary} />
      ) : !sidebar && width > 0 && state.library.length > 0 ? (
        <col w="full" gap={6}>
          <text size={13} weight={600} color={look.weak}>
            {t("music.library")}
          </text>
          <MusicLibraryList />
        </col>
      ) : null}
    </col>
  );

  return (
    <row id="music-section" grow={1} minH={0} w="full" onSize={(size) => setWidth(size.w)}>
      {sidebar ? (
        <col id="music-library" w={SIDEBAR_W} shrink={false} h="full" borderSides={[0, 1, 0, 0]} border={look.rule}>
          <text size={13} weight={600} color={look.weak} px={20} pt={20} pb={8}>
            {t("music.library")}
          </text>
          <col grow={1} minH={0} w="full" scrollY px={8} pb={16}>
            <MusicLibraryList />
          </col>
        </col>
      ) : null}
      <col grow={1} minW={0} minH={0} h="full" scrollY>
        {player}
      </col>
      {current?.src ? <audio key={current.id} id={audioId!} src={current.src} autoplay={state.playing} nowPlaying={nowPlaying} w={0} h={0} /> : null}
    </row>
  );
}

const nextInLibrary = (library: MusicSong[], id: string): MusicSong | null => {
  const index = library.findIndex((song) => song.id === id);
  return index >= 0 ? (library[index + 1] ?? null) : null;
};

const genreLabel = (t: ReturnType<typeof useT>, genre: MusicGenre) => t(`music.genres.${genre}`);

const NowPlaying = memo(function NowPlaying({ song, genre, making, waiting, problem }: { song: MusicSong | null; genre: MusicGenre | null; making: boolean; waiting: boolean; problem: MusicProblem | null }) {
  const t = useT();
  const look = useMusicLook();
  const title = song ? genreLabel(t, song.genre) : genre ? genreLabel(t, genre) : t("music.title");
  const line = problem
    ? null
    : !song
      ? making
        ? t("music.makingFirst")
        : genre
          ? null
          : t("music.pickGenre")
      : waiting && making
        ? t("music.makingNext")
        : song.steer || null;
  return (
    // The line's room is kept, so the page doesn't jump as it comes and goes.
    <col grow={1} minW={0} minH={56} gap={4}>
      <text id="music-now-title" size={26} weight={650} lineHeight={32} tracking={-0.3} color={look.strong} truncate>
        {title}
      </text>
      {line ? (
        <text id="music-now-line" size={14} lineHeight={20} color={look.weak} truncate role="status">
          {line}
        </text>
      ) : null}
    </col>
  );
});

/**
 * The song's timeline: a press puts the playhead there and a drag moves it along (past the ends
 * too, clamped), with a mouse or a finger.
 */
const Timeline = memo(function Timeline({ time, duration, onSeek }: { time: number; duration: number; onSeek: (seconds: number) => void }) {
  const t = useT();
  const look = useMusicLook();
  const trackW = useRef(0);
  const held = useRef(false);
  const lastSeek = useRef(0);
  const [scrub, setScrub] = useState<number | null>(null);
  const [hover, setHover] = useState(false);
  const seekable = duration > 0;
  const shownTime = scrub ?? time;
  const progress = seekable ? Math.min(1, Math.max(0, shownTime / duration)) : 0;
  const lifted = hover || scrub !== null;
  const at = (x: number) => Math.min(1, Math.max(0, x / (trackW.current || 1))) * duration;
  const move = (x: number, phase: "start" | "move" | "end") => {
    if (!seekable) return;
    const to = at(x);
    const now = performance.now();
    if (phase === "end") {
      setScrub(null);
      onSeek(to);
      return;
    }
    setScrub(to);
    if (phase === "start" || now - lastSeek.current >= SCRUB_SEEK_MS) {
      lastSeek.current = now;
      onSeek(to);
    }
  };
  return (
    <col w="full" gap={6}>
      <box
        id="music-timeline"
        role="slider"
        label={t("music.seek")}
        focusable={seekable}
        w="full"
        h={6}
        center
        onHover={setHover}
        onSize={(r) => (trackW.current = r.w)}
        keys={["ArrowLeft", "ArrowRight", "Home", "End"]}
        onKey={({ key }) => {
          if (!seekable) return;
          if (key === "ArrowLeft") onSeek(time - 5);
          else if (key === "ArrowRight") onSeek(time + 5);
          else if (key === "Home") onSeek(0);
          else if (key === "End") onSeek(duration);
        }}
      >
        <box w="full" h={lifted ? 4 : 2} radius={2} fill={look.track} motion={{ dur: 0.15, bounce: 0 }}>
          <box absolute={{ left: 0, top: 0, bottom: 0 }} w={`${progress * 100}%`} radius={2} fill={look.strong} instant />
          {seekable ? (
            <box
              absolute={{ left: 0, top: lifted ? -4 : -4 }}
              x={progress * trackW.current - 6}
              w={12}
              h={12}
              radius={6}
              fill={look.strong}
              scale={lifted ? 1 : 0.7}
              instant={scrub !== null}
              motion={{ dur: 0.15, bounce: 0 }}
              inert
            />
          ) : null}
        </box>
        {seekable ? (
          // A press puts the playhead there and a drag moves it (past the ends too, as the surface
          // keeps the pointer while held). On a touch screen, sideways drags stay here and vertical
          // ones scroll the page (`touch="pan-y"`). `x` is in the area's own points.
          <surface
            id="music-timeline-scrub"
            absolute={{ left: -6, right: -6, top: -14, bottom: -14 }}
            touch="pan-y"
            cursor="pointer"
            onPointer={(e: SurfacePointer) => {
              const x = e.x - 6;
              if (e.kind === "down" && (e.button === "left" || e.button === null)) {
                held.current = true;
                move(x, "start");
              } else if (e.kind === "move" && held.current) {
                if (e.buttons & 1) move(x, "move");
                else {
                  held.current = false;
                  move(x, "end");
                }
              } else if (e.kind === "up" && held.current) {
                held.current = false;
                move(x, "end");
              }
            }}
          />
        ) : null}
      </box>
      <row w="full" justify="between">
        <text size={12} features={TNUM} color={look.weak}>{clockTime(shownTime)}</text>
        <text size={12} features={TNUM} color={look.weak}>{seekable ? clockTime(duration) : ""}</text>
      </row>
    </col>
  );
});

function RoundButton({ id, icon, label, size, primary, disabled, onPress }: { id: string; icon: IconData; label: string; size: number; primary?: boolean; disabled?: boolean; onPress: () => void }) {
  const look = useMusicLook();
  return (
    <box
      id={id}
      role="button"
      label={label}
      title={label}
      focusable={!disabled}
      disabled={disabled}
      w={size}
      h={size}
      center
      radius={size / 2}
      fill={primary && !disabled ? look.primary : look.control}
      pressScale={disabled ? undefined : 0.96}
      opacity={disabled ? 0.45 : 1}
      focusRing={{ color: look.ring, width: 2, offset: 2 }}
      motion={{ dur: 0.15, bounce: 0 }}
      onPress={disabled ? undefined : onPress}
    >
      <Icon icon={icon} size={Math.round(size * 0.4)} color={primary && !disabled ? look.primaryFg : look.strong} />
    </box>
  );
}

const Transport = memo(function Transport({ loaded, playing, canSkip, onToggle }: { loaded: boolean; playing: boolean; canSkip: boolean; onToggle: () => void }) {
  const t = useT();
  const skip = useCallback(() => music.skip(), []);
  const pause = playing && loaded;
  return (
    <row w="full" justify="center" align="center" gap={18}>
      {/* Balances the skip button, so play sits in the middle. */}
      <box w={40} h={40} />
      <RoundButton id="music-play" icon={pause ? Icons.stella.Pause : Icons.stella.Play} label={pause ? t("music.pause") : t("music.play")} size={56} primary disabled={!loaded} onPress={onToggle} />
      <RoundButton id="music-skip" icon={SKIP_ICON} label={t("music.skip")} size={40} disabled={!canSkip} onPress={skip} />
    </row>
  );
});

function ProblemRow({ problem }: { problem: MusicProblem }) {
  const t = useT();
  const look = useMusicLook();
  const content =
    problem.kind === "sign-in"
      ? { text: t("music.problem.signIn"), action: t("common.signIn"), run: () => SIGN_IN_TOAST_ACTION.onClick() }
      : problem.kind === "plan"
        ? { text: t("music.problem.plan"), action: t("music.problem.seePlans"), run: () => planUsageDialog.openPlans() }
        : problem.kind === "limit"
          ? { text: problem.message || t("music.problem.limit"), action: t("music.problem.seePlans"), run: () => planUsageDialog.openPlans() }
          : problem.kind === "unavailable"
            ? { text: t("music.problem.unavailable"), action: null, run: () => music.clearProblem() }
            : { text: t("music.problem.failed"), action: t("music.problem.retry"), run: () => music.retry() };
  return (
    <col id="music-problem" w="full" align="center" gap={12} role="alert">
      <text size={14} lineHeight={20} color={look.base} textAlign="center" balance>
        {content.text}
      </text>
      {content.action ? (
        <Button id="music-problem-action" variant={problem.kind === "failed" ? "secondary" : "primary"} onPress={content.run}>
          {content.action}
        </Button>
      ) : null}
    </col>
  );
}

const GenrePicker = memo(function GenrePicker({ selected }: { selected: MusicGenre | null }) {
  const t = useT();
  const look = useMusicLook();
  return (
    <col w="full" gap={12}>
      <text size={13} weight={600} color={look.weak}>
        {t("music.genresHeading")}
      </text>
      <row id="music-genres" w="full" wrap gap={6} rowGap={6} focusGroup>
        {MUSIC_GENRES.map((genre) => {
          const on = genre === selected;
          return (
            <box
              key={genre}
              id={`music-genre-${genre}`}
              role="button"
              checked={on}
              focusable
              h={34}
              px={14}
              center
              radius={17}
              fill={on ? look.chipOn : undefined}
              hover={on ? undefined : look.chipHover}
              focusRing={{ color: look.ring, width: 2, offset: 1 }}
              motion={{ dur: 0.15, bounce: 0 }}
              onPress={() => music.choose(genre)}
            >
              <text size={14} weight={on ? 600 : 500} color={on ? look.strong : look.base} nowrap>
                {genreLabel(t, genre)}
              </text>
            </box>
          );
        })}
      </row>
    </col>
  );
});

const SteerField = memo(function SteerField({ steer }: { steer: string }) {
  const t = useT();
  const [value, setValue] = useState(() => music.readSteerDraft() ?? steer);
  useEffect(() => setValue(music.readSteerDraft() ?? steer), [steer]);
  const edit = useCallback((text: string) => {
    setValue(text);
    music.editSteer(text);
  }, []);
  return (
    <col id="music-steer" w="full">
      <TextField id="music-steer-input" value={value} label={t("music.steerLabel")} placeholder={t("music.steerPlaceholder")} onValueChange={edit} onSubmit={(text) => music.steer(text)} />
    </col>
  );
});

/** Starts the chosen genre's station (or switches a running one to it). */
const StartButton = memo(function StartButton({ genre }: { genre: MusicGenre }) {
  const t = useT();
  const look = useMusicLook();
  const label = t("music.start", { genre: genreLabel(t, genre) });
  return (
    <row shrink={false}>
      <box
        id="music-start"
        role="button"
        label={label}
        focusable
        h={40}
        px={22}
        center
        radius={20}
        fill={look.primary}
        pressScale={0.97}
        focusRing={{ color: look.ring, width: 2, offset: 2 }}
        onPress={() => {
          // The button goes once the station starts: let go of focus, so it doesn't land on the field below.
          void stella.engine.blur?.().catch(() => undefined);
          music.start();
        }}
      >
        <text size={15} weight={600} color={look.primaryFg} nowrap>
          {label}
        </text>
      </box>
    </row>
  );
});

/** The phone's way into the library: a row that opens it as a page of its own. */
function LibraryEntry({ count, onPress }: { count: number; onPress: () => void }) {
  const t = useT();
  const look = useMusicLook();
  return (
    <row id="music-library-entry" role="button" focusable w="full" h={48} align="center" gap={12} px={4} radius={8} hover={look.chipHover} borderSides={[1, 0, 1, 0]} border={look.rule} onPress={onPress}>
      <text grow={1} size={15} weight={550} color={look.strong}>
        {t("music.library")}
      </text>
      {count > 0 ? (
        <text size={14} features={TNUM} color={look.weak}>
          {String(count)}
        </text>
      ) : null}
      <Icon icon={Icons.stella.ChevronRight} size={16} color={look.weak} />
    </row>
  );
}

const madeAt = (at: number): string => {
  const date = new Date(at);
  const today = new Date();
  const sameDay = date.toDateString() === today.toDateString();
  return sameDay
    ? date.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" })
    : date.toLocaleDateString(undefined, { month: "short", day: "numeric", ...(date.getFullYear() === today.getFullYear() ? {} : { year: "numeric" }) });
};

/**
 * Every song made for the account, newest first: a press plays it (the current one is marked).
 * The desktop's sidebar and the phone's library page both show this list.
 */
export const MusicLibraryList = memo(function MusicLibraryList({ onPicked }: { onPicked?: () => void }) {
  const t = useT();
  const look = useMusicLook();
  const { library, current, opening, playing } = useMusic();
  if (library.length === 0) {
    return (
      <text id="music-library-empty" size={13} lineHeight={18} color={look.weak} px={12} py={8}>
        {t("music.libraryEmpty")}
      </text>
    );
  }
  return (
    <col id="music-library-list" w="full" gap={2}>
      {library.map((song) => {
        const on = song.id === (opening ?? current?.id);
        const loading = song.id === opening;
        return (
          <row
            key={song.id}
            id={`music-song-${song.id}`}
            role="button"
            selected={on}
            focusable
            w="full"
            h={52}
            align="center"
            gap={10}
            px={12}
            radius={8}
            fill={on ? look.chipOn : undefined}
            hover={on ? undefined : look.chipHover}
            onPress={() => {
              music.play(song.id);
              onPicked?.();
            }}
          >
            <col grow={1} minW={0} gap={2}>
              <text size={14} weight={on ? 600 : 500} color={look.strong} truncate>
                {genreLabel(t, song.genre)}
              </text>
              <text size={12} color={look.weak} truncate>
                {song.steer || madeAt(song.at)}
              </text>
            </col>
            {loading ? (
              <Icon icon={Icons.stella.LoaderCircle} size={14} color={look.weak} />
            ) : on && playing ? (
              <Icon icon={Icons.stella.Music} size={14} color={look.strong} />
            ) : (
              <text size={12} features={TNUM} color={look.weak} nowrap>
                {song.duration ? clockTime(song.duration) : ""}
              </text>
            )}
          </row>
        );
      })}
    </col>
  );
});
