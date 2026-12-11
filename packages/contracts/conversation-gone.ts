export class ConversationGoneError extends Error {
  readonly conversationGone = true;
  constructor(
    message: string,
    readonly status: 404 | 410,
  ) {
    super(message);
    this.name = "ConversationGoneError";
  }
}

export const CONVERSATION_GONE_RECHECK_MS = 15 * 60_000;

export const conversationGoneStatus = (status: number): 404 | 410 | null =>
  status === 404 || status === 410 ? status : null;

export const isConversationGone = (error: unknown): boolean =>
  (error as { conversationGone?: unknown } | null)?.conversationGone === true;

export const CONVERSATION_GONE_REASONS: ReadonlySet<string> = new Set(["conversation_not_found", "conversation_deleted"]);