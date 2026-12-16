export const GPU_CHUNK_BYTES = 256 * 1024;

export type GpuNeeds = {
  gpuTypeId?: string;
  minVramGb?: number;
  gpuCount?: number;
  minCpuCores?: number;
  minRamGb?: number;
  diskGb?: number;
  region?: string;
  minReliability?: number;
  minNetworkMbps?: number;
  resizableBar?: boolean;
  secure?: boolean;
};

export type GpuOffer = {
  provider: "runpod" | "vast";
  offerId: string;
  gpuTypeId: string;
  vramGb: number;
  gpuCount: number;
  cpuCores: number;
  ramGb: number;
  diskGb: number;
  region: string;
  reliability: number | null;
  networkMbps: number | null;
  secure: boolean;
  centsPerHour: number;
  needs: GpuNeeds;
};

export type GpuRequest =
  | { action: "list"; needs?: GpuNeeds }
  | { action: "status"; leaseId?: string }
  | { action: "stop"; leaseId: string }
  | {
      action: "rent";
      offerId: string;
      needs?: GpuNeeds;
      capCents?: number;
      maxCentsPerHour?: number;
      requestId: string;
    }
  | { action: "exec"; leaseId: string; command: string; timeoutSec?: number }
  | {
      action: "upload";
      leaseId: string;
      path: string;
      transferId: string;
      offset: number;
      data: string;
      final: boolean;
    }
  | { action: "download"; leaseId: string; path: string; offset: number; limit: number }
  | { action: "result"; leaseId: string; operationId: string };

export type GpuTaskArgs = GpuRequest & { conversationId: string; threadId: string };
export type GpuStatus =
  | "available"
  | "idle"
  | "starting"
  | "running"
  | "pending"
  | "completed"
  | "stopping"
  | "stopped"
  | "failed";

export type GpuRental = {
  leaseId: string;
  provider: GpuOffer["provider"];
  threadId: string;
  machineId?: string;
  instanceId?: string;
  replacements?: number;
  status: GpuStatus;
  gpu: string;
  centsPerHour: number;
  seconds: number;
  chargedUsd: number;
  capCents?: number;
};

export type GpuTaskResult = Partial<GpuRental> & {
  status: GpuStatus;
  message?: string;
  offers?: GpuOffer[];
  rentals?: GpuRental[];
  verified?: boolean;
  health?: {
    networkMbps: number;
    diskGb: number;
    ramGb: number;
    cpuCores: number;
    gpus: string[];
    vramMb?: number[];
    bar1Mb: number[];
  };
  reason?: string;
  deadline?: number;
  operationId?: string;
  data?: string;
  eof?: boolean;
  stdout?: string;
  stderr?: string;
  exitCode?: number;
};

export type GpuCalls = {
  "gpu.task": { args: GpuTaskArgs; result: GpuTaskResult };
};
