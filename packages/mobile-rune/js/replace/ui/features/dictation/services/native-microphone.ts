// The phone's dictation microphone: the app's own capture (AVAudioEngine in ios/StellaRune/Mic.swift,
// AudioRecord in android/…/Mic.kt) behind desktop-ui's NativeCapture, so dictation-session records the same 16 kHz mono s16le
// frames it gets from the desktop's helper, and never reaches for the browser pipeline
// (AudioContext and worklets don't exist in JavaScriptCore).

import { openExternalUrl } from "@/platform/desktop/open-external";
import { recordingEnded, recordingStarted } from "../../../../../audio-host";
import { onPhoneEvent, phonePost, phoneRequest, PhoneRequestError } from "../../../../../../ui/native/app";

const DRAIN_TIMEOUT_MS = 500;

type NativeCaptureHandlers = {
  onAudio: (pcm: Int16Array) => void;
  onFailed: (message: string) => void;
};

type MicEvent = { gen: number; kind: "live" | "audio" | "ended" | "failed"; pcm?: string; message?: string };

let generation = 0;
const captures = new Map<number, NativeCapture>();
let subscribed = false;

const fromBase64 = (Uint8Array as unknown as { fromBase64?: (b64: string) => Uint8Array }).fromBase64;

const pcmOf = (b64: string): Int16Array => {
  if (typeof fromBase64 === "function") {
    const bytes = fromBase64(b64);
    return new Int16Array(bytes.buffer, bytes.byteOffset, bytes.byteLength >> 1);
  }
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
  return new Int16Array(bytes.buffer, 0, bytes.byteLength >> 1);
};

const subscribe = () => {
  if (subscribed) return;
  subscribed = true;
  onPhoneEvent<MicEvent>("mic", (e) => {
    // Even a discarded capture stays silent through the microphone's final buffer.
    if (e.kind === "ended" || e.kind === "failed") recordingEnded(e.gen);
    captures.get(e.gen)?.handle(e);
  });
};

/**
 * Whether a capture holds the app's microphone now: dictation's, or a Stella View's recording (`stella.record`,
 * web/views/view-media.ts), which share it one at a time. A view doesn't start over dictation; dictation, which
 * the person pressed for, takes the microphone from a view (its recording ends with what it had).
 */
export const nativeMicrophoneBusy = (): boolean => captures.size > 0;

/** Both apps answer `mic.*`. */
export const nativeMicrophoneSupported = (): boolean => __native.env.platform === "ios" || __native.env.platform === "android";

/** The app's microphone is always the one dictation uses, so nothing warms a browser pipeline. */
export const nativeMicrophoneReady = (): boolean => true;

/** The phone's microphone is the app's own (Mic.swift / Mic.kt): it is never missing the way a desktop's native capture can be. */
export const nativeMicrophoneUnavailable = (): boolean => false;

/** Nothing to warm ahead of a press: the app opens its audio session when a capture starts. */
export const warmNativeMicrophone = (): void => {};

export const reportDictationReady = async (_ready: boolean): Promise<void> => {};

/**
 * The app keeps the microphone prepared while it's in front (Mic.swift, as packages/mobile's
 * prewarmed recorder); a finger landing on the mic makes sure it is, so the tap only starts it.
 */
export const armNativeMicrophone = (_captureId: string): void => {
  if (nativeMicrophoneSupported()) phonePost({ cmd: "mic.prewarm" });
};

/** The app's page in Settings, where a refused microphone is turned back on (`app-settings:` on both phones). */
export const openMicrophoneSettings = (): (() => void) | null => () => void openExternalUrl("app-settings:");

export const discardNativeCapture = (_captureId: string): void => {};

export class NativeCapture {
  private settleDrain: (() => void) | null = null;
  private over = false;
  /** A newer capture started while this one ran: the app ended this one for it. */
  private takenOver = false;

  private constructor(
    private readonly gen: number,
    private readonly handlers: NativeCaptureHandlers,
  ) {}

  /** Starts the app's microphone; throws with the reason (no permission, no input) when it can't, which the composer shows. */
  static async open(_captureId: string, handlers: NativeCaptureHandlers): Promise<NativeCapture | null> {
    subscribe();
    const gen = (generation += 1);
    // The app runs one capture: starting this one ends any other (Mic.swift / Mic.kt `start`).
    for (const other of captures.values()) other.takenOver = true;
    const capture = new NativeCapture(gen, handlers);
    captures.set(gen, capture);
    try {
      const started = phoneRequest("mic.start", { gen });
      recordingStarted(gen);
      await started;
    } catch (error) {
      recordingEnded(gen);
      captures.delete(gen);
      if (error instanceof PhoneRequestError && error.code === "superseded") return null;
      throw error instanceof Error ? error : new Error(String(error));
    }
    if (capture.over) return null;
    return capture;
  }

  handle(e: MicEvent): void {
    if (this.over) return;
    if (e.kind === "audio" && e.pcm) {
      this.handlers.onAudio(pcmOf(e.pcm));
      return;
    }
    if (e.kind === "live") return;
    const expected = this.settleDrain !== null;
    this.finish();
    if (!expected) this.handlers.onFailed(e.message ?? (this.takenOver ? "Another recording took the microphone." : "The microphone stopped."));
  }

  async drain(): Promise<void> {
    if (this.over) return;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => this.discard(), DRAIN_TIMEOUT_MS);
      this.settleDrain = () => {
        clearTimeout(timer);
        resolve();
      };
      phonePost({ cmd: "mic.stop", gen: this.gen });
    });
  }

  discard(): void {
    if (this.over) return;
    this.finish();
    phonePost({ cmd: "mic.stop", gen: this.gen });
  }

  private finish(): void {
    this.over = true;
    captures.delete(this.gen);
    this.settleDrain?.();
    this.settleDrain = null;
  }
}
