// The system's media controls for an `<audio>` element: the lock screen, Control Center, the
// notification shade, headphone and car buttons. Label the element with its `nowPlaying` prop
// (`<audio nowPlaying={{ title, artist }}>`); this hook adds what the controls can do and says
// when the clip ended.
//
// The phone build replaces this file (packages/mobile-rune/js/replace/ui/shell/media-session.ts):
// there one native player plays every `<audio>` element on, with the app in the background or the
// phone locked, and pushes next/previous presses and the end of a clip. On the desktop there is no
// system control to wire, so `onNext`/`onPrevious` never fire, and the end is read off the engine's
// player.

import { useEffect, useRef } from "react";

export type NowPlaying = {
  title: string;
  artist?: string;
  album?: string;
  /** A local file path or an https URL; left out for none. */
  artwork?: string;
};

export type MediaSessionHandlers = {
  /** Shows a Next button in the system's controls and runs when it, or a headphone double-press, is used. */
  onNext?: () => void;
  /** Shows a Previous button in the system's controls. */
  onPrevious?: () => void;
  /** The clip played to its end (not on pause, seek or error). Fires once per end. */
  onEnded?: () => void;
  /**
   * Something outside the app paused or resumed the clip (the lock screen, headphones, a call,
   * another app's sound): follow it in the UI without sending the command back. Phone only.
   */
  onPause?: () => void;
  onPlay?: () => void;
};

const END_POLL_MS = 500;
/** How close to its duration a stopped player counts as ended. */
const END_SLACK_S = 0.35;

export function useMediaSession(audioId: string | null | undefined, handlers: MediaSessionHandlers): void {
  const latest = useRef(handlers);
  latest.current = handlers;
  const wantsEnd = handlers.onEnded !== undefined;
  useEffect(() => {
    if (!audioId || !wantsEnd) return;
    let stopped = false;
    let ended = false;
    let playedSince = false;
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
        if (atEnd && playedSince && !ended) {
          ended = true;
          playedSince = false;
          latest.current.onEnded?.();
        }
      } catch {
        // The player is still loading, or its element is gone.
      }
    };
    const timer = setInterval(() => void tick(), END_POLL_MS);
    void tick();
    return () => {
      stopped = true;
      clearInterval(timer);
    };
  }, [audioId, wantsEnd]);
}