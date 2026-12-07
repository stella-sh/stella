/**
 * The zero-neural relevance layer of `history.search`, as JavaScript source for the history index
 * worker (which runs from source text, like the rest of WORKER_SOURCE). It sits beside SQLite FTS5
 * and never replaces it: SQLite still decides the exact tier (every term, quoted phrases, the whole
 * query as one phrase), and this layer ranks within and below that tier and finds the messages that
 * say the same thing in other words.
 *
 * Per index it keeps, in memory and only while the worker holds the index open: postings with
 * BM25+ impacts and per-term IDF, the first words of each message for passage windows, and a
 * local-window PMI co-occurrence graph learned from the conversation itself. A query is expanded
 * with a small general synonym graph, compound joins and splits found in the indexed vocabulary,
 * and its strongest PMI neighbours; candidates are scored on their postings, then the best ones are
 * re-scored on their best passage window (concept TF with BM25 saturation, a sparse PMI-projected
 * cosine and truncated relevance feedback). Context handoffs and wake notices are damped.
 *
 * Messages added after the build go into a small delta segment; removed ones are masked. When
 * either grows past a share of the build, the index drops itself and is rebuilt on the next search.
 *
 * Must stay free of backticks and dollar-brace sequences: it is spliced into a template literal.
 */
export const HISTORY_ADDITIVE_SOURCE = String.raw`
const ADD_HEAD = 220, ADD_WINDOW = 48, ADD_BLOCK = 64, ADD_NEIGHBORS = 12;
const ADD_SHORTLIST = 96, ADD_COMMON = 900, ADD_IMPACT_CAP = 900, ADD_RELATED_FLOOR = 0.5;
const ADD_KIND_BITS = { user: 1, assistant: 2, agent_report: 4, agent_message: 8 };
const ADD_KIND_CODES = { user: 0, assistant: 1, agent_report: 2, agent_message: 3 };
const ADD_STOP = new Set(("a an the of in on at to from into out for with without by as and or " +
  "is was were be been being are it its that this those these i my me we our us you your " +
  "he she they them their what which who when where why how did do does had have has " +
  "can could would should will about there then than please find remember").split(" "));
const ADD_ASCII_WORDS = /[a-z0-9]+/g;
const ADD_WORDS = /[\p{L}\p{N}]+/gu;
const ADD_MARKS = /\p{M}+/gu;
const ADD_POSSESSIVE = /['\u2019]s\b/g;
const ADD_NON_ASCII = /[^\x00-\x7f]/;
const ADD_BOILER = /^(?:this session is being continued from a previous conversation that ran out of context\b|\[context handoff\]|\[wake:|\[computer restarted\]|\[your helper\b|\[not delivered\])/i;
const ADD_ARCHIVE = /(?:^|[\s:[\\/])archive[\\/]|(?:^|[-_.\s/\\])superseded(?:$|[-_.\s/\\\]])/i;

const addTokensSlow = (text) => {
  let s = text.toLowerCase();
  if (ADD_NON_ASCII.test(s)) s = s.normalize("NFKD").replace(ADD_MARKS, "");
  if (s.indexOf("'") >= 0 || s.indexOf("\u2019") >= 0) s = s.replace(ADD_POSSESSIVE, "");
  return s.match(ADD_WORDS) || [];
};

const addTokensInto = (text, out) => {
  out.length = 0;
  const len = text.length;
  let start = -1;
  let hasUpper = false;
  for (let i = 0; i < len; i += 1) {
    const ch = text.charCodeAt(i);
    if (ch >= 128 || ch === 39) {
      const slow = addTokensSlow(text);
      out.length = slow.length;
      for (let j = 0; j < slow.length; j += 1) out[j] = slow[j];
      return out;
    }
    const isLower = ch >= 97 && ch <= 122;
    const isDigit = ch >= 48 && ch <= 57;
    const isUpper = ch >= 65 && ch <= 90;
    if (isLower || isDigit || isUpper) {
      if (start === -1) {
        start = i;
        hasUpper = isUpper;
      } else if (isUpper) {
        hasUpper = true;
      }
    } else if (start !== -1) {
      const tok = text.slice(start, i);
      out.push(hasUpper ? tok.toLowerCase() : tok);
      start = -1;
    }
  }
  if (start !== -1) {
    const tok = text.slice(start, len);
    out.push(hasUpper ? tok.toLowerCase() : tok);
  }
  return out;
};

const addTokens = (text) => {
  if (!ADD_NON_ASCII.test(text) && text.indexOf("'") < 0) {
    return text.toLowerCase().match(ADD_ASCII_WORDS) || [];
  }
  return addTokensSlow(text);
};

const addIsDoubledStop = (ch) =>
  ch === 98 || ch === 100 || ch === 103 || ch === 109 || ch === 110 || ch === 112 || ch === 114 || ch === 116;

const addStem = (word) => {
  const len0 = word.length;
  if (len0 < 4) return word;
  for (let i = 0; i < len0; i += 1) {
    const c = word.charCodeAt(i);
    if (c < 97 || c > 122) return word;
  }
  let w = word;
  const last0 = w.charCodeAt(len0 - 1);
  if (last0 === 115) {
    if (len0 > 4 && w.endsWith("ies")) w = w.slice(0, -3) + "y";
    else if (
      w.endsWith("ches") || w.endsWith("shes") || w.endsWith("sses") ||
      w.endsWith("xes") || w.endsWith("zes")
    ) {
      w = w.slice(0, -2);
    } else {
      const prev = w.charCodeAt(len0 - 2);
      if (prev !== 115 && prev !== 117 && prev !== 105) w = w.slice(0, -1);
    }
  }
  if (w.length >= 6 && w.endsWith("ically")) w = w.slice(0, -6) + "ic";
  const len1 = w.length;
  const last1 = w.charCodeAt(len1 - 1);
  if (last1 === 103 && w.endsWith("ing")) {
    if (len1 >= 5 && w.endsWith("ating")) {
      w = w.slice(0, -3);
    } else if (len1 > 5) {
      w = w.slice(0, -3);
      const l = w.length;
      if (l >= 2) {
        const c = w.charCodeAt(l - 1);
        if (c === w.charCodeAt(l - 2) && addIsDoubledStop(c)) w = w.slice(0, -1);
      }
    }
  } else if (last1 === 100 && len1 > 4 && w.endsWith("ed")) {
    w = w.slice(0, -2);
    const l = w.length;
    if (l >= 2) {
      const c = w.charCodeAt(l - 1);
      if (c === w.charCodeAt(l - 2) && addIsDoubledStop(c)) w = w.slice(0, -1);
    }
  }
  const len2 = w.length;
  if (len2 >= 3) {
    const last2 = w.charCodeAt(len2 - 1);
    if (last2 === 101 && w.endsWith("ate")) return w.slice(0, -1);
    if (last2 === 114 && len2 >= 4 && w.endsWith("ator")) return w.slice(0, -2);
    if (last2 === 99 && len2 >= 4 && w.endsWith("atic")) return w.slice(0, -2);
    if (last2 === 110 && len2 >= 5 && w.endsWith("ation")) return w.slice(0, -3);
  }
  return w;
};

const ADD_STOP_STEMS = new Set([...ADD_STOP].map(addStem));

// A general synonym graph: interchangeable words (strong) and related-but-different words (weak).
// One hop only; neither ever counts as a literal match.
const ADD_LEXICON = (() => {
  const lex = new Map();
  const group = (line, weight) => {
    const items = [...new Set(line.split(" ").map(addStem))];
    for (const s of items) {
      let m = lex.get(s);
      if (!m) lex.set(s, (m = new Map()));
      for (const a of items) if (a !== s) m.set(a, Math.max(m.get(a) || 0, weight));
    }
  };
  // Strong: interchangeable in nearly every sense. A word with other everyday senses (track, beat,
  // store, switch, break, name, block, open...) only ever joins a weak group, so it can rank a
  // message but never stands in for the word that was asked for.
  for (const line of [
    "cursor pointer", "scroll scrolling", "recording recorded", "image picture", "soundtrack song music",
    "quota allowance", "simulator emulator", "brag gloat boast", "asleep sleeping", "idle inactive unused",
    "swap replace", "thumbnail preview", "approve grant allow", "halt stop", "retain keep",
    "omit exclude", "recreate repro reproduce", "branding brand", "error failure fault",
    "remove delete erase", "restart reboot", "choose select", "config configuration settings",
    "login signin authenticate", "directory folder", "latency lag", "enable activate",
    "disable deactivate", "compact compacted compaction compacting", "automatic automatically automate",
    "crash crashed crashing", "freeze froze frozen", "save persist", "restore recover",
    "deploy deployment", "display monitor",
  ]) group(line, 0.76);
  for (const line of [
    "scroll viewport jump shift", "capture record recording video image screenshot picture",
    "hardware server machine physical", "footprint memory ram mb gb", "soundtrack music track beat",
    "quota usage limit available credit", "routing device select default pick",
    "branding name mention label", "recreate repro reproduce debug", "thumbnail preview image",
    "count omit exclude skip", "network connection connectivity", "permission authorize approve verify",
    "disk storage space", "prune pruning trim compact compress", "simulator sim emulate",
    "overnight asleep sleep night", "idle stale", "swap change switch", "obscure cover block hide",
    "reveal show open expand", "interrupt stop kill", "keep hold leave", "skip avoid",
    "displacement shift move", "start launch initiate", "latency delay", "freeze hang",
    "save store", "deploy publish", "screen display", "machine server",
  ]) group(line, 0.36);
  return lex;
})();

const addGrowU32 = (a, need) => {
  if (need <= a.length) return a;
  const b = new Uint32Array(Math.max(need, a.length * 2, 1024));
  b.set(a);
  return b;
};
const addGrowI32 = (a, need, fill) => {
  if (need <= a.length) return a;
  const b = new Int32Array(Math.max(need, a.length * 2, 1024));
  if (fill !== 0) b.fill(fill, a.length);
  b.set(a);
  return b;
};
const addGrowF32 = (a, need) => {
  if (need <= a.length) return a;
  const b = new Float32Array(Math.max(need, a.length * 2, 1024));
  b.set(a);
  return b;
};
const addGrowF64 = (a, need) => {
  if (need <= a.length) return a;
  const b = new Float64Array(Math.max(need, a.length * 2, 1024));
  b.set(a);
  return b;
};
const addGrowU8 = (a, need) => {
  if (need <= a.length) return a;
  const b = new Uint8Array(Math.max(need, a.length * 2, 1024));
  b.set(a);
  return b;
};

const addIdf = (n, df) => Math.log1p(Math.max(0, n - df + 0.5) / (df + 0.5));

const addPrior = (text, kind) => {
  const len = text.length;
  let i = 0;
  while (i < len && text.charCodeAt(i) <= 32) i += 1;
  if (i >= len) return 1;
  const c = text.charCodeAt(i);
  if (c < 128 && c !== 91 && c !== 116 && c !== 84) return 1;
  const prefix = c < 128 ? text.slice(i, i + 260) : text.trimStart().slice(0, 260);
  if (ADD_BOILER.test(prefix)) return 0.22;
  if (/^\[memory:/i.test(prefix) && ADD_ARCHIVE.test(prefix)) return 0.35;
  return 1;
};

// Interns a surface word, returning its stem id; grows the stem-sized arrays when needed.
const addIntern = (A, word) => {
  const known = A.surfaces.get(word);
  if (known !== undefined) return known;
  const s = addStem(word);
  let t = A.dictionary.get(s);
  if (t === undefined) {
    t = A.stems.length;
    A.dictionary.set(s, t);
    A.stems.push(s);
    A.forms.push(word);
    const need = t + 1;
    if (need > A.vCap) {
      const cap = Math.max(need, A.vCap * 2, 1024);
      A.vCap = cap;
      A.df = addGrowU32(A.df, cap);
      A.idf = addGrowF32(A.idf, cap);
      A.weight = addGrowF32(A.weight, cap);
      A.cg = addGrowI32(A.cg, cap, -1);
      A.cw = addGrowF32(A.cw, cap);
      A.qvec = addGrowF64(A.qvec, cap);
      A.seen = addGrowU32(A.seen, cap);
      A.mark = addGrowI32(A.mark, cap, -1);
      A.count = addGrowU32(A.count, cap);
    }
  }
  else if (typeof A.forms[t] === "string") A.forms[t] = [A.forms[t], word];
  else A.forms[t].push(word);
  A.surfaces.set(word, t);
  return t;
};

const addEnsureDocs = (A, need) => {
  if (need <= A.nCap) return;
  const cap = Math.max(need, A.nCap * 2, 1024);
  A.nCap = cap;
  A.ids = addGrowF64(A.ids, cap);
  A.kinds = addGrowU8(A.kinds, cap);
  A.dead = addGrowU8(A.dead, cap);
  A.prior = addGrowF32(A.prior, cap);
  A.lengths = addGrowU32(A.lengths, cap);
  A.off = addGrowU32(A.off, cap + 1);
  A.s1 = addGrowF64(A.s1, cap);
  A.best = addGrowF32(A.best, cap);
  A.visited = addGrowU32(A.visited, cap);
  A.exact = addGrowU32(A.exact, cap);
  A.contig = addGrowU32(A.contig, cap);
};

const addEmpty = () => ({
  N: 0, live: 0, removed: 0, baseN: 0, baseV: 0, pmiV: 0, avg: 1, totalLen: 0,
  deltaDocs: 0, nCap: 0, vCap: 0,
  surfaces: new Map(), dictionary: new Map(), stems: [], forms: [], seqToDoc: new Map(),
  ids: new Float64Array(0), kinds: new Uint8Array(0), dead: new Uint8Array(0),
  prior: new Float32Array(0), lengths: new Uint32Array(0), off: new Uint32Array(1),
  head: new Uint32Array(0), headLen: 0,
  df: new Uint32Array(0), idf: new Float32Array(0), weight: new Float32Array(0),
  cg: new Int32Array(0), cw: new Float32Array(0), qvec: new Float64Array(0), seen: new Uint32Array(0),
  mark: new Int32Array(0), count: new Uint32Array(0),
  s1: new Float64Array(0), best: new Float32Array(0), visited: new Uint32Array(0),
  exact: new Uint32Array(0), contig: new Uint32Array(0),
  pStart: new Uint32Array(1), pDoc: new Uint32Array(0), pImpact: new Float32Array(0), order: new Map(),
  delta: new Map(),
  neighbors: new Int32Array(0), strength: new Float32Array(0),
  epoch: 0, winEpoch: 0, buildMs: 0,
});

const addRefreshTerm = (A, t) => {
  A.idf[t] = addIdf(A.live, A.df[t]);
  A.weight[t] = Math.pow(A.idf[t], 1.4);
};

// Builds the index from rows { seq, kind, text } in seq order.
const additiveBuild = (rows) => {
  const started = performance.now();
  const A = addEmpty();
  const estDocs = Array.isArray(rows) ? rows.length : 0;
  if (estDocs > 0) {
    addEnsureDocs(A, estDocs);
    A.head = new Uint32Array(Math.max(1024, estDocs * 24));
    const estVocab = Math.min(65536, Math.max(1024, estDocs));
    A.vCap = estVocab;
    A.df = new Uint32Array(estVocab);
    A.idf = new Float32Array(estVocab);
    A.weight = new Float32Array(estVocab);
    A.cg = new Int32Array(estVocab).fill(-1);
    A.cw = new Float32Array(estVocab);
    A.qvec = new Float64Array(estVocab);
    A.seen = new Uint32Array(estVocab);
    A.mark = new Int32Array(estVocab).fill(-1);
    A.count = new Uint32Array(estVocab);
  }
  const initPairs = Math.max(1 << 16, estDocs * 24);
  let pairTerm = new Uint32Array(initPairs), pairTf = new Uint16Array(initPairs), pairs = 0;
  let docPairOff = new Uint32Array(Math.max(1 << 12, estDocs + 2));
  let blockTerms = new Uint32Array(initPairs), blockCount = 0;
  let boff = new Uint32Array(Math.max(1 << 12, estDocs * 2 + 2)), blocks = 0;
  const docTerms = [];
  const tokenBuf = [];
  for (const row of rows) {
    const d = A.N;
    if (d + 1 > A.nCap) addEnsureDocs(A, d + 1);
    const text = String(row.text || "");
    A.ids[d] = row.seq;
    A.kinds[d] = ADD_KIND_CODES[row.kind] ?? 0;
    A.prior[d] = addPrior(text, row.kind);
    A.seqToDoc.set(row.seq, d);
    const ts = addTokensInto(text, tokenBuf);
    const tLen = ts.length;
    A.lengths[d] = tLen;
    A.totalLen += tLen;
    const headNeed = A.headLen + (tLen < ADD_HEAD ? tLen : ADD_HEAD);
    if (headNeed > A.head.length) A.head = addGrowU32(A.head, headNeed);
    if (blockCount + tLen > blockTerms.length) blockTerms = addGrowU32(blockTerms, blockCount + tLen);
    const blockNeed = blocks + 2 + ((tLen + ADD_BLOCK - 1) >>> 6);
    if (blockNeed > boff.length) boff = addGrowU32(boff, blockNeed);
    docTerms.length = 0;
    let block = blocks;
    for (let i = 0; i < tLen; i += 1) {
      const t = addIntern(A, ts[i]);
      if (A.mark[t] !== d) {
        A.mark[t] = d;
        A.count[t] = 0;
        docTerms.push(t);
      }
      A.count[t] += 1;
      if (i < ADD_HEAD) A.head[A.headLen++] = t;
      if (A.cg[t] !== block) {
        A.cg[t] = block;
        blockTerms[blockCount++] = t;
      }
      if (((i + 1) & (ADD_BLOCK - 1)) === 0 || i + 1 === tLen) {
        boff[++blocks] = blockCount;
        block = blocks;
      }
    }
    A.off[d + 1] = A.headLen;
    if (pairs + docTerms.length > pairTerm.length) {
      pairTerm = addGrowU32(pairTerm, pairs + docTerms.length);
      const tf = new Uint16Array(pairTerm.length);
      tf.set(pairTf);
      pairTf = tf;
    }
    for (let i = 0; i < docTerms.length; i += 1) {
      const t = docTerms[i];
      pairTerm[pairs] = t;
      pairTf[pairs++] = A.count[t] < 65535 ? A.count[t] : 65535;
      A.df[t] += 1;
    }
    if (d + 2 > docPairOff.length) docPairOff = addGrowU32(docPairOff, d + 2);
    docPairOff[d + 1] = pairs;
    A.N += 1;
  }
  const N = A.N, V = A.stems.length;
  A.live = N;
  A.baseN = N;
  A.baseV = V;
  A.avg = A.totalLen / Math.max(1, N);
  A.cg.fill(-1);
  A.mark.fill(-1);
  for (let t = 0; t < V; t += 1) addRefreshTerm(A, t);

  // Postings in CSR form, docs ascending, with BM25+ impacts.
  const pStart = new Uint32Array(V + 1);
  for (let t = 0; t < V; t += 1) pStart[t + 1] = pStart[t] + A.df[t];
  const cursor = pStart.slice(0, V);
  const pDoc = new Uint32Array(pairs), pImpact = new Float32Array(pairs);
  for (let d = 0; d < N; d += 1) {
    const norm = 1.2 * (0.48 + 0.52 * A.lengths[d] / Math.max(1, A.avg));
    for (let j = docPairOff[d]; j < docPairOff[d + 1]; j += 1) {
      const t = pairTerm[j], f = pairTf[j], at = cursor[t]++;
      pDoc[at] = d;
      pImpact[at] = 0.14 + 2.2 * f / (f + norm);
    }
  }
  pairTerm = pairTf = docPairOff = null;
  // Common terms keep their strongest postings first. Sort keys pack the impact's float32 bits
  // (monotonic for positive floats, inverted for descending order) above the posting index.
  const impactBits = new Uint32Array(pImpact.buffer);
  for (let t = 0; t < V; t += 1) {
    const df = pStart[t + 1] - pStart[t];
    if (df <= ADD_COMMON) continue;
    const base = pStart[t];
    const keys = new Float64Array(df);
    for (let i = 0; i < df; i += 1) keys[i] = (0xffffffff - impactBits[base + i]) * 2097152 + i;
    keys.sort();
    const top = new Uint32Array(Math.min(df, ADD_IMPACT_CAP));
    for (let i = 0; i < top.length; i += 1) top[i] = keys[i] % 2097152;
    A.order.set(t, top);
  }
  A.pStart = pStart;
  A.pDoc = pDoc;
  A.pImpact = pImpact;

  // Local-window PMI graph over 64-word blocks, keeping each term's strongest neighbours.
  const neighbors = new Int32Array(V * ADD_NEIGHBORS).fill(-1);
  const strength = new Float32Array(V * ADD_NEIGHBORS);
  {
    const W = blocks;
    const useful = new Uint8Array(V);
    for (let t = 0; t < V; t += 1) {
      const s = A.stems[t];
      useful[t] = s.length >= 2 && !ADD_STOP_STEMS.has(s) && A.df[t] >= 2 && A.idf[t] > 1.55 ? 1 : 0;
    }
    // Keep only useful terms in each block.
    let kept = 0;
    const uoff = new Uint32Array(W + 1);
    for (let w = 0; w < W; w += 1) {
      for (let j = boff[w]; j < boff[w + 1]; j += 1) {
        const t = blockTerms[j];
        if (useful[t]) blockTerms[kept++] = t;
      }
      uoff[w + 1] = kept;
    }
    const counts = new Uint32Array(V);
    for (let j = 0; j < kept; j += 1) counts[blockTerms[j]] += 1;
    const starts = new Uint32Array(V + 1);
    for (let t = 0; t < V; t += 1) starts[t + 1] = starts[t] + counts[t];
    // Each block's terms ascending, so every pair is counted once from its smaller term and
    // offered to both terms' neighbour lists (the score is symmetric).
    const endAt = new Uint32Array(kept);
    for (let w = 0; w < W; w += 1) {
      const lo = uoff[w], hi = uoff[w + 1], len = hi - lo;
      if (len > 1) {
        if (len <= 32) {
          for (let i = lo + 1; i < hi; i += 1) {
            const v = blockTerms[i];
            let j = i - 1;
            while (j >= lo && blockTerms[j] > v) {
              blockTerms[j + 1] = blockTerms[j];
              j -= 1;
            }
            blockTerms[j + 1] = v;
          }
        } else {
          blockTerms.subarray(lo, hi).sort();
        }
      }
      for (let j = lo; j < hi; j += 1) endAt[j] = hi;
    }
    const inverted = new Uint32Array(kept), cur = starts.slice(0, V);
    for (let j = 0; j < kept; j += 1) inverted[cur[blockTerms[j]]++] = j;
    const offerNeighbor = (t, u, s) => {
      const base = t * ADD_NEIGHBORS;
      if (s <= Math.max(0.055, strength[base + ADD_NEIGHBORS - 1])) return;
      let j = base + ADD_NEIGHBORS - 1;
      while (j > base && s > strength[j - 1]) {
        strength[j] = strength[j - 1];
        neighbors[j] = neighbors[j - 1];
        j -= 1;
      }
      strength[j] = s;
      neighbors[j] = u;
    };
    const hits = new Uint32Array(V), touched = [];
    for (let t = 0; t < V; t += 1) {
      if (counts[t] < 3) continue;
      for (let p = starts[t]; p < starts[t + 1]; p += 1) {
        for (let j = inverted[p] + 1, e = endAt[inverted[p]]; j < e; j += 1) {
          const u = blockTerms[j];
          if (hits[u]++ === 0) touched.push(u);
        }
      }
      for (let k = 0; k < touched.length; k += 1) {
        const u = touched[k];
        const h = hits[u];
        hits[u] = 0;
        if (h < 3) continue;
        const pmi = Math.log((W * h) / (counts[t] * counts[u]));
        const s = (h / (h + 5)) * pmi / Math.max(0.1, Math.log(W / h));
        offerNeighbor(t, u, s);
        offerNeighbor(u, t, s);
      }
      touched.length = 0;
    }
  }
  A.neighbors = neighbors;
  A.strength = strength;
  A.pmiV = V;
  A.buildMs = performance.now() - started;
  return A;
};

// Adds one message after the build. Returns false once the delta is big enough to rebuild.
const additiveAppend = (A, seq, kind, text) => {
  const old = A.seqToDoc.get(seq);
  if (old !== undefined) additiveRemove(A, seq);
  const d = A.N;
  addEnsureDocs(A, d + 1);
  A.ids[d] = seq;
  A.kinds[d] = ADD_KIND_CODES[kind] ?? 0;
  A.prior[d] = addPrior(text, kind);
  A.dead[d] = 0;
  A.seqToDoc.set(seq, d);
  const ts = addTokens(text);
  A.lengths[d] = ts.length;
  A.head = addGrowU32(A.head, A.headLen + Math.min(ADD_HEAD, ts.length));
  const terms = [];
  for (let i = 0; i < ts.length; i += 1) {
    const t = addIntern(A, ts[i]);
    if (A.mark[t] !== d) {
      A.mark[t] = d;
      A.count[t] = 0;
      terms.push(t);
    }
    A.count[t] += 1;
    if (i < ADD_HEAD) A.head[A.headLen++] = t;
  }
  A.off[d + 1] = A.headLen;
  A.N += 1;
  A.live += 1;
  A.deltaDocs += 1;
  for (let i = 0; i < terms.length; i += 1) {
    const t = terms[i];
    let list = A.delta.get(t);
    if (!list) A.delta.set(t, (list = []));
    list.push(d, A.count[t]);
    A.df[t] += 1;
    A.mark[t] = -1;
    addRefreshTerm(A, t);
  }
  return A.deltaDocs <= Math.max(2000, A.baseN * 0.25);
};

const additiveRemove = (A, seq) => {
  const d = A.seqToDoc.get(seq);
  if (d === undefined) return true;
  A.seqToDoc.delete(seq);
  if (!A.dead[d]) {
    A.dead[d] = 1;
    A.live -= 1;
    A.removed += 1;
  }
  return A.removed <= Math.max(500, A.baseN * 0.2);
};

const addCmp = (a, b) => b.tier - a.tier || b.s - a.s || b.seq - a.seq;
// Bounded heap with the worst item at the root, so posting-list hits are never fully sorted.
const addOffer = (h, v, cap) => {
  if (h.length < cap) {
    let i = h.length;
    h.push(v);
    while (i) {
      const p = (i - 1) >>> 1;
      if (addCmp(v, h[p]) <= 0) break;
      h[i] = h[p];
      i = p;
    }
    h[i] = v;
  } else if (addCmp(v, h[0]) < 0) {
    let i = 0;
    for (;;) {
      let c = i * 2 + 1;
      if (c >= h.length) break;
      if (c + 1 < h.length && addCmp(h[c + 1], h[c]) > 0) c += 1;
      if (addCmp(h[c], v) <= 0) break;
      h[i] = h[c];
      i = c;
    }
    h[i] = v;
  }
};

const addSplits = (A, t) => {
  const out = [];
  if (t.length < 4 || t.length > 32 || !A.surfaces.has(t)) return out;
  for (let i = 1; i < t.length && out.length < 4; i += 1) {
    const a = t.slice(0, i), b = t.slice(i);
    if ((a.length < 2 && !/^\d$/.test(a)) || (b.length < 2 && !/^\d$/.test(b))) continue;
    if (!A.surfaces.has(a) || !A.surfaces.has(b) || ADD_STOP.has(a) || ADD_STOP.has(b)) continue;
    out.push(a, b);
  }
  return out;
};

const addPostingAt = (A, t, d) => {
  if (t < A.baseV) {
    let l = A.pStart[t], r = A.pStart[t + 1];
    const end = r;
    while (l < r) {
      const m = (l + r) >>> 1;
      if (A.pDoc[m] < d) l = m + 1;
      else r = m;
    }
    if (l < end && A.pDoc[l] === d) return A.pImpact[l];
  }
  const list = A.delta.get(t);
  if (list) {
    for (let i = 0; i < list.length; i += 2) {
      if (list[i] === d) {
        const f = list[i + 1];
        return 0.14 + 2.2 * f / (f + 1.2 * (0.48 + 0.52 * A.lengths[d] / Math.max(1, A.avg)));
      }
    }
  }
  return 0;
};

/**
 * Ranks the index for a query. exact, contiguous and pool are seq lists from SQLite: messages with
 * every query term, messages with the whole query as one phrase, and (for quoted phrases) the only
 * messages allowed. exactTier puts every exact match above every other result.
 * Returns { seqs, related, highlight }: related lists the seqs that lack some query word, and
 * highlight holds the stem ids worth marking in snippets.
 */
const additiveSearch = (A, q) => {
  const limitAll = Math.min(A.live, Math.floor(q.limit));
  const none = { seqs: [], related: [], highlight: new Set() };
  if (!(limitAll > 0)) return none;
  const limit = limitAll;
  const ts = addTokens(q.text);
  if (!ts.length) return none;
  const kindMask = q.kindMask || 0;
  const beforeSeq = q.beforeSeq === undefined ? Infinity : q.beforeSeq;
  const filtered = kindMask !== 0 || beforeSeq !== Infinity || A.removed > 0;
  const allowed = (d) =>
    !A.dead[d] && (kindMask === 0 || (kindMask & (1 << A.kinds[d])) !== 0) && A.ids[d] < beforeSeq;
  let pool = null;
  if (q.pool) {
    pool = [];
    for (let i = 0; i < q.pool.length; i += 1) {
      const d = A.seqToDoc.get(q.pool[i]);
      if (d !== undefined && allowed(d)) pool.push(d);
    }
    pool.sort((a, b) => a - b);
    if (!pool.length) return none;
  }
  const unique = [...new Set(ts)];
  let content = unique.filter((t) => !ADD_STOP.has(t));
  if (!content.length) content = unique;
  const exactIntent = q.exactTier || !!pool || (ts.length <= 9 && content.length >= unique.length * 0.75);
  const gs = [], gi = [], gcover = [];
  const byStem = new Map();
  for (const t of content) {
    const st = addStem(t);
    if (byStem.has(st)) continue;
    const g = gs.length, m = new Map();
    gs.push(m);
    byStem.set(st, g);
    const add = (u, w) => {
      if (u !== undefined && w > (m.get(u) || 0)) m.set(u, w);
    };
    const orig = A.dictionary.get(st);
    add(orig, 1);
    const syn = ADD_LEXICON.get(st);
    if (syn) for (const [s, w] of syn) add(A.dictionary.get(s), w);
    const parts = addSplits(A, t);
    // A split's parts may sit anywhere in a message, so they rank it but never stand in for the word.
    for (let i = 0; i < parts.length; i += 1) add(A.dictionary.get(addStem(parts[i])), 0.42);
    if (orig !== undefined && !pool && orig < A.pmiV) {
      for (let j = orig * ADD_NEIGHBORS, je = j + 8; j < je && A.neighbors[j] >= 0; j += 1) {
        add(A.neighbors[j], 0.09 + 0.23 * A.strength[j]);
      }
    }
    let fallback = 2;
    for (const u of m.keys()) fallback = Math.max(fallback, A.idf[u]);
    gi.push(orig !== undefined ? A.idf[orig] : Math.min(6, fallback));
    // For the related floor a word the history never uses is the most specific word of the query.
    gcover.push(orig !== undefined ? A.idf[orig] : addIdf(A.live, 0));
  }
  for (let i = 1; i < ts.length; i += 1) {
    const u = A.surfaces.get(ts[i - 1] + ts[i]);
    if (u === undefined) continue;
    for (const t of [ts[i - 1], ts[i]]) {
      const g = byStem.get(addStem(t));
      if (g !== undefined) gs[g].set(u, Math.max(0.92, gs[g].get(u) || 0));
    }
  }
  const highlight = new Set();
  for (const m of gs) for (const [u, w] of m) if (w >= 0.5) highlight.add(u);
  let mass = 0;
  for (let i = 0; i < gi.length; i += 1) mass += gi[i];
  mass = Math.max(0.01, mass);
  if (++A.epoch >= 0xffffffff) {
    A.visited.fill(0);
    A.exact.fill(0);
    A.contig.fill(0);
    A.epoch = 1;
  }
  const epoch = A.epoch;
  const { s1, best, visited, exact, contig, cg, cw, qvec } = A;
  const docs = [], changed = [], qkeys = [];
  const touch = (d) => {
    if (visited[d] !== epoch) {
      visited[d] = epoch;
      s1[d] = 0;
      docs.push(d);
    }
  };
  // Query side of the sparse feature map: each term plus its weighted PMI links.
  const project = (u, v) => {
    if (!qvec[u]) qkeys.push(u);
    qvec[u] += v;
    if (u >= A.pmiV) return;
    for (let j = u * ADD_NEIGHBORS, je = j + ADD_NEIGHBORS; j < je && A.neighbors[j] >= 0; j += 1) {
      const a = A.neighbors[j];
      if (!qvec[a]) qkeys.push(a);
      qvec[a] += 0.32 * A.strength[j] * v;
    }
  };
  const normFor = (d) => 1.2 * (0.48 + 0.52 * A.lengths[d] / Math.max(1, A.avg));

  if (pool) for (const d of pool) touch(d);
  for (let g = 0; g < gs.length; g += 1) {
    const updates = [];
    for (const [u, w] of gs[g]) {
      if (cg[u] === -1) changed.push(u);
      if (cg[u] === -1 || w > cw[u]) {
        cg[u] = g;
        cw[u] = w;
      }
      project(u, w * Math.min(A.weight[u], Math.pow(gi[g] + 1, 1.4)));
      const scale = w * Math.min(gi[g], A.idf[u] + 0.5);
      if (pool) {
        for (const d of pool) {
          const impact = addPostingAt(A, u, d);
          if (!impact) continue;
          if (!best[d]) updates.push(d);
          best[d] = Math.max(best[d], impact * scale);
        }
        continue;
      }
      if (u < A.baseV) {
        const base = A.pStart[u], df = A.pStart[u + 1] - base;
        const order = A.order.get(u);
        const total = order ? order.length : df;
        const n = Math.min(w < 0.85 ? 380 : total, total);
        for (let k = 0; k < n; k += 1) {
          const j = base + (order ? order[k] : k), d = A.pDoc[j];
          if (filtered && !allowed(d)) continue;
          if (!best[d]) updates.push(d);
          best[d] = Math.max(best[d], A.pImpact[j] * scale);
        }
      }
      const list = A.delta.get(u);
      if (list) {
        for (let i = 0; i < list.length; i += 2) {
          const d = list[i];
          if (filtered && !allowed(d)) continue;
          const f = list[i + 1];
          const impact = 0.14 + 2.2 * f / (f + normFor(d));
          if (!best[d]) updates.push(d);
          best[d] = Math.max(best[d], impact * scale);
        }
      }
    }
    for (const d of updates) {
      touch(d);
      s1[d] += best[d];
      best[d] = 0;
    }
  }
  if (q.exact) {
    for (let i = 0; i < q.exact.length; i += 1) {
      const d = A.seqToDoc.get(q.exact[i]);
      if (d === undefined || !allowed(d)) continue;
      touch(d);
      exact[d] = epoch;
    }
  }
  if (q.contiguous) {
    for (let i = 0; i < q.contiguous.length; i += 1) {
      const d = A.seqToDoc.get(q.contiguous[i]);
      if (d !== undefined && exact[d] === epoch) contig[d] = epoch;
    }
  }

  const heap = [], cap = Math.max(ADD_SHORTLIST, limit);
  const docPrior = (d, all) => A.prior[d] * (A.kinds[d] === 2 && !all ? 0.84 : 1);
  for (const d of docs) {
    const all = exact[d] === epoch;
    const contiguous = all && contig[d] === epoch;
    const tier = exactIntent && all ? (contiguous ? 2 : 1) : 0;
    const base = 0.6 * s1[d] / mass + (all ? 0.14 : 0) + (contiguous ? 0.18 : 0);
    addOffer(heap, { d, seq: A.ids[d], all, tier, s: base * docPrior(d, all) }, cap);
  }
  heap.sort(addCmp);
  const n = Math.min(ADD_SHORTLIST, heap.length);

  // Truncated RM3-style feedback from the best candidates' opening words.
  const fb = new Map();
  let used = 0;
  if (!pool) {
    for (let i = 0; i < n && used < 8; i += 1) {
      const { d, s } = heap[i];
      if (A.prior[d] < 1) continue;
      used += 1;
      const counts = new Map();
      for (let j = A.off[d]; j < A.off[d + 1]; j += 1) {
        const u = A.head[j];
        if (cg[u] < 0 && A.idf[u] >= 2 && !ADD_STOP_STEMS.has(A.stems[u])) counts.set(u, (counts.get(u) || 0) + 1);
      }
      const post = Math.exp(Math.min(2, s)) / Math.sqrt(24 + A.off[d + 1] - A.off[d]);
      for (const [u, f] of counts) {
        const e = fb.get(u) || { df: 0, v: 0 };
        e.df += 1;
        e.v += post * (1 + Math.log(f)) * A.idf[u];
        fb.set(u, e);
      }
    }
  }
  const feedback = new Map([...fb].filter(([, x]) => x.df >= 2)
    .sort((a, b) => b[1].v - a[1].v).slice(0, 6).map(([u, x]) => [u, x.v]));
  let fnorm = 0;
  for (const v of feedback.values()) fnorm += v * v;
  fnorm = Math.sqrt(fnorm);
  let qnorm = 0;
  for (const u of qkeys) qnorm += qvec[u] * qvec[u];
  qnorm = Math.sqrt(qnorm);
  const tf = new Float64Array(gs.length), anchors = new Uint8Array(gs.length);
  let na = 0;
  for (let i = 0; i < gi.length; i += 1) if (gi[i] >= 4) na += 1;
  const seen = A.seen;

  // Best-passage rerank: sliding concept-TF window with BM25 saturation and a soft BM25+ floor.
  for (let i = 0; i < n; i += 1) {
    const item = heap[i], d = item.d, lo = A.off[d], end = A.off[d + 1];
    let score = 0, peak = 0, start = lo, matched = 0;
    tf.fill(0);
    anchors.fill(0);
    const change = (u, sign) => {
      const g = cg[u];
      if (g < 0) return;
      const a = tf[g], b = Math.max(0, a + sign * cw[u]);
      tf[g] = b;
      score += gi[g] * (1.5 * (b - a) / ((1 + a) * (1 + b)) + 0.45 * (Math.min(1, b) - Math.min(1, a)));
    };
    for (let j = lo; j < end; j += 1) {
      if (j - lo >= ADD_WINDOW) change(A.head[j - ADD_WINDOW], -1);
      const u = A.head[j], g = cg[u];
      change(u, 1);
      if (g >= 0 && gi[g] >= 4 && cw[u] >= 0.75 && !anchors[g]) {
        anchors[g] = 1;
        matched += 1;
      }
      if (score > peak) {
        peak = score;
        start = Math.max(lo, j - ADD_WINDOW + 1);
      }
    }
    if (++A.winEpoch >= 0xffffffff) {
      seen.fill(0);
      A.winEpoch = 1;
    }
    const winEpoch = A.winEpoch;
    let fdot = 0, winNorm2 = 0, dot = 0;
    for (let j = start, e = Math.min(end, start + ADD_WINDOW); j < e; j += 1) {
      const u = A.head[j];
      if (seen[u] === winEpoch) continue;
      seen[u] = winEpoch;
      const w = A.weight[u];
      dot += w * qvec[u];
      winNorm2 += w * w;
      if (fnorm) fdot += (feedback.get(u) || 0) * w;
    }
    const wNorm = Math.sqrt(winNorm2) || 1;
    const cosine = dot / (qnorm * wNorm || 1);
    const rm = fdot / (fnorm * wNorm || 1);
    const anchor = na ? 1 + 0.35 * Math.pow(item.all ? 1 : matched / na, 1.5) : 1;
    const semanticBoost = item.all ? 0.18 * cosine : 0.72 * cosine + 0.14 * rm;
    item.s = anchor * (item.s + docPrior(d, item.all) * (0.86 * peak / mass + semanticBoost));
  }
  for (const u of changed) {
    cg[u] = -1;
    cw[u] = 0;
  }
  for (const u of qkeys) qvec[u] = 0;
  // A message without every query word stays only when the words it does hold (literally, through a
  // strong synonym, or as a compound) carry at least half of the query's specificity. So a query
  // about something never discussed returns nothing rather than a page of its generic words.
  let coverMass = 0;
  for (let g = 0; g < gcover.length; g += 1) coverMass += gcover[g];
  const covers = (d) => {
    let held = 0;
    for (let g = 0; g < gs.length; g += 1) {
      let best = 0;
      for (const [u, w] of gs[g]) if (w >= 0.5 && w > best && addPostingAt(A, u, d) > 0) best = w;
      held += gcover[g] * best;
    }
    return held >= ADD_RELATED_FLOOR * coverMass;
  };
  const top = heap.slice(0, n).sort(addCmp);
  const seqs = [], related = [];
  const take = (item) => {
    if (!item.all) {
      if (!covers(item.d)) return;
      related.push(item.seq);
    }
    seqs.push(item.seq);
  };
  for (let i = 0; i < top.length && seqs.length < limit; i += 1) take(top[i]);
  for (let i = n; i < heap.length && seqs.length < limit; i += 1) take(heap[i]);
  return { seqs, related, highlight };
};

// The indexed spellings of every stem the query reached directly or through a strong synonym,
// compound or split (not weak relations or PMI links), for snippet marks.
const additiveMarks = (A, highlight) => {
  const out = [];
  for (const t of highlight) {
    const forms = A.forms[t];
    if (typeof forms === "string") out.push(forms);
    else if (forms) for (let i = 0; i < forms.length && i < 32; i += 1) out.push(forms[i]);
  }
  return out;
};

const additiveKindMask = (kinds) => {
  let mask = 0;
  for (let i = 0; i < kinds.length; i += 1) mask |= ADD_KIND_BITS[kinds[i]] || 0;
  return mask;
};
`;