import { ownerGateStub } from "../rpc-release.js";
import { DAY_MS, VAST_LOOKBACK_DAYS } from "./policy.js";
import type { GpuCredential } from "./provider.js";
import { VastProvider } from "./vast.js";

type Lease = {
  owner: string;
  ownerGeneration: string;
  attempt: string;
  instance?: string;
  started?: number;
  offer: { provider: string };
};

type Attempt = Omit<Lease, "offer"> & { ended?: number; posted?: Record<string, number> };
const prefix = "vast-attempt:";
export const dayAt = (at: number) => new Date(at).toISOString().slice(0, 10);

// A replacement gets a new attempt before the lease closes. Keep the old
// invoice link beyond lease retention, without task state or SSH material.
export function rememberVastAttempt(storage: DurableObjectStorage, lease: Lease, ended = Date.now()) {
  const { owner, ownerGeneration, attempt, instance, started } = lease;
  if (lease.offer.provider !== "vast" || !started || storage.kv.get(prefix + attempt)) return;
  storage.kv.put<Attempt>(prefix + attempt, { owner, ownerGeneration, attempt, instance, started, ended });
}

async function postDay(
  env: Cloudflare.Env,
  storage: DurableObjectStorage,
  day: number,
  today: number,
  attempts: Map<string, Attempt>,
  invoice: Awaited<ReturnType<VastProvider["charges"]>>,
) {
  const date = dayAt(day);
  const byId = new Map<string, Attempt>();
  for (const row of attempts.values()) if (row.instance) byId.set(row.instance, row);
  const matched = new Map<string, { instance: string; cost: number }>();
  let unmatched = invoice.cost;
  for (const [instance, charge] of invoice.instances) {
    const row = byId.get(instance) ?? (charge.attempt ? attempts.get(charge.attempt) : undefined);
    if (!row || (row.instance && row.instance !== instance) || (charge.attempt && row.attempt !== charge.attempt)) continue;
    const prior = matched.get(row.attempt);
    matched.set(row.attempt, { instance, cost: (prior?.cost ?? 0) + charge.cost });
    unmatched -= charge.cost;
  }
  let failed = 0;
  let changed = 0;
  let pending = 0;
  for (const row of attempts.values()) {
    const charge = matched.get(row.attempt);
    if (!row.ended && day === today) continue;
    if (!charge) {
      if (!row.started || row.started >= day + DAY_MS || (row.ended && row.ended < day)) continue;
      // The current and previous day may still be filling in. Only a complete
      // older invoice can clear an unbilled estimate (e.g. a failed create).
      if (today - day < 2 * DAY_MS) {
        pending++;
        continue;
      }
    }
    const microCents = charge?.cost ?? 0;
    if (row.posted?.[date] === microCents) continue;
    if (row.posted?.[date] !== undefined) {
      // A lost RPC reply must not let yesterday's memo suppress a revision
      // back to the same amount on a later read.
      delete row.posted[date];
      storage.kv.put(prefix + row.attempt, row);
    }
    try {
      const delta = await ownerGateStub(env.OWNER_GATES, row.owner).reconcileVastCost({
        attempt: row.attempt,
        ownerGeneration: row.ownerGeneration,
        instance: charge?.instance ?? row.instance,
        day,
        microCents,
      });
      if (delta === null) {
        pending++;
        continue;
      }
      if (delta) {
        changed++;
        console.info("gpu_cost_adjustment", "vast", date, { instance: charge?.instance ?? row.instance, microCents, delta });
      }
      if (row.ended) {
        (row.posted ??= {})[date] = microCents;
        storage.kv.put(prefix + row.attempt, row);
      }
    } catch {
      console.error("gpu_cost_post_failed", "vast", date);
      failed++;
    }
  }
  console.info("gpu_cost_reconciled", "vast", date, { microCents: invoice.cost, changed, pending, unmatched, failed });
  return !failed;
}

export async function reconcileVast(env: Cloudflare.Env, storage: DurableObjectStorage, active: Lease[]) {
  const key = (env as Cloudflare.Env & { GPU_VAST_BILLING_KEY?: GpuCredential }).GPU_VAST_BILLING_KEY;
  const today = Math.floor(Date.now() / DAY_MS) * DAY_MS;
  const first = today - VAST_LOOKBACK_DAYS * DAY_MS;
  const costs = new Map<string, number>();
  const attempts = new Map<string, Attempt>();
  for (const [id, row] of storage.kv.list<Attempt>({ prefix })) {
    if (row.ended && row.ended < first) storage.kv.delete(id);
    else attempts.set(row.attempt, row);
  }
  if (!key) {
    if ("GPU_VAST_KEY" in env) console.error("gpu_cost_reconcile_failed", "vast", "missing billing key");
    return costs;
  }
  for (const row of active) {
    if (row.offer.provider === "vast" && row.started && !attempts.has(row.attempt)) attempts.set(row.attempt, row);
  }
  const firstDate = dayAt(first);
  for (const [date, amount] of storage.kv.get<[string, number][]>("vast:totals") ?? []) {
    if (date >= firstDate) costs.set(date, amount);
  }
  const provider = new VastProvider(key);
  const daily = storage.kv.get<number>("vast:daily") !== today;
  let complete = true;
  for (let day = today; day >= first; day -= DAY_MS) {
    if (!daily && day < today - DAY_MS) break;
    try {
      const invoice = await provider.charges(day);
      costs.set(dayAt(day), invoice.cost);
      if (!(await postDay(env, storage, day, today, attempts, invoice))) complete = false;
    } catch {
      complete = false;
      console.error("gpu_cost_reconcile_failed", "vast", dayAt(day));
    }
  }
  storage.kv.put("vast:totals", [...costs]);
  if (complete && daily) storage.kv.put("vast:daily", today);
  return costs;
}
