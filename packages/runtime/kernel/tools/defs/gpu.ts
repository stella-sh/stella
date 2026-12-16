import { randomUUID } from "node:crypto";
import path from "node:path";
import { AGENT_IDS } from "@stella/contracts/agent-runtime";
import { BackendClient } from "@stella/contracts/backend/client";
import type { GpuNeeds, GpuRequest, GpuTaskResult } from "@stella/contracts/backend/gpu";
import { sleepUnlessAborted } from "@stella/node-shared/shared/effect-timers.js";
import type { ToolContext, ToolDefinition, ToolHostOptions } from "../types.js";
import { transferGpuFile } from "./gpu-transfer.js";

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

const operation = async (call: Call, leaseId: string, request: GpuRequest, signal?: AbortSignal) => {
  let reply = await call(request);
  const operationId = reply.operationId;
  const deadline = Date.now() + ((request.action === "exec" ? (request.timeoutSec ?? 600) : 0) + 90) * 1_000;
  let delay = request.action === "exec" ? 250 : 100;
  while (reply.status === "pending") {
    if (!operationId) throw new Error("No operation ID returned for GPU work.");
    if (Date.now() >= deadline)
      throw new Error("GPU operation did not report back. Check status before retrying; it may still be running.");
    await sleepUnlessAborted(delay, signal);
    reply = await call({ action: "result", leaseId, operationId });
    delay = Math.min(delay * 2, 2_000);
  }
  if (reply.status !== "completed") throw failure(reply);
  return reply;
};

const run = async (options: GpuOptions, args: Record<string, unknown>, context: ToolContext, signal?: AbortSignal) => {
  const call = forTask(options, context, signal);
  const { action } = args;
  const needs = args.needs === undefined ? {} : { needs: args.needs as GpuNeeds };
  if (action === "list") {
    const reply = await call({ action, ...needs });
    if (reply.status === "failed") throw failure(reply);
    return reply;
  }
  if (action === "status") {
    return await call({
      action,
      ...(args.leaseId !== undefined ? { leaseId: required(args.leaseId, "leaseId") } : {}),
    });
  }
  if (action === "rent" || action === "stop") {
    const request: GpuRequest =
      action === "stop"
        ? { action, leaseId: required(args.leaseId, "leaseId") }
        : {
            action,
            offerId: required(args.offerId, "offerId from list"),
            requestId: randomUUID(),
            ...needs,
            ...(args.capCents !== undefined ? { capCents: positive(args.capCents, "capCents") } : {}),
            ...(args.maxCentsPerHour !== undefined
              ? { maxCentsPerHour: positive(args.maxCentsPerHour, "maxCentsPerHour") }
              : {}),
          };
    let reply: GpuTaskResult;
    try {
      reply = await call(request);
      const id = request.action === "stop" ? request.leaseId : reply.leaseId;
      const deadline = Date.now() + (action === "rent" ? 40 : 3) * 60_000;
      while (reply.status === (action === "rent" ? "starting" : "stopping")) {
        if (!id) throw new Error("Missing GPU lease ID.");
        if (Date.now() >= deadline) throw new Error(`GPU ${id} is still ${reply.status}.`);
        await sleepUnlessAborted(2_000, signal);
        reply = await call({ action: "status", leaseId: id });
      }
      if (id && !reply.leaseId) reply = { ...reply, leaseId: id };
    } catch (error) {
      throw new Error(
        `${error instanceof Error ? error.message : error} Check GPU status before retrying; a rental may still be billing.`,
      );
    }
    if (action === "rent" ? reply.status !== "running" : reply.status !== "stopped" && reply.status !== "idle") {
      throw failure(reply);
    }
    return reply;
  }
  const leaseId = required(args.leaseId, "leaseId from rent or status");
  const send = (request: GpuRequest) => operation(call, leaseId, request, signal);
  if (action === "exec") {
    const command = required(args.command, "command");
    if (command.length > 32_768) throw new Error("GPU commands can be at most 32768 characters.");
    return await send({
      action,
      leaseId,
      command,
      ...(args.timeoutSec !== undefined ? { timeoutSec: positive(args.timeoutSec, "timeoutSec", 14_400) } : {}),
    });
  }
  if (action === "upload" || action === "download") {
    const drive = options.mediaFileRoots?.drive ?? path.join(options.stellaDataDir, "drive");
    return await transferGpuFile(
      context,
      drive,
      action,
      required(args.localPath, "localPath"),
      required(args.path, "GPU path"),
      leaseId,
      send,
      signal,
    );
  }
  throw new Error("Unknown GPU action.");
};

export const createGpuTool = (options: GpuOptions): ToolDefinition => ({
  name: "gpu",
  label: "Cloud GPU",
  description:
    "Cloud GPUs billed to Stella usage. Follow the user’s spending instructions. List with needs, cheapest first. Use a 5090 only when needed. Use secure datacenters for sensitive work. Rent the smallest suitable offer by offerId (valid 5 min); waits for startup. Use leaseId for exec (command in /workspace; check exitCode), upload/download (localPath and path, one file up to 4 GiB), or stop. Run one operation per GPU at a time. Only the renting task can run commands or transfer files. Status without leaseId lists account rentals and spend; you can stop another task's rental when asked. Download results and stop promptly: storage is temporary and billing continues even after the task ends.",
  agentTypes: [AGENT_IDS.GENERAL],
  demoted: { searchTerms: ["GPU", "CUDA", "accelerator", "training", "rent", "compute", "RunPod", "Vast"] },
  replay: "unsafe",
  parameters: {
    type: "object",
    properties: {
      action: { type: "string", enum: ["list", "rent", "status", "exec", "upload", "download", "stop"] },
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
        type: "integer",
        minimum: 1,
        description: "Replacement rate ceiling; defaults to the quoted rate.",
      },
      command: { type: "string", maxLength: 32_768 },
      timeoutSec: {
        type: "integer",
        minimum: 1,
        maximum: 14_400,
        description: "Command timeout; default 600 seconds.",
      },
      localPath: { type: "string", description: "Task workspace or synced Drive file (also stella://drive/…)." },
      path: { type: "string", maxLength: 1024, description: "GPU file relative to /workspace." },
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
