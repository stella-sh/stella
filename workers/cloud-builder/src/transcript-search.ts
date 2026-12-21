export const DEFAULT_TRANSCRIPT_SEARCH_TABLE = "journal_fts";

const INDEXED_TEXT_MAX_BYTES = 64 * 1024;

import { Buffer } from "node:buffer";
import { deflateRawSync, inflateRawSync } from "node:zlib";
import { historySearchKind } from "@stella/contracts/history-search";
import { drawnPartsAsText } from "@stella/contracts/inline-views";
import { journalPastedTexts } from "@stella/contracts/pasted-text";
import { PLAIN_BYTES_V1, SEALED_BYTES_V1 } from "./journal-crypto.js";
import { dictationJoins, type TranscriptVocab } from "./transcript-vocab.js";

export type TranscriptSearchRow = Readonly<{
  seq: number;
  turnId: string;
  role: string;
  createdAt: number;
  hidden: boolean;
  spillKey: string | null;
  payload: unknown;
}>;

const tableIdentifier = (name: string): string => {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/u.test(name)) {
    throw new Error(
      "Transcript search table names must be SQLite identifiers.",
    );
  }
  return name;
};

export const transcriptSearchDdl = (
  tableName = DEFAULT_TRANSCRIPT_SEARCH_TABLE,
  options: { contentless?: boolean } = {},
): string => {
  const table = tableIdentifier(tableName);
  return `CREATE VIRTUAL TABLE IF NOT EXISTS ${table} USING fts5(
    text,
    turn_id UNINDEXED,
    role UNINDEXED,
    created_at UNINDEXED,
    ${options.contentless ? "content = '', contentless_delete = 1, contentless_unindexed = 1," : ""}
    tokenize = 'porter unicode61'
  )`;
};

export const isContentlessSearchTable = (
  sql: SqlStorage,
  tableName = DEFAULT_TRANSCRIPT_SEARCH_TABLE,
): boolean => {
  const row = sql
    .exec<{ sql: string | null }>(
      `SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?`,
      tableIdentifier(tableName),
    )
    .toArray()[0];
  return /contentless_delete\s*=\s*1/u.test(row?.sql ?? "");
};

export type SideTextSealer = {
  sealBytes(plain: Uint8Array): Uint8Array;
  openBytes(sealed: Uint8Array): Uint8Array;
} | null;

export const sealSideText = (sealer: SideTextSealer, text: string): Uint8Array => {
  const packed = deflateRawSync(Buffer.from(text, "utf8"));
  if (sealer) return sealer.sealBytes(packed);
  const plain = new Uint8Array(packed.byteLength + 1);
  plain[0] = PLAIN_BYTES_V1;
  plain.set(packed, 1);
  return plain;
};

export const openSideText = (
  sealer: SideTextSealer,
  stored: SqlStorageValue,
  legacy: (text: string) => string,
): string => {
  if (typeof stored === "string") return legacy(stored);
  if (!(stored instanceof ArrayBuffer)) return "";
  const bytes = new Uint8Array(stored);
  if (bytes[0] === SEALED_BYTES_V1) {
    if (!sealer) throw new Error("Journal encryption key unavailable.");
    return new TextDecoder().decode(inflateRawSync(sealer.openBytes(bytes)));
  }
  if (bytes[0] === PLAIN_BYTES_V1) return new TextDecoder().decode(inflateRawSync(bytes.subarray(1)));
  return "";
};

export const extractMessageText = (message: unknown): string => {
  if (!message || typeof message !== "object") return "";
  const content = (message as { content?: unknown }).content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const item of content) {
    if (!item || typeof item !== "object") continue;
    const record = item as {
      type?: unknown;
      text?: unknown;
      content?: unknown;
    };
    if (record.type === "toolCall") continue;
    if (typeof record.text === "string") parts.push((message as { role?: unknown }).role === "assistant" ? drawnPartsAsText(record.text) : record.text);
    else if (typeof record.content === "string") parts.push(record.content);
  }
  return parts.join("\n");
};

export const extractSearchText = (message: unknown): string =>
  [extractMessageText(message), ...journalPastedTexts(message)].filter(Boolean).join("\n");

export const collapseWhitespace = (value: string): string =>
  value.replace(/\s+/gu, " ").trim();

const capUtf8 = (value: string, maxBytes: number): string => {
  const encoded = new TextEncoder().encode(value);
  if (encoded.byteLength <= maxBytes) return value;
  return new TextDecoder()
    .decode(encoded.slice(0, maxBytes))
    .replace(/\uFFFD$/u, "");
};

export type TranscriptSearchCodec = {
  indexedText: (text: string) => string;
  encryptSideText: (text: string) => string | null;
  sealSideText?: (text: string) => Uint8Array;
};

export const transcriptSearchTextDdl = (
  tableName = DEFAULT_TRANSCRIPT_SEARCH_TABLE,
): string =>
  `CREATE TABLE IF NOT EXISTS ${tableIdentifier(tableName)}_text (
     seq      INTEGER PRIMARY KEY,
     enc_text TEXT    NOT NULL
   )`;

export class TranscriptSearchIndex {
  private readonly table: string;

  constructor(
    private readonly sql: SqlStorage,
    tableName = DEFAULT_TRANSCRIPT_SEARCH_TABLE,
    private readonly codec: TranscriptSearchCodec | null = null,
    private readonly vocab: TranscriptVocab | null = null,
  ) {
    this.table = tableIdentifier(tableName);
  }

  /** What the full-text table holds for a message: its words, plus a user message's dictated names joined. */
  private indexedText(text: string, kind: string): { indexed: string; joins: string[] } {
    const joins = kind === "user" ? dictationJoins(text) : [];
    const words = joins.length > 0 ? `${text} ${joins.join(" ")}` : text;
    return { indexed: this.codec ? this.codec.indexedText(words) : words, joins };
  }

  /**
   * Files an already indexed message's words in the vocabulary, and re-indexes a user message whose
   * dictated names were indexed before joins existed. For the one-time vocabulary backfill.
   */
  learnIndexed(row: { seq: number; text: string; kind: string; turnId: string; createdAt: number }): void {
    const { indexed, joins } = this.indexedText(row.text, row.kind);
    this.vocab?.learn(row.text, joins);
    if (joins.length === 0) return;
    this.sql.exec(`DELETE FROM ${this.table} WHERE rowid = ?`, row.seq);
    this.sql.exec(
      `INSERT INTO ${this.table} (rowid, text, turn_id, role, created_at) VALUES (?, ?, ?, ?, ?)`,
      row.seq,
      indexed,
      row.turnId,
      row.kind,
      row.createdAt,
    );
  }

  index(row: TranscriptSearchRow, options?: { fresh?: boolean }): void {
    if (!options?.fresh) this.remove(row.seq);
    const raw = extractSearchText(row.payload);
    const kind = historySearchKind(row.role, row.hidden, raw);
    if (!kind) return;
    const text = capUtf8(collapseWhitespace(raw), INDEXED_TEXT_MAX_BYTES);
    if (!text) return;
    const { indexed, joins } = this.indexedText(text, kind);
    this.vocab?.learn(text, joins);
    this.sql.exec(
      `INSERT INTO ${this.table} (rowid, text, turn_id, role, created_at)
       VALUES (?, ?, ?, ?, ?)`,
      row.seq,
      indexed,
      row.turnId,
      kind,
      row.createdAt,
    );
    const encText = this.codec?.sealSideText
      ? this.codec.sealSideText(text)
      : this.codec?.encryptSideText(text);
    if (encText) {
      this.sql.exec(
        `INSERT INTO ${this.table}_text (seq, enc_text) VALUES (?, ?)
         ON CONFLICT(seq) DO UPDATE SET enc_text = excluded.enc_text`,
        row.seq,
        encText,
      );
    }
  }

  remove(seq: number): void {
    this.sql.exec(`DELETE FROM ${this.table} WHERE rowid = ?`, seq);
    if (this.codec) {
      this.sql.exec(`DELETE FROM ${this.table}_text WHERE seq = ?`, seq);
    }
  }

  count(): number {
    return this.sql
      .exec<{ count: number }>(`SELECT COUNT(*) AS count FROM ${this.table}`)
      .one().count;
  }
}
