import { Database, type SQLQueryBindings } from "bun:sqlite";
import * as fs from "node:fs";
import { link, mkdir, open, readdir, rm, stat, utimes } from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { Worker } from "node:worker_threads";
import type { ConversationId, EntryRecord } from "@earendil-works/pi-durable";
import {
  agentHistoryKind,
  answerOwnHistoryWith,
  historyMessageText,
  historyQueryStatement,
  historyQuotedPhrases,
  historyRecordTokens,
  historySearchPlan,
  historyTermIdf,
  historyTermScore,
  OWN_READ_RECORDS_MAX,
  pageHistoryStems,
  rankHistoryMatches,
  type HistoryCorpus,
  type HistoryRecord,
  type HistorySearchKind,
  type HistorySearchPlan,
  type OwnHistoryEngine,
  type OwnHistoryRow,
} from "@stella/contracts/history-search";
import { drawnPartsAsText } from "@stella/contracts/inline-views";
import { historyEntryEffect, removedHistoryTargets, type HistoryEntriesAfter, type OwnHistoryIndex } from "../stella/own-history.ts";
import { getAdditiveRuntime, HISTORY_ADDITIVE_SOURCE } from "./history-additive.ts";

const FORMAT = 2;
const ADDITIVE_SIDECAR_SUFFIX = ".additive.v1";
const sidecarPathOf = (file: string): string => `${file}${ADDITIVE_SIDECAR_SUFFIX}`;
const RESULT_MAX_BYTES = 1024 * 1024;
const UNUSED_FOR_MS = 30 * 24 * 60 * 60_000;
const SWEEP_EVERY_MS = 24 * 60 * 60_000;
const UTIMES_THROTTLE_MS = 60_000;
const MAX_OPEN_INDEXES = 16;
const IDLE_INDEX_CLOSE_MS = 60_000;
// The relevance layer holds RAM per index (about 80 MB for 30k messages); only the most recently
// searched indexes keep one, and none past this many messages (those rank on FTS5 alone).
const MAX_ADDITIVE_INDEXES = 2;
const ADDITIVE_MAX_DOCUMENTS = 250_000;
const EMPTY_STEM = "";

const SCHEMA = [
  `CREATE TABLE journal (
    seq INTEGER PRIMARY KEY,
    kind TEXT NOT NULL,
    turn_id TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    role TEXT,
    hidden INTEGER NOT NULL DEFAULT 0,
    payload_json TEXT NOT NULL
  )`,
  `CREATE VIRTUAL TABLE journal_fts USING fts5(
    text, turn_id UNINDEXED, role UNINDEXED, created_at UNINDEXED, tokenize = 'porter unicode61'
  )`,
  "CREATE TABLE history_records (seq INTEGER PRIMARY KEY, kind TEXT NOT NULL, token_count INTEGER NOT NULL)",
  "CREATE VIRTUAL TABLE history_terms USING fts5(stems, tokenize = 'ascii', content = '', contentless_delete = 1)",
  "CREATE TABLE history_removed (seq INTEGER PRIMARY KEY)",
  "CREATE TABLE history_state (singleton INTEGER PRIMARY KEY CHECK (singleton = 1), after INTEGER NOT NULL)",
  "INSERT INTO history_state (singleton, after) VALUES (1, 0)",
  `PRAGMA user_version = ${FORMAT}`,
];

const rebuildable = (error: unknown): boolean =>
  error instanceof Error && (error.name === "SQLiteError" || error.message.startsWith("history index format"));

/**
 * An image is not copied into the index, where it was nine tenths of the file: its row names the entry and which of the
 * entry's images it is (`stella-entry-image:<seq>.<n>`), and an answer that has such a row takes it from the store.
 */
const ENTRY_IMAGE = "stella-entry-image:";
const LONG_BASE64 = /"((?:data:[\w.+/-]{1,64};base64,)?)([A-Za-z0-9+/]{4096,}={0,2})"/g;
const ENTRY_IMAGE_REF = /stella-entry-image:(\d+)\.(\d+)/g;

const indexedPayload = (row: { seq: number; payload: unknown }): string => {
  let count = 0;
  return JSON.stringify(row.payload).replace(LONG_BASE64, (_whole, prefix: string) => `"${prefix}${ENTRY_IMAGE}${row.seq}.${count++}"`);
};

/** Entries this close together are read in one go: each read waits its turn behind what the chat itself does. */
const READ_TOGETHER_WITHIN = 200;
/** As many entries with images as one read brings: they can be megabytes each, and the chat waits meanwhile. */
const READ_TOGETHER_MOST = 48;

/** The payloads of the entries `seqs` names, from the store. */
const payloadsOf = async (seqs: Iterable<number>, entriesAfter: HistoryEntriesAfter): Promise<Map<number, unknown>> => {
  const wanted = [...new Set(seqs)].sort((left, right) => left - right);
  const payloads = new Map<number, unknown>();
  for (let at = 0; at < wanted.length; ) {
    let end = at + 1;
    while (end < wanted.length && end - at < READ_TOGETHER_MOST && wanted[end]! - wanted[end - 1]! <= READ_TOGETHER_WITHIN) end++;
    const through = wanted[end - 1]!;
    for (let after = wanted[at]! - 1; after < through; ) {
      const { entries, done } = await entriesAfter(after, through);
      for (const entry of entries) {
        after = Number(entry.id);
        if (wanted.includes(after)) payloads.set(after, historyEntryEffect(entry).row?.payload);
      }
      if (done || entries.length === 0) break;
    }
    at = end;
  }
  return payloads;
};

/** SQL can repeat one reference many times, or name a whole chat in a small result. Read only one
 * entry at a time, charging every use before retaining any image or constructing expanded cells. */
const fillSqlImages = async (rows: Record<string, unknown>[], entriesAfter: HistoryEntriesAfter): Promise<void> => {
  type Wanted = { uses: number; refBytes: number; image?: string };
  const wanted = new Map<number, Map<number, Wanted>>();
  for (const row of rows) {
    for (const value of Object.values(row)) {
      if (typeof value !== "string" || !value.includes(ENTRY_IMAGE)) continue;
      for (const [ref, seq, which] of value.matchAll(ENTRY_IMAGE_REF)) {
        const id = Number(seq);
        const index = Number(which);
        if (!Number.isSafeInteger(id) || id < 1 || !Number.isSafeInteger(index)) continue;
        let images = wanted.get(id);
        if (!images) wanted.set(id, (images = new Map()));
        const item = images.get(index) ?? { uses: 0, refBytes: 0 };
        item.uses++;
        item.refBytes += ref.length;
        images.set(index, item);
      }
    }
  }
  if (wanted.size === 0) return;
  let bytes = Buffer.byteLength(JSON.stringify(rows), "utf8");
  for (const [id, images] of wanted) {
    const { entries } = await entriesAfter(id - 1, id);
    const entry = entries[0];
    if (!entry || Number(entry.id) !== id) continue;
    const payload = historyEntryEffect(entry).row?.payload;
    if (payload === undefined) continue;
    let index = 0;
    for (const match of JSON.stringify(payload).matchAll(LONG_BASE64)) {
      const item = images.get(index++);
      if (!item) continue;
      // Both the marker and base64 are unescaped ASCII in JSON, so the byte delta is exact.
      const image = match[2]!;
      bytes += image.length * item.uses - item.refBytes;
      assertSqlSize(bytes);
      // Don't retain a slice of a potentially much larger serialized entry.
      item.image = Buffer.from(image, "ascii").toString("ascii");
    }
  }
  for (const row of rows) {
    for (const [column, value] of Object.entries(row)) {
      if (typeof value !== "string" || !value.includes(ENTRY_IMAGE)) continue;
      row[column] = value.replace(ENTRY_IMAGE_REF, (ref, seq, which) => wanted.get(Number(seq))?.get(Number(which))?.image ?? ref);
    }
  }
};

/** An index's answer with the images its rows name, read from the store. */
const withEntryImages = async (answer: unknown, entriesAfter: HistoryEntriesAfter): Promise<unknown> => {
  if (Array.isArray(answer)) {
    await fillSqlImages(answer, entriesAfter);
    return answer;
  }
  const records = ((answer as { records?: OwnHistoryRow[] } | undefined)?.records ?? []).filter((record) => JSON.stringify(record.payload).includes(ENTRY_IMAGE));
  if (records.length === 0) return answer;
  const payloads = await payloadsOf(records.map((record) => record.seq), entriesAfter);
  for (const record of records) {
    const payload = payloads.get(record.seq);
    if (payload !== undefined) record.payload = JSON.parse(JSON.stringify(payload));
  }
  return answer;
};

const assertSqlSize = (size: number): void => {
  if (size > RESULT_MAX_BYTES) {
    throw new Error(`history.sql result exceeds ${RESULT_MAX_BYTES} bytes; add a LIMIT or select fewer columns.`);
  }
};

/** The format an index file was made with, from its header; an older one is made again when it is next asked. */
const formatOf = async (file: string): Promise<number | undefined> => {
  const handle = await open(file, "r").catch(() => undefined);
  if (!handle) return undefined;
  try {
    const { bytesRead, buffer } = await handle.read(Buffer.alloc(4), 0, 4, 60);
    return bytesRead === 4 ? buffer.readUInt32BE(0) : undefined;
  } finally {
    await handle.close();
  }
};

const removeIndexFile = async (file: string): Promise<void> => {
  closeFastHandle(file);
  await Promise.all(["", "-wal", "-shm", ADDITIVE_SIDECAR_SUFFIX].map((suffix) => rm(`${file}${suffix}`, { force: true })));
};

type ExtractedEntry = {
  id: number;
  removes?: readonly number[];
  row?: {
    seq: number;
    kind: "message";
    turnId: string;
    createdAtMs: number;
    role: OwnHistoryRow["role"];
    payloadJson: string;
    text?: string;
    searchKind?: HistorySearchKind;
  };
};

type SerializedSearchPlan = {
  text: string;
  phrases: string[][];
  terms: string[][];
  kinds: HistorySearchKind[];
  limit: number;
  order?: "relevance" | "newest";
  beforeSeq?: number;
};

type WorkerSearchResult = {
  winners: HistoryRecord[];
  corpus: HistoryCorpus;
  /** Set when the relevance layer ranked the winners: their order is final. */
  ranked?: boolean;
  /** The lowercased words the relevance layer matched for the query (synonyms, compound parts). */
  words?: string[];
  /** The winners' seqs that lack some query word (found through other words). */
  related?: number[];
};

const ASCII_WS = /\s+/g;
const UNICODE_WS = /\s+/gu;
const NON_ASCII = /[^\x00-\x7f]/;

const normalizeSpaces = (raw: string): string => {
  if (!NON_ASCII.test(raw)) {
    return raw.replace(ASCII_WS, " ").trim();
  }
  return raw.replace(UNICODE_WS, " ").trim();
};

const extractEntries = (entries: readonly EntryRecord[]): ExtractedEntry[] => {
  const out: ExtractedEntry[] = new Array(entries.length);
  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i]!;
    const effect = historyEntryEffect(entry);
    const id = Number(entry.id);
    if (!effect.row) {
      out[i] = effect.removes ? { id, removes: effect.removes } : { id };
      continue;
    }
    const row = effect.row;
    let text: string | undefined;
    let searchKind: HistorySearchKind | undefined;
    if (row.role !== "toolResult") {
      const normalized = normalizeSpaces(historyMessageText(row.payload, drawnPartsAsText));
      const kind = agentHistoryKind(row.role, normalized);
      if (kind && normalized) {
        text = normalized;
        searchKind = kind;
      }
    }
    out[i] = {
      id,
      ...(effect.removes ? { removes: effect.removes } : {}),
      row: {
        seq: row.seq,
        kind: row.kind,
        turnId: row.turnId,
        createdAtMs: row.createdAtMs,
        role: row.role,
        payloadJson: indexedPayload(row),
        ...(text !== undefined && searchKind !== undefined ? { text, searchKind } : {}),
      },
    };
  }
  return out;
};

const WORKER_SOURCE = `
const { parentPort, workerData } = require("node:worker_threads");
const { Database } = require("bun:sqlite");
const fs = require("node:fs");
const { format, resultMaxBytes, emptyStem, maxOpenIndexes, idleCloseMs, schema, ownReadMax, maxAdditiveIndexes, additiveMaxDocuments } = workerData;
${HISTORY_ADDITIVE_SOURCE}

const HISTORY_WORDS = /[\\p{L}\\p{N}]+/gu;
const HISTORY_ASCII_WORDS = /[a-z0-9]+/g;
const HISTORY_NON_ASCII = /[^\\x00-\\x7f]/;
const COMBINING_MARKS = /\\p{M}/gu;

const stem = (token) => {
  const len = token.length;
  if (len <= 3) return token;
  const last = token.charCodeAt(len - 1);
  if (last === 115) {
    if (len >= 9 && token.endsWith("ations")) return token.slice(0, -6);
    if (len >= 7 && token.endsWith("ings")) return token.slice(0, -4);
    if (len >= 6 && token.endsWith("ies")) return token.slice(0, -3) + "y";
    if (len >= 5 && token.endsWith("es")) return token.slice(0, -2);
    return token.slice(0, -1);
  }
  if (last === 110) return len >= 8 && token.endsWith("ation") ? token.slice(0, -5) : token;
  if (last === 121) {
    if (len >= 8 && token.endsWith("ingly")) return token.slice(0, -5);
    if (len >= 7 && token.endsWith("edly")) return token.slice(0, -4);
    if (len >= 5 && token.endsWith("ly")) return token.slice(0, -2);
    return token;
  }
  if (last === 103) return len >= 6 && token.endsWith("ing") ? token.slice(0, -3) : token;
  if (last === 100) {
    if (len >= 6 && token.endsWith("ied")) return token.slice(0, -3) + "y";
    if (len >= 5 && token.endsWith("ed")) return token.slice(0, -2);
    return token;
  }
  return token;
};

const historyWordStem = (word) => {
  if (!HISTORY_NON_ASCII.test(word)) return stem(word.toLowerCase());
  const m = word.normalize("NFKD").replace(COMBINING_MARKS, "").toLowerCase().match(HISTORY_WORDS);
  return stem(m ? m[0] : "");
};

const makeStemCache = () => {
  const unicodeCache = new Map();
  return (text) => {
    if (!HISTORY_NON_ASCII.test(text)) {
      const matches = text.toLowerCase().match(HISTORY_ASCII_WORDS);
      if (!matches) return { count: 0, joined: "" };
      for (let i = 0; i < matches.length; i += 1) {
        matches[i] = stem(matches[i]);
      }
      return { count: matches.length, joined: matches.join(" ") };
    }
    const matches = text.match(HISTORY_WORDS);
    if (!matches) return { count: 0, joined: "" };
    for (let i = 0; i < matches.length; i += 1) {
      const word = matches[i];
      if (!HISTORY_NON_ASCII.test(word)) {
        matches[i] = stem(word.toLowerCase()) || emptyStem;
      } else {
        let value = unicodeCache.get(word);
        if (value === undefined) {
          value = historyWordStem(word);
          if (unicodeCache.size < 4096) unicodeCache.set(word, value);
        }
        matches[i] = value || emptyStem;
      }
    }
    return { count: matches.length, joined: matches.join(" ") };
  };
};

const historyTermIdf = (documents, containing) =>
  Math.log(1 + (Math.max(1, documents) - containing + 0.5) / (containing + 0.5));

const historyTermScore = (idf, frequency, length, averageLength) =>
  (idf * frequency * 2.2) / (frequency + 1.2 * (0.25 + 0.75 * (length / averageLength)));

const openDb = (file, privateBuild) => {
  const db = new Database(file, { create: true });
  try {
    db.run("PRAGMA busy_timeout = 5000");
    db.run(privateBuild ? "PRAGMA journal_mode = MEMORY" : "PRAGMA journal_mode = WAL");
    db.run(privateBuild ? "PRAGMA synchronous = OFF" : "PRAGMA synchronous = NORMAL");
    if (!privateBuild) db.run("PRAGMA cache_size = -4096");
    const version = db.query("PRAGMA user_version").get().user_version;
    if (version === format) return db;
    if (version !== 0) throw new Error("history index format " + version);
    db.transaction(() => {
      for (const sql of schema) db.run(sql);
    })();
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
};

const prepareHandle = (db, isStage, file) => {
  const removed = new Set();
  for (const row of db.query("SELECT seq FROM history_removed").all()) removed.add(row.seq);
  const corpusByKind = new Map();
  const after = db.query("SELECT after FROM history_state WHERE singleton = 1").get().after;
  return {
    db,
    file: file || null,
    isStage,
    after,
    removed,
    corpusByKind,
    corpusLoaded: false,
    vocabReady: false,
    additive: null,
    lastUsedAt: Date.now(),
    stemsOf: isStage ? makeStemCache() : null,
    stmts: {
      markRemoved: db.query("INSERT OR IGNORE INTO history_removed (seq) VALUES (?)"),
      getRecordMeta: db.query("SELECT kind, token_count FROM history_records WHERE seq = ?"),
      drops: [
        db.query("DELETE FROM journal WHERE seq = ?"),
        db.query("DELETE FROM journal_fts WHERE rowid = ?"),
        db.query("DELETE FROM history_records WHERE seq = ?"),
        db.query("DELETE FROM history_terms WHERE rowid = ?"),
      ],
      insertRow: db.query("INSERT OR REPLACE INTO journal (seq, kind, turn_id, created_at, role, payload_json) VALUES (?, ?, ?, ?, ?, ?)"),
      insertText: db.query("INSERT INTO journal_fts (rowid, text, turn_id, role, created_at) VALUES (?, ?, ?, ?, ?)"),
      insertRecord: db.query("INSERT OR REPLACE INTO history_records (seq, kind, token_count) VALUES (?, ?, ?)"),
      insertStems: db.query("INSERT INTO history_terms (rowid, stems) VALUES (?, ?)"),
      setAfter: db.query("UPDATE history_state SET after = ? WHERE singleton = 1"),
      readRange: db.query("SELECT seq, kind, turn_id, created_at, role, payload_json FROM journal WHERE seq >= ? AND seq <= ? ORDER BY seq LIMIT ?"),
      termDocCount: null,
      termFreqs: null,
      termWithLen: null,
      termOffsets: null,
      matchSeqs: isStage ? null : db.query("SELECT rowid AS seq FROM history_terms WHERE history_terms MATCH ?"),
      matchCount: isStage ? null : db.query("SELECT COUNT(*) AS n FROM history_terms WHERE history_terms MATCH ?"),
      additiveRows: isStage ? null : db.query("SELECT rowid AS seq, role AS kind, text FROM journal_fts ORDER BY rowid"),
      additiveRowsAfter: isStage ? null : db.query("SELECT rowid AS seq, role AS kind, text FROM journal_fts WHERE rowid > ? ORDER BY rowid"),
    },
  };
};

const ensureVocab = (handle) => {
  if (handle.vocabReady || handle.isStage) return;
  const db = handle.db;
  db.run("CREATE VIRTUAL TABLE IF NOT EXISTS temp.word_positions USING fts5vocab(main, history_terms, instance)");
  db.run("CREATE VIRTUAL TABLE IF NOT EXISTS temp.word_stats USING fts5vocab(main, history_terms, row)");
  handle.stmts.termDocCount = db.query("SELECT doc FROM word_stats WHERE term = ?");
  handle.stmts.termFreqs = db.query("SELECT v.doc AS seq, COUNT(*) AS frequency FROM word_positions v WHERE v.term = ? GROUP BY v.doc");
  handle.stmts.termWithLen = db.query("SELECT v.doc AS seq, r.token_count AS length, COUNT(*) AS frequency FROM word_positions v JOIN history_records r ON r.seq = v.doc WHERE v.term = ? GROUP BY v.doc");
  handle.stmts.termOffsets = db.query("SELECT v.doc AS seq, v.offset AS pos FROM word_positions v WHERE v.term = ?");
  handle.vocabReady = true;
};

const ensureCorpusByKind = (handle) => {
  if (handle.corpusLoaded || handle.isStage) return;
  handle.corpusByKind.clear();
  for (const row of handle.db.query("SELECT kind, COUNT(*) AS documents, COALESCE(SUM(token_count), 0) AS tokens FROM history_records GROUP BY kind").all()) {
    handle.corpusByKind.set(row.kind, { documents: row.documents, tokens: row.tokens });
  }
  handle.corpusLoaded = true;
};

const openHandles = new Map();
const stageHandles = new Map();

const additiveHandles = new Set();

const dropAdditive = (handle) => {
  handle.additive = null;
  additiveHandles.delete(handle);
};

// The relevance layer for an open index, loaded via zero-copy mmap sidecar when present (or built
// on first relevance search and persisted to <file>.additive.v1), kept until the index closes, the
// delta outgrows it, or a more recently searched index needs the room.
const ensureAdditive = (handle) => {
  if (handle.additive) {
    additiveHandles.delete(handle);
    additiveHandles.add(handle);
    return handle.additive;
  }
  const sidecarPath = handle.file ? handle.file + ".additive.v1" : null;
  let A = null;
  if (sidecarPath && fs.existsSync(sidecarPath)) {
    const loaded = additiveLoadSidecar(fs, sidecarPath);
    if (loaded && loaded.afterSeq <= handle.after) {
      let ok = true;
      if (loaded.afterSeq < handle.after) {
        if (handle.removed.size > 0) {
          for (const seq of handle.removed) {
            if (!additiveRemove(loaded.A, seq)) {
              ok = false;
              break;
            }
          }
        }
        if (ok) {
          const deltaRows = handle.stmts.additiveRowsAfter.all(loaded.afterSeq);
          if (deltaRows.length > Math.max(2000, Math.floor(loaded.A.baseN * 0.25))) {
            ok = false;
          } else {
            for (let i = 0; i < deltaRows.length; i += 1) {
              const r = deltaRows[i];
              if (handle.removed.has(r.seq)) continue;
              if (!additiveAppend(loaded.A, r.seq, r.kind, r.text)) {
                ok = false;
                break;
              }
            }
          }
        }
      } else if (!handle.corpusLoaded) {
        handle.corpusByKind.clear();
        for (const [k, v] of loaded.corpusByKind) {
          handle.corpusByKind.set(k, { documents: v.documents, tokens: v.tokens });
        }
        handle.corpusLoaded = true;
      }
      if (ok) A = loaded.A;
    }
  }
  if (!A) {
    ensureCorpusByKind(handle);
    let documents = 0;
    for (const bucket of handle.corpusByKind.values()) documents += bucket.documents;
    if (documents === 0 || documents > additiveMaxDocuments) return null;
    A = additiveBuild(handle.stmts.additiveRows.all());
    if (sidecarPath && A.N > 0) {
      additiveWriteSidecar(fs, A, sidecarPath, handle.after, handle.corpusByKind);
    }
  }
  handle.additive = A;
  additiveHandles.add(handle);
  while (additiveHandles.size > maxAdditiveIndexes) {
    const oldest = additiveHandles.values().next().value;
    if (oldest === undefined) break;
    dropAdditive(oldest);
  }
  return handle.additive;
};

const closeHandle = (handle) => {
  dropAdditive(handle);
  try {
    handle.db.close();
  } catch {}
};

const evictFile = (file) => {
  const existing = openHandles.get(file);
  if (existing) {
    openHandles.delete(file);
    closeHandle(existing);
  }
};

const getHandle = (file) => {
  let handle = openHandles.get(file);
  if (handle) {
    openHandles.delete(file);
    openHandles.set(file, handle);
    handle.lastUsedAt = Date.now();
    return handle;
  }
  const db = openDb(file, false);
  try {
    handle = prepareHandle(db, false, file);
  } catch (error) {
    db.close();
    throw error;
  }
  openHandles.set(file, handle);
  while (openHandles.size > maxOpenIndexes) {
    const oldestKey = openHandles.keys().next().value;
    if (oldestKey === undefined) break;
    const oldest = openHandles.get(oldestKey);
    openHandles.delete(oldestKey);
    closeHandle(oldest);
  }
  return handle;
};

setInterval(() => {
  const now = Date.now();
  for (const [file, handle] of openHandles) {
    if (now - handle.lastUsedAt >= idleCloseMs) {
      openHandles.delete(file);
      closeHandle(handle);
    }
  }
}, Math.max(5000, Math.floor(idleCloseMs / 2))).unref();

const adjustCorpus = (handle, kind, docDelta, tokenDelta) => {
  if (handle.isStage || !handle.corpusLoaded) return;
  let bucket = handle.corpusByKind.get(kind);
  if (!bucket) {
    if (docDelta <= 0) return;
    bucket = { documents: 0, tokens: 0 };
    handle.corpusByKind.set(kind, bucket);
  }
  bucket.documents += docDelta;
  bucket.tokens += tokenDelta;
};

const applyBatch = (handle, entries, inOuterTx) => {
  if (entries.length === 0) return handle.after;
  const { stmts, removed } = handle;
  const stemsOf = handle.stemsOf || makeStemCache();
  const run = () => {
    for (let i = 0; i < entries.length; i += 1) {
      const entry = entries[i];
      if (entry.removes && entry.removes.length > 0) {
        for (let j = 0; j < entry.removes.length; j += 1) {
          const target = entry.removes[j];
          if (!removed.has(target)) {
            removed.add(target);
            stmts.markRemoved.run(target);
          }
          if (!handle.isStage) {
            const prev = stmts.getRecordMeta.get(target);
            if (prev) adjustCorpus(handle, prev.kind, -1, -prev.token_count);
            if (handle.additive && !additiveRemove(handle.additive, target)) dropAdditive(handle);
          }
          for (let d = 0; d < stmts.drops.length; d += 1) stmts.drops[d].run(target);
        }
      }
      const row = entry.row;
      if (!row || removed.has(row.seq)) continue;
      stmts.insertRow.run(row.seq, row.kind, row.turnId, row.createdAtMs, row.role, row.payloadJson);
      if (!row.searchKind || !row.text) continue;
      stmts.insertText.run(row.seq, row.text, row.turnId, row.searchKind, row.createdAtMs);
      const stemmed = stemsOf(row.text);
      stmts.insertRecord.run(row.seq, row.searchKind, stemmed.count);
      adjustCorpus(handle, row.searchKind, 1, stemmed.count);
      if (handle.additive && !additiveAppend(handle.additive, row.seq, row.searchKind, row.text)) dropAdditive(handle);
      stmts.insertStems.run(row.seq, stemmed.joined);
    }
    const lastId = entries[entries.length - 1].id;
    handle.after = lastId;
    if (!inOuterTx) stmts.setAfter.run(lastId);
  };
  if (inOuterTx) run();
  else {
    try {
      handle.db.transaction(run)();
    } catch (error) {
      // The relevance layer may hold rows SQLite just rolled back.
      if (handle.additive) dropAdditive(handle);
      throw error;
    }
  }
  return handle.after;
};

const kindFilter = (plan) => {
  const clauses = [];
  const params = [];
  if (plan.kinds.length > 0) {
    clauses.push("r.kind IN (" + plan.kinds.map(() => "?").join(", ") + ")");
    for (let i = 0; i < plan.kinds.length; i += 1) params.push(plan.kinds[i]);
  }
  if (plan.beforeSeq !== undefined) {
    clauses.push("r.seq < ?");
    params.push(plan.beforeSeq);
  }
  return { sql: clauses.length > 0 ? " AND " + clauses.join(" AND ") : "", params };
};

const computeCorpus = (handle, plan, filter) => {
  if (plan.order === "newest") return { documents: 0, tokens: 0 };
  if (plan.beforeSeq === undefined) {
    ensureCorpusByKind(handle);
    let documents = 0;
    let tokens = 0;
    if (plan.kinds.length === 0) {
      for (const bucket of handle.corpusByKind.values()) {
        documents += bucket.documents;
        tokens += bucket.tokens;
      }
    } else {
      for (let i = 0; i < plan.kinds.length; i += 1) {
        const bucket = handle.corpusByKind.get(plan.kinds[i]);
        if (bucket) {
          documents += bucket.documents;
          tokens += bucket.tokens;
        }
      }
    }
    return { documents, tokens };
  }
  return handle.db.query(
    "SELECT COUNT(*) AS documents, COALESCE(SUM(r.token_count), 0) AS tokens FROM history_records r WHERE 1" + filter.sql
  ).get(...filter.params);
};

const fetchWinners = (db, seqs) => {
  if (seqs.length === 0) return [];
  return db.query(
    "SELECT r.seq AS seq, r.kind AS kind, f.text AS text, f.turn_id AS turnId, f.created_at AS createdAtMs " +
    "FROM history_records r JOIN journal_fts f ON f.rowid = r.seq " +
    "WHERE r.seq IN (" + seqs.map(() => "?").join(", ") + ")"
  ).all(...seqs);
};

const countPhraseHits = (db, stmts, phrase, matchedSet) => {
  // Build map: seq -> Set/Array of offsets for word 0, then advance through phrase[1..k-1].
  let positionsByDoc = new Map();
  const rows0 = stmts.termOffsets.all(phrase[0]);
  for (let i = 0; i < rows0.length; i += 1) {
    const r = rows0[i];
    if (!matchedSet.has(r.seq)) continue;
    let arr = positionsByDoc.get(r.seq);
    if (!arr) {
      arr = [];
      positionsByDoc.set(r.seq, arr);
    }
    arr.push(r.pos);
  }
  for (let offset = 1; offset < phrase.length; offset += 1) {
    const rowsN = stmts.termOffsets.all(phrase[offset]);
    const nextLookup = new Map();
    for (let i = 0; i < rowsN.length; i += 1) {
      const r = rowsN[i];
      if (!positionsByDoc.has(r.seq)) continue;
      let set = nextLookup.get(r.seq);
      if (!set) {
        set = new Set();
        nextLookup.set(r.seq, set);
      }
      set.add(r.pos);
    }
    const survived = new Map();
    for (const [seq, starts] of positionsByDoc) {
      const nextSet = nextLookup.get(seq);
      if (!nextSet) continue;
      const kept = [];
      for (let i = 0; i < starts.length; i += 1) {
        if (nextSet.has(starts[i] + offset)) kept.push(starts[i]);
      }
      if (kept.length > 0) survived.set(seq, kept);
    }
    positionsByDoc = survived;
    if (positionsByDoc.size === 0) break;
  }
  const counts = new Map();
  for (const [seq, starts] of positionsByDoc) counts.set(seq, starts.length);
  return counts;
};

const runSearch = (handle, plan) => {
  if (!plan.limit) return { winners: [], corpus: { documents: 0, tokens: 0 } };
  const db = handle.db;
  const stmts = handle.stmts;
  const filter = kindFilter(plan);
  const newest = plan.order === "newest";
  const columns = "r.seq AS seq, r.kind AS kind, f.text AS text, f.turn_id AS turnId, f.created_at AS createdAtMs";

  if (newest) {
    const corpus = { documents: 0, tokens: 0 };
    const phrases = plan.terms.map((phrase) => '"' + phrase.join(" ") + '"').join(" AND ");
    const winners = db.query(
      "SELECT " + columns + " FROM history_terms t " +
      "JOIN history_records r ON r.seq = t.rowid JOIN journal_fts f ON f.rowid = t.rowid " +
      "WHERE history_terms MATCH ?" + filter.sql + " ORDER BY t.rowid DESC LIMIT ?"
    ).all(phrases, ...filter.params, plan.limit);
    return { winners, corpus };
  }

  let additive = null;
  try {
    additive = ensureAdditive(handle);
  } catch {
    dropAdditive(handle);
  }
  const corpus = computeCorpus(handle, plan, filter);
  if (additive) return runAdditiveSearch(handle, additive, plan, corpus);

  // FTS5 alone: every term required, BM25 with each term's own IDF.
  ensureVocab(handle);
  const allSingleWord = plan.terms.every((phrase) => phrase.length === 1);
  if (allSingleWord) {
    const uniqueIndex = new Map();
    const uniqueTerms = [];
    for (let i = 0; i < plan.terms.length; i += 1) {
      const word = plan.terms[i][0];
      if (!uniqueIndex.has(word)) {
        const stat = stmts.termDocCount.get(word);
        if (!stat || stat.doc === 0) return { winners: [], corpus };
        uniqueIndex.set(word, uniqueTerms.length);
        uniqueTerms.push({ word, docCount: stat.doc });
      }
    }
    // Order rarest term first so intersection stays minimal.
    uniqueTerms.sort((a, b) => a.docCount - b.docCount);
    const wordToSortedIdx = new Map();
    for (let i = 0; i < uniqueTerms.length; i += 1) wordToSortedIdx.set(uniqueTerms[i].word, i);
    const planTermSortedIdx = plan.terms.map((phrase) => wordToSortedIdx.get(phrase[0]));

    const firstRows = filter.sql === ""
      ? stmts.termWithLen.all(uniqueTerms[0].word)
      : db.query(
          "SELECT v.doc AS seq, r.token_count AS length, COUNT(*) AS frequency " +
          "FROM word_positions v JOIN history_records r ON r.seq = v.doc " +
          "WHERE v.term = ?" + filter.sql + " GROUP BY v.doc"
        ).all(uniqueTerms[0].word, ...filter.params);
    if (firstRows.length === 0) return { winners: [], corpus };

    const termDocuments = plan.terms.map((phrase) => uniqueTerms[wordToSortedIdx.get(phrase[0])].docCount);
    if (uniqueTerms.length === 1) {
      const matching = firstRows.length;
      const idf = historyTermIdf(corpus.documents, matching);
      const average = corpus.tokens / Math.max(1, corpus.documents);
      const repeats = plan.terms.length;
      const scored = new Array(matching);
      for (let i = 0; i < matching; i += 1) {
        const row = firstRows[i];
        let score = 0;
        const single = historyTermScore(idf, row.frequency, row.length, average);
        for (let r = 0; r < repeats; r += 1) score += single;
        scored[i] = { seq: row.seq, score };
      }
      scored.sort((a, b) => b.score - a.score || b.seq - a.seq);
      const topSeqs = scored.slice(0, plan.limit).map((w) => w.seq);
      return { winners: fetchWinners(db, topSeqs), corpus: { ...corpus, matching, termDocuments: plan.terms.map(() => matching) } };
    }

    let candidates = new Map();
    for (let i = 0; i < firstRows.length; i += 1) {
      const row = firstRows[i];
      candidates.set(row.seq, { length: row.length, freqs: [row.frequency] });
    }
    for (let t = 1; t < uniqueTerms.length; t += 1) {
      const rows = stmts.termFreqs.all(uniqueTerms[t].word);
      const next = new Map();
      for (let i = 0; i < rows.length; i += 1) {
        const row = rows[i];
        const prev = candidates.get(row.seq);
        if (!prev) continue;
        prev.freqs.push(row.frequency);
        next.set(row.seq, prev);
      }
      candidates = next;
      if (candidates.size === 0) return { winners: [], corpus };
    }

    const matching = candidates.size;
    const idfs = termDocuments.map((containing) =>
      historyTermIdf(corpus.documents, Math.min(Math.max(1, corpus.documents), containing)));
    const average = corpus.tokens / Math.max(1, corpus.documents);
    const scored = new Array(matching);
    let idx = 0;
    for (const [seq, info] of candidates) {
      let score = 0;
      for (let j = 0; j < planTermSortedIdx.length; j += 1) {
        score += historyTermScore(idfs[j], info.freqs[planTermSortedIdx[j]], info.length, average);
      }
      scored[idx++] = { seq, score };
    }
    scored.sort((a, b) => b.score - a.score || b.seq - a.seq);
    const topSeqs = scored.slice(0, plan.limit).map((w) => w.seq);
    return { winners: fetchWinners(db, topSeqs), corpus: { ...corpus, matching, termDocuments } };
  }

  // Phrase or mixed phrase + word relevance query: get exact matching seqs without reading texts first.
  const phrases = plan.terms.map((phrase) => '"' + phrase.join(" ") + '"').join(" AND ");
  const matched = db.query(
    "SELECT r.seq AS seq, r.token_count AS length FROM history_terms t " +
    "JOIN history_records r ON r.seq = t.rowid " +
    "WHERE history_terms MATCH ?" + filter.sql
  ).all(phrases, ...filter.params);
  const matching = matched.length;
  if (matching === 0) return { winners: [], corpus };
  const termDocuments = plan.terms.map((phrase) => stmts.matchCount.get('"' + phrase.join(" ") + '"').n);
  if (matching <= plan.limit * 2) {
    return { winners: fetchWinners(db, matched.map((m) => m.seq)), corpus: { ...corpus, matching, termDocuments } };
  }

  const matchedSet = new Set();
  const lengthBySeq = new Map();
  for (let i = 0; i < matching; i += 1) {
    matchedSet.add(matched[i].seq);
    lengthBySeq.set(matched[i].seq, matched[i].length);
  }
  const termCounts = new Array(plan.terms.length);
  const cachedTermCounts = new Map();
  for (let i = 0; i < plan.terms.length; i += 1) {
    const phrase = plan.terms[i];
    const key = phrase.join(" ");
    let counts = cachedTermCounts.get(key);
    if (!counts) {
      if (phrase.length === 1) {
        counts = new Map();
        const rows = stmts.termFreqs.all(phrase[0]);
        for (let r = 0; r < rows.length; r += 1) {
          if (matchedSet.has(rows[r].seq)) counts.set(rows[r].seq, rows[r].frequency);
        }
      } else {
        counts = countPhraseHits(db, stmts, phrase, matchedSet);
      }
      cachedTermCounts.set(key, counts);
    }
    termCounts[i] = counts;
  }

  const idfs = termDocuments.map((containing) =>
    historyTermIdf(corpus.documents, Math.min(Math.max(1, corpus.documents), containing)));
  const average = corpus.tokens / Math.max(1, corpus.documents);
  const scored = new Array(matching);
  for (let i = 0; i < matching; i += 1) {
    const seq = matched[i].seq;
    const len = lengthBySeq.get(seq);
    let score = 0;
    for (let t = 0; t < termCounts.length; t += 1) {
      const freq = termCounts[t].get(seq) || 0;
      if (freq > 0) score += historyTermScore(idfs[t], freq, len, average);
    }
    scored[i] = { seq, score };
  }
  scored.sort((a, b) => b.score - a.score || b.seq - a.seq);
  const topSeqs = scored.slice(0, plan.limit).map((w) => w.seq);
  return { winners: fetchWinners(db, topSeqs), corpus: { ...corpus, matching, termDocuments } };
};

const ftsExpression = (phrases) => phrases.map((phrase) => '"' + phrase.join(" ") + '"').join(" AND ");

// Relevance through the additive layer. SQLite FTS5 still decides the exact tier: messages with
// every term (and every quoted phrase), the whole query as one phrase above those, and with quoted
// phrases nothing outside them. The layer ranks inside that tier and fills below it.
const runAdditiveSearch = (handle, additive, plan, corpus) => {
  const { db, stmts } = handle;
  const seqsOf = (expression) => {
    const rows = stmts.matchSeqs.all(expression);
    const seqs = new Array(rows.length);
    for (let i = 0; i < rows.length; i += 1) seqs[i] = rows[i].seq;
    return seqs;
  };
  const exact = seqsOf(ftsExpression(plan.terms));
  const words = plan.terms.flat();
  // The whole query as one phrase can only be among the exact matches.
  const contiguous = words.length > 1 && exact.length > 0
    ? (plan.terms.length === 1 ? exact : seqsOf(ftsExpression([words])))
    : null;
  const pool = plan.phrases && plan.phrases.length > 0 ? seqsOf(ftsExpression(plan.phrases)) : null;
  const { seqs, related, highlight } = additiveSearch(additive, {
    text: plan.text,
    limit: plan.limit,
    kindMask: additiveKindMask(plan.kinds),
    beforeSeq: plan.beforeSeq,
    exact,
    contiguous,
    pool,
    exactTier: true,
  });
  if (seqs.length === 0) return { winners: [], corpus: { ...corpus, matching: exact.length } };
  const bySeq = new Map();
  for (const row of fetchWinners(db, seqs)) bySeq.set(row.seq, row);
  const winners = [];
  for (let i = 0; i < seqs.length; i += 1) {
    const row = bySeq.get(seqs[i]);
    if (row) winners.push(row);
  }
  return {
    winners,
    corpus: { ...corpus, matching: exact.length },
    ranked: true,
    words: additiveMarks(additive, highlight),
    ...(related.length ? { related } : {}),
  };
};

const runRead = (handle, fromSeq, toSeq) => {
  const rows = handle.stmts.readRange.all(fromSeq, toSeq, ownReadMax + 1);
  const take = Math.min(rows.length, ownReadMax);
  const records = new Array(take);
  for (let i = 0; i < take; i += 1) {
    const row = rows[i];
    records[i] = {
      seq: row.seq,
      kind: row.kind,
      turnId: row.turn_id,
      createdAtMs: row.created_at,
      role: row.role,
      payload: JSON.parse(row.payload_json),
    };
  }
  return { records, complete: rows.length <= ownReadMax };
};

const runSql = (handle, statement, params) => {
  const db = handle.db;
  db.run("PRAGMA query_only = ON");
  let result;
  try {
    const prepared = db.prepare(statement);
    try {
      result = prepared.all(...params);
    } finally {
      prepared.finalize();
    }
  } finally {
    db.run("PRAGMA query_only = OFF");
  }
  const json = JSON.stringify(result);
  const size = Buffer.byteLength(json, "utf8");
  if (size > resultMaxBytes) {
    throw new Error("history.sql result exceeds " + resultMaxBytes + " bytes; add a LIMIT or select fewer columns.");
  }
  return result;
};

const handleRequest = (req) => {
  switch (req.op) {
    case "stageOpen": {
      const db = openDb(req.stage, true);
      try {
        db.run("PRAGMA cache_size = -32768");
        db.run("PRAGMA temp_store = MEMORY");
        db.run("PRAGMA locking_mode = EXCLUSIVE");
        db.run("BEGIN");
        stageHandles.set(req.stage, prepareHandle(db, true, req.stage));
      } catch (error) {
        db.close();
        throw error;
      }
      return undefined;
    }
    case "stageBatch": {
      const handle = stageHandles.get(req.stage);
      if (!handle) throw new Error("Stage index is not open");
      applyBatch(handle, req.entries, true);
      return undefined;
    }
    case "stageCommit": {
      const handle = stageHandles.get(req.stage);
      if (!handle) return undefined;
      stageHandles.delete(req.stage);
      try {
        handle.stmts.setAfter.run(handle.after);
        handle.db.run("COMMIT");
        handle.db.run("PRAGMA journal_mode = WAL");
      } finally {
        closeHandle(handle);
      }
      return undefined;
    }
    case "stageAbort": {
      const handle = stageHandles.get(req.stage);
      if (handle) {
        stageHandles.delete(req.stage);
        closeHandle(handle);
      }
      return undefined;
    }
    case "getAfter": {
      const handle = getHandle(req.file);
      return handle.after;
    }
    case "addEntries": {
      const handle = getHandle(req.file);
      return applyBatch(handle, req.entries, false);
    }
    case "search": {
      const handle = getHandle(req.file);
      return runSearch(handle, req.plan);
    }
    case "read": {
      const handle = getHandle(req.file);
      return runRead(handle, req.fromSeq, req.toSeq);
    }
    case "sql": {
      const handle = getHandle(req.file);
      return runSql(handle, req.statement, req.params);
    }
    case "evict": {
      evictFile(req.file);
      return undefined;
    }
  }
  throw new Error("Unknown history index op " + req.op);
};

parentPort.on("message", (req) => {
  let reply;
  try {
    reply = { id: req.id, value: handleRequest(req) };
  } catch (error) {
    reply = {
      id: req.id,
      error: {
        name: error && error.name,
        message: String((error && error.message) || error),
        code: error && error.code,
        errno: error && error.errno,
      },
    };
  }
  parentPort.postMessage(reply);
});
`;

type WorkerError = { name?: string; message: string; code?: unknown; errno?: unknown };

const rebuildWorkerError = (error: WorkerError): Error => {
  const rebuilt = new Error(error.message) as Error & { code?: unknown; errno?: unknown };
  if (error.name) rebuilt.name = error.name;
  if (error.code !== undefined) rebuilt.code = error.code;
  if (error.errno !== undefined) rebuilt.errno = error.errno;
  return rebuilt;
};

class HistoryIndexWorkerClient {
  private worker: Worker | undefined;
  private readonly waiting = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void }>();
  private nextId = 0;

  private ensure(): Worker {
    if (this.worker) return this.worker;
    const worker = new Worker(WORKER_SOURCE, {
      eval: true,
      name: "history-index",
      workerData: {
        format: FORMAT,
        resultMaxBytes: RESULT_MAX_BYTES,
        emptyStem: EMPTY_STEM,
        maxOpenIndexes: MAX_OPEN_INDEXES,
        idleCloseMs: IDLE_INDEX_CLOSE_MS,
        schema: SCHEMA,
        ownReadMax: OWN_READ_RECORDS_MAX,
        maxAdditiveIndexes: MAX_ADDITIVE_INDEXES,
        additiveMaxDocuments: ADDITIVE_MAX_DOCUMENTS,
      },
    });
    worker.unref();
    worker.on("message", (reply: { id: number; value?: unknown; error?: WorkerError }) => {
      const waiter = this.waiting.get(reply.id);
      if (!waiter) return;
      this.waiting.delete(reply.id);
      if (this.waiting.size === 0) worker.unref();
      if (reply.error) waiter.reject(rebuildWorkerError(reply.error));
      else waiter.resolve(reply.value);
    });
    const reset = (reason: Error) => {
      if (this.worker === worker) this.worker = undefined;
      for (const waiter of this.waiting.values()) waiter.reject(reason);
      this.waiting.clear();
    };
    worker.on("error", (error) =>
      reset(new Error(`History index worker failed: ${error instanceof Error ? error.message : String(error)}`)),
    );
    worker.on("exit", (code) => reset(new Error(`History index worker exited (${code}).`)));
    this.worker = worker;
    return worker;
  }

  request<T>(payload: Record<string, unknown>): Promise<T> {
    const worker = this.ensure();
    const id = this.nextId++;
    const { promise, resolve, reject } = Promise.withResolvers<T>();
    this.waiting.set(id, { resolve: resolve as (value: unknown) => void, reject });
    if (this.waiting.size === 1) worker.ref();
    worker.postMessage({ ...payload, id });
    return promise;
  }
}

let sharedWorker: HistoryIndexWorkerClient | null | undefined;

const getIndexWorker = (): HistoryIndexWorkerClient | null => {
  if (sharedWorker !== undefined) return sharedWorker;
  if (!process.versions.bun) {
    sharedWorker = null;
    return null;
  }
  try {
    sharedWorker = new HistoryIndexWorkerClient();
  } catch {
    sharedWorker = null;
  }
  return sharedWorker;
};

const openIndexSync = (file: string, privateBuild = false): Database => {
  const db = new Database(file, { create: true });
  try {
    db.run("PRAGMA busy_timeout = 5000");
    db.run(privateBuild ? "PRAGMA journal_mode = MEMORY" : "PRAGMA journal_mode = WAL");
    db.run(privateBuild ? "PRAGMA synchronous = OFF" : "PRAGMA synchronous = NORMAL");
    const version = (db.query("PRAGMA user_version").get() as { user_version: number }).user_version;
    if (version === FORMAT) return db;
    if (version !== 0) throw new Error(`history index format ${version}`);
    db.transaction(() => {
      for (const sql of SCHEMA) db.run(sql);
    })();
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
};

const indexedAfterSync = (db: Database): number =>
  (db.query("SELECT after FROM history_state WHERE singleton = 1").get() as { after: number }).after;

const addEntriesSync = (db: Database, entries: readonly EntryRecord[]): void => {
  if (entries.length === 0) return;
  const isRemoved = db.query<{ seq: number }, [number]>("SELECT seq FROM history_removed WHERE seq = ?");
  const markRemoved = db.query("INSERT OR IGNORE INTO history_removed (seq) VALUES (?)");
  const drops = [
    db.query("DELETE FROM journal WHERE seq = ?"),
    db.query("DELETE FROM journal_fts WHERE rowid = ?"),
    db.query("DELETE FROM history_records WHERE seq = ?"),
    db.query("DELETE FROM history_terms WHERE rowid = ?"),
  ];
  const insertRow = db.query(
    "INSERT OR REPLACE INTO journal (seq, kind, turn_id, created_at, role, payload_json) VALUES (?, ?, ?, ?, ?, ?)",
  );
  const insertText = db.query(
    "INSERT INTO journal_fts (rowid, text, turn_id, role, created_at) VALUES (?, ?, ?, ?, ?)",
  );
  const insertRecord = db.query("INSERT OR REPLACE INTO history_records (seq, kind, token_count) VALUES (?, ?, ?)");
  const insertStems = db.query("INSERT INTO history_terms (rowid, stems) VALUES (?, ?)");
  const setAfter = db.query("UPDATE history_state SET after = ? WHERE singleton = 1");
  const stemsOf = pageHistoryStems();
  const addRow = (row: OwnHistoryRow) => {
    if (isRemoved.get(row.seq)) return;
    insertRow.run(row.seq, row.kind, row.turnId, row.createdAtMs, row.role, indexedPayload(row));
    if (row.role === "toolResult") return;
    const text = historyMessageText(row.payload, drawnPartsAsText).replace(/\s+/gu, " ").trim();
    const kind = agentHistoryKind(row.role, text);
    if (!kind || !text) return;
    insertText.run(row.seq, text, row.turnId, kind, row.createdAtMs);
    const tokens = stemsOf(text);
    insertRecord.run(row.seq, kind, tokens.length);
    insertStems.run(row.seq, tokens.map((token) => token || EMPTY_STEM).join(" "));
  };
  db.transaction(() => {
    for (const entry of entries) {
      const effect = historyEntryEffect(entry);
      for (const target of effect.removes ?? []) {
        markRemoved.run(target);
        for (const drop of drops) drop.run(target);
      }
      if (effect.row) addRow(effect.row);
    }
    setAfter.run(Number(entries[entries.length - 1]!.id));
  })();
};

const kindFilterSync = (plan: HistorySearchPlan): { sql: string; params: SQLQueryBindings[] } => {
  const clauses: string[] = [];
  const params: SQLQueryBindings[] = [];
  if (plan.kinds.size > 0) {
    clauses.push(`r.kind IN (${[...plan.kinds].map(() => "?").join(", ")})`);
    params.push(...plan.kinds);
  }
  if (plan.beforeSeq !== undefined) {
    clauses.push("r.seq < ?");
    params.push(plan.beforeSeq);
  }
  return { sql: clauses.length > 0 ? ` AND ${clauses.join(" AND ")}` : "", params };
};

const indexEngineSync = (db: Database): OwnHistoryEngine => ({
  search: (text, options) => {
    const plan = historySearchPlan(text, options);
    if (!plan.limit) return [];
    const filter = kindFilterSync(plan);
    const newest = plan.order === "newest";
    const corpus = newest
      ? { documents: 0, tokens: 0 }
      : db.query<{ documents: number; tokens: number }, SQLQueryBindings[]>(
          `SELECT COUNT(*) AS documents, COALESCE(SUM(r.token_count), 0) AS tokens FROM history_records r WHERE 1${filter.sql}`,
        ).get(...filter.params)!;
    const columns = "r.seq AS seq, r.kind AS kind, f.text AS text, f.turn_id AS turnId, f.created_at AS createdAtMs";
    let found: HistoryRecord[];
    let matching: number | undefined;
    if (!newest && plan.terms.length === 1 && plan.terms[0]!.length === 1) {
      db.run("CREATE VIRTUAL TABLE temp.word_positions USING fts5vocab(main, history_terms, instance)");
      const counts = db.query<{ seq: number; length: number; frequency: number }, SQLQueryBindings[]>(
        `SELECT v.doc AS seq, r.token_count AS length, COUNT(*) AS frequency
         FROM word_positions v JOIN history_records r ON r.seq = v.doc
         WHERE v.term = ?${filter.sql} GROUP BY v.doc`,
      ).all(plan.terms[0]![0]!, ...filter.params);
      matching = counts.length;
      if (!matching) return [];
      const idf = historyTermIdf(corpus.documents, matching);
      const average = corpus.tokens / Math.max(1, corpus.documents);
      const winners = counts
        .map(({ seq, frequency, length }) => ({ seq, score: historyTermScore(idf, frequency, length, average) }))
        .sort((a, b) => b.score - a.score || b.seq - a.seq)
        .slice(0, plan.limit);
      found = db.query<HistoryRecord, number[]>(
        `SELECT ${columns} FROM history_records r JOIN journal_fts f ON f.rowid = r.seq
         WHERE r.seq IN (${winners.map(() => "?").join(", ")})`,
      ).all(...winners.map(({ seq }) => seq));
    } else {
      const phrases = plan.terms.map((phrase) => `"${phrase.join(" ")}"`).join(" AND ");
      found = db.query<HistoryRecord, SQLQueryBindings[]>(
        `SELECT ${columns} FROM history_terms t
         JOIN history_records r ON r.seq = t.rowid JOIN journal_fts f ON f.rowid = t.rowid
         WHERE history_terms MATCH ?${filter.sql}${newest ? " ORDER BY t.rowid DESC LIMIT ?" : ""}`,
      ).all(phrases, ...filter.params, ...(newest ? [plan.limit] : []));
    }
    const tokenized = found.map((record) => ({ record, ...historyRecordTokens(record.text) }));
    const termDocuments = newest
      ? undefined
      : plan.terms.map(
          (phrase) =>
            db
              .query<{ n: number }, [string]>("SELECT COUNT(*) AS n FROM history_terms WHERE history_terms MATCH ?")
              .get(`"${phrase.join(" ")}"`)!.n,
        );
    return rankHistoryMatches(plan, tokenized, { ...corpus, matching, ...(termDocuments ? { termDocuments } : {}) });
  },
  read: (fromSeq, toSeq) => {
    const rows = db
      .query(
        `SELECT seq, kind, turn_id, created_at, role, payload_json FROM journal
         WHERE seq >= ? AND seq <= ? ORDER BY seq LIMIT ?`,
      )
      .all(fromSeq, toSeq, OWN_READ_RECORDS_MAX + 1) as Array<{
      seq: number;
      kind: "message";
      turn_id: string;
      created_at: number;
      role: OwnHistoryRow["role"];
      payload_json: string;
    }>;
    const records: OwnHistoryRow[] = rows.slice(0, OWN_READ_RECORDS_MAX).map((row) => ({
      seq: row.seq,
      kind: row.kind,
      turnId: row.turn_id,
      createdAtMs: row.created_at,
      role: row.role,
      payload: JSON.parse(row.payload_json) as unknown,
    }));
    return { records, complete: rows.length <= OWN_READ_RECORDS_MAX };
  },
  sql: (query, params) => {
    const statement = historyQueryStatement(query);
    db.run("PRAGMA query_only = ON");
    let result: Record<string, unknown>[];
    try {
      const prepared = db.prepare(statement);
      try {
        result = prepared.all(...(params as SQLQueryBindings[])) as Record<string, unknown>[];
      } finally {
        prepared.finalize();
      }
    } finally {
      db.run("PRAGMA query_only = OFF");
    }
    assertSqlSize(Buffer.byteLength(JSON.stringify(result), "utf8"));
    return result;
  },
});

const FAST_HISTORY_WORDS = /[\p{L}\p{N}]+/gu;
const FAST_HISTORY_ASCII_WORDS = /[a-z0-9]+/g;
const FAST_COMBINING_MARKS = /\p{M}/gu;

const fastStem = (token: string): string => {
  const len = token.length;
  if (len <= 3) return token;
  const last = token.charCodeAt(len - 1);
  if (last === 115) {
    if (len >= 9 && token.endsWith("ations")) return token.slice(0, -6);
    if (len >= 7 && token.endsWith("ings")) return token.slice(0, -4);
    if (len >= 6 && token.endsWith("ies")) return `${token.slice(0, -3)}y`;
    if (len >= 5 && token.endsWith("es")) return token.slice(0, -2);
    return token.slice(0, -1);
  }
  if (last === 110) return len >= 8 && token.endsWith("ation") ? token.slice(0, -5) : token;
  if (last === 121) {
    if (len >= 8 && token.endsWith("ingly")) return token.slice(0, -5);
    if (len >= 7 && token.endsWith("edly")) return token.slice(0, -4);
    if (len >= 5 && token.endsWith("ly")) return token.slice(0, -2);
    return token;
  }
  if (last === 103) return len >= 6 && token.endsWith("ing") ? token.slice(0, -3) : token;
  if (last === 100) {
    if (len >= 6 && token.endsWith("ied")) return `${token.slice(0, -3)}y`;
    if (len >= 5 && token.endsWith("ed")) return token.slice(0, -2);
    return token;
  }
  return token;
};

const fastWordStem = (word: string): string => {
  if (!NON_ASCII.test(word)) return fastStem(word.toLowerCase());
  const m = word.normalize("NFKD").replace(FAST_COMBINING_MARKS, "").toLowerCase().match(FAST_HISTORY_WORDS);
  return fastStem(m ? m[0]! : "");
};

const makeFastStemCache = (): ((text: string) => { count: number; joined: string }) => {
  const unicodeCache = new Map<string, string>();
  return (text: string) => {
    if (!NON_ASCII.test(text)) {
      const matches = text.toLowerCase().match(FAST_HISTORY_ASCII_WORDS);
      if (!matches) return { count: 0, joined: "" };
      for (let i = 0; i < matches.length; i += 1) {
        matches[i] = fastStem(matches[i]!);
      }
      return { count: matches.length, joined: matches.join(" ") };
    }
    const matches = text.match(FAST_HISTORY_WORDS);
    if (!matches) return { count: 0, joined: "" };
    for (let i = 0; i < matches.length; i += 1) {
      const word = matches[i]!;
      if (!NON_ASCII.test(word)) {
        matches[i] = fastStem(word.toLowerCase()) || EMPTY_STEM;
      } else {
        let value = unicodeCache.get(word);
        if (value === undefined) {
          value = fastWordStem(word);
          if (unicodeCache.size < 4096) unicodeCache.set(word, value);
        }
        matches[i] = value || EMPTY_STEM;
      }
    }
    return { count: matches.length, joined: matches.join(" ") };
  };
};

type FastCorpusBucket = { documents: number; tokens: number };

type FastSearchHandle = {
  file: string;
  db: Database;
  after: number;
  removed: Set<number>;
  corpusByKind: Map<string, FastCorpusBucket>;
  corpusLoaded: boolean;
  additive: unknown;
  lastUsedAt: number;
  matchSeqs: ReturnType<Database["query"]>;
  additiveRowsAfter: ReturnType<Database["query"]>;
};

const MAX_FAST_HANDLES = 4;
const fastHandles = new Map<string, FastSearchHandle>();
let fastSweepTimer: ReturnType<typeof setInterval> | null = null;

const closeFastHandle = (file: string): void => {
  const handle = fastHandles.get(file);
  if (!handle) return;
  fastHandles.delete(file);
  handle.additive = null;
  try {
    handle.db.close();
  } catch {}
};

const ensureFastSweepTimer = (): void => {
  if (fastSweepTimer) return;
  fastSweepTimer = setInterval(() => {
    const now = Date.now();
    for (const [file, handle] of fastHandles) {
      if (now - handle.lastUsedAt >= IDLE_INDEX_CLOSE_MS) {
        fastHandles.delete(file);
        handle.additive = null;
        try {
          handle.db.close();
        } catch {}
      }
    }
    if (fastHandles.size === 0 && fastSweepTimer) {
      clearInterval(fastSweepTimer);
      fastSweepTimer = null;
    }
  }, Math.max(5000, Math.floor(IDLE_INDEX_CLOSE_MS / 2)));
  fastSweepTimer.unref();
};

const seedFastHandle = (
  file: string,
  after: number,
  additive: unknown,
  corpusByKind: Map<string, FastCorpusBucket>,
  removed: Set<number>,
): FastSearchHandle | null => {
  closeFastHandle(file);
  let db: Database;
  try {
    db = new Database(file, { create: false });
    db.run("PRAGMA busy_timeout = 5000");
    db.run("PRAGMA cache_size = -4096");
  } catch {
    return null;
  }
  const handle: FastSearchHandle = {
    file,
    db,
    after,
    removed: new Set(removed),
    corpusByKind: new Map(corpusByKind),
    corpusLoaded: true,
    additive,
    lastUsedAt: Date.now(),
    matchSeqs: db.query("SELECT rowid AS seq FROM history_terms WHERE history_terms MATCH ?"),
    additiveRowsAfter: db.query("SELECT rowid AS seq, role AS kind, text FROM journal_fts WHERE rowid > ? ORDER BY rowid"),
  };
  fastHandles.set(file, handle);
  while (fastHandles.size > MAX_FAST_HANDLES) {
    const oldest = fastHandles.keys().next().value;
    if (oldest === undefined) break;
    closeFastHandle(oldest);
  }
  ensureFastSweepTimer();
  return handle;
};

const getFastHandle = (file: string): FastSearchHandle | null => {
  const existing = fastHandles.get(file);
  if (existing) {
    fastHandles.delete(file);
    fastHandles.set(file, existing);
    existing.lastUsedAt = Date.now();
    return existing;
  }
  const sidecarPath = sidecarPathOf(file);
  if (!fs.existsSync(sidecarPath)) return null;
  let db: Database;
  try {
    db = new Database(file, { create: false });
  } catch {
    return null;
  }
  try {
    db.run("PRAGMA busy_timeout = 5000");
    db.run("PRAGMA cache_size = -4096");
    const version = (db.query("PRAGMA user_version").get() as { user_version: number } | null)?.user_version;
    if (version !== FORMAT) {
      db.close();
      return null;
    }
    const stateRow = db.query("SELECT after FROM history_state WHERE singleton = 1").get() as { after: number } | null;
    if (!stateRow) {
      db.close();
      return null;
    }
    const after = stateRow.after;
    const rt = getAdditiveRuntime();
    const loaded = rt.additiveLoadSidecar(fs, sidecarPath);
    if (!loaded || loaded.afterSeq > after) {
      db.close();
      return null;
    }
    const removed = new Set<number>();
    for (const row of db.query("SELECT seq FROM history_removed").all() as Array<{ seq: number }>) {
      removed.add(row.seq);
    }
    const additiveRowsAfter = db.query("SELECT rowid AS seq, role AS kind, text FROM journal_fts WHERE rowid > ? ORDER BY rowid");
    let corpusLoaded = false;
    const corpusByKind = new Map<string, FastCorpusBucket>();
    if (loaded.afterSeq < after) {
      for (const seq of removed) {
        if (!rt.additiveRemove(loaded.A, seq)) {
          db.close();
          return null;
        }
      }
      const deltaRows = additiveRowsAfter.all(loaded.afterSeq) as Array<{ seq: number; kind: string; text: string }>;
      if (deltaRows.length > 2000) {
        db.close();
        return null;
      }
      for (let i = 0; i < deltaRows.length; i += 1) {
        const r = deltaRows[i]!;
        if (removed.has(r.seq)) continue;
        if (!rt.additiveAppend(loaded.A, r.seq, r.kind, r.text)) {
          db.close();
          return null;
        }
      }
    } else {
      for (const [k, v] of loaded.corpusByKind) {
        corpusByKind.set(k, { documents: v.documents, tokens: v.tokens });
      }
      corpusLoaded = true;
    }
    const handle: FastSearchHandle = {
      file,
      db,
      after,
      removed,
      corpusByKind,
      corpusLoaded,
      additive: loaded.A,
      lastUsedAt: Date.now(),
      matchSeqs: db.query("SELECT rowid AS seq FROM history_terms WHERE history_terms MATCH ?"),
      additiveRowsAfter,
    };
    fastHandles.set(file, handle);
    while (fastHandles.size > MAX_FAST_HANDLES) {
      const oldest = fastHandles.keys().next().value;
      if (oldest === undefined) break;
      closeFastHandle(oldest);
    }
    ensureFastSweepTimer();
    return handle;
  } catch {
    try {
      db.close();
    } catch {}
    return null;
  }
};

const fastFtsExpression = (phrases: readonly (readonly string[])[]): string =>
  phrases.map((phrase) => `"${phrase.join(" ")}"`).join(" AND ");

const fastFetchWinners = (db: Database, seqs: readonly number[]): HistoryRecord[] => {
  if (seqs.length === 0) return [];
  return db
    .query<HistoryRecord, number[]>(
      "SELECT r.seq AS seq, r.kind AS kind, f.text AS text, f.turn_id AS turnId, f.created_at AS createdAtMs " +
        "FROM history_records r JOIN journal_fts f ON f.rowid = r.seq " +
        `WHERE r.seq IN (${seqs.map(() => "?").join(", ")})`,
    )
    .all(...seqs);
};

const runFastSearch = (handle: FastSearchHandle, args: Record<string, unknown>): unknown =>
  answerOwnHistoryWith(
    {
      search: (text, options) => {
        const plan = historySearchPlan(text, options);
        if (!plan.limit) return [];
        const filter = kindFilterSync(plan);
        const newest = plan.order === "newest";
        if (newest) {
          const columns = "r.seq AS seq, r.kind AS kind, f.text AS text, f.turn_id AS turnId, f.created_at AS createdAtMs";
          const phrases = fastFtsExpression(plan.terms);
          const winners = handle.db
            .query<HistoryRecord, SQLQueryBindings[]>(
              `SELECT ${columns} FROM history_terms t ` +
                "JOIN history_records r ON r.seq = t.rowid JOIN journal_fts f ON f.rowid = t.rowid " +
                `WHERE history_terms MATCH ?${filter.sql} ORDER BY t.rowid DESC LIMIT ?`,
            )
            .all(phrases, ...filter.params, plan.limit);
          if (winners.length === 0) return [];
          const tokenized = winners.map((record) => ({ record, ...historyRecordTokens(record.text) }));
          return rankHistoryMatches(plan, tokenized, { documents: 0, tokens: 0 });
        }

        let corpus: { documents: number; tokens: number };
        if (plan.beforeSeq === undefined) {
          if (!handle.corpusLoaded) {
            handle.corpusByKind.clear();
            for (const row of handle.db
              .query("SELECT kind, COUNT(*) AS documents, COALESCE(SUM(token_count), 0) AS tokens FROM history_records GROUP BY kind")
              .all() as Array<{ kind: string; documents: number; tokens: number }>) {
              handle.corpusByKind.set(row.kind, { documents: row.documents, tokens: row.tokens });
            }
            handle.corpusLoaded = true;
          }
          let documents = 0;
          let tokens = 0;
          if (plan.kinds.size === 0) {
            for (const bucket of handle.corpusByKind.values()) {
              documents += bucket.documents;
              tokens += bucket.tokens;
            }
          } else {
            for (const kind of plan.kinds) {
              const bucket = handle.corpusByKind.get(kind);
              if (bucket) {
                documents += bucket.documents;
                tokens += bucket.tokens;
              }
            }
          }
          corpus = { documents, tokens };
        } else {
          corpus = handle.db
            .query<{ documents: number; tokens: number }, SQLQueryBindings[]>(
              `SELECT COUNT(*) AS documents, COALESCE(SUM(r.token_count), 0) AS tokens FROM history_records r WHERE 1${filter.sql}`,
            )
            .get(...filter.params)!;
        }

        const rt = getAdditiveRuntime();
        const seqsOf = (expression: string): number[] => {
          const rows = handle.matchSeqs.all(expression) as Array<{ seq: number }>;
          const seqs = new Array<number>(rows.length);
          for (let i = 0; i < rows.length; i += 1) seqs[i] = rows[i]!.seq;
          return seqs;
        };
        const phrases = historyQuotedPhrases(text);
        const exact = seqsOf(fastFtsExpression(plan.terms));
        const words = plan.terms.flat();
        const contiguous =
          words.length > 1 && exact.length > 0
            ? plan.terms.length === 1
              ? exact
              : seqsOf(fastFtsExpression([words]))
            : null;
        const pool = phrases.length > 0 ? seqsOf(fastFtsExpression(phrases)) : null;
        const { seqs, related, highlight } = rt.additiveSearch(handle.additive, {
          text,
          limit: plan.limit,
          kindMask: rt.additiveKindMask([...plan.kinds]),
          beforeSeq: plan.beforeSeq,
          exact,
          contiguous,
          pool,
          exactTier: true,
        });
        if (seqs.length === 0) return [];
        const bySeq = new Map<number, HistoryRecord>();
        for (const row of fastFetchWinners(handle.db, seqs)) bySeq.set(row.seq, row);
        const winners: HistoryRecord[] = [];
        for (let i = 0; i < seqs.length; i += 1) {
          const row = bySeq.get(seqs[i]!);
          if (row) winners.push(row);
        }
        if (winners.length === 0) return [];
        const tokenized = winners.map((record) => ({ record, ...historyRecordTokens(record.text) }));
        const wordsList = rt.additiveMarks(handle.additive, highlight);
        return rankHistoryMatches(plan, tokenized, { ...corpus, matching: exact.length }, {
          ranked: true,
          words: wordsList,
          ...(related.length ? { related } : {}),
        });
      },
      read: () => {
        throw new Error("unreachable");
      },
      sql: () => {
        throw new Error("unreachable");
      },
    },
    args,
  );

type FirstBuildResult = {
  after: number;
  additive: unknown;
  corpusByKind: Map<string, FastCorpusBucket>;
  removed: Set<number>;
};

const linkUnavailable = (error: unknown): boolean =>
  error instanceof Error &&
  ["EPERM", "EACCES", "EOPNOTSUPP", "ENOTSUP", "ENOSYS", "EINVAL"].includes((error as NodeJS.ErrnoException).code ?? "");

const buildFirstIndex = async (
  file: string,
  entriesAfter: HistoryEntriesAfter,
): Promise<FirstBuildResult | undefined> => {
  const stage = `${file}.building-${randomUUID()}.sqlite`;
  const probe = `${stage}.probe.sqlite`;
  const fd = await open(stage, "wx+", 0o600);
  try {
    try {
      await link(stage, probe);
    } catch (error) {
      if (linkUnavailable(error)) return undefined;
      throw error;
    }
    await rm(probe);
    let lastStaged = 0;
    const removed = new Set<number>();
    const corpusByKind = new Map<string, FastCorpusBucket>();
    const stageAdditiveRows: Array<{ seq: number; kind: string; text: string }> = [];
    let removedInStage = false;
    const db = new Database(stage, { create: true });
    try {
      db.run("PRAGMA page_size = 16384");
      db.run("PRAGMA busy_timeout = 5000");
      db.run("PRAGMA journal_mode = OFF");
      db.run("PRAGMA synchronous = OFF");
      db.run("PRAGMA temp_store = MEMORY");
      db.run("PRAGMA cache_size = -131072");
      db.run("PRAGMA locking_mode = EXCLUSIVE");
      db.transaction(() => {
        for (const sql of SCHEMA) db.run(sql);
      })();
      const markRemoved = db.query("INSERT OR IGNORE INTO history_removed (seq) VALUES (?)");
      const getRecordMeta = db.query<{ kind: string; token_count: number }, [number]>(
        "SELECT kind, token_count FROM history_records WHERE seq = ?",
      );
      const drops = [
        db.query("DELETE FROM journal WHERE seq = ?"),
        db.query("DELETE FROM journal_fts WHERE rowid = ?"),
        db.query("DELETE FROM history_records WHERE seq = ?"),
        db.query("DELETE FROM history_terms WHERE rowid = ?"),
      ];
      const insertRow = db.query(
        "INSERT OR REPLACE INTO journal (seq, kind, turn_id, created_at, role, payload_json) VALUES (?, ?, ?, ?, ?, ?)",
      );
      const insertText = db.query(
        "INSERT INTO journal_fts (rowid, text, turn_id, role, created_at) VALUES (?, ?, ?, ?, ?)",
      );
      const insertRecord = db.query("INSERT OR REPLACE INTO history_records (seq, kind, token_count) VALUES (?, ?, ?)");
      const insertStems = db.query("INSERT INTO history_terms (rowid, stems) VALUES (?, ?)");
      const setAfter = db.query("UPDATE history_state SET after = ? WHERE singleton = 1");
      const stemsOf = makeFastStemCache();

      db.run("BEGIN");
      let after = 0;
      for (;;) {
        const page = await entriesAfter(after);
        const entries = page.entries;
        for (let i = 0; i < entries.length; i += 1) {
          const entry = entries[i]!;
          const effect = historyEntryEffect(entry);
          if (effect.removes && effect.removes.length > 0) {
            for (let j = 0; j < effect.removes.length; j += 1) {
              const target = effect.removes[j]!;
              if (!removed.has(target)) {
                removed.add(target);
                markRemoved.run(target);
              }
              const prev = getRecordMeta.get(target);
              if (prev) {
                const bucket = corpusByKind.get(prev.kind);
                if (bucket) {
                  bucket.documents -= 1;
                  bucket.tokens -= prev.token_count;
                }
                removedInStage = true;
              }
              for (let d = 0; d < drops.length; d += 1) drops[d]!.run(target);
            }
          }
          const row = effect.row;
          if (!row || removed.has(row.seq)) continue;
          insertRow.run(row.seq, row.kind, row.turnId, row.createdAtMs, row.role, indexedPayload(row));
          if (row.role === "toolResult") continue;
          const normalized = normalizeSpaces(historyMessageText(row.payload, drawnPartsAsText));
          const kind = agentHistoryKind(row.role, normalized);
          if (!kind || !normalized) continue;
          insertText.run(row.seq, normalized, row.turnId, kind, row.createdAtMs);
          const stemmed = stemsOf(normalized);
          insertRecord.run(row.seq, kind, stemmed.count);
          insertStems.run(row.seq, stemmed.joined);
          let bucket = corpusByKind.get(kind);
          if (!bucket) {
            bucket = { documents: 0, tokens: 0 };
            corpusByKind.set(kind, bucket);
          }
          bucket.documents += 1;
          bucket.tokens += stemmed.count;
          if (stageAdditiveRows.length <= ADDITIVE_MAX_DOCUMENTS) {
            stageAdditiveRows.push({ seq: row.seq, kind, text: normalized });
          }
        }
        if (entries.length > 0) lastStaged = Number(entries[entries.length - 1]!.id);
        if (page.done) break;
        after = lastStaged;
      }
      setAfter.run(lastStaged);
      db.run("COMMIT");
      db.run("PRAGMA locking_mode = NORMAL");
      db.run("PRAGMA journal_mode = WAL");
    } finally {
      db.close();
    }
    try {
      await link(stage, file);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST" && !linkUnavailable(error)) throw error;
      return undefined;
    }
    let additive: unknown = null;
    const finalRows = removedInStage
      ? stageAdditiveRows.filter((row) => !removed.has(row.seq))
      : stageAdditiveRows;
    if (finalRows.length > 0 && finalRows.length <= ADDITIVE_MAX_DOCUMENTS) {
      try {
        const rt = getAdditiveRuntime();
        additive = rt.additiveBuild(finalRows);
        rt.additiveWriteSidecar(fs, additive, sidecarPathOf(file), lastStaged, corpusByKind);
      } catch {
        additive = null;
      }
    }
    return { after: lastStaged, additive, corpusByKind, removed };
  } finally {
    await fd.close();
    await removeIndexFile(stage);
  }
};

const catchUpWorker = async (
  worker: HistoryIndexWorkerClient,
  file: string,
  entriesAfter: HistoryEntriesAfter,
  knownAfter: Map<string, number>,
): Promise<void> => {
  let after: number =
    knownAfter.get(file) ?? (await worker.request<number>({ op: "getAfter", file }));
  let page = await entriesAfter(after > 0 ? after - 1 : 0);
  if (after > 0 && Number(page.entries[0]?.id) !== after) {
    knownAfter.delete(file);
    await worker.request<void>({ op: "evict", file });
    await removeIndexFile(file);
    after = await worker.request<number>({ op: "getAfter", file });
    page = await entriesAfter(0);
  }
  let inFlight: Promise<unknown> = Promise.resolve();
  for (;;) {
    const fresh = page.entries.filter((entry) => Number(entry.id) > after);
    if (fresh.length > 0) {
      after = Number(fresh[fresh.length - 1]!.id);
      const extracted = extractEntries(fresh);
      await inFlight;
      inFlight = worker.request<number>({ op: "addEntries", file, entries: extracted });
    }
    if (page.done) {
      await inFlight;
      knownAfter.set(file, after);
      return;
    }
    page = await entriesAfter(after);
  }
};

const catchUpSync = async (file: string, entriesAfter: HistoryEntriesAfter): Promise<Database> => {
  let db = openIndexSync(file);
  try {
    let after = indexedAfterSync(db);
    let page = await entriesAfter(after > 0 ? after - 1 : 0);
    if (after > 0 && Number(page.entries[0]?.id) !== after) {
      db.close();
      await removeIndexFile(file);
      db = openIndexSync(file);
      after = 0;
      page = await entriesAfter(0);
    }
    for (;;) {
      const fresh = page.entries.filter((entry) => Number(entry.id) > after);
      addEntriesSync(db, fresh);
      if (fresh.length > 0) after = Number(fresh[fresh.length - 1]!.id);
      if (page.done) return db;
      page = await entriesAfter(after);
    }
  } catch (error) {
    db.close();
    throw error;
  }
};

type ReadGuard = { through: number; removed: Set<number> };
const MAX_GUARD_THREADS = 256;
const MAX_GUARD_TARGETS = 4096;

const readWithoutIndex = async (
  entriesAfter: HistoryEntriesAfter,
  guards: Map<string, ReadGuard>,
  file: string,
  from: number,
  to: number,
): Promise<{ records: OwnHistoryRow[]; complete: boolean } | undefined> => {
  let guard = guards.get(file);
  guards.delete(file);
  let page = await entriesAfter(guard?.through ? guard.through - 1 : 0);
  if (guard && guard.through > 0 && Number(page.entries[0]?.id) !== guard.through) {
    guard = undefined;
    page = await entriesAfter(0);
  }
  guard ??= { through: 0, removed: new Set() };
  for (;;) {
    for (const entry of page.entries) {
      for (const target of removedHistoryTargets(entry) ?? []) {
        guard.removed.add(target);
        if (guard.removed.size > MAX_GUARD_TARGETS) return undefined;
      }
      guard.through = Number(entry.id);
    }
    if (page.done) break;
    page = await entriesAfter(guard.through);
  }
  if (guards.size >= MAX_GUARD_THREADS) guards.delete(guards.keys().next().value!);
  guards.set(file, guard);
  const records: OwnHistoryRow[] = [];
  const through = Math.min(to, guard.through);
  let after = Math.max(0, from - 1);
  while (after < through) {
    const bounded = await entriesAfter(after, through);
    for (const entry of bounded.entries) {
      if (guard.removed.has(Number(entry.id))) continue;
      const row = historyEntryEffect(entry).row;
      if (row) records.push(row);
    }
    if (bounded.done) break;
    after = Number(bounded.entries.at(-1)!.id);
  }
  return { records, complete: true };
};

export type HistoryIndexes = {
  forStore(storeFile: string): OwnHistoryIndex;
  /** Removes every index built from that store; the next search builds it again from the store. */
  forget(storeFile: string): Promise<void>;
};

export const historyIndexes = (directory: string): HistoryIndexes => {
  const queues = new Map<string, Promise<unknown>>();
  const readGuards = new WeakMap<object, Map<string, ReadGuard>>();
  const lastTouched = new Map<string, number>();
  const knownAfter = new Map<string, number>();
  let sweptAt = 0;

  const touchMtime = async (file: string) => {
    const nowMs = Date.now();
    const prev = lastTouched.get(file) ?? 0;
    if (nowMs - prev < UTIMES_THROTTLE_MS) return;
    lastTouched.set(file, nowMs);
    const now = new Date(nowMs);
    await utimes(file, now, now).catch(() => undefined);
  };

  const sweep = async () => {
    const now = Date.now();
    if (now - sweptAt < SWEEP_EVERY_MS) return;
    sweptAt = now;
    for (const name of await readdir(directory).catch(() => [] as string[])) {
      if (!name.endsWith(".sqlite")) continue;
      const file = path.join(directory, name);
      if (queues.has(file)) continue;
      const info = await stat(file).catch(() => undefined);
      const outdated = info !== undefined && ((await formatOf(file)) ?? FORMAT) < FORMAT;
      if (queues.has(file)) continue;
      if (info && (outdated || now - info.mtimeMs > UNUSED_FOR_MS)) {
        if (sharedWorker) await sharedWorker.request<void>({ op: "evict", file }).catch(() => undefined);
        lastTouched.delete(file);
        knownAfter.delete(file);
        await removeIndexFile(file);
      }
    }
  };

  const answerWithWorker = async (
    worker: HistoryIndexWorkerClient,
    file: string,
    args: Record<string, unknown>,
  ): Promise<unknown> => {
    let action: Promise<unknown> | undefined;
    const syncResult = answerOwnHistoryWith(
      {
        search: (text, options) => {
          const plan = historySearchPlan(text, options);
          if (!plan.limit) return [];
          const serialized: SerializedSearchPlan = {
            text,
            phrases: historyQuotedPhrases(text),
            terms: plan.terms,
            kinds: [...plan.kinds],
            limit: plan.limit,
            ...(plan.order ? { order: plan.order } : {}),
            ...(plan.beforeSeq !== undefined ? { beforeSeq: plan.beforeSeq } : {}),
          };
          action = worker
            .request<WorkerSearchResult>({ op: "search", file, plan: serialized })
            .then(({ winners, corpus, ranked, words, related }) => {
              if (winners.length === 0) return [];
              const tokenized = winners.map((record) => ({ record, ...historyRecordTokens(record.text) }));
              return rankHistoryMatches(
                plan,
                tokenized,
                corpus,
                ranked ? { ranked: true, ...(words ? { words } : {}), ...(related ? { related } : {}) } : undefined,
              );
            });
          return undefined;
        },
        read: (fromSeq, toSeq) => {
          action = worker.request({ op: "read", file, fromSeq, toSeq });
          return undefined;
        },
        sql: (query, params) => {
          const statement = historyQueryStatement(query);
          action = worker.request({ op: "sql", file, statement, params });
          return undefined;
        },
      },
      args,
    );
    return action !== undefined ? await action : syncResult;
  };

  const answer = async (file: string, entriesAfter: HistoryEntriesAfter, args: Record<string, unknown>, source: object) => {
    const withImages = (found: unknown) => (args.op === "search" ? found : withEntryImages(found, entriesAfter));
    const exists = await Bun.file(file).exists();
    const { fromSeq: from, toSeq: to } = args;
    if (
      !exists && args.op === "read" && typeof from === "number" && typeof to === "number" &&
      Number.isSafeInteger(from) && Number.isSafeInteger(to) && to >= from && to - from < OWN_READ_RECORDS_MAX
    ) {
      let guards = readGuards.get(source);
      if (!guards) {
        guards = new Map();
        readGuards.set(source, guards);
      }
      const result = await readWithoutIndex(entriesAfter, guards, file, from, to);
      if (result) return result;
    }
    readGuards.get(source)?.delete(file);

    // Zero-worker in-process mmap fast path for read-only searches when the sidecar exists and no
    // worker thread has been spawned yet (eliminates ~18 ms worker boot on cold processes).
    if (exists && args.op === "search" && sharedWorker === undefined && process.versions.bun) {
      const fast = getFastHandle(file);
      if (fast) {
        try {
          const page = await entriesAfter(fast.after > 0 ? fast.after - 1 : 0);
          const aligned = fast.after === 0 || Number(page.entries[0]?.id) === fast.after;
          const hasFresh = !page.done || page.entries.some((entry) => Number(entry.id) > fast.after);
          if (aligned && !hasFresh) {
            knownAfter.set(file, fast.after);
            try {
              return runFastSearch(fast, args);
            } finally {
              await touchMtime(file);
            }
          }
        } catch {
          // Fall through to worker path for rebuild/error handling.
        }
        closeFastHandle(file);
      }
    }

    if (!exists) {
      await mkdir(directory, { recursive: true });
      knownAfter.delete(file);
      closeFastHandle(file);
      const built = await buildFirstIndex(file, entriesAfter);
      if (built) {
        if (built.after > 0) knownAfter.set(file, built.after);
        if (args.op === "search" && sharedWorker === undefined && built.additive && process.versions.bun) {
          const fast = seedFastHandle(file, built.after, built.additive, built.corpusByKind, built.removed);
          if (fast) {
            try {
              return runFastSearch(fast, args);
            } finally {
              await touchMtime(file);
            }
          }
        }
      }
    }

    closeFastHandle(file);
    const worker = getIndexWorker();
    if (worker) {
      try {
        await catchUpWorker(worker, file, entriesAfter, knownAfter);
      } catch (error) {
        if (!rebuildable(error)) throw error;
        knownAfter.delete(file);
        await worker.request<void>({ op: "evict", file }).catch(() => undefined);
        await removeIndexFile(file);
        await catchUpWorker(worker, file, entriesAfter, knownAfter);
      }
      try {
        return await withImages(await answerWithWorker(worker, file, args));
      } finally {
        await touchMtime(file);
      }
    }

    let db: Database;
    try {
      db = await catchUpSync(file, entriesAfter);
    } catch (error) {
      if (!rebuildable(error)) throw error;
      await removeIndexFile(file);
      db = await catchUpSync(file, entriesAfter);
    }
    try {
      return await withImages(answerOwnHistoryWith(indexEngineSync(db), args));
    } finally {
      db.close();
      await touchMtime(file);
    }
  };

  const queued = (file: string, run: () => Promise<unknown>): Promise<unknown> => {
    const previous = queues.get(file) ?? Promise.resolve();
    const next = previous.then(run, run);
    const settled = next.then(
      () => undefined,
      () => undefined,
    );
    queues.set(file, settled);
    void settled.then(() => {
      if (queues.get(file) === settled) queues.delete(file);
    });
    return next;
  };

  return {
    forStore: (storeFile) => {
      const stem = storeFile.replace(/\.sqlite$/u, "");
      return (conversationId: ConversationId, entriesAfter, args, source) => {
        const file = path.join(directory, `${stem}.${Number(conversationId)}.sqlite`);
        const result = queued(file, () => answer(file, entriesAfter, args, source));
        void sweep().catch(() => undefined);
        return result;
      };
    },
    forget: async (storeFile) => {
      const prefix = `${path.basename(storeFile).replace(/\.sqlite$/u, "")}.`;
      for (const name of await readdir(directory).catch(() => [] as string[])) {
        if (!name.startsWith(prefix) || !name.endsWith(".sqlite")) continue;
        const file = path.join(directory, name);
        await queued(file, async () => {
          if (sharedWorker) await sharedWorker.request<void>({ op: "evict", file }).catch(() => undefined);
          lastTouched.delete(file);
          knownAfter.delete(file);
          await removeIndexFile(file);
        });
      }
    },
  };
};
