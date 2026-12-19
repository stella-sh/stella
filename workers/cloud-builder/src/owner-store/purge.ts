import { historyProgress } from "./history-purge.js";
import { eraseSession, type SessionEraseVerdict } from "./session-purge.js";
import { readOwnerState } from "./owner-state.js";
import { USAGE_LIMIT_AGENT_JOB, USAGE_LIMIT_CONVERSATION_JOB } from "./domains/agent-threads.js";
import { deleteConversationAgentEvents } from "./domains/agent-events.js";
import { deleteConversationHistory, dropForgottenSessions, eraseStagedTranscripts } from "./history-routes.js";
import { eraseDormant } from "./dormant-threads.js";
import { CLOUD_CHAT_HANDOFF_MODEL_PREFIX } from "../cloud-chat-admission.js";
import { purgeDispatchArchive } from "./archive-routes.js";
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
import { DEVICE_WAIT_JOB } from "./device-wait.js";
import { WITHDRAWN_KEY_FINGERPRINT } from "../owner-gate/schema.js";
import { log } from "../owner-gate/support.js";
import { orchestratorCliCompactThreadId, orchestratorCliThreadId } from "@stella/contracts/cloud-orchestrator-cli";

const PURGE_BATCH = 25;
const PURGE_JOB_MAX_ATTEMPTS = Number.POSITIVE_INFINITY;
/** Between slices of one purge. Above the owner alarm's 2 s hot-rearm limit, so a long purge is not taken for a
 * runaway loop; the conversation is already hidden, so nobody waits on it. */
const PURGE_STEP_MS = 5_000;
const HISTORY_PAGES_PER_PASS = 8;
const HISTORY_PASS_MS = 400;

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

/** purged: erased (or already empty). not_ours: another account owns that conversation now. pending: ask again. */
type OrchestratorPurge = "purged" | "not_ours" | "pending";

const purgeOrchestrator = async (
  env: Cloudflare.Env,
  ownerId: string,
  conversationId: string,
): Promise<OrchestratorPurge> => {
  try {
    const response = await env.ORCHESTRATOR_SESSIONS.getByName(conversationId).fetch(
      "https://orchestrator-session/purge",
      { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ownerId }) },
    );
    const verdict = (await response.json().catch(() => null)) as { purged?: unknown; error?: unknown } | null;
    if (response.status === 403 && verdict?.error === "owner_mismatch") {
      // The id was purged before and another account has since started a conversation under it. Nothing there is
      // this account's any more; only sessions recording this account as their owner are erased.
      log("error", "conversation_purge_not_ours", { conversationId });
      return "not_ours";
    }
    return response.ok && verdict?.purged === true ? "purged" : "pending";
  } catch {
    return "pending";
  }
};

/** Per conversation: how far its session erase got, so a later pass only asks what is left. */
const SESSION_ERASE_PREFIX = "conversationSessionErase:";
/** Sessions asked at once. Measured with 8,000 local sessions: 4 at a time and 128 per pass kept the account's
 * other requests under 160 ms; 8 and 256 let them reach 900 ms. */
const SESSION_ERASE_CONCURRENCY = 4;
/** Session erase requests one purge pass makes in total, across conversations; the pass then reports progress. */
export const SESSION_ERASE_CALLS_PER_PASS = 128;
/** Refusing sessions remembered for a retry; past this the cursor stops so the list stays bounded. */
const SESSION_ERASE_RETRY_MAX = 256;
/** When only refusing sessions (a live turn, pending sandbox work) are left, how soon to ask them again. */
const SESSION_ERASE_RETRY_MS = 30_000;

type SessionEraseProgress = { cursor: string | null; retry: string[]; retryAt?: number; fixedDone: boolean };
type SessionEraseBudget = { calls: number };

const readEraseProgress = (ctx: OwnerContext, conversationId: string): SessionEraseProgress =>
  ctx.storage.kv.get<SessionEraseProgress>(SESSION_ERASE_PREFIX + conversationId) ?? {
    cursor: null,
    retry: [],
    fixedDone: false,
  };

const forgetSessionEraseProgress = (ctx: OwnerContext, conversationId: string): void => {
  ctx.storage.kv.delete(SESSION_ERASE_PREFIX + conversationId);
  dropForgottenSessions(ctx, conversationId);
};

/** Asks these sessions to erase, at most SESSION_ERASE_CONCURRENCY at a time. */
const eraseSessions = async (
  ctx: OwnerContext,
  targets: ReadonlyArray<{ name: string; requireRecordedOwner: boolean }>,
): Promise<Map<string, SessionEraseVerdict>> => {
  const verdicts = new Map<string, SessionEraseVerdict>();
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < targets.length) {
      const target = targets[next++]!;
      verdicts.set(target.name, await eraseSession(ctx, target.name, target.requireRecordedOwner));
    }
  };
  await Promise.all(Array.from({ length: Math.min(SESSION_ERASE_CONCURRENCY, targets.length) }, worker));
  return verdicts;
};

/**
 * Where a bounded session erase takes its sessions from: fixed names asked first, then thread sessions in id order
 * after a cursor. requireRecordedOwner says whether a session must itself name this account as its owner.
 */
type SessionSource = {
  fixed: readonly string[];
  page: (cursor: string | null, limit: number) => ReadonlyArray<{ name: string; requireRecordedOwner: boolean }>;
  requireRecordedOwner: (name: string) => boolean;
};

/**
 * Erases a source's sessions within the shared budget, remembering progress in `progress` (the caller stores it;
 * `save` runs after every batch so an interrupted pass resumes there). A session that answered is not asked again;
 * a refusing one (live turn, pending sandbox work) is retried at most every SESSION_ERASE_RETRY_MS without
 * re-asking the rest. Done once every session answered erased or turned out to belong to another account.
 */
const eraseSessionSource = async (
  ctx: OwnerContext,
  source: SessionSource,
  progress: SessionEraseProgress,
  budget: SessionEraseBudget,
  save: () => void,
): Promise<{ done: boolean; progressed: boolean }> => {
  if (!ctx.env.BUILD_SESSIONS) return { done: true, progressed: false };
  let progressed = false;
  if (!progress.fixedDone && source.fixed.length === 0) progress.fixedDone = true;
  if (!progress.fixedDone && budget.calls >= source.fixed.length) {
    budget.calls -= source.fixed.length;
    const verdicts = await eraseSessions(
      ctx,
      source.fixed.map((name) => ({ name, requireRecordedOwner: source.requireRecordedOwner(name) })),
    );
    if (source.fixed.every((name) => verdicts.get(name) !== "pending")) {
      progress.fixedDone = true;
      progressed = true;
      save();
    }
  }
  while (budget.calls > 0) {
    const retry = (progress.retryAt ?? 0) <= ctx.now ? progress.retry.slice(0, budget.calls) : [];
    const room = budget.calls - retry.length;
    const page = room > 0 ? source.page(progress.cursor, room) : [];
    if (retry.length === 0 && page.length === 0) break;
    budget.calls -= retry.length + page.length;
    const verdicts = await eraseSessions(ctx, [
      ...retry.map((name) => ({ name, requireRecordedOwner: source.requireRecordedOwner(name) })),
      ...page,
    ]);
    const stillRefusing = retry.filter((name) => verdicts.get(name) === "pending");
    if (retry.length > 0) progress.retryAt = ctx.now + SESSION_ERASE_RETRY_MS;
    progress.retry = [...stillRefusing, ...progress.retry.slice(retry.length)];
    for (const target of page) {
      if (verdicts.get(target.name) === "pending") {
        if (progress.retry.length >= SESSION_ERASE_RETRY_MAX) break;
        if (progress.retry.length === 0) progress.retryAt = ctx.now + SESSION_ERASE_RETRY_MS;
        progress.retry.push(target.name);
      }
      progress.cursor = target.name;
    }
    progressed ||= stillRefusing.length < retry.length || page.length > 0;
    save();
    // Let the account's other requests in between batches.
    await scheduler.wait(0);
    if (page.length === 0) break;
  }
  const more = progress.retry.length > 0 || !progress.fixedDone || source.page(progress.cursor, 1).length > 0;
  return { done: !more, progressed };
};

/**
 * The conversation's agent and build sessions (one per agent thread, plus the cloud orchestrator's and its
 * compaction's), each erased whole: transcripts, the orchestrator's final texts, log and owner-event outboxes.
 * Progress lives in KV per conversation. A computer-run thread's id was chosen by a device, so its session (if any)
 * is erased only when the session itself records this account as its owner; in a contested conversation (another
 * account holds it now) every session must.
 */
const eraseThreadSessions = async (
  ctx: OwnerContext,
  conversationId: string,
  budget: SessionEraseBudget,
  contested = false,
): Promise<{ done: boolean; progressed: boolean }> => {
  if (!ctx.env.BUILD_SESSIONS) return { done: true, progressed: false };
  const progress = readEraseProgress(ctx, conversationId);
  const placementOf = (threadId: string): string =>
    ctx.db.one<{ placement: string }>("SELECT placement FROM agent_threads WHERE thread_id = ?", threadId)?.placement ??
    "cloud";
  const fixed = [orchestratorCliThreadId(conversationId), orchestratorCliCompactThreadId(conversationId)];
  return await eraseSessionSource(
    ctx,
    {
      fixed,
      page: (cursor, limit) =>
        ctx.db
          .all<{ thread_id: string; placement: string }>(
            `SELECT thread_id, placement FROM agent_threads
              WHERE conversation_id = ? AND (? IS NULL OR thread_id > ?) ORDER BY thread_id LIMIT ?`,
            conversationId,
            cursor,
            cursor,
            limit,
          )
          .map((row) => ({ name: row.thread_id, requireRecordedOwner: contested || row.placement === "computer" })),
      requireRecordedOwner: (name) => contested || (!fixed.includes(name) && placementOf(name) === "computer"),
    },
    progress,
    budget,
    () => ctx.storage.kv.put(SESSION_ERASE_PREFIX + conversationId, progress),
  );
};

/** Progress of erasing a fixed list of agent threads' sessions, kept by the caller (a job payload). */
export type ThreadSessionEraseProgress = SessionEraseProgress;
export const freshThreadSessionErase = (): ThreadSessionEraseProgress => ({ cursor: null, retry: [], fixedDone: true });

/**
 * Erases the sessions of these agent threads (any conversation), bounded like a conversation's: SESSION_ERASE_CALLS_PER_PASS
 * requests per call, refusals retried later. A thread whose row is gone or that ran on a computer is erased only when
 * its session records this account as its owner.
 */
export const eraseAgentThreadSessions = async (
  ctx: OwnerContext,
  threadIds: readonly string[],
  progress: ThreadSessionEraseProgress,
): Promise<{ done: boolean; progressed: boolean }> => {
  const sorted = [...new Set(threadIds)].sort();
  const placementOf = (threadId: string): string | null =>
    ctx.db.one<{ placement: string }>("SELECT placement FROM agent_threads WHERE thread_id = ?", threadId)?.placement ??
    null;
  const strict = (threadId: string): boolean => (placementOf(threadId) ?? "computer") === "computer";
  return await eraseSessionSource(
    ctx,
    {
      fixed: [],
      page: (cursor, limit) =>
        sorted
          .filter((id) => cursor === null || id > cursor)
          .slice(0, limit)
          .map((name) => ({ name, requireRecordedOwner: strict(name) })),
      requireRecordedOwner: strict,
    },
    progress,
    { calls: SESSION_ERASE_CALLS_PER_PASS },
    () => {},
  );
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
  eraseDormant(db, jobs, "conversation", conversationId);
  // Account-wide erasure drains history independently, including disputed rows.
  const running = eraseConversationDispatches(db, conversationId, turns.map(({ turn_id }) => turn_id));
  db.run("DELETE FROM agent_threads WHERE conversation_id = ?", conversationId);
  return running;
};

const runConversationPurge = async (ctx: OwnerContext, payload: unknown): Promise<void> => {
  const { conversationId } = payload as ConversationPurgeJob;
  if (typeof conversationId !== "string" || !conversationId) return;
  // A reset can finish while remote erasure is in flight. Never let an old
  // cleanup job remove rows belonging to a newly reused conversation ID.
  const { generation } = readOwnerState(ctx.db);
  const current = () => {
    const same = generation === readOwnerState(ctx.db).generation;
    if (same && ctx.db.one("SELECT 1 FROM conversations WHERE conversation_id=? AND deleted_at IS NOT NULL", conversationId)) return true;
    // An old job that yielded across a reset must not clear a newer purge.
    ctx.db.run("DELETE FROM history_purges WHERE conversation_id=? AND (? OR json_extract(position,'$.generation')=?)",
      conversationId, same ? 1 : 0, generation);
    return false;
  };
  if (!current()) return;
  if (!historyProgress(ctx.db, conversationId)) {
    const orchestrator = await purgeOrchestrator(ctx.env, ctx.ownerId, conversationId);
    if (!current()) return;
    if (orchestrator === "pending") throw new Error("The conversation's storage is not purged yet.");
    // A conversation another account now holds: only sessions that record this account as their owner are erased.
    const sessions = await eraseThreadSessions(
      ctx,
      conversationId,
      { calls: SESSION_ERASE_CALLS_PER_PASS },
      orchestrator === "not_ours",
    );
    if (!current()) return;
    if (!sessions.done) {
      // A bounded slice is done: carry on shortly. Only refusals left: ask them again a little later.
      scheduleConversationPurge(
        ctx.jobs, conversationId, Date.now() + (sessions.progressed ? PURGE_STEP_MS : SESSION_ERASE_RETRY_MS));
      return;
    }
  }
  const passEnds = Date.now() + HISTORY_PASS_MS;
  for (let page = 1; !(await deleteConversationHistory(ctx, conversationId, current)); page++) {
    if (!current()) return;
    if (page >= HISTORY_PAGES_PER_PASS || Date.now() >= passEnds) {
      scheduleConversationPurge(ctx.jobs, conversationId, Date.now() + PURGE_STEP_MS);
      return;
    }
    // Let the account's other requests in between pages.
    await scheduler.wait(20);
    if (!current()) return;
  }
  if (!current()) return;
  const staged = !!ctx.env.BACKUP_BUCKET && !(await eraseStagedTranscripts(ctx, { progressed: false }, conversationId));
  if (!current()) return;
  forgetSessionEraseProgress(ctx, conversationId);
  dropConversationHandoffModels(ctx, conversationId);
  const running = deleteThreadRows(ctx.db, ctx.jobs, conversationId);
  const pending = (await purgeDispatchArchive(ctx, conversationId)) || staged;
  if (!current()) return;
  deleteConversationViewStorage(ctx.db, conversationId);
  deleteConversationViewIndex(ctx.db, conversationId);
  deleteConversationActivity(ctx.db, conversationId);
  ctx.db.run(
    `UPDATE conversations SET title = '', last_preview = NULL, last_role = NULL, activity = NULL
      WHERE conversation_id = ? AND deleted_at IS NOT NULL`,
    conversationId,
  );
  // A dispatch still running (a computer's agent) keeps its row until it ends; check again then.
  if (pending) scheduleConversationPurge(ctx.jobs, conversationId, Date.now() + PURGE_STEP_MS);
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
  // One conversation at a time under one shared request budget, so a pass stays bounded however many agents the
  // account ran; a conversation not finished this pass carries on from where it stopped.
  const budget: SessionEraseBudget = { calls: SESSION_ERASE_CALLS_PER_PASS };
  let progressed = false;
  let unfinished = false;
  for (const { conversation_id: conversationId } of conversations) {
    if (budget.calls <= 0) {
      unfinished = true;
      break;
    }
    budget.calls -= 1;
    const orchestrator = await purgeOrchestrator(ctx.env, ctx.ownerId, conversationId);
    if (orchestrator === "pending") {
      unfinished = true;
      continue;
    }
    const sessions = await eraseThreadSessions(ctx, conversationId, budget, orchestrator === "not_ours");
    progressed ||= sessions.progressed;
    if (!sessions.done) {
      unfinished = true;
      continue;
    }
    ctx.jobs.cancel(`purge:${conversationId}`);
    forgetSessionEraseProgress(ctx, conversationId);
    dropConversationHandoffModels(ctx, conversationId);
    deleteThreadRows(ctx.db, ctx.jobs, conversationId);
    ctx.db.run("DELETE FROM conversations WHERE conversation_id = ?", conversationId);
    progressed = true;
  }
  if (conversations.length === PURGE_BATCH || unfinished) {
    return { pending: true, progressed };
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
    if (ended.length === 128) return { pending: true, progressed: true };
  }
  for (const kind of [
    "agentThreads.dispatch",
    "agentThreads.deviceMessage",
    DEVICE_WAIT_JOB,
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
