import { useEffect, useRef } from "react";

export type NowPlaying = {
  title: string;
  artist?: string;
  album?: string;
  artwork?: string;
};

export type MediaSessionHandlers = {
  onNext?: () => void;
  onPrevious?: () => void;
  onEnded?: () => void;
  onPause?: () => void;
  onPlay?: () => void;
};

const END_POLL_MS = 500;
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
