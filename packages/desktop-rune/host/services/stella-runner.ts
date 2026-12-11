// Electron main's runner (the runtime host adapter), for host services that call the runtime:
// the device link's chats and this computer's own store.

import { mainContext } from "./main-context";

export type StellaRunner = {
  waitUntilConnected(ms: number): Promise<unknown>;
  piChat(request: unknown): Promise<unknown>;
  callRuntime(method: string, ...args: unknown[]): Promise<unknown>;
  listModels(request?: { forceRefresh?: boolean; discoverLocalModels?: boolean; providers?: string[] }): Promise<unknown>;
  onModelCatalogUpdated?(listener: (snapshot: unknown) => void): () => void;
};

type RunnerBindings = { onRunnerChanged(listener: (runner: StellaRunner | null) => void): () => void };

export const stellaRunner = (): StellaRunner | null => (mainContext()?.state.stellaHostRunner as StellaRunner | null | undefined) ?? null;

/** The runner, waiting for startup to create it: a paired device's request can arrive first. */
export const runnerWithin = async (timeoutMs: number): Promise<StellaRunner> => {
  const current = stellaRunner();
  if (current) return current;
  const bindings = (mainContext() as { lifecycle?: RunnerBindings } | null)?.lifecycle;
  if (!bindings) throw new Error("Stella runtime not available");
  return await new Promise<StellaRunner>((resolve, reject) => {
    const off = bindings.onRunnerChanged((next) => {
      if (!next) return;
      clearTimeout(timer);
      off();
      resolve(next);
    });
    const timer = setTimeout(() => {
      off();
      reject(new Error("Stella runtime not available"));
    }, timeoutMs);
  });
};

/** The runner once it is connected to its runtime, within `timeoutMs` overall. */
export const connectedRunner = async (timeoutMs: number): Promise<StellaRunner> => {
  const started = Date.now();
  const current = await runnerWithin(timeoutMs);
  await current.waitUntilConnected(Math.max(1, timeoutMs - (Date.now() - started)));
  return current;
};

/** Calls `listener` with each new runner (and the current one now); returns the release. */
export const onStellaRunner = (listener: (runner: StellaRunner) => void): (() => void) => {
  const current = stellaRunner();
  if (current) listener(current);
  const bindings = (mainContext() as { lifecycle?: RunnerBindings } | null)?.lifecycle;
  return bindings?.onRunnerChanged((next) => next && listener(next)) ?? (() => {});
};
