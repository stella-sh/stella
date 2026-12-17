import { memo, useEffect, useRef, useState } from "react";
import { useT } from "@/shared/i18n";
import { useMediaSession } from "@/shell/media-session";
import { music, type Handoff, type MusicSong, type MusicState } from "./music-store";

export const playerId = (deck: number) => `music-player-${deck}`;

const FADE_SECONDS = 2.8;
const LOAD_TIMEOUT_MS = 30_000;

// Keep the original element mounted (same React key and native player) from the
// first, silent sample through the handoff. On phones these are also the two
// players the OS drives while Stella is in the background.
function Deck({ deck, song, playing, volume, loop, startAt, canGoBack }: {
  deck: number;
  song: MusicSong;
  playing: boolean;
  volume: number;
  loop: boolean;
  startAt: number;
  canGoBack: boolean;
}) {
  const t = useT();
  const id = playerId(deck);
  const title = t(`music.genres.${song.genre}`);
  const started = useRef(false);
  useMediaSession(id, {
    onEnded: () => music.ended(deck),
    onNext: music.skip,
    onPrevious: canGoBack ? music.previous : undefined,
    onPause: () => music.followPlayer(false),
    onPlay: () => music.followPlayer(true),
  });
  useEffect(() => {
    const media = stella.engine.media;
    let stopped = false;
    let retry: ReturnType<typeof setTimeout> | undefined;
    const since = performance.now();
    const start = async () => {
      try {
        // A recently released player may be reclaimed by source, still at the
        // old position. Previous must play from the start, not that last frame.
        if (!started.current) await media.seek(id, startAt);
        if (stopped) return;
        await media.play(id);
        started.current = true;
      } catch {
        // A freshly committed element may not have reached the engine yet.
        if (stopped) return;
        if (performance.now() - since >= LOAD_TIMEOUT_MS) music.playbackFailed(deck);
        else retry = setTimeout(() => void start(), 120);
      }
    };
    if (playing) void start();
    else void media.pause(id).catch(() => undefined);
    return () => {
      stopped = true;
      clearTimeout(retry);
    };
  }, [deck, id, playing, startAt]);
  return <audio id={id} src={song.src!} volume={volume} loopMedia={loop} nowPlaying={{ title: song.steer ? `${title} · ${song.steer}` : title, artist: "Stella Music", album: title }} w={0} h={0} />;
}

// Fade against actual playback, not the generation ETA, a download completing,
// or the play command being accepted. In particular the phone may report
// `playing` while AVPlayer is still buffering. A pause freezes both gains.
function useCrossfade(incoming: Handoff | null, playing: boolean, overlap: boolean, deck: number) {
  const [mix, setMix] = useState({ deck: 0, at: 0 });
  const amount = incoming && mix.deck === incoming.deck ? mix.at : 0;
  const position = useRef(amount);
  position.current = amount;
  useEffect(() => {
    if (!incoming || !playing) return;
    const media = stella.engine.media;
    const id = playerId(incoming.deck);
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let lastTime: number | undefined;
    let lastMove = performance.now();
    let at = position.current;
    const tick = async () => {
      const s = await media.state(id).catch(() => null);
      if (stopped) return;
      const now = performance.now();
      if (s?.error || now - lastMove > LOAD_TIMEOUT_MS) {
        void media.pause(id).catch(() => undefined);
        music.playbackFailed(incoming.deck);
        return;
      }
      if (!overlap && at < 0.5) {
        // Older phone binaries only allow one audible player. Preload the new
        // one, then dip the old one out before starting the new one.
        if (s?.duration || s?.buffered.length) at = Math.min(0.5, at + 0.025);
      } else if (s?.playing && lastTime !== undefined && s.time > lastTime) {
        const step = Math.min(0.15, s.time - lastTime);
        lastMove = now;
        at += step / (overlap ? FADE_SECONDS : 1.4);
      } else if (overlap && now - lastMove > 350) {
        // If a stream stalls mid-fade, bring the still-playing side back up.
        at = Math.max(0, at - 0.03);
      }
      lastTime = s?.time;
      if (at >= 1) {
        // Phone players survive an unmount briefly for remounts. Retire this
        // one explicitly instead of leaving it audible during that grace time.
        void media.pause(playerId(deck)).catch(() => undefined);
        music.crossed(incoming);
        return;
      }
      if (at !== position.current) setMix({ deck: incoming.deck, at });
      timer = setTimeout(() => void tick(), 32);
    };
    void tick();
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, [incoming, playing, overlap, deck]);
  return amount;
}

export const MusicAudio = memo(function MusicAudio({ state, phone }: { state: MusicState; phone: boolean }) {
  const { current, incoming, deck, playing } = state;
  const overlap = !phone || (stella.engine.media as { musicOverlap?: boolean }).musicOverlap === true;
  const mix = useCrossfade(incoming, playing, overlap, deck);
  if (!current?.src) return null;
  const decks = [{ song: current, deck, startAt: 0 }, ...(incoming ? [incoming] : [])];
  return <>{decks.map((item) => {
    const first = item.deck === deck;
    // Equal power for unrelated recordings, full gain on the current song until
    // the incoming playhead moves. Loop is a last resort if a timer wakes late.
    const gain = first ? 1 - mix : mix;
    const volume = Math.sin((overlap ? gain : Math.max(0, 2 * gain - 1)) * Math.PI / 2);
    return (
      <Deck key={item.deck} deck={item.deck} song={item.song} startAt={item.startAt}
        playing={playing && (overlap || (first ? mix < 0.5 : mix >= 0.5))}
        loop={first && !!(incoming || state.opening || state.next)}
        volume={volume} canGoBack={state.back.length > 0} />
    );
  })}</>;
});