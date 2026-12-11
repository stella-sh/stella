/**
 * How long the nth try again waits: `baseMs` doubling with each try, capped at `maxMs`, and jittered to between half
 * and all of that so devices that failed together don't retry in step. `attempt` counts from 1, so the first try again
 * waits about `baseMs`; 0 is taken as 1.
 */
export const backoff = (attempt: number, baseMs: number, maxMs: number): number => {
  const ceiling = Math.min(maxMs, baseMs * 2 ** Math.min(Math.max(0, attempt - 1), 30));
  return Math.round(ceiling / 2 + Math.random() * (ceiling / 2));
};