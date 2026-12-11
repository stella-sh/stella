import type { CallPageStats } from "../protocol";
import type { Pull } from "./rtc";

type Counters = { at: number; sent: number; received: number; lost: number; packets: number; concealed: number; samples: number; decode: Map<string, { time: number; frames: number }> };

const num = (value: unknown) => (typeof value === "number" && Number.isFinite(value) ? value : 0);
const round = (value: number, places = 1) => Math.round(value * 10 ** places) / 10 ** places;

/** Turns `getStats` snapshots into the deltas the host logs. */
export class StatsSampler {
  private last: Counters | null = null;

  constructor(private readonly pc: RTCPeerConnection, private readonly pulls: () => Iterable<Pull>) {}

  async sample(): Promise<CallPageStats> {
    const report = await this.pc.getStats();
    const now = performance.now();
    const byMid = new Map<string, Pull>();
    for (const pull of this.pulls()) byMid.set(pull.mid, pull);
    const counters: Counters = { at: now, sent: 0, received: 0, lost: 0, packets: 0, concealed: 0, samples: 0, decode: new Map() };
    let rttMs: number | null = null;
    let jitterMs: number | null = null;
    let selectedPair: string | null = null;
    const video: CallPageStats["video"] = [];
    let encoder: CallPageStats["encoder"] = null;

    for (const stat of report.values()) if (stat.type === "transport" && stat.selectedCandidatePairId) selectedPair = stat.selectedCandidatePairId;
    for (const stat of report.values()) {
      switch (stat.type) {
        case "candidate-pair":
          if (selectedPair ? stat.id === selectedPair : stat.nominated && stat.state === "succeeded") {
            if (typeof stat.currentRoundTripTime === "number") rttMs = round(stat.currentRoundTripTime * 1000, 0);
            counters.sent += num(stat.bytesSent);
            counters.received += num(stat.bytesReceived);
          }
          break;
        case "inbound-rtp": {
          counters.lost += Math.max(0, num(stat.packetsLost));
          counters.packets += num(stat.packetsReceived);
          if (stat.kind === "audio") {
            if (typeof stat.jitter === "number") jitterMs = Math.max(jitterMs ?? 0, round(stat.jitter * 1000));
            counters.concealed += num(stat.concealedSamples);
            counters.samples += num(stat.totalSamplesReceived);
          } else if (stat.kind === "video") {
            const pull = byMid.get(String(stat.mid));
            if (!pull) break;
            const key = `${pull.person}:${pull.media}`;
            counters.decode.set(key, { time: num(stat.totalDecodeTime), frames: num(stat.framesDecoded) });
            const previous = this.last?.decode.get(key);
            const frames = previous ? num(stat.framesDecoded) - previous.frames : 0;
            video.push({
              key,
              w: num(stat.frameWidth),
              h: num(stat.frameHeight),
              fps: round(num(stat.framesPerSecond)),
              decodeMsPerFrame: previous && frames > 0 ? round(((num(stat.totalDecodeTime) - previous.time) / frames) * 1000, 2) : null,
            });
          }
          break;
        }
        case "outbound-rtp":
          if (stat.kind === "video" && num(stat.frameWidth) > (encoder?.w ?? 0)) {
            encoder = { w: num(stat.frameWidth), h: num(stat.frameHeight), fps: round(num(stat.framesPerSecond)), limitedBy: String(stat.qualityLimitationReason ?? "none") };
          }
          break;
      }
    }

    const last = this.last;
    this.last = counters;
    const seconds = last ? (now - last.at) / 1000 : 0;
    const packets = last ? counters.packets - last.packets + (counters.lost - last.lost) : 0;
    const samples = last ? counters.samples - last.samples : 0;
    return {
      at: Date.now(),
      rttMs,
      jitterMs,
      lossPct: last && packets > 0 ? round((Math.max(0, counters.lost - last.lost) / packets) * 100, 2) : null,
      sendKbps: seconds > 0 ? round(((counters.sent - last!.sent) * 8) / 1000 / seconds, 0) : 0,
      recvKbps: seconds > 0 ? round(((counters.received - last!.received) * 8) / 1000 / seconds, 0) : 0,
      audioConcealedPct: last && samples > 0 ? round((Math.max(0, counters.concealed - last.concealed) / samples) * 100, 2) : null,
      video,
      encoder,
    };
  }

  /** Milliseconds until any remote audio has been decoded, polled until the deadline. */
  async firstAudio(deadlineMs: number, alive: () => boolean): Promise<number | null> {
    const start = performance.now();
    while (alive() && performance.now() - start < deadlineMs) {
      for (const stat of (await this.pc.getStats()).values()) {
        if (stat.type === "inbound-rtp" && stat.kind === "audio" && num(stat.totalSamplesReceived) - num(stat.concealedSamples) > 0) return performance.now();
      }
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    return null;
  }
}