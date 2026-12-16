import type { OwnerContext } from "./registry.js";

/** Keep the address until the session acknowledges that its transcript,
 * results and queued messages have really gone. A live turn refuses. */
export const eraseBuildSession = async (ctx: OwnerContext, threadId: string): Promise<boolean> => {
  const sessions = ctx.env.BUILD_SESSIONS;
  if (!sessions) return true;
  try {
    const response = await sessions.getByName(threadId).fetch("https://build-session/erase-for-deletion", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ownerId: ctx.ownerId }),
    });
    const verdict = (await response.json().catch(() => null)) as { erased?: unknown } | null;
    return response.ok && verdict?.erased === true;
  } catch {
    return false;
  }
};
