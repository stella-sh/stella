import { parseSessionKey, sessionOwnership } from "../claude-session-key.js";
import { AGENT_LOG_OWNERSHIP_CONFLICT_REASON, agentLogDeviceHolder } from "@stella/contracts/backend/agent-logs";
import { RpcError } from "./errors.js";
import type { OwnerContext, OwnerDb, OwnerDbReader } from "./registry.js";

type Home = { conversation_id: string };

// Ownership is settled before diagnostic counting. Only verification
// needs a stable directory; never stall unrelated moves on a child RPC.
export const scanningHistory = (db: OwnerDbReader) =>
  !!db.one("SELECT 1 FROM history_purges WHERE json_extract(position,'$.counting') IS NOT 1 LIMIT 1");

// A ticket is a lease on I/O, never a directory entry. A session tag can be
// stale too. Start with the server's canonical row, then the holder/route.
const historyHome = (db: OwnerDbReader, thread: string) => {
  const canonical = db.one<Home>("SELECT conversation_id FROM agent_threads WHERE thread_id=?", thread);
  const holder = db.one<Home & { holder: string }>("SELECT conversation_id,holder FROM agent_log_holders WHERE thread_id=?", thread);
  const route = db.one<Home>("SELECT conversation_id FROM history_routes WHERE thread_id=?", thread);
  const conversation = canonical?.conversation_id || holder?.conversation_id || route?.conversation_id;
  const disputed = !!((holder && holder.conversation_id !== conversation) ||
    (route?.conversation_id && route.conversation_id !== conversation));
  return { conversation, holder: holder?.holder, disputed };
};

// A matching session key is independent evidence even if the helper hasn't
// synced yet, or if the conversation's directory has already been purged.
// Compare the helper's *conversation*, not its current device: old sessions
// persist across moves. A disagreement with either directory wins.
const sessionHome = (db: OwnerDbReader, wireKey: string, tag: string) => {
  const key = parseSessionKey(wireKey);
  if (!key) return;
  const thread = key.helper && db.one<Home>("SELECT conversation_id FROM agent_threads WHERE thread_id=?", key.helper);
  const holder = key.helper && db.one<Home>("SELECT conversation_id FROM agent_log_holders WHERE thread_id=?", key.helper);
  const outcome = sessionOwnership(key, tag, thread && thread.conversation_id, holder && holder.conversation_id);
  return outcome === "mismatch" || outcome === "unreadable" ? undefined : key.conversation;
};

// The mover checks every tagged row as it streams; purge checks all remaining
// tags in resumable pages. A route published after that check retains the proof
// when the legacy rows are gone. Recheck the helper if it has since appeared.
export const sourceHome = (db: OwnerDbReader, thread: string) => {
  const home = historyHome(db, thread);
  const session = db.one<Home>("SELECT conversation_id FROM claude_sessions WHERE thread_id=? LIMIT 1", thread);
  const tag = session?.conversation_id ?? (!home.holder && thread.includes(":") ? home.conversation : undefined);
  if (tag === undefined) return home;
  const conversation = sessionHome(db, thread, tag);
  return {
    conversation: home.conversation || conversation,
    disputed: home.disputed || !conversation || (!!home.conversation && home.conversation !== conversation),
  };
};

// Pre-activation clients still deliver through the original hot tables. The
// deployed sandbox drops a repeatedly refused mirror, and desktops can park
// session uploads. Audit mismatches without changing delivery on that path.
// Once activated, even the rollback reader must honor the stricter contract.
export const historyDisagreement = (ctx: OwnerContext, message: string): void => {
  if (ctx.historyPrefix || ctx.db.one("SELECT 1 FROM history_enabled")) {
    throw new RpcError("CONFLICT", message, { reason: AGENT_LOG_OWNERSHIP_CONFLICT_REASON });
  }
  console.warn("history_owner_disagreement");
};

export const assertHistoryWrite = (
  ctx: OwnerContext,
  thread: string,
  conversation: string,
  device?: string,
  /** A second version of a session kept beside the first: nothing continues it, so another computer holding the thread doesn't matter. */
  superseded = false,
): void => {
  const home = historyHome(ctx.db, thread);
  if (home.disputed || (home.conversation && home.conversation !== conversation) ||
      (device !== undefined && (!sessionHome(ctx.db, thread, conversation) ||
        ctx.db.one("SELECT 1 FROM history_conflicts WHERE thread_id=?", thread))) ||
      (!home.conversation && ctx.db.one("SELECT 1 FROM claude_sessions WHERE thread_id=? AND conversation_id<>? LIMIT 1", thread, conversation))) {
    return historyDisagreement(ctx, "This history belongs to another conversation.");
  }
  if (device && !superseded && home.holder && home.holder !== agentLogDeviceHolder(device)) {
    historyDisagreement(ctx, "Another host owns this session.");
  }
};

// Retain a conflict marker even when the conversation purge later removes
// its canonical row. Neither a later copy nor a second purge can turn that
// ambiguity into proof. Only whole-account erasure may ignore it.
export const quarantineHistory = (db: OwnerDb, thread: string, conversation?: string): void => {
  const note = (id?: string | null) => {
    if (id) db.run("INSERT OR IGNORE INTO history_disputes(conversation_id,thread_id) VALUES(?,?)", id, thread);
  };
  note(conversation);
  if (db.one("SELECT 1 FROM history_conflicts WHERE thread_id=?", thread)) return;
  db.run("INSERT INTO history_conflicts(thread_id) VALUES(?)", thread);
  for (const table of ["agent_threads", "agent_log_holders", "history_routes", "claude_sessions"]) {
    const home = db.one<Home>(`SELECT conversation_id FROM ${table} WHERE thread_id=? LIMIT 1`, thread);
    note(home?.conversation_id);
    if (table === "claude_sessions" && home) note(parseSessionKey(thread)?.conversation);
  }
};

export const ownsHistory = (db: OwnerDb, thread: string, conversation: string): boolean => {
  if (db.one("SELECT 1 FROM history_conflicts WHERE thread_id=?", thread)) return false;
  const home = sourceHome(db, thread);
  if (home.disputed || home.conversation !== conversation ||
      db.one("SELECT 1 FROM claude_sessions WHERE thread_id=? AND conversation_id<>? LIMIT 1", thread, conversation) ||
      db.one("SELECT 1 FROM agent_log_records WHERE thread_id=? AND conversation_id<>? LIMIT 1", thread, conversation)) {
    quarantineHistory(db, thread, conversation);
    return false;
  }
  return true;
};