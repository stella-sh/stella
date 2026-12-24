import { shownCallParts, type CodeShownCall } from "@stella/contracts/code-nested-tools";
import { textFromUnknown } from "../agent-runtime/shared.js";
import {
  keepValues,
  sanitizeToolError,
  sanitizeToolResult,
  sanitizeToolVisibleText,
  TOOL_RESULT_SANITIZED,
} from "./safety.js";
import { TOOL_RESULT_BROWSER_VALUES, type ToolResult } from "./types.js";

export const formatToolResult = (
  toolResult: ToolResult,
  resultAsDetails: boolean,
): { text: string; details: unknown } => {
  const preSanitized =
    (toolResult as { [TOOL_RESULT_SANITIZED]?: boolean })[
      TOOL_RESULT_SANITIZED
    ] === true;
  const keep = keepValues(toolResult[TOOL_RESULT_BROWSER_VALUES]);
  if (toolResult.error) {
    const error = sanitizeToolError(toolResult.error, keep);
    return {
      text: `Error: ${error}`,
      details:
        toolResult.details !== undefined
          ? preSanitized
            ? toolResult.details
            : sanitizeToolResult(toolResult.details, keep)
          : { error },
    };
  }
  const result = preSanitized
    ? toolResult.result
    : sanitizeToolResult(toolResult.result, keep);
  const text =
    typeof result === "string"
      ? result
      : sanitizeToolVisibleText(textFromUnknown(result), keep);
  const details =
    toolResult.details !== undefined
      ? preSanitized
        ? toolResult.details
        : sanitizeToolResult(toolResult.details, keep)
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
