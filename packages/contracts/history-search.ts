import { journalPastedTexts } from "./pasted-text.js";
import { parseWelcomeCard, welcomeMarkOf, welcomeText } from "./welcome-message.js";

export const HISTORY_SEARCH_KINDS = [
  "user",
  "assistant",
  "agent_report",
  "agent_message",
] as const;
export type HistorySearchKind = (typeof HISTORY_SEARCH_KINDS)[number];

const AGENT_REPORT_RE =
  /^\[(?:Agent completed|Agent failed|Agent canceled|Task failed|Task canceled)\]/mu;
const AGENT_MESSAGE_RE = /<agent-message\b/u;

export const historySearchKind = (
  role: string,
  hidden: boolean,
  text: string,
): HistorySearchKind | null => {
  if (role === "assistant") return hidden ? null : "assistant";
  if (role !== "user") return null;
  if (!hidden) return "user";
  if (AGENT_REPORT_RE.test(text)) return "agent_report";
  if (AGENT_MESSAGE_RE.test(text)) return "agent_message";
  return null;
};

export const agentHistoryKind = (role: string, text: string): HistorySearchKind | null => {
  if (role === "assistant") return "assistant";
  if (role !== "user") return null;
  if (AGENT_REPORT_RE.test(text)) return "agent_report";
  if (AGENT_MESSAGE_RE.test(text)) return "agent_message";
  return "user";
};

/**
 * How a reply's drawn parts read as words: `drawnPartsAsText` wherever Stella's own replies are read. It is passed in
 * because its interpreter is large, and the owner-stores Worker, which holds only helpers' logs, must stay small.
 */
export type ReplyReader = (text: string) => string;

export const historyMessageText = (message: unknown, readReply: ReplyReader): string => {
  if (!message || typeof message !== "object") return "";
  const content = (message as { content?: unknown }).content;
  const parts: string[] = typeof content === "string" ? [content] : [];
  for (const item of Array.isArray(content) ? content : []) {
    if (!item || typeof item !== "object") continue;
    const record = item as { type?: unknown; text?: unknown; content?: unknown };
    if (record.type === "toolCall" || record.type === "thinking") continue;
    if (typeof record.text === "string") parts.push((message as { role?: unknown }).role === "assistant" ? readReply(record.text) : record.text);
    else if (typeof record.content === "string") parts.push(record.content);
  }
  for (const pasted of journalPastedTexts(message)) parts.push(`[Pasted text]\n${pasted}`);
  return parts.join("\n");
};

export const historySearchMatch = (text: string): string =>
  historySearchTerms(text)
    .map((tokens) => `"${tokens.join(" ")}"`)
    .join(" ");

export const historySearchTerms = (text: string): string[][] => {
  const terms: string[][] = [];
  for (const [, phrase, word] of text.matchAll(/"([^"]*)"|(\S+)/gu)) {
    const tokens = historyTokens(phrase ?? word ?? "");
    if (tokens.length) terms.push(tokens);
  }
  return terms;
};

/** Lowercased letter-and-digit runs without diacritics, as `unicode61` makes them. */
export const historyTokens = (text: string): string[] =>
  (text.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []);

/** A light English stem, so `reports` finds `report` as the index's `porter` stemmer does. */
const stem = (token: string): string => {
  if (token.length <= 3) return token;
  for (const suffix of ["ations", "ation", "ingly", "ings", "ing", "edly", "ies", "ied", "ed", "es", "ly", "s"]) {
    if (token.endsWith(suffix) && token.length - suffix.length >= 3) {
      const base = token.slice(0, -suffix.length);
      return suffix === "ies" || suffix === "ied" ? `${base}y` : base;
    }
  }
  return token;
};

/** The light stem the cloud index keys words by (`searchToken` applies it before hashing). Not idempotent: stem surface words, never stems. */
export const historyStem = stem;

const OPAQUE_SQL_RE =
  /'(?:[^']|'')*'|"(?:[^"]|"")*"|`(?:[^`]|``)*`|\[[^\]]*\]|--[^\n]*|\/\*[\s\S]*?(?:\*\/|$)/gu;

export const historyQueryStatement = (query: string): string => {
  const statement = query.trim().replace(/;\s*$/u, "");
  const code = statement.replace(OPAQUE_SQL_RE, " ").trim();
  if (code.includes(";")) {
    throw new Error("history.sql runs exactly one statement.");
  }
  if (!/^(?:select|with)\b/iu.test(code)) {
    throw new Error("history.sql accepts only a SELECT or WITH query.");
  }
  return statement;
};

export type HistorySearchOptions = {
  limit?: number;
  kinds?: readonly string[];
  order?: "relevance" | "newest";
  beforeSeq?: number;
  snippetChars?: number;
};

export const HISTORY_SNIPPET_CHARS_MIN = 40;
export const HISTORY_SNIPPET_CHARS_MAX = 4_000;

export const historySnippetChars = (options: HistorySearchOptions): number | undefined =>
  typeof options.snippetChars === "number" && Number.isFinite(options.snippetChars)
    ? Math.min(HISTORY_SNIPPET_CHARS_MAX, Math.max(HISTORY_SNIPPET_CHARS_MIN, Math.floor(options.snippetChars)))
    : undefined;

export const historySnippetWindow = (
  text: string,
  at: number,
  chars: number,
): { start: number; end: number } => {
  const start = Math.max(0, Math.min(at - Math.floor(chars / 4), text.length - chars));
  return { start, end: Math.min(text.length, start + chars) };
};

export type HistorySearchHit = {
  seq: number;
  kind: string;
  at: string;
  turnId: string;
  snippet: string;
  archived: boolean;
  /** Lacks some of the query's words: found because it says the same thing in other words. */
  related?: true;
};

export const HISTORY_SEARCH_LIMIT_DEFAULT = 20;
export const HISTORY_SEARCH_LIMIT_MAX = 100;

export const historySearchOptions = (value: unknown): HistorySearchOptions => {
  const raw = value && typeof value === "object" ? (value as Record<string, unknown>) : {};
  return {
    ...(typeof raw.limit === "number" ? { limit: raw.limit } : {}),
    ...(Array.isArray(raw.kinds)
      ? { kinds: raw.kinds.filter((kind): kind is string => typeof kind === "string") }
      : typeof raw.kinds === "string"
        ? { kinds: [raw.kinds] }
        : {}),
    ...(raw.order === "newest" || raw.order === "relevance" ? { order: raw.order } : {}),
    ...(typeof raw.beforeSeq === "number" ? { beforeSeq: raw.beforeSeq } : {}),
    ...(typeof raw.snippetChars === "number" ? { snippetChars: raw.snippetChars } : {}),
  };
};

export const historySearchKinds = (options: HistorySearchOptions): HistorySearchKind[] => {
  const kinds = [...new Set(options.kinds ?? [])].filter((kind): kind is HistorySearchKind =>
    (HISTORY_SEARCH_KINDS as readonly string[]).includes(kind),
  );
  if ((options.kinds?.length ?? 0) > 0 && kinds.length === 0) {
    throw new Error(`history.search kinds are ${HISTORY_SEARCH_KINDS.join(", ")}.`);
  }
  return kinds;
};

export const historySearchLimit = (options: HistorySearchOptions): number =>
  Math.min(Math.max(1, Math.floor(options.limit ?? HISTORY_SEARCH_LIMIT_DEFAULT)), HISTORY_SEARCH_LIMIT_MAX);

export type HistoryRecord = {
  seq: number;
  kind: HistorySearchKind;
  turnId: string;
  createdAtMs: number;
  text: string;
};

const SNIPPET_TOKENS = 32;

export type HistorySearchPlan = {
  terms: string[][];
  kinds: ReadonlySet<HistorySearchKind>;
  limit: number;
  order?: "relevance" | "newest";
  beforeSeq?: number;
  snippetChars?: number;
};

export const historySearchPlan = (text: string, options: HistorySearchOptions = {}): HistorySearchPlan => {
  const terms = historySearchTerms(text).map((tokens) => tokens.map(stem));
  if (!terms.length) throw new Error("history.search needs at least one word to look for.");
  const kinds = new Set(historySearchKinds(options));
  const limit = historySearchLimit(options);
  const snippetChars = historySnippetChars(options);
  return {
    terms,
    kinds,
    limit,
    ...(snippetChars !== undefined ? { snippetChars } : {}),
    ...(options.order ? { order: options.order } : {}),
    ...(Number.isSafeInteger(options.beforeSeq) ? { beforeSeq: options.beforeSeq as number } : {}),
  };
};

/** The quoted phrases of a query, stemmed as the index stores them; relevance search keeps only messages with all of them. */
export const historyQuotedPhrases = (text: string): string[][] =>
  [...text.matchAll(/"([^"]*)"/gu)]
    .map(([, phrase]) => historyTokens(phrase ?? "").map(stem))
    .filter((tokens) => tokens.length > 0);

const HISTORY_WORDS = /[\p{L}\p{N}]+/gu;
const historyWordStem = (word: string): string => stem(historyTokens(word)[0] ?? "");

export const pageHistoryStems = () => {
  const cache = new Map<string, string>();
  return (text: string): string[] =>
    (text.match(HISTORY_WORDS) ?? []).map((word) => {
      const cached = cache.get(word);
      if (cached !== undefined) return cached;
      const value = historyWordStem(word);
      if (cache.size < 4096) cache.set(word, value);
      return value;
    });
};

export const historyTermIdf = (documents: number, containing: number): number =>
  Math.log(1 + (Math.max(1, documents) - containing + 0.5) / (containing + 0.5));

export const historyTermScore = (idf: number, frequency: number, length: number, averageLength: number): number =>
  (idf * frequency * 2.2) / (frequency + 1.2 * (0.25 + 0.75 * (length / averageLength)));

const recordStems = new Map<string, string>();

export const historyRecordTokens = (text: string): { raw: RegExpMatchArray[]; tokens: string[] } => {
  const raw = [...text.matchAll(HISTORY_WORDS)];
  if (recordStems.size > 16_384) recordStems.clear();
  return {
    raw,
    tokens: raw.map((match) => {
      const word = match[0];
      let value = recordStems.get(word);
      if (value === undefined) recordStems.set(word, (value = historyWordStem(word)));
      return value;
    }),
  };
};

export const searchHistoryRecords = (
  records: readonly HistoryRecord[],
  text: string,
  options: HistorySearchOptions = {},
): HistorySearchHit[] => {
  const plan = historySearchPlan(text, options);
  const candidates = records.filter(
    (record) =>
      (plan.kinds.size === 0 || plan.kinds.has(record.kind)) &&
      (plan.beforeSeq === undefined || record.seq < plan.beforeSeq),
  );
  const tokenized = candidates.map((record) => ({ record, ...historyRecordTokens(record.text) }));
  return rankHistoryMatches(plan, tokenized, {
    documents: tokenized.length,
    tokens: tokenized.reduce((sum, entry) => sum + entry.tokens.length, 0),
  });
};

export type HistoryCorpus = {
  documents: number;
  tokens: number;
  matching?: number;
  /** Per plan term, how many documents hold it, so each term gets its own IDF. */
  termDocuments?: readonly number[];
};

/** The index already ranked these records (relevance layer over FTS5): keep their order, and keep the ones that miss a literal term. */
export type HistoryRankedOrder = {
  ranked: true;
  /** The lowercased words the relevance layer matched for the query (synonyms, compound parts), marked in snippets. */
  words?: readonly string[];
  /** The seqs that lack some query word; their hits say `related: true`. */
  related?: readonly number[];
};

const densestStart = (marked: ReadonlyMap<number, string>): number => {
  const at = [...marked.keys()].sort((a, b) => a - b);
  const counts = new Map<string, number>();
  let best = at[0] ?? 0;
  let bestDistinct = 0;
  let bestTotal = 0;
  let low = 0;
  for (let high = 0; high < at.length; high += 1) {
    const word = marked.get(at[high]!)!;
    counts.set(word, (counts.get(word) ?? 0) + 1);
    while (at[high]! - at[low]! >= SNIPPET_TOKENS) {
      const gone = marked.get(at[low]!)!;
      const left = counts.get(gone)! - 1;
      if (left) counts.set(gone, left);
      else counts.delete(gone);
      low += 1;
    }
    const total = high - low + 1;
    if (counts.size > bestDistinct || (counts.size === bestDistinct && total > bestTotal)) {
      bestDistinct = counts.size;
      bestTotal = total;
      best = at[low]!;
    }
  }
  return best;
};

/** Where a term's words stand next to each other in a message's words. */
export const historyPhraseAt = (tokens: readonly string[], phrase: readonly string[]): number[] => {
  const found: number[] = [];
  for (let index = 0; index + phrase.length <= tokens.length; index += 1) {
    if (phrase.every((token, offset) => tokens[index + offset] === token)) found.push(index);
  }
  return found;
};

export const rankHistoryMatches = (
  plan: HistorySearchPlan,
  tokenized: ReadonlyArray<{ record: HistoryRecord; raw: RegExpMatchArray[]; tokens: string[] }>,
  corpus: HistoryCorpus,
  order?: HistoryRankedOrder,
): HistorySearchHit[] => {
  const { terms, limit } = plan;
  const related = order?.words?.length ? new Set(order.words) : undefined;
  const relatedSeqs = order?.related?.length ? new Set(order.related) : undefined;
  const withHits = tokenized.map((entry) => ({
    ...entry,
    hits: terms.map((phrase) => historyPhraseAt(entry.tokens, phrase)),
  }));
  let ranked: typeof withHits;
  if (order?.ranked) {
    ranked = withHits;
  } else {
    const matches = withHits.filter((entry) => entry.hits.every((found) => found.length > 0));
    const averageLength = corpus.tokens / Math.max(1, corpus.documents);
    // Holding every record of the corpus, the documents per term can be counted here.
    const whole = tokenized.length === corpus.documents;
    const idfs = terms.map((_, index) => {
      const containing =
        corpus.termDocuments?.[index] ??
        (whole
          ? withHits.reduce((sum, entry) => sum + (entry.hits[index]!.length > 0 ? 1 : 0), 0)
          : (corpus.matching ?? matches.length));
      return historyTermIdf(corpus.documents, Math.min(Math.max(1, corpus.documents), containing));
    });
    const score = (entry: (typeof matches)[number]): number =>
      entry.hits.reduce(
        (sum, found, index) => sum + historyTermScore(idfs[index]!, found.length, entry.tokens.length, averageLength),
        0,
      );
    const scores = new Map(plan.order === "newest" ? [] : matches.map((entry) => [entry, score(entry)]));
    ranked =
      plan.order === "newest"
        ? [...matches].sort((a, b) => b.record.seq - a.record.seq)
        : [...matches].sort((a, b) => scores.get(b)! - scores.get(a)! || b.record.seq - a.record.seq);
  }
  return ranked.slice(0, limit).map((entry) => {
    const exact = entry.hits.every((found) => found.length > 0);
    const marked = new Map<number, string>();
    entry.hits.forEach((found, index) => {
      // A partial winner marks the words the relevance layer matched, not stray stopwords of the query.
      if (!exact && related && terms[index]!.length === 1) return;
      for (const start of found) {
        for (let offset = 0; offset < terms[index]!.length; offset += 1) marked.set(start + offset, `term:${index}`);
      }
    });
    if (related) {
      entry.raw.forEach((token, index) => {
        if (marked.has(index)) return;
        const lower = token[0].toLowerCase();
        const word = /^[a-z0-9]+$/u.test(lower) ? lower : historyTokens(lower)[0];
        if (word !== undefined && related.has(word)) marked.set(index, `word:${word}`);
      });
    }
    // An exact match opens at its first hit; any other opens where the most query words gather.
    const first = marked.size === 0 ? 0 : exact ? Math.min(...marked.keys()) : densestStart(marked);
    const window =
      plan.snippetChars !== undefined
        ? historySnippetWindow(entry.record.text, entry.raw[first]?.index ?? 0, plan.snippetChars)
        : undefined;
    const from = window
      ? Math.max(0, entry.raw.findIndex((token) => (token.index ?? 0) >= window.start))
      : Math.max(0, first - Math.floor(SNIPPET_TOKENS / 3));
    let to = Math.min(entry.raw.length, from + SNIPPET_TOKENS);
    if (window) {
      to = from;
      while (to < entry.raw.length && (entry.raw[to]!.index ?? 0) + entry.raw[to]![0].length <= window.end) to += 1;
      to = Math.max(to, Math.min(entry.raw.length, first + 1));
    }
    const startChar = entry.raw[from]?.index ?? 0;
    const lastToken = entry.raw[to - 1];
    const endChar = lastToken ? (lastToken.index ?? 0) + lastToken[0].length : entry.record.text.length;
    let snippet = "";
    let cursor = startChar;
    for (let index = from; index < to; index += 1) {
      const token = entry.raw[index]!;
      const at = token.index ?? 0;
      snippet += entry.record.text.slice(cursor, at);
      snippet += marked.has(index) ? `[${token[0]}]` : token[0];
      cursor = at + token[0].length;
    }
    if (!entry.raw.length) snippet = entry.record.text.slice(0, plan.snippetChars ?? 200);
    snippet = snippet.replace(/\s+/gu, " ").trim();
    return {
      seq: entry.record.seq,
      kind: entry.record.kind,
      at: new Date(entry.record.createdAtMs).toISOString(),
      turnId: entry.record.turnId,
      snippet: `${startChar > 0 ? "…" : ""}${snippet}${endChar < entry.record.text.length ? "…" : ""}`,
      archived: false,
      ...(relatedSeqs?.has(entry.record.seq) ? { related: true as const } : {}),
    };
  });
};
export type OwnHistoryRow = {
  seq: number;
  kind: "message";
  turnId: string;
  createdAtMs: number;
  role: "user" | "assistant" | "toolResult";
  payload: unknown;
};

export const withoutThinking = (message: object): unknown => {
  const content = (message as { content?: unknown }).content;
  if (!Array.isArray(content)) return message;
  return { ...message, content: content.filter((part) => (part as { type?: unknown } | null)?.type !== "thinking") };
};

export const ownHistoryRecords = (rows: readonly OwnHistoryRow[], readReply: ReplyReader): HistoryRecord[] =>
  rows.flatMap((row) => {
    if (row.role === "toolResult") return [];
    const text = historyMessageText(row.payload, readReply).replace(/\s+/gu, " ").trim();
    const kind = agentHistoryKind(row.role, text);
    return kind && text ? [{ seq: row.seq, kind, turnId: row.turnId, createdAtMs: row.createdAtMs, text }] : [];
  });

export const OWN_READ_RECORDS_MAX = 200;

export type OwnHistoryEngine = {
  search(text: string, options: HistorySearchOptions): unknown;
  read(fromSeq: number, toSeq: number): unknown;
  sql?(query: string, params: readonly unknown[]): unknown;
};

export const answerOwnHistoryWith = (engine: OwnHistoryEngine, args: Record<string, unknown>): unknown => {
  if (args.op === "search") {
    if (typeof args.text !== "string" || !args.text.trim()) throw new Error("history.search requires the text to look for.");
    return engine.search(args.text, historySearchOptions(args.options));
  }
  if (args.op === "read") {
    if (!Number.isSafeInteger(args.fromSeq) || !Number.isSafeInteger(args.toSeq)) {
      throw new Error("history.read requires integer fromSeq and toSeq.");
    }
    return engine.read(args.fromSeq as number, args.toSeq as number);
  }
  if (args.op === "sql") {
    if (typeof args.query !== "string" || !args.query.trim()) throw new Error("history.sql requires a non-empty query string.");
    if (!engine.sql) throw new Error("history.sql is not available for your thread here; use history.search and history.read.");
    return engine.sql(args.query, Array.isArray(args.params) ? args.params : []);
  }
  throw new Error('history query op must be "search", "read" or "sql".');
};

export const historyReadFromEnd = (args: Record<string, unknown>): number => {
  if (args.op !== "read") return 0;
  const back = (value: unknown) => (typeof value === "number" && Number.isSafeInteger(value) && value < 0 ? -value : 0);
  return Math.min(HISTORY_READ_FROM_END_MAX, Math.max(back(args.fromSeq), back(args.toSeq)));
};

export const HISTORY_READ_FROM_END_MAX = 100_000;

export const historyReadRange = <T extends Record<string, unknown>>(args: T, newest: readonly number[]): T => {
  const at = (value: unknown) =>
    typeof value === "number" && value < 0 ? (newest[-value - 1] ?? newest.at(-1) ?? 0) : value;
  return args.op === "read" ? { ...args, fromSeq: at(args.fromSeq), toSeq: at(args.toSeq) } : args;
};

export const answerOwnHistory = (rows: readonly OwnHistoryRow[], args: Record<string, unknown>, readReply: ReplyReader): unknown =>
  answerOwnHistoryWith(
    {
      search: (text, options) => searchHistoryRecords(ownHistoryRecords(rows, readReply), text, options),
      read: (fromSeq, toSeq) => {
        const back = historyReadFromEnd({ op: "read", fromSeq, toSeq });
        if (back > 0) {
          const newest = rows.slice(-back).map((row) => row.seq).reverse();
          ({ fromSeq, toSeq } = historyReadRange({ op: "read", fromSeq, toSeq }, newest));
        }
        const inRange = rows.filter((row) => row.seq >= fromSeq && row.seq <= toSeq);
        return { records: inRange.slice(0, OWN_READ_RECORDS_MAX), complete: inRange.length <= OWN_READ_RECORDS_MAX };
      },
    },
    args,
  );

export type HistoryReadEntry = {
  seq: number;
  role: string;
  at?: string;
  text: string;
};

type ReadEntry = { entry: HistoryReadEntry; kind: HistorySearchKind | null };

const historyEntryOf = (input: unknown, readReply: ReplyReader): ReadEntry | null => {
  if (!input || typeof input !== "object") return null;
  const record = input as Record<string, unknown>;
  if (typeof record.seq !== "number") return null;
  const at =
    typeof record.createdAtMs === "number" && record.createdAtMs > 0
      ? new Date(record.createdAtMs).toISOString()
      : undefined;
  const base = { seq: record.seq, ...(at ? { at } : {}) };
  if (record.kind === "card") {
    const welcome = parseWelcomeCard(record.card);
    if (welcome) return { entry: { ...base, role: "assistant", text: welcomeText(welcomeMarkOf(welcome)) }, kind: "assistant" };
    const card = record.card as { type?: unknown } | undefined;
    return { entry: { ...base, role: "card", text: typeof card?.type === "string" ? card.type : "" }, kind: null };
  }
  if (record.kind !== undefined && record.kind !== "message") return null;
  const payload =
    record.payload && typeof record.payload === "object"
      ? (record.payload as Record<string, unknown>)
      : {};
  const role =
    typeof record.role === "string"
      ? record.role
      : typeof payload.role === "string"
        ? payload.role
        : "unknown";
  const content = Array.isArray(payload.content) ? payload.content : [];
  const calls = content.flatMap((item) => {
    const part = item as { type?: unknown; name?: unknown } | null;
    return part?.type === "toolCall" && typeof part.name === "string" ? [`[tool call: ${part.name}]`] : [];
  });
  const name = typeof payload.toolName === "string" ? `[${payload.toolName} result] ` : "";
  const prose = historyMessageText(payload, readReply).trim();
  const text = [`${name}${prose}`.trim(), ...calls].filter(Boolean).join("\n");
  const kind = !prose
    ? null
    : typeof record.hidden === "boolean"
      ? historySearchKind(role, record.hidden, prose)
      : agentHistoryKind(role, prose);
  return { entry: { ...base, role, text }, kind };
};

export type HistoryReadOptions = {
  kinds?: HistorySearchKind[];
  roles?: string[];
  maxChars?: number;
};

export const HISTORY_READ_MAX_CHARS_MIN = 40;

export const historyReadOptions = (value: unknown): HistoryReadOptions => {
  const raw = value && typeof value === "object" ? (value as Record<string, unknown>) : {};
  const list = (field: unknown): string[] | undefined =>
    Array.isArray(field)
      ? field.filter((item): item is string => typeof item === "string" && item.trim() !== "").map((item) => item.trim())
      : typeof field === "string" && field.trim()
        ? [field.trim()]
        : undefined;
  const asked = list(raw.kinds);
  const kinds = asked ? historySearchKinds({ kinds: asked }) : undefined;
  if (asked && asked.length > 0 && kinds && kinds.length < asked.length) {
    throw new Error(`history.read kinds are ${HISTORY_SEARCH_KINDS.join(", ")}.`);
  }
  const roles = list(raw.roles);
  const maxChars =
    typeof raw.maxChars === "number" && Number.isFinite(raw.maxChars)
      ? Math.max(HISTORY_READ_MAX_CHARS_MIN, Math.floor(raw.maxChars))
      : undefined;
  return {
    ...(kinds && kinds.length > 0 ? { kinds } : {}),
    ...(roles && roles.length > 0 ? { roles } : {}),
    ...(maxChars !== undefined ? { maxChars } : {}),
  };
};

const clipped = (text: string, maxChars: number | undefined): string =>
  maxChars === undefined || text.length <= maxChars
    ? text
    : `${text.slice(0, maxChars)}… [${text.length - maxChars} more chars]`;

export const historyReadView = (result: unknown, options: HistoryReadOptions, readReply: ReplyReader): unknown => {
  const rows = Array.isArray(result)
    ? result
    : result && typeof result === "object" && Array.isArray((result as { records?: unknown }).records)
      ? ((result as { records: unknown[] }).records)
      : null;
  if (!rows) return result;
  const read = rows.map((row) => historyEntryOf(row, readReply)).filter((entry): entry is ReadEntry => entry !== null);
  const kinds = options.kinds?.length ? new Set<string>(options.kinds) : undefined;
  const roles = options.roles?.length ? new Set(options.roles) : undefined;
  const kept = read.filter(
    ({ entry, kind }) => (!kinds || (kind !== null && kinds.has(kind))) && (!roles || roles.has(entry.role)),
  );
  const records = kept.map(({ entry }) => ({ ...entry, text: clipped(entry.text, options.maxChars) }));
  if (Array.isArray(result)) return records;
  const rest = result as { complete?: unknown; missingBelowSeq?: unknown; status?: unknown; copy?: unknown };
  const omitted = read.length - kept.length;
  const readThrough = read.reduce((max, { entry }) => Math.max(max, entry.seq), -1);
  return {
    records,
    ...(omitted > 0 ? { omitted } : {}),
    ...(rest.complete === false ? { complete: false } : {}),
    ...(rest.complete === false && readThrough >= 0 ? { nextSeq: readThrough + 1 } : {}),
    ...(typeof rest.missingBelowSeq === "number" ? { missingBelowSeq: rest.missingBelowSeq } : {}),
    ...(typeof rest.status === "string" ? { status: rest.status } : {}),
    ...(typeof rest.copy === "string" ? { copy: rest.copy } : {}),
  };
};
