import type { OwnerKeks } from "./secret-rotation.js";
import type { AgentHistoryRow } from "@stella/executor-cloud/agent-history";
import {
  AGENT_HISTORY_MAX_BYTES,
  AGENT_HISTORY_MAX_ROWS,
  AGENT_HISTORY_ROW_MAX_BYTES,
} from "@stella/executor-cloud/agent-history";
import {
  TranscriptSearchIndex,
  transcriptSearchDdl,
  transcriptSearchTextDdl,
} from "./transcript-search.js";
import {
  JournalCrypto,
  isEncryptedJournalValue,
} from "./journal-crypto.js";
import { historyTokens } from "@stella/contracts/history-search";
import { redactToolResultJson } from "@stella/contracts/sensitive-data";

const THREAD_SEARCH_TABLE = "thread_fts";

export const THREAD_TRANSCRIPT_DDL = [
  `CREATE TABLE IF NOT EXISTS thread_messages (
     turn_id            TEXT    NOT NULL,
     attempt_generation INTEGER NOT NULL,
     ordinal            INTEGER NOT NULL,
     role               TEXT    NOT NULL,
     payload_json       TEXT    NOT NULL,
     created_at         INTEGER NOT NULL,
     PRIMARY KEY (turn_id, attempt_generation, ordinal)
   )`,
  `CREATE TABLE IF NOT EXISTS turn_counters (
     scope              TEXT    NOT NULL,
     turn_id            TEXT    NOT NULL,
     attempt_generation INTEGER NOT NULL,
     next_value         INTEGER NOT NULL,
     PRIMARY KEY (scope, turn_id, attempt_generation)
   )`,
  transcriptSearchDdl(THREAD_SEARCH_TABLE),
  transcriptSearchTextDdl(THREAD_SEARCH_TABLE),
  `CREATE TABLE IF NOT EXISTS thread_crypto (
     id          INTEGER PRIMARY KEY CHECK (id = 1),
     wrapped_dek TEXT    NOT NULL,
     migrated    INTEGER NOT NULL DEFAULT 0
   )`,
] as const;

const cryptos = new WeakMap<SqlStorage, JournalCrypto | null>();
const pendingKeks = new WeakMap<SqlStorage, OwnerKeks | null>();

const initCrypto = (sql: SqlStorage): void => {
  if (cryptos.has(sql)) return;
  const keks = pendingKeks.get(sql) ?? null;
  pendingKeks.delete(sql);
  if (!keks) {
    cryptos.set(sql, null);
    return;
  }
  const existing = sql
    .exec<{ wrapped_dek: string; migrated: number }>(
      `SELECT wrapped_dek, migrated FROM thread_crypto WHERE id = 1`,
    )
    .toArray()[0];
  let crypto: JournalCrypto | null;
  let migrated = existing?.migrated === 1;
  if (existing) {
    crypto = JournalCrypto.fromWrappedDek(keks, existing.wrapped_dek);
    if (crypto && !JournalCrypto.isCurrentWrap(keks, existing.wrapped_dek)) {
      const rewrapped = crypto.rewrap(keks);
      if (rewrapped) {
        sql.exec(
          `UPDATE thread_crypto SET wrapped_dek = ? WHERE id = 1 AND wrapped_dek = ?`,
          rewrapped,
          existing.wrapped_dek,
        );
      }
    }
  } else {
    const dek = JournalCrypto.randomDek();
    const wrapped = JournalCrypto.wrapDek(keks, dek);
    if (!wrapped) {
      cryptos.set(sql, null);
      return;
    }
    sql.exec(
      `INSERT OR IGNORE INTO thread_crypto (id, wrapped_dek, migrated) VALUES (1, ?, 0)`,
      wrapped,
    );
    const stored = sql
      .exec<{ wrapped_dek: string }>(
        `SELECT wrapped_dek FROM thread_crypto WHERE id = 1`,
      )
      .toArray()[0];
    crypto = stored ? JournalCrypto.fromWrappedDek(keks, stored.wrapped_dek) : null;
  }
  cryptos.set(sql, crypto);
  if (!crypto || migrated) return;
  const rows = sql
    .exec<{
      seq: number;
      turn_id: string;
      role: string;
      payload_json: string;
      created_at: number;
    }>(
      `SELECT rowid AS seq, turn_id, role, payload_json, created_at
         FROM thread_messages ORDER BY rowid ASC`,
    )
    .toArray();
  for (const row of rows) {
    if (!isEncryptedJournalValue(row.payload_json)) {
      sql.exec(
        `UPDATE thread_messages SET payload_json = ? WHERE rowid = ?`,
        crypto.encryptText(row.payload_json),
        row.seq,
      );
    }
  }
  sql.exec(`DROP TABLE IF EXISTS ${THREAD_SEARCH_TABLE}`);
  sql.exec(transcriptSearchDdl(THREAD_SEARCH_TABLE));
  const index = indexFor(sql);
  for (const row of rows) {
    let payload: unknown;
    try {
      payload = JSON.parse(decode(sql, row.payload_json));
    } catch {
      continue;
    }
    index.index({
      seq: row.seq,
      turnId: row.turn_id,
      role: row.role,
      createdAt: row.created_at,
      hidden: false,
      spillKey: null,
      payload,
    });
  }
  sql.exec(`UPDATE thread_crypto SET migrated = 1 WHERE id = 1`);
};

export const configureThreadTranscriptCrypto = (
  sql: SqlStorage,
  keks: OwnerKeks | null,
): void => {
  if (cryptos.has(sql)) return;
  pendingKeks.set(sql, keks);
};

const indexFor = (sql: SqlStorage): TranscriptSearchIndex => {
  const crypto = cryptos.get(sql) ?? null;
  return new TranscriptSearchIndex(
    sql,
    THREAD_SEARCH_TABLE,
    crypto
      ? {
          indexedText: (text) =>
            historyTokens(text)
              .map((token) => crypto.searchToken(token))
              .join(" "),
          encryptSideText: (text) => crypto.encryptText(text),
        }
      : null,
  );
};

const encode = (sql: SqlStorage, payloadJson: string): string =>
  cryptos.get(sql)?.encryptText(payloadJson) ?? payloadJson;

const decode = (sql: SqlStorage, stored: string): string => {
  if (!isEncryptedJournalValue(stored)) return stored;
  const crypto = cryptos.get(sql);
  if (!crypto) throw new ThreadTranscriptError("Thread encryption key unavailable.");
  return crypto.decryptText(stored);
};

export const sealThreadText = (sql: SqlStorage, text: string): string => {
  ensureThreadTranscriptSchema(sql);
  return encode(sql, text);
};

export const openThreadText = (sql: SqlStorage, stored: string): string => {
  ensureThreadTranscriptSchema(sql);
  return decode(sql, stored);
};

export type ThreadTranscriptRole = AgentHistoryRow["role"];

export type ThreadMessageInput = Readonly<{
  ordinal: number;
  role: string;
  payloadJson: string;
}>;

type ThreadMessageAppend = Readonly<{
  ordinal: number;
  role: ThreadTranscriptRole;
  payloadJson: string;
}>;

export class ThreadTranscriptError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ThreadTranscriptError";
  }
}

const isRole = (value: unknown): value is ThreadTranscriptRole =>
  value === "user" || value === "assistant" || value === "toolResult";

const provisioned = new WeakSet<SqlStorage>();

export const ensureThreadTranscriptSchema = (
  sql: SqlStorage,
  skipBackfill = false,
): void => {
  if (provisioned.has(sql)) {
    initCrypto(sql);
    return;
  }
  for (const statement of THREAD_TRANSCRIPT_DDL) sql.exec(statement);
  provisioned.add(sql);
  initCrypto(sql);
  if (skipBackfill) return;
  const index = indexFor(sql);
  const stored = sql
    .exec<{ count: number }>(`SELECT COUNT(*) AS count FROM thread_messages`)
    .one().count;
  if (stored === 0 || index.count() >= stored) return;
  const rows = sql
    .exec<{
      seq: number;
      turn_id: string;
      role: string;
      payload_json: string;
      created_at: number;
    }>(
      `SELECT rowid AS seq, turn_id, role, payload_json, created_at
         FROM thread_messages ORDER BY rowid ASC`,
    )
    .toArray();
  for (const row of rows) {
    let payload: unknown;
    try {
      payload = JSON.parse(decode(sql, row.payload_json));
    } catch {
      continue;
    }
    index.index({
      seq: row.seq,
      turnId: row.turn_id,
      role: row.role,
      createdAt: row.created_at,
      hidden: false,
      spillKey: null,
      payload,
    });
  }
};

const validateAppend = (
  messages: readonly ThreadMessageInput[],
): readonly ThreadMessageAppend[] => {
  const validated: ThreadMessageAppend[] = [];
  const seen = new Set<number>();
  for (const message of messages) {
    if (
      !message ||
      typeof message !== "object" ||
      !Number.isSafeInteger(message.ordinal) ||
      message.ordinal < 0 ||
      seen.has(message.ordinal) ||
      !isRole(message.role) ||
      typeof message.payloadJson !== "string" ||
      message.payloadJson.length === 0
    ) {
      throw new ThreadTranscriptError(
        "Thread transcript rows must carry a unique ordinal, a known role, and a payload.",
      );
    }
    seen.add(message.ordinal);
    validated.push({
      ordinal: message.ordinal,
      role: message.role,
      payloadJson: message.payloadJson,
    });
  }
  return validated.slice().sort((left, right) => left.ordinal - right.ordinal);
};

const nextCounter = (
  sql: SqlStorage,
  turnId: string,
  attemptGeneration: number,
): number => {
  ensureThreadTranscriptSchema(sql);
  const current = sql
    .exec<{ next_value: number }>(
      `SELECT next_value FROM turn_counters
        WHERE scope = 'event' AND turn_id = ? AND attempt_generation = ?`,
      turnId,
      attemptGeneration,
    )
    .toArray();
  const value = current[0]?.next_value ?? 1;
  sql.exec(
    `INSERT INTO turn_counters (scope, turn_id, attempt_generation, next_value)
     VALUES (?, ?, ?, ?)
     ON CONFLICT (scope, turn_id, attempt_generation)
     DO UPDATE SET next_value = excluded.next_value`,
    "event",
    turnId,
    attemptGeneration,
    value + 1,
  );
  return value;
};

export const nextTurnEventSeq = (
  sql: SqlStorage,
  turnId: string,
  attemptGeneration: number,
): number => nextCounter(sql, turnId, attemptGeneration);

export const reserveTurnEventSeq = (
  sql: SqlStorage,
  turnId: string,
  attemptGeneration: number,
  eventSeq: number,
): void => {
  if (!Number.isSafeInteger(eventSeq) || eventSeq < 0) return;
  ensureThreadTranscriptSchema(sql);
  sql.exec(
    `INSERT INTO turn_counters (scope, turn_id, attempt_generation, next_value)
     VALUES ('event', ?, ?, ?)
     ON CONFLICT (scope, turn_id, attempt_generation)
     DO UPDATE SET next_value = MAX(next_value, excluded.next_value)`,
    turnId,
    attemptGeneration,
    eventSeq + 1,
  );
};

export const appendThreadMessages = (
  sql: SqlStorage,
  args: {
    turnId: string;
    attemptGeneration: number;
    messages: readonly ThreadMessageInput[];
    now: number;
  },
): void => {
  if (!args.turnId.trim()) {
    throw new ThreadTranscriptError(
      "Thread transcript rows require a turn id.",
    );
  }
  if (
    !Number.isSafeInteger(args.attemptGeneration) ||
    args.attemptGeneration < 1
  ) {
    throw new ThreadTranscriptError(
      "Thread transcript rows require an attempt generation.",
    );
  }
  const validated = validateAppend(args.messages);
  ensureThreadTranscriptSchema(sql);
  const index = indexFor(sql);
  for (const message of validated) {
    sql.exec(
      `INSERT OR IGNORE INTO thread_messages
         (turn_id, attempt_generation, ordinal, role, payload_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
      args.turnId,
      args.attemptGeneration,
      message.ordinal,
      message.role,
      encode(
        sql,
        message.role === "toolResult"
          ? redactToolResultJson(message.payloadJson)
          : message.payloadJson,
      ),
      args.now,
    );
    const stored = sql
      .exec<{
        seq: number;
        turn_id: string;
        role: string;
        payload_json: string;
        created_at: number;
      }>(
        `SELECT rowid AS seq, turn_id, role, payload_json, created_at
           FROM thread_messages
          WHERE turn_id = ? AND attempt_generation = ? AND ordinal = ?`,
        args.turnId,
        args.attemptGeneration,
        message.ordinal,
      )
      .one();
    let payload: unknown;
    try {
      payload = JSON.parse(decode(sql, stored.payload_json));
    } catch {
      continue;
    }
    index.index({
      seq: stored.seq,
      turnId: stored.turn_id,
      role: stored.role,
      createdAt: stored.created_at,
      hidden: false,
      spillKey: null,
      payload,
    });
  }
};

export const readThreadHistory = (
  sql: SqlStorage,
  options: { excludeTurnId?: string; limit?: number } = {},
): AgentHistoryRow[] => {
  ensureThreadTranscriptSchema(sql);
  const limit = options.limit ?? AGENT_HISTORY_MAX_ROWS;
  const exclude = options.excludeTurnId?.trim() ?? "";
  const rows = exclude
    ? sql
        .exec<{
          seq: number;
          turn_id: string;
          role: string;
          payload_json: string;
        }>(
          `SELECT rowid AS seq, turn_id, role, payload_json FROM thread_messages
            WHERE turn_id != ? ORDER BY rowid DESC LIMIT ?`,
          exclude,
          limit,
        )
        .toArray()
    : sql
        .exec<{
          seq: number;
          turn_id: string;
          role: string;
          payload_json: string;
        }>(
          `SELECT rowid AS seq, turn_id, role, payload_json FROM thread_messages
            ORDER BY rowid DESC LIMIT ?`,
          limit,
        )
        .toArray();
  const encoder = new TextEncoder();
  const kept: AgentHistoryRow[] = [];
  let bytes = 0;
  for (const row of rows) {
    if (!isRole(row.role)) continue;
    const payloadJson = decode(sql, row.payload_json);
    const size = encoder.encode(payloadJson).byteLength;
    if (size > AGENT_HISTORY_ROW_MAX_BYTES || bytes + size > AGENT_HISTORY_MAX_BYTES) break;
    bytes += size;
    kept.push({
      seq: row.seq,
      role: row.role as ThreadTranscriptRole,
      payloadJson,
      turnId: row.turn_id,
    });
  }
  return kept.reverse();
};

export const purgeThreadTranscript = (sql: SqlStorage): void => {
  sql.exec(`DROP TABLE IF EXISTS ${THREAD_SEARCH_TABLE}`);
  sql.exec(`DROP TABLE IF EXISTS ${THREAD_SEARCH_TABLE}_text`);
  sql.exec(`DROP TABLE IF EXISTS thread_messages`);
  sql.exec(`DROP TABLE IF EXISTS turn_counters`);
  sql.exec(`DROP TABLE IF EXISTS thread_crypto`);
  provisioned.delete(sql);
  cryptos.delete(sql);
  pendingKeks.delete(sql);
};
