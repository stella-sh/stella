import { ROOT_CONVERSATION_ID, type ConversationId } from "@earendil-works/pi-durable";
import { stellaHarnessSettings } from "@stella/agent/harness";

// One session serves the entire tree, not one agent. On restart every live agent
// can ask for its transcript at once. Admit before the SQL read, not at fetch:
// a queued request must not pin its messages, model payload or image buffers.
// The user's own turn never waits for an agent; sandbox calls, reports, waits
// and steering do not take a place. None of the queue is durable work itself.

/**
 * Replies one conversation's agents may have open at once. Not a product limit but what the isolate's 128 MB survives,
 * also after a restart, when every running agent asks again within a minute: on Cloudflare 350 at once ran for ten
 * minutes, but ran out of memory 72 s after a restart. Cloudflare counts that in exceededMemoryErrors and logs nothing.
 */
export const HELPER_REPLIES_AT_ONCE = 100;

// Building a request allocates many times its size for a moment (the stored
// rows, the transcript, the body, its JSON, the upload), and garbage counts
// against the isolate's 128 MB until it is collected. An agent takes that room
// by the size of its last request, and gives it back once the model has the
// new one: replies, minutes long, then stream side by side without a transcript.
const REQUEST_BYTES = 3 * 1024 * 1024;
const FIRST_REQUEST_BYTES = 1024 * 1024;
const LEAST_REQUEST_BYTES = 256 * 1024;
const MOST_CONTEXTS = Math.floor(REQUEST_BYTES / LEAST_REQUEST_BYTES);

/**
 * Where each agent's last request size is kept. After a restart every running agent asks again at once: with sizes
 * remembered, those requests are admitted by what they weigh, not by a guess that a long transcript is four times over.
 */
export type RequestSizes = {
  get(id: ConversationId): Promise<number | undefined>;
  put(id: ConversationId, size: number): void;
};

export type HelperAdmission = {
  log: (event: string, fields: Record<string, unknown>) => void;
  sizes?: RequestSizes;
  /** Requests this agent's account may have open at Stella's gateway, for an agent on a model Stella pays for. */
  gatewayPlaces?: (id: ConversationId) => number | undefined;
};

type Waiting = { fits: () => boolean; take: () => void; admit: () => void };

const queue = (inTurn: boolean, waited: (waiting: number) => void) => {
  const waiting = new Set<Waiting>();
  const next = () => {
    for (const entry of waiting) {
      if (entry.fits()) {
        waiting.delete(entry);
        entry.take();
        entry.admit();
      } else if (inTurn) return;
    }
  };
  const enter = async (fits: () => boolean, take: () => void, signal: AbortSignal): Promise<void> => {
    signal.throwIfAborted();
    if ((!inTurn || waiting.size === 0) && fits()) return take();
    await new Promise<void>((resolve, reject) => {
      const cancel = () => {
        if (!waiting.delete(entry)) return;
        reject(signal.reason);
        next();
      };
      const entry: Waiting = {
        fits,
        take,
        admit: () => {
          signal.removeEventListener("abort", cancel);
          resolve();
        },
      };
      waiting.add(entry);
      signal.addEventListener("abort", cancel, { once: true });
      if (waiting.size === 1 || waiting.size % 10 === 0) waited(waiting.size);
    });
  };
  return { enter, next };
};

export function cloudHarnessSettings({ log, sizes: kept, gatewayPlaces }: HelperAdmission) {
  let replies = 0;
  let atGateway = 0;
  let building = 0;
  let bytes = 0;
  const waited = (on: string) => (waiting: number) =>
    log("pi_context_backpressure", { on, waiting, replies, atGateway, building, bytes });
  // An agent waiting for the account's share of the gateway doesn't hold up one on the user's own plan.
  const places = queue(false, waited("replies"));
  // In turn: a large request waits for room instead of being passed over.
  const room = queue(true, waited("bytes"));

  // What each agent's last request came to: its next one is about that size.
  const sizes = new Map<ConversationId, number>();
  const costOf = async (id: ConversationId) => {
    let size = sizes.get(id);
    if (size === undefined && kept) {
      size = await kept.get(id).catch(() => undefined);
      if (size !== undefined) sizes.set(id, size);
    }
    return Math.max(size ?? FIRST_REQUEST_BYTES, LEAST_REQUEST_BYTES);
  };
  const remember = (id: ConversationId, size: number) => {
    const before = sizes.get(id);
    if (before !== undefined && Math.abs(size - before) < before / 4) return;
    sizes.set(id, size);
    kept?.put(id, size);
  };

  const acquireContext = async (id: ConversationId, signal: AbortSignal) => {
    signal.throwIfAborted();
    if (id === ROOT_CONVERSATION_ID) return undefined;
    const most = gatewayPlaces?.(id);
    await places.enter(
      () => replies < HELPER_REPLIES_AT_ONCE && (most === undefined || atGateway < most),
      () => {
        replies++;
        if (most !== undefined) atGateway++;
      },
      signal,
    );
    let taken = 0;
    const build = async (stop: AbortSignal) => {
      if (taken > 0) return;
      const cost = await costOf(id);
      await room.enter(
        () => building === 0 || bytes + cost <= REQUEST_BYTES,
        () => {
          building++;
          bytes += cost;
          taken = cost;
        },
        stop,
      );
    };
    const sent = (size?: number) => {
      if (size) remember(id, size);
      if (taken === 0) return;
      building--;
      bytes -= taken;
      taken = 0;
      room.next();
    };
    const release = () => {
      sent();
      replies--;
      if (most !== undefined) atGateway--;
      places.next();
    };
    try {
      await build(signal);
    } catch (error) {
      release();
      throw error;
    }
    return { build, sent, release };
  };
  return stellaHarnessSettings({
    acquireContext,
    contextCacheLimit: MOST_CONTEXTS + 1,
    contextRetentionMs: 0,
    documentRetentionMs: 15_000,
  });
}