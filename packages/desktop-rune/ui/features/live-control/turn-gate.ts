import { handsFreeMessage } from "@stella/contracts/dictation-hands-free";

/** What is known about the words being spoken right now. */
export type TurnSignal = {
  partial: string;
  /** Silence since the last speech, and speech so far, in milliseconds. */
  quietMs: number;
  speechMs: number;
  /** The part of `quietMs` the sound alone shows, before the words are counted. */
  soundQuietMs?: number;
  /** Stella has asked something and is waiting for the answer. */
  asked: boolean;
  /** A task is under way. */
  busy: boolean;
  /** False while the live transcript may still be missing the last words said. */
  caughtUp?: boolean;
};

/**
 * Decides when the person has finished a direction, and whether what they said was for Stella at all. The voice loop
 * asks it on every tick and before every hand-over, so a decision model can take its place without touching the loop.
 */
export type TurnGate = {
  /** `soon`: probably finished, so the answer can be worked out ahead. `done`: hand it over. */
  judge(signal: TurnSignal): "more" | "soon" | "done";
  /** False drops the turn before it reaches the session. The model behind the session still judges what gets through. */
  forStella(text: string, signal: Omit<TurnSignal, "partial">): boolean | Promise<boolean>;
  /** These very words were judged to be a whole request: a first step that can be undone need not wait for the pause. */
  sure?(partial: string): boolean;
  /** It judged the live words themselves: hand those over and keep the recording open for the next ones. */
  readonly keepsListening?: boolean;
};

const SOON_MS = 260;
const DONE_MS = 620;
const ANSWER_MS = 460;
const HELD_MS = 1_700;
const MIN_SPEECH_MS = 180;

const FILLERS = new Set(["um", "umm", "uh", "uhh", "erm", "er", "hmm", "mm", "mhm", "ah", "oh"]);
const HOLDERS = new Set(["and", "then", "but", "or", "so", "to", "the", "a", "an", "of", "with", "in", "on", "for", "into", "from", "my", "that", "because", "if", "after", "before", "like", "um", "uh", "erm", "is", "at", "by"]);

const wordsOf = (text: string): string[] =>
  text
    .toLowerCase()
    .replace(/[’‘]/gu, "'")
    .replace(/[^\p{L}\p{N}' ]+/gu, " ")
    .split(/\s+/u)
    .filter(Boolean);

/** The sentence is left open: "and", "to the…", a trailing comma. */
const holds = (partial: string): boolean => {
  const text = partial.trim();
  if (!text) return false;
  if (/[,;:–—-]$/u.test(text)) return true;
  if (/[?!。？！]$/u.test(text)) return false;
  const last = wordsOf(text).at(-1);
  return last !== undefined && HOLDERS.has(last);
};

export const spokenText = (transcript: string): string => handsFreeMessage(transcript).trim();
export const hasWords = (text: string): boolean => wordsOf(text).some((word) => !FILLERS.has(word));

export const pauseGate: TurnGate = {
  judge({ partial, quietMs, speechMs, asked }) {
    if (speechMs < MIN_SPEECH_MS) return "more";
    if (holds(partial)) return quietMs >= HELD_MS ? "done" : "more";
    if (quietMs >= (asked ? ANSWER_MS : DONE_MS)) return "done";
    return quietMs >= SOON_MS && hasWords(partial) ? "soon" : "more";
  },
  forStella: (text) => hasWords(text),
};