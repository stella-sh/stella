type Fields = Record<string, unknown>;

const ERASED = "erased";

/**
 * What stands in for a chat message that was erased (its row keeps its place in the history). It says nothing, and it
 * has every field readers of a message rely on: an assistant message without `usage` stopped the whole chat.
 */
export const erasedMessage = (role: string | null, timestamp: number, toolCallId?: string | null): Fields =>
  role === "toolResult"
    ? { role, toolCallId: toolCallId ?? ERASED, toolName: ERASED, content: [], isError: false, timestamp }
    : role === "assistant"
      ? {
          role,
          content: [],
          api: ERASED,
          provider: ERASED,
          model: ERASED,
          usage: {
            input: 0,
            output: 0,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: 0,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
          },
          stopReason: "stop",
          timestamp,
        }
      : { role: role ?? "user", content: [], timestamp };

/** Whether a stored message stands in for an erased one, also as the first erases wrote it (an assistant without `usage`). */
export const isErasedMessage = (message: unknown): boolean => {
  if (!message || typeof message !== "object") return false;
  const { role, content, usage, model, toolName } = message as Fields;
  if (!Array.isArray(content) || content.length > 0) return false;
  if (role === "assistant") return usage === undefined || model === ERASED;
  return role === "user" || (role === "toolResult" && toolName === ERASED);
};

/** A stored message as readers get it: an erased assistant message always with the fields the first erases left out. */
export const readableMessage = (message: unknown): unknown => {
  if (!isErasedMessage(message)) return message;
  const { role, usage, timestamp } = message as Fields;
  return role === "assistant" && usage === undefined ? erasedMessage(role, typeof timestamp === "number" ? timestamp : 0) : message;
};