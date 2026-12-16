import { AGENT_IDS } from "@stella/contracts/agent-runtime";
import { GPU_CHUNK_BYTES, type GpuTaskArgs, type GpuTaskResult } from "@stella/contracts/backend/gpu";
import { boolean, literal, number, object, optional, string, type Parser } from "../owner-store/args.js";
import { RpcError } from "../owner-store/errors.js";
import { enforceOwnerRateLimit } from "../owner-store/rate-limit.js";
import type { OwnerContext, OwnerDomain } from "../owner-store/registry.js";
import { gpuAccess, purgeGpuMeters } from "./billing.js";
import { fleet, settings, GPU_GUARDS } from "./settings.js";

const id = string({ min: 1, max: 128 });
const uuid = string({ pattern: /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/ });
const task = { conversationId: id, threadId: id };
const scoped = { ...task, leaseId: uuid };
const path = string({ min: 1, max: 1024, pattern: /^(?!\/)(?!.*(?:^|\/)\.\.?(?:\/|$))[^\0\\]+$/u });
const offset = number({ int: true, min: 0, max: 2 ** 32 });
const min = optional(number({ int: true, min: 1, max: 100_000 }));
const needs = optional(
  object({
    gpuTypeId: optional(id),
    minVramGb: min,
    gpuCount: optional(number({ int: true, min: 1, max: 16 })),
    minCpuCores: min,
    minRamGb: min,
    diskGb: min,
    region: optional(string({ pattern: /^[A-Za-z]{2}$/ })),
    minReliability: optional(number({ min: 0, max: 1 })),
    minNetworkMbps: min,
    resizableBar: optional(boolean()),
    secure: optional(boolean()),
  }),
);
const parse: Parser<GpuTaskArgs> = (raw) => {
  switch ((raw as { action?: unknown } | null)?.action) {
    case "list":
      return object({ ...task, action: literal("list"), needs })(raw);
    case "rent":
      return object({
        ...task,
        action: literal("rent"),
        requestId: uuid,
        offerId: uuid,
        needs,
        capCents: min,
        maxCentsPerHour: min,
      })(raw);
    case "status":
      return object({ ...task, action: literal("status"), leaseId: optional(uuid) })(raw);
    case "stop":
      return object({ ...scoped, action: literal("stop") })(raw);
    case "exec":
      return object({
        ...scoped,
        action: literal("exec"),
        command: string({ min: 1, max: 32768 }),
        timeoutSec: optional(number({ int: true, min: 1, max: 14400 })),
      })(raw);
    case "upload": {
      const op = object({
        ...scoped,
        action: literal("upload"),
        path,
        offset,
        transferId: uuid,
        final: boolean(),
        data: string({ max: 4 * Math.ceil(GPU_CHUNK_BYTES / 3), pattern: /^[A-Za-z0-9+/]*={0,2}$/ }),
      })(raw);
      const bytes = (op.data.length * 3) / 4 - (op.data.endsWith("==") ? 2 : op.data.endsWith("=") ? 1 : 0);
      if (!Number.isInteger(bytes) || bytes > GPU_CHUNK_BYTES || op.offset + bytes > 2 ** 32)
        throw new RpcError("BAD_REQUEST", "Invalid GPU file chunk.");
      return op;
    }
    case "download":
      return object({
        ...scoped,
        action: literal("download"),
        path,
        offset,
        limit: number({ int: true, min: 1, max: GPU_CHUNK_BYTES }),
      })(raw);
    case "result":
      return object({ ...scoped, action: literal("result"), operationId: uuid })(raw);
    default:
      throw new RpcError("BAD_REQUEST", "Unknown GPU operation.");
  }
};

const handler = async (ctx: OwnerContext, args: GpuTaskArgs): Promise<GpuTaskResult> => {
  if (ctx.crew || args.threadId === AGENT_IDS.ORCHESTRATOR || args.threadId === AGENT_IDS.OFFLINE_RESPONDER) {
    throw new RpcError("FORBIDDEN", "Only a personal task can use a GPU.");
  }
  if (!settings(ctx.env)) return { status: "failed", message: "Cloud GPUs aren't available on this server." };
  if (args.action === "list" || args.action === "rent") {
    enforceOwnerRateLimit(
      ctx.db,
      ctx.now,
      `gpu.${args.action}`,
      GPU_GUARDS[args.action],
      "Wait a moment before requesting another GPU quote.",
    );
  }
  if (args.action === "rent") {
    const access = await gpuAccess(ctx);
    if (!access.allowed) return { status: "failed", message: access.message };
    const { ownerGeneration } = await ctx.host.snapshot();
    return await fleet(ctx.env).rent(ctx.ownerId, ownerGeneration, args);
  }
  return await fleet(ctx.env).task(ctx.ownerId, args);
};

export const gpuDomain: OwnerDomain = {
  name: "gpu",
  purge: purgeGpuMeters,
  calls: { "gpu.task": { scope: "owner", maxBodyBytes: 512 * 1024, parse, handler } },
  internal: { "gpu.task": (ctx, args) => handler(ctx, parse(args)) },
};
