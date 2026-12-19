import type { VoiceHistoryMessage } from "@stella/contracts/backend/voice";

/**
 * GPT-Live refuses a session whose startup items (`session.input`) exceed 8,192 tokens
 * ("Initial items must not exceed 8192 tokens"). We have no tokenizer in the Worker, so
 * `estimateVoiceTokens` over-counts on purpose: calibrated against o200k on English,
 * Romanian, CJK, Korean, Cyrillic, Arabic, Hebrew, Indic, Thai, Vietnamese, Amharic,
 * emoji, code, JSON and Markdown tables, it lands at or above the real count for natural
 * text in every script (worst seen: 1.06x under, a Romanian Markdown table), so the budget
 * keeps natural text near 7,400 real tokens at most while a plain English chat still gets its
 * full 24,000 characters. Random strings (base64, gibberish) can run ~1.3x over it; the
 * trim-and-retry in `createCall` covers those.
 */
export const VOICE_HISTORY_TOKEN_BUDGET = 7_000;
/** Role and framing tokens each input item costs on top of its text. */
const ITEM_OVERHEAD_TOKENS = 6;
/** Below this many tokens a cut-down message isn't worth sending. */
const MIN_PARTIAL_TOKENS = 200;
const LONG_RUN = 12;

const isSpace = (cp: number): boolean => cp === 0x20 || cp === 0x0a || cp === 0x09 || cp === 0x0d;

const charTokens = (cp: number): number => {
  if (cp < 0x80) return 0.7; // ASCII punctuation and symbols (letters, digits and spaces are scanned as runs)
  if (cp < 0x0370) return 1; // Latin-1, Latin Extended (ș ț ă é ß), IPA, combining marks
  if (cp < 0x0900) return 0.8; // Greek, Cyrillic, Armenian, Hebrew, Arabic, Syriac, Thaana
  if (cp < 0x1100) return 1; // Indic, Sinhala, Thai, Lao, Tibetan, Myanmar, Georgian
  if (cp >= 0x1e00 && cp < 0x2000) return 1; // Latin Extended Additional (Vietnamese), Greek Extended
  if (cp >= 0x2000 && cp < 0x2070) return 0.6; // general punctuation, zero-width joiners
  if (cp >= 0x3000 && cp < 0xa000) return 1.5; // CJK, kana, bopomofo
  if (cp >= 0xac00 && cp < 0xd7b0) return 1.5; // Hangul
  if (cp >= 0xfe00 && cp < 0xfe10) return 0.6; // variation selectors
  return 2.2; // emoji, rarer scripts (Ethiopic, Cherokee …) and symbols: near byte-level
};

/** 1 digit, 2 lowercase, 3 uppercase ASCII; 0 anything else. */
const alnumKind = (cp: number): number =>
  cp >= 0x30 && cp <= 0x39 ? 1 : cp >= 0x61 && cp <= 0x7a ? 2 : cp >= 0x41 && cp <= 0x5a ? 3 : 0;

/** A deliberately high token estimate for `text` (see VOICE_HISTORY_TOKEN_BUDGET). */
export const estimateVoiceTokens = (text: string): number => {
  let tokens = 0;
  let run = 0;
  let previous = 0;
  for (const char of text) {
    const cp = char.codePointAt(0) ?? 0;
    const kind = alnumKind(cp);
    if (kind === 0) {
      run = 0;
      previous = 0;
      tokens += isSpace(cp) ? 0.1 : charTokens(cp);
      continue;
    }
    run += 1;
    tokens += kind === 1 ? 0.4 : run === 1 ? 0.6 : 0.18; // a word's first letter carries most of its cost
    if (run > LONG_RUN) tokens += 0.3; // very long words, ids, hashes
    if (previous && previous !== kind && !(previous === 3 && kind === 2)) tokens += 0.6; // aB, a1, 1a: ids and encoded data
    previous = kind;
  }
  return Math.ceil(tokens);
};

const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

/**
 * The end of `text` that fits in `budget` estimated tokens. Cuts only between whole characters
 * (emoji sequences, flags and accented letters stay intact) and starts at a word when one is near.
 */
const tailWithin = (text: string, budget: number): string => {
  const parts = Array.from(graphemes.segment(text), (part) => part.segment);
  let low = 0; // longest run of trailing characters known to fit
  let high = parts.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (estimateVoiceTokens(parts.slice(parts.length - mid).join("")) <= budget) low = mid;
    else high = mid - 1;
  }
  let tail = parts.slice(parts.length - low).join("");
  const space = tail.search(/\s/);
  if (space > 0 && space < 40) tail = tail.slice(space);
  return `…${tail.trimStart()}`;
};

/**
 * The newest messages that fit in `budget` estimated tokens, oldest first. A message that
 * doesn't fit whole is cut to its end when enough room is left, so one long recent message
 * (a report, an inlined view) still gives the call some context instead of none.
 */
export const fitVoiceHistory = (
  history: readonly VoiceHistoryMessage[],
  budget: number,
  maxMessages: number,
): VoiceHistoryMessage[] => {
  const kept: VoiceHistoryMessage[] = [];
  let used = 0;
  for (let index = history.length - 1; index >= 0 && kept.length < maxMessages; index -= 1) {
    const entry = history[index]!;
    const cost = estimateVoiceTokens(entry.text) + ITEM_OVERHEAD_TOKENS;
    if (used + cost <= budget) {
      used += cost;
      kept.push(entry);
      continue;
    }
    const room = budget - used - ITEM_OVERHEAD_TOKENS;
    if (room >= MIN_PARTIAL_TOKENS) kept.push({ role: entry.role, text: tailWithin(entry.text, room - 3) }); // 3 for the "…"
    break;
  }
  return kept.reverse();
};

export const voiceHistoryTokens = (history: readonly VoiceHistoryMessage[]): number =>
  history.reduce((sum, entry) => sum + estimateVoiceTokens(entry.text) + ITEM_OVERHEAD_TOKENS, 0);