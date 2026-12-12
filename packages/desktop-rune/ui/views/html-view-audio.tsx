import { useEffect, useMemo, useRef, useState } from "react";
import { GESTURE_MS } from "@stella/views/call-policy";
import { viewDriveAudioPath } from "@stella/views/links";
import type { HtmlViewHostMessage } from "@stella/views/html-view";
import { backendClient, readBackendAccountEpoch, subscribeBackendAccount } from "@/platform/backend/backend-client";
import { needsPlayableCopy, playableAudio } from "@/shell/display/media-tab/playable-audio";

let serial = 0;
type Source = { id: string; url: string };
const unavailable = "Couldn't play this Drive recording. Tap to retry.";

/** One player per live document. Only the trusted host loads the URL: even a page which
 * intercepts every bridge message gets neither audio bytes, a player ID nor a bearer URL. */
export function useHtmlViewAudio(document: string, allowed: () => boolean, post: (message: HtmlViewHostMessage) => void) {
  const access = useRef(allowed);
  access.current = allowed;
  const [source, setSource] = useState<Source | null>(null);
  const audio = useMemo(() => {
    const epoch = readBackendAccountEpoch();
    const media = stella.engine.media;
    let press = -Infinity;
    let active: { key: number; id: string; seek: number | null; started: boolean; resolve: () => void; reject: () => void } | null = null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const permitted = () => epoch === readBackendAccountEpoch() && access.current();
    function stop(event: "pause" | "error" | "ended" = "pause") {
      const clip = active;
      if (!clip) return;
      active = null;
      clearTimeout(timer);
      void media.pause(clip.id).catch(() => undefined);
      setSource(null);
      if (clip.started) post({ type: "stella:view-audio", key: clip.key, event });
      else clip.reject();
    }
    return {
      pressed() { press = performance.now(); },
      reset() { press = -Infinity; stop(); },
      async command([op, key, src, time]: unknown[]) {
        if (typeof key !== "number" || !Number.isSafeInteger(key)) throw new Error(unavailable);
        if (op === "pause") {
          if (active?.key === key) stop();
          return;
        }
        if (typeof time !== "number" || !Number.isFinite(time) || time < 0) throw new Error(unavailable);
        if (op === "seek") {
          if (active?.key === key) active.seek = time;
          return;
        }
        const path = viewDriveAudioPath(src);
        if (op !== "play" || !path || !permitted() || performance.now() - press > GESTURE_MS) throw new Error("Play Drive audio from a press in your own View or App.");
        press = -Infinity;
        stop();
        return new Promise<void>((resolve, reject) => {
          const clip: NonNullable<typeof active> = { key, id: `view-audio-${++serial}`, seek: time, started: false, resolve, reject: () => reject(new Error(unavailable)) };
          active = clip;
          const start = performance.now();
          let played = false;
          let lastTime = -1;
          let moved = start;
          const tick = async () => {
            if (active !== clip) return;
            if (!permitted()) return stop("error");
            try {
              // The engine can take a few frames to bind a freshly mounted element.
              const state = await media.state(clip.id);
              if (active !== clip) return;
              if (state.error) return stop("error");
              if (clip.seek !== null) {
                const position = clip.seek;
                await media.seek(clip.id, position);
                if (active !== clip) return;
                if (clip.seek === position) clip.seek = null;
                moved = performance.now();
              } else {
                if (state.time !== lastTime) moved = performance.now();
                lastTime = state.time;
                if (state.playing && !clip.started) {
                  clip.started = true;
                  resolve();
                }
                if (clip.started) {
                  post({ type: "stella:view-audio", key, event: "time", time: state.time, duration: state.duration });
                  if (!state.playing) return stop(state.duration && state.time >= state.duration - 0.3 ? "ended" : "pause");
                }
              }
              if (!played) {
                await media.play(clip.id);
                played = true;
              }
            } catch {
              if (active !== clip) return;
            }
            if (active !== clip) return;
            if (performance.now() - moved > 30_000) return stop("error");
            timer = setTimeout(() => void tick(), clip.started ? 200 : 80);
          };
          const load = async () => {
            // A fresh account-bound lookup per play, never a path-only cache shared across sign-ins.
            const { url } = await backendClient.call("drive.fileUrl", { path });
            if (active !== clip) return;
            if (!permitted() || !/^https:\/\//iu.test(url)) return stop("error");
            const playable = needsPlayableCopy(url) ? await playableAudio(url) : url;
            if (active !== clip) return;
            if (!permitted()) return stop("error");
            setSource({ id: clip.id, url: playable });
            timer = setTimeout(() => void tick(), 40);
          };
          void load().catch(() => { if (active === clip) stop("error"); });
        });
      },
    };
  }, [document, post]);
  useEffect(() => {
    const unsubscribe = subscribeBackendAccount(audio.reset);
    return () => { unsubscribe(); audio.reset(); };
  }, [audio]);
  return { audio, player: source ? <audio key={source.id} id={source.id} src={source.url} w={0} h={0} /> : null };
}