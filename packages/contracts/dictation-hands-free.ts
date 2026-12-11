import { SPEECH_TUNING, type SpeechTuning } from "./dictation-estimate.js";

export const HANDS_FREE_DRAFT_SILENCE_MS = 12_000;
export const HANDS_FREE_PHRASE_QUIET_MS = 500;
export const HANDS_FREE_NOTHING_SAID_MS = 6_000;
export const HANDS_FREE_MIN_SPEECH_MS = 300;
export const HANDS_FREE_SPEECH_TUNING: SpeechTuning = { ...SPEECH_TUNING, speakerGateDb: 16 };

export const HANDS_FREE_CLOSING_PHRASE = "send message";

const words = (text: string): string[] =>
  text
    .toLowerCase()
    .replace(/[’‘]/g, "'")
    .replace(/[^\p{L}\p{N}' ]+/gu, " ")
    .split(/\s+/)
    .filter(Boolean);

const PHRASE_WORDS = words(HANDS_FREE_CLOSING_PHRASE);
const SEPARATOR = String.raw`[\s,.;:!?\u2026'"\u201c\u201d\u2018\u2019()\-\u2013\u2014]`;
const phraseAtEnd = new RegExp(
  String.raw`(^|[.,;:!?\u2026\-\u2013\u2014]["'\u201d\u2019)]*)\s*` + PHRASE_WORDS.join(String.raw`${SEPARATOR}+`) + String.raw`${SEPARATOR}*$`,
  "iu",
);
const leadingWake = new RegExp(String.raw`^${SEPARATOR}*(?:(?:um+|uh+|erm?|hmm+|oh|ah|hey|hi|okay|ok)${SEPARATOR}+)*stella(?![\p{L}\p{N}]|['\u2019]\p{L})${SEPARATOR}*`, "iu");

export function endsWithClosingPhrase(text: string): boolean {
  return phraseAtEnd.test(withoutWake(text.trim()));
}

const withoutWake = (text: string): string => {
  const wake = leadingWake.exec(text);
  return wake ? text.slice(wake[0].length) : text;
};

export function handsFreeMessage(transcript: string): string {
  let text = transcript.trim();
  const unwoken = withoutWake(text);
  if (unwoken !== text) text = unwoken.charAt(0).toLocaleUpperCase() + unwoken.slice(1);
  const phrase = phraseAtEnd.exec(text);
  if (phrase) text = (text.slice(0, phrase.index) + phrase[1]).replace(/[\s,;:\-–—]+$/u, "");
  return text.trim();
}