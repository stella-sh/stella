// Voice start/end cues play natively through the host's HTMLAudioElement (engine player on
// Linux/Windows, AVPlayer on macOS) so a short chime never boots a hidden WebView.

import type { VoiceCue } from "../../../../host/media/page/dom/features/voice/services/voice-cues";
import { uiState } from "@/platform/ui-state";
import { bytesToBase64 } from "../../../host/base64";
import { useMediaPage } from "../../../host/media-client";

export * from "../../../../host/media/page/dom/features/voice/services/voice-cues";

const CUE_HOLD_MS = 1_000;
const CUE_SAMPLE_RATE = 24_000;
const NOTE_SECONDS = 0.09;
const ATTACK_SECONDS = 0.012;
const CUE_GAIN = 0.06;
const MIN_EXP_GAIN = 0.0001;
const CUE_NOTES: Record<VoiceCue, readonly number[]> = {
  start: [660, 880],
  end: [880, 587],
};

const cueDataUrls: Partial<Record<VoiceCue, string>> = {};

const synthesizeCueWavUrl = (cue: VoiceCue): string => {
  const cached = cueDataUrls[cue];
  if (cached) return cached;
  const notes = CUE_NOTES[cue];
  const noteSamples = Math.round(NOTE_SECONDS * CUE_SAMPLE_RATE);
  const attackSamples = Math.max(1, Math.round(ATTACK_SECONDS * CUE_SAMPLE_RATE));
  const decaySamples = Math.max(1, noteSamples - attackSamples);
  const decayRatio = MIN_EXP_GAIN / CUE_GAIN;
  const totalSamples = notes.length * noteSamples;
  const dataBytes = totalSamples * 2;
  const wav = new ArrayBuffer(44 + dataBytes);
  const view = new DataView(wav);
  const writeAscii = (offset: number, text: string) => {
    for (let i = 0; i < text.length; i += 1) view.setUint8(offset + i, text.charCodeAt(i));
  };
  writeAscii(0, "RIFF");
  view.setUint32(4, 36 + dataBytes, true);
  writeAscii(8, "WAVE");
  writeAscii(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, CUE_SAMPLE_RATE, true);
  view.setUint32(28, CUE_SAMPLE_RATE * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeAscii(36, "data");
  view.setUint32(40, dataBytes, true);

  let sampleOffset = 0;
  for (const frequency of notes) {
    const omega = (2 * Math.PI * frequency) / CUE_SAMPLE_RATE;
    for (let i = 0; i < noteSamples; i += 1) {
      const env =
        i < attackSamples
          ? CUE_GAIN * (i / attackSamples)
          : CUE_GAIN * Math.pow(decayRatio, (i - attackSamples) / decaySamples);
      const sample = Math.sin(omega * i) * env;
      const pcm = sample < 0 ? Math.round(sample * 0x8000) : Math.round(sample * 0x7fff);
      view.setInt16(44 + (sampleOffset + i) * 2, pcm, true);
    }
    sampleOffset += noteSamples;
  }

  const url = `data:audio/wav;base64,${bytesToBase64(new Uint8Array(wav))}`;
  cueDataUrls[cue] = url;
  return url;
};

let activeCueAudio: HTMLAudioElement | null = null;
let cueToken = 0;

const playOnMediaPage = (cue: VoiceCue, token: number): void => {
  void useMediaPage()
    .then(({ media, release }) => {
      if (token !== cueToken) {
        release();
        return;
      }
      return media.invoke("playVoiceCue", [cue]).finally(() => setTimeout(release, CUE_HOLD_MS));
    })
    .catch(() => undefined);
};

const tryPlayNativeCue = async (url: string, speakerId: string | null, token: number): Promise<boolean> => {
  if (token !== cueToken) return true;
  if (activeCueAudio) {
    activeCueAudio.pause();
    activeCueAudio.load();
    activeCueAudio = null;
  }
  const audio = new Audio(url);
  activeCueAudio = audio;
  const clearIfCurrent = () => {
    if (activeCueAudio === audio) activeCueAudio = null;
  };
  audio.onended = clearIfCurrent;
  audio.onerror = clearIfCurrent;
  const withSink = audio as HTMLAudioElement & { setSinkId?: (sinkId: string) => Promise<void> };
  if (speakerId && typeof withSink.setSinkId === "function") {
    try {
      await withSink.setSinkId(speakerId);
    } catch {
      clearIfCurrent();
      return false;
    }
  }
  if (token !== cueToken) {
    clearIfCurrent();
    return true;
  }
  try {
    await audio.play();
    return true;
  } catch {
    clearIfCurrent();
    return false;
  }
};

export const playVoiceCue = (cue: VoiceCue): void => {
  const token = ++cueToken;
  if (typeof Audio === "undefined") {
    playOnMediaPage(cue, token);
    return;
  }
  const url = synthesizeCueWavUrl(cue);
  const preferredSpeaker = uiState.getItem("stella-preferred-speaker-id") || null;
  void (async () => {
    if (await tryPlayNativeCue(url, preferredSpeaker, token)) return;
    if (token !== cueToken) return;
    if (preferredSpeaker && (await tryPlayNativeCue(url, null, token))) return;
    if (token !== cueToken) return;
    playOnMediaPage(cue, token);
  })();
};
