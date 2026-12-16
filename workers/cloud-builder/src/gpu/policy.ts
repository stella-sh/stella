import { MICRO_CENTS_PER_USD, usdToMicroCents } from "@stella/contracts/billing-tariffs";

export const maxConcurrent = 2;
export const GPU_HOLD_SECONDS = 5 * 60;

// Margin is a share of the customer price after domestic card processing,
// the fixed fee on a minimum $5 top-up, and Stripe Managed Payments.
const MARGIN_BPS = 2_500;
const FEES_BPS = 290 + (30 * 10_000) / 500 + 350;
const MICRO_CENTS_PER_CENT = MICRO_CENTS_PER_USD / 100;
const PROVIDER_BUDGET_PER_CENT = (MICRO_CENTS_PER_CENT * (10_000 - MARGIN_BPS - FEES_BPS)) / 10_000;

export const gpuCentsPerHour = (providerUsdPerHour: number): number => {
  const cost = usdToMicroCents(providerUsdPerHour);
  if (!Number.isSafeInteger(cost) || cost <= 0) throw new Error("Invalid GPU provider rate.");
  return Math.ceil(cost / PROVIDER_BUDGET_PER_CENT);
};

// Round once on cumulative seconds, never separately on each meter tick.
// Split out whole hours so long-running leases don't lose integer precision.
export const gpuChargeMicroCents = (centsPerHour: number, seconds: number): number => {
  const rate = centsPerHour * MICRO_CENTS_PER_CENT;
  return Math.floor(seconds / 3_600) * rate + Math.ceil(((seconds % 3_600) * rate) / 3_600);
};

export const fundedGpuSeconds = (centsPerHour: number, microCents: number): number => {
  const rate = centsPerHour * MICRO_CENTS_PER_CENT;
  return Math.floor(microCents / rate) * 3_600 + Math.floor(((microCents % rate) * 3_600) / rate);
};
