import path from "node:path";
import {
  TOOL_RESULT_AUTHORIZED_IMAGES,
  TOOL_RESULT_MEMORY_READ,
  type ToolContext,
  type ToolDefinition,
  type ToolHandler,
  type ToolHandlerExtras,
  type ToolResult,
} from "./types.js";
import {
  createShellState,
  shutdownManagedShells,
} from "./shell.js";
import {
  sanitizeToolError,
  sanitizeToolResult,
  sanitizeToolVisibleText,
  TOOL_RESULT_SANITIZED,
} from "./safety.js";
import {
  redactSecureValues,
  redactSecureValuesInText,
} from "../shared/secure-value-redaction.js";
import { log, logError } from "./utils.js";
import { createExecCommandTool } from "./defs/exec-command.js";
import { createWriteStdinTool } from "./defs/write-stdin.js";
import { applyPatchTool } from "./defs/apply-patch.js";
import { writeTool } from "./defs/write.js";
import { editTool } from "./defs/edit.js";
import { grepTool } from "./defs/grep.js";
import { readTool } from "./defs/read.js";

export type AttachedToolHostOptions = Readonly<{
  stellaAppDir?: string;
  stellaDataDir?: string;
  enableShellShims?: boolean;
  shellsEndWithTurn?: boolean;
  stellaOfficeBinPath?: string;
}>;

export type AttachedWorkspaceToolHost = Readonly<{
  executeTool: (
    toolName: string,
    toolArgs: Record<string, unknown>,
    context: ToolContext,
    signal?: AbortSignal,
    onUpdate?: ToolHandlerExtras["onUpdate"],
    onHeld?: ToolHandlerExtras["onHeld"],
  ) => Promise<ToolResult>;
  shutdown: () => Promise<void>;
}>;

/**
 * Lightweight tool host for cloud attached workspaces (Pi agents): registers
 * only local workspace tools (Bash, write_stdin, Read, Write, Edit, Grep,
 * apply_patch) without loading desktop/browser/REPL/view/connector modules.
 */
export const createAttachedToolHost = (
  options: AttachedToolHostOptions = {},
): AttachedWorkspaceToolHost => {
  const stateRoot = options.stellaDataDir ?? options.stellaAppDir ?? process.cwd();
  const shellState = createShellState(stateRoot, {
    enableShellShims: options.enableShellShims ?? false,
    ...(options.stellaOfficeBinPath
      ? { stellaOfficeBinPath: options.stellaOfficeBinPath }
      : {}),
    ...(options.shellsEndWithTurn ? { shellsEndWithTurn: true } : {}),
  });

  const tools: ToolDefinition[] = [
    createExecCommandTool(shellState),
    createWriteStdinTool(shellState),
    applyPatchTool,
    writeTool,
    editTool,
    grepTool,
    readTool,
  ];
  const handlers: Record<string, ToolHandler> = {};
  for (const tool of tools) {
    handlers[tool.name] = (args, context, extras) =>
      tool.execute(args, context, extras);
  }

  const executeTool: AttachedWorkspaceToolHost["executeTool"] = async (
    toolName,
    toolArgs,
    context,
    signal,
    onUpdate,
    onHeld,
  ) => {
    const extras: ToolHandlerExtras = {
      ...(signal ? { signal } : {}),
      ...(onUpdate ? { onUpdate } : {}),
      ...(onHeld ? { onHeld } : {}),
    };
    log(`Executing attached tool: ${toolName}`, { args: toolArgs, context });

    if (context.executionHost === "sandbox") {
      const workspaceRoot = context.toolWorkspaceRoot?.trim();
      if (!workspaceRoot || !path.isAbsolute(workspaceRoot)) {
        throw new Error(
          "Sandbox tool execution requires an absolute workspace boundary.",
        );
      }
    }

    const handler = handlers[toolName];
    if (!handler) {
      logError(`Unknown attached tool: ${toolName}`);
      return { error: `Unknown tool: ${toolName}` } satisfies ToolResult;
    }

    const startedAt = Date.now();
    try {
      const rawResult = await handler(toolArgs, context, extras);
      const authorizedImages = rawResult[TOOL_RESULT_AUTHORIZED_IMAGES];
      const memoryRead = rawResult[TOOL_RESULT_MEMORY_READ];
      const result = await redactSecureValues(sanitizeToolResult(rawResult));
      if (Object.isExtensible(result)) {
        Object.defineProperty(result, TOOL_RESULT_SANITIZED, {
          configurable: true,
          enumerable: false,
          value: true,
          writable: false,
        });
      }
      if (authorizedImages) {
        Object.defineProperty(result, TOOL_RESULT_AUTHORIZED_IMAGES, {
          configurable: false,
          enumerable: false,
          value: authorizedImages,
          writable: false,
        });
      }
      if (memoryRead) {
        Object.defineProperty(result, TOOL_RESULT_MEMORY_READ, {
          configurable: false,
          enumerable: false,
          value: memoryRead,
          writable: false,
        });
      }
      log(`Attached tool ${toolName} completed in ${Date.now() - startedAt}ms`, {
        hasResult: "result" in result,
        hasError: "error" in result,
      });
      return result;
    } catch (error) {
      const message = await redactSecureValuesInText(
        sanitizeToolError(
          `Tool ${toolName} failed: ${(error as Error).message}`,
        ),
      );
      const stack = await redactSecureValuesInText(
        sanitizeToolVisibleText(String((error as Error)?.stack ?? "")),
      );
      logError(
        `Attached tool ${toolName} threw after ${Date.now() - startedAt}ms: ${message}`,
        stack,
      );
      return { error: message };
    }
  };

  let shutdownPromise: Promise<void> | null = null;
  const shutdown = (): Promise<void> => {
    if (shutdownPromise) return shutdownPromise;
    shutdownPromise = shutdownManagedShells(shellState);
    return shutdownPromise;
  };

  return { executeTool, shutdown };
};
