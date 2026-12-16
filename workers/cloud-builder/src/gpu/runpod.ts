import { Buffer } from "node:buffer";
import { isIP } from "node:net";
import { gzipSync } from "node:zlib";
import { isPublicAddress } from "@stella/views/network";
import {
  GpuNotSubmitted,
  providerToken,
  type GpuCredential,
  type GpuInstance,
  type GpuNeeds,
  type GpuOffer,
  type GpuProvider,
} from "./provider.js";

export const POD_PREFIX = "stella-gpu-proto-";
const POD_NAME = new RegExp(`^${POD_PREFIX}[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$`);
const IMAGE = "pytorch/pytorch:2.8.0-cuda12.8-cudnn9-runtime";
const SSH_PORT = "22/tcp";
const CUDA = "12.8";
const DEFAULT_DISK_GB = 30;
// https://docs.runpod.io/pods/pricing: ephemeral container disk is $0.10/GB/month,
// billed per second while running, separate from the pod's hourly compute cost.
const diskRate = (gb: number) => (gb * 0.1) / (30 * 24);
const podName = (jobId: string) => {
  const name = POD_PREFIX + jobId;
  if (!POD_NAME.test(name)) throw new Error("Invalid GPU job ID");
  return name;
};
const podPath = (id: string) => {
  if (typeof id !== "string" || !/^[a-zA-Z0-9_-]{1,128}$/.test(id)) throw new Error("Invalid GPU instance ID");
  return `/pods/${id}`;
};

// Both Runpod requests use *per GPU* placement minima, but the catalog
// reports the total resources guaranteed on the matching machines.
function placement(needs: GpuNeeds) {
  const count = needs.gpuCount ?? 1;
  return {
    ...(needs.minRamGb && { minRamPerGpu: Math.ceil(needs.minRamGb / count) }),
    ...(needs.minCpuCores && { minVcpuCountPerGpu: Math.ceil(needs.minCpuCores / count) }),
  };
}

type CatalogGpu = {
  id: string;
  manufacturer: string;
  memory: number;
  secure: boolean;
  availability: string;
  community: boolean;
  minVcpuCount: number;
  minRam: number;
  dataCenters?: { id: string }[];
  price: { secure: number; community: number };
};

type Pod = {
  id: string;
  name: string;
  status: string;
  gpu?: { id: string; count: number; vcpuCount: number; memory: number };
  dataCenterId: string;
  cloud: string;
  cost: number;
  disk: number;
  image: string;
  ports: string[];
  runtime?: { ports?: { private: number; type: string; public: number | null; ip: string | null }[] } | null;
  ssh?: { direct?: { host: string; port: number } | null };
  mounts: Record<string, unknown>;
  globalNetworking: { enabled: boolean };
  restarts: { policy: string; terminateOnExit: boolean };
};

// Parsing failures must not include payload excerpts (a command or env).
async function providerJson<T>(response: Response): Promise<T> {
  try {
    return await response.json<T>();
  } catch {
    throw new Error("Invalid GPU provider response");
  }
}

function onlySshPort(pod: Pod) {
  return Array.isArray(pod.ports) && pod.ports.length === 1 && pod.ports[0] === SSH_PORT;
}

// Runpod v2 exposes public TCP mappings on the individual pod GET, not
// the list. A stopped pod can retain a stale mapping. Never use ssh.proxy
// or a provider-supplied command: the lease's own sshd owns this port.
function directSsh(pod: Pod) {
  if (pod.status !== "RUNNING" || !onlySshPort(pod)) return;
  const mapping = pod.runtime?.ports?.find((p) => p.private === 22 && p.type?.toLowerCase() === "tcp");
  const endpoint = mapping?.ip && mapping.public ? { host: mapping.ip, port: mapping.public } : pod.ssh?.direct;
  if (!endpoint) return;
  const { host, port } = endpoint;
  if (typeof host !== "string" || host.includes("%") || !isIP(host) || !isPublicAddress(host)) return;
  if (!Number.isInteger(port) || port < 1 || port > 65535) return;
  return { host, port };
}

function instance(pod: Pod): GpuInstance {
  podPath(pod.id);
  return {
    id: pod.id,
    name: pod.name,
    status: pod.status,
    ssh: directSsh(pod),
    gpuTypeId: pod.gpu?.id ?? null,
    usdPerHour: Number.isFinite(pod.cost) && Number.isInteger(pod.disk) ? pod.cost + diskRate(pod.disk) : null,
  };
}

function matches(pod: Pod, offer: GpuOffer, dataCenterIds?: string[]) {
  return (
    pod.cloud === (offer.secure ? "SECURE" : "COMMUNITY") &&
    pod.gpu?.id === offer.gpuTypeId &&
    pod.gpu.count === offer.gpuCount &&
    pod.gpu.vcpuCount >= offer.cpuCores &&
    pod.gpu.memory >= offer.ramGb &&
    (!dataCenterIds || dataCenterIds.includes(pod.dataCenterId)) &&
    Math.abs(pod.cost - offer.computeUsdPerHour) < 1e-8 &&
    pod.disk === offer.diskGb &&
    pod.image === IMAGE &&
    onlySshPort(pod) &&
    pod.mounts != null &&
    Object.values(pod.mounts).every((mount) => mount == null || (Array.isArray(mount) && !mount.length)) &&
    pod.globalNetworking?.enabled === false &&
    pod.restarts?.policy === "NEVER" &&
    pod.restarts.terminateOnExit === true
  );
}

export class RunPodProvider implements GpuProvider {
  readonly #apiKey: GpuCredential;

  constructor(apiKey: GpuCredential) {
    this.#apiKey = apiKey;
  }

  async #request(path: string, method: "GET" | "POST" | "DELETE" = "GET", body?: string) {
    // Never forward bearer credentials on redirects or expose response bodies:
    // a pod's command can contain a job-scoped bootstrap capability.
    const response = await fetch(`https://api.runpod.io/v2${path}`, {
      method,
      headers: { authorization: `Bearer ${await providerToken(this.#apiKey)}`, "content-type": "application/json" },
      redirect: "manual",
      cache: "no-store",
      signal: AbortSignal.timeout(method === "POST" ? 30_000 : 10_000),
      body,
    });
    if (!response.ok) await response.body?.cancel();
    return response;
  }

  async offers(needs: GpuNeeds = {}): Promise<GpuOffer[]> {
    const clouds = needs.secure ? [true] : [true, false];
    const catalogs = await Promise.all(clouds.map((secure) => this.#catalog(needs, secure)));
    return catalogs
      .flat()
      .map(({ offer }) => offer)
      .sort((a, b) => a.usdPerHour - b.usdPerHour || a.vramGb - b.vramGb);
  }

  async #catalog(needs: GpuNeeds, secure: boolean): Promise<{ offer: GpuOffer; dataCenterIds?: string[] }[]> {
    // Runpod doesn't publish a reliability score. Bandwidth and BAR size,
    // unlike past reliability, can be measured by the bootstrap before use.
    if (needs.minReliability || (needs.secure && !secure)) return [];
    const gpuCount = needs.gpuCount ?? 1;
    const diskGb = needs.diskGb ? Math.max(DEFAULT_DISK_GB, Math.ceil(needs.diskGb * 1.05)) : DEFAULT_DISK_GB;
    // Impossible placement filters would fail the entire catalog request.
    if ((needs.minCpuCores ?? 0) > 4096 * gpuCount || (needs.minRamGb ?? 0) > 65536 * gpuCount) return [];
    const region = needs.region?.toUpperCase();
    const tier = secure ? "secure" : "community";
    const query = new URLSearchParams({
      include: "AVAILABILITY",
      product: "POD",
      count: String(gpuCount),
      cloud: tier.toUpperCase(),
      minCudaVersion: CUDA,
    });
    if (region) query.set("countryCodes", region);
    for (const [key, value] of Object.entries(placement(needs))) query.set(key, String(value));
    const response = await this.#request(`/catalog/gpus?${query}`);
    if (!response.ok) throw new Error(`GPU catalog unavailable (${response.status})`);
    const { gpus } = await providerJson<{ gpus: CatalogGpu[] }>(response);
    const diskUsdPerHour = diskRate(diskGb);
    return gpus.flatMap((gpu) => {
      const computeUsdPerHour = gpu.price[tier] * gpuCount;
      if (
        gpu[tier] !== true ||
        gpu.manufacturer !== "NVIDIA" ||
        gpu.id.includes(" MIG ") ||
        !["LOW", "MEDIUM", "HIGH"].includes(gpu.availability) ||
        !Number.isFinite(computeUsdPerHour) ||
        computeUsdPerHour <= 0 ||
        !Number.isInteger(gpu.memory) ||
        gpu.memory < (needs.minVramGb ?? 1) ||
        !Number.isInteger(gpu.minVcpuCount) ||
        gpu.minVcpuCount < (needs.minCpuCores ?? 1) ||
        !Number.isInteger(gpu.minRam) ||
        gpu.minRam < (needs.minRamGb ?? 1) ||
        (needs.gpuTypeId && !gpu.id.toLowerCase().includes(needs.gpuTypeId.toLowerCase()))
      )
        return [];
      // countryCodes scopes the returned centers. Never let placement fall
      // back to a different country or to unlocated community machines.
      const dataCenterIds = region ? gpu.dataCenters?.map(({ id }) => id) : undefined;
      if (region && !dataCenterIds?.length) return [];
      const offer: GpuOffer = {
        provider: "runpod",
        offerId: `runpod:${tier}:${gpu.id}:${gpuCount}:${diskGb}:${region ?? "any"}`,
        needs,
        gpuTypeId: gpu.id,
        gpuCount,
        vramGb: gpu.memory,
        cpuCores: gpu.minVcpuCount,
        ramGb: gpu.minRam,
        region: region ?? "any",
        reliability: null,
        networkMbps: null,
        secure,
        computeUsdPerHour,
        diskGb,
        diskUsdPerHour,
        usdPerHour: computeUsdPerHour + diskUsdPerHour,
      };
      return [{ offer, dataCenterIds }];
    });
  }

  async list(jobId?: string): Promise<GpuInstance[]> {
    const name = jobId === undefined ? undefined : podName(jobId);
    const instances: GpuInstance[] = [];
    let cursor = "";
    for (;;) {
      const response = await this.#request(cursor ? `/pods?cursor=${encodeURIComponent(cursor)}` : "/pods");
      if (!response.ok) throw new Error(`Cannot list GPU instances (${response.status})`);
      const { pods, pagination } = await providerJson<{
        pods: Pod[];
        pagination: { hasNextPage: boolean; nextCursor: string | null };
      }>(response);
      for (const pod of pods) {
        if (POD_NAME.test(pod.name) && (!name || pod.name === name) && pod.status !== "TERMINATED") {
          instances.push(instance(pod));
        }
      }
      if (pagination.hasNextPage === false) return instances;
      if (!pagination.nextCursor || cursor === pagination.nextCursor) throw new Error("Incomplete GPU instance list");
      cursor = pagination.nextCursor;
    }
  }

  async #read(jobId: string, id: string): Promise<Pod | null> {
    const name = podName(jobId);
    const response = await this.#request(podPath(id));
    if (response.status === 404) return null;
    if (!response.ok) throw new Error(`Cannot verify GPU instance (${response.status})`);
    const pod = await providerJson<Pod>(response);
    if (pod.id !== id || pod.name !== name) throw new Error("GPU instance ownership mismatch");
    return pod.status === "TERMINATED" ? null : pod;
  }

  async get(jobId: string, id: string): Promise<GpuInstance | null> {
    const pod = await this.#read(jobId, id);
    return pod ? instance(pod) : null;
  }

  async create(jobId: string, quoted: GpuOffer, bootstrap: string): Promise<GpuInstance> {
    const name = podName(jobId);
    const packed = Buffer.from(gzipSync(bootstrap)).toString("base64");
    if (!bootstrap.trim() || packed.length > 32 * 1024) throw new Error("Invalid GPU bootstrap size");
    if ((await this.list(jobId)).length) throw new Error("GPU job already allocated");
    const catalog = await this.#catalog(quoted.needs, quoted.secure).catch(() => {
      throw new GpuNotSubmitted("RunPod GPU quote refresh failed");
    });
    const fresh = catalog.find(({ offer }) => offer.offerId === quoted.offerId);
    if (!fresh || (Object.keys(fresh.offer) as (keyof GpuOffer)[]).some((key) => fresh.offer[key] !== quoted[key])) {
      throw new GpuNotSubmitted("GPU stock, configuration or price changed; request a new quote");
    }
    const { offer, dataCenterIds } = fresh;
    const body = JSON.stringify({
      name,
      cloud: offer.secure ? "SECURE" : "COMMUNITY",
      gpu: { id: offer.gpuTypeId, count: offer.gpuCount, minCudaVersion: CUDA, ...placement(offer.needs) },
      dataCenterIds,
      disk: offer.diskGb,
      image: IMAGE,
      // In v2 exposing a TCP port requests its public mapping. startSsh
      // would inject the provider account’s keys, so leave it disabled.
      ports: [SSH_PORT],
      mounts: {},
      startSsh: false,
      startJupyter: false,
      globalNetworking: false,
      env: {},
      // Start with the fixed image's runtime paths only. A clean exec keeps
      // provider-injected keys out of /proc/1/environ and root SSH sessions.
      entrypoint: [
        "/usr/bin/env",
        "-i",
        "HOME=/root",
        "LANG=C.UTF-8",
        "PATH=/usr/local/nvidia/bin:/usr/local/cuda/bin:/opt/conda/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
        "LD_LIBRARY_PATH=/usr/local/nvidia/lib:/usr/local/nvidia/lib64",
        "python3",
        "-u",
        "-c",
      ],
      cmd: [`import gzip,base64;exec(gzip.decompress(base64.b64decode('${packed}')))`],
      restarts: { policy: "NEVER", terminateOnExit: true },
    });

    let id: string;
    try {
      const response = await this.#request("/pods", "POST", body);
      if (response.status !== 201) throw new Error(`GPU allocation failed (${response.status})`);
      const pod = await providerJson<Pod>(response);
      if (pod.name !== name || !pod.id) throw new Error("Unconfirmed GPU allocation");
      id = pod.id;
    } catch (error) {
      // A lost response isn't proof the allocation failed. Never repeat POST.
      const found = await this.list(jobId);
      if (found.length !== 1) throw error;
      id = found[0].id;
    }
    const pod = await this.#read(jobId, id);
    if (!pod) throw new Error("GPU allocation not visible");
    if (!matches(pod, offer, dataCenterIds)) {
      await this.destroy(jobId, id);
      throw new Error("GPU allocation differs from quoted terms");
    }
    return instance(pod);
  }

  async destroy(jobId: string, id: string): Promise<void> {
    if (!(await this.#read(jobId, id))) return;
    // A dropped DELETE response is also ambiguous. Verify by ID, not by an
    // eventually consistent list; leave further reconciliation to the caller.
    await this.#request(podPath(id), "DELETE").catch(() => undefined);
    if (await this.#read(jobId, id)) throw new Error("GPU termination not yet confirmed");
  }
}
