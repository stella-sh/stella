import { ROOT_CONVERSATION_ID, type ConversationId } from "@earendil-works/pi-durable";
import { stellaHarnessSettings } from "@stella/agent/harness";

// The same conversation-wide limit covers side-by-side legacy and hosted helpers.
// Admission is before the SQL read; queued tasks do not pin transcripts or images.
// A user turn at the root never competes for one of these permits.
export const HELPER_MODEL_PERMITS = 8;

export function cloudHarnessSettings(acquire: (signal: AbortSignal) => Promise<() => void>) {
  const acquireContext = async (id: ConversationId, signal: AbortSignal) => {
    signal.throwIfAborted();
    if (id === ROOT_CONVERSATION_ID) return undefined;
    return await acquire(signal);
  };
  return stellaHarnessSettings({
    acquireContext,
    contextCacheLimit: 9,
    contextRetentionMs: 0,
    documentRetentionMs: 15_000,
  });
}