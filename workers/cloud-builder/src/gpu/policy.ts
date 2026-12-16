import { MICRO_CENTS_PER_USD, usdToMicroCents } from "@stella/contracts/billing-tariffs";

export const DAY_MS = 86_400_000;
export const VAST_LOOKBACK_DAYS = 7;
export const maxConcurrent = 2;
export const GPU_HOLD_SECONDS = 5 * 60;

// Zero = pass through the provider's compute and storage cost. Stella absorbs
// payment processing. Don't round the hourly quote up to a whole cent.
const MARGIN_BPS = 0;
const MICRO_CENTS_PER_CENT = MICRO_CENTS_PER_USD / 100;

export const gpuCentsPerHour = (providerUsdPerHour: number): number => {
  const cost = usdToMicroCents(providerUsdPerHour);
  if (!Number.isSafeInteger(cost) || cost < 3600) throw new Error("Invalid GPU provider rate.");
  return (providerUsdPerHour * 100) / (1 - MARGIN_BPS / 10_000);
};

// The same cumulative rounding as the provider ledger, never per tick.
export const gpuChargeMicroCents = (centsPerHour: number, seconds: number): number =>
  usdToMicroCents(((centsPerHour / 100) * seconds) / 3600);

export const fundedGpuSeconds = (centsPerHour: number, microCents: number): number => {
  const whole = Math.floor((microCents * 3600) / (centsPerHour * MICRO_CENTS_PER_CENT));
  // Rounding the cumulative price to the ledger's precision can put the last
  // affordable second just over the unrounded quotient. Check that boundary.
  return gpuChargeMicroCents(centsPerHour, whole + 1) <= microCents ? whole + 1 : whole;
};

export const cappedGpuSeconds = (rate: number, capCents: number) =>
  fundedGpuSeconds(rate, capCents * MICRO_CENTS_PER_CENT);

// Operator notifications only, USD by provider. Never a customer spending cap.
// Configure corresponding wallet warnings in each provider's billing console.
export const providerAlerts = {
  aggregateDaily: 40,
  vast: { hourly: 4, daily: 20, lowBalance: 15 },
  runpod: { hourly: 2, daily: 10, lowBalance: 8 },
};
