/**
 * Exit codes of a detached runtime worker, read by the host that spawned it
 * (host/lifecycle/spawn.ts) to tell why a worker ended before it was ready.
 */
export const WORKER_EXIT = {
  /** It failed: an uncaught error, or startup threw. */
  fatal: 1,
  /** Its command line was unusable. */
  usage: 2,
  /**
   * Another worker of this Stella root holds its lock or its socket, so that
   * one serves: nothing is wrong with this worker's build.
   */
  contended: 3,
} as const;
