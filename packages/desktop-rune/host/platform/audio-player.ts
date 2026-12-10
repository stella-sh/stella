import { audioDevices as macAudioDevices, type AudioDevice } from "./macos-media";
import { playAudioFile as playOnMac, type PlaybackEnd } from "./macos-audio-player";
import { engine, onEngine } from "./engine";
import { audioHooks } from "../kernel/platform-vault";
import { hostRunsInEngine } from "@stella/node-shared/shared/engine-native";

export type { PlaybackEnd };

export type AudioPlayback = {
  readonly elapsedSeconds: number;
  readonly finished: Promise<PlaybackEnd>;
  readonly playing: Promise<boolean>;
  /** Why it failed, once `finished` is "failed" and the player said. */
  readonly failure?: string | null;
  setVolume(volume: number): void;
  setOutput(deviceId: string | null): void;
  pause(): void;
  resume(): void;
  stop(): void;
};

let nextId = 0;
const engineEnds = new Map<string, (end: PlaybackEnd, failure?: string) => void>();
let listening = false;

function listen() {
  if (listening) return;
  listening = true;
  onEngine("audio", (event) => {
    const settle = engineEnds.get(event.id);
    if (!settle) return;
    if (event.kind === "ended") return settle("ended");
    const failure = event.message ?? "playback failed";
    console.error(`[audio] ${failure}`);
    settle("failed", failure);
  });
}

class EnginePlayback implements AudioPlayback {
  readonly id = `audio-${process.pid}-${++nextId}`;
  readonly finished: Promise<PlaybackEnd>;
  readonly playing: Promise<boolean>;
  private settle: ((end: PlaybackEnd, failure?: string) => void) | null = null;
  failure: string | null = null;
  private endedAs: PlaybackEnd | null = null;
  private playedMs = 0;
  private resumedAt = 0;
  private paused = false;

  constructor(
    protected readonly api: NonNullable<ReturnType<typeof engine>>,
    source: { path: string } | { stream: true; format?: string },
    options: { volume: number; deviceId: string | null },
  ) {
    this.finished = new Promise((resolve) => {
      this.settle = (end, failure) => {
        if (!this.settle) return;
        this.settle = null;
        this.endedAs = end;
        if (end === "failed") this.failure = failure ?? "playback failed";
        engineEnds.delete(this.id);
        if (this.resumedAt) this.playedMs += performance.now() - this.resumedAt;
        this.resumedAt = 0;
        resolve(end);
      };
    });
    engineEnds.set(this.id, (end, failure) => this.settle?.(end, failure));
    this.playing = api.audio.play({ id: this.id, ...source, volume: options.volume, device: options.deviceId }).then(
      () => {
        // The reply and the end can reach a busy host together: the end's event is handled first (this
        // callback waits for a microtask), and a short sound that played through is still a started one.
        if (!this.settle) return this.endedAs === "ended";
        if (!this.paused) this.resumedAt = performance.now();
        return true;
      },
      (error: Error) => {
        console.error(`[audio] ${error.message}`);
        this.settle?.("failed", error.message);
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
  write(bytes: Uint8Array): Promise<boolean>;
  end(): void;
};

class EngineStreamPlayback extends EnginePlayback implements AudioStreamPlayback {
  private feeding: Promise<boolean> = Promise.resolve(true);

  write(bytes: Uint8Array): Promise<boolean> {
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

export function canPlayAudioStream(): boolean {
  return process.platform !== "darwin" && engineStreams() && engine() !== null;
}

export function playAudioStream(options: { volume: number; deviceId: string | null; format?: string }): AudioStreamPlayback | null {
  if (!canPlayAudioStream()) return null;
  const api = engine()!;
  listen();
  const playback = new EngineStreamPlayback(api, { stream: true, format: options.format }, { volume: muted ? 0 : options.volume, deviceId: options.deviceId });
  if (muted) playback.setVolume = () => {};
  return playback;
}

const muted = process.env.STELLA_RUNE_MUTE_AUDIO === "1";

export function playAudioFile(file: string, options: { volume: number; deviceId: string | null }): AudioPlayback | null {
  const volume = muted ? 0 : options.volume;
  const playback = process.platform === "darwin" && !hostRunsInEngine() ? playOnMac(file, { volume, deviceUid: options.deviceId }) : startOnEngine(file, { ...options, volume });
  if (playback && muted) playback.setVolume = () => {};
  return playback;
}

function startOnEngine(file: string, options: { volume: number; deviceId: string | null }): AudioPlayback | null {
  const api = engine();
  if (!api) return null;
  listen();
  return new EnginePlayback(api, { path: file }, options);
}

export async function audioDevices(): Promise<AudioDevice[]> {
  if (process.platform === "darwin" && !hostRunsInEngine()) return macAudioDevices();
  return (await engine()?.audio.devices().catch(() => null)) ?? [];
}

export function registerAudioHooks(): void {
  audioHooks.audioDevices = audioDevices;
  audioHooks.playAudioFile = playAudioFile;
}
