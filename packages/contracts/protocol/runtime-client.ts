import type { RuntimeConfigureParams, RuntimeInitializeParams } from "./index.js";

export const STELLA_RUNTIME_CLIENT_PROTOCOL_VERSION = "client-v1";

export const RUNTIME_CLIENT_METHODS = {
  ATTACH: "runtime.attach",
  CALL: "runtime.call",
  SHUTDOWN: "runtime.shutdown",
  RELAUNCHING: "runtime.relaunching",
  HOST_HANDLER: "runtime.hostHandler",
  EVENT: "runtime.event",
  SLEEP: "runtime.sleep",
  SLEEP_CANCEL: "runtime.sleepCancel",
} as const;

export type RuntimeSleepTicket = {
  wakeAt: number | null;
  zoneSensitive?: boolean;
  resume?: RuntimeSleepResume;
};

/**
 * How an update going in by itself asks whether the worker can be replaced. `look`: is there a gap between the tasks'
 * steps (asked before the update is built)? `take`: hold it, the update goes in now.
 */
export type UpdatePatience = "look" | "take";

export type HeldSocketOp =
  | { op: "open"; id: string; url: string; protocols: string[] }
  | { op: "send"; id: string; data: string }
  | { op: "close"; id: string; code?: number; reason?: string };

export type HeldSocketEvent =
  | { id: string; kind: "open" }
  | { id: string; kind: "message"; data: string }
  | { id: string; kind: "close"; code: number; reason: string }
  | { id: string; kind: "error"; message: string };

export type RuntimeSleepResume = {
  placement?: unknown;
  carry?: Record<string, unknown>;
};

export type RuntimeSleepRequest = {
  ticket: RuntimeSleepTicket;
};

export type RuntimeSleepAnswer = {
  accept: boolean;
};

export type RuntimeClientSleepAttach = {
  capable: true;
  heldSockets?: string[];
  config?: RuntimeConfigureParams;
  resume?: RuntimeSleepResume;
};

export type RuntimeClientAttachParams = {
  initializeParams: Omit<RuntimeInitializeParams, "protocolVersion">;
  disableLocalScheduler?: boolean;
  sleep?: RuntimeClientSleepAttach;
};

