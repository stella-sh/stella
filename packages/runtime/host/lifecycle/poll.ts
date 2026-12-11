import * as Effect from "effect/Effect";

export const pollWithDeadline = <A, E, ED, R>(args: {
  timeoutMs: number;
  intervalMs: number;
  intervalsMs?: readonly number[];
  waitNext?: (delayMs: number, attempt: number) => Effect.Effect<void>;
  attempt: Effect.Effect<A, E, R>;
  retryWhile: (error: E) => boolean;
  onDeadline: () => ED;
}): Effect.Effect<A, E | ED, R> =>
  Effect.suspend(() => {
    const deadline = performance.now() + args.timeoutMs;
    const delayFor = (attempt: number): number => {
      const ramp = args.intervalsMs;
      if (ramp && ramp.length > 0) {
        return ramp[Math.min(attempt, ramp.length - 1)]!;
      }
      return args.intervalMs;
    };
    const loop = (attempt: number): Effect.Effect<A, E | ED, R> =>
      Effect.suspend(() => {
        if (performance.now() >= deadline) {
          return Effect.fail(args.onDeadline());
        }
        return args.attempt.pipe(
          Effect.catch((error: E) => {
            if (!args.retryWhile(error)) {
              return Effect.fail(error);
            }
            const remaining = deadline - performance.now();
            if (remaining <= 0) {
              return Effect.fail(args.onDeadline());
            }
            const waitMs = Math.min(delayFor(attempt), remaining);
            const pause = args.waitNext
              ? args.waitNext(waitMs, attempt)
              : Effect.sleep(waitMs);
            return pause.pipe(Effect.andThen(loop(attempt + 1)));
          }),
        );
      });
    return loop(0);
  });
