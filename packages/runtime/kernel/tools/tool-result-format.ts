import { shownCallParts, type CodeShownCall } from "@stella/contracts/code-nested-tools";
import { textFromUnknown } from "../agent-runtime/shared.js";
import {
  sanitizeToolError,
  sanitizeToolResult,
  sanitizeToolVisibleText,
  TOOL_RESULT_SANITIZED,
} from "./safety.js";
import type { ToolResult } from "./types.js";

export const formatToolResult = (
  toolResult: ToolResult,
  resultAsDetails: boolean,
): { text: string; details: unknown } => {
  const preSanitized =
    (toolResult as { [TOOL_RESULT_SANITIZED]?: boolean })[
      TOOL_RESULT_SANITIZED
    ] === true;
  if (toolResult.error) {
    const error = sanitizeToolError(toolResult.error);
    return {
      text: `Error: ${error}`,
      details:
        toolResult.details !== undefined
          ? preSanitized
            ? toolResult.details
            : sanitizeToolResult(toolResult.details)
          : { error },
    };
  }
  const result = preSanitized
    ? toolResult.result
    : sanitizeToolResult(toolResult.result);
  const text =
    typeof result === "string"
      ? result
      : sanitizeToolVisibleText(textFromUnknown(result));
  const details =
    toolResult.details !== undefined
      ? preSanitized
        ? toolResult.details
        : sanitizeToolResult(toolResult.details)
      : resultAsDetails
        ? result
        : undefined;
  return { text, details };
};

export const codeShownCall = (
  id: string,
  toolName: string,
  args: Record<string, unknown>,
  toolResult: ToolResult,
): CodeShownCall => {
  const { text, details: formatted } = formatToolResult(toolResult, true);
  const shown = shownCallParts(toolName, args, formatted);
  const details = shown.details;
  return {
    id,
    toolName,
    args: sanitizeToolResult(shown.args),
    text,
    ...(details !== undefined ? { details } : {}),
    ...(toolResult.error ? { isError: true as const } : {}),
  };
};
