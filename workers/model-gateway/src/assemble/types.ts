import type { SseFrame } from "./sse.js";

export type AssembleOutcome =
  /** `nativeFinishReason`: the host's own word for why the reply ended, for logs only (not part of the reply). */
  | { ok: true; body: Record<string, unknown>; nativeFinishReason?: string }
  | {
      ok: false;
      message: string;
      detail?: unknown;
      final?: boolean;
      providerError?: boolean;
      endedEarly?: boolean;
    };

export type AssemblyProgress = "open" | "complete" | "final";

export type Assembler = {
  push(frame: SseFrame): void;
  finish(): AssembleOutcome;
  progress(): AssemblyProgress;
};

export const asRecord = (value: unknown): Record<string, unknown> | null =>
  value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;

export const asString = (value: unknown): string | undefined =>
  typeof value === "string" ? value : undefined;
