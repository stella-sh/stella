/**
 * xAI's Voice Agent API is OpenAI-Realtime-compatible over a WebSocket only,
 * sends the beta `response.text.delta` event name, and takes its auth as the
 * `xai-client-secret.<token>` subprotocol because a browser WebSocket can't
 * send headers.
 */

import { translateNow } from "@/shared/i18n";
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
import type { RealtimeFunctionTool } from "../ask-stella-tool";

const XAI_REALTIME_URL = "wss://api.x.ai/v1/realtime";
const SUBPROTOCOL_PREFIX = "xai-client-secret.";
const DEFAULT_INPUT_RATE = 24000;
const DEFAULT_OUTPUT_RATE = 24000;
const PCM16_BYTES_PER_SAMPLE = 2;
const WEBSOCKET_OPEN_TIMEOUT_MS = 8_000;

const estimateBase64Pcm16Seconds = (
  base64: string,
  sampleRate: number,
): number => {
  if (!base64 || sampleRate <= 0) return 0;
  const padding = base64.endsWith("==") ? 2 : base64.endsWith("=") ? 1 : 0;
  const byteLength = Math.max(0, Math.floor((base64.length * 3) / 4) - padding);
  return byteLength / PCM16_BYTES_PER_SAMPLE / sampleRate;
};

const isEventRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isBillableTextInputItem = (item: unknown): boolean => {
  if (!isEventRecord(item)) return true;
  if (item.type === "function_call_output") return false;
  if (Array.isArray(item.content)) {
    const hasAudio = item.content.some(
      (part) =>
        isEventRecord(part) &&
        (part.type === "input_audio" || part.type === "audio"),
    );
    if (hasAudio) return false;
  }
  return true;
};

export interface XaiWebSocketTransportOptions {
  clientSecret: string;
  model: string;
  voice: string;
  instructions?: string;
  tools?: readonly RealtimeFunctionTool[];
  inputSampleRate?: number;
  outputSampleRate?: number;
}

export class XaiWebSocketTransport implements RealtimeTransport {
  readonly provider: RealtimeTransportProvider = "xai";
  readonly model: string;

  private readonly clientSecret: string;
  private readonly voice: string;
  private readonly instructions?: string;
  private readonly tools?: readonly RealtimeFunctionTool[];
  private readonly inputRate: number;
  private readonly outputRate: number;

  private ws: WebSocket | null = null;
  private mic: MicCapture;
  private player: PcmPlayer;

  private micLease: SharedMicrophoneLease | null = null;
  private micStream: MediaStream | null = null;
  private micEnabled = false;
  private micSyncPromise: Promise<void> = Promise.resolve();
  private destroyed = false;
  private cancelPendingOpen: (() => void) | null = null;

  private events: RealtimeTransportEvents | null = null;
  private inputAudioSecondsSinceLastResponse = 0;
  private outputAudioSecondsSinceLastResponse = 0;
  private interruptedResponseId: string | null = null;
  private playingResponseId: string | null = null;
  private textInputMessagesSinceLastResponse = 0;

  constructor(options: XaiWebSocketTransportOptions) {
    this.clientSecret = options.clientSecret;
    this.model = options.model;
    this.voice = options.voice;
    this.instructions = options.instructions;
    this.tools = options.tools;
    this.inputRate = options.inputSampleRate ?? DEFAULT_INPUT_RATE;
    this.outputRate = options.outputSampleRate ?? DEFAULT_OUTPUT_RATE;

    this.mic = new MicCapture({
      targetSampleRate: this.inputRate,
      onChunk: (base64Pcm) => {
        this.inputAudioSecondsSinceLastResponse += estimateBase64Pcm16Seconds(
          base64Pcm,
          this.inputRate,
        );
        this.sendRaw({
          type: "input_audio_buffer.append",
          audio: base64Pcm,
        });
      },
    });

    this.player = new PcmPlayer({
      inputSampleRate: this.outputRate,
      onSpeakingStart: () => {
        this.events?.onEvent({ type: "output_audio.started" });
      },
      onSpeakingEnd: () => {
        this.events?.onEvent({ type: "output_audio.done" });
      },
    });
  }

  async connect(events: RealtimeTransportEvents): Promise<void> {
    this.events = events;

    const url = `${XAI_REALTIME_URL}?model=${encodeURIComponent(this.model)}`;
    const ws = new WebSocket(url, [
      `${SUBPROTOCOL_PREFIX}${this.clientSecret}`,
    ]);
    this.ws = ws;

    await new Promise<void>((resolve, reject) => {
      let settled = false;
      let openTimeout: ReturnType<typeof setTimeout> | null = null;

      const cleanup = () => {
        ws.removeEventListener("open", onOpen);
        ws.removeEventListener("error", onError);
        ws.removeEventListener("close", onCloseBeforeOpen);
        if (openTimeout) {
          clearTimeout(openTimeout);
          openTimeout = null;
        }
        if (this.cancelPendingOpen === cancelOpen) {
          this.cancelPendingOpen = null;
        }
      };

      const failOpen = (error: Error, closeSocket: boolean) => {
        if (settled) return;
        settled = true;
        cleanup();
        if (closeSocket) this.detachAndCloseWebSocket(ws);
        else if (this.ws === ws) this.ws = null;
        reject(error);
      };

      const onOpen = () => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve();
      };
      const onError = (event: Event) => {
        const message =
          (event as ErrorEvent).message ||
          translateNow("features.voice.errors.xaiOpenFailed");
        failOpen(new Error(message), true);
      };
      const onCloseBeforeOpen = (event: CloseEvent) => {
        failOpen(
          new Error(
            translateNow("features.voice.errors.xaiClosedBeforeOpen", { code: event.code, reason: event.reason || "" }).trim(),
          ),
          false,
        );
      };
      const cancelOpen = () => {
        failOpen(
          new Error(translateNow("features.voice.errors.xaiDisconnectedBeforeOpen")),
          false,
        );
      };

      this.cancelPendingOpen = cancelOpen;
      ws.addEventListener("open", onOpen);
      ws.addEventListener("error", onError);
      ws.addEventListener("close", onCloseBeforeOpen);
      openTimeout = setTimeout(() => {
        failOpen(
          new Error(translateNow("features.voice.errors.xaiOpenTimeout")),
          true,
        );
      }, WEBSOCKET_OPEN_TIMEOUT_MS);
    });

    if (this.destroyed) return;

    ws.addEventListener("message", (event) => {
      this.handleRawMessage(event.data);
    });
    ws.addEventListener("close", (event) => {
      if (this.destroyed) return;
      this.events?.onClose(
        translateNow("features.voice.errors.xaiClosed", { code: event.code, reason: event.reason || "" }).trim(),
      );
    });
    ws.addEventListener("error", () => {
      if (this.destroyed) return;
      this.events?.onClose(translateNow("features.voice.errors.xaiError"));
    });

    this.sendRaw({
      type: "session.update",
      session: {
        voice: this.voice,
        ...(this.instructions ? { instructions: this.instructions } : {}),
        ...(this.tools?.length
          ? { tools: [...this.tools], tool_choice: "auto" }
          : {}),
        turn_detection: { type: "server_vad" },
        audio: {
          input: {
            format: { type: "audio/pcm", rate: this.inputRate },
          },
          output: {
            format: { type: "audio/pcm", rate: this.outputRate },
          },
        },
      },
    });

    await this.syncMicState();
  }

  send(event: Record<string, unknown>): void {
    if (event.type === "conversation.item.truncate") {
      // xAI doesn't support truncate; flushing local playback is the
      // closest analogue and matches user-visible behaviour (assistant
      // stops talking immediately).
      this.player.flush();
      return;
    }
    this.sendRaw(event);
  }

  async setMicEnabled(enabled: boolean): Promise<void> {
    this.micEnabled = enabled;
    return this.syncMicState();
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
    this.destroyed = true;
    this.events = null;

    const cancelPendingOpen = this.cancelPendingOpen;
    this.detachAndCloseWebSocket();
    cancelPendingOpen?.();

    this.mic.stop();
    this.mic.detach();
    await this.mic.dispose();
    await this.player.dispose();

    this.releaseMicrophoneCapture(true);
  }

  private sendRaw(event: Record<string, unknown>): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    try {
      const isBillableTextInput =
        event.type === "conversation.item.create" &&
        isBillableTextInputItem(event.item);
      this.ws.send(JSON.stringify(event));
      if (isBillableTextInput) this.textInputMessagesSinceLastResponse += 1;
    } catch (err) {
      console.debug("[xai-ws] Failed to send event:", (err as Error).message);
    }
  }

  private detachAndCloseWebSocket(ws = this.ws): void {
    if (!ws) return;
    if (this.ws === ws) this.ws = null;
    try {
      ws.close();
    } catch {}
  }

  private handleRawMessage(data: unknown): void {
    if (typeof data !== "string") return;
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(data) as Record<string, unknown>;
    } catch (err) {
      console.debug(
        "[xai-ws] Failed to parse server event:",
        (err as Error).message,
      );
      return;
    }
    const type = parsed.type;

    if (type === "response.output_audio.delta") {
      const audio = parsed.delta ?? parsed.audio;
      if (typeof audio !== "string" || audio.length === 0) return;
      this.outputAudioSecondsSinceLastResponse += estimateBase64Pcm16Seconds(
        audio,
        this.outputRate,
      );
      const responseId =
        typeof parsed.response_id === "string" ? parsed.response_id : null;
      if (responseId !== null) {
        if (responseId === this.interruptedResponseId) return;
        this.playingResponseId = responseId;
      }
      this.player.pushBase64Pcm16(audio);
      return;
    }

    if (type === "response.done") {
      this.events?.onEvent(this.withUsageAccounting(parsed));
      return;
    }

    if (type === "response.text.delta") {
      this.events?.onEvent({ ...parsed, type: "response.output_text.delta" });
      return;
    }

    this.events?.onEvent(parsed);
  }

  private withUsageAccounting(
    event: Record<string, unknown>,
  ): Record<string, unknown> {
    const response = event.response;
    const inputAudioSeconds = this.inputAudioSecondsSinceLastResponse;
    const outputAudioSeconds = this.outputAudioSecondsSinceLastResponse;
    const textInputMessages = this.textInputMessagesSinceLastResponse;
    this.inputAudioSecondsSinceLastResponse = 0;
    this.outputAudioSecondsSinceLastResponse = 0;
    this.textInputMessagesSinceLastResponse = 0;

    if (!isEventRecord(response)) return event;
    const usage = isEventRecord(response.usage) ? response.usage : {};
    const audioSeconds = inputAudioSeconds + outputAudioSeconds;
    return {
      ...event,
      response: {
        ...response,
        usage: {
          ...usage,
          xai: {
            ...(isEventRecord(usage.xai) ? usage.xai : {}),
            audio_seconds: audioSeconds,
            audio_input_seconds: inputAudioSeconds,
            audio_output_seconds: outputAudioSeconds,
            text_input_messages: textInputMessages,
          },
        },
      },
    };
  }

  private syncMicState(): Promise<void> {
    this.micSyncPromise = this.micSyncPromise
      .catch(() => undefined)
      .then(async () => {
        if (this.destroyed) return;
        if (this.micEnabled) {
          await this.resumeMicrophoneCapture();
          if (!this.micEnabled || this.destroyed) {
            await this.suspendMicrophoneCapture();
          }
          return;
        }
        await this.suspendMicrophoneCapture();
      });
    return this.micSyncPromise;
  }

  private async resumeMicrophoneCapture(): Promise<void> {
    if (!this.micEnabled || this.destroyed) return;

    if (!this.micStream) {
      const lease = await acquireSharedMicrophone(voiceMediaPage);
      if (!this.micEnabled || this.destroyed) {
        lease.release({ immediate: true });
        return;
      }
      this.micLease = lease;
      this.micStream = lease.stream;
      this.mic.attach(lease.stream);
    }

    this.mic.start();
  }

  private async suspendMicrophoneCapture(): Promise<void> {
    this.mic.stop();
    if (!this.micStream && !this.micLease) {
      this.mic.setSoftMute(false);
      return;
    }
    this.sendRaw({ type: "input_audio_buffer.clear" });
    this.releaseMicrophoneCapture(true);
  }

  private releaseMicrophoneCapture(immediate = false): void {
    this.mic.detach();
    if (this.micStream) {
      this.micStream.getTracks().forEach((track) => track.stop());
      this.micStream = null;
    }
    if (this.micLease) {
      this.micLease.release(immediate ? { immediate: true } : undefined);
      this.micLease = null;
    }
  }
}
