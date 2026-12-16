import {
  AGENT_LOG_APPEND_MAX_RECORDS,
  AGENT_LOG_LARGE_LIMIT,
  AGENT_LOG_HISTORY_MISSING_REASON,
  AGENT_LOG_MOVED_REASON,
  AGENT_LOG_OWNERSHIP_CONFLICT_REASON,
  agentLogPayloadWithin,
  agentLogWireBytes,
  type AgentLogCalls,
  type AgentLogRecordDraft,
} from "@stella/contracts/backend/agent-logs";
import type { RpcResponse } from "@stella/contracts/backend/protocol";
import { parseAuthoritativeAgentHistory } from "@stella/executor-cloud/agent-history";
import { stepKey, TRIMMED_TURN_NOTE } from "@stella/executor-cloud/cloud-activity-protocol";
import { ownerGateStub } from "../rpc-release.js";
import { sleepWithAbort } from "@stella/runtime/kernel/tools/effect-runtime.js";
import { appendThreadMessages, openThreadText, sealThreadText, type ThreadMessageInput } from "../thread-transcript.js";
import { AgentTurnError } from "./shared/errors.js";
import { log } from "./shared/keys.js";
import type { TurnRequest } from "./shared/types.js";

const IMPORT_TABLE = `CREATE TABLE IF NOT EXISTS agent_log_import (
  singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
  imported_seq INTEGER NOT NULL
)`;

const IMPORTED_TURN = "agent-log";
const IMPORTED_SUMMARY_TURN = "agent-log-summary";

const CLOUD_RECORD_PREFIX = "cloud:";

const APPEND_BATCH_BYTES = 768 * 1024;
const IMPORT_PAGES_PER_YIELD = 50;

type Bridge = { ctx: DurableObjectState; env: Cloudflare.Env };

type Internal = (name: string, args: unknown) => Promise<unknown>;

const internalOf = (env: Cloudflare.Env, turn: TurnRequest): Internal => async (name, args) => {
  const response = (await ownerGateStub(env.OWNER_GATES, turn.ownerId).ownerInternal({
    name,
    args,
    ownerGeneration: turn.ownerGeneration,
  })) as RpcResponse;
  if (!response.ok) {
    const error = new Error(response.error.message) as Error & { reason?: unknown; code?: unknown };
    error.reason = response.error.reason;
    error.code = response.error.code;
    throw error;
  }
  return response.value;
};

const importedSeq = (sql: SqlStorage): number | undefined => {
  sql.exec(IMPORT_TABLE);
  return sql.exec<{ imported_seq: number }>("SELECT imported_seq FROM agent_log_import WHERE singleton = 1").toArray()[0]
    ?.imported_seq;
};

const recordImported = (sql: SqlStorage, seq: number): void => {
  sql.exec(
    `INSERT INTO agent_log_import (singleton, imported_seq) VALUES (1, ?)
     ON CONFLICT (singleton) DO UPDATE SET imported_seq = MAX(imported_seq, excluded.imported_seq)`,
    seq,
  );
};

type Part = { type?: unknown; [key: string]: unknown };

const ZERO_USAGE = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

const STOP_REASONS = new Set(["stop", "length", "toolUse", "error", "aborted"]);

const textOf = (part: Part): string | undefined => (typeof part.text === "string" ? part.text : undefined);

const historyPayload = (role: "user" | "assistant" | "toolResult", payloadJson: string): string | undefined => {
  let message: Record<string, unknown>;
  try {
    message = JSON.parse(payloadJson) as Record<string, unknown>;
  } catch {
    return undefined;
  }
  if (!message || typeof message !== "object" || message.role !== role) return undefined;
  const timestamp = typeof message.timestamp === "number" && Number.isFinite(message.timestamp) ? message.timestamp : Date.now();
  const parts = (value: unknown): Part[] => (Array.isArray(value) ? (value as Part[]).filter((part) => part && typeof part === "object") : []);
  const plain = (part: Part): Part | undefined => {
    const text = textOf(part);
    return text === undefined ? undefined : { type: "text", text };
  };
  let repaired: Record<string, unknown>;
  if (role === "user") {
    const content =
      typeof message.content === "string"
        ? message.content
        : parts(message.content).flatMap((part) =>
            part.type === "image" && typeof part.data === "string" && typeof part.mimeType === "string"
              ? [{ type: "image", data: part.data, mimeType: part.mimeType }]
              : (plain(part) ?? []),
          );
    repaired = { role, content, timestamp };
  } else if (role === "toolResult") {
    repaired = {
      role,
      toolCallId: String(message.toolCallId ?? ""),
      toolName: String(message.toolName ?? "tool"),
      isError: message.isError === true,
      content: parts(message.content).flatMap((part) =>
        part.type === "image" && typeof part.data === "string" && typeof part.mimeType === "string"
          ? [{ type: "image", data: part.data, mimeType: part.mimeType }]
          : (plain(part) ?? []),
      ),
      timestamp,
    };
  } else {
    const content = parts(message.content).flatMap((part): Part[] => {
      if (part.type === "toolCall" && typeof part.id === "string" && typeof part.name === "string") {
        const args = part.arguments && typeof part.arguments === "object" && !Array.isArray(part.arguments) ? part.arguments : {};
        return [{ type: "toolCall", id: part.id, name: part.name, arguments: args }];
      }
      if (part.type === "thinking") {
        return typeof part.thinking === "string" && typeof part.thinkingSignature === "string" && part.thinkingSignature
          ? [
              {
                type: "thinking",
                thinking: part.thinking,
                thinkingSignature: part.thinkingSignature,
                ...(part.redacted === true ? { redacted: true } : {}),
              },
            ]
          : [];
      }
      return plain(part) ? [plain(part)!] : [];
    });
    const usage = message.usage as Record<string, unknown> | undefined;
    const complete =
      usage && typeof usage === "object" && usage.cost && typeof usage.cost === "object"
        ? { ...ZERO_USAGE, ...usage, cost: { ...ZERO_USAGE.cost, ...(usage.cost as object) } }
        : ZERO_USAGE;
    repaired = {
      role,
      content,
      api: typeof message.api === "string" ? message.api : "agent-log",
      provider: typeof message.provider === "string" ? message.provider : "agent-log",
      model: typeof message.model === "string" ? message.model : "agent-log",
      ...(typeof message.responseModel === "string" && message.responseModel ? { responseModel: message.responseModel } : {}),
      usage: complete,
      stopReason: typeof message.stopReason === "string" && STOP_REASONS.has(message.stopReason) ? message.stopReason : "stop",
      timestamp,
    };
  }
  const json = JSON.stringify(repaired);
  try {
    parseAuthoritativeAgentHistory([{ seq: 0, role, payloadJson: json, turnId: IMPORTED_TURN }]);
    return json;
  } catch {
    return undefined;
  }
};

const summaryRow = (summary: string): string =>
  JSON.stringify({
    role: "user",
    content: [{ type: "text", text: `[Summary of your conversation before this point]\n\n${summary}` }],
    timestamp: Date.now(),
  });

const IMPORT_RETRY_MAX_MS = 5_000;
const IMPORT_DEADLINE_MS = 2 * 60_000;
const IMPORT_PERMANENT_CODES = new Set(["BAD_REQUEST", "FORBIDDEN", "NOT_FOUND"]);

export class AgentLogImportIncompleteError extends AgentTurnError {
  constructor() {
    super("This agent's earlier conversation couldn't be loaded from Stella's cloud, so it didn't run without it. Try again shortly.");
    this.name = "AgentLogImportIncompleteError";
  }
}

const aborted = (signal?: AbortSignal) => () => (signal?.reason instanceof Error ? signal.reason : new Error("Agent log import aborted."));

export class AgentLogHistoryMissingError extends AgentTurnError {
  constructor() {
    super(
      "Part of this agent's earlier conversation is missing from Stella's cloud and no summary covers it, so it can't continue. Start a new agent for this work.",
    );
    this.name = "AgentLogHistoryMissingError";
  }
}

type AgentLogPage = AgentLogCalls["agentLogs.read"]["result"];

export const importAgentLogIntoThread = async (
  bridge: Bridge,
  turn: TurnRequest,
  signal?: AbortSignal,
): Promise<number> => {
  if (turn.kind !== "agent" || !turn.threadId || turn.agentRole === "orchestrator") return 0;
  const threadId = turn.threadId;
  const sql = bridge.ctx.storage.sql;
  const internal = internalOf(bridge.env, turn);
  const readPage = async (afterSeq: number) => (await internal("agentLogs.cloudRead", { threadId, afterSeq })) as AgentLogPage;
  const deadline = Date.now() + IMPORT_DEADLINE_MS;
  let after = importedSeq(sql) ?? -1;
  let imported = 0;
  let failures = 0;
  let pages = 0;
  const wait = async (reason: string, message: string) => {
    failures += 1;
    log("error", "agent_log_import_failed", { threadId, afterSeq: after, failures, reason, message });
    if (Date.now() >= deadline) throw new AgentLogImportIncompleteError();
    await sleepWithAbort(Math.min(IMPORT_RETRY_MAX_MS, 250 * 2 ** failures), signal, aborted(signal));
    after = importedSeq(sql) ?? -1;
  };
  for (;;) {
    signal?.throwIfAborted();
    let read: AgentLogPage;
    let summary: AgentLogPage["checkpoint"];
    try {
      read = await readPage(after);
      summary = after < 0 ? read.checkpoint : undefined;
    } catch (error) {
      if (signal?.aborted) throw error;
      const code = (error as { code?: unknown }).code;
      const reason = (error as { reason?: unknown }).reason;
      const message = error instanceof Error ? error.message : String(error);
      if (reason === AGENT_LOG_HISTORY_MISSING_REASON) {
        if (after < 0) throw new AgentLogHistoryMissingError();
        let head: AgentLogPage;
        try {
          head = await readPage(-1);
        } catch (headError) {
          if (signal?.aborted) throw headError;
          if ((headError as { reason?: unknown }).reason === AGENT_LOG_HISTORY_MISSING_REASON) throw new AgentLogHistoryMissingError();
          await wait("transient", headError instanceof Error ? headError.message : String(headError));
          continue;
        }
        if (!head.checkpoint || head.checkpoint.throughSeq <= after) throw new AgentLogHistoryMissingError();
        log("error", "agent_log_import_gap_summarized", { threadId, afterSeq: after, resumeAfter: head.checkpoint.throughSeq });
        read = head;
        summary = head.checkpoint;
      } else if (typeof code === "string" && IMPORT_PERMANENT_CODES.has(code)) {
        log("error", "agent_log_import_failed", { threadId, afterSeq: after, code, message });
        throw new AgentLogImportIncompleteError();
      } else {
        await wait("transient", message);
        continue;
      }
    }
    const messages: ThreadMessageInput[] = [];
    let through = after;
    let unsealed: number | undefined;
    if (summary) through = Math.max(through, summary.throughSeq);
    for (const record of read.records) {
      if (record.key.startsWith(CLOUD_RECORD_PREFIX) || record.role === "checkpoint") {
        through = Math.max(through, record.seq);
        continue;
      }
      if (record.revision !== undefined) {
        unsealed = record.seq;
        break;
      }
      through = Math.max(through, record.seq);
      const payloadJson = historyPayload(record.role, record.payloadJson);
      if (!payloadJson) continue;
      messages.push({ ordinal: record.seq, role: record.role, payloadJson });
    }
    bridge.ctx.storage.transactionSync(() => {
      if (summary) {
        appendThreadMessages(sql, {
          turnId: IMPORTED_SUMMARY_TURN,
          attemptGeneration: 1,
          messages: [{ ordinal: Math.max(0, summary.throughSeq), role: "user", payloadJson: summaryRow(summary.summary) }],
          now: Date.now(),
        });
      }
      if (messages.length > 0) {
        appendThreadMessages(sql, { turnId: IMPORTED_TURN, attemptGeneration: 1, messages, now: Date.now() });
      }
      if (through > after) recordImported(sql, through);
    });
    imported += messages.length;
    after = Math.max(after, through);
    if (unsealed !== undefined) {
      await wait("unsealed", `record ${unsealed} is still a provisional preview`);
      continue;
    }
    failures = 0;
    if (read.complete || read.records.length === 0) break;
    pages += 1;
    if (pages % IMPORT_PAGES_PER_YIELD === 0) {
      await sleepWithAbort(0, signal, aborted(signal));
    }
  }
  if (imported > 0) log("info", "agent_log_imported", { threadId, records: imported, throughSeq: after });
  return imported;
};
const isTrimmedTurnNote = (message: ThreadMessageInput): boolean => {
  if (message.role !== "user") return false;
  try {
    const content = (JSON.parse(message.payloadJson) as { content?: unknown }).content;
    const text = Array.isArray(content) && content.length === 1 ? (content[0] as { text?: unknown }).text : undefined;
    return typeof text === "string" && TRIMMED_TURN_NOTE.test(text);
  } catch {
    return false;
  }
};

const previewRevision = (payloadJson: string): number => {
  try {
    const content = (JSON.parse(payloadJson) as { content?: unknown }).content;
    return Array.isArray(content) ? content.length + 1 : 1;
  } catch {
    return 1;
  }
};

const mirrorsTo = (turn: TurnRequest): { threadId: string; conversationId: string } | undefined => {
  if (turn.kind !== "agent" || !turn.threadId || turn.agentRole === "orchestrator") return undefined;
  const conversationId = turn.conversationId ?? turn.originConversationId;
  return conversationId ? { threadId: turn.threadId, conversationId } : undefined;
};

const agentLogDrafts = (
  turn: TurnRequest,
  messages: readonly ThreadMessageInput[],
  preview: boolean,
): AgentLogRecordDraft[] => {
  const generation = turn.attemptGeneration ?? 1;
  const drafts: AgentLogRecordDraft[] = [];
  for (const message of messages) {
    if (message.role !== "user" && message.role !== "assistant" && message.role !== "toolResult") continue;
    if (isTrimmedTurnNote(message)) continue;
    drafts.push({
      key: `${CLOUD_RECORD_PREFIX}${turn.turnId}:${generation}:${stepKey(message)}`,
      role: message.role,
      payloadJson: agentLogPayloadWithin(message.payloadJson, message.role, AGENT_LOG_LARGE_LIMIT),
      ...(preview && message.role === "assistant" ? { revision: previewRevision(message.payloadJson) } : {}),
    });
  }
  return drafts;
};

const appendDrafts = async (
  internal: Internal,
  target: { threadId: string; conversationId: string },
  drafts: readonly AgentLogRecordDraft[],
  signal?: AbortSignal,
): Promise<number> => {
  let bytes = 0;
  let batch: AgentLogRecordDraft[] = [];
  let batchBytes = 0;
  const send = async () => {
    if (batch.length === 0) return;
    signal?.throwIfAborted();
    await internal("agentLogs.cloudAppend", { ...target, records: batch });
    bytes += batchBytes;
    batch = [];
    batchBytes = 0;
  };
  for (const draft of drafts) {
    const size = agentLogWireBytes(draft.payloadJson);
    if (batch.length >= AGENT_LOG_APPEND_MAX_RECORDS || (batch.length > 0 && batchBytes + size > APPEND_BATCH_BYTES)) await send();
    batch.push(draft);
    batchBytes += size;
  }
  await send();
  return bytes;
};

export const writeLiveStepsToAgentLog = async (
  bridge: Pick<Bridge, "env">,
  turn: TurnRequest,
  messages: readonly ThreadMessageInput[],
  signal?: AbortSignal,
): Promise<boolean> => {
  const target = mirrorsTo(turn);
  if (!target || messages.length === 0) return true;
  const drafts = agentLogDrafts(turn, messages, true);
  const started = Date.now();
  try {
    const bytes = await appendDrafts(internalOf(bridge.env, turn), target, drafts, signal);
    log("info", "agent_log_appended", { threadId: target.threadId, records: drafts.length, bytes, ms: Date.now() - started, live: true });
    return true;
  } catch (error) {
    const reason = (error as { reason?: unknown }).reason;
    if (reason === AGENT_LOG_MOVED_REASON) return true;
    if (signal?.aborted) return false;
    log("error", "agent_log_append_failed", {
      threadId: target.threadId,
      live: true,
      message: error instanceof Error ? error.message : String(error),
    });
    return false;
  }
};

const MIRROR_TABLE = `CREATE TABLE IF NOT EXISTS agent_log_mirror (
  record_key TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,
  owner_generation TEXT NOT NULL,
  thread_id TEXT NOT NULL,
  conversation_id TEXT NOT NULL,
  turn_id TEXT NOT NULL,
  attempt_generation INTEGER NOT NULL,
  role TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  due_at INTEGER NOT NULL
)`;

const MIRROR_RETRY_MAX_MS = 5 * 60_000;
const MIRROR_MAX_ATTEMPTS = 40;
const MIRROR_SETTLED_REASONS = new Set<unknown>([AGENT_LOG_MOVED_REASON, "owner_generation_stale"]);

type MirrorRow = {
  record_key: string;
  owner_id: string;
  owner_generation: string;
  thread_id: string;
  conversation_id: string;
  turn_id: string;
  attempt_generation: number;
  role: AgentLogRecordDraft["role"];
  payload_json: string;
  attempts: number;
};

const mirrorTableExists = (sql: SqlStorage): boolean =>
  sql.exec<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'agent_log_mirror'").toArray().length > 0;

export const enqueueAgentLogMirror = (
  sql: SqlStorage,
  turn: TurnRequest,
  messages: readonly ThreadMessageInput[],
  now: number,
): number => {
  const target = mirrorsTo(turn);
  if (!target || !turn.ownerGeneration) return 0;
  const drafts = agentLogDrafts(turn, messages, false);
  if (drafts.length === 0) return 0;
  sql.exec(MIRROR_TABLE);
  for (const draft of drafts) {
    sql.exec(
      `INSERT OR IGNORE INTO agent_log_mirror
         (record_key, owner_id, owner_generation, thread_id, conversation_id, turn_id, attempt_generation, role, payload_json, due_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      draft.key,
      turn.ownerId,
      turn.ownerGeneration,
      target.threadId,
      target.conversationId,
      turn.turnId,
      turn.attemptGeneration ?? 1,
      draft.role,
      sealThreadText(sql, draft.payloadJson),
      now,
    );
  }
  return drafts.length;
};

const settleMirrorRows = (sql: SqlStorage, keys: readonly string[]): void => {
  sql.exec("DELETE FROM agent_log_mirror WHERE record_key IN (SELECT value FROM json_each(?))", JSON.stringify(keys));
};

const deferMirrorRows = (sql: SqlStorage, keys: readonly string[], attempts: number, now: number): void => {
  sql.exec(
    "UPDATE agent_log_mirror SET attempts = attempts + 1, due_at = ? WHERE record_key IN (SELECT value FROM json_each(?))",
    now + Math.min(MIRROR_RETRY_MAX_MS, 2_000 * 2 ** Math.min(attempts, 16)),
    JSON.stringify(keys),
  );
};

const mirrorDrains = new WeakMap<object, Promise<number>>();

export const agentLogMirrorPending = (sql: SqlStorage): { count: number; dueAt?: number } => {
  if (!mirrorTableExists(sql)) return { count: 0 };
  const row = sql
    .exec<{ count: number; due_at: number | null }>("SELECT COUNT(*) AS count, MIN(due_at) AS due_at FROM agent_log_mirror")
    .one();
  return row.count > 0 && row.due_at !== null ? { count: row.count, dueAt: row.due_at } : { count: row.count };
};

const failureText = (error: unknown): string => (error instanceof Error ? error.message : String(error));

const owedOrUnknown = (sql: SqlStorage): number => {
  try {
    return agentLogMirrorPending(sql).count;
  } catch (error) {
    log("error", "agent_log_mirror_count_failed", { message: failureText(error) });
    return 1;
  }
};

const drainOnce = async (bridge: Bridge): Promise<number> => {
  const sql = bridge.ctx.storage.sql;
  if (!mirrorTableExists(sql)) return 0;
  for (;;) {
    const rows = sql
      .exec<MirrorRow>(
        `SELECT record_key, owner_id, owner_generation, thread_id, conversation_id, turn_id, attempt_generation, role, payload_json, attempts
           FROM agent_log_mirror ORDER BY rowid LIMIT ?`,
        AGENT_LOG_APPEND_MAX_RECORDS,
      )
      .toArray();
    const head = rows[0];
    if (!head) return 0;
    const batch: MirrorRow[] = [];
    const drafts: AgentLogRecordDraft[] = [];
    const unreadable: string[] = [];
    let bytes = 0;
    for (const row of rows) {
      if (
        row.owner_id !== head.owner_id ||
        row.owner_generation !== head.owner_generation ||
        row.thread_id !== head.thread_id ||
        row.conversation_id !== head.conversation_id
      ) {
        break;
      }
      let payloadJson: string;
      try {
        payloadJson = openThreadText(sql, row.payload_json);
      } catch (error) {
        unreadable.push(row.record_key);
        log("error", "agent_log_mirror_dropped", { threadId: row.thread_id, key: row.record_key, reason: "unreadable", message: failureText(error) });
        continue;
      }
      const size = agentLogWireBytes(payloadJson);
      if (batch.length > 0 && bytes + size > APPEND_BATCH_BYTES) break;
      batch.push(row);
      drafts.push({ key: row.record_key, role: row.role, payloadJson });
      bytes += size;
    }
    if (unreadable.length > 0) settleMirrorRows(sql, unreadable);
    if (batch.length === 0) continue;
    const keys = batch.map((row) => row.record_key);
    const attempts = Math.max(...batch.map((row) => row.attempts)) + 1;
    let settled = false;
    try {
      const internal = internalOf(bridge.env, { ownerId: head.owner_id, ownerGeneration: head.owner_generation } as TurnRequest);
      try {
        await internal("agentLogs.cloudAppend", { threadId: head.thread_id, conversationId: head.conversation_id, records: drafts });
      } catch (error) {
        const reason = (error as { reason?: unknown }).reason;
        const code = (error as { code?: unknown }).code;
        if (!MIRROR_SETTLED_REASONS.has(reason) && code !== "BAD_REQUEST") throw error;
        settleMirrorRows(sql, keys);
        settled = true;
        log("error", "agent_log_mirror_dropped", { threadId: head.thread_id, records: keys.length, attempts, reason, code, message: failureText(error) });
        continue;
      }
      settleMirrorRows(sql, keys);
      settled = true;
      log("info", "agent_log_appended", { threadId: head.thread_id, records: drafts.length, bytes, mirror: true });
    } catch (error) {
      if (settled) throw error;
      // A disputed conversation may need reconciliation. Keep the durable
      // mirror until that happens, or until a real handoff/reset fences it.
      // It isn't a bad record and must not consume the failed-delivery budget.
      if ((error as { reason?: unknown }).reason === AGENT_LOG_OWNERSHIP_CONFLICT_REASON) {
        sql.exec(
          "UPDATE agent_log_mirror SET due_at=? WHERE record_key IN (SELECT value FROM json_each(?))",
          Date.now() + MIRROR_RETRY_MAX_MS,
          JSON.stringify(keys),
        );
        log("error", "agent_log_mirror_disputed", { records: keys.length });
        return agentLogMirrorPending(sql).count;
      }
      if (attempts >= MIRROR_MAX_ATTEMPTS) {
        settleMirrorRows(sql, keys);
        log("error", "agent_log_mirror_dropped", { threadId: head.thread_id, records: keys.length, attempts, message: failureText(error) });
        continue;
      }
      deferMirrorRows(sql, keys, attempts, Date.now());
      log("error", "agent_log_mirror_deferred", { threadId: head.thread_id, records: keys.length, attempts, message: failureText(error) });
      return agentLogMirrorPending(sql).count;
    }
  }
};

export const drainAgentLogMirror = async (bridge: Bridge): Promise<number> => {
  const key = bridge.ctx as object;
  const previous = mirrorDrains.get(key);
  const next = (previous ?? Promise.resolve(0))
    .catch(() => 0)
    .then(() => drainOnce(bridge))
    .catch((error: unknown) => {
      log("error", "agent_log_mirror_drain_failed", { message: failureText(error) });
      return owedOrUnknown(bridge.ctx.storage.sql);
    });
  mirrorDrains.set(key, next);
  try {
    return await next;
  } finally {
    if (mirrorDrains.get(key) === next) mirrorDrains.delete(key);
  }
};