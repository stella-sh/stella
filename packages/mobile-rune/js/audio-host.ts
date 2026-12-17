// Phone `<audio>`: every element plays through the app's own player (ios/StellaRune/Playback.swift,
// android/.../Playback.kt), driven from here rather than through the engine. The engine only acts
// on what it draws, and it draws nothing while the app is in the background or the phone locked,
// so a song that ends there, or a Next on the lock screen, could never load the next one through
// it. This talks to the app straight from the JS thread (`__native.post`), and the app answers the
// same way (`phone.media` events), both of which go on in the background.
//
// The reconciler tells this about `<audio>` elements as React commits them (`setAudioHost`), and
// `stella.engine.media.play|pause|seek|state(target)` for those elements are answered here from a
// mirror the app keeps current, so they never wait on the engine either.
//
// `<video>` is driven from here the same way, with `{cmd:"video", …}`, by the app's own player,
// which decodes into the element's surface for the engine to draw (engine/src/mobile/video.rs) and
// answers with the same `phone.media` events: Android's (android/.../Videos.kt; its engine has no
// player), and iOS's (ios/StellaRune/Playback.swift, which can also carry the clip on in Picture in
// Picture) on binaries that say so (`__native.env.appVideo`). Older iOS binaries leave `<video>`
// to the engine (Rune's AVPlayer).
//
// AVPlayer reads no Ogg (Vorbis, Opus) or WebM audio: on iOS such a clip plays from a WAV copy the engine
// decodes with Rune's own decoders (`media.audio`, rune-audio), made before the app is told to load it.

import { setAudioHost, setVideoHost } from "../../desktop-rune/host/reconciler";
import { phoneMedia } from "../../desktop-rune/ui/shell/display/media-tab/phone-media";
import { onPhoneEvent, phonePost } from "../ui/native/app";

type State = { time: number; duration: number | null; playing: boolean; buffered: [number, number][]; error: string | null };

type Clip = {
  n: number;
  /** Which of the app's players has it: `playback` (sound) or `video` (Android's pictures). */
  cmd: "playback" | "video";
  target: string | null;
  /** Only the Music player's own audio elements may overlap. */
  musicDeck: boolean;
  src: string;
  sent: string;
  settings: ReturnType<typeof settings>;
  time: number;
  /** When `time` was true (performance.now()). */
  at: number;
  /** The clip's time moves (not paused, buffering or held back by a call). */
  advancing: boolean;
  playing: boolean;
  duration: number | null;
  buffered: [number, number][];
  error: string | null;
  /** Muted (a decorative loop): it doesn't take the phone's sound from anything. */
  muted: boolean;
  /** When this side last told the app to play or pause it (performance.now()): a report crossing that isn't the player resuming by itself. */
  commanded: number;
  /** Its decoded copy is being made: the app hears of it (with what was asked meanwhile) once that's done. */
  decoding: boolean;
};

type Report = { kind: string; n?: number; target?: string | null; time?: number; duration?: number | null; playing?: boolean; advancing?: boolean; buffered?: [number, number][]; error?: string | null };

const clips = new Map<number, Clip>();
const byTarget = new Map<string, number>();

const settings = (p: any) => ({
  target: typeof p.id === "string" ? p.id : null,
  muted: Boolean(p.muted),
  volume: typeof p.volume === "number" ? Math.min(1, Math.max(0, p.volume)) : 1,
  loop: Boolean(p.loopMedia),
  now: p.nowPlaying && typeof p.nowPlaying === "object" ? p.nowPlaying : null,
});

// iOS rejects audible play while recording. Silence the native video output only:
// the controls, arbitration and any changes to the user's volume/mute stay intact.
let recording: number | null = null;
function output(cmd: Clip["cmd"], s: ReturnType<typeof settings>) {
  return cmd === "video" && recording !== null ? { ...s, muted: true } : s;
}

export function recordingStarted(gen: number) {
  if (__native.env.platform !== "ios") return;
  recording = gen;
  // mic.start pauses every player synchronously on the main queue. Post behind
  // it on that same queue, before its pause reports reach JS. Only videos that
  // were playing should continue; a later user pause always wins.
  for (const clip of clips.values()) {
    if (clip.cmd !== "video") continue;
    if (!clip.muted) phonePost({ cmd: clip.cmd, op: "update", n: clip.n, ...output(clip.cmd, clip.settings) });
    if (clip.playing) phonePost({ cmd: clip.cmd, op: "play", n: clip.n });
  }
}

export function recordingEnded(gen: number) {
  if (recording !== gen) return;
  recording = null;
  for (const clip of clips.values()) {
    if (clip.cmd !== "video" || clip.muted) continue;
    phonePost({ cmd: clip.cmd, op: "update", n: clip.n, ...clip.settings });
    // Reacquire the playback session and system controls for a video that
    // started silently. Never restart a clip paused or ended during capture.
    if (clip.playing) phonePost({ cmd: clip.cmd, op: "play", n: clip.n });
  }
}

function index(clip: Clip, target: string | null) {
  if (clip.target && byTarget.get(clip.target) === clip.n) byTarget.delete(clip.target);
  clip.target = target;
  if (target) byTarget.set(target, clip.n);
}

function mount(n: number, p: any, cmd: Clip["cmd"] = "playback") {
  const src = typeof p.src === "string" && p.src ? p.src : null;
  if (!src) return;
  const s = settings(p);
  const musicDeck = __native.env.musicOverlap === true && cmd === "playback" && /^music-player-\d+$/.test(s.target ?? "");
  const decoding = cmd === "playback" && __native.env.platform === "ios" && foreignAudio(src);
  const clip: Clip = { n, cmd, musicDeck, target: null, src, settings: s, sent: JSON.stringify(s), time: 0, at: performance.now(), advancing: false, playing: Boolean(p.autoplay), duration: null, buffered: [], error: null, muted: s.muted, commanded: performance.now(), decoding };
  clips.set(n, clip);
  index(clip, s.target);
  if (clip.playing) arbitrate(clip, s.target);
  if (!decoding) {
    phonePost({ cmd, op: "load", n, src, musicDeck, autoplay: Boolean(p.autoplay), ...output(cmd, s) });
    return;
  }
  void decodedCopy(src).then((wav) => {
    if (clips.get(n) !== clip) return;
    clip.decoding = false;
    phonePost({ cmd, op: "load", n, src: wav ?? src, musicDeck, autoplay: clip.playing, ...output(cmd, clip.settings) });
    if (clip.time > 0) phonePost({ cmd, op: "seek", n, time: clip.time });
  });
}

const FOREIGN = /\.(ogg|oga|opus|webm|weba|mka)$/i;
function foreignAudio(src: string): boolean {
  try {
    return FOREIGN.test(/^https?:/i.test(src) ? new URL(src).pathname : src);
  } catch {
    return false;
  }
}

const DECODED_KEEP = 16;
const decodedDir = () => `${__native.env.caches}/decoded-audio`;
const decodedIndex = () => `${decodedDir()}/index.json`;
const decodedJobs = new Map<string, Promise<string | null>>();

function hashOf(s: string): string {
  let h = 0x811c9dc5;
  let g = 0x9747b28c;
  for (let i = 0; i < s.length; i++) {
    h = Math.imul(h ^ s.charCodeAt(i), 0x01000193);
    g = Math.imul(g ^ s.charCodeAt(i), 0x5bd1e995);
  }
  return (h >>> 0).toString(16).padStart(8, "0") + (g >>> 0).toString(16).padStart(8, "0");
}

/** The kept copies, the latest used last; the oldest go past DECODED_KEEP. */
function keepDecoded(name: string) {
  let names: string[] = [];
  try {
    const parsed = JSON.parse(__native.readText(decodedIndex()) ?? "[]");
    if (Array.isArray(parsed)) names = parsed.filter((x): x is string => typeof x === "string");
  } catch {}
  names = [...names.filter((x) => x !== name), name];
  while (names.length > DECODED_KEEP) __native.removeFile(`${decodedDir()}/${names.shift()}`);
  __native.writeFile(decodedIndex(), JSON.stringify(names));
}

/** A WAV of `src` (a link: fetched first) decoded by the engine, or null when it can't be made. */
function decodedCopy(src: string): Promise<string | null> {
  const remote = /^https?:/i.test(src);
  let key = src;
  if (remote) {
    try {
      const url = new URL(src);
      key = url.origin + url.pathname;
    } catch {}
  }
  const name = `${hashOf(key)}.wav`;
  const wav = `${decodedDir()}/${name}`;
  const pending = decodedJobs.get(wav);
  if (pending) return pending;
  const job = (async () => {
    if (__native.fileSize(wav) > 44) {
      keepDecoded(name);
      return wav;
    }
    let path = src.startsWith("file://") ? decodeURIComponent(new URL(src).pathname) : src;
    const fetched = remote ? `${decodedDir()}/${hashOf(key)}.src` : null;
    try {
      if (fetched) {
        const response = await fetch(src);
        if (!response.ok) return null;
        const bytes = new Uint8Array(await response.arrayBuffer());
        if (bytes.byteLength === 0 || !__native.writeFile(fetched, bytes)) return null;
        path = fetched;
      }
      const made = (await stella.engine.media.audio(path, { wav })).wav ?? null;
      if (made) keepDecoded(name);
      return made;
    } catch {
      return null;
    } finally {
      if (fetched) __native.removeFile(fetched);
    }
  })().finally(() => decodedJobs.delete(wav));
  decodedJobs.set(wav, job);
  return job;
}

function update(n: number, p: any, cmd: Clip["cmd"] = "playback") {
  const clip = clips.get(n);
  const src = typeof p.src === "string" && p.src ? p.src : null;
  if (!clip || clip.src !== src) {
    if (clip) unmount(n);
    mount(n, p, cmd);
    return;
  }
  const s = settings(p);
  const sent = JSON.stringify(s);
  if (sent === clip.sent) return;
  clip.sent = sent;
  clip.settings = s;
  clip.muted = s.muted;
  index(clip, s.target);
  if (!clip.decoding) phonePost({ cmd: clip.cmd, op: "update", n, ...output(clip.cmd, s) });
}

function unmount(n: number) {
  const clip = clips.get(n);
  if (!clip) return;
  clips.delete(n);
  index(clip, null);
  phonePost({ cmd: clip.cmd, op: "release", n });
}

function snapshot(c: Clip): State {
  let time = c.time;
  if (c.advancing) time += (performance.now() - c.at) / 1000;
  if (c.duration !== null) time = Math.min(time, c.duration);
  return { time: Math.max(0, time), duration: c.duration, playing: c.playing, buffered: c.buffered, error: c.error };
}

/**
 * `starting` plays now: every other audible clip pauses, and the rest of the phone hears of it
 * (phone-media.ts). A muted one takes nothing from anyone. During a Music handoff the
 * outgoing deck keeps playing until the UI retires it; the two still yield to anything else.
 */
function arbitrate(starting: Clip | null, target: string | null) {
  if (starting?.muted) return;
  const now = performance.now();
  for (const other of clips.values()) {
    if (other === starting || other.muted || !other.playing) continue;
    if (starting?.musicDeck && other.musicDeck && target !== other.target) continue;
    other.time = snapshot(other).time;
    other.at = now;
    other.playing = false;
    other.advancing = false;
    other.commanded = now;
    phonePost({ cmd: other.cmd, op: "pause", n: other.n });
  }
  phoneMedia.started(target);
}

/** A report this soon after a play or pause from here is that command landing, not the player resuming itself. */
const COMMAND_SETTLE_MS = 1500;

function command(target: string, op: "play" | "pause" | "seek", time?: number): State | null {
  const n = byTarget.get(target);
  const clip = n === undefined ? undefined : clips.get(n);
  if (!clip) return null;
  const now = snapshot(clip);
  clip.time = op === "seek" ? Math.max(0, time ?? 0) : now.time;
  clip.at = performance.now();
  if (op === "play") {
    clip.playing = true;
    clip.error = null;
    clip.commanded = clip.at;
    arbitrate(clip, target);
  } else if (op === "pause") {
    clip.playing = false;
    clip.advancing = false;
    clip.commanded = clip.at;
  }
  if (!clip.decoding) phonePost({ cmd: clip.cmd, op, n: clip.n, ...(op === "seek" ? { time: clip.time } : {}) });
  return snapshot(clip);
}

let installed = false;

export function installAudioHost() {
  if (installed) return;
  installed = true;
  // A soft reload (another server) starts a new run: what the old one left playing stops.
  phonePost({ cmd: "playback", op: "reset" });
  setAudioHost({ mount, update, unmount });
  if (__native.env.platform === "android" || __native.env.appVideo === true) {
    phonePost({ cmd: "video", op: "reset" });
    setVideoHost({ mount: (n, p) => mount(n, p, "video"), update: (n, p) => update(n, p, "video"), unmount });
  }
  onPhoneEvent<Report>("media", (e) => {
    if (e.kind !== "state" || typeof e.n !== "number") return;
    const clip = clips.get(e.n);
    if (!clip) return;
    if (typeof e.time === "number") {
      clip.time = e.time;
      clip.at = performance.now();
    }
    if (e.duration !== undefined) clip.duration = typeof e.duration === "number" && e.duration > 0 ? e.duration : null;
    if (typeof e.playing === "boolean") {
      // The player resumed by itself (the lock screen, headphones, Picture in Picture): that takes the sound as a play from here does.
      const resumed = e.playing && !clip.playing && performance.now() - clip.commanded > COMMAND_SETTLE_MS;
      clip.playing = e.playing;
      if (resumed) arbitrate(clip, clip.target);
    }
    if (typeof e.advancing === "boolean") clip.advancing = e.advancing;
    if (Array.isArray(e.buffered)) clip.buffered = e.buffered;
    if (e.error !== undefined) clip.error = e.error ?? null;
  });
  const media = stella.engine.media;
  Object.assign(media, { musicOverlap: __native.env.musicOverlap === true });
  const play = media.play.bind(media);
  const pause = media.pause.bind(media);
  const seek = media.seek.bind(media);
  const state = media.state.bind(media);
  media.play = ((target: string) => {
    const s = command(target, "play");
    if (s) return Promise.resolve(s);
    // Not one of the app's clips (an iOS `<video>` the engine plays on an older binary): it takes the sound all the same.
    arbitrate(null, target);
    return play(target);
  }) as typeof media.play;
  media.pause = ((target: string) => {
    const s = command(target, "pause");
    return s ? Promise.resolve(s) : pause(target);
  }) as typeof media.pause;
  media.seek = ((target: string, time: number) => {
    const s = command(target, "seek", time);
    return s ? Promise.resolve(s) : seek(target, time);
  }) as typeof media.seek;
  media.state = ((target: string) => {
    const n = byTarget.get(target);
    const clip = n === undefined ? undefined : clips.get(n);
    return clip ? Promise.resolve(snapshot(clip)) : state(target);
  }) as typeof media.state;
}