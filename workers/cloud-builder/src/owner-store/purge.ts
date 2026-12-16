import { eraseBuildSession } from "./session-purge.js";
import { eraseDormant } from './dormant-threads.js';
import { USAGE_LIMIT_AGENT_JOB, USAGE_LIMIT_CONVERSATION_JOB } from "./domains/agent-threads.js";
import { deleteConversationAgentEvents } from "./domains/agent-events.js";
import { deleteConversationHistory } from "./history-routes.js";
import {
  AGENT_REPORT_JOB,
  deleteConversationAgentReports,
  TEAMMATE_WAITERS_JOB,
  TEAMMATE_WAITS_INDEX_JOB,
} from "./domains/agent-reports.js";
import { deleteConversationViewStorage } from "./domains/view-storage.js";
import { deleteConversationViewIndex } from "./domains/view-index.js";
import { deleteConversationActivity } from "./domains/activity.js";
import type { JobDef, OwnerContext, OwnerDb, OwnerJobs, PurgeDef } from "./registry.js";
import { TERMINAL_DISPATCH_STATES } from "@stella/contracts/turn-plane/placement";
import { WITHDRAWN_KEY_FINGERPRINT } from "../owner-gate/schema.js";
import { CLOUD_CHAT_HANDOFF_MODEL_PREFIX } from "../cloud-chat-admission.js";
import { purgeDispatchArchive } from "./archive-routes.js";
import { orchestratorCliCompactThreadId, orchestratorCliThreadId } from "@stella/contracts/cloud-orchestrator-cli";

const PURGE_BATCH = 25;
const PURGE_JOB_MAX_ATTEMPTS = Number.POSITIVE_INFINITY;

export const CONVERSATION_PURGE_JOB = "conversations.purge";

export type ConversationPurgeJob = { conversationId: string };

export const scheduleConversationPurge = (
  jobs: OwnerJobs,
  conversationId: string,
  now: number,
): void => {
  jobs.schedule(
    CONVERSATION_PURGE_JOB,
    now,
    { conversationId } satisfies ConversationPurgeJob,
    { id: `purge:${conversationId}` },
  );
};

const purgeOrchestrator = async (
  env: Cloudflare.Env,
  conversationId: string,
): Promise<boolean> => {
  try {
    const response = await env.ORCHESTRATOR_SESSIONS.getByName(conversationId).fetch(
      "https://orchestrator-session/purge",
      { method: "POST", headers: { "content-type": "application/json" }, body: "{}" },
    );
    if (!response.ok) return false;
    const verdict = (await response.json().catch(() => null)) as { purged?: unknown } | null;
    return verdict?.purged === true;
  } catch {
    return false;
  }
};

/**
 * The conversation's agent and build sessions (one per agent thread, plus the cloud orchestrator's and its
 * compaction's), each erased
 * whole: transcripts, the orchestrator's final texts, log and owner-event outboxes. True once every one answers
 * that it is empty; a session with a live turn or pending sandbox work refuses and is asked again on a later pass.
 */
const eraseThreadSessions = async (ctx: OwnerContext, conversationId: string): Promise<boolean> => {
  const sessions = ctx.env.BUILD_SESSIONS;
  if (!sessions) return true;
  const threads = new Set<string>([orchestratorCliThreadId(conversationId), orchestratorCliCompactThreadId(conversationId)]);
  for (const { thread_id } of ctx.db.all<{ thread_id: string }>(
    `SELECT thread_id FROM agent_threads WHERE conversation_id = ?
     UNION SELECT thread_id FROM agent_turns WHERE conversation_id = ? AND thread_id IS NOT NULL`,
    conversationId,
    conversationId,
  )) {
    threads.add(thread_id);
  }
  const erased = await Promise.all([...threads].map((id) => eraseBuildSession(ctx, id)));
  return erased.every(Boolean);
};

/** Drops the model handoff records of the conversation's ended dispatches, which go with their content. */
const dropConversationHandoffModels = (ctx: OwnerContext, conversationId: string): void => {
  if (!gateTables(ctx.db)) return;
  for (const [key] of ctx.storage.kv.list({ prefix: CLOUD_CHAT_HANDOFF_MODEL_PREFIX })) {
    const ended = ctx.db.one(
      `SELECT 1 AS found FROM dispatches WHERE dispatch_id = ? AND conversation_id = ? AND state IN (${TERMINAL_STATES})`,
      key.slice(CLOUD_CHAT_HANDOFF_MODEL_PREFIX.length),
      conversationId,
    );
    if (ended) ctx.storage.kv.delete(key);
  }
};

const TERMINAL_STATES = TERMINAL_DISPATCH_STATES.map((state) => `'${state}'`).join(", ");
const PURGE_DISPATCH_RECHECK_MS = 5 * 60_000;

const gateTables = (db: OwnerDb): boolean =>
  db.one("SELECT 1 AS found FROM sqlite_master WHERE type = 'table' AND name = 'dispatches'") !== null;

/**
 * The conversation's placement rows. Ended dispatches stay only as their idempotency key and cloud turn id, with no
 * payload, result or error text: a replayed send is answered as withdrawn instead of running again, and a late cloud
 * completion for one is dropped. Their offers and cloud completions go. Returns how many dispatches are still
 * running; those are scrubbed on a later pass once they end.
 */
export const eraseConversationDispatches = (
  db: OwnerDb,
  conversationId: string,
  turnIds: readonly string[],
): number => {
  if (!gateTables(db)) return 0;
  for (const turnId of turnIds) db.run("DELETE FROM cloud_dispatch_terminals WHERE turn_id = ?", turnId);
  db.run(
    `DELETE FROM cloud_dispatch_terminals WHERE turn_id IN (
       SELECT cloud_turn_id FROM dispatches WHERE conversation_id = ? AND cloud_turn_id IS NOT NULL
         AND state IN (${TERMINAL_STATES}))`,
    conversationId,
  );
  db.run(
    `DELETE FROM dispatch_offers WHERE dispatch_id IN (
       SELECT dispatch_id FROM dispatches WHERE conversation_id = ? AND state IN (${TERMINAL_STATES}))`,
    conversationId,
  );
  db.run(
    `UPDATE dispatches SET routing_fingerprint = ?, subject = 'cloud', required_capabilities = '[]', payload_hash = '',
       payload_json = NULL, payload_expires_at = NULL, result_json = NULL, error_message = NULL, error_code = NULL,
       cancel_reason = NULL, fallback_reason = NULL
     WHERE conversation_id = ? AND state IN (${TERMINAL_STATES})
       AND (routing_fingerprint <> ? OR payload_json IS NOT NULL OR result_json IS NOT NULL
         OR error_message IS NOT NULL OR cancel_reason IS NOT NULL OR fallback_reason IS NOT NULL)`,
    WITHDRAWN_KEY_FINGERPRINT,
    conversationId,
    WITHDRAWN_KEY_FINGERPRINT,
  );
  return (
    db.one<{ n: number }>(
      `SELECT COUNT(*) AS n FROM dispatches WHERE conversation_id = ? AND state NOT IN (${TERMINAL_STATES})`,
      conversationId,
    )?.n ?? 0
  );
};

const deleteThreadRows = (db: OwnerDb, jobs: OwnerJobs, conversationId: string): number => {
  db.run(
    `DELETE FROM agent_starter_inputs
      WHERE thread_id IN (SELECT thread_id FROM agent_threads WHERE conversation_id = ?)`,
    conversationId,
  );
  const turns = db.all<{ turn_id: string }>(
    `SELECT turn_id FROM agent_turns WHERE conversation_id = ?
       OR thread_id IN (SELECT thread_id FROM agent_threads WHERE conversation_id = ?)`,
    conversationId,
    conversationId,
  );
  for (const { turn_id } of turns) {
    jobs.cancel(`dispatch:${turn_id}`);
    db.run("DELETE FROM agent_turn_files WHERE turn_id = ?", turn_id);
    db.run("DELETE FROM agent_dispatch_prompts WHERE turn_id = ?", turn_id);
    db.run("DELETE FROM agent_turns WHERE turn_id = ?", turn_id);
  }
  db.run(
    `DELETE FROM agent_cancel_receipts
      WHERE thread_id IN (SELECT thread_id FROM agent_threads WHERE conversation_id = ?)`,
    conversationId,
  );
  db.run(
    `DELETE FROM agent_hosted_turns
      WHERE thread_id IN (SELECT thread_id FROM agent_threads WHERE conversation_id = ?)`,
    conversationId,
  );
  for (const { message_id } of db.all<{ message_id: string }>(
    `SELECT message_id FROM agent_device_messages
      WHERE thread_id IN (SELECT thread_id FROM agent_threads WHERE conversation_id = ?)`,
    conversationId,
  )) {
    jobs.cancel(`devmsg:${message_id}`);
    db.run("DELETE FROM agent_device_messages WHERE message_id = ?", message_id);
  }
  for (const { command_id } of db.all<{ command_id: string }>(
    `SELECT command_id FROM agent_commands
      WHERE thread_id IN (SELECT thread_id FROM agent_threads WHERE conversation_id = ?)`,
    conversationId,
  )) {
    jobs.cancel(`devmsg:${command_id}`);
    db.run("DELETE FROM agent_commands WHERE command_id = ?", command_id);
  }
  deleteConversationAgentReports(db, jobs, conversationId);
  deleteConversationAgentEvents(db, conversationId, jobs);
  eraseDormant(db,jobs,'conversation',conversationId);
  deleteConversationHistory(db, jobs, conversationId);
  const running = eraseConversationDispatches(db, conversationId, turns.map(({ turn_id }) => turn_id));
  db.run("DELETE FROM agent_threads WHERE conversation_id = ?", conversationId);
  return running;
};

const runConversationPurge = async (ctx: OwnerContext, payload: unknown): Promise<void> => {
  const { conversationId } = payload as ConversationPurgeJob;
  if (typeof conversationId !== "string" || !conversationId) return;
  if (!(await purgeOrchestrator(ctx.env, conversationId))) {
    throw new Error("The conversation's storage is not purged yet.");
  }
  if (!(await eraseThreadSessions(ctx, conversationId))) {
    throw new Error("The conversation's agent sessions are not erased yet.");
  }
  dropConversationHandoffModels(ctx, conversationId);
  const running = deleteThreadRows(ctx.db, ctx.jobs, conversationId);
  const pending = await purgeDispatchArchive(ctx, conversationId);
  deleteConversationViewStorage(ctx.db, conversationId);
  deleteConversationViewIndex(ctx.db, conversationId);
  deleteConversationActivity(ctx.db, conversationId);
  ctx.db.run(
    `UPDATE conversations SET title = '', last_preview = NULL, last_role = NULL, activity = NULL
      WHERE conversation_id = ? AND deleted_at IS NOT NULL`,
    conversationId,
  );
  // A dispatch still running (a computer's agent) keeps its row until it ends; check again then.
  if (pending) scheduleConversationPurge(ctx.jobs, conversationId, Date.now() + 2_000);
  else if (running > 0) scheduleConversationPurge(ctx.jobs, conversationId, ctx.now + PURGE_DISPATCH_RECHECK_MS);
};

export const conversationPurgeJob: JobDef = {
  maxAttempts: PURGE_JOB_MAX_ATTEMPTS,
  run: runConversationPurge,
};

export const purgeConversationData: PurgeDef = async (ctx, mode) => {
  const conversations = ctx.db.all<{ conversation_id: string }>(
    `SELECT conversation_id FROM conversations
     UNION SELECT conversation_id FROM agent_threads
     ORDER BY conversation_id LIMIT ?`,
    PURGE_BATCH,
  );
  const purged = await Promise.all(
    conversations.map(async ({ conversation_id }) => ({
      conversationId: conversation_id,
      purged:
        (await purgeOrchestrator(ctx.env, conversation_id)) && (await eraseThreadSessions(ctx, conversation_id)),
    })),
  );
  for (const { conversationId, purged: done } of purged) {
    if (!done) continue;
    ctx.jobs.cancel(`purge:${conversationId}`);
    dropConversationHandoffModels(ctx, conversationId);
    deleteThreadRows(ctx.db, ctx.jobs, conversationId);
    ctx.db.run("DELETE FROM conversations WHERE conversation_id = ?", conversationId);
  }
  if (conversations.length === PURGE_BATCH || purged.some((entry) => !entry.purged)) {
    return { pending: true };
  }
  // A send may have ended before its conversation was ever materialized.
  // Reset has no final wipe of all tables; scrub these orphans too. Keep
  // content-free withdrawn keys, not a second chance to execute the send.
  if (mode === "reset" && gateTables(ctx.db)) {
    const ended = ctx.db.all<{ dispatch_id: string }>(
      `SELECT dispatch_id FROM dispatches WHERE state IN (${TERMINAL_STATES})
         AND routing_fingerprint <> ? LIMIT 128`,
      WITHDRAWN_KEY_FINGERPRINT,
    );
    for (const { dispatch_id } of ended) {
      ctx.storage.kv.delete(CLOUD_CHAT_HANDOFF_MODEL_PREFIX + dispatch_id);
      ctx.db.run("DELETE FROM dispatch_offers WHERE dispatch_id = ?", dispatch_id);
      ctx.db.run(
        "DELETE FROM cloud_dispatch_terminals WHERE turn_id = (SELECT cloud_turn_id FROM dispatches WHERE dispatch_id = ?)",
        dispatch_id,
      );
      ctx.db.run(
        `UPDATE dispatches SET routing_fingerprint = ?, subject = 'cloud', required_capabilities = '[]', payload_hash = '',
           payload_json = NULL, payload_expires_at = NULL, result_json = NULL, error_message = NULL, error_code = NULL,
           cancel_reason = NULL, fallback_reason = NULL WHERE dispatch_id = ?`,
        WITHDRAWN_KEY_FINGERPRINT,
        dispatch_id,
      );
    }
    if (ended.length === 128) return { pending: true };
  }
  for (const kind of [
    "agentThreads.dispatch",
    "agentThreads.deviceMessage",
    USAGE_LIMIT_AGENT_JOB,
    USAGE_LIMIT_CONVERSATION_JOB,
    AGENT_REPORT_JOB,
    TEAMMATE_WAITERS_JOB,
    TEAMMATE_WAITS_INDEX_JOB,
    CONVERSATION_PURGE_JOB,
  ]) {
    for (const { id } of ctx.db.all<{ id: string }>(
      "SELECT id FROM owner_jobs WHERE kind = ?",
      kind,
    )) {
      ctx.jobs.cancel(id);
    }
  }
  for (const table of [
    "agent_turn_files",
    "agent_dispatch_prompts",
    "agent_turns",
    "agent_cancel_receipts",
    "agent_message_receipts",
    "agent_device_messages",
    "agent_commands",
    "agent_starter_inputs",
    "agent_report_outbox",
    "agent_teammate_waits",
    "usage_limit_backoff",
    "usage_limit_pauses",
    "claude_model_switches",
    "conversation_main",
  ]) {
    ctx.db.run(`DELETE FROM ${table}`);
  }
  return { pending: false };
};
