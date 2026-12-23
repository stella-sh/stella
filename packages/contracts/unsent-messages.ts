/** Where the window keeps messages until the runtime has taken them. */
export const SEND_OUTBOX_PREFIX = "stella:desktop-send-outbox:v1:";
/** Where the window keeps messages written while the account's session was paused, by account. */
export const PAUSED_OUTBOX_PREFIX = "stella:paused-outbox:";

const parsed = (raw: string): unknown => {
  try {
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
};

/**
 * The chats with a message only the window holds: any it keeps sending or showed as not sent, and `account`'s that wait
 * for its sign-in. "" stands for one of those that waits for no chat in particular.
 */
export const chatsWithUnsentMessages = (uiState: Readonly<Record<string, string>>, account: string): string[] => {
  const chats = new Set<string>();
  const paused = `${PAUSED_OUTBOX_PREFIX}${encodeURIComponent(`account:${account}`)}`;
  for (const [key, raw] of Object.entries(uiState)) {
    if (key.startsWith(SEND_OUTBOX_PREFIX)) {
      const send = parsed(raw) as { conversationId?: unknown; failed?: unknown; taken?: unknown } | null | undefined;
      if (typeof send?.conversationId === "string" && (send.failed || !send.taken)) chats.add(send.conversationId);
    } else if (key === paused) {
      const messages = parsed(raw);
      for (const message of Array.isArray(messages) ? (messages as Array<{ conversationId?: unknown } | null>) : [])
        chats.add(typeof message?.conversationId === "string" ? message.conversationId : "");
    }
  }
  return [...chats];
};