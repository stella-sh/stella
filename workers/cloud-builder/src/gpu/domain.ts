import { AGENT_IDS } from "@stella/contracts/agent-runtime";
import { healthParser } from "./health.js";
import type { GpuTaskArgs, GpuTaskResult } from "@stella/contracts/backend/gpu";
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
        maxCentsPerHour: optional(number({ min: 0.000001, max: 100_000 })),
      })(raw);
    case "status":
      return object({
        ...task,
        action: literal("status"),
        leaseId: optional(uuid),
        probe: optional(object({ attempt: uuid, ok: boolean(), health: optional(healthParser) })),
      })(raw);
    case "stop":
      return object({ ...scoped, action: literal("stop") })(raw);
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
  const generation = args.action === "status" && args.leaseId ? (await ctx.host.snapshot()).ownerGeneration : undefined;
  return await fleet(ctx.env).task(ctx.ownerId, args, generation);
};

export const gpuDomain: OwnerDomain = {
  name: "gpu",
  purge: purgeGpuMeters,
  calls: { "gpu.task": { scope: "owner", maxBodyBytes: 16 * 1024, parse, handler } },
  internal: { "gpu.task": (ctx, args) => handler(ctx, parse(args)) },
};
