import { RATE, rms } from "./meeting-audio.js";

const FRAME = RATE / 50;
const FRAME_MS = 20;
const MIN_MS = 8_000;
const MAX_MS = 24_000;
const PAUSE_MS = 400;
const MIN_SPEECH_MS = 300;
const PAD_MS = 250;
/** About -42 dBFS: below this a frame is never speech. */
const SPEECH_FLOOR = 260;
const GAP_MS = 1_500;

export type StreamName = "mic" | "system";

export type Piece = {
  stream: StreamName;
  startMs: number;
  endMs: number;
  pcm: Int16Array;
};

export class StreamChunker {
  private frames: Int16Array[] = [];
  private voiced: boolean[] = [];
  private levels: number[] = [];
  private partial: Int16Array = new Int16Array(0);
  private startMs = 0;
  private nextMs: number | null = null;
  private quietRun = 0;
  private heard = false;
  private noise = SPEECH_FLOOR / 2;
  level = 0;

  constructor(
    readonly stream: StreamName,
    private readonly emit: (piece: Piece) => void,
  ) {}

  push(pcm: Int16Array, atMs: number): void {
    if (this.nextMs !== null && Math.abs(atMs - this.nextMs) > GAP_MS) this.flush();
    if (this.nextMs === null) this.startMs = atMs;
    this.nextMs = atMs + (pcm.length / RATE) * 1000;
    let input = pcm;
    if (this.partial.length > 0) {
      input = new Int16Array(this.partial.length + pcm.length);
      input.set(this.partial);
      input.set(pcm, this.partial.length);
    }
    let offset = 0;
    while (offset + FRAME <= input.length) {
      this.addFrame(input.slice(offset, offset + FRAME));
      offset += FRAME;
    }
    this.partial = input.slice(offset);
  }

  flush(): void {
    if (this.partial.length > 0) {
      const padded = new Int16Array(FRAME);
      padded.set(this.partial);
      this.partial = new Int16Array(0);
      this.addFrame(padded, true);
    }
    this.cut(this.frames.length);
    this.nextMs = null;
  }

  private addFrame(frame: Int16Array, last = false): void {
    const level = rms(frame);
    this.level = level;
    const voiced = level > Math.max(SPEECH_FLOOR, this.noise * 2.5);
    this.noise += (level - this.noise) * (level < this.noise ? 0.05 : 0.002);
    this.frames.push(frame);
    this.voiced.push(voiced);
    this.levels.push(level);
    this.quietRun = voiced ? 0 : this.quietRun + 1;
    if (voiced) this.heard = true;
    if (!this.heard && this.frames.length > PAD_MS / FRAME_MS) {
      this.frames.shift();
      this.voiced.shift();
      this.levels.shift();
      this.startMs += FRAME_MS;
    }
    if (last) return;
    const lengthMs = this.frames.length * FRAME_MS;
    if (lengthMs >= MIN_MS && this.quietRun * FRAME_MS >= PAUSE_MS) {
      this.cut(this.frames.length - Math.floor(this.quietRun / 2));
    } else if (lengthMs >= MAX_MS) {
      this.cut(this.quietestCut());
    }
  }

  private quietestCut(): number {
    const window = 10;
    const from = Math.max(window, this.frames.length - 250);
    let best = this.frames.length;
    let bestLevel = Infinity;
    for (let end = from; end <= this.frames.length; end++) {
      let sum = 0;
      for (let i = end - window; i < end; i++) sum += this.levels[i]!;
      if (sum < bestLevel) {
        bestLevel = sum;
        best = end - window / 2;
      }
    }
    return best;
  }

  private cut(at: number): void {
    if (at <= 0) return;
    const frames = this.frames.splice(0, at);
    const voiced = this.voiced.splice(0, at);
    this.levels.splice(0, at);
    const pieceStart = this.startMs;
    this.startMs += at * FRAME_MS;
    if (this.frames.length === 0) this.quietRun = 0;
    this.heard = this.voiced.some(Boolean);
    const speech = voiced.filter(Boolean).length * FRAME_MS;
    if (speech < MIN_SPEECH_MS) return;
    const pad = PAD_MS / FRAME_MS;
    const first = Math.max(0, voiced.indexOf(true) - pad);
    const lastVoiced = voiced.lastIndexOf(true);
    const end = Math.min(frames.length, lastVoiced + 1 + pad);
    const kept = frames.slice(first, end);
    const pcm = new Int16Array(kept.length * FRAME);
    kept.forEach((frame, i) => pcm.set(frame, i * FRAME));
    this.emit({
      stream: this.stream,
      startMs: Math.round(pieceStart + first * FRAME_MS),
      endMs: Math.round(pieceStart + end * FRAME_MS),
      pcm,
    });
  }
}
