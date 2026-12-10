import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Schedule from "effect/Schedule";

export const sleep = (ms: number): Promise<void> =>
  Effect.runPromise(Effect.sleep(ms));

export const forkDelayed = (delayMs: number, fire: () => void): (() => void) => {
  const fiber = Effect.runFork(
    Effect.sleep(delayMs).pipe(Effect.andThen(Effect.sync(fire))),
  );
  return () => {
    void Effect.runFork(Fiber.interrupt(fiber));
  };
};

export const forkEvery = (intervalMs: number, fire: () => void): (() => void) => {
  const fiber = Effect.runFork(
    Effect.sleep(intervalMs).pipe(
      Effect.andThen(Effect.repeat(Effect.sync(fire), Schedule.spaced(intervalMs))),
    ),
  );
  return () => {
    void Effect.runFork(Fiber.interrupt(fiber));
  };
};

export const nullAfter = <T>(
  promise: Promise<T>,
  timeoutMs: number,
): Promise<T | null> =>
  Effect.runPromise(
    Effect.raceFirst(
      Effect.tryPromise(() => promise),
      Effect.sleep(timeoutMs).pipe(Effect.as(null)),
    ),
  );

/** Waits `ms`, or less if `signal` aborts first. */
export const sleepUnlessAborted = (ms: number, signal?: AbortSignal): Promise<void> =>
  Effect.runPromise(
    Effect.raceFirst(
      Effect.sleep(ms),
      Effect.callback<void>((resume) => {
        if (!signal) return;
        const done = () => resume(Effect.void);
        if (signal.aborted) return done();
        signal.addEventListener("abort", done, { once: true });
        return Effect.sync(() => signal.removeEventListener("abort", done));
      }),
    ),
  );

/**
 * Runs `run` as a fiber that `cancel()` interrupts, which aborts the signal `run` gets. `done` is `run`'s own promise,
 * so it settles when the work really ends (after it has reacted to the abort), not when the fiber is interrupted; a
 * cancel before the fiber starts rejects it.
 */
export const cancellable = <T>(
  run: (signal: AbortSignal) => Promise<T>,
): { done: Promise<T>; cancel: () => void } => {
  let cancel = () => {};
  const done = new Promise<T>((resolve, reject) => {
    let started = false;
    const fiber = Effect.runFork(
      Effect.tryPromise({
        try: (signal) => {
          started = true;
          const work = run(signal);
          work.then(resolve, reject);
          return work;
        },
        catch: (error) => error,
      }),
    );
    cancel = () => {
      if (!started) reject(new Error("Cancelled before it started."));
      void Effect.runFork(Fiber.interrupt(fiber));
    };
  });
  return { done, cancel: () => cancel() };
};

export const withTimeout = <T>(
  run: (signal: AbortSignal) => Promise<T>,
  timeoutMs: number,
): Promise<T> =>
  Effect.runPromise(
    Effect.tryPromise({ try: run, catch: (error) => error }).pipe(
      Effect.timeout(timeoutMs),
    ),
  );
