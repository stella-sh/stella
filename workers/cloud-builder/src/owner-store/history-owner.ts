import { AGENT_LOG_OWNERSHIP_CONFLICT_REASON, agentLogDeviceHolder } from "@stella/contracts/backend/agent-logs";
import { RpcError } from "./errors.js";
import type { OwnerContext, OwnerDb, OwnerDbReader } from "./registry.js";

type Home = { conversation_id: string };

// A ticket is a lease on I/O, never a directory entry. A session tag can be
// stale too. Start with the server's canonical row, then the holder/route.
export const historyHome = (db: OwnerDbReader, thread: string) => {
  const canonical = db.one<Home>("SELECT conversation_id FROM agent_threads WHERE thread_id=?", thread);
  const holder = db.one<Home & { holder: string }>("SELECT conversation_id,holder FROM agent_log_holders WHERE thread_id=?", thread);
  const route = db.one<Home>("SELECT conversation_id FROM history_routes WHERE thread_id=?", thread);
  const conversation = canonical?.conversation_id || holder?.conversation_id || route?.conversation_id;
  const disputed = !!((holder && holder.conversation_id !== conversation) ||
    (route?.conversation_id && route.conversation_id !== conversation));
  return { conversation, holder: holder?.holder, disputed };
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
): void => {
  const home = historyHome(ctx.db, thread);
  if (home.disputed || (home.conversation && home.conversation !== conversation) ||
      (!home.conversation && ctx.db.one("SELECT 1 FROM claude_sessions WHERE thread_id=? AND conversation_id<>? LIMIT 1", thread, conversation))) {
    return historyDisagreement(ctx, "This history belongs to another conversation.");
  }
  if (device && home.holder && home.holder !== agentLogDeviceHolder(device)) {
    historyDisagreement(ctx, "Another host owns this session.");
  }
};

// Retain a conflict marker even when the conversation purge later removes
// its canonical row. Neither a later copy nor a second purge can turn that
// ambiguity into proof. Only whole-account erasure may ignore it.
export const quarantineHistory = (db: OwnerDb, thread: string): void => {
  db.run("INSERT OR IGNORE INTO history_conflicts(thread_id) VALUES(?)", thread);
  console.warn("history_owner_conflict_retained");
};

export const ownsHistory = (db: OwnerDb, thread: string, conversation: string): boolean => {
  if (db.one("SELECT 1 FROM history_conflicts WHERE thread_id=?", thread)) return false;
  const home = historyHome(db, thread);
  if (home.disputed || home.conversation !== conversation ||
      db.one("SELECT 1 FROM claude_sessions WHERE thread_id=? AND conversation_id<>? LIMIT 1", thread, conversation) ||
      db.one("SELECT 1 FROM agent_log_records WHERE thread_id=? AND conversation_id<>? LIMIT 1", thread, conversation)) {
    quarantineHistory(db, thread);
    return false;
  }
  return true;
};