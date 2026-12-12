import { memo, type ReactNode, useCallback, useEffect, useRef, useState } from "react";
import { MUSIC_GENRES, type MusicGenre } from "@/features/music/genres";
import { MusicField, type MusicClock } from "@/features/music/MusicField";
import { music, syncMusicLibrary, useMusic, type MusicProblem, type MusicSong } from "@/features/music/music-store";
import { planUsageDialog } from "@/global/billing/plan-usage-dialog-store";
import { useDocumentVisible } from "@/shared/hooks/use-document-visible";
import { useT } from "@/shared/i18n";
import { openSignInDialogFrom } from "@/global/auth/sign-in-from";
import { useAuthSessionState } from "@/global/auth/hooks/use-auth-session-state";
import { useReducedMotion } from "@/shared/lib/interface-preferences";
import { MusicAudio, playerId } from "@/features/music/MusicAudio";
import { GenreCover } from "@/features/music/GenreCover";
import type { SurfacePointer } from "../../../host/rune-jsx/props";
import { Button, ButtonSpinner, Icon, IconButton, Icons, TextField, useRetainedSurfaceActive, useSurfaceCovered, type IconData } from "../../kit";
import { derive, fixed, mix, mixOklch, useTokens, fontSize, radius } from "../../theme";

const TNUM = "'tnum' 1";
const POLL_MS = 250;
const SIDEBAR_MIN_W = 700;
const SIDEBAR_W = 264;
const SCRUB_SEEK_MS = 80;

const SKIP_ICON: IconData = {
  name: "stella/SkipForward",
  view: 24,
  body: '<g fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M6 5.6v12.8c0 .8.9 1.3 1.6.9l9-6.4a1.1 1.1 0 0 0 0-1.8l-9-6.4C6.9 4.3 6 4.8 6 5.6ZM19 5v14"></path></g>',
};

const PREVIOUS_ICON: IconData = {
  name: "stella/SkipBack",
  view: 24,
  body: '<g fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M18 5.6v12.8c0 .8-.9 1.3-1.6.9l-9-6.4a1.1 1.1 0 0 1 0-1.8l9-6.4C17.1 4.3 18 4.8 18 5.6ZM5 5v14"></path></g>',
};

const useMusicLook = () =>
  derive(useTokens(), "music:section", (k) => ({
    strong: k.c.textStrong,
    base: k.c.textBase,
    weak: k.c.textWeak,
    field: mixOklch(k.c.textStrong, 78, "transparent"),
    ground: k.c.background,
    paper: mix(k.c.textStrong, k.dark ? 17 : 10, k.c.background),
    track: mixOklch(k.c.textBase, 14, "transparent"),
    chipOn: mixOklch(k.c.foreground, 9, "transparent"),
    chipHover: mixOklch(k.c.foreground, 5, "transparent"),
    rule: mixOklch(k.c.textBase, 10, "transparent"),
  }));

const clockTime = (seconds: number): string => {
  const total = Math.max(0, Math.floor(seconds));
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, "0")}`;
};

export function MusicSection({ active, phone = false }: { active: boolean; phone?: boolean }) {
  const t = useT();
  const look = useMusicLook();
  const state = useMusic();
  const retained = useRetainedSurfaceActive();
  const covered = useSurfaceCovered();
  const documentVisible = useDocumentVisible();
  const shown = retained && active && !covered && documentVisible;
  const reducedMotion = useReducedMotion();
  const clock = useRef<MusicClock>({ time: 0, at: 0, playing: false });
  const [position, setPosition] = useState({ deck: 0, time: 0, duration: 0 });
  const [{ w: width, h: height }, setSize] = useState({ w: 0, h: 0 });
  const { hasConnectedAccount } = useAuthSessionState();
  const current = state.current;
  const deck = state.deck;
  const audioId = current ? playerId(deck) : null;

  useEffect(() => {
    if (active && hasConnectedAccount) syncMusicLibrary();
  }, [active, hasConnectedAccount]);

  useEffect(() => {
    if (!audioId || !current) return;
    clock.current = { time: 0, at: performance.now(), playing: false };
    let stopped = false;
    let endedOnce = false;
    const tick = async () => {
      try {
        const s = await stella.engine.media.state(audioId);
        if (stopped) return;
        clock.current = { time: s.time, at: performance.now(), playing: s.playing };
        const duration = s.duration && s.duration > 0 ? s.duration : (current.duration ?? 0);
        setPosition((prev) => prev.deck === deck && prev.time === s.time && prev.duration === duration ? prev : { deck, time: s.time, duration });
        music.progress(deck, s.time, duration, s.playing);
        if (!endedOnce && s.error) {
          endedOnce = true;
          music.playbackFailed(deck);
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
  }, [audioId, current, deck]);

  const time = position.deck === deck ? position.time : 0;
  const duration = position.deck === deck ? position.duration : current?.duration ?? 0;

  const seek = useCallback(
    (seconds: number) => {
      if (!audioId) return;
      const to = Math.max(0, duration > 0 ? Math.min(duration - 1, seconds) : seconds);
      clock.current = { time: to, at: performance.now(), playing: clock.current.playing };
      setPosition({ deck, time: to, duration });
      void stella.engine.media.seek(audioId, to).catch(() => undefined);
    },
    [audioId, deck, duration],
  );

  const toggle = useCallback(() => {
    if (!state.playing && duration > 0 && time >= duration - 0.5) seek(0);
    music.toggle();
  }, [duration, seek, state.playing, time]);

  const sidebar = !phone && width >= SIDEBAR_MIN_W;
  const [libraryOpen, setLibraryOpen] = useState(false);
  const openLibrary = useCallback(() => {
    void stella.engine.blur?.().catch(() => undefined);
    setLibraryOpen(true);
  }, []);
  const closeLibrary = useCallback(() => setLibraryOpen(false), []);
  const drawer = !sidebar && active && retained && libraryOpen;
  useEffect(() => {
    if (sidebar || !active || !retained) closeLibrary();
  }, [sidebar, active, retained, closeLibrary]);

  const panel = width - (sidebar ? SIDEBAR_W : 0);
  const compact = phone || panel < 460;
  // Keep the entire genre grid in view above the transport in the standard
  // desktop window. Use the same measurements before and after the first tap.
  const short = !phone && height > 0 && height < 660;
  const fieldHeight = short ? Math.max(119, Math.min(190, height - 408)) : compact ? 130 : 190;
  const gutter = compact ? 18 : 28;
  const waiting = state.advanceWhenReady && state.next?.state === "making";
  const showBar = !!(current || waiting || state.problem || state.opening);
  const content = (
    <col w="full" maxW={680} selfAlign="center" px={gutter} pt={compact || short ? 0 : 12} pb={short ? 14 : 24} gap={compact || short ? 16 : 24}>
      <MusicField
        envelope={current ? current.envelope ?? null : undefined}
        clock={clock}
        live={shown && !reducedMotion}
        playing={state.playing}
        color={look.field}
        ground={look.ground}
        height={fieldHeight}
      />
      <GenrePicker short={short} selected={state.station} width={Math.min(680, panel) - 2 * gutter} onLibrary={!sidebar && width > 0 ? openLibrary : undefined} />
      {/* The phone mounts a native field; don't leave it floating over the drawer or other pages. */}
      {active && !(phone && drawer) ? <SteerField steer={state.steer} /> : null}
    </col>
  );

  return (
    <row id="music-section" grow={1} minH={0} w="full" clip={sidebar ? undefined : 0} onSize={setSize}>
      {sidebar ? (
        <col id="music-library" w={SIDEBAR_W} shrink={false} h="full" borderSides={[0, 1, 0, 0]} border={look.rule}>
          <text size={fontSize.base} weight={600} color={look.weak} px={20} pt={20} pb={8}>
            {t("music.library")}
          </text>
          <col grow={1} minH={0} w="full" scrollY px={8} pb={16}>
            <MusicLibraryList />
          </col>
        </col>
      ) : null}
      <col grow={1} minW={0} minH={0} h="full">
        <col id="music-browse" grow={1} minH={0} w="full" scrollY>
          {content}
        </col>
        {showBar ? (
          <col id="music-player" shrink={false} w="full" borderSides={[1, 0, 0, 0]} border={look.rule}>
            <col w="full" maxW={680} selfAlign="center" px={gutter} pt={12} pb={compact || short ? 12 : 18} gap={12}>
              {state.problem ? <ProblemRow problem={state.problem} /> : null}
              {current || waiting || state.opening ? (
                <NowPlaying song={current} genre={state.genre} waiting={waiting} opening={!!state.opening} />
              ) : null}
              {current ? (
                <Timeline key={deck} time={time} duration={duration} onSeek={seek}>
                  <Transport playing={state.playing} waiting={waiting} canGoBack={!!state.back.length && !state.incoming && !state.opening}
                    canSkip={music.canSkip() && !state.opening && !state.incoming} onToggle={toggle} />
                </Timeline>
              ) : null}
            </col>
          </col>
        ) : null}
      </col>
      <MusicAudio state={state} phone={phone} />
      {drawer ? <LibraryDrawer width={width} count={state.library.length} onClose={closeLibrary} /> : null}
    </row>
  );
}

const genreLabel = (t: ReturnType<typeof useT>, genre: MusicGenre) => t(`music.genres.${genre}`);

const NowPlaying = memo(function NowPlaying({ song, genre, waiting, opening }: {
  song: MusicSong | null; genre: MusicGenre | null; waiting: boolean; opening: boolean;
}) {
  const t = useT();
  const look = useMusicLook();
  const title = song ? genreLabel(t, song.genre) : genre ? genreLabel(t, genre) : t("music.title");
  const status = opening ? t("common.loading") : waiting ? t(song ? "music.makingNext" : "music.makingFirst") : null;
  const line = status ?? song?.steer;
  return (
    <row w="full" align="center" gap={12}>
      <text id="music-now-title" size={fontSize["3xl"]} weight={650} lineHeight={32} tracking={-0.3} color={look.strong} truncate>
        {title}
      </text>
      {line ? (
        <row grow={1} minW={0} gap={8} align="center" justify={status ? "end" : "start"}>
          {status && !song ? <ButtonSpinner size={15} color={look.base} /> : null}
          <text id="music-now-line" size={fontSize.md} lineHeight={20} color={status ? look.base : look.weak} truncate role="status">
            {line}
          </text>
        </row>
      ) : null}
    </row>
  );
});

const Timeline = memo(function Timeline({ time, duration, onSeek, children }: { children: ReactNode; time: number; duration: number; onSeek: (seconds: number) => void }) {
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
        <box w="full" h={lifted ? 4 : 2} radius={radius.xs} fill={look.track} motion={{ dur: 0.15, bounce: 0 }}>
          <box absolute={{ left: 0, top: 0, bottom: 0 }} w={`${progress * 100}%`} radius={radius.xs} fill={look.strong} instant />
          {seekable ? (
            <box
              absolute={{ left: 0, top: lifted ? -4 : -5 }}
              x={progress * trackW.current - 6}
              w={12}
              h={12}
              radius={radius.full}
              fill={look.strong}
              scale={lifted ? 1 : 0.7}
              instant={scrub !== null}
              motion={{ dur: 0.15, bounce: 0 }}
              inert
            />
          ) : null}
        </box>
        {seekable ? (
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
      <row w="full" justify="between" align="center">
        <text grow={1} size={fontSize.sm} features={TNUM} color={look.weak}>{clockTime(shownTime)}</text>
        {children}
        <text grow={1} textAlign="end" size={fontSize.sm} features={TNUM} color={look.weak}>{seekable ? clockTime(duration) : ""}</text>
      </row>
    </col>
  );
});

const Transport = memo(function Transport({ playing, waiting, canSkip, canGoBack, onToggle }: {
  playing: boolean; waiting: boolean; canSkip: boolean; canGoBack: boolean; onToggle: () => void;
}) {
  const t = useT();
  return (
    <row justify="center" align="center" gap={12}>
      <IconButton id="music-previous" variant="ghost" size="xl" icon={PREVIOUS_ICON} label={t("music.previous")} disabled={!canGoBack} onPress={music.previous} />
      <IconButton id="music-play" variant="primary" size="xl" diameter={52} icon={playing ? Icons.stella.Pause : Icons.stella.Play} label={playing ? t("music.pause") : t("music.play")} onPress={onToggle} />
      <IconButton id="music-skip" variant="ghost" size="xl" icon={SKIP_ICON} label={waiting ? t("music.makingNext") : t("music.skip")} busy={waiting} disabled={!waiting && !canSkip} onPress={music.skip} />
    </row>
  );
});

function ProblemRow({ problem }: { problem: MusicProblem }) {
  const t = useT();
  const look = useMusicLook();
  const content =
    problem.kind === "sign-in"
      ? { text: t("music.problem.signIn"), action: t("common.signIn"), run: () => openSignInDialogFrom("capability") }
      : problem.kind === "plan"
        ? { text: t("music.problem.plan"), action: t("music.problem.seePlans"), run: () => planUsageDialog.openPlans() }
        : problem.kind === "limit"
          ? { text: problem.message || t("music.problem.limit"), action: t("music.problem.seePlans"), run: () => planUsageDialog.openPlans() }
          : problem.kind === "unavailable"
            ? { text: t("music.problem.unavailable"), action: null, run: () => music.clearProblem() }
            : { text: t("music.problem.failed"), action: t("music.problem.retry"), run: () => music.retry() };
  return (
    <col id="music-problem" w="full" align="center" gap={12} role="alert">
      <text size={fontSize.md} lineHeight={20} color={look.base} textAlign="center" balance>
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

const GenrePicker = memo(function GenrePicker({ selected, width, short, onLibrary }: {
  selected: MusicGenre | null; width: number; short: boolean; onLibrary?: () => void;
}) {
  const t = useT();
  const look = useMusicLook();
  const columns = width >= 560 ? 4 : width >= 342 ? 3 : 2;
  const small = width / columns < 135;
  const [hovered, setHovered] = useState<MusicGenre | null>(null);
  return (
    <col id="music-genres" w="full" gap={short ? 4 : 6} focusGroup>
      <row w="full" gap={8} align="center" justify="between">
        <text size={fontSize.xl} lineHeight={24} weight={650} tracking={-0.2} color={look.strong} truncate>
          {t("music.pickGenre")}
        </text>
        {onLibrary ? (
          <Button id="music-library-entry" icon={Icons.stella.PanelRight} onPress={onLibrary}>
            {t("music.library")}
          </Button>
        ) : null}
      </row>
      {Array.from({ length: MUSIC_GENRES.length / columns }, (_, row) => (
        <row key={row} w="full" gap={4}>
          {MUSIC_GENRES.slice(row * columns, (row + 1) * columns).map((genre) => {
            const on = selected === genre;
            return (
              <row key={genre} id={`music-genre-${genre}`} role="button" label={genreLabel(t, genre)} selected={on} focusable
                grow={1} minW={0} h={small || short ? 44 : 50} radius={radius.md} px={small ? 5 : 8} gap={small ? 6 : 10} align="center"
                fill={on ? look.chipOn : undefined} hover={on ? undefined : look.chipHover} press={look.chipOn} pressScale={0.97}
                onHover={(inside) => setHovered(inside ? genre : null)}
                onPress={() => {
                  void stella.engine.blur?.().catch(() => undefined);
                  music.choose(genre);
                }}>
                <GenreCover genre={genre} size={small ? 28 : short ? 32 : 34} ink={look.strong} paper={look.paper} preview={hovered === genre} />
                <text size={small ? fontSize.base : fontSize.md} weight={on ? 650 : 550} color={look.strong} truncate>
                  {genreLabel(t, genre)}
                </text>
              </row>
            );
          })}
        </row>
      ))}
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
      <TextField id="music-steer-input" value={value} label={t("music.steerLabel")} placeholder={t("music.steerPlaceholder")} onValueChange={edit} maxLength={300} onSubmit={(text) => music.steer(text)} />
    </col>
  );
});

function LibraryDrawer({ width, count, onClose }: { width: number; count: number; onClose: () => void }) {
  const t = useT();
  const look = useMusicLook();
  const still = useReducedMotion();
  const drawerW = Math.min(320, Math.round(width * 0.82));
  return (
    <>
      <box absolute={{ top: 0, right: 0, bottom: 0, left: 0 }} fill={fixed.shade(0.16)} inert
        enter={still ? "none" : { opacity: 0, dur: 0.2 }} exit={still ? "none" : { opacity: 0, dur: 0.16 }} />
      <col
        id="music-library-drawer"
        role="dialog"
        label={t("music.library")}
        modal={{ clickOutside: true }}
        onDismiss={onClose}
        absolute={{ top: 0, right: 0, bottom: 0 }}
        w={drawerW}
        fill={look.ground}
        borderSides={[0, 0, 0, 1]}
        border={look.rule}
        enter={still ? "none" : { x: drawerW, dur: 0.28, bounce: 0 }}
        exit={still ? "none" : { x: drawerW, dur: 0.22, bounce: 0 }}
      >
        <row w="full" h={56} pl={20} pr={8} gap={8} align="center">
          <text size={fontSize.xl} weight={650} color={look.strong} truncate>{t("music.library")}</text>
          {count > 0 ? <text size={fontSize.md} features={TNUM} color={look.weak}>{String(count)}</text> : null}
          <box grow={1} />
          <IconButton id="music-library-close" icon={Icons.stella.X} label={t("common.close")} size="xl" onPress={onClose} />
        </row>
        <col id="music-library-scroll" grow={1} minH={0} w="full" scrollY px={8} pb={16}>
          <MusicLibraryList onPicked={onClose} />
        </col>
      </col>
    </>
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

const MusicLibraryList = memo(function MusicLibraryList({ onPicked }: { onPicked?: () => void }) {
  const t = useT();
  const look = useMusicLook();
  const { library, current, opening, playing } = useMusic();
  if (library.length === 0) {
    return (
      <text id="music-library-empty" size={fontSize.base} lineHeight={18} color={look.weak} px={12} py={8}>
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
            radius={radius.md}
            fill={on ? look.chipOn : undefined}
            hover={on ? undefined : look.chipHover}
            onPress={() => {
              music.play(song.id);
              onPicked?.();
            }}
          >
            <col grow={1} minW={0} gap={2}>
              <text size={fontSize.md} weight={on ? 600 : 500} color={look.strong} truncate>
                {genreLabel(t, song.genre)}
              </text>
              <text size={fontSize.sm} color={look.weak} truncate>
                {song.steer || madeAt(song.at)}
              </text>
            </col>
            {loading ? (
              <Icon icon={Icons.stella.LoaderCircle} size={14} color={look.weak} />
            ) : on && playing ? (
              <Icon icon={Icons.stella.Music} size={14} color={look.strong} />
            ) : (
              <text size={fontSize.sm} features={TNUM} color={look.weak} nowrap>
                {song.duration ? clockTime(song.duration) : ""}
              </text>
            )}
          </row>
        );
      })}
    </col>
  );
});
