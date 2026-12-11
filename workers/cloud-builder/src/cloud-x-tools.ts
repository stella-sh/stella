import type { TSchema } from "@sinclair/typebox";
import { rpcErrorStatus } from "@stella/contracts/backend/protocol";
import {
  X_TOOL_SPECS,
  xToolOperation,
  xToolOutcome,
  type XApiOperation,
} from "@stella/contracts/native-api-tools";
import type { CloudCodeSourceAgentTool } from "./cloud-code-tool.js";
import { RpcError } from "./owner-store/errors.js";

type OwnerInternal = (name: string, args: unknown) => Promise<unknown>;

const X_CALLS: Record<XApiOperation["op"], string> = {
  connectUrl: "x.connectUrl",
  finishConnect: "x.finishConnect",
  connections: "x.connections",
  request: "x.request",
};

const runOperation = async (
  ownerInternal: OwnerInternal,
  operation: XApiOperation,
): Promise<{ status: number; body: unknown }> => {
  const { op, ...args } = operation;
  try {
    const value = await ownerInternal(X_CALLS[op], args);
    if (op !== "request") return { status: 200, body: value };
    const { status, payload } = value as { status: number; payload: unknown };
    return { status, body: payload };
  } catch (error) {
    if (error instanceof RpcError)
      return {
        status: rpcErrorStatus(error.code),
        body: { error: error.message, code: error.code },
      };
    throw error;
  }
};

const LABELS: Record<string, [string, string]> = {
  x_search: ["Search X", "Searching X"],
  x_read: ["Read X post", "Reading X post"],
  x_post: ["Post to X", "Posting to X"],
  x_request: ["Call X API", "Calling X"],
  x_status: ["Check X connection", "Checking X"],
  x_connect: ["Connect X", "Connecting X"],
};

export const createCloudXTools = (
  ownerInternal: OwnerInternal,
): CloudCodeSourceAgentTool[] =>
  X_TOOL_SPECS.map((spec) => ({
    name: spec.name,
    description: spec.description,
    parameters: spec.parameters as unknown as TSchema,
    replay: spec.replay,
    demoted: { searchTerms: spec.searchTerms, namespace: spec.namespace },
    label: LABELS[spec.name]?.[0] ?? spec.name,
    workingText: LABELS[spec.name]?.[1] ?? spec.name,
    execute: async (_toolCallId, params) => {
      const built = xToolOperation(
        spec.name,
        (params ?? {}) as Record<string, unknown>,
      );
      if ("error" in built)
        return {
          content: [{ type: "text", text: built.error }],
          details: { error: built.error },
          isError: true,
        };
      const outcome = xToolOutcome(
        spec.name,
        await runOperation(ownerInternal, built.operation),
      );
      if ("error" in outcome) {
        return {
          content: [{ type: "text", text: outcome.error }],
          details: { error: outcome.error },
          isError: true,
        };
      }
      return {
        content: [{ type: "text", text: JSON.stringify(outcome.result) }],
        details: outcome.result,
      };
    },
  }));
