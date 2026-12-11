// Audio file playback for the host's HTMLMediaElement: AVPlayer on macOS
// (macos-audio-player.ts), the engine's player elsewhere (engine/src/audio.rs). On Linux and
// Windows the engine also plays a stream as its bytes arrive (`playAudioStream`).

import { audioDevices as macAudioDevices, type AudioDevice } from "./macos-media";
import { playAudioFile as playOnMac, type PlaybackEnd } from "./macos-audio-player";
import { engine, onEngine } from "./engine";
import { audioHooks } from "../kernel/platform-vault";

export type { PlaybackEnd };

export type AudioPlayback = {
  readonly elapsedSeconds: number;
  readonly finished: Promise<PlaybackEnd>;
  readonly playing: Promise<boolean>;
  setVolume(volume: number): void;
  setOutput(deviceId: string | null): void;
  pause(): void;
  resume(): void;
  stop(): void;
};

let nextId = 0;
const engineEnds = new Map<string, (end: PlaybackEnd) => void>();
let listening = false;

function listen() {
  if (listening) return;
  listening = true;
  onEngine("audio", (event) => {
    const settle = engineEnds.get(event.id);
    if (!settle) return;
    if (event.kind === "error") console.warn(`[audio] ${event.message ?? "playback failed"}`);
    settle(event.kind === "ended" ? "ended" : "failed");
  });
}

class EnginePlayback implements AudioPlayback {
  readonly id = `audio-${process.pid}-${++nextId}`;
  readonly finished: Promise<PlaybackEnd>;
  readonly playing: Promise<boolean>;
  private settle: ((end: PlaybackEnd) => void) | null = null;
  private playedMs = 0;
  private resumedAt = 0;
  private paused = false;

  constructor(
    protected readonly api: NonNullable<ReturnType<typeof engine>>,
    source: { path: string } | { stream: true; format?: string },
    options: { volume: number; deviceId: string | null },
  ) {
    this.finished = new Promise((resolve) => {
      this.settle = (end) => {
        if (!this.settle) return;
        this.settle = null;
        engineEnds.delete(this.id);
        if (this.resumedAt) this.playedMs += performance.now() - this.resumedAt;
        this.resumedAt = 0;
        resolve(end);
      };
    });
    engineEnds.set(this.id, (end) => this.settle?.(end));
    this.playing = api.audio.play({ id: this.id, ...source, volume: options.volume, device: options.deviceId }).then(
      () => {
        if (!this.settle) return false;
        if (!this.paused) this.resumedAt = performance.now();
        return true;
      },
      (error: Error) => {
        console.warn(`[audio] ${error.message}`);
        this.settle?.("failed");
        return false;
      },
    );
  }

  get elapsedSeconds() {
    return (this.playedMs + (this.resumedAt ? performance.now() - this.resumedAt : 0)) / 1000;
  }

  private control(op: string, value?: unknown) {
    void this.api.audio.control({ id: this.id, op, value }).catch(() => {});
  }

  setVolume(volume: number) { this.control("volume", Math.max(0, Math.min(1, volume))); }
  setOutput(deviceId: string | null) { this.control("output", deviceId); }

  pause() {
    if (this.paused || !this.settle) return;
    this.paused = true;
    if (this.resumedAt) this.playedMs += performance.now() - this.resumedAt;
    this.resumedAt = 0;
    this.control("pause");
  }

  resume() {
    if (!this.paused || !this.settle) return;
    this.paused = false;
    this.resumedAt = performance.now();
    this.control("resume");
  }

  stop() {
    if (!this.settle) return;
    this.control("stop");
    this.settle("stopped");
  }
}

export type AudioStreamPlayback = AudioPlayback & {
  /** Hands the next bytes over, in order; false once the playback is gone. */
  write(bytes: Uint8Array): Promise<boolean>;
  /** No more bytes come: it ends after what it has. */
  end(): void;
};

class EngineStreamPlayback extends EnginePlayback implements AudioStreamPlayback {
  private feeding: Promise<boolean> = Promise.resolve(true);

  write(bytes: Uint8Array): Promise<boolean> {
    // The engine takes commands in order, so each write only waits for the one before to settle its blob.
    const blob = this.api.blob(bytes);
    const fed = this.api.audio.feed({ id: this.id, blob }).then(
      () => true,
      () => false,
    );
    void fed.finally(() => this.api.freeBlob(blob));
    this.feeding = this.feeding.then((ok) => fed.then((now) => ok && now));
    return this.feeding;
  }

  end() {
    void this.api.audio.feed({ id: this.id, end: true }).catch(() => {});
  }
}

const engineStreams = () => (process.env.STELLA_RUNE_ENGINE_FEATURES ?? "").split(/[\s,]+/).includes("audio-stream");

/** Whether `playAudioStream` can play here: Linux and Windows engines with the `audio-stream` feature. */
export function canPlayAudioStream(): boolean {
  return process.platform !== "darwin" && engineStreams() && engine() !== null;
}

/** Plays bytes as they arrive (`format` names the container, e.g. "mp3"); null when this engine can't. */
export function playAudioStream(options: { volume: number; deviceId: string | null; format?: string }): AudioStreamPlayback | null {
  if (!canPlayAudioStream()) return null;
  const api = engine()!;
  listen();
  const playback = new EngineStreamPlayback(api, { stream: true, format: options.format }, { volume: muted ? 0 : options.volume, deviceId: options.deviceId });
  if (muted) playback.setVolume = () => {};
  return playback;
}

/** Test copies (STELLA_RUNE_MUTE_AUDIO=1, set by scripts/session.ts) play every sound at volume 0. */
const muted = process.env.STELLA_RUNE_MUTE_AUDIO === "1";

/** Starts `file` on the output `deviceId` (null: the system default); null when nothing can play. */
export function playAudioFile(file: string, options: { volume: number; deviceId: string | null }): AudioPlayback | null {
  const volume = muted ? 0 : options.volume;
  const playback = process.platform === "darwin" ? playOnMac(file, { volume, deviceUid: options.deviceId }) : startOnEngine(file, { ...options, volume });
  if (playback && muted) playback.setVolume = () => {};
  return playback;
}

function startOnEngine(file: string, options: { volume: number; deviceId: string | null }): AudioPlayback | null {
  const api = engine();
  if (!api) return null;
  listen();
  return new EnginePlayback(api, { path: file }, options);
}

/** Audio inputs and outputs as `MediaDeviceInfo`s, with `default` entries. */
export async function audioDevices(): Promise<AudioDevice[]> {
  if (process.platform === "darwin") return macAudioDevices();
  return (await engine()?.audio.devices().catch(() => null)) ?? [];
}

/** Wires this reloadable generation's audio implementation into Kernel's `host/dom/` hooks. */
export function registerAudioHooks(): void {
  audioHooks.audioDevices = audioDevices;
  audioHooks.playAudioFile = playAudioFile;
}
