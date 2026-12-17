/**
 * Muse Realtime Voice over Stella's relay (`/voice/live/socket`). Events go up
 * flat and the relay wraps them; they come back in Muse's envelope
 * (`{ type, message }`). The relay opens the call with Stella's own settings,
 * so there is nothing to configure here, and it confirms a hang-up with
 * `session.closed` once the call is closed and charged.
 */

import { translateNow } from "@/shared/i18n";
import { getAuthToken } from "@/global/auth/services/auth-token";
import { steadyNow } from "@stella/contracts/server-clock";
import { socketCredentialProtocol } from "@stella/contracts/socket-ticket";
import {
  MUSE_REALTIME_SAMPLE_RATE,
  VOICE_RELAY_LEASE_PARAM,
  VOICE_RELAY_SOCKET_PATH,
} from "@stella/contracts/backend/voice";
import {
  acquireSharedMicrophone,
  type SharedMicrophoneLease,
} from "@/features/voice/services/shared-microphone";
import { voiceMediaPage } from "../../../../../host/media-client";
import { MicCapture } from "../audio-pipeline/mic-capture";
import { PcmPlayer } from "../audio-pipeline/pcm-player";
import type {
  RealtimeTransport,
  RealtimeTransportEvents,
  RealtimeTransportProvider,
} from "./types";
// From the page module itself: the UI's re-exporting wrapper may not have run yet when a call starts.
import {
  abortReason,
  connectionAbortError,
  runConnectWithDeadline,
} from "../../../../../../host/media/page/dom/features/voice/services/realtime/transports/webrtc-media-session";

const SESSION_CLOSED_GRACE_MS = 3_000;
/** About 43 ms a chunk at 48 kHz, half the capture's default, so a turn's end is heard sooner. */
const MIC_BUFFER_SAMPLES = 2_048;
const SILENCE_INTERVAL_MS = 100;
/** Muse times the end of a turn from the audio itself, and drops a call it hears nothing from. */
const SILENCE = btoa("\0".repeat((MUSE_REALTIME_SAMPLE_RATE * 2 * SILENCE_INTERVAL_MS) / 1_000));

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export class MuseRelayTransport implements RealtimeTransport {
  readonly provider: RealtimeTransportProvider = "muse";
  readonly model: string;

  private events: RealtimeTransportEvents | null = null;
  private socket: WebSocket | null = null;
  private connectAbortController: AbortController | null = null;
  private started = false;
  private destroyed = false;
  private resolveClosed: (() => void) | null = null;

  private readonly mic: MicCapture;
  private micLease: SharedMicrophoneLease | null = null;
  private micEnabled = false;
  private micSync: Promise<void> = Promise.resolve();
  private lastAudioAt = 0;
  private silenceTimer: ReturnType<typeof setInterval> | null = null;

  private readonly player: PcmPlayer;
  private playingResponseId: string | null = null;
  private interruptedResponseId: string | null = null;

  constructor(private readonly options: { model: string; leaseId: string; relayOrigin: string }) {
    this.model = options.model;
    this.mic = new MicCapture({
      targetSampleRate: MUSE_REALTIME_SAMPLE_RATE,
      bufferSize: MIC_BUFFER_SAMPLES,
      onChunk: (base64Pcm) => this.sendAudio(base64Pcm),
    });
    this.player = new PcmPlayer({
      inputSampleRate: MUSE_REALTIME_SAMPLE_RATE,
      onSpeakingStart: () => this.events?.onEvent({ type: "output_audio.started" }),
      onSpeakingEnd: () => this.events?.onEvent({ type: "output_audio.done" }),
    });
  }

  async connect(events: RealtimeTransportEvents): Promise<void> {
    if (this.destroyed) {
      throw new Error(translateNow("features.voice.errors.transportDisconnected"));
    }
    if (this.connectAbortController) {
      throw new Error(translateNow("features.voice.errors.alreadyConnecting"));
    }
    this.events = events;
    await runConnectWithDeadline({
      deadlineMessage: translateNow("features.voice.errors.providerConnectTimeout"),
      isDestroyed: () => this.destroyed,
      setController: (controller) => {
        this.connectAbortController = controller;
      },
      getController: () => this.connectAbortController,
      attempt: (signal) => this.open(signal),
      onDeadline: () => this.disconnect(),
    });
  }

  private async open(signal: AbortSignal): Promise<void> {
    const url = new URL(VOICE_RELAY_SOCKET_PATH, this.options.relayOrigin);
    url.protocol = url.protocol === "http:" ? "ws:" : "wss:";
    url.searchParams.set(VOICE_RELAY_LEASE_PARAM, this.options.leaseId);
    const token = await getAuthToken();
    if (!token) throw new Error(translateNow("features.voice.errors.signInRequired"));
    const credential = await socketCredentialProtocol({ socketUrl: url.toString(), token, purpose: "voice" });
    if (this.destroyed || signal.aborted) throw abortReason(signal);

    const socket = new WebSocket(url.toString(), ["stella.v1", credential]);
    this.socket = socket;
    await new Promise<void>((resolve, reject) => {
      let refusal = "";
      socket.onmessage = (event) => {
        const message = readFrame(event.data);
        if (!message) return;
        if (message.type === "session.created") {
          this.started = true;
          resolve();
        } else if (!this.started && (message.type === "session.error" || message.type === "error")) {
          refusal = errorMessage(message);
        }
        this.handleMessage(message);
      };
      socket.onclose = () => {
        this.resolveClosed?.();
        this.stopSilence();
        if (this.socket === socket) this.socket = null;
        if (!this.started) {
          reject(new Error(refusal || translateNow("features.voice.errors.connectionLostConnecting")));
        } else if (!this.destroyed) {
          this.events?.onClose(translateNow("features.voice.errors.connectionLost"));
        }
      };
    });
    this.startSilence();
  }

  send(event: Record<string, unknown>): void {
    if (!this.started || this.socket?.readyState !== WebSocket.OPEN) return;
    this.socket.send(JSON.stringify(event));
  }

  setMicEnabled(enabled: boolean): Promise<void> {
    this.micEnabled = enabled;
    this.micSync = this.micSync.catch(() => undefined).then(() => this.syncMic());
    return this.micSync;
  }

  applySoftInputMute(muted: boolean): void {
    this.mic.setSoftMute(muted);
  }

  getMicAnalyser(): AnalyserNode | null {
    return this.mic.getAnalyser();
  }

  getOutputAnalyser(): AnalyserNode | null {
    return this.player.getAnalyser();
  }

  interruptPlayback(): boolean {
    this.player.flush();
    this.interruptedResponseId = this.playingResponseId;
    return true;
  }

  async disconnect(): Promise<void> {
    if (this.destroyed) return;
    this.destroyed = true;
    if (this.connectAbortController?.signal.aborted === false) {
      this.connectAbortController.abort(connectionAbortError());
    }
    this.events = null;
    this.stopSilence();
    this.player.flush();
    this.releaseMicrophone();
    await this.hangUp();
    await Promise.all([this.mic.dispose(), this.player.dispose()]);
  }

  /** The relay answers `session.closed` once the call to Muse is closed and charged. */
  private async hangUp(): Promise<void> {
    const socket = this.socket;
    this.socket = null;
    if (!socket) return;
    if (socket.readyState === WebSocket.OPEN) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, SESSION_CLOSED_GRACE_MS);
        this.resolveClosed = () => {
          clearTimeout(timer);
          resolve();
        };
        socket.send(JSON.stringify({ type: "session.close" }));
      });
      this.resolveClosed = null;
    }
    socket.close(1000, "Call ended");
  }

  private handleMessage(message: Record<string, unknown>): void {
    switch (message.type) {
      case "session.closed":
        this.resolveClosed?.();
        return;
      case "response.output_audio.delta":
        this.play(message);
        return;
      case "conversation.delegation.created":
        this.events?.onEvent({ type: "session.delegation.created", delegation: { id: message.delegation_id } });
        return;
      default:
        this.events?.onEvent(message);
    }
  }

  private play(message: Record<string, unknown>): void {
    if (this.destroyed || typeof message.delta !== "string") return;
    const responseId = typeof message.response_id === "string" ? message.response_id : null;
    if (responseId !== null && responseId === this.interruptedResponseId) return;
    this.playingResponseId = responseId;
    this.player.pushBase64Pcm16(message.delta);
  }

  private sendAudio(audio: string): void {
    this.lastAudioAt = steadyNow();
    this.send({ type: "input_audio_buffer.append", audio });
  }

  private startSilence(): void {
    this.silenceTimer ??= setInterval(() => {
      if (steadyNow() - this.lastAudioAt < SILENCE_INTERVAL_MS * 2) return;
      this.send({ type: "input_audio_buffer.append", audio: SILENCE });
    }, SILENCE_INTERVAL_MS);
  }

  private stopSilence(): void {
    if (this.silenceTimer) clearInterval(this.silenceTimer);
    this.silenceTimer = null;
  }

  private async syncMic(): Promise<void> {
    if (!this.micEnabled || this.destroyed) {
      this.releaseMicrophone();
      return;
    }
    if (!this.micLease) {
      const lease = await acquireSharedMicrophone(voiceMediaPage);
      if (!this.micEnabled || this.destroyed) {
        lease.release({ immediate: true });
        return;
      }
      this.micLease = lease;
      this.mic.attach(lease.stream);
    }
    this.mic.start();
  }

  private releaseMicrophone(): void {
    this.mic.stop();
    this.mic.setSoftMute(false);
    this.mic.detach();
    this.micLease?.release({ immediate: true });
    this.micLease = null;
  }
}

const readFrame = (data: unknown): Record<string, unknown> | null => {
  if (typeof data !== "string") return null;
  try {
    const frame = JSON.parse(data) as unknown;
    if (!isRecord(frame)) return null;
    return isRecord(frame.message) ? { ...frame.message, type: frame.message.type ?? frame.type } : frame;
  } catch {
    return null;
  }
};

const errorMessage = (message: Record<string, unknown>): string =>
  isRecord(message.error) && typeof message.error.message === "string" ? message.error.message.trim() : "";