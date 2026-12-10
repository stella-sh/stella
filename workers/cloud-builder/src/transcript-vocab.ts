import { historyStem, historyTokens } from "@stella/contracts/history-search";
import { HISTORY_STOPWORDS } from "@stella/contracts/history-lexicon";

/**
 * The cloud journal's vocabulary, so `history.search` can find a word spelled another way: a typo,
 * or a voice-dictation spelling ("Lu Lin" for lulen, "Omar Key" for omarchy, "ruin" for Rune).
 *
 * The journal's full-text index holds only keyed hashes of words (`JournalCrypto.searchToken`), and
 * a hash says nothing about how a word sounds. So each distinct word also gets a row here: its index
 * token, the word itself sealed with the journal's key, and keyed hashes of a dictation key (how the
 * word sounds, `dictationKey`) and of that key with one sound left out. A query word looks up the
 * same hashes, opens the few words that share one, and keeps those that are really close. Nothing
 * here is readable without the journal's key, like the rest of the journal.
 *
 * Dictation also splits one name into two capitalised words ("Lu Lin"), so a user message's
 * adjacent capitalised short words are indexed once more as one joined word (`dictationJoins`),
 * which a query for "lulen" then reaches through its sound.
 */

export const TRANSCRIPT_VOCAB_DDL = [
  `CREATE TABLE IF NOT EXISTS journal_vocab (
     id    INTEGER PRIMARY KEY,
     token TEXT NOT NULL UNIQUE,
     word  BLOB NOT NULL
   )`,
  `CREATE TABLE IF NOT EXISTS journal_vocab_keys (
     key TEXT NOT NULL,
     id  INTEGER NOT NULL,
     PRIMARY KEY (key, id)
   ) WITHOUT ROWID`,
] as const;

export const TRANSCRIPT_VOCAB_OBJECTS = ["journal_vocab", "journal_vocab_keys"] as const;

export type VocabCodec = {
  /** The index token for a surface word, as the full-text table stores it. */
  token(word: string): string;
  /** A keyed hash of a fuzzy key, so the keys say nothing without the journal's key. */
  key(raw: string): string;
  seal(word: string): Uint8Array;
  open(stored: SqlStorageValue): string | null;
};

export const HISTORY_STOP_SET: ReadonlySet<string> = new Set(HISTORY_STOPWORDS);

const VOCAB_WORD = /^[a-z]{3,24}$/u;

/** A word worth a fuzzy entry: plain letters (no digits, ids or hashes), not a stopword. */
export const vocabEligible = (word: string): boolean =>
  VOCAB_WORD.test(word) && !HISTORY_STOP_SET.has(word);

/**
 * How a word sounds, coarsely: what speech-to-text keeps when it mishears a name. Vowels other than
 * a leading one drop out (a leading vowel becomes "a"), and letters that sound alike merge (c/k/q,
 * ch/k, ph/f, s/z, soft g/j). "omarchy" and "omarkey" both give "amrk"; "lulen" and "lulin" "lln";
 * "rune" and "ruin" "rn". Applied to stems, so "mused" and "muse" agree too.
 */
export const dictationKey = (word: string): string | null => {
  if (!/^[a-z]{2,24}$/u.test(word)) return null;
  const w = word
    .replace(/^kn/u, "n")
    .replace(/^wr/u, "r")
    .replace(/^ps/u, "s")
    .replace(/^x/u, "s")
    .replace(/ph/gu, "f")
    .replace(/ck/gu, "k")
    .replace(/sch/gu, "sk")
    .replace(/ch/gu, "k")
    .replace(/sh/gu, "s")
    .replace(/th/gu, "t")
    .replace(/gh/gu, "g")
    .replace(/dg/gu, "j")
    .replace(/q/gu, "k")
    .replace(/x/gu, "ks")
    .replace(/c(?=[eiy])/gu, "s")
    .replace(/c/gu, "k")
    .replace(/z/gu, "s")
    .replace(/g(?=[eiy])/gu, "j")
    .replace(/(.)\1+/gu, "$1");
  const first = "aeiouy".includes(w[0]!) ? "a" : w[0]!;
  const key = first + w.slice(1).replace(/[aeiouyhw]/gu, "");
  return key.length >= 2 || first !== "a" ? key : null;
};

const dropOne = (key: string): string[] => {
  const out = new Set<string>();
  for (let i = 1; i < key.length; i += 1) out.add(key.slice(0, i) + key.slice(i + 1));
  return [...out];
};

/** The fuzzy keys a vocabulary word is filed under. */
export const vocabKeys = (stem: string): string[] => {
  const key = dictationKey(stem);
  if (!key) return [];
  return [`p:${key}`, ...(key.length >= 4 ? dropOne(key).map((variant) => `d:${variant}`) : [])];
};

/** The keys a query word looks under: the same sound, or one sound more, fewer or different. */
export const probeKeys = (stem: string): string[] => {
  const key = dictationKey(stem);
  if (!key) return [];
  const keys = new Set([`p:${key}`, `d:${key}`]);
  if (key.length >= 4) {
    for (const variant of dropOne(key)) {
      keys.add(`p:${variant}`);
      keys.add(`d:${variant}`);
    }
  }
  return [...keys];
};

export const editDistance = (a: string, b: string): number => {
  if (a === b) return 0;
  if (!a.length) return b.length;
  if (!b.length) return a.length;
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  let prevPrev: number[] = [];
  for (let i = 1; i <= a.length; i += 1) {
    const row = [i];
    for (let j = 1; j <= b.length; j += 1) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      let value = Math.min(prev[j]! + 1, row[j - 1]! + 1, prev[j - 1]! + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
        value = Math.min(value, prevPrev[j - 2]! + 1);
      }
      row.push(value);
    }
    prevPrev = prev;
    prev = row;
  }
  return prev[b.length]!;
};

/**
 * How close a vocabulary stem is to a query stem, 0 to 1, or 0 when it isn't a plausible
 * misspelling or mishearing. Words that sound the same may differ more in letters ("ruin"/"rune").
 */
export const spellingCloseness = (query: string, candidate: string): number => {
  if (query === candidate) return 1;
  const longest = Math.max(query.length, candidate.length);
  if (Math.abs(query.length - candidate.length) > 3) return 0;
  const letters = 1 - editDistance(query, candidate) / longest;
  const sameSound = dictationKey(query) === dictationKey(candidate);
  if (sameSound) return letters >= 0.4 ? 0.5 + 0.5 * letters : 0;
  // One sound apart: only a near spelling counts (a typo, not another word); long words drift more.
  if (query.length < 5) return 0;
  return letters >= (longest >= 9 ? 0.6 : 0.7) ? letters : 0;
};

const JOIN_CAPITAL = /^[A-Z][a-z]{1,7}$/u;
const JOIN_LOWER = /^[a-z]{2,7}$/u;

/**
 * The joined forms of a dictated name split in two ("Omar Key", "Omar key", "Lu Lin" → "omarkey",
 * "lulin"): two adjacent short words on one line where the first is capitalised and the second is
 * too, or the first is capitalised mid-sentence (so it's a name, not the start of a sentence).
 */
export const dictationJoins = (text: string): string[] => {
  const joins = new Set<string>();
  let previous: { word: string; end: number; midSentence: boolean } | null = null;
  let lastEnd = 0;
  for (const match of text.matchAll(/[\p{L}\p{N}]+/gu)) {
    const word = match[0];
    const at = match.index ?? 0;
    const gap = text.slice(lastEnd, at);
    const midSentence = lastEnd > 0 && !/[.!?:;\n]/u.test(gap);
    if (
      previous &&
      /^[ \t]+$/u.test(gap) &&
      JOIN_CAPITAL.test(previous.word) &&
      (JOIN_CAPITAL.test(word) || (previous.midSentence && JOIN_LOWER.test(word))) &&
      !HISTORY_STOP_SET.has(previous.word.toLowerCase()) &&
      !HISTORY_STOP_SET.has(word.toLowerCase())
    ) {
      joins.add(`${previous.word}${word}`.toLowerCase());
      if (joins.size >= 8) break;
    }
    previous = { word, end: at + word.length, midSentence };
    lastEnd = at + word.length;
  }
  return [...joins];
};
const MEMO_LIMIT = 60_000;

function remember<K, V>(memo: Map<K, V>, key: K, value: V): void {
  if (memo.size >= MEMO_LIMIT) memo.clear();
  memo.set(key, value);
}

/** Files every new word of a message in the vocabulary. `known` remembers words already filed. */
export class TranscriptVocab {
  private readonly known = new Set<string>();
  private readonly hashes = new Map<string, string>();
  private readonly words = new Map<number, string | null>();

  constructor(
    private readonly sql: SqlStorage,
    private readonly codec: () => VocabCodec,
  ) {}

  learn(text: string, joins: readonly string[] = []): void {
    let codec: VocabCodec | null = null;
    for (const word of new Set([...historyTokens(text), ...joins])) {
      const stem = historyStem(word);
      if (!vocabEligible(stem) || this.known.has(stem)) continue;
      if (this.known.size >= 120_000) this.known.clear();
      this.known.add(stem);
      codec ??= this.codec();
      const token = codec.token(word);
      const existing = this.sql
        .exec<{ id: number }>(`SELECT id FROM journal_vocab WHERE token = ?`, token)
        .toArray()[0];
      if (existing) continue;
      const id = this.sql
        .exec<{ id: number }>(
          `INSERT INTO journal_vocab (token, word) VALUES (?, ?) RETURNING id`,
          token,
          codec.seal(word),
        )
        .one().id;
      for (const key of vocabKeys(stem)) {
        this.sql.exec(
          `INSERT OR IGNORE INTO journal_vocab_keys (key, id) VALUES (?, ?)`,
          codec.key(key),
          id,
        );
      }
    }
  }

  /** Words filed under any of these keys: their surface spelling, opened. */
  lookup(keys: readonly string[], limit = 240): string[] {
    if (keys.length === 0) return [];
    const codec = this.codec();
    // Keyed hashes and opened words are pure functions of this journal's key, so a warm object pays
    // for each only once; searches otherwise spend most of their time in per-call crypto.
    const hashed = keys.map((key) => {
      let hash = this.hashes.get(key);
      if (hash === undefined) {
        hash = codec.key(key);
        remember(this.hashes, key, hash);
      }
      return hash;
    });
    // sql-binds: probeKeys gives at most 2 + 2 × 23 keys per word
    const rows = this.sql
      .exec<{ id: number; word: SqlStorageValue }>(
        `SELECT v.id AS id, v.word AS word
           FROM journal_vocab v
          WHERE v.id IN (SELECT k.id FROM journal_vocab_keys k WHERE k.key IN (${keys.map(() => "?").join(", ")}))
          LIMIT ?`,
        ...hashed,
        limit,
      )
      .toArray();
    const words: string[] = [];
    for (const row of rows) {
      const id = Number(row.id);
      let word = this.words.get(id);
      if (word === undefined) {
        word = codec.open(row.word);
        remember(this.words, id, word);
      }
      if (word) words.push(word);
    }
    return words;
  }
  forget(): void {
    this.known.clear();
    this.hashes.clear();
    this.words.clear();
  }
}