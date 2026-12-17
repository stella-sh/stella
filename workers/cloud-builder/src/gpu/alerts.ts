import { MICRO_CENTS_PER_USD } from "@stella/contracts/billing-tariffs";
import { dayAt, reconcileVast } from "./reconcile.js";
import { DAY_MS, providerAlerts, VAST_LOOKBACK_DAYS } from "./policy.js";
import type { GpuOffer } from "./provider.js";

type Provider = GpuOffer["provider"];

// A single fleet per environment claims the alert before yielding. No owner,
// job, provider payload or GPU credentials go into operator mail or logs.
async function notify(
  env: Cloudflare.Env,
  storage: DurableObjectStorage,
  provider: Provider,
  day: string,
  kind: "hourly" | "daily",
  usd: number,
) {
  const limit = providerAlerts[provider][kind];
  if (usd < limit) return;
  const key = `spend-alert:${day}:${provider}:${kind}`;
  if (storage.kv.get(key)) return;
  storage.kv.put(key, true);
  const rate = kind === "hourly";
  const unit = rate ? "/h" : "";
  const measure = rate ? "combined active rental rate" : "provider cost";
  const prefix = env.TELEMETRY_ENVIRONMENT === "production" ? "" : "[dev] ";
  const subject = `${prefix}Stella GPUs: ${provider} reached $${limit}${unit}`;
  const text = `${day} UTC: ${provider} ${measure} was $${usd.toFixed(2)}${unit}. Check the dedicated GPU balance and running machines. This alert does not stop jobs or add funds.`;
  console.warn("gpu_spend_alert", provider, day, kind, usd, limit);
  try {
    const { alertInbox } = await import("../billing/anon-trial.js");
    const { sendEmail } = await import("../auth/config.js");
    const to = alertInbox(env);
    if (!to) throw new Error("Missing operator inbox");
    await sendEmail(env, { to, subject, text, html: `<p>${text}</p>` });
  } catch {
    storage.kv.delete(key);
    console.error("gpu_spend_alert_failed", provider, day, kind);
  }
}

// Check the instantaneous rate at allocation, without waiting for owners'
// hourly cost exports. Include booting and not-yet-confirmed deletions.
export async function alertGpuRates(
  env: Cloudflare.Env,
  storage: DurableObjectStorage,
  active: { started?: number; verified?: boolean; offer: GpuOffer }[],
) {
  const rates = { vast: 0, runpod: 0 };
  for (const { started, verified, offer } of active) {
    if (started && !verified) rates[offer.provider] += offer.usdPerHour;
  }
  const day = dayAt(Date.now());
  await Promise.all([
    notify(env, storage, "vast", day, "hourly", rates.vast),
    notify(env, storage, "runpod", day, "hourly", rates.runpod),
  ]);
}

export async function alertGpuCosts(
  env: Cloudflare.Env,
  storage: DurableObjectStorage,
  active: Parameters<typeof reconcileVast>[2],
) {
  const first = dayAt(Date.now() - VAST_LOOKBACK_DAYS * DAY_MS);
  for (const [key] of storage.kv.list({ prefix: "spend-alert:" })) {
    if (key < `spend-alert:${first}:`) storage.kv.delete(key);
  }
  const actuals = await reconcileVast(env, storage, active);
  const totals = new Map(actuals);
  for (const [day, cost] of actuals) await notify(env, storage, "vast", day, "daily", cost / MICRO_CENTS_PER_USD);
  if (env.DB) {
    const { results } = await env.DB.prepare(
      `SELECT day, provider, SUM(provider_cost) AS cost FROM owner_cost_daily
       WHERE day >= ? AND category = 'gpu' AND provider IN ('vast','runpod') GROUP BY day, provider`,
    )
      .bind(first)
      .all<{ day: string; provider: Provider; cost: number }>()
      .catch(() => {
        console.error("gpu_spend_export_read_failed");
        return { results: [] };
      });
    for (const { day, provider, cost } of results) {
      if (provider === "vast" && actuals.has(day)) continue;
      totals.set(day, (totals.get(day) ?? 0) + cost);
      await notify(env, storage, provider, day, "daily", cost / MICRO_CENTS_PER_USD);
    }
  }
  for (const [day, total] of totals) await alertOperator(env, storage, day, total);
}

// Only the production fleet has this private operator-watch binding. Route the
// verified event through our own hook handler, not an external URL or recursive
// fetch. Send the total only; never tenant or allocation identifiers.
async function alertOperator(env: Cloudflare.Env, storage: DurableObjectStorage, day: string, cost: number) {
  const limit = providerAlerts.aggregateDaily;
  const hook = (env as Cloudflare.Env & { GPU_SPEND_ALERT?: SecretsStoreSecret }).GPU_SPEND_ALERT;
  if (!hook || cost < limit * MICRO_CENTS_PER_USD) return;
  const key = `spend-alert:${day}:all:daily`;
  if (storage.kv.get(key)) return;
  storage.kv.put(key, true);
  try {
    const { url, token } = JSON.parse(await hook.get()) as { url: string; token: string };
    const { handleIntegrationsRoute } = await import("../integrations/routes.js");
    if (!new URL(url).pathname.startsWith("/api/hooks/")) throw new Error("Invalid operator watch");
    const request = new Request(url, {
      method: "POST",
      headers: { "content-type": "application/json", "x-stella-gpu-alert": token },
      body: JSON.stringify({ day, providerSpendUsd: cost / MICRO_CENTS_PER_USD, thresholdUsd: limit }),
    });
    const reply = await handleIntegrationsRoute(request, env);
    if (reply?.status !== 202) throw new Error("GPU operator watch did not accept the event");
    console.warn("gpu_spend_alert", "all", day, "daily", cost / MICRO_CENTS_PER_USD, limit);
  } catch {
    storage.kv.delete(key);
    console.error("gpu_spend_alert_failed", "all", day, "daily");
  }
}