/**
 * A Durable Object sends on its newest live incoming request, even when code
 * resumed after an await in an unrelated alarm. Letting a report answer an
 * owner event directly can therefore add two hops per report, indefinitely.
 * Start the physical calls synchronously at the very front of an alarm.
 * Never wait in the alarm for a reply: the reply may need the next alarm.
 *
 * This is a start barrier, not a second outbox. Report and dispatch jobs are
 * already persisted before calling us, and keep their rows until acknowledged.
 * Synchronous callers keep their original RPC (and its error) until the reply.
 * No fire-and-forget acknowledgements and no second attempt on a failed send.
 */
const BATCH = 32;
const BACKSTOP_MS = 10_000;
type Send = { start: () => void; reject: (reason: unknown) => void };
type Sessions = Cloudflare.Env["ORCHESTRATOR_SESSIONS"];

export class ConversationCalls {
  readonly #pending = new Set<Send>();
  readonly #ctx: DurableObjectState;
  #interrupt?: () => void;
  #running?: Promise<void>;

  constructor(ctx: DurableObjectState) {
    this.#ctx = ctx;
  }

  get waiting(): boolean {
    return this.#pending.size !== 0;
  }

  #arm(): Promise<void> {
    return this.#ctx.storage.setAlarm(Date.now() + 1).catch((error: unknown) => {
      for (const item of this.#pending) item.reject(error);
      this.#pending.clear();
      throw error;
    });
  }

  #send(call: () => unknown): Promise<unknown> {
    return new Promise((resolve, reject) => {
      const first = !this.waiting;
      this.#pending.add({
        reject,
        start: () => {
          try {
            resolve(call());
          } catch (error) {
            reject(error);
          }
        },
      });
      if (first) {
        this.#interrupt?.();
        // #arm rejects each caller on failure.
        void this.#arm().catch(() => undefined);
      }
    });
  }

  // Wrap only the outgoing conversation binding. Constructing a stub and
  // computing its ID are local; fetch and RPC are the actual send points.
  bind<T extends { ORCHESTRATOR_SESSIONS?: Sessions }>(env: T): T {
    const sessions = env.ORCHESTRATOR_SESSIONS;
    if (!sessions) return env;
    const binding = new Proxy(sessions, {
      get: (namespace, key) => {
        const value = Reflect.get(namespace, key);
        if (typeof value !== "function") return value;
        if (key !== "getByName" && key !== "get") return value.bind(namespace);
        return (...args: unknown[]) => new Proxy(Reflect.apply(value, namespace, args) as object, {
          get: (stub, method) => {
            const call = Reflect.get(stub, method);
            if (typeof call !== "function" || method === "then") return call;
            // Purge freezes readers under blockConcurrencyWhile. Its input
            // gate excludes incoming calls (including an alarm) until done.
            if (typeof method === "symbol" || method === "freezeOwnerModelGrants") return call.bind(stub);
            return (...input: unknown[]) => this.#send(() => Reflect.apply(call, stub, input));
          },
        });
      },
    });
    return Object.defineProperty(Object.create(env) as T, "ORCHESTRATOR_SESSIONS", {
      value: binding,
      enumerable: true,
    });
  }

  async alarm(regular: () => Promise<void>): Promise<void> {
    // If the regular drain suspended itself to make room, protect its
    // durable work against eviction until its normal scheduling pass runs.
    const backstop = this.#running && this.#ctx.storage.setAlarm(Date.now() + BACKSTOP_MS);
    let left = BATCH;
    for (const send of this.#pending) {
      this.#pending.delete(send);
      send.start();
      if (--left === 0) break;
    }
    if (backstop) {
      await backstop;
      if (this.waiting) await this.#arm();
      return;
    }
    const interrupted = new Promise<void>((resolve) => { this.#interrupt = resolve; });
    const work = regular().finally(() => { this.#running = undefined; });
    this.#running = work;
    try {
      if (!this.waiting) await Promise.race([work, interrupted]);
      if (this.waiting) {
        this.#ctx.waitUntil(work);
        // This alarm may itself be waiting on the next conversation call.
        // Commit its successor before returning, even for a full batch.
        await this.#arm();
      }
    } finally {
      this.#interrupt = undefined;
    }
  }
}