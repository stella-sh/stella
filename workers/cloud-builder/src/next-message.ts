import { forkDelayed } from "@stella/node-shared/shared/effect-timers.js";
import {
  defineExtension,
  defineTask,
  GenerationTask,
  hook,
  hookTask,
  type AfterToolsDecision,
  type ConversationId,
  type Extension,
} from "@earendil-works/pi-durable";

/** The longest a tool round waits, once, for user messages still being admitted. */
export const ARRIVAL_WAIT_MS = 2_000;

/**
 * User chats authenticated for this conversation and not yet admitted or refused. In memory
 * only: after a restart nothing is arriving, and the client's request has failed anyway.
 */
export class ArrivingChats {
  readonly #pending = new Set<Promise<void>>();

  get size(): number {
    return this.#pending.size;
  }

  /** Returns the clear, to call in a finally once the message is admitted, refused or failed. */
  mark(): () => void {
    let settle!: () => void;
    const pending = new Promise<void>((resolve) => {
      settle = resolve;
    });
    this.#pending.add(pending);
    return () => {
      if (this.#pending.delete(pending)) settle();
    };
  }

  /**
   * Waits for the chats arriving now, never for later ones, so a stream of refused
   * messages costs at most one bounded wait per round.
   */
  async settled(maxMs: number, signal?: AbortSignal): Promise<{ waitedMs: number; arriving: number; timedOut: boolean }> {
    const arriving = [...this.#pending];
    if (arriving.length === 0) return { waitedMs: 0, arriving: 0, timedOut: false };
    const started = Date.now();
    let stopTimer: (() => void) | undefined;
    let done = false;
    let timedOut = false;
    let onAbort: (() => void) | undefined;
    await Promise.race([
      Promise.all(arriving),
      new Promise<void>((resolve) => {
        stopTimer = forkDelayed(maxMs, () => {
          if (done) return;
          timedOut = true;
          resolve();
        });
      }),
      new Promise<void>((resolve) => {
        onAbort = () => resolve();
        signal?.addEventListener("abort", onAbort, { once: true });
      }),
    ]);
    done = true;
    stopTimer?.();
    if (onAbort) signal?.removeEventListener("abort", onAbort);
    return { waitedMs: Date.now() - started, arriving: arriving.length, timedOut };
  }
}

export type NextMessage = {
  /** An admitted user message is queued behind the current run. */
  waiting(conversation: ConversationId): boolean;
  /** A user message is being admitted; undefined when this run does not make room. */
  arriving(conversation: ConversationId): ArrivingChats | undefined;
  /** The run ends for the waiting message; what it was answering stays owed. */
  cut(conversation: ConversationId): Promise<void>;
  log(event: string, fields: Record<string, unknown>): void;
};

const terminate = { status: "terminal", outcome: { status: "completed", result: { terminate: true } } } as const;
const carryOn = { status: "terminal", outcome: { status: "completed", result: {} } } as const;

type RoundEnd = { arrival?: true } | null;

export const nextMessageExtension = (next: NextMessage): Extension => {
  // One stored task kind (and version) for both, which code before the arrival wait also
  // knows: rolled back mid-wait, it ends the round, as it would for an admitted message.
  // A new kind would block the run there as a missing task.
  const EndAfterRound = defineTask<RoundEnd, { phase: "done" }, AfterToolsDecision>({
    name: "stella.end-after-round",
    version: 1,
    initial: () => ({ phase: "done" }),
    phases: {
      done: async (task, runtime, context) => {
        if (!task.input?.arrival) {
          await next.cut(runtime.conversationId);
          return runtime.commit(() => terminate, context);
        }
        // Between tool rounds only, and once per round: a message still being admitted is waited
        // for (bounded), then the round ends for it if admitted, or carries on as if nothing came.
        const conversation = runtime.conversationId;
        const outcome = await next.arriving(conversation)?.settled(ARRIVAL_WAIT_MS, runtime.signal);
        const admitted = next.waiting(conversation);
        if (outcome && outcome.arriving > 0) next.log("pi_user_arrival_wait", { ...outcome, admitted });
        if (admitted) await next.cut(conversation);
        await runtime.commit(() => (admitted ? terminate : carryOn), context);
      },
    },
    abort: (_task, runtime, context) => runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), context),
  });
  return defineExtension({
    name: "stella-next-message",
    tasks: [EndAfterRound],
    hooks: [
      hook(GenerationTask, {
        afterTools: (_assistant, _results, api) => {
          if (next.waiting(api.conversationId)) return { tasks: [hookTask(EndAfterRound, null)] };
          if (next.arriving(api.conversationId)?.size) return { tasks: [hookTask(EndAfterRound, { arrival: true })] };
          return undefined;
        },
      }),
    ],
  });
};
