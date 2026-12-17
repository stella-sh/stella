// Phone version of desktop-rune/ui/shell/media-session.ts. On the phone every `<audio>` element
// plays through the app's own player (ios/StellaRune/Playback.swift, android/.../Playback.kt),
// which keeps playing in the background and with the phone locked. This hook tells that player
// whether the system's controls show Next/Previous for the element (else ±15 s), and hears their
// presses and the clip's end as `phone.media {kind: ended|next|previous, target}`.
//
// The end is also read off the engine's player, as on the desktop, so a binary from before the
// app's player (an over-the-air bundle on it) still moves on; whichever comes first counts, once.

import { useEffect, useRef } from "react";
import { phoneMedia } from "../../../../../desktop-rune/ui/shell/display/media-tab/phone-media";
import { onPhoneEvent, phonePost } from "../../../../ui/native/app";

export type NowPlaying = {
  title: string;
  artist?: string;
  album?: string;
  /** A local file path or an https URL; left out for none. */
  artwork?: string;
};

export type MediaSessionHandlers = {
  onNext?: () => void;
  onPrevious?: () => void;
  onEnded?: () => void;
  /** Something outside the app (the lock screen, headphones, a call) paused or resumed it. */
  onPause?: () => void;
  onPlay?: () => void;
};

type MediaEvent = { kind: "state" | "ended" | "next" | "previous" | "play" | "pause"; target: string | null };

const END_POLL_MS = 500;
const END_SLACK_S = 0.35;

export function useMediaSession(audioId: string | null | undefined, handlers: MediaSessionHandlers): void {
  const latest = useRef(handlers);
  latest.current = handlers;
  const wantsNext = handlers.onNext !== undefined;
  const wantsPrevious = handlers.onPrevious !== undefined;
  const wantsEnd = handlers.onEnded !== undefined;

  useEffect(() => {
    if (!audioId || (!wantsNext && !wantsPrevious)) return;
    phonePost({ cmd: "playback.actions", target: audioId, next: wantsNext, previous: wantsPrevious });
    return () => phonePost({ cmd: "playback.actions", target: audioId, next: false, previous: false });
  }, [audioId, wantsNext, wantsPrevious]);

  useEffect(() => {
    if (!audioId) return;
    let stopped = false;
    let ended = false;
    let playedSince = false;
    const end = () => {
      if (ended) return;
      ended = true;
      playedSince = false;
      latest.current.onEnded?.();
    };
    // The host pauses its other elements before native playback starts, so no external
    // pause event comes back for them. Also pause Music's queue, even on older binaries.
    const offMusic = audioId.startsWith("music-player-") ? phoneMedia.onStarted((target) => {
      if (!target?.startsWith("music-player-")) latest.current.onPause?.();
    }) : null;
    const off = onPhoneEvent<MediaEvent>("media", (e) => {
      if (stopped || e.target !== audioId) return;
      if (e.kind === "next") latest.current.onNext?.();
      else if (e.kind === "previous") latest.current.onPrevious?.();
      else if (e.kind === "ended") end();
      else if (e.kind === "pause") latest.current.onPause?.();
      else if (e.kind === "play") {
        playedSince = true;
        ended = false;
        latest.current.onPlay?.();
      }
    });
    const tick = async () => {
      try {
        const s = await stella.engine.media.state(audioId);
        if (stopped) return;
        if (s.playing) {
          playedSince = true;
          ended = false;
          return;
        }
        const atEnd = s.duration !== null && s.duration > 0 && s.time >= s.duration - END_SLACK_S;
        if (atEnd && playedSince) end();
      } catch {
        // The player is still loading, or its element is gone.
      }
    };
    // The end comes as an event from the app; this read of its mirror (in JS, no bridge) is for
    // binaries from before it.
    const timer = wantsEnd ? setInterval(() => void tick(), END_POLL_MS) : null;
    if (wantsEnd) void tick();
    return () => {
      stopped = true;
      off();
      offMusic?.();
      if (timer) clearInterval(timer);
    };
  }, [audioId, wantsEnd]);
}