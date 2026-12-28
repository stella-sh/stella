/**
 * Ranking for the Files search ("Search anything"): exact name and path matches first, exactly as
 * the plain substring filter found them, then a zero-neural additive layer over file names, folder
 * paths and file types that finds files described in other words. It is the approach of
 * `history.search`'s relevance layer (packages/agent/src/storage/history-additive.ts) sized for a
 * file list: no model weights, no vector store, nothing on disk. The index lives in memory with the
 * list it was built from and is rebuilt when the list changes.
 *
 * Tiers, highest first:
 *  4  the file name is the query (with or without its extension)
 *  3  the file name contains the query
 *  2  the name and path together contain the query (the old filter, unchanged)
 *  1  every query word is in the name or path as a word, a compound part or (last word) a prefix
 *  0  related: per-term IDF BM25+ over synonyms, file-type bridges, compound joins and splits and a
 *     co-occurrence (PMI) graph learned from the list itself. A related file must hold, literally or
 *     through a strong synonym or file type, words carrying at least half of the query's weight, a
 *     word no file uses counting as the rarest; so a query about something that isn't there shows
 *     nothing related rather than every file sharing one of its common words.
 * A name typed whole (one token with a number or joined by - _ . /, like "Invoice-1042" or
 * "use-backend-view") that some name contains wants that file: no related files then.
 * Within tiers 4 to 2 a match at the start of the name or of a word goes first; within 1 and 0 the
 * additive score decides. Ties keep the input order (newest first).
 */

export type FileSearchDoc = {
  /** The name shown to the user. */
  name: string;
  /** Drive path or computer path, when there is one. */
  path?: string | null;
  /** The folder holding it, for a list that keeps folder and name apart (used when there is no `path`). */
  folder?: string | null;
  /** Its extension, for a list whose names leave it out. */
  extension?: string | null;
  contentType?: string | null;
  /** The display kind (image, pdf, office-spreadsheet, …). */
  kind?: string | null;
};

export type FileSearchHit = { index: number; tier: number; score: number };

type Posting = { docs: number[]; tf: number[] };

export type FileSearchIndex = {
  readonly size: number;
  readonly haystacks: readonly string[];
  readonly names: readonly string[];
  readonly bases: readonly string[];
  readonly postings: ReadonlyMap<string, Posting>;
  readonly docTerms: readonly (readonly string[])[];
  readonly lengths: Float32Array;
  /** Each file's type (image, pdf, sheet, …), or null. */
  readonly types: readonly (string | null)[];
  readonly avgLength: number;
  readonly vocabulary: readonly string[];
  /** Co-occurrence neighbours, learned per term on first use. */
  readonly neighbors: Map<string, Expansion[]>;
};

const NAME_WEIGHT = 1;
const FOLDER_WEIGHT = 0.55;
const TYPE_WEIGHT = 0.6;
const K1 = 1.2;
const B = 0.5;
const BM25_DELTA = 0.4;
const MAX_FOLDER_SEGMENTS = 4;
const PMI_NEIGHBORS = 4;
const PMI_SAMPLE = 600;
const PREFIX_MAX = 24;
/** An alternative at least this strong stands in for its query word when gating related files. */
const STRONG = 0.6;
/** Share of the query's weight a related file must hold through strong alternatives. */
const RELATED_FLOOR = 0.5;

const STOP = new Set(
  (
    "a an the of in on at to from into for with by as and or is was are it its that this those these i my me mine we our " +
    "you your what which where when how find show get open search look looking all any some file files folder called named about please"
  ).split(" "),
);

const WORDS = /[\p{L}\p{N}]+/gu;
const MARKS = /\p{M}+/gu;
const NON_ASCII = /[^\x00-\x7f]/;

const stem = (word: string): string => {
  let w = word;
  if (!/^[a-z]{4,}$/.test(w)) return w;
  if (/ies$/.test(w) && w.length > 4) w = `${w.slice(0, -3)}y`;
  else if (/(ches|shes|sses|xes|zes)$/.test(w)) w = w.slice(0, -2);
  else if (/s$/.test(w) && !/(ss|us|is)$/.test(w)) w = w.slice(0, -1);
  if (/ating$/.test(w)) w = w.slice(0, -3);
  else if (w.length > 5 && /ing$/.test(w)) w = w.slice(0, -3).replace(/([bdgmnprt])\1$/, "$1");
  else if (w.length > 4 && /ed$/.test(w)) w = w.slice(0, -2).replace(/([bdgmnprt])\1$/, "$1");
  return w;
};

/** Words of a name or path: lowercased, accents folded, camelCase / snake_case / kebab-case / digits split. */
const wordsOf = (text: string): { whole: string[]; parts: string[][] } => {
  const whole: string[] = [];
  const parts: string[][] = [];
  const raw = text.match(WORDS) ?? [];
  for (const token of raw) {
    const pieces = token
      .replace(/([\p{Ll}\p{N}])(\p{Lu})/gu, "$1 $2")
      .replace(/(\p{Lu})(\p{Lu}\p{Ll})/gu, "$1 $2")
      .replace(/(\p{L}{3,})(\p{N}{2,})/gu, "$1 $2")
      .replace(/(\p{N}{2,})(\p{L}{3,})/gu, "$1 $2")
      .split(" ");
    let lower = token.toLowerCase();
    if (NON_ASCII.test(lower)) lower = lower.normalize("NFKD").replace(MARKS, "");
    whole.push(lower);
    parts.push(
      pieces.length > 1
        ? pieces.map((piece) => {
            const p = piece.toLowerCase();
            return NON_ASCII.test(p) ? p.normalize("NFKD").replace(MARKS, "") : p;
          })
        : [],
    );
  }
  return { whole, parts };
};

// ---- File types -------------------------------------------------------------------------------

const TYPE_BY_EXTENSION: Record<string, string> = {};
for (const [type, list] of Object.entries({
  image: "png jpg jpeg gif webp heic heif bmp tif tiff svg avif ico raw dng",
  video: "mp4 mov webm mkv avi m4v mpg mpeg",
  audio: "mp3 wav m4a aac flac ogg opus aiff",
  pdf: "pdf",
  doc: "doc docx odt rtf pages",
  sheet: "xls xlsx xlsm csv tsv ods numbers",
  slides: "ppt pptx key odp",
  page: "html htm",
  text: "txt md markdown",
  code: "js mjs cjs ts tsx jsx py rs go java c cc cpp h hpp rb php swift kt json yaml yml toml sh css scss sql",
  archive: "zip tar gz tgz rar 7z bz2 xz dmg iso",
})) {
  for (const ext of list.split(" ")) TYPE_BY_EXTENSION[ext] = type;
}

const TYPE_BY_KIND: Record<string, string> = {
  image: "image",
  video: "video",
  audio: "audio",
  pdf: "pdf",
  "office-document": "doc",
  "office-spreadsheet": "sheet",
  "office-slides": "slides",
  canvas: "page",
  url: "page",
  markdown: "text",
  text: "text",
  "source-diff": "code",
};

const typeOf = (ext: string, contentType: string | null | undefined, kind: string | null | undefined): string | null => {
  if (ext && TYPE_BY_EXTENSION[ext]) return TYPE_BY_EXTENSION[ext]!;
  const ct = (contentType ?? "").toLowerCase();
  if (ct.startsWith("image/")) return "image";
  if (ct.startsWith("video/")) return "video";
  if (ct.startsWith("audio/")) return "audio";
  if (ct.includes("pdf")) return "pdf";
  if (ct.includes("spreadsheet") || ct.includes("excel") || ct.includes("csv")) return "sheet";
  if (ct.includes("presentation") || ct.includes("powerpoint")) return "slides";
  if (ct.includes("wordprocessing") || ct.includes("msword")) return "doc";
  if (ct.includes("html")) return "page";
  return (kind && TYPE_BY_KIND[kind]) || null;
};

const typeTerm = (type: string) => `~${type}`;

// ---- Lexicon -----------------------------------------------------------------------------------

export type Expansion = { term: string; weight: number };
const LEXICON = new Map<string, Map<string, number>>();
/**
 * Phrase targets, and whether a target only counts on a paper-like file: the phrases name documents,
 * and their targets are also everyday tags in other files' names (a form code such as "w4" or "k1"
 * in a song or benchmark file, "ticket" or "presentation" in source code).
 */
const PHRASES = new Map<string, Map<string, { weight: number; paper: boolean }>>();
const PAPER_TYPES = new Set(["pdf", "image", "doc", "sheet", "slides", "text", "page"]);

const link = (from: string, to: string, weight: number) => {
  let m = LEXICON.get(from);
  if (!m) LEXICON.set(from, (m = new Map()));
  if ((m.get(to) ?? 0) < weight) m.set(to, weight);
};
const group = (line: string, weight: number) => {
  const items = [...new Set(line.split(" ").map(stem))];
  for (const a of items) for (const b of items) if (a !== b) link(a, b, weight);
};
const toType = (line: string, type: string, weight: number) => {
  for (const word of line.split(" ")) link(stem(word), typeTerm(type), weight);
};
const phrase = (words: string, targets: string, weight: number, paper = true) => {
  const key = words.split(" ").map(stem).join(" ");
  let m = PHRASES.get(key);
  if (!m) PHRASES.set(key, (m = new Map()));
  for (const t of targets.split(" ")) m.set(stem(t), { weight, paper });
};

for (const line of [
  "picture photo image screenshot pic pics img photograph snapshot snap selfie",
  "slide slides deck presentation pptx ppt keynote",
  "spreadsheet sheet excel xlsx xls workbook",
  "receipt invoice bill",
  "resume cv",
  "contract agreement nda",
  "paystub payslip payroll",
  "video movie clip film footage",
  "song music track tune",
  "audio sound",
  "notes note memo",
  "manual guide handbook instructions",
  "logo icon",
  "diagram chart graph plot",
  "wallpaper background",
  "itinerary booking reservation",
  "doc docx document",
  "webpage website site",
  "archive zip",
  "id identification",
  "taxes tax",
  "budget expenses spending",
  "screen display",
  "draft rough",
]) group(line, 0.8);

for (const line of [
  "receipt purchase order payment",
  "invoice billing payment quote estimate",
  "statement bank account",
  "passport license licence id",
  "insurance claim policy",
  "medical health doctor",
  "certificate diploma transcript",
  "ticket boarding flight itinerary",
  "report summary analysis",
  "proposal pitch",
  "agenda minutes meeting",
  "mockup design wireframe",
  "recording video audio",
  "voice memo audio",
  "podcast audio episode",
  "presentation talk pitch",
  "spreadsheet table data csv",
  "budget finance financial",
  "salary payroll wage income",
  "lease rental rent",
  "letter cover",
  "photo camera",
  "screenshot capture",
]) group(line, 0.45);

toType("picture photo image screenshot pic pics img photograph snapshot selfie png jpg jpeg heic gif webp graphic", "image", 0.7);
toType("video movie clip film footage mp4 mov recording", "video", 0.7);
toType("audio sound song music track mp3 wav voice podcast recording", "audio", 0.7);
toType("pdf", "pdf", 0.9);
toType("document doc docx", "doc", 0.65);
toType("spreadsheet sheet excel xlsx xls csv workbook", "sheet", 0.8);
toType("table data", "sheet", 0.4);
toType("slide slides deck presentation pptx ppt keynote", "slides", 0.8);
toType("webpage website site html page", "page", 0.6);
toType("code script source program", "code", 0.6);
toType("archive zip compressed", "archive", 0.7);
toType("note notes text", "text", 0.4);

const TAX_FORMS = "1099 1099nec 1099misc 1099int 1099div 1099k 1099b 1099r w9 fw9 w2 w4 fw4 w8 w8ben fw8ben 1040 f1040 1098 1098t 1095 k1 8949";
phrase("tax form", TAX_FORMS, 0.9);
phrase("tax document", TAX_FORMS, 0.85);
phrase("tax return", "1040 return", 0.9);
link("tax", "1099", 0.55);
link("tax", "w9", 0.5);
link("tax", "w2", 0.5);
link("tax", "w4", 0.45);
link("tax", "1040", 0.55);
link("tax", "1098", 0.45);
link("tax", "irs", 0.6);
link("irs", "tax", 0.6);
for (const form of TAX_FORMS.split(" ")) {
  link(form, "tax", 0.5);
  if (!["1099", "w9", "w2", "w4", "1040", "1098"].includes(form)) link("tax", form, 0.45);
}
phrase("bank statement", "statement", 0.9);
phrase("pay stub", "paystub payslip payroll", 0.9);
phrase("screen shot", "screenshot", 0.95);
phrase("screen recording", "recording ~video", 0.8, false);
phrase("voice memo", "~audio memo recording", 0.8, false);
phrase("pitch deck", "deck ~slides presentation", 0.85);
phrase("slide deck", "deck ~slides presentation", 0.9);
phrase("cover letter", "letter", 0.7);
phrase("drivers license", "license licence id", 0.9);
phrase("driver license", "license licence id", 0.9);
phrase("boarding pass", "boarding ticket flight", 0.9);

// ---- Index -------------------------------------------------------------------------------------

const HOME_PREFIX = /^(?:\/(?:home|Users)\/[^/]+|[A-Za-z]:[\\/]Users[\\/][^\\/]+)[\\/]?/;

const folderSegments = (path: string, isFolder: boolean): string[] => {
  const clean = path.replace(HOME_PREFIX, "").replaceAll("\\", "/");
  const segments = clean.split("/").filter(Boolean);
  if (!isFolder) segments.pop();
  return segments.slice(-MAX_FOLDER_SEGMENTS);
};

const addTerm = (counts: Map<string, number>, term: string, weight: number) => {
  if (!term || STOP.has(term)) return;
  counts.set(term, (counts.get(term) ?? 0) + weight);
};

const LETTERS = /^\p{L}{1,2}$/u;
const DIGITS = /^\p{N}+$/u;
const SUFFIX = /^\p{L}{1,4}$/u;

const addWords = (counts: Map<string, number>, text: string, weight: number) => {
  const { whole, parts } = wordsOf(text);
  for (let i = 0; i < whole.length; i += 1) {
    const w = whole[i]!;
    addTerm(counts, stem(w), weight);
    for (const p of parts[i]!) addTerm(counts, stem(p), weight * 0.9);
    // Form and model numbers written apart ("W-9", "1099-NEC", "K-1") also count joined.
    const next = whole[i + 1];
    if (next && ((LETTERS.test(w) && DIGITS.test(next)) || (DIGITS.test(w) && SUFFIX.test(next)))) addTerm(counts, w + next, weight * 0.9);
  }
};

const baseName = (name: string) => {
  const dot = name.lastIndexOf(".");
  return dot > 0 && name.length - dot <= 6 ? name.slice(0, dot) : name;
};

const extensionOf = (name: string) => {
  const base = baseName(name);
  return base.length < name.length ? name.slice(base.length + 1).toLowerCase() : "";
};

/** Index terms that are not words of the name: file types ("~image") and extensions (".pdf"). */
const isMetaTerm = (term: string) => term.startsWith("~") || term.startsWith(".");

// Desktop callers consume the same algorithm synchronously. On the phone, checkpoints
// let the JS thread service native input and abandon work between slices.
function finish<T>(steps: Generator<void, T>): T {
  let step = steps.next();
  while (!step.done) step = steps.next();
  return step.value;
}

export function buildFileSearchIndex(docs: readonly FileSearchDoc[]): FileSearchIndex {
  return finish(buildFileSearchIndexSteps(docs));
}

export function* buildFileSearchIndexSteps(docs: readonly FileSearchDoc[]): Generator<void, FileSearchIndex> {
  const haystacks = new Array<string>(docs.length);
  const names = new Array<string>(docs.length);
  const bases = new Array<string>(docs.length);
  const docTerms = new Array<string[]>(docs.length);
  const lengths = new Float32Array(docs.length);
  const types = new Array<string | null>(docs.length);
  const postings = new Map<string, Posting>();
  let total = 0;
  for (let d = 0; d < docs.length; d += 1) {
    if (d % 64 === 0) yield;
    const doc = docs[d]!;
    const name = doc.name ?? "";
    const path = doc.path ?? "";
    const folder = path ? "" : (doc.folder ?? "");
    haystacks[d] = `${name} ${path || folder}`.toLowerCase();
    names[d] = name.toLowerCase();
    bases[d] = baseName(name).toLowerCase();
    const counts = new Map<string, number>();
    addWords(counts, baseName(name), NAME_WEIGHT);
    const ext = doc.extension?.toLowerCase() || extensionOf(name) || extensionOf(path);
    if (ext) addTerm(counts, `.${ext}`, TYPE_WEIGHT);
    if (path || folder) for (const segment of folderSegments(path || folder, !path)) addWords(counts, segment, FOLDER_WEIGHT);
    const type = typeOf(ext, doc.contentType, doc.kind);
    types[d] = type;
    if (type) addTerm(counts, typeTerm(type), TYPE_WEIGHT);
    let len = 0;
    const terms: string[] = [];
    for (const [term, tf] of counts) {
      terms.push(term);
      len += tf;
      let p = postings.get(term);
      if (!p) postings.set(term, (p = { docs: [], tf: [] }));
      p.docs.push(d);
      p.tf.push(tf);
    }
    docTerms[d] = terms;
    lengths[d] = len;
    total += len;
  }
  return {
    size: docs.length,
    haystacks,
    names,
    bases,
    postings,
    docTerms,
    lengths,
    types,
    avgLength: Math.max(1, total / Math.max(1, docs.length)),
    vocabulary: [...postings.keys()].filter((t) => !isMetaTerm(t)),
    neighbors: new Map(),
  };
}

// ---- Query -------------------------------------------------------------------------------------

/** `adjacent`: the name or path must hold these parts side by side (a compound split of one query word). */
type Alternative = { terms: string[]; weight: number; literal: boolean; adjacent?: RegExp; paper?: boolean };
type Concept = { alts: Alternative[]; importance: number };

const idf = (n: number, df: number) => Math.log1p(Math.max(0, n - df + 0.5) / (df + 0.5));

/** Document-level PMI neighbours of a term (terms that keep appearing in the same names and folders). */
const pmiNeighbors = (index: FileSearchIndex, term: string): Expansion[] => {
  const cached = index.neighbors.get(term);
  if (cached) return cached;
  const out: Expansion[] = [];
  index.neighbors.set(term, out);
  const p = index.postings.get(term);
  const n = index.size;
  if (!p || p.docs.length < 2 || n < 8) return out;
  // Common terms are counted on an even sample of their documents and scaled back up.
  const step = Math.max(1, Math.floor(p.docs.length / PMI_SAMPLE));
  const co = new Map<string, number>();
  for (let j = 0; j < p.docs.length; j += step) {
    for (const u of index.docTerms[p.docs[j]!]!) if (u !== term && !isMetaTerm(u)) co.set(u, (co.get(u) ?? 0) + step);
  }
  for (const [u, c] of co) {
    if (c < 2) continue;
    const dfU = index.postings.get(u)?.docs.length ?? 0;
    if (dfU < 2 || dfU === n) continue;
    const pmi = Math.log((n * c) / (p.docs.length * dfU));
    if (pmi <= 0) continue;
    const s = (c / (c + 3)) * (pmi / Math.max(0.1, Math.log(n / c)));
    if (s > 0.2) out.push({ term: u, weight: Math.min(0.42, 0.5 * s) });
  }
  out.sort((a, b) => b.weight - a.weight);
  out.length = Math.min(out.length, PMI_NEIGHBORS);
  return out;
};

const buildConcepts = (index: FileSearchIndex, query: string, keepStopWords: boolean): Concept[] => {
  const { whole, parts } = wordsOf(query);
  const raw: string[] = [];
  const stop = (word: string) => !keepStopWords && STOP.has(word);
  for (let i = 0; i < whole.length; i += 1) {
    const w = whole[i]!;
    if (stop(w)) continue;
    // A camelCase / snake query word ("TaxForm") is searched as its parts and as the whole.
    if (parts[i]!.length > 1) raw.push(...parts[i]!.filter((p) => !stop(p)));
    else raw.push(w);
  }
  const words = raw.map(stem);
  if (words.length === 0) return [];
  const n = Math.max(1, index.size);
  const has = (t: string) => index.postings.has(t);
  const lastIsPrefix = !/[\s\p{P}]$/u.test(query);
  const concepts: Concept[] = words.map((w, i) => {
    const alts: Alternative[] = [{ terms: [w], weight: 1, literal: true }];
    if (has(`.${raw[i]}`)) alts.push({ terms: [`.${raw[i]}`], weight: 1, literal: true });
    // Compound split: "screenshot" in the query, "Screen Shot" in the name. The parts must sit side
    // by side ("notebook" is not a notes.md in a MacBook folder).
    if (w.length >= 5 && w.length <= 32) {
      for (let k = 2; k <= w.length - 2; k += 1) {
        const a = stem(w.slice(0, k));
        const b = stem(w.slice(k));
        if (has(a) && has(b) && !STOP.has(a) && !STOP.has(b)) {
          const adjacent = new RegExp(`${w.slice(0, k)}[^\\p{L}\\p{N}]{0,3}${w.slice(k)}`, "u");
          alts.push({ terms: [a, b], weight: 0.95, literal: true, adjacent });
        }
      }
    }
    // The word being typed matches names that start with it (from three letters: "id" is not "idea").
    if (i === words.length - 1 && lastIsPrefix && raw[i]!.length >= 3) {
      let found = 0;
      for (const term of index.vocabulary) {
        if (term !== w && term.startsWith(raw[i]!)) {
          alts.push({ terms: [term], weight: 0.9, literal: true });
          if ((found += 1) >= PREFIX_MAX) break;
        }
      }
    }
    for (const [to, weight] of LEXICON.get(w) ?? []) alts.push({ terms: [to], weight, literal: false });
    for (const { term, weight } of pmiNeighbors(index, w)) alts.push({ terms: [term], weight, literal: false });
    const df = index.postings.get(w)?.docs.length ?? 0;
    return { alts, importance: Math.max(0.6, idf(n, df)) };
  });
  // Compound join: "screen shot" in the query, "screenshot" in the name; multi-word phrases.
  for (let i = 0; i + 1 < words.length; i += 1) {
    const joined = stem(`${raw[i]}${raw[i + 1]}`);
    if (has(joined)) {
      concepts[i]!.alts.push({ terms: [joined], weight: 0.95, literal: true });
      concepts[i + 1]!.alts.push({ terms: [joined], weight: 0.95, literal: true });
    }
    const targets = PHRASES.get(`${words[i]} ${words[i + 1]}`);
    if (targets) {
      for (const [to, { weight, paper }] of targets) {
        // A phrase's own word ("boarding" of "boarding pass") is already its own concept; as a
        // target it would let that word alone stand for the whole phrase.
        if (to === words[i] || to === words[i + 1]) continue;
        concepts[i]!.alts.push({ terms: [to], weight, literal: false, paper });
        concepts[i + 1]!.alts.push({ terms: [to], weight, literal: false, paper });
      }
    }
  }
  return concepts;
};

const WORD_CHAR = /[\p{L}\p{N}]/u;

/** Where a substring match sits: whole words beat word starts beat the inside of a word; the name's start first. */
export function fileSubstringHit(name: string, haystack: string, d: number, q: string, base?: string): FileSearchHit | null {
  if (!haystack.includes(q)) return null;
  const tier = name === q || (base ?? baseName(name)) === q ? 4 : name.includes(q) ? 3 : 2;
  const text = tier >= 3 ? name : haystack;
  const at = text.indexOf(q);
  const end = at + q.length;
  const startsWord = at === 0 || !WORD_CHAR.test(text[at - 1]!);
  const endsWord = end >= text.length || !WORD_CHAR.test(text[end]!) || !WORD_CHAR.test(q[q.length - 1]!);
  const score = (startsWord ? 2 : 0) + (endsWord ? 1 : 0) + (text === name && at === 0 ? 0.5 : 0);
  return { index: d, tier, score };
}

export const compareFileHits = (a: FileSearchHit, b: FileSearchHit) => b.tier - a.tier || b.score - a.score || a.index - b.index;

/**
 * Ranks the indexed files for a query. Returns every matching document index, best first: all
 * exact substring matches (tiers 4 to 2) before any word match (1) and any related file (0).
 */
export function searchFileIndex(index: FileSearchIndex, rawQuery: string): FileSearchHit[] {
  return finish(searchFileIndexSteps(index, rawQuery));
}

export function* searchFileIndexSteps(index: FileSearchIndex, rawQuery: string): Generator<void, FileSearchHit[]> {
  const q = rawQuery.trim().toLowerCase();
  if (!q) return [];
  const hits: FileSearchHit[] = [];
  const taken = new Uint8Array(index.size);
  for (let d = 0; d < index.size; d += 1) {
    if (d % 512 === 0) yield;
    const hit = fileSubstringHit(index.names[d]!, index.haystacks[d]!, d, q, index.bases[d]);
    if (!hit) continue;
    taken[d] = 1;
    hits.push(hit);
  }
  // A query that names a file exactly and carries a number ("Invoice-1042", "IMG_2034") wants that file, not lookalikes.
  // So does a name typed whole ("use-backend-view", "history-index.ts"): its words, stopwords included, may still
  // match other names, but nothing related.
  const typedName = hits.length > 0 && !/\s/u.test(q) && /[\p{L}\p{N}][-_./][\p{L}\p{N}]/u.test(q);
  const specific = hits.length > 0 && (/\p{N}{2,}/u.test(q) || typedName);
  const concepts = (q.match(WORDS)?.join("").length ?? 0) >= 2 ? buildConcepts(index, q, typedName) : [];
  if (concepts.length > 0) {
    const n = Math.max(1, index.size);
    const totalImportance = concepts.reduce((sum, c) => sum + c.importance, 0);
    // Per document: summed concept scores, matched importance, literal-concept count, and the
    // importance held through strong alternatives (for the related floor).
    const score = new Map<number, { s: number; covered: number; matched: number; literal: number; strong: number }>();
    let visited = 0;
    for (const concept of concepts) {
      const best = new Map<number, { v: number; literal: boolean; strong: number }>();
      // The best alternative wins; the concept counts as literal when any literal alternative matched.
      for (const alt of concept.alts) {
        const lists = alt.terms.map((t) => index.postings.get(t));
        if (lists.some((l) => !l)) continue;
        const first = lists[0]!;
        const others = lists.slice(1).map((l) => new Map(l!.docs.map((d, j) => [d, l!.tf[j]!] as const)));
        const termIdf = alt.terms.reduce((sum, t) => sum + idf(n, index.postings.get(t)!.docs.length), 0) / alt.terms.length;
        // An expansion counts at most as much as the query word it stands for.
        const weightIdf = alt.literal ? Math.max(termIdf, concept.importance) : Math.min(termIdf, concept.importance) * 0.5 + concept.importance * 0.5;
        for (let j = 0; j < first.docs.length; j += 1) {
          if (++visited % 512 === 0) yield;
          const d = first.docs[j]!;
          if (alt.adjacent && !alt.adjacent.test(index.haystacks[d]!)) continue;
          if (alt.paper && !PAPER_TYPES.has(index.types[d] ?? "")) continue;
          let tf = first.tf[j]!;
          let all = true;
          for (const m of others) {
            const f = m.get(d);
            if (f === undefined) {
              all = false;
              break;
            }
            tf = Math.min(tf, f);
          }
          if (!all) continue;
          const norm = K1 * (1 - B + (B * index.lengths[d]!) / index.avgLength);
          const v = alt.weight * weightIdf * (((K1 + 1) * tf) / (tf + norm) + BM25_DELTA);
          const strong = alt.weight >= STRONG ? Math.min(1, alt.weight) : 0;
          const prev = best.get(d);
          if (!prev) best.set(d, { v, literal: alt.literal, strong });
          else {
            if (v > prev.v) prev.v = v;
            if (alt.literal) prev.literal = true;
            if (strong > prev.strong) prev.strong = strong;
          }
        }
      }
      for (const [d, { v, literal, strong }] of best) {
        if (++visited % 512 === 0) yield;
        let e = score.get(d);
        if (!e) score.set(d, (e = { s: 0, covered: 0, matched: 0, literal: 0, strong: 0 }));
        e.s += v;
        e.matched += 1;
        e.covered += concept.importance;
        e.strong += concept.importance * strong;
        if (literal) e.literal += 1;
      }
    }
    const ranked: FileSearchHit[] = [];
    let top = 0;
    for (const [d, e] of score) {
      if (++visited % 512 === 0) yield;
      if (taken[d]) continue;
      // Half by matched words, half by their IDF weight, so one rare unknown word can't hide the rest.
      const coverage = 0.5 * (e.matched / concepts.length) + 0.5 * (e.covered / totalImportance);
      if (concepts.length > 1 && coverage < 0.34) continue;
      const tier = e.literal === concepts.length ? 1 : 0;
      if (tier === 0 && e.strong < RELATED_FLOOR * totalImportance) continue;
      const s = e.s * coverage * coverage;
      if (tier === 0 && s > top) top = s;
      ranked.push({ index: d, tier, score: s });
    }
    for (const hit of ranked) if (hit.tier === 1 || (!specific && hit.score >= top * 0.18)) hits.push(hit);
  }
  hits.sort(compareFileHits);
  return hits;
}