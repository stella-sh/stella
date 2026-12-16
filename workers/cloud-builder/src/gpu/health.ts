import { array, number, object, string } from "../owner-store/args.js";
import type { GpuOffer } from "./provider.js";
const metric = number({ min: 0, max: 100_000_000 });
const devices = array(metric, { max: 16 });
export const healthParser = object({
  networkMbps: metric,
  diskGb: metric,
  ramGb: metric,
  cpuCores: metric,
  gpus: array(string({ max: 128 }), { max: 16 }),
  bar1Mb: devices,
  vramMb: devices,
});
export type Health = ReturnType<typeof healthParser>;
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
