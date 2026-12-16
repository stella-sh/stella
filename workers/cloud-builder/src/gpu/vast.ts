import { Buffer } from "node:buffer";
import { usdToMicroCents } from "@stella/contracts/billing-tariffs";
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

const IMAGE = "pytorch/pytorch:2.8.0-cuda12.8-cudnn9-runtime";
const PREFIX = "stella-gpu-proto-";
const LABEL = /^stella-gpu-proto-[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
function label(jobId: string) {
  const name = PREFIX + jobId;
  if (!LABEL.test(name)) throw new Error("Invalid GPU job ID");
  return name;
}
const validId = (value: number) => Number.isSafeInteger(value) && value > 0;

type Ask = {
  id: number;
  machine_id: number;
  rentable: boolean;
  rented: boolean;
  is_bid: boolean;
  verification: string;
  hosting_type: number;
  geolocation: string;
  reliability: number;
  cpu_arch: string;
  cpu_cores_effective: number;
  cpu_ram: number;
  gpu_arch: string;
  gpu_name: string;
  gpu_ram: number;
  num_gpus: number;
  cuda_max_good: number;
  compute_cap: number;
  disk_space: number;
  direct_port_count: number;
  inet_up: number;
  inet_down: number;
  inet_up_cost: number;
  inet_down_cost: number;
  dph_base: number;
  storage_total_cost: number;
  dph_total: number;
};

type Contract = {
  id: number;
  label: string;
  machine_id: number;
  actual_status: string | null;
  gpu_name: string;
  num_gpus: number;
  image_runtype: string;
  image_uuid: string;
  public_ipaddr: string | null;
  ports: Record<string, { HostPort: string | number }[]> | null;
  disk_space: number;
  dph_total: number;
};

type Summary = Pick<Contract, "id" | "label" | "actual_status" | "gpu_name" | "dph_total">;

function instance(row: Summary): GpuInstance {
  if (!validId(row.id)) throw new Error("Invalid GPU instance ID");
  const status = row.actual_status?.toUpperCase() ?? "LOADING";
  return {
    id: String(row.id),
    name: row.label,
    status: status === "OFFLINE" || status === "UNKNOWN" ? "FAILED" : status,
    gpuTypeId: row.gpu_name ?? null,
    usdPerHour: Number.isFinite(row.dph_total) ? row.dph_total : null,
  };
}

// Port mappings may first appear after the image has finished loading. Never
// use ssh_host/ssh_port (Vast's proxy) or allow extra exposed services.
function isolated(row: Contract) {
  return (
    row.image_runtype?.trim() === "args" &&
    row.image_uuid === IMAGE &&
    Object.keys(row.ports ?? {}).every((name) => name === "22/tcp")
  );
}

function directInstance(row: Contract): GpuInstance {
  const info = instance(row);
  const host = row.public_ipaddr;
  const binding = row.ports?.["22/tcp"]?.[0];
  if (!binding || !host) return info;
  const port = Number(binding.HostPort);
  if (!isPublicAddress(host) || !Number.isInteger(port) || port < 1 || port > 65535) {
    return { ...info, status: "FAILED" };
  }
  return { ...info, ssh: { host, port } };
}

class VastNotFound extends Error {}

export class VastProvider implements GpuProvider {
  readonly #apiKey: GpuCredential;

  constructor(apiKey: GpuCredential) {
    this.#apiKey = apiKey;
  }

  async #request<T>(path: string, method: "GET" | "PUT" | "DELETE" = "GET", body?: string): Promise<T> {
    // Neither the provider's body nor a parser error is safe to log: an
    // instance's arguments may include the single-lease SSH host identity.
    const response = await fetch(`https://console.vast.ai/api/${path}`, {
      method,
      headers: { authorization: `Bearer ${await providerToken(this.#apiKey)}`, "content-type": "application/json" },
      redirect: "manual",
      cache: "no-store",
      signal: AbortSignal.timeout(method === "PUT" ? 30_000 : 10_000),
      body,
    }).catch(() => {
      throw new Error("Vast GPU provider unavailable");
    });
    if (response.status === 404) throw new VastNotFound("Vast GPU resource not found");
    if (!response.ok) throw new Error(`Vast GPU provider error (${response.status})`);
    return response.json<T>().catch(() => {
      throw new Error("Invalid Vast GPU response");
    });
  }

  offers(needs: GpuNeeds = {}) {
    return this.#catalog(needs);
  }

  async #catalog(needs: GpuNeeds, machineId?: number): Promise<GpuOffer[]> {
    const gpuCount = needs.gpuCount ?? 1;
    // Explicit disk requests are for usable space, not filesystem metadata.
    const diskGb = Math.max(30, Math.ceil((needs.diskGb ?? 0) * 1.05));
    const country = needs.region?.toUpperCase();
    const query = {
      type: "on-demand",
      verified: { eq: true },
      rentable: { eq: true },
      rented: { eq: false },
      cpu_arch: { eq: "amd64" },
      gpu_arch: { eq: "nvidia" },
      cuda_max_good: { gte: 12.8 },
      // PyTorch 2.8 cu128 only ships kernels for sm_70 and newer.
      compute_cap: { gte: 700 },
      num_gpus: { eq: gpuCount },
      direct_port_count: { gte: 1 },
      disk_space: { gte: diskGb },
      allocated_storage: diskGb,
      // Network usage is not in dph_total. A fixed hourly rate is only safe
      // when the host charges nothing for either direction of traffic.
      inet_down_cost: { eq: 0 },
      inet_up_cost: { eq: 0 },
      ...(country && { geolocation: { in: [country] } }),
      ...(needs.secure && { datacenter: { eq: true } }),
      ...(machineId && { machine_id: { eq: machineId } }),
      // No cache hint in the API. Prefer faster image pulls among equal prices.
      order: [
        ["dph_total", "asc"],
        ["inet_down", "desc"],
        ["disk_bw", "desc"],
      ],
      limit: 500,
    };
    const { offers } = await this.#request<{ offers: Ask[] }>(
      `v0/bundles/?q=${encodeURIComponent(JSON.stringify(query))}`,
    );
    const results: GpuOffer[] = [];
    for (const ask of offers) {
      const region = /(?:^|,\s*)([A-Z]{2})$/.exec(ask.geolocation)?.[1];
      const secure = ask.hosting_type === 1;
      // The API already apportions CPU threads and RAM by GPU share. GPU RAM
      // is per card in MiB, slightly below nominal capacity on many models.
      const vramGb = Math.round(ask.gpu_ram / 1024);
      const cpuCores = Math.floor(ask.cpu_cores_effective);
      const ramGb = Math.floor((ask.cpu_ram * 1024 ** 2) / 1e9);
      const networkMbps = Math.floor(Math.min(ask.inet_down, ask.inet_up));
      const { dph_base: computeUsdPerHour, storage_total_cost: diskUsdPerHour, dph_total: usdPerHour } = ask;
      if (
        !validId(ask.id) ||
        !validId(ask.machine_id) ||
        (machineId && ask.machine_id !== machineId) ||
        ask.rentable !== true ||
        ask.rented !== false ||
        ask.is_bid !== false ||
        ask.verification !== "verified" ||
        ask.cpu_arch !== "amd64" ||
        ask.gpu_arch !== "nvidia" ||
        !(ask.cuda_max_good >= 12.8) ||
        !(ask.compute_cap >= 700) ||
        !region ||
        (country && region !== country) ||
        (needs.secure && !secure) ||
        !ask.gpu_name ||
        (needs.gpuTypeId && !ask.gpu_name.toLowerCase().includes(needs.gpuTypeId.toLowerCase())) ||
        ask.num_gpus !== gpuCount ||
        !(ask.direct_port_count >= 1) ||
        !(vramGb >= (needs.minVramGb ?? 1)) ||
        !(ask.disk_space >= diskGb) ||
        !(cpuCores >= (needs.minCpuCores ?? 1)) ||
        !(ramGb >= (needs.minRamGb ?? 1)) ||
        !Number.isFinite(ask.reliability) ||
        ask.reliability < (needs.minReliability ?? 0) ||
        ask.reliability > 1 ||
        !(networkMbps >= (needs.minNetworkMbps ?? 1)) ||
        ask.inet_up_cost !== 0 ||
        ask.inet_down_cost !== 0 ||
        ![computeUsdPerHour, diskUsdPerHour, usdPerHour].every(Number.isFinite) ||
        computeUsdPerHour <= 0 ||
        diskUsdPerHour < 0 ||
        Math.abs(usdPerHour - computeUsdPerHour - diskUsdPerHour) > 1e-8
      )
        continue;
      results.push({
        provider: "vast",
        offerId: `vast:${ask.machine_id}:${ask.id}`,
        needs,
        gpuTypeId: ask.gpu_name,
        gpuCount,
        vramGb,
        cpuCores,
        ramGb,
        diskGb,
        region,
        reliability: ask.reliability,
        networkMbps,
        secure,
        computeUsdPerHour,
        diskUsdPerHour,
        usdPerHour,
      });
    }
    return results.sort((a, b) => a.usdPerHour - b.usdPerHour || b.vramGb - a.vramGb);
  }

  async charges(day: number) {
    const start = day / 1000;
    const query = new URLSearchParams({
      select_filters: JSON.stringify({ day: { gte: start, lte: start + 86_399 } }),
      limit: "500",
    });
    const instances = new Map<string, { attempt?: string; cost: number }>();
    let total: number | undefined;
    let count = 0;
    let cost = 0;
    for (;;) {
      const page = await this.#request<{
        success: boolean;
        total: number;
        count: number;
        results: { start: number; end: number; type: string; source: string; amount: number; metadata?: { label?: string } }[];
        next_token: string | null;
      }>(`v0/charges/?${query}`);
      total ??= page.total;
      if (
        !page.success || !Number.isSafeInteger(total) || page.total !== total ||
        !Array.isArray(page.results) || page.results.length !== page.count
      ) throw new Error("Invalid Vast charges");
      // A top-level charge includes its GPU, disk and bandwidth items.
      for (const row of page.results) {
        const amount = usdToMicroCents(row.amount);
        if (
          row.start !== start || row.end !== start || !Number.isFinite(row.amount) ||
          !Number.isSafeInteger(amount) || amount < 0 || !Number.isSafeInteger(cost + amount)
        ) throw new Error("Invalid Vast charge");
        cost += amount;
        if (row.type !== "instance") continue;
        const id = /^instance-([1-9]\d*)$/.exec(row.source)?.[1];
        if (!id || instances.has(id)) throw new Error("Ambiguous Vast instance charge");
        const name = row.metadata?.label;
        const attempt = name && LABEL.test(name) ? name.slice(PREFIX.length) : undefined;
        instances.set(id, { attempt, cost: amount });
      }
      count += page.count;
      if (page.next_token === null && count === total) return { instances, cost };
      if (!page.next_token || !page.count || count >= total || page.next_token === query.get("after_token"))
        throw new Error("Incomplete Vast charges");
      query.set("after_token", page.next_token);
    }
  }

  async list(jobId?: string): Promise<GpuInstance[]> {
    const name = jobId === undefined ? undefined : label(jobId);
    // Exact label filters work; range filters on labels can silently omit
    // running contracts. For a prefix audit, page metadata and filter locally.
    const query = new URLSearchParams({
      select_filters: JSON.stringify(name ? { label: { eq: name } } : {}),
      select_cols: JSON.stringify(["id", "label", "actual_status", "gpu_name", "dph_total"]),
    });
    const result: GpuInstance[] = [];
    for (;;) {
      const page = await this.#request<{
        success: boolean;
        instances: Summary[];
        next_token: string | null;
      }>(`v1/instances/?${query}`);
      if (!page.success || !Array.isArray(page.instances)) throw new Error("Invalid Vast GPU instance list");
      for (const row of page.instances) {
        if (LABEL.test(row.label) && (!name || name === row.label)) result.push(instance(row));
      }
      if (page.next_token === null) return result;
      if (!page.next_token || page.next_token === query.get("after_token"))
        throw new Error("Incomplete Vast GPU instance list");
      query.set("after_token", page.next_token);
    }
  }

  async #read(jobId: string, id: string): Promise<Contract | null> {
    const name = label(jobId);
    if (!validId(Number(id)) || String(Number(id)) !== id) throw new Error("Invalid GPU instance ID");
    const { instances: row } = await this.#request<{ instances: Contract | null }>(
      `v0/instances/${id}/?owner=me`,
    ).catch((error: unknown) => {
      if (error instanceof VastNotFound) return { instances: null };
      throw error;
    });
    if (row === null) {
      // A missing detail endpoint alone doesn't prove the lease is gone.
      if ((await this.list(jobId)).some((m) => m.id === id)) throw new Error("Vast GPU status not yet available");
      return null;
    }
    if (!row || String(row.id) !== id || row.label !== name) throw new Error("GPU instance ownership mismatch");
    return row;
  }

  async get(jobId: string, id: string): Promise<GpuInstance | null> {
    const row = await this.#read(jobId, id);
    if (!row) return null;
    return isolated(row) ? directInstance(row) : { ...instance(row), status: "FAILED" };
  }

  async create(jobId: string, quoted: GpuOffer, bootstrap: string): Promise<GpuInstance> {
    const name = label(jobId);
    const match = /^vast:(\d+):(\d+)$/.exec(quoted.offerId);
    if (!match || quoted.provider !== "vast") throw new Error("Invalid Vast GPU quote");
    const machineId = Number(match[1]);
    const packed = Buffer.from(gzipSync(bootstrap)).toString("base64");
    if (!bootstrap.trim() || packed.length > 32 * 1024) throw new Error("Invalid GPU bootstrap size");
    // Vast rotates the ask ID between identical GPUs on the same machine,
    // even for consecutive requests. Refresh the machine-scoped ask, not the
    // stale ID. Revalidate the hardware and rate before the one allocation.
    const offers = await this.#catalog(quoted.needs, machineId).catch(() => {
      throw new GpuNotSubmitted("Vast GPU quote refresh failed");
    });
    const fresh = offers.find((o) => o.offerId === quoted.offerId) ?? offers[0];
    // Live reliability and throughput can fluctuate; the refreshed offer must
    // still pass both thresholds and match the quoted machine and fixed rates.
    if (
      !fresh ||
      fresh.gpuTypeId !== quoted.gpuTypeId ||
      fresh.gpuCount !== quoted.gpuCount ||
      fresh.secure !== quoted.secure ||
      fresh.region !== quoted.region ||
      fresh.diskGb !== quoted.diskGb ||
      fresh.vramGb < quoted.vramGb ||
      fresh.cpuCores < quoted.cpuCores ||
      fresh.ramGb < quoted.ramGb ||
      fresh.usdPerHour !== quoted.usdPerHour ||
      fresh.computeUsdPerHour !== quoted.computeUsdPerHour
    ) {
      throw new GpuNotSubmitted("GPU stock, configuration or price changed; request a new quote");
    }
    const body = JSON.stringify({
      client_id: "me",
      label: name,
      image: IMAGE,
      disk: fresh.diskGb,
      cancel_unavail: true,
      // Vast's CLI encodes -p as an env flag. Publish only the bootstrap's
      // sshd; don't invoke Vast's SSH/Jupyter setup or install account keys.
      // Exec with a clean environment so even /proc/1/environ drops Vast's
      // injected per-instance key. Use an account without saved env secrets.
      runtype: "args",
      env: { "-p 22:22": "1" },
      args: [
        "/usr/bin/env",
        "-i",
        "LANG=C.UTF-8",
        "PATH=/usr/local/nvidia/bin:/usr/local/cuda/bin:/opt/conda/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
        "LD_LIBRARY_PATH=/usr/local/nvidia/lib:/usr/local/nvidia/lib64",
        "python3",
        "-u",
        "-c",
        `import base64,gzip;exec(gzip.decompress(base64.b64decode('${packed}')))`,
      ],
    });
    let id: string;
    try {
      const allocation = await this.#request<{ success: boolean; new_contract: number }>(
        `v0/asks/${fresh.offerId.split(":")[2]}/`,
        "PUT",
        body,
      );
      if (!allocation.success || !validId(allocation.new_contract)) throw new Error("Unconfirmed Vast GPU allocation");
      id = String(allocation.new_contract);
    } catch (error) {
      // Never resubmit after a lost response. The fleet also reconciles late
      // allocations by this exact attempt label after an interrupted request.
      const found = await this.list(jobId);
      if (found.length !== 1) throw error;
      id = found[0].id;
    }
    const row = await this.#read(jobId, id);
    if (!row) throw new Error("Vast GPU allocation not visible");
    if (
      row.machine_id !== machineId ||
      row.gpu_name !== fresh.gpuTypeId ||
      row.num_gpus !== fresh.gpuCount ||
      !isolated(row) ||
      !(row.disk_space >= fresh.diskGb) ||
      !Number.isFinite(row.dph_total) ||
      Math.abs(row.dph_total - fresh.usdPerHour) > 1e-8
    ) {
      await this.destroy(jobId, id);
      throw new Error("Vast GPU allocation differs from quoted terms");
    }
    return directInstance(row);
  }

  async destroy(jobId: string, id: string): Promise<void> {
    if (!(await this.#read(jobId, id))) return;
    // DELETE permanently removes storage, unlike stopping the container.
    // Even a successful acknowledgement is not proof the contract is gone.
    await this.#request(`v0/instances/${id}/`, "DELETE", "{}").catch(() => undefined);
    if (await this.#read(jobId, id)) throw new Error("Vast GPU termination not yet confirmed");
  }
}
