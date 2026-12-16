import type { GpuNeeds, GpuOffer as PublicOffer } from "@stella/contracts/backend/gpu";

export type { GpuNeeds };
export type GpuOffer = Omit<PublicOffer, "centsPerHour"> & {
  computeUsdPerHour: number;
  diskUsdPerHour: number;
  usdPerHour: number;
};

export type GpuInstance = {
  id: string;
  name: string;
  status: string;
  usdPerHour: number | null;
  gpuTypeId: string | null;
};

export interface GpuProvider {
  offers(needs?: GpuNeeds): Promise<GpuOffer[]>;
  // Submit once per durable job. A failed call can still leave a late allocation:
  // keep reconciling by job UUID, never resubmit the create request.
  create(jobId: string, quoted: GpuOffer, bootstrap: string): Promise<GpuInstance>;
  list(jobId?: string): Promise<GpuInstance[]>;
  get(jobId: string, id: string): Promise<GpuInstance | null>;
  destroy(jobId: string, id: string): Promise<void>;
}
