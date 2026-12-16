import { AGENT_LOG_SEGMENT_DELETE_JOB } from "./domains/agent-logs.js";
import { eraseDormant } from './dormant-threads.js';
import { eraseEvents } from './event-archive.js';
import { deleteThreadHistory } from "./history-routes.js";
import { eraseAgentThreadSessions, freshThreadSessionErase, type ThreadSessionEraseProgress } from "./purge.js";
import type { OwnerContext } from "./registry.js";

/** The agent threads under `threadPrefix` that left anything with this owner. */
export const agentThreadsWithPrefix = (ctx: OwnerContext, threadPrefix: string): string[] => {
  const named = `substr(thread_id, 1, ${threadPrefix.length}) = ?`;
  const rows = ctx.db.all<{ thread_id: string }>(
    `SELECT thread_id FROM agent_threads WHERE ${named}
     UNION SELECT thread_id FROM history_routes WHERE ${named}
     UNION SELECT thread_id FROM agent_log_holders WHERE ${named}
     UNION SELECT thread_id FROM agent_report_outbox WHERE ${named}
     UNION SELECT thread_id FROM agent_events WHERE ${named}
     UNION SELECT thread_id FROM claude_sessions WHERE ${named}`,
    threadPrefix,
    threadPrefix,
    threadPrefix,
    threadPrefix,
    threadPrefix,
    threadPrefix,
  );
  return rows.map((row) => row.thread_id).filter((id) => id.length > threadPrefix.length);
};

/** Requests to conversations one purge run makes before it stops and lets its job continue. */
const ERASE_REQUESTS_PER_RUN = 12;

/**
 * Removes every trace of the agent threads `threadIds` (all under `threadPrefix`) from this owner: first the records
 * they left in each conversation's history (`/erase-agent-threads` on the conversation, which also clears its cloud pi
 * store and has every client load the conversation again), then their own rows: thread, turns, commands, reports,
 * events, logs (with their archived segments) and synced Claude Code sessions (with their chunks). Each thread's
 * agent session (transcript, final texts, outboxes) is erased before its row goes, through the same bounded erase a
 * deleted conversation uses; its progress comes back as `sessionErase` for the next run. A conversation's
 * history is cleaned a few segments per request and keeps its progress, so a run that stops after
 * `ERASE_REQUESTS_PER_RUN` requests answers `done: false` and the next run goes on from there. Each step can run
 * again; a conversation that can't be cleaned yet (a turn is running there) throws, and the caller retries later.
 */
export const purgeAgentThreadTraces = async (
  ctx: OwnerContext,
  threadPrefix: string,
  threadIds: readonly string[],
  cleanedConversations: readonly string[] = [],
  sessionErase: ThreadSessionEraseProgress = freshThreadSessionErase(),
): Promise<{
  done: boolean;
  progressed: boolean;
  cleanedConversations: string[];
  sessionErase: ThreadSessionEraseProgress;
  threads: number;
  conversations: number;
}> => {
  const threads = [...new Set(threadIds)].filter(
    (id) => id.startsWith(threadPrefix) && id.length > threadPrefix.length,
  );
  if (threads.length === 0) {
    return { done: true, progressed: false, cleanedConversations: [], sessionErase, threads: 0, conversations: 0 };
  }
  const conversationIds = new Set<string>();
  const named = "thread_id IN (SELECT value FROM json_each(?))";
  const list = JSON.stringify(threads);
  for (const row of ctx.db.all<{ conversation_id: string | null }>(
    `SELECT conversation_id FROM agent_threads WHERE ${named}
     UNION SELECT conversation_id FROM history_routes WHERE ${named}
     UNION SELECT conversation_id FROM agent_log_holders WHERE ${named}
     UNION SELECT conversation_id FROM agent_report_outbox WHERE ${named}
     UNION SELECT conversation_id FROM agent_events WHERE ${named}
     UNION SELECT conversation_id FROM claude_sessions WHERE ${named}`,
    list,
    list,
    list,
    list,
    list,
    list,
  )) {
    if (row.conversation_id) conversationIds.add(row.conversation_id);
  }
  const conversations = [...conversationIds].sort();
  const cleaned = new Set(cleanedConversations);
  let requests = 0;
  for (const conversationId of conversations) {
    if (cleaned.has(conversationId)) continue;
    for (;;) {
      if (requests >= ERASE_REQUESTS_PER_RUN) {
        return {
          done: false,
          progressed: true,
          cleanedConversations: [...cleaned],
          sessionErase,
          threads: threads.length,
          conversations: conversations.length,
        };
      }
      requests += 1;
      const response = await ctx.env.ORCHESTRATOR_SESSIONS.getByName(conversationId).fetch(
        "https://orchestrator-session/erase-agent-threads",
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ ownerId: ctx.ownerId, threadPrefix, threadIds: threads }),
        },
      );
      const verdict = (await response.json().catch(() => null)) as { done?: unknown } | null;
      if (!response.ok || (verdict?.done !== true && verdict?.done !== false)) {
        throw new Error(`Conversation ${conversationId} still holds those agents' history.`);
      }
      if (verdict.done === true) break;
    }
    cleaned.add(conversationId);
  }
  // The threads' own sessions go before their rows: once a row is gone nothing names the session any more.
  const sessions = await eraseAgentThreadSessions(ctx, threads, sessionErase);
  if (!sessions.done) {
    return {
      done: false,
      progressed: sessions.progressed || requests > 0,
      cleanedConversations: [...cleaned],
      sessionErase,
      threads: threads.length,
      conversations: conversations.length,
    };
  }
  const bucket = ctx.env.CONVERSATION_ARCHIVE;
  for (const threadId of threads) {
    for (const { turn_id } of ctx.db.all<{ turn_id: string }>("SELECT turn_id FROM agent_turns WHERE thread_id = ?", threadId)) {
      ctx.jobs.cancel(`dispatch:${turn_id}`);
      ctx.db.run("DELETE FROM agent_turn_files WHERE turn_id = ?", turn_id);
      ctx.db.run("DELETE FROM agent_dispatch_prompts WHERE turn_id = ?", turn_id);
      ctx.db.run("DELETE FROM agent_turns WHERE turn_id = ?", turn_id);
    }
    for (const { message_id } of ctx.db.all<{ message_id: string }>(
      "SELECT message_id FROM agent_device_messages WHERE thread_id = ?",
      threadId,
    )) {
      ctx.jobs.cancel(`devmsg:${message_id}`);
      ctx.db.run("DELETE FROM agent_device_messages WHERE message_id = ?", message_id);
    }
    for (const { command_id } of ctx.db.all<{ command_id: string }>(
      "SELECT command_id FROM agent_commands WHERE thread_id = ?",
      threadId,
    )) {
      ctx.jobs.cancel(`devmsg:${command_id}`);
      ctx.db.run("DELETE FROM agent_commands WHERE command_id = ?", command_id);
    }
    for (const { report_id } of ctx.db.all<{ report_id: string }>(
      "SELECT report_id FROM agent_report_outbox WHERE thread_id = ?",
      threadId,
    )) {
      ctx.jobs.cancel(`agent-report:${report_id}`);
      ctx.db.run("DELETE FROM agent_report_outbox WHERE report_id = ?", report_id);
    }
    ctx.db.run("DELETE FROM agent_teammate_waits WHERE waiter_thread_id = ? OR teammate_thread_id = ?", threadId, threadId);
    ctx.db.run("DELETE FROM agent_cancel_receipts WHERE thread_id = ?", threadId);
    ctx.db.run("DELETE FROM agent_hosted_turns WHERE thread_id = ?", threadId);
    ctx.db.run("DELETE FROM usage_limit_pauses WHERE thread_id = ?", threadId);
    eraseDormant(ctx.db, ctx.jobs, 'thread', threadId);
    eraseEvents(ctx.db, ctx.jobs, 'thread', threadId);
    ctx.db.run("DELETE FROM agent_events WHERE thread_id = ?", threadId);
    if (ctx.db.one("SELECT 1 FROM history_enabled")) deleteThreadHistory(ctx.db, ctx.jobs, threadId);
    else {
      const segments = ctx.db
        .all<{ segment: string }>(
          "SELECT DISTINCT segment FROM agent_log_records WHERE thread_id = ? AND segment IS NOT NULL",
          threadId,
        )
        .map((row) => row.segment);
      if (segments.length > 0) ctx.jobs.schedule(AGENT_LOG_SEGMENT_DELETE_JOB, 0, { keys: segments });
      ctx.db.run("DELETE FROM agent_log_records WHERE thread_id = ?", threadId);
      ctx.db.run("DELETE FROM agent_log_holders WHERE thread_id = ?", threadId);
      const chunks = ctx.db
        .all<{ object_key: string }>("SELECT object_key FROM claude_session_chunks WHERE thread_id = ?", threadId)
        .map((row) => row.object_key);
      if (chunks.length > 0) {
        if (!bucket) throw new Error("Session sync storage isn't available.");
        for (let index = 0; index < chunks.length; index += 500) await bucket.delete(chunks.slice(index, index + 500));
      }
      ctx.db.run("DELETE FROM claude_session_chunks WHERE thread_id = ?", threadId);
      ctx.db.run("DELETE FROM claude_session_files WHERE thread_id = ?", threadId);
      ctx.db.run("DELETE FROM claude_session_supersessions WHERE thread_id = ?", threadId);
      ctx.db.run("DELETE FROM claude_sessions WHERE thread_id = ?", threadId);
    }
    ctx.db.run("DELETE FROM agent_threads WHERE thread_id = ?", threadId);
  }
  return {
    done: true,
    progressed: true,
    cleanedConversations: [...cleaned],
    sessionErase,
    threads: threads.length,
    conversations: conversations.length,
  };
};