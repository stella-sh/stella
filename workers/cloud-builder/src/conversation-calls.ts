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
 *
 * The object's own alarm is borrowed, so its deadline is kept: the one this
 * replaced is remembered and set back, and the object's regular alarm pass
 * runs only when that deadline has come (or was lost with the isolate).
 */
import { forkDelayed } from "@stella/node-shared/shared/effect-timers.js";

const BATCH = 32;
const BACKSTOP_MS = 10_000;
// Code that sets or deletes the alarm doesn't know a send is waiting on it.
const WATCH_MS = 250;
type Send = { start: () => void; reject: (reason: unknown) => void };
type Sessions = Cloudflare.Env["ORCHESTRATOR_SESSIONS"];

export class ConversationCalls {
  readonly #pending = new Set<Send>();
  readonly #ctx: DurableObjectState;
  #interrupt?: () => void;
  #running?: Promise<void>;
  // Inside blockConcurrencyWhile no alarm can be delivered, so sends go out directly.
  #locked = 0;
  readonly #direct: boolean;
  #armedAt?: number;
  // The deadline our alarm replaced: a time, none (null), or nothing known (undefined).
  #displaced?: number | null;
  #dueElsewhere = false;
  #watching = false;

  constructor(ctx: DurableObjectState) {
    this.#ctx = ctx;
    const block = ctx.blockConcurrencyWhile.bind(ctx);
    const wrapped = (async <T>(work: () => Promise<T>): Promise<T> => {
      this.#locked += 1;
      try {
        return await block(work);
      } finally {
        this.#locked -= 1;
      }
    }) as DurableObjectState["blockConcurrencyWhile"];
    try {
      ctx.blockConcurrencyWhile = wrapped;
    } catch {
      // Checked below.
    }
    // Without the lock count a send under the lock could wait for an alarm that can't come.
    this.#direct = ctx.blockConcurrencyWhile !== wrapped;
  }

  get waiting(): boolean {
    return this.#pending.size !== 0;
  }

  // Keeps the latest deadline another writer set, and takes the alarm back.
  async #arm(): Promise<void> {
    try {
      const current = await this.#ctx.storage.getAlarm();
      if (current !== this.#armedAt || current === null) {
        if (current !== null && current <= Date.now()) {
          // Due already: let it fire; the regular pass must run for it.
          this.#dueElsewhere = true;
          return;
        }
        this.#displaced = current;
      }
      const at = Date.now() + 1;
      await this.#ctx.storage.setAlarm(at);
      this.#armedAt = at;
    } catch (error) {
      for (const item of this.#pending) item.reject(error);
      this.#pending.clear();
      throw error;
    }
  }

  #watch(): void {
    if (this.#watching) return;
    this.#watching = true;
    const tick = async () => {
      if (!this.waiting) {
        this.#watching = false;
        return;
      }
      try {
        const current = await this.#ctx.storage.getAlarm();
        if (this.waiting && current !== this.#armedAt) await this.#arm();
      } catch {
        // #arm rejected the waiting sends.
      }
      forkDelayed(WATCH_MS, () => void tick());
    };
    forkDelayed(WATCH_MS, () => void tick());
  }

  #send(call: () => unknown): Promise<unknown> {
    if (this.#direct || this.#locked > 0) return Promise.resolve().then(call);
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
        this.#watch();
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
            if (typeof method === "symbol") return call.bind(stub);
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

  /**
   * `regular` is the object's own alarm pass. `reschedule` re-arms its deadlines
   * without doing their work, for code that skipped arming while a send waited.
   */
  async alarm(regular: () => Promise<void>, reschedule: () => Promise<void>): Promise<void> {
    const displaced = this.#displaced;
    const dueElsewhere = this.#dueElsewhere;
    this.#displaced = undefined;
    this.#dueElsewhere = false;
    this.#armedAt = undefined;
    let left = BATCH;
    for (const send of this.#pending) {
      this.#pending.delete(send);
      send.start();
      if (--left === 0) break;
    }
    if (this.#running) {
      // The regular pass suspended itself to make room: protect its durable
      // work against eviction until its own scheduling pass runs.
      await this.#ctx.storage.setAlarm(Date.now() + BACKSTOP_MS);
      if (this.waiting) await this.#arm();
      return;
    }
    if (!dueElsewhere && displaced !== undefined && (displaced === null || displaced > Date.now())) {
      // Only our wake: the object's deadline is still ahead, so its pass waits for it.
      if (displaced !== null) await this.#ctx.storage.setAlarm(displaced);
      await reschedule();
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