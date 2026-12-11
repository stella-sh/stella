import type { SseFrame } from "./sse.js";

export type AssembleOutcome =
  | { ok: true; body: Record<string, unknown> }
  | {
      ok: false;
      message: string;
      detail?: unknown;
      /** The provider finished and reported this failure, so its usage is final. */
      final?: boolean;
      /** The provider itself reported an error mid-reply (an SSE `error` chunk): nothing usable came back. */
      providerError?: boolean;
      /**
       * The stream closed cleanly before the provider finished the reply (no terminal event):
       * the host dropped it, so nothing usable came back.
       */
      endedEarly?: boolean;
    };

export type Assembler = {
  push(frame: SseFrame): void;
  finish(): AssembleOutcome;
};

export const asRecord = (value: unknown): Record<string, unknown> | null =>
  value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;

export const asString = (value: unknown): string | undefined =>
  typeof value === "string" ? value : undefined;
