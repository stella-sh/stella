let context: AudioContext | null = null;
let currentSource: AudioBufferSourceNode | null = null;
let currentStream: StreamPlayback | null = null;
let playbackEpoch = 0;
let publishedPlaying = false;
const playingListeners = new Set<() => void>();

const publishPlaying = () => {
  const playing = currentSource !== null || currentStream !== null;
  if (playing === publishedPlaying) return;
  publishedPlaying = playing;
  for (const listener of playingListeners) listener();
};

const getContext = (): AudioContext => {
  if (context && context.state !== "closed") return context;
  context = new AudioContext();
  return context;
};

const stopWebAudio = () => {
  if (!currentSource) return;
  try {
    currentSource.onended = null;
    currentSource.stop();
  } catch {}
  try {
    currentSource.disconnect();
  } catch {}
  currentSource = null;
  publishPlaying();
};

const stopStream = () => {
  const stream = currentStream;
  currentStream = null;
  publishPlaying();
  if (stream) {
    try {
      stream.teardown();
    } catch {}
  }
};

const stopCurrent = () => {
  stopWebAudio();
  stopStream();
};

export type PlayOptions = {
  onEnded?: () => void;
};

export async function playReadAloud(
  encoded: ArrayBuffer,
  options: PlayOptions = {},
): Promise<void> {
  const epoch = ++playbackEpoch;
  stopCurrent();

  const ctx = getContext();
  if (ctx.state === "suspended") {
    await ctx.resume().catch(() => undefined);
    if (epoch !== playbackEpoch) return;
  }

  // decodeAudioData detaches its input buffer, so it decodes a copy.
  const decoded = await ctx.decodeAudioData(encoded.slice(0));
  if (epoch !== playbackEpoch) return;

  stopCurrent();

  const source = ctx.createBufferSource();
  source.buffer = decoded;
  source.connect(ctx.destination);

  const thisSource = source;
  source.onended = () => {
    if (currentSource === thisSource) {
      currentSource = null;
      publishPlaying();
    }
    if (epoch === playbackEpoch) options.onEnded?.();
  };

  currentSource = source;
  publishPlaying();
  source.start();
}

const STREAM_MIME = "audio/mpeg";
const KEEP_BEHIND_SECONDS = 3;

type StreamPlayback = { teardown: () => void };

export function canStreamReadAloud(): boolean {
  return (
    typeof MediaSource !== "undefined" &&
    typeof MediaSource.isTypeSupported === "function" &&
    MediaSource.isTypeSupported(STREAM_MIME)
  );
}

export async function playReadAloudStream(
  response: Response,
  options: PlayOptions = {},
): Promise<void> {
  if (!canStreamReadAloud()) {
    throw new Error("read-aloud streaming is not supported");
  }
  const body = response.body;
  if (!body) {
    throw new Error("read-aloud stream response has no body");
  }

  const epoch = ++playbackEpoch;
  stopCurrent();

  const audio = new Audio();
  audio.autoplay = false;
  audio.preload = "auto";
  const mediaSource = new MediaSource();
  const objectUrl = URL.createObjectURL(mediaSource);
  audio.src = objectUrl;

  const reader = body.getReader();
  const queue: Uint8Array[] = [];
  let sourceBuffer: SourceBuffer | null = null;
  let torn = false;
  let started = false;
  let readerDone = false;
  let endOfStreamSignaled = false;
  let waitingForPlayback = false;

  let onTorn: (() => void) | null = null;

  const teardown = () => {
    if (torn) return;
    torn = true;
    onTorn?.();
    onTorn = null;
    try {
      void reader.cancel().catch(() => undefined);
    } catch {}
    try {
      audio.pause();
    } catch {}
    try {
      if (sourceBuffer && mediaSource.readyState === "open") {
        sourceBuffer.abort();
      }
    } catch {}
    try {
      audio.removeAttribute("src");
      audio.load();
    } catch {}
    try {
      URL.revokeObjectURL(objectUrl);
    } catch {}
  };

  const playback: StreamPlayback = { teardown };
  currentStream = playback;
  publishPlaying();

  return await new Promise<void>((resolve, reject) => {
    const detach = () => {
      if (currentStream !== playback) return;
      currentStream = null;
      publishPlaying();
    };

    const finishStart = () => {
      if (!started) {
        started = true;
        resolve();
      }
    };
    onTorn = finishStart;

    const fail = (error: unknown) => {
      const wasStarted = started;
      detach();
      teardown();
      if (wasStarted) {
        options.onEnded?.();
      } else {
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    };

    const playedRange = (slack: number): [number, number] | null => {
      if (!sourceBuffer || sourceBuffer.buffered.length === 0) return null;
      const start = sourceBuffer.buffered.start(0);
      const end = audio.currentTime - KEEP_BEHIND_SECONDS;
      return end > start + slack ? [start, end] : null;
    };

    const removePlayed = (slack: number): boolean => {
      const range = playedRange(slack);
      if (!range || !sourceBuffer) return false;
      try {
        sourceBuffer.remove(range[0], range[1]);
        return true;
      } catch {
        return false;
      }
    };

    const pump = () => {
      if (torn || !sourceBuffer || sourceBuffer.updating) return;
      if (removePlayed(0.5)) return;

      const chunk = queue.shift();
      if (chunk) {
        try {
          sourceBuffer.appendBuffer(chunk as BufferSource);
        } catch (error) {
          if ((error as DOMException)?.name === "QuotaExceededError") {
            queue.unshift(chunk);
            if (!removePlayed(0)) waitingForPlayback = true;
            return;
          }
          fail(error);
        }
        return;
      }

      if (readerDone && !endOfStreamSignaled) {
        endOfStreamSignaled = true;
        try {
          if (mediaSource.readyState === "open") mediaSource.endOfStream();
        } catch {}
      }
    };

    const readLoop = async () => {
      try {
        while (!torn) {
          const { done, value } = await reader.read();
          if (torn) return;
          if (done) {
            readerDone = true;
            pump();
            return;
          }
          if (value && value.length > 0) {
            queue.push(value);
            pump();
          }
        }
      } catch (error) {
        if (!torn) fail(error);
      }
    };

    audio.onended = () => {
      detach();
      teardown();
      if (epoch === playbackEpoch) options.onEnded?.();
    };
    audio.onerror = () => fail(new Error("read-aloud audio element error"));
    audio.ontimeupdate = () => {
      if (!waitingForPlayback) return;
      waitingForPlayback = false;
      pump();
    };

    mediaSource.addEventListener(
      "sourceopen",
      () => {
        if (torn || epoch !== playbackEpoch) return;
        try {
          sourceBuffer = mediaSource.addSourceBuffer(STREAM_MIME);
        } catch (error) {
          fail(error);
          return;
        }
        sourceBuffer.addEventListener("updateend", () => {
          if (torn || epoch !== playbackEpoch) return;
          if (!started && sourceBuffer && sourceBuffer.buffered.length > 0) {
            void audio
              .play()
              .then(finishStart)
              .catch(() => finishStart());
          }
          pump();
        });
        void readLoop();
      },
      { once: true },
    );
  });
}

export function stopReadAloud(): void {
  playbackEpoch += 1;
  stopCurrent();
}

export function isReadAloudPlaying(): boolean {
  return publishedPlaying;
}

export function subscribeReadAloudPlaying(listener: () => void): () => void {
  playingListeners.add(listener);
  return () => playingListeners.delete(listener);
}
