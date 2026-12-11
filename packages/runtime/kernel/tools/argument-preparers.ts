import { EDIT_TOOL_NAME } from "./defs/edit-def.js";
import { prepareEditArguments } from "./edit-text.js";
import {
  EXEC_COMMAND_TOOL_NAME,
  LEGACY_EXEC_COMMAND_TOOL_NAME,
} from "./defs/exec-command-def.js";

export type ToolArgumentPreparer = (args: unknown) => unknown;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === "object" && !Array.isArray(value);

const prepareExecCommandArguments: ToolArgumentPreparer = (args) => {
  if (!isRecord(args) || typeof args.command !== "string" || "cmd" in args) return args;
  const { command, timeout, ...rest } = args;
  return {
    ...rest,
    cmd: command,
    ...(typeof timeout === "number" && !("timeout_ms" in rest) ? { timeout_ms: timeout } : {}),
  };
};

const TOOL_ARGUMENT_PREPARERS: Readonly<Record<string, ToolArgumentPreparer>> =
  {
    [EDIT_TOOL_NAME]: (args) =>
      isRecord(args) ? prepareEditArguments(args) : args,
    [EXEC_COMMAND_TOOL_NAME]: prepareExecCommandArguments,
    [LEGACY_EXEC_COMMAND_TOOL_NAME]: prepareExecCommandArguments,
  };

export const getToolArgumentPreparer = (
  toolName: string,
): ToolArgumentPreparer | undefined =>
  Object.hasOwn(TOOL_ARGUMENT_PREPARERS, toolName)
    ? TOOL_ARGUMENT_PREPARERS[toolName]
    : undefined;
