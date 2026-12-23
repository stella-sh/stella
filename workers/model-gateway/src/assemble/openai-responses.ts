import { frameJson, type SseFrame } from "./sse.js";
import {
  asRecord,
  asString,
  type Assembler,
  type AssembleOutcome,
  type AssemblyProgress,
} from "./types.js";

// OpenAI's terminal event carries the complete `response`, so deltas are never folded.
const TERMINAL_EVENTS = new Set([
  "response.completed",
  "response.failed",
  "response.incomplete",
]);

/**
 * Errors inside a 200 stream that say the host wouldn't or couldn't answer, whatever was asked (access,
 * limits, its own faults): another host may. A refusal of the content or a malformed request isn't one.
 */
const HOST_FAULT_CODES =
  /^(?:permission_denied|user_blocked|insufficient_quota|rate_limit(?:ed|_exceeded)?|server_error|internal(?:_server)?_error|overloaded(?:_error)?|service_(?:unavailable|overloaded)|backend_unavailable|40[1238]|429|5\d\d)$/u;
const hostFault = (error: Record<string, unknown> | null): { providerError?: true } =>
  HOST_FAULT_CODES.test(String(error?.code ?? "")) ? { providerError: true } : {};

/**
 * The failure a finished Responses result reports about itself, if any. A reply
 * cut short (`incomplete`) is still a reply; `failed`, `cancelled` or one that
 * never finished is not.
 */
export const responsesResultFailure = (
  response: Record<string, unknown>,
): { message: string; detail: unknown; final: true; providerError?: true } | null => {
  const status = asString(response.status);
  if (status === undefined || status === "completed" || status === "incomplete") {
    return null;
  }
  const error = asRecord(response.error);
  return {
    message:
      asString(error?.message) ??
      `The model provider ended the response as ${status}.`,
    detail: error ?? { status },
    final: true,
    ...hostFault(error),
  };
};

export const createOpenAIResponsesAssembler = (): Assembler => {
  let terminal: Record<string, unknown> | null = null;
  let error: unknown;

  const push = (frame: SseFrame): void => {
    if (terminal || error !== undefined) return;
    const event = frameJson(frame);
    if (!event) return;
    const type = asString(event.type) ?? frame.event;
    if (type === "error") {
      error = event;
      return;
    }
    if (type && TERMINAL_EVENTS.has(type)) {
      const response = asRecord(event.response);
      if (response) {
        terminal =
          type === "response.failed" && response.status === undefined
            ? { ...response, status: "failed" }
            : response;
      }
      return;
    }
    if (event.error && typeof event.error === "object" && !type) {
      error = event;
    }
  };

  const finish = (): AssembleOutcome => {
    if (error !== undefined) {
      const detail = asRecord(error);
      const inner = asRecord(detail?.error);
      return {
        ok: false,
        message:
          asString(inner?.message) ??
          asString(detail?.message) ??
          "The model provider reported a streaming error.",
        detail: error,
        ...hostFault(inner ?? detail),
      };
    }
    if (!terminal) {
      return {
        ok: false,
        message:
          "The model provider stream ended without a terminal response event.",
        endedEarly: true,
      };
    }
    const failure = responsesResultFailure(terminal);
    if (failure) return { ok: false, ...failure };
    return { ok: true, body: terminal };
  };

  const progress = (): AssemblyProgress =>
    terminal || error !== undefined ? "final" : "open";

  return { push, finish, progress };
};
