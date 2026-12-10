import { AGENT_LOG_SEGMENT_DELETE_JOB } from "./domains/agent-logs.js";
import type { OwnerContext } from "./registry.js";

/**
 * Removes every trace of the agent threads whose ids start with `threadPrefix` from this owner: first the records they
 * left in each conversation's history (`/erase-agent-threads` on the conversation, which also clears its cloud pi store
 * and has every client load the conversation again), then their own rows: thread, turns, commands, reports, events,
 * logs (with their archived segments) and synced Claude Code sessions (with their chunks). Each step can run again; a
 * conversation that can't be cleaned yet (a turn is running there) throws, and the caller retries the whole purge.
 */
export const purgeAgentThreadTraces = async (ctx: OwnerContext, threadPrefix: string): Promise<{ threads: number; conversations: number }> => {
  const named = `substr(thread_id, 1, ${threadPrefix.length}) = ?`;
  const rows = ctx.db.all<{ thread_id: string; conversation_id: string | null }>(
    `SELECT thread_id, conversation_id FROM agent_threads WHERE ${named}
     UNION SELECT thread_id, conversation_id FROM agent_log_holders WHERE ${named}
     UNION SELECT thread_id, conversation_id FROM agent_report_outbox WHERE ${named}
     UNION SELECT thread_id, conversation_id FROM agent_events WHERE ${named}
     UNION SELECT thread_id, conversation_id FROM claude_sessions WHERE ${named}`,
    threadPrefix,
    threadPrefix,
    threadPrefix,
    threadPrefix,
    threadPrefix,
  );
  const threads = [...new Set(rows.map((row) => row.thread_id))].filter((id) => id.length > threadPrefix.length);
  const conversations = [...new Set(rows.map((row) => row.conversation_id).filter((id): id is string => Boolean(id)))];
  for (const conversationId of conversations) {
    const response = await ctx.env.ORCHESTRATOR_SESSIONS.getByName(conversationId).fetch(
      "https://orchestrator-session/erase-agent-threads",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ ownerId: ctx.ownerId, threadPrefix }),
      },
    );
    const verdict = (await response.json().catch(() => null)) as { done?: unknown } | null;
    if (!response.ok || verdict?.done !== true) {
      throw new Error(`Conversation ${conversationId} still holds those agents' history.`);
    }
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
    ctx.db.run("DELETE FROM agent_events WHERE thread_id = ?", threadId);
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
    ctx.db.run("DELETE FROM agent_threads WHERE thread_id = ?", threadId);
  }
  return { threads: threads.length, conversations: conversations.length };
};