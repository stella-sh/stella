import { ROOT_CONVERSATION_ID, type ConversationId } from "@earendil-works/pi-durable";
import { stellaHarnessSettings } from "@stella/agent/harness";

// One session serves the entire tree, not one agent. On restart every live agent
// can ask for its transcript at once. Admit before the SQL read, not at fetch:
// a queued request must not pin its messages, model payload or image buffers.
// The user's own turn never waits for an agent; sandbox calls, reports, waits
// and steering do not take a slot. None of the queue is durable work itself.
const AGENT_CONTEXTS = 8;
const noop = () => {};

export function cloudHarnessSettings(log: (event: string, fields: Record<string, unknown>) => void) {
  let active = 0;
  const waiting = new Set<() => void>();
  const release = () => {
    const next = waiting.values().next().value;
    if (next) next();
    else active--;
  };
  const acquireContext = async (id: ConversationId, signal: AbortSignal) => {
    signal.throwIfAborted();
    if (id === ROOT_CONVERSATION_ID) return noop;
    if (active < AGENT_CONTEXTS) {
      active++;
      return release;
    }
    await new Promise<void>((resolve, reject) => {
      const cancel = () => {
        waiting.delete(admit);
        reject(signal.reason);
      };
      const admit = () => {
        waiting.delete(admit);
        signal.removeEventListener("abort", cancel);
        resolve();
      };
      waiting.add(admit);
      signal.addEventListener("abort", cancel, { once: true });
      if (waiting.size === 1 || waiting.size % 10 === 0) {
        log("pi_context_backpressure", { active, waiting: waiting.size });
      }
    });
    return release;
  };
  return stellaHarnessSettings({
    acquireContext,
    contextCacheLimit: AGENT_CONTEXTS + 1,
    contextRetentionMs: 0,
    documentRetentionMs: 15_000,
  });
}