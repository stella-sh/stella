/// <reference path="../../../../../../natives.d.ts" />
// The phone's read-aloud player, for desktop-ui's manual "Speak aloud" (manual-read-aloud.ts). The
// desktop plays a reply in its media page (WebAudio, MediaSource) or, on Linux, the engine's
// player; the phone has neither, so the synthesized audio goes to a file in the app's caches and
// the app plays it as it plays a reply in the car: on the iPhone ios/StellaRune/Speech.swift
// (`tts.play {key, path}`, which ducks other apps' sound and stops for dictation), on Android
// Playback.kt, the player every `<audio>` uses (`playback` load/release, with the media
// notification), under a number of its own past any element's (js/audio-host.ts numbers those by
// element). The app answers with `phone.tts` / `phone.media` events. Streaming is not offered
// (`canStreamReadAloud`), so the whole clip is fetched and played.

import { showReadAloudFailure } from "@/features/voice/services/read-aloud/read-aloud-failure";
import { onPhoneEvent, phonePost } from "../../../../../../../ui/native/app";

export type PlayOptions = { onEnded?: () => void };

type TtsEvent = { key: string; kind: "playing" | "ended" | "stopped" | "failed"; message?: string };
type MediaEvent = { kind: string; n?: number; playing?: boolean; advancing?: boolean; error?: string | null };

/** `started`: Android's player has said the clip plays (asked to play, not held back). */
type Current = { key: string; n: number; path: string; onEnded?: () => void; started?: boolean };

const ios = __native.env.platform === "ios";
const folder = () => `${__native.env.caches}/read-aloud`;
/** Android's player numbers: this run's element numbers start at `__runeIdBase` (js/id-base.ts) and never get this far. */
const N_BASE = ((globalThis as { __runeIdBase?: number }).__runeIdBase ?? 1) + 90_000_000;

let current: Current | null = null;
let count = 0;
let playing = false;
let listening = false;
const playingListeners = new Set<() => void>();

const setPlaying = (next: boolean) => {
  if (next === playing) return;
  playing = next;
  for (const listener of playingListeners) listener();
};

const removeLater = (path: string) => {
  // The player may still hold the file for a moment after it's told to stop.
  setTimeout(() => __native.removeFile(path), 3000);
};

/** The current clip ended by itself (or the app stopped or couldn't play it): its caller hears it ended. */
const finished = (c: Current, why?: string) => {
  if (current !== c) return;
  if (why) {
    console.warn(`[read-aloud] playback failed: ${why}`);
    showReadAloudFailure(false);
  }
  current = null;
  if (!ios) phonePost({ cmd: "playback", op: "release", n: c.n });
  removeLater(c.path);
  setPlaying(false);
  c.onEnded?.();
};

const listen = () => {
  if (listening) return;
  listening = true;
  // Clips an earlier run left behind.
  for (const name of __native.listFiles?.(folder()) ?? []) __native.removeFile(`${folder()}/${name}`);
  if (ios) {
    onPhoneEvent<TtsEvent>("tts", (e) => {
      const c = current;
      if (!c || e.key !== c.key) return;
      if (e.kind === "playing") setPlaying(true);
      // Stopped by the app itself (dictation, a reply read in the car): over all the same.
      else finished(c, e.kind === "failed" ? (e.message || "failed") : undefined);
    });
  } else {
    onPhoneEvent<MediaEvent>("media", (e) => {
      const c = current;
      if (!c || e.n !== c.n) return;
      // Paused from outside (dictation, a call, another clip, the notification, a refused start):
      // the manual player has no resume, so the clip is over and its file let go.
      if (e.kind === "ended" || e.kind === "pause") finished(c);
      else if (e.kind === "state") {
        if (e.error) finished(c, e.error);
        else if (e.playing === false && c.started) finished(c);
        else {
          if (e.playing) c.started = true;
          if (e.advancing) setPlaying(true);
        }
      }
    });
  }
};

/** The file's extension by its first bytes: the players go by it. */
const extensionOf = (b: Uint8Array): string => {
  const ascii = (at: number, s: string) => [...s].every((ch, i) => b[at + i] === ch.charCodeAt(0));
  if (ascii(0, "RIFF") && ascii(8, "WAVE")) return "wav";
  if (ascii(0, "OggS")) return "ogg";
  if (ascii(0, "fLaC")) return "flac";
  if (ascii(4, "ftyp")) return "m4a";
  return "mp3";
};

const stopCurrent = () => {
  const c = current;
  if (!c) return;
  current = null;
  if (ios) phonePost({ cmd: "tts.stop", key: c.key });
  else {
    phonePost({ cmd: "playback", op: "pause", n: c.n });
    phonePost({ cmd: "playback", op: "release", n: c.n });
  }
  removeLater(c.path);
  setPlaying(false);
};

export async function playReadAloud(encoded: ArrayBuffer, options: PlayOptions = {}): Promise<void> {
  listen();
  stopCurrent();
  const bytes = new Uint8Array(encoded);
  if (bytes.byteLength === 0) throw new Error("read-aloud audio is empty");
  const k = ++count;
  const path = `${folder()}/clip-${k}.${extensionOf(bytes)}`;
  if (!__native.writeFile(path, bytes)) throw new Error("read-aloud audio couldn't be saved");
  const c: Current = { key: `read-aloud-${k}`, n: N_BASE + k, path, onEnded: options.onEnded };
  current = c;
  if (ios) phonePost({ cmd: "tts.play", key: c.key, path });
  else phonePost({ cmd: "playback", op: "load", n: c.n, src: path, autoplay: true, target: null, muted: false, volume: 1, loop: false, now: { title: "Stella", artist: "Read aloud" } });
}

export function canStreamReadAloud(): boolean {
  return false;
}

export async function playReadAloudStream(_response: Response, _options: PlayOptions = {}): Promise<void> {
  throw new Error("read-aloud streaming is not supported");
}

export function stopReadAloud(): void {
  stopCurrent();
}

export function isReadAloudPlaying(): boolean {
  return playing;
}

export function subscribeReadAloudPlaying(listener: () => void): () => void {
  playingListeners.add(listener);
  return () => playingListeners.delete(listener);
}