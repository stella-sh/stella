import { ROOT_CONVERSATION_ID, type ConversationId } from "@earendil-works/pi-durable";
import { stellaHarnessSettings } from "@stella/agent/harness";

// One session serves the entire tree, not one agent. On restart every live agent
// can ask for its transcript at once. Admit before the SQL read, not at fetch:
// a queued request must not pin its messages, model payload or image buffers.
// An agent holds its place only until the model has its request, so the replies
// themselves, minutes long, stream side by side without a transcript in memory.
// The user's own turn never waits for an agent; sandbox calls, reports, waits
// and steering do not take a place. None of the queue is durable work itself.

// Building a request allocates many times its size for a moment (the stored
// rows, the transcript, the body, its JSON, the upload), and garbage counts
// against the isolate's 128 MB until it is collected. Admission is by those
// bytes alone: a place costs what the agent's next request will, so many small
// requests go together and one large one goes alone.
const REQUEST_BYTES = 3 * 1024 * 1024;
const FIRST_REQUEST_BYTES = 1024 * 1024;
const LEAST_REQUEST_BYTES = 256 * 1024;
// The most places the budget can give out at once, for the engine's cache of open transcripts.
const MOST_CONTEXTS = Math.floor(REQUEST_BYTES / LEAST_REQUEST_BYTES);

type Waiting = { id: ConversationId; cost: number; admit: () => void };

/**
 * Where each agent's last request size is kept. After a restart every running agent asks again at once: with sizes
 * remembered, those requests are admitted by what they weigh, not by a guess that a long transcript is four times over.
 */
export type RequestSizes = {
  get(id: ConversationId): Promise<number | undefined>;
  put(id: ConversationId, size: number): void;
};

export function cloudHarnessSettings(
  log: (event: string, fields: Record<string, unknown>) => void,
  remembered?: RequestSizes,
) {
  let active = 0;
  let bytes = 0;
  const waiting = new Set<Waiting>();
  // What each agent's last request came to: its next one is about that size.
  const sizes = new Map<ConversationId, number>();
  const costOf = async (id: ConversationId) => {
    let size = sizes.get(id);
    if (size === undefined && remembered) {
      size = await remembered.get(id).catch(() => undefined);
      if (size !== undefined) sizes.set(id, size);
    }
    return Math.max(size ?? FIRST_REQUEST_BYTES, LEAST_REQUEST_BYTES);
  };
  const fits = (cost: number) => active === 0 || bytes + cost <= REQUEST_BYTES;
  const take = (id: ConversationId, cost: number) => {
    active++;
    bytes += cost;
    return (size?: number) => {
      active--;
      bytes -= cost;
      if (size !== undefined) {
        sizes.set(id, size);
        remembered?.put(id, size);
      }
      // In turn: a large request waits for room instead of being passed over.
      for (const next of waiting) {
        if (!fits(next.cost)) break;
        next.admit();
      }
    };
  };
  const acquireContext = async (id: ConversationId, signal: AbortSignal) => {
    signal.throwIfAborted();
    if (id === ROOT_CONVERSATION_ID) return undefined;
    const cost = await costOf(id);
    signal.throwIfAborted();
    if (waiting.size === 0 && fits(cost)) return take(id, cost);
    return await new Promise<(size?: number) => void>((resolve, reject) => {
      const cancel = () => {
        waiting.delete(entry);
        reject(signal.reason);
      };
      const entry: Waiting = {
        id,
        cost,
        admit: () => {
          waiting.delete(entry);
          signal.removeEventListener("abort", cancel);
          resolve(take(id, cost));
        },
      };
      waiting.add(entry);
      signal.addEventListener("abort", cancel, { once: true });
      if (waiting.size === 1 || waiting.size % 10 === 0) {
        log("pi_context_backpressure", { active, waiting: waiting.size, bytes });
      }
    });
  };
  return stellaHarnessSettings({
    acquireContext,
    contextCacheLimit: MOST_CONTEXTS + 1,
    contextRetentionMs: 0,
    documentRetentionMs: 15_000,
  });
}