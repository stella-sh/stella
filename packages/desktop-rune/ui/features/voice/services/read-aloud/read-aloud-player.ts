// desktop-ui's read-aloud player (WebAudio decode, MediaSource streaming of audio/mpeg) runs in the
// media page; a streamed response's body is pulled from here chunk by chunk as the page reads it.
// On Linux a stream plays through the engine's own player instead: WebKitGTK's MediaSource says it
// takes audio/mpeg but can't parse raw MP3 ("Unsupported track codec"), so the page could only play
// a reply once all of it had arrived.

import type { PlayOptions } from "../../../../../host/media/page/dom/features/voice/services/read-aloud/read-aloud-player";
import type { AudioStreamPlayback } from "../../../../../host/platform/audio-player";
import { uiState } from "@/platform/ui-state";
import { mediaPage, useMediaPage } from "../../../../host/media-client";
import { bytesToBase64 } from "../../../../host/base64";

export * from "../../../../../host/media/page/dom/features/voice/services/read-aloud/read-aloud-player";

let pagePlaying = false;
let publishedPlaying = false;
const holds = new Map<number, () => void>();
let nextPlayback = 0;
const endedCallbacks = new Map<number, () => void>();
const playingListeners = new Set<() => void>();
let listening = false;

/** The stream the engine plays (Linux), with the reader feeding it. */
let engineStream: { playback: AudioStreamPlayback; stop: () => void } | null = null;

/**
 * Each request to play owns a generation; a newer request or a stop takes it over. Anything a request
 * does after an await (holding the page, playing, falling back to the bytes it kept) first checks it
 * still owns the current one, so a stopped or replaced request never sounds or stops its successor.
 */
let generation = 0;
/** Cancels the bytes the current request is still collecting for its fallback. */
let dropKept: (() => void) | null = null;

const claim = () => {
  dropKept?.();
  dropKept = null;
  return ++generation;
};
const owns = (g: number) => g === generation;

const publish = () => {
  const playing = pagePlaying || engineStream !== null;
  if (playing === publishedPlaying) return;
  publishedPlaying = playing;
  for (const listener of playingListeners) listener();
};

const setPagePlaying = (playing: boolean) => {
  pagePlaying = playing;
  publish();
};

const listen = () => {
  const media = mediaPage();
  if (!media || listening) return;
  listening = true;
  media.onFunctionEvent((name, args) => {
    if (name === "readAloudPlaying") setPagePlaying(Boolean(args[0]));
    else if (name === "readAloudEnded") {
      const id = Number(args[0]);
      const onEnded = endedCallbacks.get(id);
      endedCallbacks.delete(id);
      releaseHold(id);
      onEnded?.();
    } else if (name === "pageClosed") {
      listening = false;
      releaseHolds();
      setPagePlaying(false);
      const callbacks = [...endedCallbacks.values()];
      endedCallbacks.clear();
      for (const onEnded of callbacks) onEnded();
    }
  });
};

const releaseHold = (id: number) => {
  holds.get(id)?.();
  holds.delete(id);
};

const releaseHolds = () => {
  for (const id of [...holds.keys()]) releaseHold(id);
};

const stopEngineStream = () => {
  const stream = engineStream;
  engineStream = null;
  stream?.stop();
  publish();
};

const stopPage = () => {
  const media = mediaPage();
  if (media?.running && (holds.size > 0 || pagePlaying)) void media.invoke("stopReadAloud").catch(() => undefined);
  endedCallbacks.clear();
  releaseHolds();
  setPagePlaying(false);
};

/** The page, held for this playback; a new playback stops the one before, as in the page. Null once `g` was replaced. */
const start = async (options: PlayOptions, g: number) => {
  const { media, release } = await useMediaPage();
  if (!owns(g)) {
    release();
    return null;
  }
  listen();
  stopEngineStream();
  endedCallbacks.clear();
  releaseHolds();
  const id = ++nextPlayback;
  holds.set(id, release);
  if (options.onEnded) endedCallbacks.set(id, options.onEnded);
  return { media, id };
};

export async function playReadAloud(encoded: ArrayBuffer, options: PlayOptions = {}): Promise<void> {
  const g = claim();
  if (enginePlaysStreams()) {
    const preferredSpeaker = uiState.getItem("stella-preferred-speaker-id") || null;
    const makeBody = () =>
      new ReadableStream<Uint8Array>({
        start(controller) {
          if (encoded.byteLength > 0) controller.enqueue(new Uint8Array(encoded));
          controller.close();
        },
      });
    let outcome = await playOnEngine(makeBody(), options, g, preferredSpeaker);
    if (outcome === "failed" && preferredSpeaker && owns(g)) {
      outcome = await playOnEngine(makeBody(), options, g, null);
    }
    if (outcome !== "failed" || !owns(g)) return;
  }
  await playOnPage(encoded, options, g);
}

async function playOnPage(encoded: ArrayBuffer, options: PlayOptions, g: number): Promise<void> {
  const held = await start(options, g);
  if (!held) return;
  const { media, id } = held;
  try {
    await media.invoke("playReadAloud", [bytesToBase64(new Uint8Array(encoded)), id]);
    if (!owns(g)) {
      endedCallbacks.delete(id);
      releaseHold(id);
    }
  } catch (error) {
    endedCallbacks.delete(id);
    releaseHold(id);
    throw error;
  }
}

// Linux only: the engine must have advertised `audio-stream` (an older engine pinned with a newer host can't).
const enginePlaysStreams = () => process.platform === "linux" && globalThis.stella?.host?.canPlayAudioStream?.() === true;

export function canStreamReadAloud(): boolean {
  if (enginePlaysStreams()) return true;
  const media = mediaPage();
  return Boolean(media) && (media!.caps?.mpegStream ?? true);
}

/**
 * Plays `body` through the engine as it arrives; resolves once sound starts ("playing"), when another
 * playback or a stop replaced it first ("stopped"), or "failed" when this engine can't stream or the
 * bytes didn't start playing (nothing is left playing then).
 */
async function playOnEngine(
  body: ReadableStream<Uint8Array>,
  options: PlayOptions,
  g: number,
  deviceId: string | null = uiState.getItem("stella-preferred-speaker-id") || null,
): Promise<"playing" | "stopped" | "failed"> {
  if (!owns(g)) {
    void body.cancel().catch(() => undefined);
    return "stopped";
  }
  const playback = globalThis.stella?.host?.playAudioStream({ volume: 1, deviceId, format: "mp3" }) ?? null;
  if (!playback) {
    void body.cancel().catch(() => undefined);
    return "failed";
  }
  stopPage();
  stopEngineStream();
  const reader = body.getReader();
  const release = () => void reader.cancel().catch(() => undefined);
  let stopped = false;
  let started = false;
  const stream = {
    playback,
    stop: () => {
      stopped = true;
      release();
      playback.stop();
    },
  };
  engineStream = stream;
  publish();
  void (async () => {
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done || stopped) break;
        if (value?.length && !(await playback.write(value))) {
          // The playback is gone: the response isn't needed any more.
          release();
          break;
        }
      }
    } catch {
      // The response broke off: it plays what arrived.
    }
    if (!stopped) playback.end();
  })();
  void playback.playing.then((ok) => { started = ok; });
  void playback.finished.then((end) => {
    // However it ended, nothing more of the response is wanted.
    release();
    if (engineStream !== stream) return;
    engineStream = null;
    publish();
    // Only a playback that started has ended; one that never started falls back below instead.
    if (started && end !== "stopped" && owns(g)) options.onEnded?.();
  });
  if (await playback.playing) {
    if (!owns(g) || stopped) {
      if (engineStream === stream) stopEngineStream();
      else stream.stop();
      return "stopped";
    }
    return "playing";
  }
  if (stopped || !owns(g)) return "stopped";
  if (engineStream === stream) stopEngineStream();
  else stream.stop();
  return "failed";
}

/**
 * Reads all of `kept` for request `g`; null once `g` was replaced or stopped, which cancels the read
 * at once rather than downloading the rest of a clip nobody will hear.
 */
async function collect(kept: ReadableStream<Uint8Array>, g: number): Promise<ArrayBuffer | null> {
  const reader = kept.getReader();
  const cancel = () => void reader.cancel().catch(() => undefined);
  if (!owns(g)) {
    cancel();
    return null;
  }
  dropKept = cancel;
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (!owns(g)) return null;
      if (done) break;
      if (value?.length) {
        chunks.push(value);
        size += value.length;
      }
    }
  } catch (error) {
    if (!owns(g)) return null;
    throw error;
  } finally {
    if (dropKept === cancel) dropKept = null;
  }
  const bytes = new Uint8Array(size);
  let at = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, at);
    at += chunk.length;
  }
  return bytes.buffer;
}

/** Plays what request `g` kept, unless a stop or a newer request replaced it meanwhile. */
async function playKept(kept: ReadableStream<Uint8Array>, options: PlayOptions, g: number): Promise<void> {
  const encoded = await collect(kept, g);
  if (encoded && owns(g)) await playOnPage(encoded, options, g);
}

/** Plays a streamed read-aloud response; it never needs the text synthesized again, even when streaming fails. */
export async function playReadAloudStream(response: Response, options: PlayOptions = {}): Promise<void> {
  if (!canStreamReadAloud()) {
    throw new Error("read-aloud streaming is not supported");
  }
  const body = response.body;
  if (!body) {
    throw new Error("read-aloud stream response has no body");
  }
  const g = claim();
  // The audio is paid for once it streams: keep a copy, so a player that can't take the stream plays the bytes
  // already received instead of asking the server to synthesize (and charge for) the same text again.
  const [live, kept] = body.tee();
  const dropKeptCopy = () => void kept.cancel().catch(() => undefined);
  if (enginePlaysStreams()) {
    const outcome = await playOnEngine(live, options, g);
    if (outcome !== "failed" || !owns(g)) {
      dropKeptCopy();
      return;
    }
    console.warn("[read-aloud] the engine could not play the stream; playing the audio already received");
    await playKept(kept, options, g);
    return;
  }
  const held = await start(options, g);
  if (!held) {
    void live.cancel().catch(() => undefined);
    dropKeptCopy();
    return;
  }
  const { media, id } = held;
  try {
    await media.invoke("playReadAloudStream", [media.openStream(live), id]);
  } catch (error) {
    endedCallbacks.delete(id);
    releaseHold(id);
    if (!owns(g)) {
      dropKeptCopy();
      return;
    }
    console.warn("[read-aloud] streamed playback failed, playing the audio already received:", error);
    await playKept(kept, options, g);
    return;
  }
  dropKeptCopy();
}

export function stopReadAloud(): void {
  claim();
  stopEngineStream();
  stopPage();
}

export function isReadAloudPlaying(): boolean {
  return publishedPlaying;
}

export function subscribeReadAloudPlaying(listener: () => void): () => void {
  playingListeners.add(listener);
  return () => playingListeners.delete(listener);
}
