// desktop-ui's read-aloud player (WebAudio decode, MediaSource streaming of audio/mpeg) runs in the
// media page; a streamed response's body is pulled from here chunk by chunk as the page reads it.
// On Linux a stream plays through the engine's own player instead: WebKitGTK's MediaSource says it
// takes audio/mpeg but can't parse raw MP3 ("Unsupported track codec"), so the page could only play
// a reply once all of it had arrived.

import type { PlayOptions } from "../../../../../host/media/page/dom/features/voice/services/read-aloud/read-aloud-player";
import type { AudioStreamPlayback } from "../../../../../host/platform/audio-player";
import { uiState } from "@/platform/ui-state";
import { mediaPage, acquireMediaPage } from "../../../../host/media-client";
import { bytesToBase64 } from "../../../../host/base64";

export * from "../../../../../host/media/page/dom/features/voice/services/read-aloud/read-aloud-player";

let pagePlaying = false;
let publishedPlaying = false;
const holds = new Map<number, () => void>();
let nextPlayback = 0;
const endedCallbacks = new Map<number, () => void>();
const playingListeners = new Set<() => void>();
let listening = false;

let engineStream: { playback: AudioStreamPlayback; stop: () => void } | null = null;

let generation = 0;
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

const start = async (options: PlayOptions, g: number) => {
  const { media, release } = await acquireMediaPage();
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

const enginePlaysStreams = () => process.platform === "linux" && globalThis.stella?.host?.canPlayAudioStream?.() === true;

export function canStreamReadAloud(): boolean {
  if (enginePlaysStreams()) return true;
  const media = mediaPage();
  return Boolean(media) && (media!.caps?.mpegStream ?? true);
}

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
    release();
    if (engineStream !== stream) return;
    engineStream = null;
    publish();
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

async function playKept(kept: ReadableStream<Uint8Array>, options: PlayOptions, g: number): Promise<void> {
  const encoded = await collect(kept, g);
  if (encoded && owns(g)) await playOnPage(encoded, options, g);
}

export async function playReadAloudStream(response: Response, options: PlayOptions = {}): Promise<void> {
  if (!canStreamReadAloud()) {
    throw new Error("read-aloud streaming is not supported");
  }
  const body = response.body;
  if (!body) {
    throw new Error("read-aloud stream response has no body");
  }
  const g = claim();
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
