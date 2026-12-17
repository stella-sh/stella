import { randomUUID } from "node:crypto";
import path from "node:path";
import { AGENT_IDS } from "@stella/contracts/agent-runtime";
import { BackendClient } from "@stella/contracts/backend/client";
import type { GpuNeeds, GpuRequest, GpuTaskResult } from "@stella/contracts/backend/gpu";
import { sleepUnlessAborted } from "@stella/node-shared/shared/effect-timers.js";
import type { ToolContext, ToolDefinition, ToolHostOptions } from "../types.js";
import { gpuCommands, installGpuKeys, probeGpu, removeGpuKeys, type GpuConnection } from "./gpu-ssh.js";

type GpuOptions = Pick<ToolHostOptions, "getCloudBackendAuth" | "requestGpu" | "mediaFileRoots"> & {
  stellaDataDir: string;
};
type Call = (request: GpuRequest) => Promise<GpuTaskResult>;

const required = (value: unknown, name: string): string => {
  if (typeof value !== "string" || !value.trim() || value.includes("\0")) throw new Error(`Give a valid ${name}.`);
  return value;
};

const positive = (value: unknown, name: string, max = Number.MAX_SAFE_INTEGER): number => {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1 || value > max) {
    throw new Error(`Give a positive integer for ${name}.`);
  }
  return value;
};

const hourlyLimit = (value: unknown) => {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0)
    throw new Error("Give a positive hourly limit in US cents.");
  return value;
};

const failure = (reply: GpuTaskResult) => new Error(reply.message || reply.reason || `GPU: ${reply.status}.`);

const forTask = (options: GpuOptions, context: ToolContext, signal?: AbortSignal): Call => {
  const { agentId: threadId, conversationId } = context;
  if (context.agentType !== AGENT_IDS.GENERAL || !threadId || !conversationId)
    throw new Error("GPUs are for tasks only.");
  return async (request) => {
    signal?.throwIfAborted();
    if (options.requestGpu) {
      const response = await options.requestGpu(request, signal);
      const body = response.body as (GpuTaskResult & { error?: string }) | null;
      if (response.status !== 200 || !body?.status)
        throw new Error(body?.error || `GPU request failed (${response.status}).`);
      return body;
    }
    const auth = options.getCloudBackendAuth?.();
    if (!auth) throw new Error("Sign in to Stella to use cloud GPUs.");
    const client = new BackendClient({ baseUrl: auth.baseUrl, getToken: async () => auth.authToken });
    try {
      return await client.call(
        "gpu.task",
        { ...request, conversationId, threadId },
        {
          ...(signal ? { signal } : {}),
          timeoutMs: 30_000,
          idempotent: false,
        },
      );
    } finally {
      client.dispose();
    }
  };
};

const run = async (options: GpuOptions, args: Record<string, unknown>, context: ToolContext, signal?: AbortSignal) => {
  const call = forTask(options, context, signal);
  const drive = options.mediaFileRoots?.drive ?? path.join(options.stellaDataDir, "drive");
  const { action } = args;
  const needs = args.needs === undefined ? {} : { needs: args.needs as GpuNeeds };
  let request: GpuRequest;
  if (action === "list") request = { action, ...needs };
  else if (action === "rent") {
    request = {
      action,
      offerId: required(args.offerId, "offerId from list"),
      requestId: randomUUID(),
      ...needs,
      ...(args.capCents !== undefined ? { capCents: positive(args.capCents, "capCents") } : {}),
      ...(args.maxCentsPerHour !== undefined ? { maxCentsPerHour: hourlyLimit(args.maxCentsPerHour) } : {}),
    };
  } else if (action === "status") {
    request = { action, ...(args.leaseId !== undefined ? { leaseId: required(args.leaseId, "leaseId") } : {}) };
  } else if (action === "stop") request = { action, leaseId: required(args.leaseId, "leaseId") };
  else throw new Error("Unknown GPU action.");

  const deadline = Date.now() + (action === "stop" ? 3 : 40) * 60_000;
  let id = "leaseId" in request ? request.leaseId : undefined;
  const clear = async () => {
    if (id) await removeGpuKeys(context, drive, id).catch(() => undefined);
  };
  let reply: GpuTaskResult;
  try {
    reply = await call(request);
  } catch (error) {
    if (action !== "rent" && action !== "stop") throw error;
    throw new Error("GPU request interrupted. Check status before retrying; a rental may still be billing.");
  }
  id ??= reply.leaseId;
  let follow = action === "rent";
  let connection: GpuConnection | undefined;
  for (;;) {
    const { ssh, probeAttempt, ...info } = reply;
    if (id && reply.leaseId && reply.leaseId !== id) throw new Error("GPU lease changed unexpectedly.");
    if (action === "stop" || ["failed", "stopped", "idle", "stopping"].includes(info.status)) await clear();
    if (info.status === "failed" && action !== "status") throw failure(info);
    if (Date.now() >= deadline) throw new Error(`GPU ${id} is still ${info.status}. Check status before retrying.`);
    if (info.status === "starting" && id && ssh && probeAttempt && action !== "stop") {
      follow = true;
      connection = await installGpuKeys(context, drive, id, ssh);
      try {
        const health = await probeGpu(context, connection, signal);
        reply = await call({
          action: "status",
          leaseId: id,
          probe: { attempt: probeAttempt, ok: !!health, ...(health ? { health } : {}) },
        });
      } finally {
        if (reply.status !== "running") {
          await clear();
          connection = undefined;
        }
      }
      continue;
    }
    if ((follow && info.status === "starting") || (action === "stop" && info.status === "stopping")) {
      if (!id) throw new Error("Missing GPU lease ID.");
      await sleepUnlessAborted(2_000, signal);
      reply = await call({ action: "status", leaseId: id });
      continue;
    }
    if (action === "stop" && info.status !== "stopped" && info.status !== "idle") throw failure(info);
    if (info.status === "running" && id && action !== "stop") {
      if (ssh) connection = await installGpuKeys(context, drive, id, ssh);
      if (connection) return { ...info, leaseId: id, ssh: connection, commands: gpuCommands(connection) };
    }
    if (action === "rent") throw failure(info);
    return info;
  }
};

export const createGpuTool = (options: GpuOptions): ToolDefinition => ({
  name: "gpu",
  label: "Cloud GPU",
  description:
    "Cloud GPUs billed to Stella usage. Follow the user’s spending instructions. List with needs, cheapest first. Prefer Vast when it fits; fall back to RunPod for stock or reliability. Use a 5090 only when needed. Use secure datacenters for sensitive work. Rent the smallest suitable offer by offerId (valid 5 min); waits for pinned SSH and hardware verification. Status without leaseId lists rentals and spend. Only the renting task can retrieve fresh SSH access via status with leaseId. Use the returned commands with sh: scp or rsync your input folder, run the job via ssh in tmux under /workspace, then rsync results back. Never print, share or copy the key or .stella-gpu folder. Storage is temporary; pull results before stopping. Always call tools.gpu({action:'stop', leaseId}) in a finally block when done; billing continues after the task ends.",
  agentTypes: [AGENT_IDS.GENERAL],
  demoted: { searchTerms: ["GPU", "CUDA", "accelerator", "training", "rent", "compute", "RunPod", "Vast"] },
  replay: "unsafe",
  parameters: {
    type: "object",
    properties: {
      action: { type: "string", enum: ["list", "rent", "status", "stop"] },
      needs: {
        type: "object",
        description: "Offer filters for list. Omit on rent or repeat unchanged.",
        properties: {
          gpuTypeId: { type: "string" },
          minVramGb: { type: "integer", minimum: 1, description: "Per GPU." },
          gpuCount: { type: "integer", minimum: 1, maximum: 16 },
          minCpuCores: { type: "integer", minimum: 1 },
          minRamGb: { type: "integer", minimum: 1 },
          diskGb: { type: "integer", minimum: 1 },
          region: { type: "string", description: "Two-letter country code, e.g. US." },
          minReliability: { type: "number", minimum: 0, maximum: 1 },
          minNetworkMbps: { type: "integer", minimum: 1 },
          resizableBar: { type: "boolean" },
          secure: { type: "boolean", description: "Only secure datacenters." },
        },
        additionalProperties: false,
      },
      offerId: { type: "string" },
      leaseId: { type: "string" },
      capCents: { type: "integer", minimum: 1, description: "Optional maximum total spend in US cents." },
      maxCentsPerHour: {
        type: "number",
        minimum: 0.000001,
        description: "Replacement rate ceiling in US cents (may be fractional); defaults to the quoted rate.",
      },
    },
    required: ["action"],
    additionalProperties: false,
  },
  execute: async (args, context, extras) => {
    try {
      return { result: await run(options, args, context, extras?.signal) };
    } catch (error) {
      return { error: error instanceof Error ? error.message : String(error) };
    }
  },
});
