const PER_MS = 16;
const EVERY_MS = 100;
/** Sound kept after the last speech, so its final word is whole. */
const TAIL_MS = 80;
const ONSET_MS = 600;
const NEW_START_MS = 1_500;
const MIN_SPEECH_MS = 120;
const LONG_MS = 8_000;
const BREATH_MS = 600;

type Source = {
  tailMs?: number;
  sampleCount(): number;
  audio(from: number): Int16Array;
  speech(): { audioMs: number; speechMs: number; lastSpeechEndMs: number };
  transcribe(pcm: Int16Array): Promise<string | null>;
};

/**
 * Words while they are being said, from this computer's own dictation model. The model answers for a whole clip, so the
 * stretch being spoken is transcribed again as it grows; words before a breath are left as they are.
 */
export class LocalLiveWords {
  private settled = "";
  private said = "";
  private from = 0;
  private covered = 0;
  private asked = 0;
  private speechBefore = 0;
  private lastEndMs = -NEW_START_MS;
  private round = 0;
  private busy = false;
  private closed = false;
  private took = 0;
  private taken = false;

  constructor(
    private readonly source: Source,
    private readonly onText: (text: string) => void,
  ) {}

  /** How far into the recording the words reach, in milliseconds. */
  get reachMs(): number {
    return this.covered / PER_MS - (this.source.tailMs ?? TAIL_MS);
  }

  heard(): void {
    if (this.closed) return;
    const { audioMs, speechMs, lastSpeechEndMs } = this.source.speech();
    if (lastSpeechEndMs - this.lastEndMs >= NEW_START_MS && !this.said) {
      this.from = Math.max(this.from, Math.round((lastSpeechEndMs - ONSET_MS) * PER_MS));
    }
    if (speechMs) this.lastEndMs = lastSpeechEndMs;
    if (this.busy || speechMs - this.speechBefore < MIN_SPEECH_MS) return;
    if (this.reachMs >= lastSpeechEndMs) {
      if (audioMs - lastSpeechEndMs >= BREATH_MS && (this.taken || this.covered - this.from >= LONG_MS * PER_MS)) this.settle();
      return;
    }
    const to = this.source.sampleCount();
    // While they talk the model works half the time at most; the last words are fetched at once.
    if (audioMs - lastSpeechEndMs < (this.source.tailMs ?? TAIL_MS) && to - this.asked < Math.max(EVERY_MS, this.took * 2) * PER_MS) return;
    this.asked = to;
    this.busy = true;
    const round = this.round;
    const began = performance.now();
    void this.source.transcribe(this.source.audio(this.from)).then((text) => {
      this.busy = false;
      this.took = performance.now() - began;
      if (this.closed || round !== this.round) return;
      // No answer: the model is still loading. The next sound asks again; asking straight away would never let go.
      if (text === null) return;
      this.covered = to;
      this.said = text;
      this.onText(`${this.settled} ${text}`.trim());
      this.heard();
    });
  }

  /** The words so far were acted on. They are kept until the next breath: a word cut off from them is easily misheard. */
  take(): void {
    if (this.source.tailMs && !this.busy && this.reachMs >= this.lastEndMs) this.settle();
    else this.taken = true;
  }

  private settle(): void {
    this.taken = false;
    this.settled = `${this.settled} ${this.said}`.trim();
    this.said = "";
    this.from = this.covered;
    this.speechBefore = this.source.speech().speechMs;
    this.round += 1;
  }

  close(): void {
    this.closed = true;
  }
}