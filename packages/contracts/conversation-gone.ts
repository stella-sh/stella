/**
 * The server's definitive answer that a conversation isn't there for the account asking: 404 (it never was, or it
 * belongs to another account) or 410 (deleted). Asking again gets the same answer, so whoever gets it stops asking
 * for this conversation instead of retrying; only another sign-in can change it.
 */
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

/** How long a conversation the server said isn't there is left alone before one more look (a sign-in may change it). */
export const CONVERSATION_GONE_RECHECK_MS = 15 * 60_000;

/** The statuses a conversation route answers when the conversation isn't there for this account. */
export const conversationGoneStatus = (status: number): 404 | 410 | null =>
  status === 404 || status === 410 ? status : null;

export const isConversationGone = (error: unknown): boolean =>
  (error as { conversationGone?: unknown } | null)?.conversationGone === true;

/** Refusal reasons (`CloudTranscriptTurnRefusedError.reason`) that mean the same thing for a turn's begin. */
export const CONVERSATION_GONE_REASONS: ReadonlySet<string> = new Set(["conversation_not_found", "conversation_deleted"]);