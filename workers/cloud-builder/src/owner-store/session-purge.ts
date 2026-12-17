import { log } from "../owner-gate/support.js";
import type { OwnerContext } from "./registry.js";

export type SessionEraseVerdict = "erased" | "not_ours" | "pending";

/** An unowned session still needs the original, trusted thread row and
 * conversation checks. Never move that authority into a pack. */
export const canArchiveSession = async (ctx: OwnerContext, threadId: string): Promise<boolean> => {
  const sessions = ctx.env.BUILD_SESSIONS;
  if (!sessions) return true;
  const response = await sessions.getByName(threadId).fetch("https://build-session/can-archive-for-deletion", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ ownerId: ctx.ownerId }),
  });
  const result = (await response.json().catch(() => null)) as { safe?: unknown } | null;
  return response.ok && result?.safe === true;
};

export const eraseSession = async (
  ctx: OwnerContext,
  sessionName: string,
  requireRecordedOwner: boolean,
): Promise<SessionEraseVerdict> => {
  const sessions = ctx.env.BUILD_SESSIONS;
  if (!sessions) return "erased";
  try {
    const response = await sessions.getByName(sessionName).fetch("https://build-session/erase-for-deletion", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ownerId: ctx.ownerId, requireRecordedOwner }),
    });
    const verdict = (await response.json().catch(() => null)) as { erased?: unknown; reason?: unknown } | null;
    if (response.ok && verdict?.erased === true) return "erased";
    if (response.status === 403) {
      log("error", "thread_session_not_ours", { reason: String(verdict?.reason ?? "") });
      return "not_ours";
    }
    return "pending";
  } catch {
    return "pending";
  }
};
