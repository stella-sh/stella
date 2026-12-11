/**
 * Bounded admission lane for one workspace bridge (one agent lease).
 *
 * Every bridge exchange has its own request/result files, so independent
 * calls run in parallel. The lane only bounds them: at most `parallel` run at
 * once, at most `queued` wait (in arrival order, each for at most `waitMs`),
 * and anything beyond that is refused before it reaches the workspace, so a
 * refusal always means the call did not run. `fence` closes the lane for new
 * calls and waits (bounded) for the admitted ones to finish: "drained" when
 * none is left, "busy" when the bound passed with calls still admitted, which
 * quiesce must not treat as an empty lane.
 */

import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";

/** Runs `fire` after `delayMs` on an Effect fiber; the returned function cancels it. */
const forkDelayed = (delayMs: number, fire: () => void): (() => void) => {
  const fiber = Effect.runFork(Effect.sleep(delayMs).pipe(Effect.andThen(Effect.sync(fire))));
  return () => {
    void Effect.runFork(Fiber.interrupt(fiber));
  };
};

export class BridgeLaneRefusedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BridgeLaneRefusedError";
  }
}

export type BridgeLaneFence = "drained" | "busy";

export type BridgeLane = Readonly<{
  enter(): Promise<() => void>;
  fence(maxWaitMs: number): Promise<BridgeLaneFence>;
  readonly running: number;
  readonly waiting: number;
}>;

type Waiter = { grant(): void };

export const createBridgeLane = (limits: {
  parallel: number;
  queued: number;
  waitMs: number;
}): BridgeLane => {
  let running = 0;
  let fenced = false;
  const waiting: Waiter[] = [];
  const idle: Array<() => void> = [];

  const release = (): void => {
    const next = waiting.shift();
    if (next) {
      // Hand the slot straight to the next waiter; `running` stays the same.
      next.grant();
      return;
    }
    running -= 1;
    if (running === 0) for (const wake of idle.splice(0)) wake();
  };

  const releaser = (): (() => void) => {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      release();
    };
  };

  const closed = (): BridgeLaneRefusedError =>
    new BridgeLaneRefusedError(
      "This agent's workspace is closing, so that call did not run.",
    );

  return {
    get running() {
      return running;
    },
    get waiting() {
      return waiting.length;
    },
    enter: async () => {
      if (fenced) throw closed();
      if (running < limits.parallel) {
        running += 1;
        return releaser();
      }
      if (waiting.length >= limits.queued) {
        throw new BridgeLaneRefusedError(
          "Too many workspace calls are waiting at once, so that call did not run. Run fewer commands at the same time.",
        );
      }
      await new Promise<void>((resolve, reject) => {
        const waiter: Waiter = {
          grant: () => {
            cancel();
            resolve();
          },
        };
        const cancel = forkDelayed(limits.waitMs, () => {
          const index = waiting.indexOf(waiter);
          if (index < 0) return;
          waiting.splice(index, 1);
          reject(
            new BridgeLaneRefusedError(
              "The workspace stayed busy for too long, so that call did not run.",
            ),
          );
        });
        waiting.push(waiter);
      });
      const leave = releaser();
      if (fenced) {
        leave();
        throw closed();
      }
      return leave;
    },
    fence: async (maxWaitMs) => {
      fenced = true;
      if (running === 0) return "drained";
      let cancel: (() => void) | undefined;
      await Promise.race([
        new Promise<void>((resolve) => idle.push(resolve)),
        new Promise<void>((resolve) => {
          cancel = forkDelayed(maxWaitMs, resolve);
        }),
      ]);
      cancel?.();
      return running === 0 ? "drained" : "busy";
    },
  };
};
