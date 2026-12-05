const SAMPLE_RATE = 16_000;
const WINDOW_SAMPLES = SAMPLE_RATE / 50;
const WINDOW_MS = 20;

export type SpeechTuning = {
  minDb: number;
  overFloorMinDb: number;
  overFloorMaxDb: number;
  overFloorDevK: number;
  floorRiseDbPerS: number;
  speakerGateDb: number;
  joinMs: number;
  minStretchMs: number;
};

export const SPEECH_TUNING: SpeechTuning = {
  minDb: -52,
  overFloorMinDb: 7,
  overFloorMaxDb: 12,
  overFloorDevK: 2,
  floorRiseDbPerS: 2.5,
  speakerGateDb: 8,
  joinMs: 200,
  minStretchMs: 120,
};

export const DICTATION_CHARS_PER_SPEECH_S = 20;
const OWN_PACE_WEIGHT_S = 2.5;
const WORD_IN_FLIGHT_MS = 300;
const RELAY_SETTLE_MS = 800;
const PRESS_TAIL_MS = 150;

export type SpeechTracker = {
  push(pcm: Int16Array): void;
  readonly audioMs: number;
  readonly voiceNow: boolean;
  speechMs(fromMs?: number, toMs?: number): number;
  lastSpeechEndMs(): number;
};

export function createSpeechTracker(tuning: SpeechTuning = SPEECH_TUNING): SpeechTracker {
  let levels = new Float32Array(1024);
  let floors = new Float32Array(1024);
  let windows = 0;
  let carry = new Int16Array(WINDOW_SAMPLES);
  let carried = 0;
  let floorDb = Number.NaN;
  let noiseMean = Number.NaN;
  let noiseDev = 1.5;
  let judged: Uint8Array | null = null;

  const window = (samples: Int16Array) => {
    let sum = 0;
    for (let i = 0; i < WINDOW_SAMPLES; i += 1) sum += samples[i]! * samples[i]!;
    const rms = Math.sqrt(sum / WINDOW_SAMPLES) / 0x8000;
    const db = rms > 0 ? 20 * Math.log10(rms) : -120;
    if (Number.isNaN(floorDb) || db < floorDb) floorDb = db;
    else floorDb = Math.min(db, floorDb + (tuning.floorRiseDbPerS * WINDOW_MS) / 1000);
    const over = Math.max(tuning.overFloorMinDb, Math.min(tuning.overFloorMaxDb, 2 + tuning.overFloorDevK * noiseDev));
    if (windows >= levels.length) {
      const l = new Float32Array(levels.length * 2);
      l.set(levels);
      levels = l;
      const f = new Float32Array(floors.length * 2);
      f.set(floors);
      floors = f;
    }
    levels[windows] = db;
    floors[windows] = floorDb + over;
    windows += 1;
    if (db <= floorDb + over) {
      if (Number.isNaN(noiseMean)) noiseMean = db;
      noiseMean += (db - noiseMean) * 0.03;
      noiseDev += (Math.abs(db - noiseMean) - noiseDev) * 0.03;
    }
    judged = null;
  };

  const judge = (): Uint8Array => {
    if (judged) return judged;
    const loud: number[] = [];
    for (let i = 0; i < windows; i += 1) if (levels[i]! > tuning.minDb && levels[i]! > floors[i]!) loud.push(levels[i]!);
    const sorted = loud.sort((a, b) => a - b);
    const speaker = sorted.length >= 10 ? sorted[Math.floor(sorted.length * 0.9)]! : -Infinity;
    const flags = new Uint8Array(windows);
    const join = Math.round(tuning.joinMs / WINDOW_MS);
    const minStretch = Math.round(tuning.minStretchMs / WINDOW_MS);
    let start = -1;
    let last = -1;
    const close = () => {
      if (start >= 0 && last - start + 1 >= minStretch) flags.fill(1, start, last + 1);
    };
    for (let i = 0; i < windows; i += 1) {
      const voice = levels[i]! > tuning.minDb && levels[i]! > floors[i]! && levels[i]! > speaker - tuning.speakerGateDb;
      if (!voice) continue;
      if (start >= 0 && i - last <= join) last = i;
      else {
        close();
        start = i;
        last = i;
      }
    }
    close();
    judged = flags;
    return flags;
  };

  return {
    push(pcm) {
      let offset = 0;
      while (offset < pcm.length) {
        const take = Math.min(WINDOW_SAMPLES - carried, pcm.length - offset);
        carry.set(pcm.subarray(offset, offset + take), carried);
        carried += take;
        offset += take;
        if (carried === WINDOW_SAMPLES) {
          window(carry);
          carry = new Int16Array(WINDOW_SAMPLES);
          carried = 0;
        }
      }
    },
    get audioMs() {
      return windows * WINDOW_MS + (carried * 1000) / SAMPLE_RATE;
    },
    get voiceNow() {
      const flags = judge();
      const join = Math.round(tuning.joinMs / WINDOW_MS);
      for (let i = windows - 1; i >= Math.max(0, windows - join); i -= 1) if (flags[i]) return true;
      return false;
    },
    lastSpeechEndMs() {
      const flags = judge();
      for (let i = windows - 1; i >= 0; i -= 1) if (flags[i]) return (i + 1) * WINDOW_MS;
      return -1;
    },
    speechMs(fromMs = 0, toMs = Infinity) {
      const flags = judge();
      const from = Math.max(0, Math.floor(fromMs / WINDOW_MS));
      const to = Math.min(windows, Math.ceil(toMs / WINDOW_MS));
      let count = 0;
      for (let i = from; i < to; i += 1) count += flags[i]!;
      return count * WINDOW_MS;
    },
  };
}

export type DictationPartial = {
  text: string;
  audioMs: number;
  changedAtMs: number;
};

export type SpokenEstimate = {
  heard: string;
  chars: number;
  source: "partial" | "speech";
};

export function estimateSpoken(tracker: SpeechTracker, partial: DictationPartial | null, sentMs?: number): SpokenEstimate {
  const heard = partial?.text.trim() ?? "";
  const now = tracker.audioMs;
  const pressTail = tracker.voiceNow ? PRESS_TAIL_MS : 0;
  if (!heard || !partial) {
    const spoken = tracker.speechMs(0, now) + pressTail;
    return { heard: "", chars: Math.round((spoken / 1000) * DICTATION_CHARS_PER_SPEECH_S), source: "speech" };
  }
  const covered = Math.max(0, partial.changedAtMs - WORD_IN_FLIGHT_MS);
  const spokenCovered = tracker.speechMs(0, covered) / 1000;
  const pace = (heard.length + DICTATION_CHARS_PER_SPEECH_S * OWN_PACE_WEIGHT_S) / (spokenCovered + OWN_PACE_WEIGHT_S);
  const answered = Math.min(now, sentMs ?? now) - RELAY_SETTLE_MS;
  const tail = (tracker.speechMs(Math.max(covered, answered), now) + pressTail) / 1000;
  return { heard, chars: heard.length + Math.round(tail * pace), source: "partial" };
}

const STAND_IN_WORDS = ["the", "message", "about", "going", "with", "that", "there", "would", "really", "something", "and", "make", "sure", "this", "is", "what", "I", "want", "to", "do"];

export function spokenLayoutText(estimate: SpokenEstimate): string {
  const heard = estimate.heard;
  if (estimate.chars <= heard.length) return heard;
  const missing = estimate.chars - heard.length - (heard ? 1 : 0);
  if (missing <= 0) return heard;
  const spaced = !heard || /\s/.test(heard);
  if (!spaced) {
    let filler = "";
    while (filler.length < missing) filler += heard;
    return heard + filler.slice(0, missing);
  }
  const own = heard.split(/\s+/).filter(Boolean);
  const words = own.length >= 4 ? own : STAND_IN_WORDS;
  let filler = "";
  for (let i = 0; filler.length < missing; i += 1) filler += (filler ? " " : "") + words[i % words.length]!;
  return heard ? `${heard} ${filler}` : filler;
}
