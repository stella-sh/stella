import type { GatewayDeviceKeyProof } from "./gateway/dpop.js";

export const ANON_TRIAL_CAPABILITY_PATH = "/api/stella/trial/capability" as const;

export const ANON_TRIAL_DEVICE_OWNER = "stella-anonymous-trial" as const;

export const ANON_TRIAL_SUBJECT_PREFIX = "trial:" as const;

export const ANON_TRIAL_BUDGET_USD = 0.2;

export const ANON_TRIAL_LIFETIME_MS = 30 * 24 * 60 * 60 * 1000;

export const ANON_TRIAL_CAPABILITY_TTL_MS = 30 * 60 * 1000;

export const ANON_TRIAL_NEW_PER_IP_PER_DAY = 50;

export const isAnonTrialMachine = (value: unknown): value is string =>
  typeof value === "string" && /^[0-9a-f]{64}$/u.test(value);

export const ANON_TRIAL_SPEND_ALERT_USD = 100;

export const ANON_TRIAL_SEARCH_PATH = "/api/stella/trial/search" as const;

export const ANON_TRIAL_SEARCH_OWNER = "stella-anonymous-trial-search" as const;

export const ANON_TRIAL_SEARCHES_PER_MINUTE = 10;

export type AnonTrialSearchRequest = {
  deviceKey: GatewayDeviceKeyProof;
  machine?: string;
  query: string;
  category?: string;
};

export type AnonTrialCapabilityRequest = {
  deviceKey: GatewayDeviceKeyProof;
  machine?: string;
};

export type AnonTrialRefusal = "finished" | "unavailable" | "off";

export type AnonTrialRefusalBody = {
  error: { code: "sign_in_required"; reason: AnonTrialRefusal; message: string };
};

export const ANON_TRIAL_SIGN_IN_MESSAGE =
  "Sign in to keep going for free (sign_in_required).";

export const isAnonTrialSubject = (subject: string): boolean =>
  subject.startsWith(ANON_TRIAL_SUBJECT_PREFIX);

export const anonTrialJti = (trialKey: string, startedAt: number): string =>
  `trial-${trialKey}-${startedAt.toString(36)}-${Math.round(ANON_TRIAL_BUDGET_USD * 100).toString(36)}`;
