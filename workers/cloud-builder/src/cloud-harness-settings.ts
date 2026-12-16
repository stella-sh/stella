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
// against the isolate's 128 MB until it is collected.
const REQUEST_BYTES = 3 * 1024 * 1024;
const AGENT_CONTEXTS = 12;
const FIRST_REQUEST_BYTES = 1024 * 1024;
const LEAST_REQUEST_BYTES = 256 * 1024;

type Waiting = { id: ConversationId; admit: () => void };

export function cloudHarnessSettings(log: (event: string, fields: Record<string, unknown>) => void) {
  let active = 0;
  let bytes = 0;
  const waiting = new Set<Waiting>();
  // What each agent's last request came to: its next one is about that size.
  const sizes = new Map<ConversationId, number>();
  const costOf = (id: ConversationId) => Math.max(sizes.get(id) ?? FIRST_REQUEST_BYTES, LEAST_REQUEST_BYTES);
  const fits = (id: ConversationId) =>
    active === 0 || (active < AGENT_CONTEXTS && bytes + costOf(id) <= REQUEST_BYTES);
  const take = (id: ConversationId) => {
    const cost = costOf(id);
    active++;
    bytes += cost;
    return (size?: number) => {
      active--;
      bytes -= cost;
      if (size !== undefined) sizes.set(id, size);
      // In turn: a large request waits for room instead of being passed over.
      for (const next of waiting) {
        if (!fits(next.id)) break;
        next.admit();
      }
    };
  };
  const acquireContext = async (id: ConversationId, signal: AbortSignal) => {
    signal.throwIfAborted();
    if (id === ROOT_CONVERSATION_ID) return undefined;
    if (waiting.size === 0 && fits(id)) return take(id);
    return await new Promise<(size?: number) => void>((resolve, reject) => {
      const cancel = () => {
        waiting.delete(entry);
        reject(signal.reason);
      };
      const entry: Waiting = {
        id,
        admit: () => {
          waiting.delete(entry);
          signal.removeEventListener("abort", cancel);
          resolve(take(id));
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
    contextCacheLimit: AGENT_CONTEXTS + 1,
    contextRetentionMs: 0,
    documentRetentionMs: 15_000,
  });
}