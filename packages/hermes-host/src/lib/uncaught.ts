type ProcessEvents = { emit(name: string, ...args: unknown[]): boolean; listenerCount(name: string): number };

/**
 * Node's and Bun's uncaught-error policy: an unhandled rejection goes to 'unhandledRejection' listeners, and with none, like
 * any uncaught exception, to 'uncaughtException' (after 'uncaughtExceptionMonitor'). False when no listener took it.
 */
export function dispatchUncaught(error: unknown, kind: string, promise?: unknown): boolean {
  const proc = (globalThis as { process?: Partial<ProcessEvents> }).process;
  if (typeof proc?.emit !== "function" || typeof proc.listenerCount !== "function") return false;
  const events = proc as ProcessEvents;
  const rejection = kind === "unhandledrejection";
  if (rejection && events.listenerCount("unhandledRejection") > 0) {
    events.emit("unhandledRejection", error, promise);
    return true;
  }
  if (events.listenerCount("uncaughtException") === 0) return false;
  const origin = rejection ? "unhandledRejection" : "uncaughtException";
  events.emit("uncaughtExceptionMonitor", error, origin);
  events.emit("uncaughtException", error, origin);
  return true;
}

/** An exception no caller caught (a timer, immediate, tick or native event callback). */
export function reportUncaught(error: unknown) {
  const report = (globalThis as { reportError?: (e: unknown) => void }).reportError;
  if (typeof report === "function") report(error);
  else if (!dispatchUncaught(error, "error")) console.error(error);
}
