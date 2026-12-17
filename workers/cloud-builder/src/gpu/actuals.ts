import { scheduleLedgerArchive } from "../owner-store/ledger-archive.js";
import { readOwnerState } from "../owner-store/domains/account.js";
import { scheduleCostExport } from "../owner-store/domains/billing-costs.js";
import type { OwnerContext } from "../owner-store/registry.js";
import { DAY_MS, VAST_LOOKBACK_DAYS } from "./policy.js";

export type VastActual = {
  ownerGeneration: string;
  attempt: string;
  instance?: string;
  day: number;
  microCents: number;
};

// Corrections are outside the meter receipt namespace. A late final retry
// must still find its original cumulative charge, not this zero-usage entry.
export function reconcileVastCost(ctx: OwnerContext, input: VastActual) {
  const { attempt, day, microCents } = input;
  if (
    !/^[a-f0-9-]{36}$/.test(attempt) ||
    !Number.isSafeInteger(day) ||
    day % DAY_MS !== 0 ||
    day > ctx.now ||
    ctx.now - day >= (VAST_LOOKBACK_DAYS + 2) * DAY_MS ||
    !Number.isSafeInteger(microCents) ||
    microCents < 0
  ) {
    throw new Error("Invalid Vast charge");
  }
  const state = readOwnerState(ctx.db);
  if (state.closed || state.purge || !state.writable || state.generation !== input.ownerGeneration) return null;
  const request = `gpu:${attempt}`;
  const date = new Date(day).toISOString().slice(0, 10);
  const id = `vast-cost:${attempt}:${date}`;
  return ctx.storage.transactionSync(() => {
    const meter = ctx.db.one<{ sku: string; plan: string; tariff_version: string; identity_level: number }>(
      `SELECT sku, plan, tariff_version, identity_level FROM billing_cost_ledger
       WHERE id GLOB ? AND category = 'gpu' AND provider = 'vast' ORDER BY id LIMIT 1`,
      `${request}/*`,
    );
    if (!meter) return null;
    const { cost } = ctx.db.one<{ cost: number }>(
      `SELECT COALESCE(SUM(provider_cost), 0) AS cost FROM billing_cost_ledger
       WHERE id GLOB ? AND at >= ? AND at < ? AND category = 'gpu' AND provider = 'vast'`,
      `${request}/*`, day, day + DAY_MS,
    )!;
    const prior = ctx.db.one<{ provider_cost: number }>("SELECT provider_cost FROM billing_cost_ledger WHERE id = ?", id);
    const correction = microCents - cost;
    const delta = correction - (prior?.provider_cost ?? 0);
    if (!delta) return 0;
    const quantity = JSON.stringify({
      instance: input.instance ? Number(input.instance) : undefined,
      meterMicroCents: cost,
      invoiceMicroCents: microCents,
      reconciledAt: ctx.now,
    });
    ctx.db.run(
      `INSERT INTO billing_cost_ledger
         (id, at, category, provider, sku, quantity_json, provider_cost, basis, outcome, attempt, request_id,
          charged, from_credit, tariff_version, plan, identity_level)
       VALUES (?, ?, 'gpu', 'vast', ?, ?, ?, 'actual', 'succeeded', 0, ?, 0, 0, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET provider_cost = excluded.provider_cost, quantity_json = excluded.quantity_json`,
      id, Math.min(ctx.now, day + DAY_MS - 1), meter.sku, quantity, correction, request,
      meter.tariff_version, meter.plan, meter.identity_level,
    );
    ctx.db.run(
      `INSERT INTO billing_cost_daily
         (day, category, provider, sku, basis, plan, tariff_version, attempts, failures, provider_cost, charged,
          from_credit, updated_at)
       VALUES (?, 'gpu', 'vast', ?, 'actual', ?, ?, 0, 0, ?, 0, 0, ?)
       ON CONFLICT(day, category, provider, sku, basis, plan, tariff_version) DO UPDATE SET
         provider_cost = provider_cost + excluded.provider_cost, updated_at = MAX(excluded.updated_at, updated_at + 1)`,
      date, meter.sku, meter.plan, meter.tariff_version, delta, ctx.now,
    );
    scheduleCostExport(ctx);
    scheduleLedgerArchive(ctx);
    return delta;
  });
}
