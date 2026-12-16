import { billingMetered } from "../billing/plans.js";
import type { GpuCredential } from "./provider.js";
import { releasingStub } from "../rpc-release.js";

// Provider clients stay usable for old leases, even when admission is disabled.
// No new provider can be sold until it supports both expiry mechanisms.
export const expiryConfigured = (env: Cloudflare.Env, provider: "runpod" | "vast") =>
  GPU_GUARDS.expiryProviders.includes(provider) && Boolean((env as Cloudflare.Env & { GPU_EXPIRY?: Fetcher }).GPU_EXPIRY);

// Drain only new allocations. The provider keys must remain available to
// meter, recover, stop and verify existing rentals (including lost replies).
export const draining = (env: Cloudflare.Env, provider: "runpod" | "vast") => {
  if (!expiryConfigured(env, provider)) return true;
  const drain = (env as Cloudflare.Env & { GPU_DRAIN?: string }).GPU_DRAIN?.trim().toLowerCase();
  if (!drain || drain === "off") return false;
  if (drain === "runpod" || drain === "vast") return drain === provider;
  return true; // all, or an unrecognised value: fail closed for new rentals.
};

// Use dedicated provider keys per environment. Leave unset until launch.
export const settings = (env: Cloudflare.Env) => {
  const {
    GPU_RUNPOD_KEY: runpod,
    GPU_VAST_KEY: vast,
    GPU_REMINDER_SECONDS,
  } = env as Cloudflare.Env & {
    GPU_RUNPOD_KEY?: GpuCredential;
    GPU_VAST_KEY?: GpuCredential;
    GPU_REMINDER_SECONDS?: string;
  };
  if (!runpod && !vast) return null;
  const interval = Number(GPU_REMINDER_SECONDS);
  const reminderMs = Number.isSafeInteger(interval) && interval >= 30 ? interval * 1000 : GPU_GUARDS.reminderMs;
  return { runpod, vast, reminderMs };
};

export const gpuRentalsAvailable = (env: Cloudflare.Env): boolean => {
  const config = settings(env);
  return Boolean(config && billingMetered(env) && (
    (config.vast && !draining(env, "vast")) || (config.runpod && !draining(env, "runpod"))
  ));
};

export const fleet = (env: Cloudflare.Env) => releasingStub(env.GPU_FLEET.getByName("gpu-fleet"));
export const GPU_GUARDS = {
  list: { count: 30, windowMs: 60_000 },
  rent: { count: 12, windowMs: 10 * 60_000 },
  quoteMs: 300_000,
  // Leave room before the five-minute initial hold expires to replace
  // a machine that never publishes a working direct SSH port.
  bootMs: 240_000,
  maxReplacements: 2,
  meterMs: 15_000,
  expiryProviders: ["vast"],
  expiryTimeoutMs: 8_000,
  heartbeatSeconds: 20,
  maxSilenceSeconds: 120,
  guestHttpTimeoutSeconds: 5,
  destroyRetrySeconds: 3,
  guestShutdownSeconds: 20,
  reminderMs: 4 * 60 * 60_000,
  retentionMs: 24 * 60 * 60_000,
};
