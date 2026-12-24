/** What the composer's draft storage offers here, so that the send path needn't know the shell. */
type DraftHold = {
  /** The chat's saved draft stays as it is now, whatever the box does, until this message is released. */
  hold: (conversationId: string, messageId: string) => void;
  /** Once no message holds it, what's in the box is the draft again. */
  release: (conversationId: string, messageId: string) => void;
  flush: () => void;
};

let drafts: DraftHold | null = null;

export const setDraftHold = (next: DraftHold) => {
  drafts = next;
};

/** Called before a sent text leaves the box: until the message is saved as waiting, the saved draft is the only copy.
 *  Always call what it returns once the send is over; after `writeSent` that does nothing. */
export const holdSentDraft = (conversationId: string, messageId: string): (() => void) => {
  drafts?.hold(conversationId, messageId);
  return () => drafts?.release(conversationId, messageId);
};

/** Puts a sent message, just saved as waiting, on disk in one write with the draft it was taken from, now without it.
 *  Called before the message leaves: after a crash with only one of them there it would go out twice or be gone. */
export const writeSent = (conversationId: string, messageId: string) => {
  // The waiting message first: a write in between must not find the draft gone and no message yet.
  (window.localStorage as Storage & { flush?: () => void }).flush?.();
  drafts?.release(conversationId, messageId);
  drafts?.flush();
  try {
    window.desktop?.uiState.write?.();
  } catch (error) {
    console.warn("[composer] a sent message could not be written at once:", (error as Error).message);
  }
};
