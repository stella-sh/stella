/**
 * How much was said in a dictation sent before its transcript is in, so the sent bubble can be
 * laid out at the size its message will have (`voiceSends`) instead of growing into it.
 *
 * Two sources, best first:
 * - The streaming relay's partial transcript, which says how much audio it has heard
 *   (`audioProcessedMs`). Its words are the message's words; only speech after the point its text
 *   last moved is still to come, and is guessed from the speaker's own pace.
 * - Speech time alone (no relay: batch, on-device or own-key transcription, or a send before the
 *   first partial), at a usual dictation pace.
 *
 * Speech time comes from `createSpeechTracker`, a small voice detector that keeps steady noise (a
 * fan, a car) and other voices under the speaker's (a room, a TV) mostly out.
 */

const SAMPLE_RATE = 16_000;
const WINDOW_SAMPLES = SAMPLE_RATE / 50;
const WINDOW_MS = 20;

export type SpeechTuning = {
  /** dBFS a window must pass to count as voice at all (a quiet room on a laptop microphone is about -60). */
  minDb: number;
  /** dB over the noise floor a window must be, at least and at most; in between it follows how much the noise itself wavers. */
  overFloorMinDb: number;
  overFloorMaxDb: number;
  /** How many times the noise's own wavering (mean deviation, dB) a window must clear. */
  overFloorDevK: number;
  /** How fast the floor climbs when the room gets louder (dB per second); it drops at once. */
  floorRiseDbPerS: number;
  /** Voice this far under the speaker's own level (most of their loud windows reach it) is someone else: a room, a TV, people nearby. */
  speakerGateDb: number;
  /** Voice windows this close together are one stretch of speech (syllables, words, the breaks noise punches into them). */
  joinMs: number;
  /** Shorter stretches are clicks and knocks, not speech. */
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

/** Characters per second of detected speech (`createSpeechTracker`'s stretches) in English dictation, used until the speaker's own pace is known. */
export const DICTATION_CHARS_PER_SPEECH_S = 20;
/** Seconds of the speaker's own speech that weigh as much as the usual pace. */
const OWN_PACE_WEIGHT_S = 2.5;
/** The relay adds a word a while after it ends (it waits to be sure of it): speech this long before its text last moved may not be in it yet. */
const WORD_IN_FLIGHT_MS = 300;
/**
 * The relay answers as it hears (its frames come only when its words change): speech further back
 * than this from the press with no word for it is someone else's, not words still on their way.
 */
const RELAY_SETTLE_MS = 800;
/** Speech still sounding at the press keeps being recorded for a moment (the session's voice tail). */
const PRESS_TAIL_MS = 150;

export type SpeechTracker = {
  /** Feeds 16 kHz mono PCM, in order. */
  push(pcm: Int16Array): void;
  /** Audio heard so far, in ms. */
  readonly audioMs: number;
  /** Whether the speaker is talking at the end of what was heard. */
  readonly voiceNow: boolean;
  /** Milliseconds of the speaker's speech between two points of the recording. */
  speechMs(fromMs?: number, toMs?: number): number;
};

/**
 * A small voice detector over 20 ms windows, judged over the whole recording when asked: a window
 * is voice when it is well over a noise floor that follows the room down at once and up slowly (by
 * more when the noise itself wavers, as chatter does, than when it is steady, as a fan is), and not
 * far under the speaker's own level, learnt from their loudest stretches. Voice windows close
 * together make one stretch of speech, so noise that drowns parts of words doesn't split it.
 */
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
    // The speaker is the loudest voice in the recording: the level most of their loud windows reach.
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

/** What the streaming relay has said so far. */
export type DictationPartial = {
  text: string;
  /** Audio the relay had heard at its latest frame. */
  audioMs: number;
  /** Audio the relay had heard when the text last changed. */
  changedAtMs: number;
};

export type SpokenEstimate = {
  /** The words heard so far (the partial transcript; empty without one). */
  heard: string;
  /** Characters the transcript is expected to have, `heard` included. */
  chars: number;
  source: "partial" | "speech";
};

/**
 * How long the transcript of what was said so far should be. `sentMs` is how much of the recording
 * has gone to the relay (all of it, without one): what it has had long enough to answer.
 */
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
  // The speaker's own pace, leaning on the usual one until there is enough of theirs to go on.
  const pace = (heard.length + DICTATION_CHARS_PER_SPEECH_S * OWN_PACE_WEIGHT_S) / (spokenCovered + OWN_PACE_WEIGHT_S);
  // Words still to come were said after the relay's last word, and after the audio it has had long enough to
  // answer: the last moments before Send, or everything not sent yet when its stream fell behind (a slow
  // connect). Speech it heard long ago without a new word wasn't words (noise read as voice).
  const answered = Math.min(now, sentMs ?? now) - RELAY_SETTLE_MS;
  const tail = (tracker.speechMs(Math.max(covered, answered), now) + pressTail) / 1000;
  return { heard, chars: heard.length + Math.round(tail * pace), source: "partial" };
}

/** Everyday words of usual length, standing in for speech not transcribed yet when there are no words of the speaker's own to use. */
const STAND_IN_WORDS = ["the", "message", "about", "going", "with", "that", "there", "would", "really", "something", "and", "make", "sure", "this", "is", "what", "I", "want", "to", "do"];

/**
 * Text as long as the estimate, for laying out the bubble before the transcript is in: the words
 * heard so far, then stand-in words to the expected length (the speaker's own words again when
 * there are enough of them, so a language and script without spaces stays one).
 */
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
