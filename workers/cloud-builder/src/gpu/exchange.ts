import { GPU_CHUNK_BYTES, type GpuTaskResult } from "@stella/contracts/backend/gpu";
import { sha256Hex } from "../hash.js";
import { readJsonObject } from "../http/body.js";
import { fail, json } from "../http/response.js";
import { array, boolean, number, object, optional, string } from "../owner-store/args.js";
import { fleet, settings } from "./settings.js";
import type { GpuOffer } from "./provider.js";

const uuid = string({ min: 36, max: 36, pattern: /^[a-f0-9-]+$/ });
const metric = number({ min: 0, max: 100_000_000 });
const devices = array(metric, { max: 16 });
const parse = object({
  leaseId: uuid,
  probe: optional(boolean()),
  unhealthy: optional(string({ max: 128 })),
  health: optional(
    object({
      networkMbps: metric,
      diskGb: metric,
      ramGb: metric,
      cpuCores: metric,
      gpus: array(string({ max: 128 }), { max: 16 }),
      bar1Mb: devices,
      vramMb: devices,
    }),
  ),
  operationId: optional(uuid),
  result: optional(
    object({
      data: optional(string({ max: 4 * Math.ceil(GPU_CHUNK_BYTES / 3), pattern: /^[A-Za-z0-9+/]*={0,2}$/ })),
      eof: optional(boolean()),
      stdout: optional(string({ max: 33000 })),
      stderr: optional(string({ max: 33000 })),
      exitCode: optional(number({ int: true })),
      message: optional(string({ max: 512 })),
    }),
  ),
});
export type Exchange = ReturnType<typeof parse>;
export type Health = NonNullable<Exchange["health"]>;
export const healthy = (h: Health, offer: GpuOffer) => {
  const n = offer.needs;
  // Provider labels include different suffixes for memory and form factor.
  // Match the model family even when the CUDA display name omits those.
  const family = /\b[a-z]*[0-9]{2,}/i.exec(offer.gpuTypeId)?.[0].toUpperCase();
  return (
    h.gpus.length === offer.gpuCount &&
    h.gpus.every((name) => !!name && (!family || name.toUpperCase().includes(family))) &&
    h.bar1Mb.length === h.gpus.length &&
    h.vramMb.length === h.gpus.length &&
    h.vramMb.every(
      (mb, i) => mb >= Math.max(n.minVramGb ?? 1, offer.vramGb) * 950 && (!n.resizableBar || h.bar1Mb[i] >= mb * 0.95),
    ) &&
    h.networkMbps >= (n.minNetworkMbps ?? 0.1) &&
    h.cpuCores >= (n.minCpuCores ?? 0.1) &&
    h.ramGb >= (n.minRamGb ?? 0.1) &&
    h.diskGb >= (n.diskGb ?? 1)
  );
};
export const operationResult = (reply: NonNullable<Exchange["result"]>): GpuTaskResult =>
  reply.message ? { status: "failed", message: reply.message } : { status: "completed", ...reply };

export const handleGpuExchange = async (request: Request, env: Cloudflare.Env): Promise<Response> => {
  const token = /^Bearer ([a-f0-9]{64})$/.exec(request.headers.get("authorization") ?? "")?.[1];
  if (request.method !== "POST" || !token || !settings(env)) return fail(404, "Not found");
  const body = await readJsonObject(request, 512 * 1024);
  if (!body.ok) return fail(body.status, body.error);
  let input: Exchange;
  try {
    input = parse(body.value);
  } catch {
    return fail(400, "Invalid GPU callback");
  }
  const answer = await fleet(env).exchange(await sha256Hex(token), input);
  if (answer.probe) {
    const bytes = new Uint8Array(512 * 1024);
    for (let i = 0; i < bytes.length; i += 65536) crypto.getRandomValues(bytes.subarray(i, i + 65536));
    return new Response(bytes, {
      headers: { "cache-control": "no-store", "content-type": "application/octet-stream" },
    });
  }
  return json(answer);
};
