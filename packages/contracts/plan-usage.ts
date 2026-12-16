/** A provider's account-wide allowance, not a per-request charge. Times in epoch ms. */
export type PlanWindow = {
  period: "week" | "5h" | "day" | "session";
  left: number; // percent
  resetAt: number;
  sampledAt: number;
};

/** Optional receipt on a plan-backed assistant entry. No credentials or login names. */
export type PlanUsage = {
  provider: "claude" | "chatgpt" | "gemini";
  account?: string;
  tier?: string;
  before?: PlanWindow;
  after?: PlanWindow;
};

/** The newest allowance reading of one login. `account` is the same hash a receipt carries. */
export type PlanReading = PlanWindow & { provider: PlanUsage["provider"]; account: string };
