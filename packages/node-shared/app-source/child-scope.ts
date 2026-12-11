/**
 * Every process a piece of async work starts through Stella's app-source helpers (`run` in git.ts, and the few direct
 * spawns that call `noteChild`), so the work can be ended as a whole: an update prepare that outlives its wall-clock
 * budget has its git, bun install, scratch builds and their own children ended by process tree, not only the direct
 * child an AbortSignal reaches (a killed `bun` leaves its build children running and holding the scratch tree).
 *
 * The scope follows the async context (AsyncLocalStorage), so code deep in the work needs no extra argument. The
 * storage lives on globalThis so every host generation's copy of this module (a host swap evaluates a fresh one)
 * sees the same scopes.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { terminateProcessTree } from "../shared/process-tree.js";

export type ChildScope = { readonly pids: Set<number>; ended: boolean };

const STORAGE = Symbol.for("stella.app-source.child-scope");

const storage = (): AsyncLocalStorage<ChildScope> => {
  const g = globalThis as Record<symbol, unknown>;
  const existing = g[STORAGE] as AsyncLocalStorage<ChildScope> | undefined;
  if (existing) return existing;
  const created = new AsyncLocalStorage<ChildScope>();
  g[STORAGE] = created;
  return created;
};

export const newChildScope = (): ChildScope => ({ pids: new Set(), ended: false });

/** Runs `work` with every child it starts (through these helpers) counted in `scope`. */
export const runInChildScope = <T>(scope: ChildScope, work: () => Promise<T>): Promise<T> => storage().run(scope, work);

/**
 * Runs `fn` outside any child scope. The scope follows everything its work sets going, timers and promise chains
 * included, so a callback the work makes into the rest of the app (an update prepare's progress refreshing
 * app-source, which wakes the auto-taker, which starts an apply) would otherwise carry the prepare's scope into that
 * apply: its processes would be counted as the prepare's, and once the prepare is stopped (the apply pausing it) each
 * one would be ended as it starts. Whatever `fn` starts, now or later, belongs to no scope.
 */
export const outsideChildScope = <T>(fn: () => T): T => storage().exit(fn);

/** `fn` as a callback that always runs outside any child scope, wherever it is called from. */
export const unscoped =
  <A extends unknown[], R>(fn: (...args: A) => R) =>
  (...args: A): R =>
    storage().exit(() => fn(...args));

type Exits = { once(event: "exit", listener: () => void): unknown } | Promise<unknown>;

const isAlive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
};

/**
 * Counts a child that was just started in the current scope until it exits. A child started in a scope that has
 * already ended is ended at once (its work was cut short while this spawn was on its way).
 */
export const noteChild = (pid: number | undefined, exits: Exits): void => {
  const scope = storage().getStore();
  if (!scope || !pid) return;
  if (scope.ended) {
    void terminateProcessTree(pid, { isRootRunning: () => isAlive(pid), reason: "work already cut short", forceAfterMs: 500 });
    return;
  }
  scope.pids.add(pid);
  const gone = () => scope.pids.delete(pid);
  if (exits instanceof Promise) exits.then(gone, gone);
  else exits.once("exit", gone);
};

/**
 * Ends every process the scope's work still has running, each with its whole tree (SIGTERM, then SIGKILL after
 * `forceAfterMs`; taskkill /T on Windows), before any of them is reaped: once a root is gone its children can only be
 * found by their recorded parent. Later spawns in the scope are ended as they start. Says how many trees it ended.
 */
export const endChildScope = async (scope: ChildScope, reason: string, forceAfterMs = 1_500): Promise<number> => {
  scope.ended = true;
  const pids = [...scope.pids];
  await Promise.all(
    pids.map((pid) => terminateProcessTree(pid, { isRootRunning: () => isAlive(pid), reason, forceAfterMs })),
  );
  return pids.length;
};