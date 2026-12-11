import type { GatewayDeviceKeyProof } from "./gateway/dpop.js";

/**
 * A signed-out desktop with no AI of its own chats on Stella's model straight
 * away: the backend gives each computer (its hashed machine id, or its device
 * key when it sends none) one small allowance, then asks it to sign in. Turned off on a backend with `STELLA_ANON_TRIAL=off`.
 */
export const ANON_TRIAL_CAPABILITY_PATH = "/api/stella/trial/capability" as const;

/** The owner id a desktop signs into its device proof for a trial exchange. */
export const ANON_TRIAL_DEVICE_OWNER = "stella-anonymous-trial" as const;

/** Gateway capability subjects of trial devices; real owner ids never start with it. */
export const ANON_TRIAL_SUBJECT_PREFIX = "trial:" as const;

/** A trial is metered on cost alone, with no request limit. */
export const ANON_TRIAL_BUDGET_USD = 0.2;

/** One device's allowance lapses this long after its first exchange. */
export const ANON_TRIAL_LIFETIME_MS = 30 * 24 * 60 * 60 * 1000;

/** Short, so turning trials off ends every trial within this time. */
export const ANON_TRIAL_CAPABILITY_TTL_MS = 30 * 60 * 1000;

/**
 * New trials one network (hashed IP) may start in a day: a ceiling against
 * scripted device keys, set well above any household, office or classroom,
 * since the allowance itself is per computer.
 */
export const ANON_TRIAL_NEW_PER_IP_PER_DAY = 50;

/** A hashed OS machine id is 64 hex characters. */
export const isAnonTrialMachine = (value: unknown): value is string =>
  typeof value === "string" && /^[0-9a-f]{64}$/u.test(value);

/** The team is emailed once when all trials together have cost this much. */
export const ANON_TRIAL_SPEND_ALERT_USD = 100;

/**
 * Web search for a signed-out device, paid from the same trial allowance as
 * its chats. The device proves its key bound to this owner id and the
 * backend's own origin (not the gateway's), so a search proof can't be used
 * for a capability exchange or the other way round.
 */
export const ANON_TRIAL_SEARCH_PATH = "/api/stella/trial/search" as const;

export const ANON_TRIAL_SEARCH_OWNER = "stella-anonymous-trial-search" as const;

/** Searches one trial device may run in a minute. */
export const ANON_TRIAL_SEARCHES_PER_MINUTE = 10;

export type AnonTrialSearchRequest = {
  deviceKey: GatewayDeviceKeyProof;
  /** The computer's hashed machine id, which keeps one allowance across reinstalls. */
  machine?: string;
  query: string;
  category?: string;
};

export type AnonTrialCapabilityRequest = {
  deviceKey: GatewayDeviceKeyProof;
  /** The computer's hashed machine id, which keeps one allowance across reinstalls. */
  machine?: string;
};

/**
 * Why a trial exchange was refused: `finished` (this device used its
 * allowance), `unavailable` (network limits or a hosting network), `off`.
 * Every refusal is HTTP 403 with code `sign_in_required`.
 */
export type AnonTrialRefusal = "finished" | "unavailable" | "off";

export type AnonTrialRefusalBody = {
  error: { code: "sign_in_required"; reason: AnonTrialRefusal; message: string };
};

export const ANON_TRIAL_SIGN_IN_MESSAGE =
  "Sign in to keep going for free (sign_in_required).";

export const isAnonTrialSubject = (subject: string): boolean =>
  subject.startsWith(ANON_TRIAL_SUBJECT_PREFIX);

/**
 * One id per trial and allowance, shared by every device key of the trial's
 * computer. The gateway fixes a ledger's limits on its first request, so a
 * changed allowance moves running trials to a fresh ledger (opened with what
 * the backend says is left) instead of the old one.
 */
export const anonTrialJti = (trialKey: string, startedAt: number): string =>
  `trial-${trialKey}-${startedAt.toString(36)}-${Math.round(ANON_TRIAL_BUDGET_USD * 100).toString(36)}`;
