import { withoutSentences } from "./erased-sentences.js";

/**
 * Finds what is left of erased messages in the ones that stay: a search result that quotes a report, or a reply that
 * repeats one. A quote is a run of words it shares with the erased text, whatever the case, punctuation, line breaks,
 * JSON escapes or marks around them. Runs are kept as numbers, in memory, for as long as one erase looks.
 */

/** A run is this long: 8 words, or as many characters as say about the same in writing that has no spaces. */
export const ERASED_RUN = 96;
const WORD = 1;
const HAN = 2;
const KANA = 3;
const SOUTHEAST_ASIAN = 4;
/** By class: 8 words, 12 Chinese characters, 16 kana, 32 characters of Thai, Lao, Khmer or Burmese. */
const WEIGHT = [0, ERASED_RUN / 8, ERASED_RUN / 12, ERASED_RUN / 16, ERASED_RUN / 32] as const;
/** The longest run in pieces, rounded up to a power of two. */
const RING = 64;

const LETTER = /[\p{L}\p{N}\p{M}]/u;
const classes = new Uint8Array(0x10000).fill(255);
const classify = (code: number): number => {
  if ((code >= 0xd840 && code <= 0xd87f) || (code >= 0x3400 && code <= 0x9fff) || (code >= 0xf900 && code <= 0xfaff)) return HAN;
  if (code >= 0xd800 && code <= 0xdfff) return 0;
  if (!LETTER.test(String.fromCharCode(code))) return 0;
  if ((code >= 0x3040 && code <= 0x30ff) || (code >= 0x31f0 && code <= 0x31ff) || (code >= 0xff66 && code <= 0xff9f)) return KANA;
  if ((code >= 0x0e00 && code <= 0x0eff) || (code >= 0x1000 && code <= 0x109f) || (code >= 0x1780 && code <= 0x17ff)) return SOUTHEAST_ASIAN;
  return WORD;
};

const B1 = 0x01000193;
const B2 = 0x2c1b3c6d;
const powers = (base: number) => {
  const list = new Int32Array(RING + 1);
  list[0] = 1;
  for (let at = 1; at <= RING; at += 1) list[at] = Math.imul(list[at - 1]!, base);
  return list;
};
const P1 = powers(B1);
const P2 = powers(B2);

type Piece = (a: number, b: number, start: number, end: number, weight: number) => void;

/** Calls `piece` with each word of `text`, or each character where words aren't set apart, as two hashes. */
const eachPiece = (text: string, piece: Piece): void => {
  const length = text.length;
  for (let at = 0; at < length; ) {
    let code = text.charCodeAt(at);
    if (code === 92) {
      // An escape from a quote inside JSON: what it stands for separates words. A letter written as \uXXXX isn't read.
      while (at < length && text.charCodeAt(at) === 92) at += 1;
      const next = text.charCodeAt(at);
      if (next === 110 || next === 114 || next === 116) at += 1;
      continue;
    }
    let kind = classes[code]!;
    if (kind === 255) kind = classes[code] = classify(code);
    if (kind === 0) {
      at += 1;
      continue;
    }
    const start = at;
    let a = 0x811c9dc5 | 0;
    let b = 0x9e3779b9 | 0;
    do {
      if (code >= 65 && code <= 90) code |= 32;
      else if (code > 127) code = text[at]!.toLowerCase().charCodeAt(0);
      a = Math.imul(a ^ code, 0x01000193);
      b = Math.imul(b ^ code, 0x5bd1e995);
      b ^= b >>> 15;
      at += 1;
      if (kind !== WORD || at >= length) break;
      code = text.charCodeAt(at);
      const next = classes[code]!;
      if ((next === 255 ? (classes[code] = classify(code)) : next) !== WORD) break;
    } while (true);
    piece(a, b, start, at, WEIGHT[kind]!);
  }
};

const key = (a: number, b: number): number => (a >>> 0) * 0x200000 + (b >>> 11);

/** Calls `found` with each run of `text` and where it starts and ends. */
const eachRun = (text: string, found: (run: number, start: number, end: number) => void): void => {
  const one = new Int32Array(RING);
  const two = new Int32Array(RING);
  const starts = new Int32Array(RING);
  const weights = new Uint8Array(RING);
  let first = 0;
  let count = 0;
  let weight = 0;
  let h1 = 0;
  let h2 = 0;
  eachPiece(text, (a, b, start, end, heavy) => {
    const slot = (first + count) & (RING - 1);
    one[slot] = a;
    two[slot] = b;
    starts[slot] = start;
    weights[slot] = heavy;
    count += 1;
    weight += heavy;
    h1 = (Math.imul(h1, B1) + a) | 0;
    h2 = (Math.imul(h2, B2) + b) | 0;
    while (weight >= ERASED_RUN) {
      found(key(h1, h2), starts[first]!, end);
      count -= 1;
      h1 = (h1 - Math.imul(one[first]!, P1[count]!)) | 0;
      h2 = (h2 - Math.imul(two[first]!, P2[count]!)) | 0;
      weight -= weights[first]!;
      first = (first + 1) & (RING - 1);
    }
  });
};

const LIST_MARK = /^\s*(?:>\s*)*(?:[-*+•·]|\d{1,3}[.)、])\s+/u;
/** A line too short to hold a run but at least half as long, as its pieces. */
const shortLine = (line: string): number[] | undefined => {
  const pieces: number[] = [];
  let weight = 0;
  eachPiece(line.replace(LIST_MARK, ""), (a, b, _start, _end, heavy) => {
    weight += heavy;
    if (weight < ERASED_RUN) pieces.push(key(a, b));
  });
  return weight >= ERASED_RUN / 2 && weight < ERASED_RUN ? pieces : undefined;
};

const normal = (text: string): string => (/[\u0300-\u036f\uff01-\uff5e]/u.test(text) ? text.normalize("NFKC") : text);

export class ErasedRuns {
  /** Each run and the place of the first erased message that has it. */
  private readonly runs = new Map<number, number>();
  /** The short lines of erased messages, by how each begins: a reply that says one again says it as a line. */
  private readonly lines = new Map<number, Array<{ pieces: number[]; place: number }>>();
  /** What of it the person said again since, at the time they did: what was written from then on quotes them. */
  private said?: ErasedRuns;
  private readAt = -Infinity;

  get size(): number {
    return this.runs.size + this.lines.size;
  }

  /** Text that was erased, from the message at `place`. */
  add(text: string, place: number): void {
    eachRun(normal(text), (run) => {
      const known = this.runs.get(run);
      if (known === undefined || place < known) this.runs.set(run, place);
    });
    for (const line of normal(text).split("\n")) {
      const pieces = shortLine(line);
      if (!pieces) continue;
      const known = this.lineOf(pieces);
      if (known) known.place = Math.min(known.place, place);
      else this.lines.set(pieces[0]!, [...(this.lines.get(pieces[0]!) ?? []), { pieces, place }]);
    }
  }

  private lineOf(pieces: readonly number[] | undefined): { pieces: number[]; place: number } | undefined {
    return pieces && this.lines.get(pieces[0]!)?.find((line) => line.pieces.length === pieces.length && line.pieces.every((piece, at) => piece === pieces[at]));
  }

  /**
   * Text that stays and says some of the same by itself: what the person wrote (no `place`), or what came before the
   * erased message and wasn't erased. Runs it has are no sign of a quote.
   */
  excuse(text: string, place = -1): void {
    this.eachSaid(
      text,
      (run, erased) => {
        if (place < erased) this.runs.delete(run);
      },
      (line) => {
        if (place >= line.place) return;
        const left = (this.lines.get(line.pieces[0]!) ?? []).filter((other) => other !== line);
        if (left.length > 0) this.lines.set(line.pieces[0]!, left);
        else this.lines.delete(line.pieces[0]!);
      },
    );
  }

  /** Adds to `said` what of this the person says in `text`, written at `time`. */
  noteSaid(text: string, time: number, said: ErasedRuns): void {
    const one = new ErasedRuns();
    this.eachSaid(
      text,
      (run) => one.runs.set(run, time),
      ({ pieces }) => one.lines.set(pieces[0]!, [...(one.lines.get(pieces[0]!) ?? []), { pieces, place: time }]),
    );
    if (one.size > 0) said.join(one);
  }

  /** Takes what the person said again into account, for what is read `at` a time. */
  withSaid(said: ErasedRuns | undefined): this {
    this.said = said;
    return this;
  }

  /** What is read from here on was written at `time`. */
  at(time: number): this {
    this.readAt = time;
    return this;
  }

  private isErased(run: number): boolean {
    return this.runs.has(run) && !((this.said?.runs.get(run) ?? Infinity) <= this.readAt);
  }

  private isErasedLine(pieces: readonly number[] | undefined): boolean {
    return this.lineOf(pieces) !== undefined && !((this.said?.lineOf(pieces)?.place ?? Infinity) <= this.readAt);
  }

  private eachSaid(text: string, found: (run: number, place: number) => void, foundLine: (line: { pieces: number[]; place: number }) => void): void {
    if (this.size === 0) return;
    const read = normal(text);
    if (this.runs.size > 0) eachRun(read, (run) => {
      const erased = this.runs.get(run);
      if (erased !== undefined) found(run, erased);
    });
    if (this.lines.size === 0) return;
    // Anywhere in it, not only as a line of its own.
    let open: Array<{ line: { pieces: number[]; place: number }; next: number }> = [];
    eachPiece(read, (a, b) => {
      const piece = key(a, b);
      if (open.length > 0) open = open.filter((seen) => seen.line.pieces[seen.next++] === piece);
      for (const line of this.lines.get(piece) ?? []) open.push({ line, next: 1 });
      for (const { line, next } of open) if (next === line.pieces.length) foundLine(line);
    });
  }

  /** Everything it holds, for an erase that goes on in a later request. */
  toJSON(): unknown {
    return { runs: [...this.runs].flat(), lines: [...this.lines.values()].flat() };
  }

  static fromJSON(saved: unknown): ErasedRuns {
    const { runs = [], lines = [] } = (saved ?? {}) as { runs?: number[]; lines?: Array<{ pieces: number[]; place: number }> };
    const all = new ErasedRuns();
    for (let at = 0; at < runs.length; at += 2) all.runs.set(runs[at]!, runs[at + 1]!);
    for (const line of lines) all.lines.set(line.pieces[0]!, [...(all.lines.get(line.pieces[0]!) ?? []), line]);
    return all;
  }

  /** The same, with each place turned into another kind of number. */
  placed(place: (known: number) => number): ErasedRuns {
    const all = new ErasedRuns();
    for (const [run, known] of this.runs) all.runs.set(run, place(known));
    for (const [piece, lines] of this.lines) all.lines.set(piece, lines.map((line) => ({ pieces: line.pieces, place: place(line.place) })));
    return all;
  }

  /** Adds another erase's, or another chat's; the earlier place counts. */
  join(other: ErasedRuns): void {
    for (const [run, place] of other.runs) this.runs.set(run, Math.min(place, this.runs.get(run) ?? Infinity));
    for (const { pieces, place } of [...other.lines.values()].flat()) {
      const known = this.lineOf(pieces);
      if (known) known.place = Math.min(known.place, place);
      else this.lines.set(pieces[0]!, [...(this.lines.get(pieces[0]!) ?? []), { pieces, place }]);
    }
  }

  /** Only the runs these texts have, so that looking for excuses is about little. */
  within(texts: Iterable<string>): ErasedRuns {
    const some = new ErasedRuns();
    for (const text of texts) eachRun(normal(text), (run) => {
      const place = this.runs.get(run);
      if (place !== undefined) some.runs.set(run, place);
    });
    for (const [piece, lines] of this.lines) some.lines.set(piece, lines.map((line) => ({ ...line })));
    return some.withSaid(this.said);
  }

  quotes(text: string): boolean {
    let quoted = false;
    if (this.runs.size > 0) eachRun(normal(text), (run) => {
      quoted ||= this.isErased(run);
    });
    return quoted;
  }

  /**
   * The same text with `notice` for the sentences that hold part of a quote, or for the whole line where its sentences
   * can't be told apart; undefined without any. Every other line and sentence stays as written.
   */
  without(text: string, notice: string): { text: string; lines: string[] } | undefined {
    if (this.size === 0) return undefined;
    const written = text.split("\n");
    // Read a line at a time, so that the lines read are the lines written.
    const read = written.map(normal).join("\n");
    const ranges: Array<[number, number]> = [];
    eachRun(read, (run, start, end) => {
      if (!this.isErased(run)) return;
      const last = ranges[ranges.length - 1];
      if (last && start <= last[1]) last[1] = Math.max(last[1], end);
      else ranges.push([start, end]);
    });
    if (ranges.length === 0 && this.lines.size === 0) return undefined;
    const out: string[] = [];
    const lines: string[] = [];
    let range = 0;
    let fence = "";
    for (let from = 0, at = 0; from <= read.length; at += 1) {
      const next = read.indexOf("\n", from);
      const to = next < 0 ? read.length : next;
      while (range < ranges.length && ranges[range]![1] <= from) range += 1;
      const line = written[at]!;
      const inCode = fence !== "";
      const mark = /^\s*(`{3,}|~{3,})/u.exec(line)?.[1];
      if (mark && !fence) fence = mark;
      else if (mark?.startsWith(fence) && fence) fence = "";
      const short = this.lines.size > 0 && this.isErasedLine(shortLine(read.slice(from, to)));
      if (short || (range < ranges.length && ranges[range]![0] < to)) {
        const base = from;
        const quoted = (start: number, end: number): boolean => {
          if (short) return true;
          for (let each = range; each < ranges.length && ranges[each]![0] < base + end; each += 1) if (ranges[each]![1] > base + start) return true;
          return false;
        };
        const kept = withoutSentences(line, notice, read.startsWith(line, from) ? (part) => part : (part) => part.normalize("NFKC"), quoted, inCode);
        lines.push(kept.gone);
        // Lines in a row that went whole share one notice.
        if (!isOnly(kept.text, notice) || !isOnly(out[out.length - 1], notice)) out.push(kept.text);
      } else out.push(line);
      from = to + 1;
    }
    return lines.length > 0 ? { text: out.join("\n"), lines } : undefined;
  }
}

/** Whether a line says nothing but the notice, with or without a list's marker. */
const isOnly = (line: string | undefined, notice: string): boolean =>
  line !== undefined && line.endsWith(notice) && !/\p{L}|\p{N}{4}/u.test(line.slice(0, -notice.length));

type Part = Record<string, unknown> & { type?: unknown };
type StoredMessage = { role?: unknown; content?: unknown } & Record<string, unknown>;

/** What one erase looks for in the messages that stay. */
export type ErasedMarks = {
  runs: ErasedRuns;
  /** The agent threads whose reports were erased: all start with `prefix`. */
  threads: { prefix: string; erased(threadId: string): boolean };
  /** The erased messages' numbers, by when each was written: a search hit names both. */
  places: ReadonlyMap<string, number>;
};

/**
 * What an erase in one chat looks for elsewhere: in the person's other chats, and in what helpers kept. It holds no text,
 * only the runs as numbers, each at the time its message was written, and the erased messages' numbers by their times.
 */
export type ErasedQuotesList = { runs: unknown; places: Array<[string, number]>; /** When the first of them was written. */ from: number };

/** A finished erase's list as its chat keeps it, with the helpers whose reports were erased. Without ids, nothing is matched by name. */
export type KeptErasedQuotes = { erasedAt: number; quotes: ErasedQuotesList; threadPrefix: string; threadIds: string[] | null };

/** When a stored message was written: what it says itself, or else when it was stored. A computer stores one later. */
export const writtenTime = (message: unknown, stored: number): number => {
  const said = (message as { timestamp?: unknown } | null)?.timestamp;
  return typeof said === "number" && said > 0 && said < stored ? said : stored;
};

export const parseErasedQuotesList = (value: unknown): ErasedQuotesList | undefined => {
  const { runs, places, from } = (value ?? {}) as Partial<ErasedQuotesList>;
  return runs && typeof runs === "object" && Array.isArray(places) && typeof from === "number" && Number.isFinite(from) ? { runs, places, from } : undefined;
};

export const ERASED_RESULT_NOTICE = "[This result was removed: it quoted something the user erased.]";
export const ERASED_PASSAGE_NOTICE = "[Removed: this quoted something you erased.]";

const partsOf = (content: unknown): Part[] =>
  typeof content === "string"
    ? [{ type: "text", text: content }]
    : Array.isArray(content)
      ? content.filter((part): part is Part => Boolean(part) && typeof part === "object")
      : [];

const SYSTEM_NOTE = /<system-reminder>[\s\S]*?(?:<\/system-reminder>|$)/gu;
const REPORT_HEADER = /^(?:\[(?:Agent|Task|Subagent) [^\]\n]{1,60}\][^\n]*|(?:thread_id|description|agent_state|presentation|routing):[^\n]*)$/gmu;
const textOf = (message: StoredMessage): string =>
  partsOf(message.content)
    .flatMap((part) => (part.type === "text" && typeof part.text === "string" ? [part.text] : []))
    .join("\n")
    .replace(SYSTEM_NOTE, "");

/** What a report says itself, without the lines every report has. */
export const erasedReportText = (message: unknown): string => textOf(message as StoredMessage).replace(REPORT_HEADER, "").replace(/^(?:result|error):/mu, "");

/** What the person wrote in a message of theirs; nothing for one Stella put there, like an agent's report. */
export const personText = (message: unknown): string => {
  const stored = message as StoredMessage | null;
  if (stored?.role !== "user" || stored.agentReport) return "";
  const parts = partsOf(stored.content);
  if (parts.some((part) => (part.stella as { agentReport?: unknown } | undefined)?.agentReport)) return "";
  const text = textOf(stored);
  return /^\s*(?:\[(?:Agent|Task|Subagent) [^\]\n]{1,60}\]|<agent-message\b|\[Context handoff\])/u.test(text) ? "" : text;
};

/** Whether a message that stands as the user's is an agent's: another agent's report. One a helper was sent doesn't show it. */
export const isWrittenByAgent = (message: unknown): boolean => {
  const stored = message as StoredMessage | null;
  return stored?.role === "user" && textOf(stored).trim() !== "" && personText(stored) === "";
};

const THREAD_ID = /[\w-]{1,255}/uy;
const WRITTEN_AT = /\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z/gu;

/** Whether text a tool gave back names an erased report: its thread, or its number together with its time. */
export const namesErased = (text: string, marks: Pick<ErasedMarks, "threads" | "places">): boolean => {
  if (marks.places.size > 0) {
    for (const [at] of text.matchAll(WRITTEN_AT)) {
      const place = marks.places.get(at);
      if (place !== undefined && new RegExp(`(?<!\\d)${place}(?!\\d)`, "u").test(text)) return true;
    }
  }
  const { prefix, erased } = marks.threads;
  for (let at = text.indexOf(prefix); at >= 0; at = text.indexOf(prefix, at + prefix.length)) {
    THREAD_ID.lastIndex = at;
    if (erased(THREAD_ID.exec(text)![0])) return true;
  }
  return false;
};

const withoutIn = (value: unknown, runs: ErasedRuns, taken: string[]): unknown => {
  if (typeof value === "string") {
    const kept = runs.without(value, ERASED_PASSAGE_NOTICE);
    if (!kept) return value;
    taken.push(...kept.lines);
    return kept.text;
  }
  if (Array.isArray(value)) return value.map((item) => withoutIn(item, runs, taken));
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, withoutIn(item, runs, taken)]));
  return value;
};

/** Any other stored record without the sentences that quote something erased, or undefined when it has none. */
export const withoutQuotedLines = <T>(value: T, marks: Pick<ErasedMarks, "runs">): T | undefined => {
  const taken: string[] = [];
  const kept = withoutIn(value, marks.runs, taken);
  return taken.length > 0 ? (kept as T) : undefined;
};

/** A signature that only names where plain reasoning came from, or an OpenAI message's id. */
const PLAIN_SIGNATURE = /^(?:[a-z_]{1,40}$|msg_|\{"v":1,)/u;
const isSealed = (signature: unknown): boolean => typeof signature === "string" && signature.trim() !== "" && !PLAIN_SIGNATURE.test(signature);
/** Whether part of a reply's thinking is kept in a form only its model's maker can read. */
const holdsSealedThinking = (part: Part): boolean =>
  (part.type === "thinking" && (part.redacted === true || isSealed(part.thinkingSignature))) || isSealed(part.textSignature) || isSealed(part.thoughtSignature);

/** The reply as another model's: without its thinking and signatures, which are only good for the reply as it was. */
export const withoutThinking = (stored: StoredMessage, content: Part[]): StoredMessage => {
  const { responseId: _, ...rest } = stored;
  return {
    ...rest,
    api: "stella-erased",
    content: content.flatMap((part) => {
      if (part.type === "thinking") return [];
      const { textSignature: _text, thoughtSignature: _thought, ...kept } = part;
      return [kept];
    }),
  };
};

/**
 * A stored message without what it quotes of something erased, and the passages that went; undefined when nothing has to
 * go. A tool's result goes whole. In a reply only the sentences that quote go, with the thinking behind it. One `after` the
 * erased message was written with it in view, so thinking in it that can't be read goes as well. What the person wrote is
 * never changed: `byAgent` says who wrote a message that stands as the user's, where the caller knows better than its text.
 */
export const withoutErasedQuotes = <T>(message: T, marks: ErasedMarks, after = false, byAgent?: boolean): { message: T; taken: string[] } | undefined => {
  const stored = message as StoredMessage | null;
  if (stored?.role === "user") {
    if (!(byAgent ?? isWrittenByAgent(stored))) return undefined;
    const taken: string[] = [];
    const content =
      typeof stored.content === "string"
        ? withoutIn(stored.content, marks.runs, taken)
        : partsOf(stored.content).map((part) => (part.type === "text" ? { ...part, text: withoutIn(part.text, marks.runs, taken) } : part));
    return taken.length > 0 ? { message: { ...stored, content } as T, taken } : undefined;
  }
  if (stored?.role === "toolResult") {
    const { details, ...rest } = stored;
    const text = partsOf(stored.content).map((part) => (typeof part.text === "string" ? part.text : "")).join("\n");
    const all = details === undefined ? text : `${text}\n${JSON.stringify(details)}`;
    if (!marks.runs.quotes(all) && !namesErased(all, marks)) return undefined;
    return { message: { ...rest, content: [{ type: "text", text: ERASED_RESULT_NOTICE }] } as T, taken: [all] };
  }
  if (stored?.role !== "assistant") return undefined;
  const taken: string[] = [];
  const parts = partsOf(stored.content);
  const content = parts.map((part): Part =>
    part.type === "text"
      ? { ...part, text: withoutIn(part.text, marks.runs, taken) }
      : part.type === "toolCall"
        ? { ...part, arguments: withoutIn(part.arguments, marks.runs, taken) }
        : // Thinking that quotes one goes too, with all of the reply's thinking.
          part.type === "thinking"
          ? { ...part, thinking: withoutIn(part.thinking, marks.runs, taken) }
          : part,
  );
  if (taken.length === 0 && !(after && parts.some(holdsSealedThinking))) return undefined;
  return { message: withoutThinking(stored, content) as T, taken };
};
/** The same for a stored pi entry, which holds its message in `model`. */
export const withoutQuotes = (record: unknown, marks: ErasedMarks, after = false, byAgent?: boolean): unknown => {
  const entry = record as { kind?: unknown; model?: unknown[] } | null;
  if ((entry?.kind !== "pi.assistant" && entry?.kind !== "pi.tool-result" && entry?.kind !== "pi.user") || !Array.isArray(entry.model)) return undefined;
  let found = false;
  const model = entry.model.map((message) => {
    const kept = withoutErasedQuotes(message, marks, after, byAgent);
    found ||= kept !== undefined;
    return kept ? kept.message : message;
  });
  if (!found) return undefined;
  const { data } = entry as { data?: { diagnostics?: unknown } };
  return { ...entry, model, ...(data?.diagnostics ? { data: { ...data, diagnostics: [] } } : {}) };
};
