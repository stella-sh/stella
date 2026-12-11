import type { JsonObject, Tool } from "@earendil-works/pi-ai";
import type { HookEmitter } from "../extensions/hook-emitter.js";
import { TOOL_RESULT_SANITIZED } from "./safety.js";
import type { ToolContext, ToolResult } from "./types.js";

type ValidateToolArgumentsFn =
  (typeof import("@earendil-works/pi-ai/utils/validation"))["validateToolArguments"];

let cachedValidateToolArguments: ValidateToolArgumentsFn | undefined;
let toolValidationModule: Promise<ValidateToolArgumentsFn> | undefined;
const loadToolValidation = (): Promise<ValidateToolArgumentsFn> =>
  (toolValidationModule ??= import("@earendil-works/pi-ai/utils/validation").then(
    (mod) => {
      cachedValidateToolArguments = mod.validateToolArguments;
      return mod.validateToolArguments;
    },
  ));

/**
 * A tool's schema as plain JSON Schema, once per schema. pi-ai's validator
 * coerces model-written arguments ("5" for a number) only for plain JSON
 * Schema; the TypeBox schemas Stella's tools declare carry a marker that
 * makes it skip that step.
 */
const plainSchemas = new WeakMap<object, Record<string, unknown>>();
const plainSchema = (schema: Record<string, unknown>): Record<string, unknown> => {
  let plain = plainSchemas.get(schema);
  if (!plain) {
    plain = JSON.parse(JSON.stringify(schema)) as Record<string, unknown>;
    plainSchemas.set(schema, plain);
  }
  return plain;
};

/**
 * A `null` the model wrote for an optional boolean reads as false, as it
 * always has here. pi-ai's validator drops an optional `null` instead, which
 * would turn it into the tool's default: `exec_command`'s `login: null` would
 * start a login shell rather than the plain one Stella has always run.
 */
const nullBooleansAsFalse = (
  args: Record<string, unknown>,
  schema: Record<string, unknown>,
): Record<string, unknown> => {
  const properties = schema.properties as
    | Record<string, { type?: unknown }>
    | undefined;
  if (!properties) return args;
  let coerced: Record<string, unknown> | undefined;
  for (const key in args) {
    if (!Object.hasOwn(args, key)) continue;
    if (args[key] === null && properties[key]?.type === "boolean") {
      coerced ??= { ...args };
      coerced[key] = false;
    }
  }
  return coerced ?? args;
};

export type ToolCallPipelineArgs = {
  toolName: string;
  args: Record<string, unknown>;
  context: ToolContext;
  hookEmitter?: Pick<HookEmitter, "emit"> & Partial<Pick<HookEmitter, "has">>;
  agentType?: string;
  parameters?: Record<string, unknown>;
  prepareArguments?: (args: unknown) => unknown;
  execute: (args: Record<string, unknown>) => Promise<ToolResult>;
};

export const runToolCallPipeline = async (
  call: ToolCallPipelineArgs,
): Promise<ToolResult> => {
  let effectiveArgs = call.args;
  if (call.prepareArguments) {
    const prepared = call.prepareArguments(effectiveArgs);
    if (prepared && typeof prepared === "object" && !Array.isArray(prepared)) {
      effectiveArgs = prepared as Record<string, unknown>;
    }
  }
  if (call.parameters) {
    const validateToolArguments =
      cachedValidateToolArguments ?? (await loadToolValidation());
    try {
      effectiveArgs = validateToolArguments(
        {
          name: call.toolName,
          description: "",
          parameters: plainSchema(call.parameters),
        } as unknown as Tool,
        {
          type: "toolCall",
          id: call.context.requestId ?? "",
          name: call.toolName,
          arguments: nullBooleansAsFalse(
            effectiveArgs,
            call.parameters,
          ) as JsonObject,
        },
      ) as Record<string, unknown>;
    } catch (error) {
      return { error: (error as Error).message };
    }
  }

  const filter = {
    tool: call.toolName,
    ...((call.agentType ?? call.context.agentType)
      ? { agentType: call.agentType ?? call.context.agentType }
      : {}),
  };
  if (call.hookEmitter) {
    const hookResult = await call.hookEmitter.emit(
      "before_tool",
      { tool: call.toolName, args: effectiveArgs, context: call.context },
      filter,
    );
    if (hookResult?.cancel) {
      return {
        error: `Tool blocked: ${hookResult.reason ?? "blocked by hook"}`,
      };
    }
    if (hookResult?.args) {
      effectiveArgs = hookResult.args;
    }
  }

  let toolResult = await call.execute(effectiveArgs);

  if (call.hookEmitter) {
    const mayHaveAfterHook =
      typeof call.hookEmitter.has !== "function" ||
      call.hookEmitter.has("after_tool");
    if (mayHaveAfterHook) {
      const hookResult = await call.hookEmitter.emit(
        "after_tool",
        {
          tool: call.toolName,
          args: effectiveArgs,
          result: toolResult,
          context: call.context,
        },
        filter,
      );
      if (hookResult?.result) {
        toolResult = hookResult.result;
      }
      // Any after_tool hook may mutate toolResult.result/details in place or return a new object;
      // clear TOOL_RESULT_SANITIZED so downstream formatting re-sanitizes the post-hook snapshot.
      if (
        toolResult &&
        typeof toolResult === "object" &&
        Object.hasOwn(toolResult, TOOL_RESULT_SANITIZED)
      ) {
        try {
          delete (toolResult as Record<PropertyKey, unknown>)[
            TOOL_RESULT_SANITIZED
          ];
        } catch {
          toolResult = { ...toolResult };
        }
      }
    }
  }

  return toolResult;
};
