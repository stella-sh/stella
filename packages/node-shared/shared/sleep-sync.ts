import { engineNative } from "./engine-native";

/** Blocks this thread for `ms` (lock retries); the engine's VM has no Atomics, so it sleeps natively there. */
export const sleepSync = (ms: number): void => {
  const native = engineNative();
  if (native) native.core.sleepSync(ms);
  else Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
};