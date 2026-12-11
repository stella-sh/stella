// Main's bootstrap context (its services and state), kept per host generation for the control
// server's /eval, host-runtime handover, and teardown.

import { createBaseBootstrapContext } from "../../main/bootstrap/context.js";
import type { HostHandover } from "../kernel/handover";

export type MainContext = { state: Record<string, any>; services: Record<string, any>; config: Record<string, any>; lifecycle?: Record<string, any> };

let current: MainContext | null = null;
let pendingHandover: HostHandover | null = null;

let resolveBootstrapReady: (() => void) | null = null;
let rejectBootstrapReady: ((error: unknown) => void) | null = null;
let bootstrapReadyPromise: Promise<void> | null = null;
let mainEntryReadyPromise: Promise<void> | null = null;

export const resetBootstrapReady = (handover: HostHandover | null): Promise<void> => {
  pendingHandover = handover;
  mainEntryReadyPromise = null;
  bootstrapReadyPromise = new Promise<void>((resolve, reject) => {
    resolveBootstrapReady = resolve;
    rejectBootstrapReady = reject;
  });
  // Avoid unhandled rejection warnings if a caller fails before awaiting.
  bootstrapReadyPromise.catch(() => {});
  return bootstrapReadyPromise;
};

export const setMainEntryReady = (promise: Promise<void>): void => {
  mainEntryReadyPromise = promise;
};

export const waitMainEntryReady = (): Promise<void> | null => mainEntryReadyPromise;

export const takePendingHandover = (): HostHandover | null => {
  const h = pendingHandover;
  pendingHandover = null;
  return h;
};

export const peekPendingHandover = (): HostHandover | null => pendingHandover;

export const markBootstrapReady = (): void => {
  resolveBootstrapReady?.();
  resolveBootstrapReady = null;
  rejectBootstrapReady = null;
};

export const failBootstrapReady = (error: unknown): void => {
  rejectBootstrapReady?.(error);
  resolveBootstrapReady = null;
  rejectBootstrapReady = null;
};

export const waitBootstrapReady = (): Promise<void> => bootstrapReadyPromise ?? Promise.resolve();

export const createBootstrapContext = (config: Parameters<typeof createBaseBootstrapContext>[0]) => {
  const context = createBaseBootstrapContext(config);
  current = context as unknown as MainContext;
  return context;
};

export const mainContext = () => current;

export const clearMainContext = (): void => {
  current = null;
  pendingHandover = null;
  mainEntryReadyPromise = null;
};
