import { DictationIngressQueue } from "@stella/contracts/dictation-ingress";
import { translateNow } from "@/shared/i18n";
import { createDictationLevelMeter } from "@stella/contracts/dictation-waveform";
import { createSpeechTracker, estimateSpoken, type SpeechTracker, type SpokenEstimate } from "@stella/contracts/dictation-estimate";
import { HANDS_FREE_SPEECH_TUNING } from "@stella/contracts/dictation-hands-free";
import { uiState } from "@/platform/ui-state";
import {
  acquireSharedMicrophone,
  isMicrophoneEnabled,
  setSharedMicrophoneKeepWarm,
  type SharedMicrophoneLease,
} from "@/features/voice/services/shared-microphone";
import { DictationRefusedError, DictationStream } from "./dictation-stream";
import {
  DictationRequestError,
  transcribeDictation,
  type DictationRoute,
} from "./dictation-transcriber";
import {
  NativeCapture,
  nativeMicrophoneReady,
  nativeMicrophoneSupported,
  nativeMicrophoneUnavailable,
  warmNativeMicrophone,
} from "./native-microphone";
import { liveSpeechClock } from "./live-speech-clock";
import { LocalLiveWords } from "./local-live-words";
import { onDeviceDictationAvailable, OnDeviceDictationStream } from "./on-device-dictation";
import { PcmRecording } from "./pcm-recording";
import { installPageAudio } from "../../../host/page-audio";

installPageAudio();

type WorkletFrame = { pcm: Int16Array; rms: number };

const TARGET_SAMPLE_RATE = 16_000;
const PCM_WORKLET_NAME = "stella-dictation-pcm-capture";
const PCM_WORKLET_FILE = "dictation-pcm-worklet.js";
const DICTATION_SUPER_FAST_KEY = "stella-dictation-super-fast";
const MAX_DICTATION_DURATION_MS = 15 * 60 * 1000;

const PRE_ROLL_MS = 300;
const WARM_CONTEXT_IDLE_MS = 60_000;
const ARMED_PRE_ROLL_MS = 1_500;
const BROWSER_DRAIN_MS = 120;
const STREAM_FINAL_HEDGE_MS = 700;
const VOICE_TAIL_QUIET_MS = 60;
const VOICE_TAIL_MAX_MS = 250;
const VOICE_MIN_RMS = 0.004;
const VOICE_OVER_FLOOR = 3;
const LIVE_TIMEOUT_MS = 10_000;
// The browser pads a microphone that is still starting with zeros, but a quiet
// headset that gates its noise delivers nothing else.
const SILENT_LIVE_SAMPLES = 0.3 * TARGET_SAMPLE_RATE;
// macOS hands a process it denies the microphone nothing but zeros.
const NATIVE_SILENT_SAMPLES = 1.5 * TARGET_SAMPLE_RATE;

export const resolveDictationPcmWorkletUrl = (rendererHref: string): string =>
  new URL(PCM_WORKLET_FILE, rendererHref).href;

/** A speech model on this computer, asked for the words in one clip. */
export type LocalWords = (pcm: Int16Array) => Promise<string | null>;
type LocalSpeech = Pick<OnDeviceDictationStream, "open" | "send" | "peek" | "finish" | "cancel">;

export type DictationSessionState =
  | "idle"
  | "starting"
  | "listening"
  | "transcribing"
  | "error";

type CaptureHandle = {
  drain: () => Promise<void>;
  release: () => void;
};

const wait = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

const analyzePcm = (pcm: Int16Array): { rms: number; nonZero: boolean } => {
  let sum = 0;
  let nonZero = false;
  for (let i = 0; i < pcm.length; i += 1) {
    const sample = pcm[i]!;
    if (sample !== 0) nonZero = true;
    sum += sample * sample;
  }
  return {
    rms: pcm.length === 0 ? 0 : Math.sqrt(sum / pcm.length) / 0x8000,
    nonZero,
  };
};

const rmsOf = (pcm: Int16Array): number => analyzePcm(pcm).rms;

const NATIVE_ROOM_RMS = 0.02;
const TAIL_TEXT_SAMPLES = 4 * TARGET_SAMPLE_RATE;
// The live transcriber waits to hear about this much more before it writes the last word.
const CATCH_UP_MS = 960;
const CATCH_UP_MAX_AHEAD_MS = 6_000;
const CATCH_UP_ONSET_MS = 320;
const CATCH_UP_VOICE_MS = 100;
// What a renewed stream hears of the time before it, sent at once. The service refuses a burst over about 10 s.
const RENEW_TAIL_MAX_MS = 8_000;
const RENEW_AHEAD_MS = 9_000;
const RENEW_WAIT_MS = 20_000;

const retryable = (error: unknown): boolean =>
  !(error instanceof DictationRequestError) ||
  error.status >= 500 ||
  error.status === 408;

const transcribeRecording = async (
  wav: ArrayBuffer,
  signal: AbortSignal,
  recording?: string,
): Promise<string> => {
  try {
    return await transcribeDictation(wav, signal, recording);
  } catch (error) {
    if (signal.aborted || !retryable(error)) throw error;
    return await transcribeDictation(wav, signal, recording);
  }
};

const aboveRoomNoise = (rms: number): number =>
  Math.sqrt(Math.max(0, rms * rms - NATIVE_ROOM_RMS * NATIVE_ROOM_RMS));

type DictationCallbacks = {
  onNeedsKey?: () => void;
  onPartialTranscript?: (text: string) => void;
  onFinalTranscript?: (text: string) => void;
  onStateChange?: (state: DictationSessionState, error?: string) => void;
  /** The live transcript stopped while listening. Taking this means renewing the stream; the recording goes on. */
  onStreamLost?: () => void;
};

export function isDictationSuperFastEnabled(): boolean {
  return uiState.getItem(DICTATION_SUPER_FAST_KEY) === "true";
}

export function setDictationSuperFastPreference(enabled: boolean): void {
  uiState.setItem(DICTATION_SUPER_FAST_KEY, enabled ? "true" : "false");
}

class DictationWarmCapture {
  private micLease: SharedMicrophoneLease | null = null;
  private audioContext: AudioContext | null = null;
  private moduleReady: Promise<void> | null = null;
  private sourceNode: MediaStreamAudioSourceNode | null = null;
  private workletNode: AudioWorkletNode | null = null;
  private chunks: Int16Array[] = [];
  private totalSamples = 0;
  private startPromise: Promise<void> | null = null;
  private listener: ((frame: WorkletFrame) => void) | null = null;
  private pinned = false;
  private armedTimer: ReturnType<typeof setTimeout> | null = null;
  timings: Record<string, number> = {};
  private idleTimer: ReturnType<typeof setTimeout> | null = null;

  async start(): Promise<void> {
    if (this.startPromise) return this.startPromise;
    this.startPromise = this.startInner().finally(() => {
      this.startPromise = null;
    });
    return this.startPromise;
  }

  async pin(enabled: boolean): Promise<void> {
    this.pinned = enabled;
    if (enabled) {
      this.clearIdle();
      await this.start();
      if (!this.pinned) await this.stop();
    } else {
      await this.stop();
    }
  }

  warmForIntent(): void {
    if (this.listener || this.micLease) return;
    try {
      this.prepare();
    } catch {
      return;
    }
    this.scheduleIdleClose();
  }

  arm(): void {
    if (this.listener || this.pinned || this.armedTimer) return;
    this.clearIdle();
    this.armedTimer = setTimeout(() => this.disarm(), ARMED_PRE_ROLL_MS);
    void this.start().catch(() => undefined);
  }

  disarm(): void {
    if (!this.armedTimer) return;
    clearTimeout(this.armedTimer);
    this.armedTimer = null;
    void this.stop();
  }

  async attach(listener: (frame: WorkletFrame) => void): Promise<Int16Array[]> {
    this.clearIdle();
    if (this.armedTimer) clearTimeout(this.armedTimer);
    this.armedTimer = null;
    this.listener = listener;
    const preRoll = this.chunks;
    this.chunks = [];
    this.totalSamples = 0;
    try {
      await this.start();
    } catch (error) {
      this.detach(listener);
      throw error;
    }
    return preRoll;
  }

  detach(listener: (frame: WorkletFrame) => void): void {
    if (this.listener !== listener) return;
    this.listener = null;
    void this.stop();
  }

  async stop(): Promise<void> {
    const starting = this.startPromise;
    if (starting) await starting.catch(() => undefined);
    if (this.listener || this.pinned || this.armedTimer || this.startPromise) return;
    this.tearDownAudioPipeline();
    const lease = this.micLease;
    this.micLease = null;
    this.chunks = [];
    this.totalSamples = 0;
    lease?.release({ immediate: true });
    this.scheduleIdleClose();
  }

  private prepare(): { context: AudioContext; moduleReady: Promise<void> } {
    if (this.audioContext && this.moduleReady && this.audioContext.state !== "closed") {
      return { context: this.audioContext, moduleReady: this.moduleReady };
    }
    const t0 = performance.now();
    const context = new AudioContext({ latencyHint: "interactive" });
    this.timings.context = performance.now() - t0;
    const moduleReady = context.audioWorklet
      .addModule(resolveDictationPcmWorkletUrl(window.location.href))
      .then(
        () => {
          this.timings.worklet = performance.now() - t0;
        },
        (error: unknown) => {
          if (this.audioContext === context) this.closeContext();
          throw error;
        },
      );
    void moduleReady.catch(() => undefined);
    this.audioContext = context;
    this.moduleReady = moduleReady;
    return { context, moduleReady };
  }

  private closeContext(): void {
    const context = this.audioContext;
    this.audioContext = null;
    this.moduleReady = null;
    void context?.close().catch(() => undefined);
  }

  private scheduleIdleClose(): void {
    this.clearIdle();
    if (this.pinned || this.listener || this.micLease) return;
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      if (this.pinned || this.listener || this.micLease || this.startPromise) return;
      this.closeContext();
    }, WARM_CONTEXT_IDLE_MS);
  }

  private clearIdle(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = null;
  }

  private async startInner(): Promise<void> {
    if (this.audioContext && this.micLease) return;
    this.timings = {};
    const t0 = performance.now();
    const { context: ctx, moduleReady } = this.prepare();
    let acquiredLease: SharedMicrophoneLease | null = null;
    let aborted = false;
    const micPromise = acquireSharedMicrophone().then((value) => {
      this.timings.getUserMedia = performance.now() - t0;
      if (aborted) {
        value.release({ immediate: true });
        throw new Error(translateNow("features.dictation.errors.audioReleased"));
      }
      acquiredLease = value;
      return value;
    });
    let lease: SharedMicrophoneLease;
    try {
      [lease] = await Promise.all([
        micPromise,
        moduleReady,
        ctx.state === "suspended" ? ctx.resume() : Promise.resolve(),
      ]);
    } catch (error) {
      aborted = true;
      const pendingLease = acquiredLease as SharedMicrophoneLease | null;
      if (pendingLease) {
        pendingLease.release({ immediate: true });
        acquiredLease = null;
      }
      void micPromise.catch(() => undefined);
      if (this.audioContext === ctx) this.closeContext();
      throw error;
    }
    if (this.audioContext !== ctx || (!this.pinned && !this.listener && !this.armedTimer)) {
      lease.release({ immediate: true });
      if (this.audioContext === ctx && !this.pinned && !this.listener && !this.armedTimer) {
        this.scheduleIdleClose();
      }
      throw new Error(translateNow("features.dictation.errors.audioReleased"));
    }
    this.micLease = lease;

    const source = ctx.createMediaStreamSource(lease.stream);
    this.sourceNode = source;
    const worklet = new AudioWorkletNode(ctx, PCM_WORKLET_NAME, {
      numberOfInputs: 1,
      numberOfOutputs: 0,
      channelCount: 1,
      channelCountMode: "explicit",
      channelInterpretation: "speakers",
    });
    worklet.port.onmessage = (event: MessageEvent<WorkletFrame>) => {
      const frame = event.data;
      if (!frame?.pcm?.length) return;
      if (this.listener) this.listener(frame);
      else this.append(frame.pcm);
    };
    this.workletNode = worklet;
    source.connect(worklet);
  }

  private append(chunk: Int16Array): void {
    this.chunks.push(chunk);
    this.totalSamples += chunk.length;
    const keepMs = this.armedTimer ? ARMED_PRE_ROLL_MS : PRE_ROLL_MS;
    const maxSamples = Math.round((keepMs / 1000) * TARGET_SAMPLE_RATE);
    while (this.totalSamples > maxSamples && this.chunks.length > 0) {
      const first = this.chunks[0]!;
      if (this.totalSamples - first.length >= maxSamples) {
        this.chunks.shift();
        this.totalSamples -= first.length;
        continue;
      }
      const trim = this.totalSamples - maxSamples;
      this.chunks[0] = first.slice(trim);
      this.totalSamples -= trim;
      break;
    }
  }

  private tearDownAudioPipeline(): void {
    if (this.workletNode) {
      try {
        this.workletNode.port.onmessage = null;
        this.workletNode.port.close();
        this.workletNode.disconnect();
      } catch {}
      this.workletNode = null;
    }
    if (this.sourceNode) {
      try {
        this.sourceNode.disconnect();
      } catch {}
      this.sourceNode = null;
    }
  }
}

const warmCapture = new DictationWarmCapture();
let superFastEpoch = 0;

export async function setDictationSuperFastModeEnabled(
  enabled: boolean,
): Promise<void> {
  const epoch = ++superFastEpoch;
  setDictationSuperFastPreference(enabled);
  try {
    await setSharedMicrophoneKeepWarm(enabled);
  } catch (error) {
    if (epoch === superFastEpoch && enabled) {
      await warmCapture.pin(false).catch(() => undefined);
    }
    throw error;
  }
  if (epoch !== superFastEpoch) return;
  try {
    await warmCapture.pin(enabled);
  } catch (error) {
    if (epoch === superFastEpoch && enabled) {
      await setSharedMicrophoneKeepWarm(false).catch(() => undefined);
    }
    throw error;
  }
}

export async function ensureDictationSuperFastWarm(): Promise<void> {
  if (!isDictationSuperFastEnabled()) return;
  await setDictationSuperFastModeEnabled(true);
}

export function warmDictationAudio(intent: { microphone?: boolean } = {}): void {
  if (!intent.microphone) return;
  if (nativeMicrophoneReady()) warmNativeMicrophone();
  else if (nativeMicrophoneUnavailable() && isMicrophoneEnabled()) warmCapture.warmForIntent();
}

export function armBrowserMicrophone(): void {
  warmCapture.arm();
}

export function disarmBrowserMicrophone(): void {
  warmCapture.disarm();
}

export class DictationSession {
  /**
   * `liveWords`: words arrive while they are being said even from this computer's own model.
   * `words`: that model, when it isn't the one dictation itself uses.
   */
  constructor(private readonly options: { handsFree?: boolean; liveWords?: boolean; continuousLocal?: boolean; muse?: boolean; words?: LocalWords } = {}) {}

  private state: DictationSessionState = "idle";
  private capture: CaptureHandle | null = null;
  private live: Promise<void> = Promise.resolve();
  private markLive: () => void = () => undefined;
  private heard = false;
  private silentSamples = 0;
  private routed: Promise<void> = Promise.resolve();
  private unrouted: Int16Array[] | null = null;
  private needsKey = false;
  private callbacks: DictationCallbacks = {};
  private recording = new PcmRecording();
  private speech = createSpeechTracker();
  private endSpeech: Pick<SpeechTracker, "push" | "audioMs" | "speechMs" | "lastSpeechEndMs"> | null = null;
  private transcription: AbortController | null = null;
  private streaming = false;
  private onDevice: LocalSpeech | null = null;
  private localWords: LocalLiveWords | null = null;
  private onDeviceOpened: Promise<void> = Promise.resolve();
  private onDeviceFallback: Promise<boolean> = Promise.resolve(false);
  private stream: DictationStream | null = null;
  private streamOpened: Promise<void> = Promise.resolve();
  private streamFailure: Error | null = null;
  private ingress: DictationIngressQueue | null = null;
  private durationLimitTimer: ReturnType<typeof setTimeout> | null = null;
  private wakeVoiceTail: (() => void) | null = null;
  private cancelled = false;
  private stopRequested = false;
  private readonly meter = createDictationLevelMeter();
  private pressedAt = 0;
  private noiseFloor = 0;
  private lastVoiceAt = 0;
  private marks: Record<string, number> = {};
  private failedWav: ArrayBuffer | null = null;
  private recordingId = "";
  private failedRecordingId = "";
  private tailPeek: { speechEndMs: number; text: Promise<string | null> } | null = null;

  isActive(): boolean {
    return (
      this.state === "starting" ||
      this.state === "listening" ||
      this.state === "transcribing"
    );
  }

  async start(
    callbacks: DictationCallbacks,
    options: { route: Promise<DictationRoute>; captureId: string },
  ): Promise<void> {
    if (this.isActive()) return;
    this.pressedAt = performance.now();
    this.marks = {};
    this.callbacks = callbacks;
    this.failedWav = null;
    this.recordingId = crypto.randomUUID();
    this.cancelled = false;
    this.stopRequested = false;
    this.needsKey = false;
    this.heard = false;
    this.silentSamples = 0;
    this.noiseFloor = 0;
    this.lastVoiceAt = 0;
    this.streaming = false;
    this.recording = new PcmRecording();
    this.startTracking();
    this.unrouted = [];
    this.meter.reset();
    this.resetStream();
    this.resetOnDevice();
    this.live = new Promise((resolve) => {
      this.markLive = resolve;
    });
    this.setState("starting");
    this.routed = options.route
      .catch(() => "needs-key" as const)
      .then((route) => this.applyRoute(route));

    try {
      this.capture = await this.openCapture(options.captureId);
    } catch (err) {
      if (this.cancelled) {
        await this.cleanup();
        this.settleCancelled();
        return;
      }
      console.error("[dictation] failed to acquire microphone:", err);
      this.setState("error", (err as Error).message);
      await this.cleanup();
      throw err;
    }

    try {
      let liveTimer: ReturnType<typeof setTimeout> | null = null;
      try {
        await Promise.race([
          this.live,
          new Promise<void>((resolve) => {
            liveTimer = setTimeout(resolve, LIVE_TIMEOUT_MS);
          }),
        ]);
      } finally {
        if (liveTimer) clearTimeout(liveTimer);
      }
      if (this.cancelled || this.needsKey) {
        await this.cleanup();
        this.settleCancelled();
        return;
      }
      if (!this.heard && !this.stopRequested) {
        throw new Error(translateNow("features.dictation.errors.noSound"));
      }
      if (
        this.streamFailure &&
        (this.onDevice ||
          (this.streamFailure instanceof DictationRefusedError &&
            !(await this.onDeviceFallback)))
      ) {
        throw this.streamFailure;
      }
      this.limitDuration();
      this.setState("listening");
    } catch (err) {
      console.error("[dictation] failed to start dictation:", err);
      this.setState("error", (err as Error).message);
      await this.cleanup();
      throw err;
    }
    if (this.stopRequested) await this.stop();
  }

  async stop(): Promise<void> {
    if (this.state === "starting") {
      this.stopRequested = true;
      this.markLive();
      return;
    }
    if (this.state !== "listening") return;

    if (this.durationLimitTimer) {
      clearTimeout(this.durationLimitTimer);
      this.durationLimitTimer = null;
    }
    if (this.cancelled) {
      await this.cleanup();
      this.settleCancelled();
      return;
    }
    const controller = new AbortController();
    this.transcription = controller;
    this.setState("transcribing");
    await this.voiceTail();
    const capture = this.capture;
    this.capture = null;
    await capture?.drain();
    capture?.release();
    this.meter.reset();
    await this.routed;

    const recording = this.recording;
    this.recording = new PcmRecording();
    if (this.cancelled || this.needsKey || recording.sampleCount === 0) {
      this.stream?.cancel();
      this.resetStream();
      this.onDevice?.cancel();
      this.resetOnDevice();
      this.settleCancelled();
      return;
    }

    const speech = recording.hasSpeech();
    const wav = recording.toWav();
    try {
      const transcript = this.onDevice
        ? await this.finishOnDevice()
        : this.streaming
          ? await this.finishStreamed(wav, speech, controller.signal)
          : await transcribeDictation(wav, controller.signal, this.recordingId);
      if (this.cancelled || !transcript) {
        this.settleCancelled();
        return;
      }
      this.callbacks.onFinalTranscript?.(transcript);
      this.setState("idle");
    } catch (err) {
      if (this.cancelled) {
        this.settleCancelled();
        return;
      }
      console.error("[dictation] transcription failed:", err);
      if (speech) {
        this.failedWav = wav;
        this.failedRecordingId = this.recordingId;
      }
      this.setState("error", (err as Error).message);
    } finally {
      if (this.transcription === controller) this.transcription = null;
    }
  }

  async cancel(): Promise<void> {
    this.cancelled = true;
    this.wakeVoiceTail?.();
    this.stream?.cancel();
    this.onDevice?.cancel();
    if (this.state === "transcribing") {
      this.transcription?.abort();
      this.releaseCapture();
      this.setState("idle");
      this.callbacks = {};
      return;
    }
    if (this.state === "starting") {
      this.markLive();
      return;
    }
    if (this.state === "idle") {
      this.releaseCapture();
      return;
    }
    await this.stop();
  }

  handOff(callbacks: DictationCallbacks): void {
    this.callbacks = callbacks;
  }

  spoken(): SpokenEstimate {
    return estimateSpoken(this.speech, this.stream?.progress ?? null, this.ingress?.sentMs);
  }

  speechSoFar(): { audioMs: number; speechMs: number; lastSpeechEndMs: number } {
    const speech = this.endSpeech ?? this.speech;
    return {
      audioMs: speech.audioMs,
      speechMs: speech.speechMs(),
      lastSpeechEndMs: speech.lastSpeechEndMs(),
    };
  }

  /** Whether words arrive while the person is still speaking. */
  get streamsWords(): boolean {
    return this.streaming || (this.onDevice !== null && this.appleSpeech);
  }

  /** How far the words from this computer's own model reach, in recorded milliseconds. Null for every other route. */
  get wordsReachMs(): number | null {
    return this.localWords?.reachMs ?? null;
  }

  /** The words so far were acted on. */
  takeWords(): void {
    this.localWords?.take();
  }

  /**
   * Brings out the last words now instead of ~0.5 s from now, by handing the transcriber silence ahead of time. The
   * same amount of real silence is then left out, so the stream never runs ahead of the clock.
   */
  catchUp(): boolean {
    if (this.state !== "listening" || !this.streaming || !this.ingress || this.silenceAheadMs >= CATCH_UP_MAX_AHEAD_MS) return false;
    this.ingress.push(new Int16Array((CATCH_UP_MS * TARGET_SAMPLE_RATE) / 1000));
    this.silenceAheadMs += CATCH_UP_MS;
    this.caughtUpToMs = this.speechSoFar().lastSpeechEndMs;
    return true;
  }

  private silenceAheadMs = 0;
  private caughtUpToMs = -1;
  private heldBack: Int16Array[] = [];

  private sendToStream(pcm: Int16Array): void {
    const msOf = (samples: Int16Array) => (samples.length * 1000) / TARGET_SAMPLE_RATE;
    this.heldBack.push(pcm);
    if (this.silenceAheadMs > 0) {
      const { audioMs, lastSpeechEndMs } = this.speechSoFar();
      const quietMs = audioMs - lastSpeechEndMs;
      // Only silence the transcriber already has is left out: without it, the last word would never be written.
      const hasSilence = this.caughtUpToMs >= lastSpeechEndMs || quietMs > CATCH_UP_MS;
      if (hasSilence && quietMs > CATCH_UP_VOICE_MS) {
        // Hold the latest sound back in case it turns out to be the start of a word.
        let heldMs = this.heldBack.reduce((sum, chunk) => sum + msOf(chunk), 0);
        while (this.silenceAheadMs > 0 && heldMs - msOf(this.heldBack[0]!) >= CATCH_UP_ONSET_MS) {
          const ms = msOf(this.heldBack.shift()!);
          heldMs -= ms;
          this.silenceAheadMs -= ms;
        }
        if (this.silenceAheadMs > 0) return;
      }
    }
    for (const chunk of this.heldBack.splice(0)) this.ingress?.push(chunk);
  }

  async tailText(): Promise<string | null> {
    if (this.state !== "listening") return null;
    if (this.onDevice) {
      if (this.appleSpeech) return await this.onDevice.peek(new Int16Array(0));
      const speechEndMs = this.speechSoFar().lastSpeechEndMs;
      if (this.tailPeek?.speechEndMs !== speechEndMs) {
        this.tailPeek = { speechEndMs, text: this.onDevice.peek(this.recording.tail(TAIL_TEXT_SAMPLES)) };
      }
      return await this.tailPeek.text;
    }
    if (this.stream) return this.stream.partial;
    return null;
  }

  retranscriber(): (() => Promise<string>) | null {
    const wav = this.failedWav;
    const recordingId = this.failedRecordingId;
    if (!wav) return null;
    return async () => {
      return await transcribeRecording(wav, new AbortController().signal, recordingId || undefined);
    };
  }

  private settleCancelled(): void {
    this.setState("idle");
    if (this.needsKey && !this.cancelled) this.callbacks.onNeedsKey?.();
  }

  private async openCapture(captureId: string): Promise<CaptureHandle> {
    if (nativeMicrophoneSupported()) {
      let native: NativeCapture | null = null;
      native = await NativeCapture.open(captureId, {
        onAudio: (pcm) => {
          const { rms, nonZero } = analyzePcm(pcm);
          this.onFrame({ pcm, rms: aboveRoomNoise(rms) }, true, nonZero);
          if (native && !this.heard && this.silentSamples >= NATIVE_SILENT_SAMPLES) {
            native.discard();
            void this.onNativeFailed(translateNow("features.dictation.errors.onlySilence"));
          }
        },
        // Sound below one 16-bit step still proves the microphone works (a Windows array's
        // effects chain hands over little else for its first ~0.6 s).
        onSignal: () => {
          if (this.heard) return;
          this.heard = true;
          this.markLive();
        },
        onFailed: (message) => void this.onNativeFailed(message),
      });
      if (native) {
        const opened = native;
        return {
          drain: () => opened.drain(),
          release: () => opened.discard(),
        };
      }
    }
    return await this.openBrowserCapture();
  }

  private async openBrowserCapture(): Promise<CaptureHandle> {
    const listener = (frame: WorkletFrame) => this.onFrame(frame);
    const preRoll = await warmCapture.attach(listener);
    for (const pcm of preRoll) this.onFrame({ pcm, rms: rmsOf(pcm) });
    return {
      drain: () => wait(BROWSER_DRAIN_MS),
      release: () => warmCapture.detach(listener),
    };
  }

  private async onNativeFailed(message: string): Promise<void> {
    console.warn("[dictation] native microphone failed:", message);
    if (this.heard) {
      void this.stop();
      return;
    }
    if (this.state !== "starting" || this.cancelled) return;
    this.silentSamples = 0;
    try {
      const browser = await this.openBrowserCapture();
      if (this.state === "starting" || this.state === "listening") this.capture = browser;
      else browser.release();
    } catch (error) {
      console.error("[dictation] failed to acquire microphone:", error);
      this.markLive();
    }
  }

  private applyRoute(route: DictationRoute): void {
    const held = this.unrouted ?? [];
    this.unrouted = null;
    if (this.cancelled) return;
    if (route === "needs-key") {
      this.needsKey = true;
      this.markLive();
      if (this.state === "listening") void this.cleanup().then(() => this.settleCancelled());
      return;
    }
    if (route === "on-device") {
      this.openOnDevice();
    } else if (route === "streaming") {
      this.streaming = true;
      this.openStream();
      if (!this.options.muse) this.onDeviceFallback = onDeviceDictationAvailable().catch(() => false);
    }
    for (const pcm of held) this.forward(pcm);
  }

  private onFrame(frame: WorkletFrame, native = false, nonZero?: boolean): void {
    if (import.meta.env.DEV && this.marks.firstFrame === undefined) {
      this.marks.firstFrame = performance.now() - this.pressedAt;
      const marks = this.marks;
      setTimeout(() => {
        console.info(
          `[dictation] timing ${JSON.stringify({ ...warmCapture.timings, ...marks })}`,
        );
      }, 1500);
    }
    this.meter.pushRms(frame.rms, (frame.pcm.length * 1000) / TARGET_SAMPLE_RATE);
    this.trackVoice(frame.rms);
    this.record(frame.pcm);
    if (!this.heard) {
      this.silentSamples += frame.pcm.length;
      const hasSample =
        nonZero !== undefined
          ? nonZero
          : frame.rms > 0 || frame.pcm.some((sample) => sample !== 0);
      this.heard = (!native && this.silentSamples >= SILENT_LIVE_SAMPLES) || hasSample;
      if (this.heard) this.markLive();
    }
    if (this.recording.full && this.state === "listening") {
      console.warn("[dictation] hit max recording length, auto-stopping");
      void this.stop();
    }
  }

  private trackVoice(rms: number): void {
    this.noiseFloor =
      this.noiseFloor === 0 || rms < this.noiseFloor
        ? rms
        : this.noiseFloor * 0.995 + rms * 0.005;
    if (rms > Math.max(VOICE_MIN_RMS, this.noiseFloor * VOICE_OVER_FLOOR)) {
      this.lastVoiceAt = performance.now();
    }
  }

  private async voiceTail(): Promise<void> {
    const deadline = performance.now() + VOICE_TAIL_MAX_MS;
    while (!this.cancelled) {
      const now = performance.now();
      const untilDeadline = deadline - now;
      const untilQuiet = VOICE_TAIL_QUIET_MS - (now - this.lastVoiceAt);
      const waitMs = Math.min(untilDeadline, untilQuiet);
      if (waitMs <= 0) break;
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          if (this.wakeVoiceTail === wake) this.wakeVoiceTail = null;
          resolve();
        }, Math.ceil(waitMs));
        const wake = () => {
          clearTimeout(timer);
          if (this.wakeVoiceTail === wake) this.wakeVoiceTail = null;
          resolve();
        };
        this.wakeVoiceTail = wake;
      });
    }
  }

  private releaseCapture(): void {
    this.capture?.release();
    this.capture = null;
  }

  private resetStream(): void {
    this.silenceAheadMs = 0;
    this.caughtUpToMs = -1;
    this.heldBack = [];
    this.ingress?.close();
    this.ingress = null;
    this.stream = null;
    this.streamOpened = Promise.resolve();
    this.streamFailure = null;
  }

  private createStream(onDead?: () => void): DictationStream {
    const stream: DictationStream = new DictationStream(
      (error) => {
        onDead?.();
        if (this.stream !== stream) return;
        this.streamFailure = error;
        if (this.state === "listening" && !this.cancelled) {
          void this.failWhileListening(error);
        }
      },
      (text) => {
        if (this.stream === stream && !this.cancelled) this.callbacks.onPartialTranscript?.(text);
      },
    );
    return stream;
  }

  /** Its words come from a stream that can be renewed while the microphone stays on. */
  get renewable(): boolean {
    return this.state === "listening" && this.streaming && this.stream !== null && this.onDevice === null;
  }

  get streamLost(): boolean {
    return this.renewable && this.streamFailure !== null;
  }

  /** Sound already dealt with can be let go of while it listens. */
  get trimmable(): boolean {
    return this.renewable || (this.state === "listening" && this.localWords !== null);
  }

  /** Lets go of sound already dealt with, so a session can run far longer than one recording may. */
  trim(): void {
    this.recording = new PcmRecording();
    this.startTracking();
    if (this.localWords && this.onDevice) this.followWords(this.onDevice);
    this.caughtUpToMs = -1;
    this.limitDuration();
  }

  private startTracking(): void {
    this.speech = createSpeechTracker();
    this.endSpeech = (this.options.continuousLocal || this.options.muse) ? liveSpeechClock() : this.options.handsFree ? createSpeechTracker(HANDS_FREE_SPEECH_TUNING) : null;
    this.tailPeek = null;
  }

  /**
   * Starts the transcript over without a gap: the next stream is open before this one closes, and the microphone stays
   * on throughout. It changes over once `ready` allows it, hearing the last `tailMs()` again; `onSwap` runs at that
   * moment. False when it didn't happen.
   */
  async renew(ready: () => boolean, tailMs: () => number, onSwap: () => void): Promise<boolean> {
    if (!this.renewable) return false;
    const old = this.stream!;
    let dead = false;
    const next = this.createStream(() => {
      dead = true;
    });
    const recordingId = crypto.randomUUID();
    const current = () => this.state === "listening" && !this.cancelled && this.stream === old;
    try {
      await next.open(recordingId);
      const until = performance.now() + RENEW_WAIT_MS;
      while (current() && !dead && !ready() && performance.now() < until) await wait(40);
    } catch {
      dead = true;
    }
    if (dead || !current() || !ready()) {
      next.cancel();
      return false;
    }
    const tail = this.recording.tail(Math.round((Math.min(RENEW_TAIL_MAX_MS, tailMs()) / 1000) * TARGET_SAMPLE_RATE));
    this.resetStream();
    this.stream = next;
    this.ingress = new DictationIngressQueue((bytes) => next.send(bytes), Date.now, RENEW_AHEAD_MS);
    this.ingress.start();
    this.recordingId = recordingId;
    this.trim();
    this.recording.append(tail);
    this.speech.push(tail);
    this.endSpeech?.push(tail);
    this.ingress.push(tail);
    onSwap();
    old.cancel();
    return true;
  }

  private limitDuration(): void {
    if (this.durationLimitTimer) clearTimeout(this.durationLimitTimer);
    this.durationLimitTimer = setTimeout(() => {
      console.warn("[dictation] hit max segment duration, auto-stopping");
      void this.stop();
    }, MAX_DICTATION_DURATION_MS);
  }

  private openStream(): void {
    const stream = this.createStream();
    this.stream = stream;
    const ingress = new DictationIngressQueue((bytes) => stream.send(bytes));
    this.ingress = ingress;
    this.streamOpened = stream.open(this.recordingId).then(
      () => {
        this.marks.socket = performance.now() - this.pressedAt;
        if (this.stream !== stream || this.streamFailure) return;
        ingress.start();
      },
      (error: unknown) => {
        if (this.stream !== stream) return;
        const failure =
          error instanceof Error ? error : new Error(String(error));
        this.streamFailure = failure;
        if (this.state === "listening" && !this.cancelled) {
          void this.failWhileListening(failure);
        }
      },
    );
  }

  private async failWhileListening(error: Error): Promise<void> {
    if (this.callbacks.onStreamLost && this.renewable) {
      console.warn("[dictation] live transcript stopped; opening another:", error.message);
      this.callbacks.onStreamLost();
      return;
    }
    const recordingIsEnough =
      !this.onDevice &&
      (!(error instanceof DictationRefusedError) || (await this.onDeviceFallback));
    if (recordingIsEnough) {
      console.warn("[dictation] relay failed; the recording will be transcribed instead:", error.message);
      return;
    }
    console.error("[dictation] relay failed while recording:", error);
    if (this.recording.hasSpeech()) {
      this.failedWav = this.recording.toWav();
      this.failedRecordingId = this.recordingId;
    }
    await this.cleanup();
    this.setState("error", error.message);
  }

  private record(pcm: Int16Array): void {
    this.recording.append(pcm);
    this.speech.push(pcm);
    this.endSpeech?.push(pcm);
    if (this.unrouted) this.unrouted.push(pcm);
    else this.forward(pcm);
  }

  private nextApplePreview = 0;

  private forward(pcm: Int16Array): void {
    if (this.onDevice) {
      const stream = this.onDevice;
      // Live Phonon transcribes the growing clip via peek. Don't also submit a
      // second, ever-growing dictation for a final result it will never need.
      if (!this.options.continuousLocal) stream.send(pcm);
      this.localWords?.heard();
      // Apple Speech keeps a cumulative hypothesis. Other local engines' peek
      // would run another transcription of just the tail, not a live result.
      if (this.appleSpeech && this.state === "listening" && performance.now() >= this.nextApplePreview) {
        this.nextApplePreview = Infinity;
        void stream.peek(new Int16Array(0)).then((text) => {
          this.nextApplePreview = performance.now() + 200;
          if (text !== null && this.onDevice === stream && this.state === "listening" && !this.cancelled) {
            this.callbacks.onPartialTranscript?.(text.trim());
          }
        });
      }
    } else if (this.streaming) this.sendToStream(pcm);
  }

  private resetOnDevice(): void {
    this.localWords?.close();
    this.localWords = null;
    this.onDevice = null;
    this.onDeviceOpened = Promise.resolve();
    this.onDeviceFallback = Promise.resolve(false);
  }

  private get appleSpeech(): boolean {
    return window.desktop?.platform === "darwin" && !this.options.words;
  }

  private openOnDevice(): void {
    const { words } = this.options;
    const stream: LocalSpeech = words
      ? {
          open: () => Promise.resolve(),
          send: () => undefined,
          peek: words,
          finish: async () => ({ text: (await words(this.recording.tail(this.recording.sampleCount))) ?? "", words: [] }),
          cancel: () => undefined,
        }
      : new OnDeviceDictationStream();
    this.onDevice = stream;
    this.followWords(stream);
    this.streaming = true;
    this.onDeviceOpened = stream.open().catch((error: unknown) => {
      if (this.onDevice !== stream) return;
      const failure = error instanceof Error ? error : new Error(String(error));
      this.streamFailure = failure;
      if (this.state === "listening" && !this.cancelled) void this.failWhileListening(failure);
    });
  }

  private followWords(stream: LocalSpeech): void {
    this.localWords?.close();
    if (this.options.liveWords && !this.appleSpeech) {
      this.localWords = new LocalLiveWords(
        {
          tailMs: this.options.continuousLocal ? 240 : undefined,
          sampleCount: () => this.recording.sampleCount,
          audio: (from) => this.recording.tail(this.recording.sampleCount - from),
          speech: () => this.speechSoFar(),
          transcribe: (pcm) => stream.peek(pcm),
        },
        (text) => {
          if (this.onDevice === stream && this.state === "listening" && !this.cancelled) this.callbacks.onPartialTranscript?.(text);
        },
      );
    }
  }

  private async finishOnDevice(): Promise<string> {
    const stream = this.onDevice;
    try {
      await this.onDeviceOpened;
      if (this.streamFailure) throw this.streamFailure;
      if (!stream) throw new Error(translateNow("features.dictation.errors.streamUnavailable"));
      return (await stream.finish()).text;
    } finally {
      if (this.onDevice === stream) this.resetOnDevice();
    }
  }

  private async finishStreamed(
    wav: ArrayBuffer,
    speech: boolean,
    signal: AbortSignal,
  ): Promise<string> {
    // A Muse-only session renews its socket on loss. Never race a local or
    // batch transcription against the last words of a long recording.
    if (this.options.muse) return this.finishStream();
    const stream = this.stream;
    const recordingId = this.recordingId;
    const batch = new AbortController();
    const abortBatch = () => batch.abort();
    signal.addEventListener("abort", abortBatch, { once: true });
    let transcribing: Promise<string> | null = null;
    const transcribe = () =>
      (transcribing ??= transcribeRecording(wav, batch.signal, recordingId));
    let hedged: (text: string) => void = () => undefined;
    const hedge = new Promise<string>((resolve) => {
      hedged = resolve;
    });
    const hedgeTimer = speech
      ? setTimeout(() => {
          transcribe().then(hedged, () => undefined);
        }, STREAM_FINAL_HEDGE_MS)
      : null;
    try {
      const first = await Promise.race([
        this.finishStream().then(
          (text) => ({ text, failure: null as unknown }),
          (failure: unknown) => ({ text: "", failure: failure ?? new Error(translateNow("features.dictation.errors.failed")) }),
        ),
        hedge.then((text) => ({ text, failure: null as unknown, batch: true })),
      ]);
      if (signal.aborted) return "";
      if ("batch" in first) {
        stream?.cancel();
        return first.text;
      }
      if (first.failure === null && (first.text || !speech)) return first.text;
      console.warn(
        "[dictation] stream ended without a final; transcribing the recording:",
        first.failure instanceof Error ? first.failure.message : "empty final",
      );
      try {
        return await transcribe();
      } catch (error) {
        if (signal.aborted) return "";
        const partial = stream?.partial ?? "";
        if (!partial) throw error;
        console.error("[dictation] transcribing the recording failed; keeping the live transcript:", error);
        return partial;
      }
    } finally {
      if (hedgeTimer) clearTimeout(hedgeTimer);
      signal.removeEventListener("abort", abortBatch);
      batch.abort();
    }
  }

  private async finishStream(): Promise<string> {
    const stream = this.stream;
    try {
      await this.streamOpened;
      if (this.streamFailure) throw this.streamFailure;
      if (!stream) throw new Error(translateNow("features.dictation.errors.streamUnavailable"));
      await this.ingress?.flushed();
      if (this.streamFailure) throw this.streamFailure;
      return await stream.finish();
    } finally {
      if (this.stream === stream) this.resetStream();
    }
  }

  private async cleanup(): Promise<void> {
    this.stream?.cancel();
    this.resetStream();
    this.onDevice?.cancel();
    this.resetOnDevice();
    this.releaseCapture();
    if (this.durationLimitTimer) {
      clearTimeout(this.durationLimitTimer);
      this.durationLimitTimer = null;
    }
    this.meter.reset();
    this.recording = new PcmRecording();
    this.unrouted = null;
  }

  readLevel(): number {
    return this.meter.takeLevel();
  }

  private setState(state: DictationSessionState, error?: string): void {
    this.state = state;
    this.callbacks.onStateChange?.(state, error);
  }
}
