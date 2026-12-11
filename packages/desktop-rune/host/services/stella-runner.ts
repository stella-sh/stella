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

export const connectedRunner = async (timeoutMs: number): Promise<StellaRunner> => {
  const started = Date.now();
  const current = await runnerWithin(timeoutMs);
  await current.waitUntilConnected(Math.max(1, timeoutMs - (Date.now() - started)));
  return current;
};

export const onStellaRunner = (listener: (runner: StellaRunner) => void): (() => void) => {
  const current = stellaRunner();
  if (current) listener(current);
  const bindings = (mainContext() as { lifecycle?: RunnerBindings } | null)?.lifecycle;
  return bindings?.onRunnerChanged((next) => next && listener(next)) ?? (() => {});
};
