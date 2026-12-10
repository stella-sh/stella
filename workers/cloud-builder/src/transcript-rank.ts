import {
  historySearchKinds,
  historySearchLimit,
  historySnippetChars,
  historySnippetWindow,
  historyStem,
  historyTokens,
  type HistorySearchHit,
  type HistorySearchOptions,
} from "@stella/contracts/history-search";
import { HISTORY_SYNONYMS_STRONG, HISTORY_SYNONYMS_WEAK } from "@stella/contracts/history-lexicon";
import {
  HISTORY_STOP_SET,
  probeKeys,
  spellingCloseness,
  vocabEligible,
  type TranscriptVocab,
} from "./transcript-vocab.js";

/**
 * `history.search` over the cloud journal, ranked. The full-text table holds keyed word hashes, so
 * matching happens on hashes; what can't (how a word sounds, which words sit together, a snippet)
 * opens only the few vocabulary words and messages it needs.
 *
 * A query is a set of concepts, one per word (stopwords dropped while anything else is left), plus
 * one per adjacent pair written as one word ("Omar Key" → "omarkey"). Each concept is reached by
 * the word itself, its synonyms (the lexicon shared with the desktop) and the indexed words that
 * spell or sound almost the same. Every reaching word contributes its own BM25 from the index; a
 * message scores the best route through the query's concepts, scaled by how much of the query
 * (weighted by each word's rarity) it covers, so a message with every word leads and one missing a
 * word still shows below it, marked `related`. The best candidates are then opened and re-ranked
 * on how close together their matches sit, and their snippets centred on that spot.
 */

export type TranscriptRankSource = {
  sql: SqlStorage;
  vocab: TranscriptVocab;
  /** The MATCH expression for one surface word. */
  term(word: string): string;
  /** The MATCH expression for a phrase of surface words. */
  phrase(words: readonly string[]): string;
  /** The message's indexed text, opened; null when it can't be read. */
  text(seq: number): string | null;
  /** Indexed messages, for each word's rarity. */
  documents(): number;
  /** Messages below this seq are archived. */
  floor: number;
};

/** `weight` scales the route's score; `credit` is how much of its concept it counts as covering. */
type Route = { match: string; weight: number; credit: number; literal: boolean; stems: readonly string[] };
type Concept = { word: string; stem: string; routes: Route[]; importance: number };
type Pair = { at: number; routes: Route[] };
/** Messages holding a word, ascending by seq; `scores` null when every message scores `flat`. */
type Posting = { seqs: Int32Array; scores: Float32Array | null; flat: number; df: number; has: (seq: number) => boolean };
type Meta = { kind: string; turnId: string; createdAt: number };
type Best = { score: number; credit: number };

// Words in more messages than this score by rarity alone: exact BM25 reads every such message's length.
const RANKED_DF = 2_000;
const FUZZY_ROUTES = 5;
const FUZZY_WEIGHT = 0.8;
// Messages opened to re-rank and snippet: each is a read of its sealed text.
const RERANK_MIN = 24;
const RERANK_MAX = 100;
const PROXIMITY_WINDOW = 24;
const BOILER =
  /^(?:this session is being continued from a previous conversation that ran out of context\b|\[context handoff\]|\[wake:|\[computer restarted\]|\[your helper\b|\[not delivered\])/iu;

const lexicon = (() => {
  const map = new Map<string, Map<string, number>>();
  const group = (line: string, weight: number) => {
    const words = [...new Set(line.split(" "))];
    for (const word of words) {
      const stem = historyStem(word);
      let routes = map.get(stem);
      if (!routes) map.set(stem, (routes = new Map()));
      for (const other of words) {
        if (historyStem(other) === stem) continue;
        routes.set(other, Math.max(routes.get(other) ?? 0, weight));
      }
    }
  };
  for (const line of HISTORY_SYNONYMS_STRONG) group(line, 0.76);
  for (const line of HISTORY_SYNONYMS_WEAK) group(line, 0.36);
  return map;
})();

const idf = (documents: number, df: number): number =>
  Math.log(1 + (Math.max(1, documents) - df + 0.5) / (df + 0.5));

type Query = { concepts: Concept[]; pairs: Pair[]; phrases: string[][] };

const parseQuery = (text: string): { words: string[]; phrases: string[][] } => {
  const words: string[] = [];
  const phrases: string[][] = [];
  for (const [, quoted, bare] of text.matchAll(/"([^"]*)"|(\S+)/gu)) {
    if (quoted !== undefined) {
      const tokens = historyTokens(quoted);
      if (tokens.length > 1) phrases.push(tokens);
      else if (tokens.length === 1) words.push(tokens[0]!);
    } else {
      words.push(...historyTokens(bare ?? ""));
    }
  }
  return { words, phrases };
};

export const rankTranscript = (
  source: TranscriptRankSource,
  text: string,
  options: HistorySearchOptions = {},
): HistorySearchHit[] => {
  const parsed = parseQuery(text);
  if (parsed.words.length === 0 && parsed.phrases.length === 0) {
    throw new Error("history.search needs at least one word to look for.");
  }
  const kinds = historySearchKinds(options);
  const limit = historySearchLimit(options);
  const beforeSeq = Number.isSafeInteger(options.beforeSeq) ? (options.beforeSeq as number) : null;
  const documents = Math.max(1, source.documents());

  const postings = new Map<string, Posting>();
  const posting = (match: string): Posting => {
    const cached = postings.get(match);
    if (cached) return cached;
    const where = `journal_fts MATCH ?${beforeSeq !== null ? " AND rowid < ?" : ""}`;
    const binds: SqlStorageValue[] = beforeSeq !== null ? [match, beforeSeq] : [match];
    // Whole posting lists cross from SQLite as one JSON value each: row by row, a common word's tens
    // of thousands of messages would cost more than everything else in the search.
    const df = Number(
      source.sql.exec<{ n: number }>(`SELECT count(*) AS n FROM journal_fts WHERE ${where}`, ...binds).one().n,
    );
    let seqs = new Int32Array(0);
    let scores: Float32Array | null = null;
    // BM25 for one occurrence in a message of average length.
    const flat = Math.max(1e-6, Math.log((documents - df + 0.5) / (df + 0.5)));
    if (df > 0 && df <= RANKED_DF) {
      const row = source.sql
        .exec<{ seqs: string; ranks: string }>(
          `SELECT json_group_array(seq) AS seqs, json_group_array(score) AS ranks
             FROM (SELECT rowid AS seq, rank AS score FROM journal_fts WHERE ${where} ORDER BY rowid)`,
          ...binds,
        )
        .one();
      seqs = Int32Array.from(JSON.parse(row.seqs) as number[]);
      scores = Float32Array.from(JSON.parse(row.ranks) as number[], (rank) => Math.max(1e-6, -rank));
    } else if (df > 0) {
      const row = source.sql
        .exec<{ seqs: string }>(
          `SELECT json_group_array(seq) AS seqs FROM (SELECT rowid AS seq FROM journal_fts WHERE ${where} ORDER BY rowid)`,
          ...binds,
        )
        .one();
      seqs = Int32Array.from(JSON.parse(row.seqs) as number[]);
    }    const has = (seq: number): boolean => {
      let low = 0;
      let high = seqs.length - 1;
      while (low <= high) {
        const mid = (low + high) >> 1;
        const value = seqs[mid]!;
        if (value === seq) return true;
        if (value < seq) low = mid + 1;
        else high = mid - 1;
      }
      return false;
    };
    const value = { seqs, scores, flat, df, has };
    postings.set(match, value);
    return value;
  };

  const metas = new Map<number, Meta>();
  const loadMeta = (seqs: readonly number[]): void => {
    const missing = seqs.filter((seq) => !metas.has(seq));
    for (let at = 0; at < missing.length; at += 250) {
      for (const row of source.sql
        .exec<{ seq: number; kind: string; turn_id: string; created_at: number }>(
          `SELECT rowid AS seq, role AS kind, turn_id, created_at FROM journal_fts
            WHERE rowid IN (SELECT value FROM json_each(?))`,
          JSON.stringify(missing.slice(at, at + 250)),
        )
        .toArray()) {
        metas.set(row.seq, { kind: String(row.kind), turnId: String(row.turn_id), createdAt: Number(row.created_at) });
      }
    }
  };
  const kindAllowed = (seq: number): boolean => kinds.length === 0 || kinds.includes(metas.get(seq)?.kind as never);
  /** The first `count` of `ordered` whose kind was asked for. */
  const allowed = <T extends { seq: number }>(ordered: readonly T[], count: number): T[] => {
    if (kinds.length === 0) return ordered.slice(0, count);
    const out: T[] = [];
    for (let at = 0; at < ordered.length && out.length < count; at += 500) {
      const page = ordered.slice(at, at + 500);
      loadMeta(page.map((entry) => entry.seq));
      for (const entry of page) if (out.length < count && kindAllowed(entry.seq)) out.push(entry);
    }
    return out;
  };

  // Words that spell or sound almost like `stem`, as routes, best first.
  const fuzzyRoutes = (stem: string, exactDf: number, surface: string): Route[] => {
    if (!vocabEligible(stem) || surface.length < 4) return [];
    const seen = new Set<string>([stem]);
    const close: Array<{ word: string; stem: string; closeness: number }> = [];
    for (const word of source.vocab.lookup(probeKeys(stem))) {
      const candidate = historyStem(word);
      if (seen.has(candidate)) continue;
      seen.add(candidate);
      const closeness = spellingCloseness(stem, candidate);
      if (closeness > 0) close.push({ word, stem: candidate, closeness });
    }
    close.sort((a, b) => b.closeness - a.closeness);
    const routes: Route[] = [];
    for (const { word, stem: candidate, closeness } of close.slice(0, FUZZY_ROUTES)) {
      const match = source.term(word);
      const found = posting(match);
      if (found.df === 0) continue;
      // A spelling rarer than the word asked for is more likely a slip than what was meant.
      const prior = Math.min(1, (found.df + 1) / (exactDf + 1)) ** 0.3;
      routes.push({ match, weight: FUZZY_WEIGHT * closeness * prior, credit: FUZZY_WEIGHT * closeness, literal: false, stems: [candidate] });
    }
    return routes;
  };

  const synonymRoutes = (stem: string): Route[] => {
    const routes: Route[] = [];
    for (const [word, weight] of lexicon.get(stem) ?? []) {
      routes.push({ match: source.term(word), weight, credit: weight, literal: false, stems: [historyStem(word)] });
    }
    return routes;
  };

  // The query's concepts.
  const content = parsed.words.filter((word) => !HISTORY_STOP_SET.has(word));
  const conceptWords: string[] = [];
  const seenStems = new Set<string>();
  for (const word of content.length > 0 ? content : parsed.words) {
    const stem = historyStem(word);
    if (seenStems.has(stem)) continue;
    seenStems.add(stem);
    conceptWords.push(word);
  }
  const concepts: Concept[] = conceptWords.map((word) => {
    const stem = historyStem(word);
    const match = source.term(word);
    const exact = posting(match);
    return {
      word,
      stem,
      importance: idf(documents, Math.max(1, exact.df)),
      routes: [
        { match, weight: 1, credit: 1, literal: true, stems: [stem] },
        ...synonymRoutes(stem),
        ...fuzzyRoutes(stem, exact.df, word),
      ],
    };
  });
  const pairs: Pair[] = [];
  for (let at = 0; at + 1 < concepts.length; at += 1) {
    const a = concepts[at]!.word;
    const b = concepts[at + 1]!.word;
    if (!/^[a-z]+$/u.test(a) || !/^[a-z]+$/u.test(b) || a.length > 10 || b.length > 10) continue;
    const joined = `${a}${b}`;
    const match = source.term(joined);
    const exact = posting(match);
    const routes: Route[] = [
      ...(exact.df > 0 ? [{ match, weight: 1, credit: 1, literal: true, stems: [historyStem(joined)] }] : []),
      ...fuzzyRoutes(historyStem(joined), exact.df, joined),
    ];
    if (routes.length > 0) pairs.push({ at, routes });
  }

  // Quoted phrases are required.
  let required: Posting | null = null;
  if (parsed.phrases.length > 0) {
    required = posting(parsed.phrases.map((words) => source.phrase(words)).join(" AND "));
  }

  // Per concept and pair, each message's best route, in arrays indexed by seq.
  let lowSeq = Number.MAX_SAFE_INTEGER;
  let highSeq = -1;
  const routesUsed = [...concepts.flatMap((concept) => concept.routes), ...pairs.flatMap((pair) => pair.routes)];
  for (const route of routesUsed) {
    const { seqs } = posting(route.match);
    if (seqs.length === 0) continue;
    lowSeq = Math.min(lowSeq, seqs[0]!);
    highSeq = Math.max(highSeq, seqs[seqs.length - 1]!);
  }
  if (required) {
    if (required.seqs.length === 0) return [];
    lowSeq = Math.min(lowSeq, required.seqs[0]!);
    highSeq = Math.max(highSeq, required.seqs[required.seqs.length - 1]!);
  }
  if (highSeq < 0) return [];
  const span = highSeq - lowSeq + 1;
  const isCandidate = new Uint8Array(span);
  const candidateList: number[] = [];
  const mark = (seq: number) => {
    if (isCandidate[seq - lowSeq]) return;
    isCandidate[seq - lowSeq] = 1;
    candidateList.push(seq);
  };
  const requiredOk = required ? new Uint8Array(span) : null;
  if (required && requiredOk) for (const seq of required.seqs) requiredOk[seq - lowSeq] = 1;
  const bestOf = (routes: readonly Route[]): { score: Float32Array; credit: Float32Array } => {
    const score = new Float32Array(span);
    const credit = new Float32Array(span);
    for (const route of routes) {
      const found = posting(route.match);
      const { seqs, scores } = found;
      for (let at = 0; at < seqs.length; at += 1) {
        const index = seqs[at]! - lowSeq;
        if (requiredOk && !requiredOk[index]) continue;
        const value = route.weight * (scores ? scores[at]! : found.flat);
        if (value > score[index]!) {
          score[index] = value;
          credit[index] = route.credit;
        }
        if (!isCandidate[index]) {
          isCandidate[index] = 1;
          candidateList.push(index + lowSeq);
        }
      }
    }
    return { score, credit };
  };
  const conceptBest = concepts.map((concept) => bestOf(concept.routes));
  const pairBest = new Map(pairs.map((pair) => [pair.at, bestOf(pair.routes)]));
  if (concepts.length === 0 && required) for (const seq of required.seqs) mark(seq);

  const totalImportance = concepts.reduce((sum, concept) => sum + concept.importance, 0);
  const keep = Math.min(RERANK_MAX, Math.max(RERANK_MIN, limit * 2));
  type Scored = { seq: number; score: number; coverage: number; literal: boolean };
  // Every candidate gets a score; only the best few (plus, for "newest", every full match) are kept.
  const top = new TopScores<Scored>(kinds.length > 0 ? keep * 8 : keep);
  const full: Scored[] = [];
  const requiredScores = required && concepts.length === 0 ? required : null;
  const dpScore = new Float64Array(concepts.length + 1);
  const dpCover = new Float64Array(concepts.length + 1);
  const dpLiteral = new Uint8Array(concepts.length + 1);
  for (const seq of candidateList) {
    const index = seq - lowSeq;
    let entry: Scored | null = null;
    if (requiredScores) {
      const at = binaryIndex(requiredScores.seqs, seq);
      const score = requiredScores.scores ? requiredScores.scores[at]! : requiredScores.flat;
      entry = { seq, score, coverage: 1, literal: true };
    } else {
      // Best route through the concepts: each alone, or two adjacent ones as one joined word.
      dpScore[0] = 0;
      dpCover[0] = 0;
      dpLiteral[0] = 1;
      for (let k = 1; k <= concepts.length; k += 1) {
        const single = conceptBest[k - 1]!;
        const singleScore = single.score[index]!;
        const singleCredit = single.credit[index]!;
        let score = dpScore[k - 1]! + singleScore;
        let cover = dpCover[k - 1]! + (singleScore > 0 ? singleCredit * concepts[k - 1]!.importance : 0);
        let literal = dpLiteral[k - 1]! && singleScore > 0 && singleCredit === 1 ? 1 : 0;
        const joined = k >= 2 ? pairBest.get(k - 2) : undefined;
        const joinedScore = joined ? joined.score[index]! : 0;
        if (joined && joinedScore > 0 && dpScore[k - 2]! + joinedScore > score) {
          score = dpScore[k - 2]! + joinedScore;
          cover =
            dpCover[k - 2]! +
            joined.credit[index]! * (concepts[k - 2]!.importance + concepts[k - 1]!.importance);
          literal = dpLiteral[k - 2]! && joined.credit[index] === 1 ? 1 : 0;
        }
        dpScore[k] = score;
        dpCover[k] = cover;
        dpLiteral[k] = literal;
      }
      const end = concepts.length;
      const coverage = totalImportance > 0 ? Math.min(1, dpCover[end]! / totalImportance) : 0;
      if (dpScore[end]! <= 0 || coverage <= 0) continue;
      entry = { seq, score: dpScore[end]! * coverage * coverage, coverage, literal: dpLiteral[end] === 1 };
    }
    top.offer(entry);
    if (options.order === "newest" && entry.coverage >= 0.999) full.push(entry);
  }
  const scored = top.sorted();

  // Open the best few: closeness of the matches, boilerplate, and where the snippet goes.
  const wanted = new Map<string, number>();
  concepts.forEach((concept, index) => {
    for (const route of concept.routes) for (const stem of route.stems) if (!wanted.has(stem)) wanted.set(stem, index);
  });
  const joinedWanted = new Map<string, number[]>();
  for (const pair of pairs) {
    for (const route of pair.routes) for (const stem of route.stems) joinedWanted.set(stem, [pair.at, pair.at + 1]);
  }
  for (const words of parsed.phrases) for (const word of words) if (!wanted.has(historyStem(word))) wanted.set(historyStem(word), -1);

  const pool = allowed(scored, Math.min(RERANK_MAX, Math.max(RERANK_MIN, limit * 2)));
  const snippetChars = historySnippetChars(options);
  const opened = pool.map((entry) => {
    const body = source.text(entry.seq);
    if (body === null) return { ...entry, final: entry.score, snippet: "" };
    const marks = markMatches(body, wanted, joinedWanted);
    const window = densest(marks, Math.max(1, concepts.length));
    let final = entry.score;
    if (concepts.length > 1 && window.distinct > 1) {
      const tight = window.span <= PROXIMITY_WINDOW ? 1 : PROXIMITY_WINDOW / window.span;
      final *= 1 + 0.35 * ((window.distinct - 1) / (concepts.length - 1)) * tight;
    }
    if (BOILER.test(body.trimStart().slice(0, 200))) final *= 0.22;
    return { ...entry, final, snippet: snippetAt(body, window.first, snippetChars) };
  });
  opened.sort((a, b) =>
    options.order === "newest"
      ? Number(b.coverage >= 0.999) - Number(a.coverage >= 0.999) || b.seq - a.seq
      : b.final - a.final || b.seq - a.seq,
  );
  if (options.order === "newest") {
    // Newest among everything that covers the query, not only the best-scored few.
    const newest = allowed(full.sort((a, b) => b.seq - a.seq), limit);
    if (newest.length > 0) {
      const byId = new Map(opened.map((entry) => [entry.seq, entry]));
      const ordered = newest.map((entry) => {
        const known = byId.get(entry.seq);
        if (known) return known;
        const body = source.text(entry.seq) ?? "";
        const marks = markMatches(body, wanted, joinedWanted);
        return { ...entry, final: entry.score, snippet: snippetAt(body, densest(marks, concepts.length).first, snippetChars) };
      });
      opened.splice(0, opened.length, ...ordered, ...opened.filter((entry) => entry.coverage < 0.999));
    }
  }
  const hits = opened.slice(0, limit);
  loadMeta(hits.map((entry) => entry.seq));
  return hits.map((entry) => ({
    seq: entry.seq,
    kind: metas.get(entry.seq)?.kind ?? "assistant",
    at: new Date(metas.get(entry.seq)?.createdAt ?? 0).toISOString(),
    turnId: metas.get(entry.seq)?.turnId ?? "",
    snippet: entry.snippet,
    archived: entry.seq < source.floor,
    ...(entry.literal && entry.coverage >= 0.999 ? {} : { related: true as const }),
  }));
};

const binaryIndex = (seqs: Int32Array, seq: number): number => {
  let low = 0;
  let high = seqs.length - 1;
  while (low <= high) {
    const mid = (low + high) >> 1;
    const value = seqs[mid]!;
    if (value === seq) return mid;
    if (value < seq) low = mid + 1;
    else high = mid - 1;
  }
  return -1;
};

/** The best \`size\` entries seen, by score then newest: a min-heap, so offering is O(log size). */
class TopScores<T extends { seq: number; score: number }> {
  private readonly heap: T[] = [];
  constructor(private readonly size: number) {}

  private less(a: T, b: T): boolean {
    return a.score < b.score || (a.score === b.score && a.seq < b.seq);
  }

  offer(entry: T): void {
    const heap = this.heap;
    if (heap.length < this.size) {
      heap.push(entry);
      let at = heap.length - 1;
      while (at > 0) {
        const parent = (at - 1) >> 1;
        if (!this.less(heap[at]!, heap[parent]!)) break;
        [heap[at], heap[parent]] = [heap[parent]!, heap[at]!];
        at = parent;
      }
      return;
    }
    if (!this.less(heap[0]!, entry)) return;
    heap[0] = entry;
    let at = 0;
    for (;;) {
      const left = at * 2 + 1;
      const right = left + 1;
      let smallest = at;
      if (left < heap.length && this.less(heap[left]!, heap[smallest]!)) smallest = left;
      if (right < heap.length && this.less(heap[right]!, heap[smallest]!)) smallest = right;
      if (smallest === at) break;
      [heap[at], heap[smallest]] = [heap[smallest]!, heap[at]!];
      at = smallest;
    }
  }

  sorted(): T[] {
    return [...this.heap].sort((a, b) => b.score - a.score || b.seq - a.seq);
  }
}

type Mark = { at: number; end: number; token: number; concept: number };

// Long messages are scanned this far for where their matches sit.
const SCAN_CHARS = 24_000;
const ASCII_WORD = /^[\x00-\x7f]*$/u;
const WORDS = /[\p{L}\p{N}]+/gu;

/** Where the query's words (and their routes) occur in a message. */
const markMatches = (
  text: string,
  wanted: ReadonlyMap<string, number>,
  joined: ReadonlyMap<string, number[]>,
): Mark[] => {
  // A word can only stem to a wanted stem if it starts with that stem's first three letters.
  const heads = new Set<string>();
  for (const stem of wanted.keys()) heads.add(stem.slice(0, 3));
  const joinHeads = new Set<string>();
  for (const stem of joined.keys()) joinHeads.add(stem.slice(0, 2));
  const scanned = text.length > SCAN_CHARS ? text.slice(0, SCAN_CHARS) : text;
  const lower = scanned.toLowerCase();
  const marks: Mark[] = [];
  let token = 0;
  let previous: { raw: string; at: number } | null = null;
  for (const match of lower.matchAll(WORDS)) {
    const at = match.index ?? 0;
    let raw = match[0];
    if (!ASCII_WORD.test(raw)) raw = historyTokens(raw)[0] ?? "";
    if (heads.has(raw.slice(0, 3)) || (raw.length < 3 && heads.has(raw))) {
      const concept = wanted.get(historyStem(raw));
      if (concept !== undefined) marks.push({ at, end: at + match[0].length, token, concept });
    }
    if (previous && joinHeads.has(previous.raw.slice(0, 2))) {
      const both = joined.get(historyStem(`${previous.raw}${raw}`));
      if (both) {
        for (const index of both) marks.push({ at: previous.at, end: at + match[0].length, token: token - 1, concept: index });
      }
    }
    previous = { raw, at };
    token += 1;
  }
  return marks;
};
/** The shortest stretch of tokens holding the most distinct concepts. */
const densest = (marks: readonly Mark[], concepts: number): { first: Mark | null; distinct: number; span: number } => {
  if (marks.length === 0) return { first: null, distinct: 0, span: Infinity };
  const counts = new Map<number, number>();
  let low = 0;
  let best = { first: marks[0]!, distinct: 1, span: 1 };
  for (let high = 0; high < marks.length; high += 1) {
    const mark = marks[high]!;
    counts.set(mark.concept, (counts.get(mark.concept) ?? 0) + 1);
    while (low < high && (counts.get(marks[low]!.concept) ?? 0) > 1) {
      counts.set(marks[low]!.concept, counts.get(marks[low]!.concept)! - 1);
      low += 1;
    }
    const span = mark.token - marks[low]!.token + 1;
    if (counts.size > best.distinct || (counts.size === best.distinct && span < best.span)) {
      best = { first: marks[low]!, distinct: counts.size, span };
    }
    if (best.distinct >= concepts && best.span <= 2) break;
  }
  return best;
};

const snippetAt = (text: string, mark: Mark | null, chars?: number): string => {
  if (!mark) {
    const head = chars ?? 160;
    return text.length > head ? `${text.slice(0, head)}…` : text;
  }
  const { at, end: markEnd } = mark;
  const { start, end } =
    chars !== undefined
      ? historySnippetWindow(text, at, chars)
      : { start: Math.max(0, at - 80), end: Math.min(text.length, markEnd + 80) };
  const close = Math.min(markEnd, end);
  return `${start > 0 ? "…" : ""}${text.slice(start, at)}[${text.slice(at, close)}]${text.slice(close, end)}${end < text.length ? "…" : ""}`;
};