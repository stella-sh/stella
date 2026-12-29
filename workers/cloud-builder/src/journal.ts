import {
  isStellaUsageLimitReason,
  type StellaUsageLimitReason,
} from "@stella/contracts/stella-usage-limit";
import { MORNING_BRIEF_FIRE_PREFIX } from "@stella/contracts/morning-brief";
import type { OwnerKeks } from "./secret-rotation.js";
import type { AgentMessage } from "@stella/runtime/kernel/agent-core/types.js";
import { erasedMessage, readableMessage } from "@stella/contracts/erased-message";
import { formatMessageRefTag, splitReplyRefs } from "@stella/contracts/reply-refs";
import { answerEngineOf, type AnswerEngine } from "@stella/contracts/telemetry/answer-engine";
import {
  parseSafeguardBlockInfo,
  type SafeguardBlockInfo,
} from "@stella/contracts/safeguard-block";
import { estimateTokens } from "@stella/executor-cloud/prune-history";
import {
  READY_RUNNING_AGENTS_LIMIT,
  emptyAgentActivityState,
  foldAgentActivity,
  runningAgentEntries,
  trimAgentActivity,
  type AgentActivityEntry,
  type AgentActivityRecordInput,
  type AgentActivityState,
  type AgentActivityToolCall,
} from "@stella/contracts/conversation-agent-activity";
import {
  AGENT_ACTIVITY_SCAN_ROWS,
  CONTEXT_SCAN_ROW_CAP,
  CUT_SCAN_PAGE_ROWS,
  INITIAL_WINDOW_RECORDS,
  JOURNAL_SCHEMA_VERSION,
  REPAIR_SCAN_ROW_CAP,
  isSpillStub,
  utf8Length,
  type SpillStub,
  type ConversationCard,
  type ConversationLogger,
  type ConversationOwnerRecord,
  type JournalHead,
  type JournalRecord,
  type MessageRole,
  type TurnPhase,
} from "./conversation-types.js";
import {
  TranscriptSearchIndex,
  collapseWhitespace,
  extractMessageText,
  extractSearchText,
  isContentlessSearchTable,
  openSideText,
  sealSideText,
  transcriptSearchDdl,
  transcriptSearchTextDdl,
} from "./transcript-search.js";
import { rankTranscript } from "./transcript-rank.js";
import {
  TRANSCRIPT_VOCAB_DDL,
  TRANSCRIPT_VOCAB_OBJECTS,
  TranscriptVocab,
  type VocabCodec,
} from "./transcript-vocab.js";
import {
  JournalCrypto,
  isEncryptedJournalValue,
} from "./journal-crypto.js";
import {
  historyStem,
  historyTokens,
  type HistorySearchHit,
  type HistorySearchOptions,
} from "@stella/contracts/history-search";
import { redactToolResultJson } from "@stella/contracts/sensitive-data";
import { journalPastedTexts } from "@stella/contracts/pasted-text";
import { codeShownCalls, type CodeShownCall } from "@stella/contracts/code-nested-tools";

// Chat expands nested tool results from the journal row, not from the archived
// body. Keep view identities together even when their combined source and data
// caused the spill. Never substitute truncated code for a saved View.
const spilledViewDetails = (toolName: unknown, details: unknown): SpillStub["details"] => {
  const shownCalls: CodeShownCall[] = [];
  let remaining = 128 * 1024;
  for (const call of codeShownCalls(toolName, details)) {
    if (call.toolName !== "view" || call.isError || !call.details || typeof call.details !== "object") continue;
    const { filePath, slug, title, createdAt, kind, driveBacked } = call.details as Record<string, unknown>;
    if (typeof filePath !== "string" || !filePath) continue;
    const card: CodeShownCall = {
      id: call.id,
      toolName: call.toolName,
      args: {},
      text: "",
      details: {
        filePath,
        ...(typeof slug === "string" ? { slug } : {}),
        ...(typeof title === "string" ? { title } : {}),
        ...(typeof createdAt === "number" ? { createdAt } : {}),
        ...(kind === "app" || kind === "view" ? { kind } : {}),
        ...(driveBacked === true ? { driveBacked } : {}),
      },
    };
    const size = utf8Length(JSON.stringify(card)) + 1;
    if (size > remaining) continue;
    remaining -= size;
    shownCalls.push(card);
  }
  return shownCalls.length ? { shownCalls } : undefined;
};

const isAgentActivityPayload = (
  payload: unknown,
): payload is Record<string, unknown> =>
  typeof payload === "object" &&
  payload !== null &&
  !Array.isArray(payload) &&
  !isSpillStub(payload);

const DDL = [
  `CREATE TABLE IF NOT EXISTS meta (
     id               INTEGER PRIMARY KEY CHECK (id = 0),
     schema_version   INTEGER NOT NULL,
     epoch            INTEGER NOT NULL DEFAULT 1,
     owner_id         TEXT    NOT NULL DEFAULT '',
     conversation_id  TEXT    NOT NULL DEFAULT '',
     created_at       INTEGER NOT NULL DEFAULT 0,
     title            TEXT    NOT NULL DEFAULT '',
     next_seq         INTEGER NOT NULL DEFAULT 0,
     hot_min_seq      INTEGER NOT NULL DEFAULT 0,
     index_synced_seq INTEGER NOT NULL DEFAULT -1,
     deleted_at       INTEGER,
     hot_rows         INTEGER NOT NULL DEFAULT 0,
     hot_bytes        INTEGER NOT NULL DEFAULT 0,
     hot_tokens       INTEGER NOT NULL DEFAULT 0,
     wrapped_dek      TEXT
   )`,
  `CREATE TABLE IF NOT EXISTS journal (
     seq           INTEGER PRIMARY KEY,
     kind          TEXT    NOT NULL,
     turn_id       TEXT    NOT NULL,
     writer        TEXT    NOT NULL,
     writer_key    TEXT    NOT NULL,
     created_at    INTEGER NOT NULL,
     bytes         INTEGER NOT NULL,
     role          TEXT,
     hidden        INTEGER NOT NULL DEFAULT 0,
     model_skip    INTEGER NOT NULL DEFAULT 0,
     tool_call_id  TEXT,
     open_calls    INTEGER NOT NULL DEFAULT 0,
     tokens        INTEGER NOT NULL DEFAULT 0,
     stream_id     TEXT,
     client_msg_id TEXT,
     phase         TEXT,
     lane          TEXT,
     source        TEXT,
     notice        TEXT,
     payload_json  TEXT    NOT NULL,
     spill_key     TEXT
   )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS journal_writer_key ON journal(writer_key)`,
  `CREATE INDEX IF NOT EXISTS journal_turn ON journal(turn_id, seq)`,
  `CREATE INDEX IF NOT EXISTS journal_context ON journal(kind, model_skip, seq)`,
  `CREATE INDEX IF NOT EXISTS journal_client_user ON journal(client_msg_id) WHERE kind = 'message' AND role = 'user'`,
  `CREATE INDEX IF NOT EXISTS journal_preview ON journal(kind, hidden, seq) WHERE role IN ('user', 'assistant')`,
  transcriptSearchDdl(undefined, { contentless: true }),
  transcriptSearchTextDdl(),
  ...TRANSCRIPT_VOCAB_DDL,
  `CREATE TABLE IF NOT EXISTS turns (
     turn_id       TEXT PRIMARY KEY,
     session_id    TEXT NOT NULL,
     owner_id      TEXT NOT NULL,
     lane          TEXT,
     source        TEXT,
     client_msg_id TEXT,
     state         TEXT NOT NULL,
     terminal_kind TEXT,
     ctx_start_seq INTEGER,
     ctx_end_seq   INTEGER,
     first_seq     INTEGER,
     last_seq      INTEGER,
     created_at    INTEGER NOT NULL,
     updated_at    INTEGER NOT NULL
   )`,
  `CREATE INDEX IF NOT EXISTS turns_state ON turns(state, created_at)`,
  `CREATE TABLE IF NOT EXISTS inbox (
     id           INTEGER PRIMARY KEY,
     writer       TEXT NOT NULL,
     writer_key   TEXT NOT NULL UNIQUE,
     kind         TEXT NOT NULL,
     turn_id      TEXT NOT NULL DEFAULT '',
     role         TEXT,
     tool_call_id TEXT,
     open_calls   INTEGER NOT NULL DEFAULT 0,
     hidden       INTEGER NOT NULL DEFAULT 0,
     created_at   INTEGER NOT NULL,
     bytes        INTEGER NOT NULL,
     payload_json TEXT NOT NULL
   )`,
  `CREATE TABLE IF NOT EXISTS segments (
     first_seq  INTEGER PRIMARY KEY,
     last_seq   INTEGER NOT NULL,
     rows       INTEGER NOT NULL,
     bytes      INTEGER NOT NULL,
     r2_key     TEXT    NOT NULL,
     state      TEXT    NOT NULL,
     created_at INTEGER NOT NULL
   )`,
  `CREATE TABLE IF NOT EXISTS purge_queue (
     r2_key    TEXT PRIMARY KEY,
     queued_at INTEGER NOT NULL,
     attempts  INTEGER NOT NULL DEFAULT 0
   )`,
  `CREATE TABLE IF NOT EXISTS spills (
     r2_key     TEXT PRIMARY KEY,
     created_at INTEGER NOT NULL,
     bytes      INTEGER NOT NULL DEFAULT 0
   )`,
  `CREATE TABLE IF NOT EXISTS append_window (
     id         INTEGER PRIMARY KEY CHECK (id = 0),
     started_at INTEGER NOT NULL DEFAULT 0,
     requests   INTEGER NOT NULL DEFAULT 0,
     bytes      INTEGER NOT NULL DEFAULT 0
   )`,
  `CREATE TABLE IF NOT EXISTS append_receipts (
     writer_key  TEXT PRIMARY KEY,
     fingerprint TEXT NOT NULL,
     first_seq   INTEGER NOT NULL,
     last_seq    INTEGER NOT NULL,
     epoch       INTEGER NOT NULL,
     created_at  INTEGER NOT NULL
   )`,
  `CREATE TABLE IF NOT EXISTS retired_writers (
     writer_key TEXT PRIMARY KEY,
     epoch      INTEGER NOT NULL,
     retired_at INTEGER NOT NULL
   )`,
  `CREATE TABLE IF NOT EXISTS retired_turns (
     turn_id    TEXT PRIMARY KEY,
     epoch      INTEGER NOT NULL,
     retired_at INTEGER NOT NULL
   )`,
  `CREATE TABLE IF NOT EXISTS conversation_edit_receipts (
     operation_id TEXT PRIMARY KEY,
     kind         TEXT NOT NULL,
     result_json  TEXT NOT NULL,
     created_at   INTEGER NOT NULL
   )`,
  `CREATE TABLE IF NOT EXISTS removed_spans (
     from_seq INTEGER PRIMARY KEY,
     to_seq   INTEGER NOT NULL
   )`,
];

const CURRENT_SCHEMA_OBJECT_NAMES = [
  "meta",
  "journal",
  "journal_writer_key",
  "journal_turn",
  "journal_context",
  "journal_client_user",
  "journal_preview",
  "journal_fts",
  "journal_fts_text",
  ...TRANSCRIPT_VOCAB_OBJECTS,
  "turns",
  "turns_state",
  "inbox",
  "segments",
  "purge_queue",
  "spills",
  "append_window",
  "append_receipts",
  "retired_writers",
  "retired_turns",
  "conversation_edit_receipts",
  "removed_spans",
] as const;

const MIGRATIONS: Array<{
  to: number;
  statements: string[];
  backfillTranscriptSearch?: boolean;
  reindexArchivedSearch?: boolean;
  encryptJournalPayloads?: boolean;
  fullArchivedReindex?: boolean;
  contentlessSearch?: boolean;
  pastedTextSearch?: boolean;
  searchVocab?: boolean;
}> = [
  {
    to: 2,
    statements: [
      `ALTER TABLE spills ADD COLUMN bytes INTEGER NOT NULL DEFAULT 0`,
    ],
  },
  {
    to: 4,
    statements: [
      `CREATE TABLE IF NOT EXISTS append_receipts (
         writer_key TEXT PRIMARY KEY,
         fingerprint TEXT NOT NULL,
         first_seq INTEGER NOT NULL,
         last_seq INTEGER NOT NULL,
         epoch INTEGER NOT NULL,
         created_at INTEGER NOT NULL
       )`,
    ],
  },
  {
    to: 5,
    statements: [
      `CREATE TABLE IF NOT EXISTS retired_writers (
         writer_key TEXT PRIMARY KEY,
         epoch INTEGER NOT NULL,
         retired_at INTEGER NOT NULL
       )`,
    ],
  },
  {
    to: 6,
    statements: [
      `CREATE TABLE IF NOT EXISTS conversation_edit_receipts (
         operation_id TEXT PRIMARY KEY,
         kind TEXT NOT NULL,
         result_json TEXT NOT NULL,
         created_at INTEGER NOT NULL
       )`,
    ],
  },
  {
    to: 7,
    statements: [
      `CREATE TABLE IF NOT EXISTS retired_turns (
         turn_id TEXT PRIMARY KEY,
         epoch INTEGER NOT NULL,
         retired_at INTEGER NOT NULL
      )`,
    ],
  },
  {
    to: 8,
    statements: [
      transcriptSearchDdl(),
      `DROP INDEX IF EXISTS turn_excerpts_unsynced`,
      `DROP TABLE IF EXISTS turn_excerpts`,
    ],
    backfillTranscriptSearch: true,
  },
  {
    to: 9,
    statements: [],
    backfillTranscriptSearch: true,
    reindexArchivedSearch: true,
  },
  {
    to: 10,
    statements: [
      `ALTER TABLE meta ADD COLUMN hot_rows INTEGER NOT NULL DEFAULT 0`,
      `ALTER TABLE meta ADD COLUMN hot_bytes INTEGER NOT NULL DEFAULT 0`,
      `ALTER TABLE meta ADD COLUMN hot_tokens INTEGER NOT NULL DEFAULT 0`,
      `UPDATE meta SET
         hot_rows = (SELECT COUNT(*) FROM journal),
         hot_bytes = (SELECT COALESCE(SUM(bytes), 0) FROM journal),
         hot_tokens = (SELECT COALESCE(SUM(tokens), 0) FROM journal)
       WHERE id = 0`,
    ],
  },
  {
    to: 11,
    statements: [
      `ALTER TABLE meta ADD COLUMN wrapped_dek TEXT`,
      transcriptSearchTextDdl(),
      `DROP TABLE IF EXISTS journal_fts`,
      transcriptSearchDdl(),
    ],
    encryptJournalPayloads: true,
    backfillTranscriptSearch: true,
    reindexArchivedSearch: true,
    fullArchivedReindex: true,
  },
  {
    to: 12,
    statements: [],
    contentlessSearch: true,
  },
  {
    to: 13,
    statements: [
      `CREATE TABLE IF NOT EXISTS removed_spans (
         from_seq INTEGER PRIMARY KEY,
         to_seq INTEGER NOT NULL
       )`,
    ],
  },
  {
    to: 14,
    statements: [],
    reindexArchivedSearch: true,
    pastedTextSearch: true,
  },
  {
    to: 15,
    statements: [...TRANSCRIPT_VOCAB_DDL],
    searchVocab: true,
  },
];

const SEARCH_REINDEX_KEY = "searchReindex";
// The one-time vocabulary backfill (schema 15): indexed messages up to ceilingSeq, done through throughSeq.
const SEARCH_VOCAB_KEY = "searchVocab";
// Highest journal seq whose messages have been batch-indexed into journal_fts / journal_vocab.
const SEARCH_INDEXED_KEY = "searchIndexedThrough";
const SEARCH_CATCHUP_BATCH_ROWS = 200;
const SEARCH_CATCHUP_BATCH_BYTES = 1_500_000;
type SearchVocabBackfill = { ceilingSeq: number; throughSeq: number };
// One backfill slice: about 100 ms of work. Counted in rows and bytes, not time: a Worker's clock
// doesn't move while it computes.
const SEARCH_VOCAB_SLICE_ROWS = 300;
const SEARCH_VOCAB_SLICE_BYTES = 1_500_000;
const DOCUMENT_COUNT_TTL_MS = 5 * 60_000;

/** SQLite's variable-length integer (big-endian, 7 bits a byte, a 9th byte of 8). */
const sqliteVarint = (bytes: Uint8Array): number => {
  let value = 0;
  for (let at = 0; at < Math.min(bytes.length, 9); at += 1) {
    const byte = bytes[at]!;
    if (at === 8) return value * 256 + byte;
    value = value * 128 + (byte & 0x7f);
    if ((byte & 0x80) === 0) return value;
  }
  return value;
};
type SearchReindex = {
  ceilingSeq: number;
  reindexedThrough: number;
  full?: boolean;
  pasted?: boolean;
};

const EPOCH_WITNESS_KEY = "conversationEpoch";
// Bump the version when foldAgentActivity's meaning changes, so a wake refolds from the journal.
const AGENT_ACTIVITY_CHECKPOINT_KEY = "agentActivityCheckpoint";
const AGENT_ACTIVITY_CHECKPOINT_VERSION = 1;
// A wake refolds at most this many rows past the stored checkpoint.
const AGENT_ACTIVITY_CHECKPOINT_ROWS = 200;

type StoredAgentActivity = {
  v: number;
  epoch: number;
  throughSeq: number;
  entries: AgentActivityEntry[];
  generations: Array<[string, number]>;
  settledGenerations: Array<[string, number]>;
  carded: string[];
  toolCalls: Array<[string, AgentActivityToolCall]>;
};

export type MetaRow = {
  schema_version: number;
  epoch: number;
  owner_id: string;
  conversation_id: string;
  created_at: number;
  title: string;
  next_seq: number;
  hot_min_seq: number;
  index_synced_seq: number;
  deleted_at: number | null;
};

export type JournalRow = {
  seq: number;
  kind: string;
  turn_id: string;
  writer: string;
  writer_key: string;
  created_at: number;
  bytes: number;
  role: string | null;
  hidden: number;
  model_skip: number;
  tool_call_id: string | null;
  open_calls: number;
  tokens: number;
  stream_id: string | null;
  client_msg_id: string | null;
  phase: string | null;
  lane: string | null;
  source: string | null;
  notice: string | null;
  payload_json: string;
  spill_key: string | null;
};

export type AppendResult = {
  seq: number;
  inserted: boolean;
  record: JournalRecord;
};

export type AppendReceipt = {
  writer_key: string;
  fingerprint: string;
  first_seq: number;
  last_seq: number;
  epoch: number;
  created_at: number;
};

export type AppendMessageInput = {
  turnId: string;
  writer: string;
  writerKey: string;
  role: MessageRole;
  message: AgentMessage;
  hidden?: boolean;
  modelSkip?: boolean;
  streamId?: string;
  clientMsgId?: string;
  createdAt?: number;
  payloadJson?: string;
  /** The row keeps only a stub of the message stored here. */
  spillKey?: string;
  /** The whole message is stored here, and the row holds one with smaller pictures. */
  originalKey?: string;
};

export type AppendTurnInput = {
  turnId: string;
  writer: string;
  writerKey: string;
  phase: TurnPhase;
  lane?: string;
  source?: string;
  notice?: string;
  promptSeq?: number;
  wallClockMs?: number;
  safeguard?: SafeguardBlockInfo;
  stellaLimit?: StellaUsageLimitReason;
  createdAt?: number;
};

export type AppendCardInput = {
  turnId: string;
  writer: string;
  writerKey: string;
  card: ConversationCard;
  createdAt?: number;
};

export type InboxRow = {
  id: number;
  writer: string;
  writer_key: string;
  kind: string;
  turn_id: string;
  role: string | null;
  hidden: number;
  created_at: number;
  bytes: number;
  payload_json: string;
};

export type SegmentRow = {
  first_seq: number;
  last_seq: number;
  rows: number;
  bytes: number;
  r2_key: string;
  state: string;
  created_at: number;
};

export const stampUserMessageSequences = (
  messages: AgentMessage[],
  rows: WindowSelection["rows"],
): AgentMessage[] =>
  messages.map((message, index) => {
    const row = rows[index];
    if (!row || row.role !== "user" || row.hidden) return message;
    if (message.role !== "user" || !Array.isArray(message.content)) {
      return message;
    }
    const tag = formatMessageRefTag(row.seq);
    const content = message.content.slice();
    let stamped = false;
    for (let blockIndex = content.length - 1; blockIndex >= 0; blockIndex -= 1) {
      const block = content[blockIndex] as { type?: string; text?: string };
      if (block?.type === "text" && typeof block.text === "string") {
        content[blockIndex] = {
          ...block,
          text: `${block.text.replace(/\s+$/u, "")}\n\n${tag}`,
        } as (typeof content)[number];
        stamped = true;
        break;
      }
    }
    if (!stamped) {
      content.push({ type: "text", text: tag } as (typeof content)[number]);
    }
    return { ...message, content } as AgentMessage;
  });

type WindowRow = {
  seq: number;
  role: string | null;
  hidden: number;
  tool_call_id: string | null;
  payload_json: string;
  spill_key: string | null;
};

export type WindowSelection = {
  messages: AgentMessage[];
  rows: Array<{ seq: number; role: string | null; hidden: boolean }>;
  startSeq: number;
  endSeq: number;
  spilled: Array<{
    seq: number;
    spillKey: string;
    index: number;
    role: string;
    toolCallId: string | null;
  }>;
};


export class JournalContextIntegrityError extends Error {
  readonly code = "CLOUD_CONTEXT_UNAVAILABLE";
  readonly component = "canonical_history";

  constructor(readonly seq: number) {
    super("Canonical conversation history is unreadable.");
    this.name = "JournalContextIntegrityError";
  }
}

const contentBlocks = (message: unknown): unknown[] => {
  const content = (message as { content?: unknown }).content;
  return Array.isArray(content) ? content : [];
};

const countOpenCalls = (message: unknown): number =>
  contentBlocks(message).filter(
    (block) =>
      typeof block === "object" &&
      block !== null &&
      (block as { type?: unknown }).type === "toolCall",
  ).length;

const toolCallIds = (message: unknown): string[] =>
  contentBlocks(message)
    .filter(
      (block): block is { type: "toolCall"; id: string } =>
        typeof block === "object" &&
        block !== null &&
        (block as { type?: unknown }).type === "toolCall" &&
        typeof (block as { id?: unknown }).id === "string",
    )
    .map((block) => block.id);

const toolCallsOf = (
  message: unknown,
): Array<{ id: string; name: string; arguments: Record<string, unknown> }> =>
  contentBlocks(message).flatMap((block) => {
    const call = block as {
      type?: unknown;
      id?: unknown;
      name?: unknown;
      arguments?: unknown;
    };
    if (
      call?.type !== "toolCall" ||
      typeof call.id !== "string" ||
      typeof call.name !== "string"
    ) {
      return [];
    }
    return [
      {
        id: call.id,
        name: call.name,
        arguments:
          call.arguments &&
          typeof call.arguments === "object" &&
          !Array.isArray(call.arguments)
            ? (call.arguments as Record<string, unknown>)
            : {},
      },
    ];
  });

const PURGED_META: MetaRow = Object.freeze({
  schema_version: JOURNAL_SCHEMA_VERSION,
  epoch: 0,
  owner_id: "",
  conversation_id: "",
  created_at: 0,
  title: "",
  next_seq: 0,
  hot_min_seq: 0,
  index_synced_seq: -1,
  deleted_at: 0,
});

export class Journal {
  private readonly sql: SqlStorage;
  private readonly transcriptSearch: TranscriptSearchIndex;
  private readonly vocab: TranscriptVocab;
  /** What the last search cost: keyed hashes, sealed words opened, messages opened. */
  searchCounters = { hashes: 0, opens: 0, texts: 0 };
  private documentCount: { value: number; at: number } | null = null;
  private searchIndexedThrough?: number;
  private transactionDepth = 0;
  private crypto: JournalCrypto | null | undefined;

  constructor(
    private readonly ctx: DurableObjectState,
    private readonly log: ConversationLogger,
    private readonly keks: OwnerKeks | null = null,
  ) {
    this.sql = ctx.storage.sql;
    this.vocab = new TranscriptVocab(this.sql, () => this.vocabCodec());
    this.transcriptSearch = new TranscriptSearchIndex(this.sql, undefined, {
      indexedText: (text) => {
        const crypto = this.ensureCrypto();
        if (!crypto) return text;
        return historyTokens(text)
          .map((token) => crypto.searchToken(token))
          .join(" ");
      },
      encryptSideText: (text) =>
        this.ensureCrypto()?.encryptText(text) ?? null,
      sealSideText: (text) => sealSideText(this.ensureCrypto(), text),
    }, this.vocab);
  }

  private vocabCodec(): VocabCodec {
    const crypto = this.ensureCrypto();
    if (!crypto) {
      return {
        token: (word) => historyStem(word.toLowerCase()),
        key: (key) => key,
        seal: (word) => new TextEncoder().encode(word),
        open: (stored) =>
          stored instanceof ArrayBuffer ? new TextDecoder().decode(stored) : typeof stored === "string" ? stored : null,
      };
    }
    return {
      token: (word) => crypto.searchToken(word),
      key: (key) => (this.searchCounters.hashes++, crypto.fuzzyKey(key)),
      seal: (word) => crypto.sealBytes(new TextEncoder().encode(word)),
      open: (stored) => {
        if (!(stored instanceof ArrayBuffer)) return null;
        this.searchCounters.opens++;
        try {
          return new TextDecoder().decode(crypto.openBytes(new Uint8Array(stored)));
        } catch {
          return null;
        }
      },
    };
  }

  ensureCrypto(): JournalCrypto | null {
    if (this.crypto !== undefined) return this.crypto;
    if (!this.keks) {
      this.crypto = null;
      return null;
    }
    let row: { wrapped_dek: string | null } | undefined;
    try {
      row = this.sql
        .exec<{ wrapped_dek: string | null }>(
          `SELECT wrapped_dek FROM meta WHERE id = 0`,
        )
        .toArray()[0];
    } catch {
      return null;
    }
    if (!row) return null;
    if (row.wrapped_dek) {
      this.crypto = JournalCrypto.fromWrappedDek(this.keks, row.wrapped_dek);
      if (this.crypto && !JournalCrypto.isCurrentWrap(this.keks, row.wrapped_dek)) {
        const rewrapped = this.crypto.rewrap(this.keks);
        if (rewrapped) {
          this.sql.exec(
            `UPDATE meta SET wrapped_dek = ? WHERE id = 0 AND wrapped_dek = ?`,
            rewrapped,
            row.wrapped_dek,
          );
        }
      }
      return this.crypto;
    }
    const dek = JournalCrypto.randomDek();
    const wrapped = JournalCrypto.wrapDek(this.keks, dek);
    if (!wrapped) {
      this.crypto = null;
      return null;
    }
    this.sql.exec(
      `UPDATE meta SET wrapped_dek = ? WHERE id = 0 AND wrapped_dek IS NULL`,
      wrapped,
    );
    const stored = this.sql
      .exec<{ wrapped_dek: string | null }>(
        `SELECT wrapped_dek FROM meta WHERE id = 0`,
      )
      .toArray()[0]?.wrapped_dek;
    this.crypto = stored
      ? JournalCrypto.fromWrappedDek(this.keks, stored)
      : JournalCrypto.fromDek(dek);
    return this.crypto;
  }

  encodePayload(payloadJson: string): string {
    return this.ensureCrypto()?.encryptText(payloadJson) ?? payloadJson;
  }

  decodePayload(stored: string): string {
    if (!isEncryptedJournalValue(stored)) return stored;
    const crypto = this.ensureCrypto();
    if (!crypto) throw new Error("Journal encryption key unavailable.");
    return crypto.decryptText(stored);
  }

  async bootstrap(): Promise<void> {
    const current = this.currentBootstrapMeta();
    if (current) {
      this.ensureCrypto();
      const witness =
        (await this.ctx.storage.get<number>(EPOCH_WITNESS_KEY)) ?? 0;
      if (current.epoch > witness) {
        await this.ctx.storage.put(EPOCH_WITNESS_KEY, current.epoch);
      }
      return;
    }
    for (const statement of DDL) this.sql.exec(statement);
    // A fresh (or purged and recreated) journal: nothing in it is filed in the vocabulary yet.
    this.vocab.forget();
    this.documentCount = null;
    const existing = this.sql
      .exec<{ count: number }>("SELECT COUNT(*) AS count FROM meta")
      .one().count;
    const witness =
      (await this.ctx.storage.get<number>(EPOCH_WITNESS_KEY)) ?? 0;
    if (existing === 0) {
      const epoch = witness + 1;
      this.sql.exec(
        `INSERT INTO meta (id, schema_version, epoch) VALUES (0, ?, ?)`,
        JOURNAL_SCHEMA_VERSION,
        epoch,
      );
      await this.ctx.storage.put(EPOCH_WITNESS_KEY, epoch);
      this.ensureCrypto();
      return;
    }
    const meta = this.meta();
    if (meta.epoch > witness) {
      await this.ctx.storage.put(EPOCH_WITNESS_KEY, meta.epoch);
    }
    if (meta.schema_version !== JOURNAL_SCHEMA_VERSION) {
      let reindexArchived = false;
      let fullArchivedReindex = false;
      let pastedTextReindex = false;
      let searchVocab = false;
      for (const migration of MIGRATIONS) {
        if (meta.schema_version >= migration.to) continue;
        for (const statement of migration.statements) this.sql.exec(statement);
        if (migration.encryptJournalPayloads) {
          this.encryptExistingPayloads();
        }
        if (migration.backfillTranscriptSearch) {
          this.backfillTranscriptSearch();
        }
        if (migration.contentlessSearch) {
          this.migrateToContentlessSearch();
        }
        if (migration.pastedTextSearch) {
          this.backfillPastedTextSearch();
          pastedTextReindex = true;
        }
        if (migration.reindexArchivedSearch) reindexArchived = true;
        if (migration.searchVocab) searchVocab = true;
        if (migration.fullArchivedReindex) fullArchivedReindex = true;
      }
      if (reindexArchived && meta.hot_min_seq > 0) {
        await this.ctx.storage.put<SearchReindex>(SEARCH_REINDEX_KEY, {
          ceilingSeq: meta.hot_min_seq,
          reindexedThrough: -1,
          ...(fullArchivedReindex ? { full: true } : {}),
          ...(pastedTextReindex && !fullArchivedReindex ? { pasted: true } : {}),
        });
      }
      if (searchVocab) {
        const ceiling = this.sql
          .exec<{ seq: number | null }>(`SELECT MAX(seq) AS seq FROM journal_fts_text`)
          .one().seq;
        if (ceiling !== null) {
          await this.ctx.storage.put<SearchVocabBackfill>(SEARCH_VOCAB_KEY, { ceilingSeq: ceiling, throughSeq: -1 });
        }
      }
      this.sql.exec(
        `UPDATE meta SET schema_version = ? WHERE id = 0`,
        JOURNAL_SCHEMA_VERSION,
      );
    }
    this.ensureCrypto();
  }

  async searchVocabPending(): Promise<boolean> {
    return (await this.ctx.storage.get<SearchVocabBackfill>(SEARCH_VOCAB_KEY)) !== undefined;
  }

  /**
   * One slice of the schema-15 backfill: files the words of already indexed messages in the
   * vocabulary (and joins their dictated names). True while more is left.
   */
  async searchVocabStep(): Promise<boolean> {
    const state = await this.ctx.storage.get<SearchVocabBackfill>(SEARCH_VOCAB_KEY);
    if (!state) return false;
    if (this.isDeleted()) {
      await this.ctx.storage.delete(SEARCH_VOCAB_KEY);
      return false;
    }
    const crypto = this.ensureCrypto();
    let through = state.throughSeq;
    let done = false;
    let bytes = 0;
    this.transactionSync(() => {
      const rows = this.sql
        .exec<{ seq: number; enc_text: SqlStorageValue; role: string; turn_id: string; created_at: number }>(
          `SELECT t.seq AS seq, t.enc_text AS enc_text, f.role AS role, f.turn_id AS turn_id, f.created_at AS created_at
             FROM journal_fts_text t JOIN journal_fts f ON f.rowid = t.seq
            WHERE t.seq > ? AND t.seq <= ?
            ORDER BY t.seq LIMIT ?`,
          through,
          state.ceilingSeq,
          SEARCH_VOCAB_SLICE_ROWS,
        )
        .toArray();
      for (const row of rows) {
        if (bytes >= SEARCH_VOCAB_SLICE_BYTES) return;
        let text: string | null = null;
        try {
          text = openSideText(crypto, row.enc_text, (stored) => (crypto ? crypto.decryptText(stored) : stored));
        } catch {
          text = null;
        }
        if (text) {
          bytes += text.length;
          this.transcriptSearch.learnIndexed({
            seq: row.seq,
            text,
            kind: String(row.role),
            turnId: String(row.turn_id),
            createdAt: Number(row.created_at),
          });
        }
        through = row.seq;
      }
      if (rows.length < SEARCH_VOCAB_SLICE_ROWS) done = true;
    });
    if (done || through >= state.ceilingSeq) {
      await this.ctx.storage.delete(SEARCH_VOCAB_KEY);
      this.log("info", "journal_search_vocab_backfilled", { ceilingSeq: state.ceilingSeq });
      return false;
    }
    await this.ctx.storage.put<SearchVocabBackfill>(SEARCH_VOCAB_KEY, { ...state, throughSeq: through });
    return true;
  }

  private migrateToContentlessSearch(): void {
    const started = Date.now();
    const crypto = this.ensureCrypto();
    const SIDE_BATCH = 500;
    this.transactionSync(() => {
      const contentful = !isContentlessSearchTable(this.sql);
      if (contentful && !crypto) {
        let after = -1;
        for (;;) {
          const rows = this.sql
            .exec<{ seq: number; text: string | null }>(
              `SELECT rowid AS seq, text FROM journal_fts WHERE rowid > ? ORDER BY rowid LIMIT ?`,
              after,
              SIDE_BATCH,
            )
            .toArray();
          if (rows.length === 0) break;
          for (const row of rows) {
            if (row.text) {
              this.sql.exec(
                `INSERT INTO journal_fts_text (seq, enc_text) VALUES (?, ?)
                 ON CONFLICT(seq) DO NOTHING`,
                row.seq,
                sealSideText(null, row.text),
              );
            }
            after = row.seq;
          }
        }
      }
      let after = -1;
      let converted = 0;
      for (;;) {
        const rows = this.sql
          .exec<{ seq: number; enc_text: SqlStorageValue }>(
            `SELECT seq, enc_text FROM journal_fts_text WHERE seq > ? ORDER BY seq LIMIT ?`,
            after,
            SIDE_BATCH,
          )
          .toArray();
        if (rows.length === 0) break;
        for (const row of rows) {
          after = row.seq;
          if (typeof row.enc_text !== "string") continue;
          let text: string;
          try {
            text = crypto ? crypto.decryptText(row.enc_text) : row.enc_text;
          } catch {
            continue;
          }
          this.sql.exec(
            `UPDATE journal_fts_text SET enc_text = ? WHERE seq = ?`,
            sealSideText(crypto, text),
            row.seq,
          );
          converted += 1;
        }
      }
      let moved = 0;
      if (contentful) {
        this.sql.exec(`DROP TABLE IF EXISTS journal_fts_moving`);
        this.sql.exec(
          `CREATE TABLE journal_fts_moving AS
             SELECT rowid AS seq, text, turn_id, role, created_at FROM journal_fts`,
        );
        this.sql.exec(`DROP TABLE journal_fts`);
        this.sql.exec(transcriptSearchDdl(undefined, { contentless: true }));
        this.sql.exec(
          `INSERT INTO journal_fts (rowid, text, turn_id, role, created_at)
           SELECT seq, text, turn_id, role, created_at FROM journal_fts_moving`,
        );
        moved = this.sql
          .exec<{ count: number }>(`SELECT COUNT(*) AS count FROM journal_fts_moving`)
          .one().count;
        this.sql.exec(`DROP TABLE journal_fts_moving`);
      }
      this.log("info", "journal_search_contentless", {
        rebuilt: contentful,
        moved,
        sideTextsCompressed: converted,
        ms: Date.now() - started,
      });
    });
  }

  private encryptExistingPayloads(): void {
    const crypto = this.ensureCrypto();
    if (!crypto) return;
    const rows = this.sql
      .exec<{ seq: number; payload_json: string }>(
        `SELECT seq, payload_json FROM journal`,
      )
      .toArray();
    for (const row of rows) {
      if (isEncryptedJournalValue(row.payload_json)) continue;
      const encoded = crypto.encryptText(row.payload_json);
      this.sql.exec(
        `UPDATE journal SET payload_json = ?, bytes = ? WHERE seq = ?`,
        encoded,
        utf8Length(encoded),
        row.seq,
      );
    }
    const staged = this.sql
      .exec<{ id: number; payload_json: string }>(
        `SELECT id, payload_json FROM inbox`,
      )
      .toArray();
    for (const row of staged) {
      if (isEncryptedJournalValue(row.payload_json)) continue;
      const encoded = crypto.encryptText(row.payload_json);
      this.sql.exec(
        `UPDATE inbox SET payload_json = ?, bytes = ? WHERE id = ?`,
        encoded,
        utf8Length(encoded),
        row.id,
      );
    }
    this.sql.exec(
      `UPDATE meta SET hot_bytes = (SELECT COALESCE(SUM(bytes), 0) FROM journal) WHERE id = 0`,
    );
  }

  private currentBootstrapMeta(): { epoch: number } | null {
    try {
      // sql-binds: the fixed CURRENT_SCHEMA_OBJECT_NAMES list
      const row = this.sql
        .exec<{ schema_version: number; epoch: number; object_count: number }>(
          `SELECT meta.schema_version, meta.epoch,
             (SELECT COUNT(DISTINCT name) FROM sqlite_master
               WHERE name IN (${CURRENT_SCHEMA_OBJECT_NAMES.map(() => "?").join(", ")})) AS object_count
             FROM meta WHERE meta.id = 0`,
          ...CURRENT_SCHEMA_OBJECT_NAMES,
        )
        .toArray()[0];
      if (
        !row ||
        row.schema_version !== JOURNAL_SCHEMA_VERSION ||
        !Number.isSafeInteger(row.epoch) ||
        row.epoch < 1 ||
        row.object_count !== CURRENT_SCHEMA_OBJECT_NAMES.length
      ) {
        return null;
      }
      return { epoch: row.epoch };
    } catch {
      return null;
    }
  }

  private backfillTranscriptSearch(): void {
    const rows = this.sql
      .exec<
        Pick<
          JournalRow,
          | "seq"
          | "turn_id"
          | "role"
          | "created_at"
          | "hidden"
          | "payload_json"
          | "spill_key"
        >
      >(
        `SELECT seq, turn_id, role, created_at, hidden, payload_json, spill_key
           FROM journal
          WHERE kind = 'message'
            AND role IN ('user', 'assistant')
          ORDER BY seq ASC`,
      )
      .toArray();
    for (const row of rows) this.indexStoredMessage(row);
  }

  private backfillPastedTextSearch(): void {
    const rows = this.sql
      .exec<
        Pick<JournalRow, "seq" | "turn_id" | "role" | "created_at" | "hidden" | "payload_json" | "spill_key">
      >(
        `SELECT seq, turn_id, role, created_at, hidden, payload_json, spill_key
           FROM journal
          WHERE kind = 'message' AND role = 'user'
          ORDER BY seq ASC`,
      )
      .toArray();
    for (const row of rows) this.indexStoredMessage(row, { onlyPasted: true });
  }

  async searchReindexPending(): Promise<SegmentRow[]> {
    const state = await this.ctx.storage.get<SearchReindex>(SEARCH_REINDEX_KEY);
    if (!state) return [];
    const pending = this.sql
      .exec<SegmentRow>(
        `SELECT * FROM segments
          WHERE state = 'committed' AND first_seq > ? AND first_seq < ?
          ORDER BY first_seq ASC`,
        state.reindexedThrough,
        state.ceilingSeq,
      )
      .toArray();
    if (pending.length === 0) await this.ctx.storage.delete(SEARCH_REINDEX_KEY);
    return pending;
  }

  async reindexArchivedSegment(firstSeq: number, rows: readonly JournalRow[]): Promise<void> {
    const state = await this.ctx.storage.get<SearchReindex>(SEARCH_REINDEX_KEY);
    if (!state) return;
    this.transactionSync(() => {
      for (const row of rows) {
        if (row.kind !== "message") continue;
        const unindexed = state.full === true || (row.role === "user" && row.hidden === 1) || ((row.role === "user" || row.role === "assistant") && row.spill_key !== null);
        if (unindexed) this.indexStoredMessage(row);
        else if (state.pasted === true && row.role === "user") this.indexStoredMessage(row, { onlyPasted: true });
      }
    });
    await this.ctx.storage.put<SearchReindex>(SEARCH_REINDEX_KEY, {
      ...state,
      reindexedThrough: Math.max(state.reindexedThrough, firstSeq),
    });
  }

  private getSearchIndexedThrough(): number {
    if (this.searchIndexedThrough !== undefined) return this.searchIndexedThrough;
    const stored = this.ctx.storage.kv?.get<number>(SEARCH_INDEXED_KEY);
    if (typeof stored === "number" && Number.isFinite(stored)) {
      this.searchIndexedThrough = stored;
      return stored;
    }
    const maxIndexed =
      this.sql
        .exec<{ seq: number | null }>(`SELECT MAX(seq) AS seq FROM journal_fts_text`)
        .toArray()[0]?.seq ?? -1;
    this.searchIndexedThrough = maxIndexed;
    return maxIndexed;
  }

  private setSearchIndexedThrough(seq: number): void {
    this.searchIndexedThrough = seq;
    this.ctx.storage.kv?.put(SEARCH_INDEXED_KEY, seq);
  }

  /**
   * Batch-indexes any fresh hot journal messages past `searchIndexedThrough` into `journal_fts`,
   * `journal_fts_text`, and `journal_vocab`. Called before `searchTranscript` (so `history.search`
   * sees every message of all time with zero staleness) and before `commitSegment` deletes hot rows
   * into R2 archive (so archived messages are always indexed before leaving hot SQLite).
   */
  catchUpSearchIndex(throughSeq?: number): number {
    const nextSeq = this.meta().next_seq;
    const ceiling = Math.min(throughSeq ?? nextSeq - 1, nextSeq - 1);
    let indexedThrough = this.getSearchIndexedThrough();
    if (ceiling <= indexedThrough) return 0;

    let totalIndexed = 0;
    while (indexedThrough < ceiling) {
      let advanced = indexedThrough;
      let batchIndexed = 0;
      let exhausted = false;
      this.transactionSync(() => {
        const rows = this.sql
          .exec<
            Pick<JournalRow, "seq" | "turn_id" | "role" | "created_at" | "hidden" | "payload_json" | "spill_key">
          >(
            `SELECT seq, turn_id, role, created_at, hidden, payload_json, spill_key
               FROM journal
              WHERE kind = 'message' AND seq > ? AND seq <= ?
                AND NOT EXISTS (SELECT 1 FROM journal_fts_text t WHERE t.seq = journal.seq)
              ORDER BY seq ASC
              LIMIT ?`,
            indexedThrough,
            ceiling,
            SEARCH_CATCHUP_BATCH_ROWS,
          )
          .toArray();
        let bytes = 0;
        for (const row of rows) {
          if (batchIndexed > 0 && bytes + row.payload_json.length > SEARCH_CATCHUP_BATCH_BYTES) {
            break;
          }
          bytes += row.payload_json.length;
          this.indexStoredMessage(row);
          advanced = row.seq;
          batchIndexed += 1;
        }
        if (batchIndexed === rows.length && rows.length < SEARCH_CATCHUP_BATCH_ROWS) {
          advanced = ceiling;
          exhausted = true;
        }
        this.setSearchIndexedThrough(advanced);
      });
      totalIndexed += batchIndexed;
      indexedThrough = advanced;
      if (exhausted || batchIndexed === 0) break;
    }
    if (totalIndexed > 0) this.documentCount = null;
    return totalIndexed;
  }

  private indexStoredMessage(
    row: Pick<
      JournalRow,
      | "seq"
      | "turn_id"
      | "role"
      | "created_at"
      | "hidden"
      | "payload_json"
      | "spill_key"
    >,
    options: { onlyPasted?: boolean; fresh?: boolean } = {},
  ): void {
    if (row.turn_id.startsWith("erased:") || this.isRemoved(row.seq)) return;
    let payload: unknown;
    try {
      payload = JSON.parse(this.decodePayload(row.payload_json));
    } catch {
      return;
    }
    if (options.onlyPasted && journalPastedTexts(payload).length === 0) return;
    this.transcriptSearch.index(
      {
        seq: row.seq,
        turnId: row.turn_id,
        role: row.role ?? "",
        createdAt: row.created_at,
        hidden: row.hidden === 1,
        spillKey: row.spill_key,
        payload,
      },
      options.fresh ? { fresh: true } : undefined,
    );
  }

  searchTranscript(
    text: string,
    options: HistorySearchOptions = {},
  ): HistorySearchHit[] {
    this.catchUpSearchIndex();
    const crypto = this.ensureCrypto();
    this.searchCounters = { hashes: 0, opens: 0, texts: 0 };
    const counters = this.searchCounters;
    const term = (word: string): string =>
      `"${crypto ? (counters.hashes++, crypto.searchToken(word)) : word.replaceAll('"', '""')}"`;
    return rankTranscript(
      {
        sql: this.sql,
        vocab: this.vocab,
        term,
        phrase: (words) =>
          `"${words.map((word) => (crypto ? crypto.searchToken(word) : word.replaceAll('"', '""'))).join(" ")}"`,
        text: (seq) => (counters.texts++, this.indexedTextOf(seq)),
        documents: () => this.indexedDocuments(),
        floor: this.meta().hot_min_seq,
      },
      text,
      options,
    );
  }

  private indexedDocuments(): number {
    const now = Date.now();
    if (this.documentCount && now - this.documentCount.at < DOCUMENT_COUNT_TTL_MS) return this.documentCount.value;
    // FTS5 keeps the indexed row count as the first varint of its averages record (data id 1), which is
    // what its own bm25() uses; reading it is one row instead of a scan of every message.
    let value = 0;
    try {
      const block = this.sql
        .exec<{ block: SqlStorageValue }>(`SELECT block FROM journal_fts_data WHERE id = 1`)
        .toArray()[0]?.block;
      if (block instanceof ArrayBuffer) value = sqliteVarint(new Uint8Array(block));
    } catch {
      value = 0;
    }
    if (!(value > 0)) {
      value = this.sql
        .exec<{ count: number }>(`SELECT COUNT(*) AS count FROM journal_fts_text`)
        .one().count;
    }
    this.documentCount = { value, at: now };
    return value;
  }

  /** A message's text as the search index holds it, opened. */
  private indexedTextOf(seq: number): string | null {
    const crypto = this.ensureCrypto();
    const side = this.sql
      .exec<{ enc_text: SqlStorageValue }>(
        `SELECT enc_text FROM journal_fts_text WHERE seq = ?`,
        seq,
      )
      .toArray()[0];
    if (side) {
      try {
        const opened = openSideText(crypto, side.enc_text, (stored) =>
          crypto ? crypto.decryptText(stored) : stored,
        );
        if (opened) return opened;
      } catch {
        // Fall back to the journal row below.
      }
    }
    const row = this.sql
      .exec<{ payload_json: string }>(
        `SELECT payload_json FROM journal WHERE seq = ?`,
        seq,
      )
      .toArray()[0];
    if (!row) return null;
    try {
      return collapseWhitespace(
        extractSearchText(JSON.parse(this.decodePayload(row.payload_json))),
      );
    } catch {
      return null;
    }
  }
  meta(): MetaRow {
    try {
      const rows = this.sql
        .exec<MetaRow>(
          `SELECT schema_version, epoch, owner_id, conversation_id, created_at,
                  title, next_seq, hot_min_seq, index_synced_seq, deleted_at
             FROM meta WHERE id = 0`,
        )
        .toArray();
      if (rows.length > 0) return rows[0]!;
    } catch {
    }
    return PURGED_META;
  }

  ownerId(): string {
    return this.meta().owner_id;
  }

  isDeleted(): boolean {
    return this.meta().deleted_at !== null;
  }

  bindOwner(
    record: ConversationOwnerRecord & { conversationId?: string },
  ): void {
    const meta = this.meta();
    if (meta.owner_id !== "" && meta.owner_id !== record.ownerId) {
      throw new Error("Conversation is already bound to a different owner.");
    }
    this.sql.exec(
      `UPDATE meta SET owner_id = ?, created_at = ?, title = ?,
              conversation_id = COALESCE(NULLIF(?, ''), conversation_id)
         WHERE id = 0`,
      record.ownerId,
      meta.created_at > 0 ? meta.created_at : record.createdAt,
      record.title,
      record.conversationId ?? "",
    );
  }

  setConversationId(conversationId: string): void {
    if (!conversationId) return;
    this.sql.exec(
      `UPDATE meta SET conversation_id = ? WHERE id = 0 AND conversation_id != ?`,
      conversationId,
      conversationId,
    );
  }

  setTitle(title: string): void {
    if (!title) return;
    this.sql.exec(
      `UPDATE meta SET title = ? WHERE id = 0 AND title = ''`,
      title,
    );
  }

  markDeleted(now: number): void {
    this.sql.exec(
      `UPDATE meta SET deleted_at = COALESCE(deleted_at, ?) WHERE id = 0`,
      now,
    );
  }

  setIndexSyncedSeq(seq: number): void {
    this.sql.exec(
      `UPDATE meta SET index_synced_seq = ? WHERE id = 0 AND index_synced_seq < ?`,
      seq,
      seq,
    );
  }

  head(activity: "idle" | "running" = "idle"): JournalHead {
    const meta = this.meta();
    const floor = this.sql
      .exec<{
        floor: number | null;
      }>(
        `SELECT MIN(first_seq) AS floor FROM segments WHERE state = 'committed'`,
      )
      .one().floor;
    return {
      headSeq: meta.next_seq - 1,
      windowStartSeq: meta.hot_min_seq,
      floorSeq: floor ?? meta.hot_min_seq,
      epoch: meta.epoch,
      title: meta.title,
      deleted: meta.deleted_at !== null,
      activity,
    };
  }

  transactionSync<T>(operation: () => T): T {
    if (this.transactionDepth > 0) return operation();
    return this.ctx.storage.transactionSync(() => {
      this.transactionDepth += 1;
      try {
        return operation();
      } finally {
        this.transactionDepth -= 1;
      }
    });
  }

  private insert(
    inputColumns: Record<string, string | number | null>,
    writerKey: string,
  ): { seq: number; inserted: boolean } {
    const columns = { ...inputColumns };
    if (typeof columns.payload_json === "string") {
      if (columns.role === "toolResult") {
        columns.payload_json = redactToolResultJson(columns.payload_json);
      }
      columns.payload_json = this.encodePayload(columns.payload_json);
      if (typeof columns.bytes === "number") {
        columns.bytes = utf8Length(columns.payload_json);
      }
    }
    return this.transactionSync(() => {
      const existing = this.sql
        .exec<{
          seq: number;
        }>(`SELECT seq FROM journal WHERE writer_key = ?`, writerKey)
        .toArray();
      if (existing.length > 0) {
        return { seq: existing[0]!.seq, inserted: false };
      }
      const retired = this.sql
        .exec<{
          writer_key: string;
        }>(
          `SELECT writer_key FROM retired_writers WHERE writer_key = ?`,
          writerKey,
        )
        .toArray();
      if (retired.length > 0) throw new StaleJournalWriterError();
      const turnId = columns.turn_id;
      if (typeof turnId === "string") {
        const retiredTurn = this.sql
          .exec<{
            turn_id: string;
          }>(`SELECT turn_id FROM retired_turns WHERE turn_id = ?`, turnId)
          .toArray();
        if (retiredTurn.length > 0) throw new StaleJournalWriterError();
      }
      const seq = this.sql
        .exec<{ next_seq: number }>(`SELECT next_seq FROM meta WHERE id = 0`)
        .one().next_seq;
      const names = ["seq", ...Object.keys(columns)];
      const values: Array<string | number | null> = [
        seq,
        ...Object.values(columns),
      ];
      // sql-binds: one value per journal column
      this.sql.exec(
        `INSERT INTO journal (${names.join(", ")}) VALUES (${names
          .map(() => "?")
          .join(", ")})`,
        ...values,
      );
      this.sql.exec(
        `UPDATE meta SET next_seq = ?, hot_rows = hot_rows + 1,
                hot_bytes = hot_bytes + ?, hot_tokens = hot_tokens + ?
          WHERE id = 0`,
        seq + 1,
        typeof columns.bytes === "number" ? columns.bytes : 0,
        typeof columns.tokens === "number" ? columns.tokens : 0,
      );
      return { seq, inserted: true };
    });
  }

  appendReceipt(writerKey: string): AppendReceipt | null {
    return (
      this.sql
        .exec<AppendReceipt>(
          `SELECT writer_key, fingerprint, first_seq, last_seq, epoch, created_at
             FROM append_receipts WHERE writer_key = ?`,
          writerKey,
        )
        .toArray()[0] ?? null
    );
  }

  putAppendReceipt(input: {
    writerKey: string;
    fingerprint: string;
    firstSeq: number;
    lastSeq: number;
    epoch: number;
    createdAt: number;
  }): void {
    this.sql.exec(
      `INSERT INTO append_receipts (
         writer_key, fingerprint, first_seq, last_seq, epoch, created_at
       ) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(writer_key) DO NOTHING`,
      input.writerKey,
      input.fingerprint,
      input.firstSeq,
      input.lastSeq,
      input.epoch,
      input.createdAt,
    );
  }

  private assertWritable(): void {
    if (this.isDeleted()) {
      throw new ConversationDeletedError();
    }
  }

  appendMessage(input: AppendMessageInput): AppendResult {
    this.assertWritable();
    const createdAt = input.createdAt ?? Date.now();
    const full = input.payloadJson ?? JSON.stringify(input.message);
    const fullBytes = utf8Length(full);
    // The platform caps a SQLite row at 2 MB.
    const messageRecord = input.message as {
      timestamp?: unknown;
      toolCallId?: unknown;
      toolName?: unknown;
      isError?: unknown;
      details?: unknown;
    };
    const details = input.spillKey && input.role === "toolResult"
      ? spilledViewDetails(messageRecord.toolName, messageRecord.details)
      : undefined;
    const previewText = extractMessageText(input.message).slice(0, 64 * 1024);
    const stub: SpillStub = {
      $spill: true,
      role: input.role,
      bytes: fullBytes,
      ...(details ? { details } : {}),
      ...(previewText
        ? { content: [{ type: "text" as const, text: previewText }] }
        : {}),
      ...(typeof messageRecord.timestamp === "number"
        ? { timestamp: messageRecord.timestamp }
        : {}),
      ...(typeof messageRecord.toolCallId === "string"
        ? { toolCallId: messageRecord.toolCallId }
        : {}),
      ...(typeof messageRecord.toolName === "string"
        ? { toolName: messageRecord.toolName }
        : {}),
      ...(typeof messageRecord.isError === "boolean"
        ? { isError: messageRecord.isError }
        : {}),
    };
    const payloadJson = input.spillKey ? JSON.stringify(stub) : full;
    const bytes = utf8Length(payloadJson);
    const toolCallId =
      input.role === "toolResult"
        ? (((input.message as { toolCallId?: unknown }).toolCallId as
            | string
            | undefined) ?? null)
        : null;
    const { seq, inserted } = this.transactionSync(() => {
      const result = this.insert(
        {
          kind: "message",
          turn_id: input.turnId,
          writer: input.writer,
          writer_key: input.writerKey,
          created_at: createdAt,
          bytes,
          role: input.role,
          hidden: input.hidden ? 1 : 0,
          model_skip: input.modelSkip ? 1 : 0,
          tool_call_id: toolCallId,
          open_calls:
            input.role === "assistant" ? countOpenCalls(input.message) : 0,
          tokens: estimateTokens(input.message),
          stream_id: input.streamId ?? null,
          client_msg_id: input.clientMsgId ?? null,
          phase: null,
          lane: null,
          source: null,
          notice: null,
          payload_json: payloadJson,
          spill_key: input.spillKey ?? input.originalKey ?? null,
        },
        input.writerKey,
      );
      if (result.inserted) {
        this.transcriptSearch.index(
          {
            seq: result.seq,
            turnId: input.turnId,
            role: input.role,
            createdAt,
            hidden: input.hidden === true,
            spillKey: input.spillKey ?? null,
            payload: input.message,
          },
          { fresh: true },
        );
      }
      return result;
    });
    return {
      seq,
      inserted,
      record: {
        seq,
        kind: "message",
        turnId: input.turnId,
        createdAtMs: createdAt,
        role: input.role,
        hidden: input.hidden === true,
        ...(input.streamId ? { streamId: input.streamId } : {}),
        ...(input.clientMsgId ? { clientMsgId: input.clientMsgId } : {}),
        payload: input.spillKey ? stub : input.message,
      },
    };
  }

  appendTurn(input: AppendTurnInput): AppendResult {
    this.assertWritable();
    if (
      input.phase === "completed" ||
      input.phase === "failed" ||
      input.phase === "canceled" ||
      input.phase === "timeout"
    ) {
      const decided = this.selectRows(
        `WHERE turn_id = ? AND kind = 'turn' AND phase IN ('completed','failed','canceled','timeout') ORDER BY seq ASC LIMIT 1`,
        input.turnId,
      )[0];
      if (decided) {
        return {
          seq: decided.seq,
          inserted: false,
          record: this.rowToRecord(decided),
        };
      }
    }
    const createdAt = input.createdAt ?? Date.now();
    const detail: Record<string, unknown> = {};
    if (input.promptSeq !== undefined) detail.promptSeq = input.promptSeq;
    if (input.wallClockMs !== undefined) detail.wallClockMs = input.wallClockMs;
    if (input.safeguard && input.phase === "failed") detail.safeguard = input.safeguard;
    if (input.stellaLimit && input.phase === "failed") detail.stellaLimit = input.stellaLimit;
    const payloadJson = JSON.stringify(detail);
    const { seq, inserted } = this.insert(
      {
        kind: "turn",
        turn_id: input.turnId,
        writer: input.writer,
        writer_key: input.writerKey,
        created_at: createdAt,
        bytes: utf8Length(payloadJson),
        role: null,
        hidden: 0,
        model_skip: 1,
        tool_call_id: null,
        open_calls: 0,
        tokens: 0,
        stream_id: null,
        client_msg_id: null,
        phase: input.phase,
        lane: input.lane ?? null,
        source: input.source ?? null,
        notice: input.notice ?? null,
        payload_json: payloadJson,
        spill_key: null,
      },
      input.writerKey,
    );
    return {
      seq,
      inserted,
      record: {
        seq,
        kind: "turn",
        turnId: input.turnId,
        createdAtMs: createdAt,
        phase: input.phase,
        ...(input.lane ? { lane: input.lane } : {}),
        ...(input.source ? { source: input.source } : {}),
        ...(input.notice ? { notice: input.notice } : {}),
        ...(input.promptSeq !== undefined
          ? { promptSeq: input.promptSeq }
          : {}),
        ...(input.wallClockMs !== undefined
          ? { wallClockMs: input.wallClockMs }
          : {}),
        ...(detail.safeguard ? { safeguard: input.safeguard } : {}),
        ...(detail.stellaLimit ? { stellaLimit: input.stellaLimit } : {}),
      },
    };
  }

  appendCard(input: AppendCardInput): AppendResult {
    this.assertWritable();
    const createdAt = input.createdAt ?? Date.now();
    const payloadJson = JSON.stringify(input.card);
    const { seq, inserted } = this.insert(
      {
        kind: "card",
        turn_id: input.turnId,
        writer: input.writer,
        writer_key: input.writerKey,
        created_at: createdAt,
        bytes: utf8Length(payloadJson),
        role: null,
        hidden: 0,
        model_skip: 1,
        tool_call_id: null,
        open_calls: 0,
        tokens: 0,
        stream_id: null,
        client_msg_id: null,
        phase: null,
        lane: null,
        source: null,
        notice: null,
        payload_json: payloadJson,
        spill_key: null,
      },
      input.writerKey,
    );
    return {
      seq,
      inserted,
      record: {
        seq,
        kind: "card",
        turnId: input.turnId,
        createdAtMs: createdAt,
        card: input.card,
      },
    };
  }

  attachSpill(
    seq: number,
    spillKey: string,
    role: string,
    bytes: number,
  ): void {
    this.recordSpill(spillKey, bytes, Date.now());
    this.sql.exec(
      `UPDATE journal SET payload_json = ?, spill_key = ? WHERE seq = ? AND spill_key IS NULL`,
      this.encodePayload(JSON.stringify({ $spill: true, role, bytes })),
      spillKey,
      seq,
    );
  }

  /**
   * Anthropic rejects a history whose newest assistant message carries
   * `toolCall` blocks with no matching results, on every later turn.
   */
  repairTail(now: number): AppendResult[] {
    const rows = this.sql
      .exec<{
        seq: number;
        turn_id: string;
        role: string | null;
        tool_call_id: string | null;
        open_calls: number;
        payload_json: string;
        spill_key: string | null;
      }>(
        `SELECT seq, turn_id, role, tool_call_id, open_calls, payload_json, spill_key
           FROM journal
          WHERE kind = 'message' AND model_skip = 0
          ORDER BY seq DESC LIMIT ?`,
        REPAIR_SCAN_ROW_CAP,
      )
      .toArray();
    const answered = new Set<string>();
    const open: Array<{ turnId: string; toolCallId: string }> = [];
    for (const row of rows) {
      if (row.role === "user") break;
      if (row.role === "toolResult") {
        if (row.tool_call_id) answered.add(row.tool_call_id);
        continue;
      }
      if (row.role !== "assistant" || row.open_calls === 0) continue;
      if (row.spill_key) continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(this.decodePayload(row.payload_json));
      } catch {
        continue;
      }
      for (const id of toolCallIds(parsed)) {
        if (!answered.has(id))
          open.push({ turnId: row.turn_id, toolCallId: id });
      }
    }
    if (open.length === 0) return [];
    open.reverse();
    const appended: AppendResult[] = [];
    for (const entry of open) {
      appended.push(
        this.appendMessage({
          turnId: entry.turnId,
          writer: "repair",
          writerKey: `repair:${entry.turnId}:${entry.toolCallId}`,
          role: "toolResult",
          createdAt: now,
          message: {
            role: "toolResult",
            toolCallId: entry.toolCallId,
            toolName: "unknown",
            content: [
              {
                type: "text",
                text: "This tool call was interrupted before it finished.",
              },
            ],
            isError: true,
            timestamp: now,
          } as AgentMessage,
        }),
      );
    }
    this.log("info", "conversation_tail_repaired", {
      repaired: appended.length,
    });
    return appended;
  }

  openTailCalls(): Array<{
    turnId: string;
    toolCallId: string;
    toolName: string;
    params: Record<string, unknown>;
  }> {
    const rows = this.sql
      .exec<{
        turn_id: string;
        role: string | null;
        tool_call_id: string | null;
        open_calls: number;
        payload_json: string;
        spill_key: string | null;
      }>(
        `SELECT turn_id, role, tool_call_id, open_calls, payload_json, spill_key
           FROM journal
          WHERE kind = 'message' AND model_skip = 0
          ORDER BY seq DESC LIMIT ?`,
        REPAIR_SCAN_ROW_CAP,
      )
      .toArray();
    const answered = new Set<string>();
    const open: Array<{
      turnId: string;
      toolCallId: string;
      toolName: string;
      params: Record<string, unknown>;
    }> = [];
    for (const row of rows) {
      if (row.role === "user") break;
      if (row.role === "toolResult") {
        if (row.tool_call_id) answered.add(row.tool_call_id);
        continue;
      }
      if (row.role !== "assistant" || row.open_calls === 0) continue;
      if (row.spill_key) continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(this.decodePayload(row.payload_json));
      } catch {
        continue;
      }
      for (const call of toolCallsOf(parsed).reverse()) {
        if (!answered.has(call.id))
          open.push({
            turnId: row.turn_id,
            toolCallId: call.id,
            toolName: call.name,
            params: call.arguments,
          });
      }
    }
    return open.reverse();
  }

  appendRepairedResult(
    turnId: string,
    message: AgentMessage,
    now: number,
  ): AppendResult {
    const toolCallId = (message as { toolCallId?: unknown }).toolCallId;
    if (typeof toolCallId !== "string" || !toolCallId) {
      throw new Error("A repaired tool result needs its tool call id.");
    }
    return this.appendMessage({
      turnId,
      writer: "repair",
      writerKey: `repair:${turnId}:${toolCallId}`,
      role: "toolResult",
      createdAt: now,
      message,
    });
  }

  hasRow(writerKey: string): boolean {
    return (
      this.sql
        .exec(`SELECT 1 FROM journal WHERE writer_key = ? LIMIT 1`, writerKey)
        .toArray().length > 0
    );
  }

  cardByWriterKey(writerKey: string): unknown {
    const row = this.sql
      .exec<JournalRow>(
        `SELECT * FROM journal WHERE writer_key = ? AND kind = 'card' LIMIT 1`,
        writerKey,
      )
      .toArray()[0];
    const record = row ? this.rowToRecord(row) : undefined;
    return record?.kind === "card" ? record.card : undefined;
  }

  turnContextRange(turnId: string): { startSeq: number; endSeq: number } | null {
    const row = this.sql
      .exec<{ ctx_start_seq: number | null; ctx_end_seq: number | null }>(
        `SELECT ctx_start_seq, ctx_end_seq FROM turns WHERE turn_id = ?`,
        turnId,
      )
      .toArray()[0];
    if (
      !row ||
      typeof row.ctx_start_seq !== "number" ||
      typeof row.ctx_end_seq !== "number"
    ) {
      return null;
    }
    return { startSeq: row.ctx_start_seq, endSeq: row.ctx_end_seq };
  }

  selectRange(
    excludeTurnId: string,
    startSeq: number,
    endSeq: number,
  ): WindowSelection {
    return this.windowFromRows(
      this.sql
        .exec<WindowRow>(
          `SELECT seq, role, hidden, tool_call_id, payload_json, spill_key FROM journal
            WHERE seq >= ? AND seq <= ? AND kind = 'message' AND model_skip = 0
              AND turn_id != ?
            ORDER BY seq ASC`,
          startSeq,
          endSeq,
          excludeTurnId,
        )
        .toArray(),
      startSeq,
    );
  }

  selectTurnMessages(turnId: string): WindowSelection {
    const rows = this.sql
      .exec<WindowRow>(
        `SELECT seq, role, hidden, tool_call_id, payload_json, spill_key FROM journal
          WHERE turn_id = ? AND +kind = 'message' AND model_skip = 0
          ORDER BY seq ASC`,
        turnId,
      )
      .toArray();
    return this.windowFromRows(rows, rows[0]?.seq ?? this.meta().next_seq);
  }

  cliContextRows(args: {
    afterSeq: number;
    beforeSeq: number;
    excludeWriters: readonly string[];
    limit: number;
  }): {
    rows: Array<{
      seq: number;
      role: string;
      hidden: boolean;
      message: AgentMessage | null;
    }>;
    more: boolean;
  } {
    // One bound JSON list, however many writers are left out (Durable Object SQLite allows 100 values a statement).
    const excluded = args.excludeWriters.length > 0 ? [JSON.stringify(args.excludeWriters)] : [];
    const selected = this.sql
      .exec<{
        seq: number;
        role: string | null;
        hidden: number;
        payload_json: string;
        spill_key: string | null;
      }>(
        `SELECT seq, role, hidden, payload_json, spill_key FROM journal
          WHERE seq > ? AND seq < ? AND kind = 'message' AND model_skip = 0
            ${excluded.length > 0 ? "AND writer NOT IN (SELECT value FROM json_each(?))" : ""}
          ORDER BY seq DESC LIMIT ?`,
        args.afterSeq,
        args.beforeSeq,
        ...excluded,
        args.limit + 1,
      )
      .toArray();
    const more = selected.length > args.limit;
    const rows = selected.slice(0, args.limit).reverse();
    return {
      more,
      rows: rows.map((row) => {
        let message: AgentMessage | null = null;
        try {
          const parsed = JSON.parse(
            this.decodePayload(row.payload_json),
          ) as unknown;
          message =
            row.spill_key && isSpillStub(parsed)
              ? null
              : (parsed as AgentMessage);
        } catch {
          message = null;
        }
        return {
          seq: row.seq,
          role: row.role ?? "user",
          hidden: row.hidden === 1,
          message,
        };
      }),
    };
  }

  messageByWriterKey(writerKey: string): AgentMessage | null {
    const row = this.sql
      .exec<{ payload_json: string }>(
        `SELECT payload_json FROM journal
          WHERE writer_key = ? AND kind = 'message' LIMIT 1`,
        writerKey,
      )
      .toArray()[0];
    if (!row) return null;
    try {
      return JSON.parse(this.decodePayload(row.payload_json)) as AgentMessage;
    } catch {
      return null;
    }
  }

  maxProducedIndex(turnId: string): number {
    const prefix = `turn:${turnId}:msg:`;
    let max = -1;
    for (const row of this.sql
      .exec<{ writer_key: string }>(
        `SELECT writer_key FROM journal WHERE turn_id = ? AND +kind = 'message'`,
        turnId,
      )
      .toArray()) {
      if (!row.writer_key.startsWith(prefix)) continue;
      const index = Number(row.writer_key.slice(prefix.length));
      if (Number.isSafeInteger(index) && index > max) max = index;
    }
    return max;
  }

  contextStartSeq(excludeTurnId: string, budgetTokens: number, afterSeq = -1): number {
    const scan = this.sql
      .exec<{ seq: number; tokens: number; role: string | null }>(
        `SELECT seq, tokens, role FROM journal
          WHERE kind = 'message' AND model_skip = 0 AND turn_id != ? AND seq > ?
          ORDER BY seq DESC LIMIT ?`,
        excludeTurnId,
        afterSeq,
        CONTEXT_SCAN_ROW_CAP,
      )
      .toArray();
    scan.reverse();
    let used = 0;
    let start = scan.length;
    for (let index = scan.length - 1; index >= 0; index -= 1) {
      const row = scan[index]!;
      used += row.tokens;
      if (used > budgetTokens) {
        // Pictures alone don't keep out the message being answered, or the one before it.
        const recent = row.role === "user" && scan.slice(index + 1).filter((later) => later.role === "user").length <= 1;
        if (recent && used - row.tokens + this.tokensWithoutPictures(row.seq) <= budgetTokens) start = index;
        break;
      }
      start = index;
    }
    // The provider rejects a toolResult with no preceding call.
    while (start < scan.length && scan[start]!.role !== "user") start += 1;
    return start < scan.length ? scan[start]!.seq : this.meta().next_seq;
  }

  private tokensWithoutPictures(seq: number): number {
    const row = this.selectRows(`WHERE seq = ?`, seq)[0];
    const message = row && (this.rowMessage(row) as { content?: unknown } | null);
    if (!message) return Number.POSITIVE_INFINITY;
    const { content } = message;
    return estimateTokens(
      Array.isArray(content) ? { ...message, content: content.filter((part) => (part as { type?: unknown } | null)?.type !== "image") } : message,
    );
  }

  importStartSeq(contextStartSeq: number): number {
    if (this.meta().hot_min_seq > 0) return contextStartSeq;
    const earlier = this.sql
      .exec(`SELECT 1 FROM journal WHERE kind = 'message' AND seq < ? LIMIT 1`, contextStartSeq)
      .toArray();
    return earlier.length > 0 ? contextStartSeq : 0;
  }

  turnStartSeq(turnId: string): number | undefined {
    return this.sql
      .exec<{ seq: number | null }>(
        `SELECT MIN(seq) AS seq FROM journal WHERE turn_id = ? AND kind = 'message'`,
        turnId,
      )
      .toArray()[0]?.seq ?? undefined;
  }

  recentTurnIds(writer: string, limit: number): string[] {
    return this.sql
      .exec<{ turn_id: string }>(
        `SELECT turn_id FROM journal WHERE kind = 'turn' AND writer = ? AND phase = 'started'
          ORDER BY seq DESC LIMIT ?`,
        writer,
        limit,
      )
      .toArray()
      .map((row) => row.turn_id);
  }

  selectWindow(excludeTurnId: string, budgetTokens: number, afterSeq = -1): WindowSelection {
    const meta = this.meta();
    const startSeq = this.contextStartSeq(excludeTurnId, budgetTokens, afterSeq);
    if (startSeq >= meta.next_seq) {
      return {
        messages: [],
        rows: [],
        startSeq: meta.next_seq,
        endSeq: meta.next_seq - 1,
        spilled: [],
      };
    }
    const rows = this.sql
      .exec<WindowRow>(
        `SELECT seq, role, hidden, tool_call_id, payload_json, spill_key FROM journal
          WHERE seq >= ? AND kind = 'message' AND model_skip = 0 AND turn_id != ?
          ORDER BY seq ASC`,
        startSeq,
        excludeTurnId,
      )
      .toArray();
    return this.windowFromRows(rows, startSeq);
  }

  private windowFromRows(
    rows: readonly WindowRow[],
    startSeq: number,
  ): WindowSelection {
    const messages: AgentMessage[] = [];
    const selectedRows: WindowSelection["rows"] = [];
    const spilled: WindowSelection["spilled"] = [];
    for (const row of rows) {
      selectedRows.push({
        seq: row.seq,
        role: row.role,
        hidden: row.hidden === 1,
      });
      let parsed: unknown;
      try {
        parsed = JSON.parse(this.decodePayload(row.payload_json));
      } catch {
        throw new JournalContextIntegrityError(row.seq);
      }
      if (row.spill_key && isSpillStub(parsed)) {
        spilled.push({
          seq: row.seq,
          spillKey: row.spill_key,
          index: messages.length,
          role: row.role ?? "user",
          toolCallId: row.tool_call_id,
        });
      }
      messages.push(parsed as AgentMessage);
    }
    return {
      messages,
      rows: selectedRows,
      startSeq,
      endSeq: rows.length > 0 ? rows[rows.length - 1]!.seq : startSeq,
      spilled,
    };
  }

  omittedPlaceholder(
    role: string,
    now: number,
    toolCallId?: string | null,
  ): AgentMessage {
    if (role === "toolResult") {
      return {
        role: "toolResult",
        toolCallId: toolCallId ?? "omitted",
        toolName: "unknown",
        content: [{ type: "text", text: "[content omitted: too large]" }],
        isError: false,
        timestamp: now,
      } as AgentMessage;
    }
    return {
      role: role === "assistant" ? "assistant" : "user",
      content: [{ type: "text", text: "[content omitted: too large]" }],
      timestamp: now,
    } as AgentMessage;
  }

  markModelSkip(seq: number): void {
    this.sql.exec(`UPDATE journal SET model_skip = 1 WHERE seq = ?`, seq);
  }

  recentOutcomes(limit: number): JournalRecord[] {
    return this.selectRows(
      `WHERE kind IN ('turn', 'card') ORDER BY seq DESC LIMIT ?`,
      limit,
    )
      .reverse()
      .map((row) => this.rowToRecord(row));
  }

  lastCompletedSeq(): number {
    return (
      this.sql
        .exec<{ seq: number | null }>(
          `SELECT MAX(seq) AS seq FROM journal WHERE kind = 'turn' AND phase = 'completed'`,
        )
        .one().seq ?? -1
    );
  }

  skipModelRange(fromSeq: number, toSeq: number, turnLimit: number): string[] {
    const turnIds = this.sql
      .exec<{ turn_id: string }>(
        `SELECT turn_id, MIN(seq) AS first FROM journal
          WHERE +kind = 'message' AND seq >= ? AND seq <= ?
          GROUP BY turn_id ORDER BY first DESC LIMIT ?`,
        fromSeq,
        toSeq,
        turnLimit,
      )
      .toArray()
      .map((row) => row.turn_id)
      .reverse();
    const seqs = this.sql
      .exec<{ seq: number }>(
        `SELECT seq FROM journal WHERE +kind = 'message' AND seq >= ? AND seq <= ?`,
        fromSeq,
        toSeq,
      )
      .toArray();
    this.sql.exec(
      `UPDATE journal SET model_skip = 1 WHERE +kind = 'message' AND seq >= ? AND seq <= ?`,
      fromSeq,
      toSeq,
    );
    this.sql.exec(
      `INSERT INTO removed_spans (from_seq, to_seq) VALUES (?, ?)
       ON CONFLICT(from_seq) DO UPDATE SET to_seq = MAX(to_seq, excluded.to_seq)`,
      fromSeq,
      toSeq,
    );
    for (const { seq } of seqs) this.transcriptSearch.remove(seq);
    return turnIds;
  }

  removedSpans(): Array<{ fromSeq: number; toSeq: number }> {
    return this.sql
      .exec<{ from_seq: number; to_seq: number }>(
        `SELECT from_seq, to_seq FROM removed_spans ORDER BY from_seq`,
      )
      .toArray()
      .map((row) => ({ fromSeq: row.from_seq, toSeq: row.to_seq }));
  }

  withoutRemoved<Range extends { records: JournalRecord[] }>(range: Range): Range {
    const spans = this.removedSpans();
    if (spans.length === 0) return range;
    return {
      ...range,
      records: range.records.filter(
        (record) =>
          record.kind !== "message" ||
          !spans.some((span) => record.seq >= span.fromSeq && record.seq <= span.toSeq),
      ),
    };
  }

  isRemoved(seq: number): boolean {
    return (
      this.sql
        .exec(
          `SELECT 1 FROM removed_spans WHERE from_seq <= ? AND to_seq >= ? LIMIT 1`,
          seq,
          seq,
        )
        .toArray().length > 0
    );
  }

  rowToRecord(row: JournalRow): JournalRecord {
    const parse = (): unknown => {
      try {
        return JSON.parse(this.decodePayload(row.payload_json));
      } catch {
        return null;
      }
    };
    if (row.kind === "turn") {
      const detail = (parse() ?? {}) as {
        promptSeq?: number;
        wallClockMs?: number;
        safeguard?: unknown;
        stellaLimit?: unknown;
      };
      const safeguard =
        row.phase === "failed" ? parseSafeguardBlockInfo(detail.safeguard) : null;
      const stellaLimit =
        row.phase === "failed" && isStellaUsageLimitReason(detail.stellaLimit)
          ? detail.stellaLimit
          : null;
      return {
        seq: row.seq,
        kind: "turn",
        turnId: row.turn_id,
        createdAtMs: row.created_at,
        phase: (row.phase ?? "started") as TurnPhase,
        ...(row.lane ? { lane: row.lane } : {}),
        ...(row.source ? { source: row.source } : {}),
        ...(row.notice ? { notice: row.notice } : {}),
        ...(detail.promptSeq !== undefined
          ? { promptSeq: detail.promptSeq }
          : {}),
        ...(detail.wallClockMs !== undefined
          ? { wallClockMs: detail.wallClockMs }
          : {}),
        ...(safeguard ? { safeguard } : {}),
        ...(stellaLimit ? { stellaLimit } : {}),
      };
    }
    if (row.kind === "card") {
      return {
        seq: row.seq,
        kind: "card",
        turnId: row.turn_id,
        createdAtMs: row.created_at,
        card: (parse() ?? {
          type: "operation",
          operation: "unknown",
        }) as ConversationCard,
      };
    }
    return {
      seq: row.seq,
      kind: "message",
      turnId: row.turn_id,
      createdAtMs: row.created_at,
      role: (row.role ?? "assistant") as MessageRole,
      hidden: row.hidden === 1,
      ...(row.stream_id ? { streamId: row.stream_id } : {}),
      ...(row.client_msg_id ? { clientMsgId: row.client_msg_id } : {}),
      payload: readableMessage(parse()),
    };
  }

  private selectRows(where: string, ...bindings: unknown[]): JournalRow[] {
    return this.sql
      .exec<JournalRow>(
        `SELECT seq, kind, turn_id, writer, writer_key, created_at, bytes, role,
                hidden, model_skip, tool_call_id, open_calls, tokens, stream_id,
                client_msg_id, phase, lane, source, notice, payload_json, spill_key
           FROM journal ${where}`,
        ...bindings,
      )
      .toArray();
  }

  newest(limit = INITIAL_WINDOW_RECORDS): JournalRecord[] {
    const rows = this.selectRows(`ORDER BY seq DESC LIMIT ?`, limit);
    rows.reverse();
    return rows.map((row) => this.rowToRecord(row));
  }

  private agentActivity: {
    state: AgentActivityState;
    toolCalls: Map<string, AgentActivityToolCall>;
    throughSeq: number;
    epoch: number;
  } | null = null;

  private agentActivityStoredThrough = -1;

  /**
   * The running-agents list rides on every socket's ready frame. Folding it is a scan of the
   * journal, so a fresh instance (each wake after the object went idle) used to read, decrypt
   * and parse every resident row from seq 0 before it could answer a socket: hundreds of ms of
   * CPU on a long conversation, paid on every catch-up. The fold's state is small and bounded
   * (trimAgentActivity), so it is kept in storage and a wake folds only the rows after it.
   */
  private loadAgentActivityCheckpoint(epoch: number, headSeq: number): {
    state: AgentActivityState;
    toolCalls: Map<string, AgentActivityToolCall>;
    throughSeq: number;
    epoch: number;
  } | null {
    try {
      const kv = this.ctx.storage.kv;
      if (!kv) return null;
      const sealed = kv.get<string>(AGENT_ACTIVITY_CHECKPOINT_KEY);
      if (typeof sealed !== "string") return null;
      const crypto = this.ensureCrypto();
      const stored = JSON.parse(
        crypto ? crypto.decryptText(sealed) : sealed,
      ) as StoredAgentActivity | null;
      if (
        !stored ||
        stored.v !== AGENT_ACTIVITY_CHECKPOINT_VERSION ||
        stored.epoch !== epoch ||
        !Number.isSafeInteger(stored.throughSeq) ||
        stored.throughSeq > headSeq
      ) {
        return null;
      }
      this.agentActivityStoredThrough = stored.throughSeq;
      return {
        state: {
          entries: new Map(stored.entries.map((entry) => [entry.agentId, entry])),
          generations: new Map(stored.generations),
          settledGenerations: new Map(stored.settledGenerations),
          carded: new Set(stored.carded),
        },
        toolCalls: new Map(stored.toolCalls),
        throughSeq: stored.throughSeq,
        epoch: stored.epoch,
      };
    } catch (error) {
      this.log("info", "agent_activity_checkpoint_unreadable", {
        message: error instanceof Error ? error.message : String(error),
      });
      return null;
    }
  }

  private storeAgentActivityCheckpoint(cached: {
    state: AgentActivityState;
    toolCalls: Map<string, AgentActivityToolCall>;
    throughSeq: number;
    epoch: number;
  }): void {
    const kv = this.ctx.storage.kv;
    if (!kv) return;
    const stored: StoredAgentActivity = {
      v: AGENT_ACTIVITY_CHECKPOINT_VERSION,
      epoch: cached.epoch,
      throughSeq: cached.throughSeq,
      entries: [...cached.state.entries.values()],
      generations: [...cached.state.generations],
      settledGenerations: [...cached.state.settledGenerations],
      carded: [...cached.state.carded],
      toolCalls: [...cached.toolCalls],
    };
    try {
      // Agent titles come from the conversation, so the checkpoint is sealed like its payloads.
      const crypto = this.ensureCrypto();
      const text = JSON.stringify(stored);
      kv.put(AGENT_ACTIVITY_CHECKPOINT_KEY, crypto ? crypto.encryptText(text) : text);
      this.agentActivityStoredThrough = cached.throughSeq;
    } catch (error) {
      this.log("error", "agent_activity_checkpoint_write_failed", {
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }

  runningAgents(limit = READY_RUNNING_AGENTS_LIMIT): AgentActivityEntry[] {
    const meta = this.meta();
    const headSeq = meta.next_seq - 1;
    let cached = this.agentActivity;
    if (!cached || cached.epoch !== meta.epoch || cached.throughSeq > headSeq) {
      this.agentActivityStoredThrough = -1;
      cached = this.loadAgentActivityCheckpoint(meta.epoch, headSeq) ?? {
        state: emptyAgentActivityState(),
        toolCalls: new Map(),
        throughSeq: -1,
        epoch: meta.epoch,
      };
      this.agentActivity = cached;
    }
    const foldedFrom = cached.throughSeq;
    while (cached.throughSeq < headSeq) {
      const rows = this.selectRows(
        `WHERE seq > ? ORDER BY seq ASC LIMIT ?`,
        cached.throughSeq,
        AGENT_ACTIVITY_SCAN_ROWS,
      );
      if (!rows.length) break;
      this.foldAgentActivityRows(cached, rows, headSeq);
    }
    if (
      cached.throughSeq > foldedFrom &&
      cached.throughSeq - this.agentActivityStoredThrough >= AGENT_ACTIVITY_CHECKPOINT_ROWS
    ) {
      this.storeAgentActivityCheckpoint(cached);
    }
    return runningAgentEntries(cached.state, limit);
  }

  private foldAgentActivityRows(
    cached: {
      state: AgentActivityState;
      toolCalls: Map<string, AgentActivityToolCall>;
      throughSeq: number;
      epoch: number;
    },
    rows: JournalRow[],
    headSeq: number,
  ): void {
    const records: AgentActivityRecordInput[] = [];
    let folded = cached.throughSeq;
    for (const row of rows) {
      const record = this.rowToRecord(row);
      const payload =
        record.kind === "message" && isAgentActivityPayload(record.payload)
          ? record.payload
          : undefined;
      records.push({
        kind: record.kind,
        createdAtMs: record.createdAtMs,
        ...(record.kind === "message" ? { role: record.role } : {}),
        ...(record.kind === "message" ? { hidden: record.hidden } : {}),
        ...(payload ? { payload } : {}),
        ...(record.kind === "card" ? { card: record.card } : {}),
      });
      folded = Math.max(folded, row.seq);
    }
    foldAgentActivity(cached.state, records, { toolCalls: cached.toolCalls });
    cached.throughSeq = rows.length > 0 ? folded : Math.max(folded, headSeq);
    trimAgentActivity(cached.state, cached.toolCalls);
  }


  readResident(
    fromSeq: number,
    toSeq: number,
    maxRecords: number,
    maxBytes: number,
  ): { records: JournalRecord[]; complete: boolean } {
    const rows = this.selectRows(
      `WHERE seq >= ? AND seq <= ? ORDER BY seq ASC LIMIT ?`,
      fromSeq,
      toSeq,
      maxRecords + 1,
    );
    const records: JournalRecord[] = [];
    let bytes = 0;
    let complete = true;
    for (const row of rows) {
      if (records.length >= maxRecords || bytes > maxBytes) {
        complete = false;
        break;
      }
      bytes += row.bytes;
      records.push(this.rowToRecord(row));
    }
    if (complete && rows.length > maxRecords) complete = false;
    return { records, complete };
  }

  rowsForArchive(fromSeq: number, toSeq: number, limit: number): JournalRow[] {
    return this.selectRows(
      `WHERE seq >= ? AND seq <= ? ORDER BY seq ASC LIMIT ?`,
      fromSeq,
      toSeq,
      limit,
    );
  }

  upsertTurn(input: {
    turnId: string;
    sessionId: string;
    ownerId: string;
    lane?: string;
    source?: string;
    clientMsgId?: string;
    state: "queued" | "running" | "terminal";
    now: number;
  }): void {
    if (
      this.sql
        .exec<{
          turn_id: string;
        }>(`SELECT turn_id FROM retired_turns WHERE turn_id = ?`, input.turnId)
        .toArray().length > 0
    ) {
      throw new StaleJournalWriterError();
    }
    this.sql.exec(
      `INSERT INTO turns (turn_id, session_id, owner_id, lane, source, client_msg_id,
                          state, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(turn_id) DO UPDATE SET
         state = CASE WHEN turns.state = 'terminal' THEN 'terminal' ELSE excluded.state END,
         updated_at = excluded.updated_at`,
      input.turnId,
      input.sessionId,
      input.ownerId,
      input.lane ?? null,
      input.source ?? null,
      input.clientMsgId ?? null,
      input.state,
      input.now,
      input.now,
    );
  }

  setTurnContext(turnId: string, ctxStartSeq: number, ctxEndSeq: number): void {
    this.sql.exec(
      `UPDATE turns SET ctx_start_seq = ?, ctx_end_seq = ? WHERE turn_id = ?`,
      ctxStartSeq,
      ctxEndSeq,
      turnId,
    );
  }

  setTurnSpan(turnId: string, seq: number): void {
    this.sql.exec(
      `UPDATE turns SET first_seq = COALESCE(first_seq, ?), last_seq = ? WHERE turn_id = ?`,
      seq,
      seq,
      turnId,
    );
  }

  setTurnTerminal(turnId: string, kind: TurnPhase, now: number): void {
    this.sql.exec(
      `UPDATE turns SET state = 'terminal', terminal_kind = ?, updated_at = ? WHERE turn_id = ? AND (state <> 'terminal' OR terminal_kind IS NULL)`,
      kind,
      now,
      turnId,
    );
  }

  finishTurnSpan(turnId: string, firstSeq: number, lastSeq: number, kind: TurnPhase, now: number): void {
    this.sql.exec(
      `UPDATE turns
          SET first_seq = COALESCE(first_seq, ?),
              last_seq = ?,
              state = CASE WHEN state <> 'terminal' OR terminal_kind IS NULL THEN 'terminal' ELSE state END,
              terminal_kind = COALESCE(terminal_kind, ?),
              updated_at = CASE WHEN state <> 'terminal' OR terminal_kind IS NULL THEN ? ELSE updated_at END
        WHERE turn_id = ?`,
      firstSeq,
      lastSeq,
      kind,
      now,
      turnId,
    );
  }

  turnState(
    turnId: string,
  ): { state: string; terminal_kind: string | null } | null {
    const rows = this.sql
      .exec<{
        state: string;
        terminal_kind: string | null;
      }>(`SELECT state, terminal_kind FROM turns WHERE turn_id = ?`, turnId)
      .toArray();
    return rows[0] ?? null;
  }

  latestTerminalTurn(): {
    turn_id: string;
    ctx_start_seq: number | null;
    last_seq: number | null;
  } | null {
    const rows = this.sql
      .exec<{
        turn_id: string;
        ctx_start_seq: number | null;
        last_seq: number | null;
      }>(
        `SELECT turn_id, ctx_start_seq, last_seq FROM turns
          WHERE state = 'terminal' ORDER BY created_at DESC LIMIT 1`,
      )
      .toArray();
    return rows[0] ?? null;
  }

  isCutBoundary(seq: number): boolean {
    const rows = this.sql
      .exec<{
        role: string | null;
        kind: string;
      }>(
        `SELECT role, kind FROM journal WHERE seq > ? ORDER BY seq ASC LIMIT 1`,
        seq,
      )
      .toArray();
    const next = rows[0];
    return (
      next !== undefined && next.kind === "message" && next.role === "user"
    );
  }

  deleteTurnsBelow(seq: number): void {
    this.sql.exec(
      `DELETE FROM turns WHERE last_seq IS NOT NULL AND last_seq < ?`,
      seq,
    );
  }

  stageInbox(input: {
    writer: string;
    writerKey: string;
    kind: JournalRecord["kind"];
    turnId: string;
    role?: string;
    hidden?: boolean;
    payloadJson: string;
    now: number;
  }): void {
    if (
      this.sql
        .exec<{
          turn_id: string;
        }>(`SELECT turn_id FROM retired_turns WHERE turn_id = ?`, input.turnId)
        .toArray().length > 0
    ) {
      throw new StaleJournalWriterError();
    }
    this.sql.exec(
      `INSERT OR IGNORE INTO inbox (writer, writer_key, kind, turn_id, role, hidden,
                                    created_at, bytes, payload_json)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      input.writer,
      input.writerKey,
      input.kind,
      input.turnId,
      input.role ?? null,
      input.hidden ? 1 : 0,
      input.now,
      utf8Length(this.encodePayload(input.payloadJson)),
      this.encodePayload(input.payloadJson),
    );
  }

  inboxSize(): { rows: number; bytes: number } {
    const row = this.sql
      .exec<{
        rows: number;
        bytes: number | null;
      }>(`SELECT COUNT(*) AS rows, SUM(bytes) AS bytes FROM inbox`)
      .one();
    return { rows: row.rows, bytes: row.bytes ?? 0 };
  }

  takeInbox(limit: number): InboxRow[] {
    return this.sql
      .exec<InboxRow>(
        `SELECT id, writer, writer_key, kind, turn_id, role, hidden, created_at,
                bytes, payload_json
           FROM inbox ORDER BY id ASC LIMIT ?`,
        limit,
      )
      .toArray()
      .map((row) => ({
        ...row,
        payload_json: this.decodePayload(row.payload_json),
      }));
  }

  dropInbox(id: number): void {
    this.sql.exec(`DELETE FROM inbox WHERE id = ?`, id);
  }

  lastPreview(maxChars: number): { text: string; role: string } | null {
    const rows = this.sql
      .exec<{
        role: string | null;
        payload_json: string;
        spill_key: string | null;
      }>(
        `SELECT role, payload_json, spill_key FROM journal
          WHERE kind = 'message' AND hidden = 0 AND role IN ('user','assistant')
          ORDER BY seq DESC LIMIT 8`,
      )
      .toArray();
    for (const row of rows) {
      if (row.spill_key) continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(this.decodePayload(row.payload_json));
      } catch {
        continue;
      }
      const text = collapseWhitespace(extractMessageText(parsed));
      if (text) return { text: text.slice(0, maxChars), role: row.role ?? "" };
    }
    return null;
  }

  backgroundTurnsBetween(
    since: number,
    until: number,
    expected: readonly string[] = [],
    limit = 5_000,
  ): { background: number; posted: number; running: number } {
    const rows = this.sql
      .exec<{ kind: string; turn_id: string; client_msg_id: string | null; role: string | null; hidden: number; lane: string | null; payload_json: string; spill_key: string | null }>(
        `SELECT kind, turn_id, client_msg_id, role, hidden, lane, payload_json, spill_key FROM journal
          WHERE ((kind = 'message' AND role IN ('user', 'assistant')) OR (kind = 'turn' AND lane IS NOT NULL))
            AND created_at > ? AND created_at <= ?
          ORDER BY seq ASC LIMIT ?`,
        since,
        until,
        limit,
      )
      .toArray();
    const arrived = new Set<string>();
    const awaited = new Set(expected);
    if (expected.length > 0) {
      for (const row of this.sql
        .exec<{ turn_id: string; client_msg_id: string }>(
          `SELECT turn_id, client_msg_id FROM journal
            WHERE kind = 'message' AND role = 'user' AND client_msg_id IN (SELECT value FROM json_each(?))`,
          JSON.stringify(expected),
        )
        .toArray()) {
        awaited.delete(row.client_msg_id);
        arrived.add(row.turn_id);
      }
    }
    const inWindow = new Set(rows.map((row) => row.turn_id));
    const late = [...arrived].filter((turnId) => !inWindow.has(turnId));
    if (late.length > 0) {
      rows.push(
        ...this.sql
          .exec<{ kind: string; turn_id: string; client_msg_id: string | null; role: string | null; hidden: number; lane: string | null; payload_json: string; spill_key: string | null }>(
            `SELECT kind, turn_id, client_msg_id, role, hidden, lane, payload_json, spill_key FROM journal
              WHERE turn_id IN (SELECT value FROM json_each(?))
                AND ((kind = 'message' AND role IN ('user', 'assistant')) OR (kind = 'turn' AND lane IS NOT NULL))
              ORDER BY seq ASC LIMIT ?`,
            JSON.stringify(late),
            limit,
          )
          .toArray(),
      );
    }
    // A quiet morning brief found nothing. It isn't a report held for the user's return.
    const morning = new Set<string>();
    const turns = new Map<string, { woke: boolean; hiddenInput: boolean; userInput: boolean; posted: boolean }>();
    for (const row of rows) {
      let turn = turns.get(row.turn_id);
      if (!turn) turns.set(row.turn_id, (turn = { woke: false, hiddenInput: false, userInput: false, posted: false }));
      if (row.kind === "turn") {
        if (row.lane !== "chat") turn.woke = true;
        continue;
      }
      if (row.role === "user") {
        if (row.hidden && row.client_msg_id?.startsWith(`schedule:${MORNING_BRIEF_FIRE_PREFIX}`)) morning.add(row.turn_id);
        if (row.hidden) turn.hiddenInput = true;
        else turn.userInput = true;
        continue;
      }
      if (!row.hidden && !turn.posted && this.postsReply(row)) turn.posted = true;
    }
    let background = 0;
    let posted = 0;
    let running = 0;
    for (const [turnId, turn] of turns) {
      if (morning.has(turnId)) continue;
      if (!turn.woke && (!turn.hiddenInput || turn.userInput)) continue;
      background += 1;
      if (turn.posted || (inWindow.has(turnId) && this.postedAfter(turnId, until))) posted += 1;
      else if (!this.turnEnded(turnId)) running += 1;
    }
    return { background, posted, running: running + awaited.size };
  }

  private postsReply(row: { payload_json: string; spill_key: string | null }): boolean {
    if (row.spill_key) return true;
    try {
      return splitReplyRefs(extractMessageText(JSON.parse(this.decodePayload(row.payload_json)))).text.trim() !== "";
    } catch {
      return false;
    }
  }

  /** The kind of AI whose visible reply ended a turn a person's own message started. */
  answerEngineOfTurn(turnId: string): AnswerEngine | undefined {
    const asked = this.sql
      .exec(
        `SELECT 1 FROM journal WHERE turn_id = ? AND kind = 'message' AND role = 'user' AND hidden = 0 LIMIT 1`,
        turnId,
      )
      .toArray().length;
    if (!asked) return undefined;
    const replies = this.sql
      .exec<{ payload_json: string; spill_key: string | null }>(
        `SELECT payload_json, spill_key FROM journal
          WHERE turn_id = ? AND kind = 'message' AND role = 'assistant' AND hidden = 0
          ORDER BY seq DESC LIMIT 20`,
        turnId,
      )
      .toArray();
    if (!replies[0] || !this.postsReply(replies[0])) return undefined;
    // A spilled row keeps only its text here; an earlier step of the same turn still names the AI.
    for (const row of replies) {
      if (row.spill_key) continue;
      try {
        const engine = answerEngineOf(JSON.parse(this.decodePayload(row.payload_json)));
        if (engine) return engine;
      } catch {
        continue;
      }
    }
    return undefined;
  }

  private postedAfter(turnId: string, until: number): boolean {
    return this.sql
      .exec<{ payload_json: string; spill_key: string | null }>(
        `SELECT payload_json, spill_key FROM journal
          WHERE turn_id = ? AND kind = 'message' AND role = 'assistant' AND hidden = 0 AND created_at > ?
          ORDER BY seq ASC LIMIT 50`,
        turnId,
        until,
      )
      .toArray()
      .some((row) => this.postsReply(row));
  }

  private turnEnded(turnId: string): boolean {
    return (
      this.sql
        .exec<{ seq: number }>(
          `SELECT seq FROM journal WHERE turn_id = ? AND kind = 'turn' AND phase IN ('completed','failed','canceled','timeout') LIMIT 1`,
          turnId,
        )
        .toArray().length > 0
    );
  }

  hotStats(): { rows: number; bytes: number; tokens: number } {
    const row = this.sql
      .exec<{ rows: number; bytes: number; tokens: number }>(
        `SELECT hot_rows AS rows, hot_bytes AS bytes, hot_tokens AS tokens
           FROM meta WHERE id = 0`,
      )
      .toArray()[0];
    return row ?? { rows: 0, bytes: 0, tokens: 0 };
  }

  databaseSize(): number {
    return this.sql.databaseSize;
  }

  desiredCutSeq(targetRows: number, targetBytes: number): number | null {
    const total = this.hotStats();
    if (total.rows <= targetRows && total.bytes <= targetBytes) return null;
    const rows = this.sql
      .exec<{
        seq: number;
        bytes: number;
      }>(
        `SELECT seq, bytes FROM journal ORDER BY seq DESC LIMIT ?`,
        Math.max(targetRows, 1) + 1,
      )
      .toArray();
    let kept = 0;
    let keptBytes = 0;
    for (const row of rows) {
      if (kept >= targetRows) return row.seq;
      if (targetBytes > 0 && keptBytes + row.bytes > targetBytes && kept > 0) {
        return row.seq;
      }
      kept += 1;
      keptBytes += row.bytes;
    }
    return null;
  }

  seqBeforeContextTokens(keepTokens: number, maxRows: number): number | null {
    let kept = 0;
    let before = this.meta().next_seq;
    let read = 0;
    while (read < maxRows) {
      const page = this.sql
        .exec<{ seq: number; tokens: number; counted: number }>(
          `SELECT seq, tokens,
                  (kind = 'message' AND model_skip = 0) AS counted
             FROM journal WHERE seq < ? ORDER BY seq DESC LIMIT ?`,
          before,
          Math.min(CUT_SCAN_PAGE_ROWS, maxRows - read),
        )
        .toArray();
      if (page.length === 0) return null;
      for (const row of page) {
        if (kept >= keepTokens) return row.seq;
        if (row.counted) kept += row.tokens;
      }
      read += page.length;
      before = page[page.length - 1]!.seq;
    }
    return null;
  }

  terminalTurnBoundariesAtOrBelow(
    ceiling: number,
    limit: number,
  ): Array<{ last_seq: number }> {
    return this.sql
      .exec<{ last_seq: number }>(
        `SELECT last_seq FROM turns
          WHERE state = 'terminal' AND last_seq IS NOT NULL AND last_seq <= ?
          ORDER BY last_seq DESC LIMIT ?`,
        ceiling,
        limit,
      )
      .toArray();
  }

  pendingSegment(): SegmentRow | null {
    const rows = this.sql
      .exec<SegmentRow>(
        `SELECT first_seq, last_seq, rows, bytes, r2_key, state, created_at
           FROM segments WHERE state = 'uploading' ORDER BY first_seq ASC LIMIT 1`,
      )
      .toArray();
    return rows[0] ?? null;
  }

  insertSegment(row: SegmentRow): boolean {
    return this.sql.exec(
      `INSERT INTO segments (first_seq, last_seq, rows, bytes, r2_key, state, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(first_seq) DO UPDATE SET
         last_seq = excluded.last_seq, rows = excluded.rows, bytes = excluded.bytes,
         r2_key = excluded.r2_key
       WHERE segments.state <> 'uploading'
       RETURNING first_seq`,
      row.first_seq,
      row.last_seq,
      row.rows,
      row.bytes,
      row.r2_key,
      row.state,
      row.created_at,
    ).toArray().length > 0;
  }

  commitSegment(firstSeq: number, lastSeq: number, r2Key: string): boolean {
    // Ensure every message leaving hot SQLite for R2 archive is batch-indexed into
    // journal_fts / journal_vocab first, so archived history is always 100% searchable.
    this.catchUpSearchIndex(lastSeq);
    return this.ctx.storage.transactionSync(() => {
      const marked = this.sql.exec(
        `UPDATE segments SET state = 'committed'
          WHERE first_seq = ? AND last_seq = ? AND r2_key = ? AND state = 'uploading'
          RETURNING first_seq`,
        firstSeq,
        lastSeq,
        r2Key,
      ).toArray().length;
      if (marked === 0) return false;
      this.catchUpSearchIndex(lastSeq);
      const removed = this.sql
        .exec<{ rows: number; bytes: number | null; tokens: number | null }>(
          `SELECT COUNT(*) AS rows, SUM(bytes) AS bytes, SUM(tokens) AS tokens
             FROM journal WHERE seq >= ? AND seq <= ?`,
          firstSeq,
          lastSeq,
        )
        .one();
      this.sql.exec(
        `UPDATE meta SET hot_rows = MAX(0, hot_rows - ?),
                hot_bytes = MAX(0, hot_bytes - ?),
                hot_tokens = MAX(0, hot_tokens - ?)
          WHERE id = 0`,
        removed.rows,
        removed.bytes ?? 0,
        removed.tokens ?? 0,
      );
      this.sql.exec(
        `DELETE FROM journal WHERE seq >= ? AND seq <= ?`,
        firstSeq,
        lastSeq,
      );
      this.sql.exec(
        `UPDATE meta SET hot_min_seq = ? WHERE id = 0 AND hot_min_seq < ?`,
        lastSeq + 1,
        lastSeq + 1,
      );
      this.sql.exec(
        `DELETE FROM turns WHERE last_seq IS NOT NULL AND last_seq <= ?`,
        lastSeq,
      );
      return true;
    });
  }

  segmentsCovering(
    fromSeq: number,
    toSeq: number,
    limit: number,
  ): SegmentRow[] {
    return this.sql
      .exec<SegmentRow>(
        `SELECT first_seq, last_seq, rows, bytes, r2_key, state, created_at
           FROM segments
          WHERE state = 'committed' AND last_seq >= ? AND first_seq <= ?
          ORDER BY first_seq ASC LIMIT ?`,
        fromSeq,
        toSeq,
        limit,
      )
      .toArray();
  }

  allSegmentKeys(): string[] {
    return this.sql
      .exec<{ r2_key: string }>(`SELECT r2_key FROM segments`)
      .toArray()
      .map((row) => row.r2_key);
  }

  /** Message and card rows still in the hot table, in order. */
  hotMessageRows(): JournalRow[] {
    return this.selectRows(`WHERE kind IN ('message', 'card') ORDER BY seq`);
  }

  /** A stored row's message, decoded; a spilled one reads as its stub. */
  rowMessage(row: Pick<JournalRow, "payload_json">): unknown {
    try {
      return JSON.parse(this.decodePayload(row.payload_json));
    } catch {
      return null;
    }
  }

  /**
   * The row with its message emptied: hidden, out of the model's context, holding nothing of what it said. A card
   * becomes such an empty user message in a turn of its own. The writer key stays, so a late copy can't come back.
   */
  erasedRow(row: JournalRow): JournalRow {
    if (row.kind === "card") {
      const encoded = this.encodePayload(JSON.stringify({ role: "user", content: [], timestamp: row.created_at }));
      return {
        ...row,
        kind: "message",
        role: "user",
        turn_id: `erased:${row.seq}`,
        payload_json: encoded,
        bytes: utf8Length(encoded),
        tokens: 0,
        hidden: 1,
        model_skip: 1,
        open_calls: 0,
        spill_key: null,
        client_msg_id: null,
      };
    }
    const encoded = this.encodePayload(JSON.stringify(erasedMessage(row.role, row.created_at, row.tool_call_id)));
    return { ...row, payload_json: encoded, bytes: utf8Length(encoded), tokens: 0, hidden: 1, model_skip: 1, open_calls: 0, spill_key: null, client_msg_id: null };
  }

  /** Empties hot message and card rows (`erasedRow`), drops them from search and queues their spilled bodies for deletion. */
  eraseHotMessages(seqs: readonly number[], now: number): number {
    let erased = 0;
    for (const seq of seqs) {
      const row = this.selectRows(`WHERE seq = ? AND kind IN ('message', 'card')`, seq)[0];
      if (!row) continue;
      const next = this.erasedRow(row);
      this.sql.exec(
        `UPDATE journal SET kind = ?, role = ?, turn_id = ?, payload_json = ?, bytes = ?, tokens = 0, hidden = 1, model_skip = 1,
                open_calls = 0, spill_key = NULL, client_msg_id = NULL
          WHERE seq = ?`,
        next.kind,
        next.role,
        next.turn_id,
        next.payload_json,
        next.bytes,
        seq,
      );
      this.sql.exec(
        `UPDATE meta SET hot_bytes = MAX(0, hot_bytes + ?), hot_tokens = MAX(0, hot_tokens - ?) WHERE id = 0`,
        next.bytes - row.bytes,
        row.tokens,
      );
      if (row.spill_key) this.queueErasedSpill(row.spill_key, now);
      this.transcriptSearch.remove(seq);
      erased += 1;
    }
    return erased;
  }

  /** The row holding `message` instead, in the same place; a body stored on its own is no longer part of it, unless kept as its original. */
  changedRow(row: JournalRow, message: unknown, options: { keepOriginal?: boolean } = {}): JournalRow {
    const encoded = this.encodePayload(JSON.stringify(message));
    return { ...row, payload_json: encoded, bytes: utf8Length(encoded), tokens: estimateTokens(message as Parameters<typeof estimateTokens>[0]), spill_key: options.keepOriginal ? row.spill_key : null };
  }

  /** Puts `message` in a hot row's place, in search too. */
  changeHotMessage(row: JournalRow, message: unknown, now: number, options: { keepOriginal?: boolean } = {}): void {
    const next = this.changedRow(row, message, options);
    this.sql.exec(
      `UPDATE journal SET payload_json = ?, bytes = ?, tokens = ?, spill_key = ? WHERE seq = ?`,
      next.payload_json,
      next.bytes,
      next.tokens,
      next.spill_key,
      row.seq,
    );
    this.sql.exec(
      `UPDATE meta SET hot_bytes = MAX(0, hot_bytes + ?), hot_tokens = MAX(0, hot_tokens + ?) WHERE id = 0`,
      next.bytes - row.bytes,
      next.tokens - row.tokens,
    );
    if (row.spill_key && !next.spill_key) this.queueErasedSpill(row.spill_key, now);
    this.searchAgain(row, message);
  }

  /** Files a changed message in search as it now reads. */
  searchAgain(row: JournalRow, message: unknown): void {
    this.transcriptSearch.index({
      seq: row.seq,
      turnId: row.turn_id,
      role: row.role!,
      createdAt: row.created_at,
      hidden: row.hidden === 1,
      spillKey: null,
      payload: message,
    });
  }

  queueErasedSpill(key: string, now: number): void {
    this.sql.exec(`DELETE FROM spills WHERE r2_key = ?`, key);
    this.sql.exec(`INSERT OR IGNORE INTO purge_queue (r2_key, queued_at) VALUES (?, ?)`, key, now);
  }

  forgetSearchRow(seq: number): void {
    this.transcriptSearch.remove(seq);
  }

  committedSegments(): SegmentRow[] {
    return this.sql
      .exec<SegmentRow>(`SELECT * FROM segments WHERE state = 'committed' ORDER BY first_seq`)
      .toArray();
  }

  /** A new epoch for the same records: every client drops what it holds of this conversation and loads it again. */
  async renewEpoch(): Promise<number> {
    this.sql.exec(`UPDATE meta SET epoch = epoch + 1 WHERE id = 0`);
    const epoch = this.meta().epoch;
    await this.ctx.storage.put(EPOCH_WITNESS_KEY, epoch);
    this.agentActivity = null;
    this.ctx.storage.kv?.delete(AGENT_ACTIVITY_CHECKPOINT_KEY);
    return epoch;
  }
  recordSpill(key: string, bytes: number, now: number): void {
    if (!key) return;
    this.sql.exec(
      `INSERT INTO spills (r2_key, created_at, bytes) VALUES (?, ?, ?)
       ON CONFLICT(r2_key) DO UPDATE SET bytes = MAX(spills.bytes, excluded.bytes)`,
      key,
      now,
      Math.max(0, Math.trunc(bytes)),
    );
  }

  hasSpills(): boolean {
    return this.sql.exec(`SELECT 1 FROM spills LIMIT 1`).toArray().length > 0;
  }

  newestSpillAt(): number {
    return this.sql.exec<{ at: number | null }>(`SELECT MAX(created_at) AS at FROM spills`).one().at ?? 0;
  }

  oldestSpillAt(): number {
    return this.sql.exec<{ at: number | null }>(`SELECT MIN(created_at) AS at FROM spills`).one().at ?? 0;
  }

  newestRowAt(): number {
    return this.sql.exec<{ at: number }>(`SELECT created_at AS at FROM journal ORDER BY seq DESC LIMIT 1`).toArray()[0]?.at ?? 0;
  }

  /** The user messages here with a body stored on its own, one at a time: each may be a megabyte. */
  *spilledUserRows(): Generator<JournalRow> {
    let after = -1;
    for (;;) {
      const row = this.selectRows(`WHERE seq > ? AND kind = 'message' AND role = 'user' AND spill_key IS NOT NULL ORDER BY seq LIMIT 1`, after)[0];
      if (!row) return;
      yield row;
      after = row.seq;
    }
  }

  allSpillKeys(): string[] {
    return this.sql
      .exec<{ r2_key: string }>(`SELECT r2_key FROM spills`)
      .toArray()
      .map((row) => row.r2_key);
  }

  storedBytes(): number {
    const archived = this.sql
      .exec<{
        bytes: number | null;
      }>(`SELECT SUM(bytes) AS bytes FROM segments WHERE state = 'committed'`)
      .one().bytes;
    const spilled = this.sql
      .exec<{ bytes: number | null }>(`SELECT SUM(bytes) AS bytes FROM spills`)
      .one().bytes;
    return this.hotStats().bytes + (archived ?? 0) + (spilled ?? 0);
  }

  appendBudget(input: {
    now: number;
    bytes: number;
    windowMs: number;
    maxRequests: number;
    maxBytes: number;
    commit: boolean;
  }): { allowed: boolean; retryAfterMs: number } {
    return this.ctx.storage.transactionSync(() => {
      const rows = this.sql
        .exec<{
          started_at: number;
          requests: number;
          bytes: number;
        }>(`SELECT started_at, requests, bytes FROM append_window WHERE id = 0`)
        .toArray();
      const current = rows[0];
      const expired =
        current === undefined ||
        input.now - current.started_at >= input.windowMs;
      const startedAt = expired ? input.now : current!.started_at;
      const requests = (expired ? 0 : current!.requests) + 1;
      const bytes = (expired ? 0 : current!.bytes) + input.bytes;
      if (requests > input.maxRequests || bytes > input.maxBytes) {
        return {
          allowed: false,
          retryAfterMs: Math.max(1_000, startedAt + input.windowMs - input.now),
        };
      }
      if (input.commit) {
        this.sql.exec(
          `INSERT INTO append_window (id, started_at, requests, bytes)
           VALUES (0, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET
             started_at = excluded.started_at, requests = excluded.requests,
             bytes = excluded.bytes`,
          startedAt,
          requests,
          bytes,
        );
      }
      return { allowed: true, retryAfterMs: 0 };
    });
  }

  enqueuePurge(keys: string[], now: number): void {
    for (const key of keys) {
      this.sql.exec(
        `INSERT OR IGNORE INTO purge_queue (r2_key, queued_at) VALUES (?, ?)`,
        key,
        now,
      );
    }
  }

  purgeBatch(limit: number): string[] {
    return this.sql
      .exec<{ r2_key: string }>(
        `SELECT r2_key FROM purge_queue ORDER BY attempts ASC, queued_at ASC LIMIT ?`,
        limit,
      )
      .toArray()
      .map((row) => row.r2_key);
  }

  purgeDone(keys: string[]): void {
    for (const key of keys) {
      this.sql.exec(`DELETE FROM purge_queue WHERE r2_key = ?`, key);
      this.sql.exec(`DELETE FROM spills WHERE r2_key = ?`, key);
    }
  }

  purgeFailed(keys: string[]): void {
    for (const key of keys) {
      this.sql.exec(
        `UPDATE purge_queue SET attempts = attempts + 1 WHERE r2_key = ?`,
        key,
      );
    }
  }

  purgePending(): number {
    return this.sql
      .exec<{ count: number }>(`SELECT COUNT(*) AS count FROM purge_queue`)
      .one().count;
  }
}

export class ConversationDeletedError extends Error {
  constructor() {
    super("This conversation was deleted.");
    this.name = "ConversationDeletedError";
  }
}

export class StaleJournalWriterError extends Error {
  constructor() {
    super("This journal writer belongs to a retired conversation epoch.");
    this.name = "StaleJournalWriterError";
  }
}
