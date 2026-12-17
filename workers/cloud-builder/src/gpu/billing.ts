import { usdToMicroCents } from "@stella/contracts/billing-tariffs";
import { billingMetered } from "../billing/plans.js";
import { readOwnerState } from "../owner-store/domains/account.js";
import {
  billingAccess,
  cancelSpend,
  releaseSpend,
  reservationHeld,
  reserveSpend,
  settleSpend,
} from "../owner-store/domains/billing.js";
import type { OwnerContext, PurgeDef } from "../owner-store/registry.js";
import { GPU_HOLD_SECONDS, fundedGpuSeconds, gpuCentsPerHour, gpuChargeMicroCents } from "./policy.js";

const LEASE_ID = /^[a-zA-Z0-9_:-]{1,128}$/;
const UNAVAILABLE = "Cloud GPU billing isn't available for this account.";
const LOW_BUDGET = "Not enough Stella usage or credit left for this GPU.";
const CLOSED = "This GPU reservation has ended.";

export type GpuReservation = {
  leaseId: string;
  ownerGeneration?: string;
  sku: string;
  provider: string;
  providerUsdPerHour: number;
  centsPerHour: number;
  capMicroCents?: number;
};

export type GpuSettlement = {
  leaseId: string;
  seconds: number;
  final: boolean;
  startedAt?: number;
  /** Total provider time through termination, including an unsuccessful boot. */
  providerSeconds?: number;
};

type Funding = { fundedSeconds: number; fundedUntil: number };
const NONE: Funding = { fundedSeconds: 0, fundedUntil: 0 };
type Meter = GpuReservation &
  Funding & {
    ownerGeneration: string;
    startedAt: number;
    seconds: number;
    chargedMicroCents: number;
    stopped: boolean;
  };

export type GpuAccess = { allowed: boolean; message: string; availableMicroCents: number | null };

const accountExists = async (ctx: OwnerContext) =>
  Boolean(await ctx.env.DB?.prepare('SELECT 1 FROM "user" WHERE id = ?').bind(ctx.ownerId).first());

// The existing Stella allowance already includes usage credit. Return only
// uncommitted usage plus this lease's own hold, including after a refund.
const accessFor = (ctx: OwnerContext, generation?: string, held = 0): GpuAccess => {
  const owner = readOwnerState(ctx.db);
  const denied = { allowed: false, message: UNAVAILABLE, availableMicroCents: 0 };
  if (
    !owner.writable ||
    owner.closed ||
    owner.purge ||
    !billingMetered(ctx.env) ||
    (generation !== undefined && generation !== owner.generation)
  )
    return denied;
  const access = billingAccess(ctx);
  const availableMicroCents =
    access.remainingMicroCents === null
      ? null
      : Math.max(0, access.remainingMicroCents - Math.max(0, access.reservedMicroCents - held));
  const allowed = access.allowed && availableMicroCents !== 0;
  return { allowed, message: allowed ? "" : access.message || LOW_BUDGET, availableMicroCents };
};

export const gpuAccess = async (ctx: OwnerContext): Promise<GpuAccess> => {
  return (await accountExists(ctx))
    ? accessFor({ ...ctx, now: Date.now() })
    : { allowed: false, message: UNAVAILABLE, availableMicroCents: 0 };
};

// Replace, never add to, the unspent hold. A partial last window funds only
// whole seconds. The reservation and the returned hard deadline agree exactly.
const renew = (ctx: OwnerContext, id: string, meter: Meter): Funding | null => {
  const access = accessFor(ctx, meter.ownerGeneration, reservationHeld(ctx, id));
  if (!access.allowed) return null;
  const budget = Math.min(
    gpuChargeMicroCents(meter.centsPerHour, meter.seconds + GPU_HOLD_SECONDS),
    meter.capMicroCents ?? Infinity,
    meter.chargedMicroCents + (access.availableMicroCents ?? Infinity),
  );
  const fundedSeconds = fundedGpuSeconds(meter.centsPerHour, budget);
  const fundedUntil = meter.startedAt + fundedSeconds * 1000;
  if (fundedSeconds <= meter.seconds || fundedUntil <= ctx.now) return null;
  const microCents = gpuChargeMicroCents(meter.centsPerHour, fundedSeconds) - meter.chargedMicroCents;
  const grant = reserveSpend(ctx, { id, category: "gpu", microCents, expiresAt: fundedUntil });
  return grant.reserved ? { fundedSeconds, fundedUntil } : null;
};

export const reserveGpu = async (
  owner: OwnerContext,
  input: GpuReservation,
): Promise<Funding & { reserved: boolean; message: string }> => {
  const refuse = (message: string) => ({ ...NONE, reserved: false, message });
  if (
    !LEASE_ID.test(input.leaseId) ||
    !input.sku ||
    !input.provider ||
    (input.capMicroCents !== undefined && (!Number.isSafeInteger(input.capMicroCents) || input.capMicroCents <= 0)) ||
    !(input.providerUsdPerHour > 0) ||
    input.centsPerHour !== gpuCentsPerHour(input.providerUsdPerHour)
  ) {
    return refuse("Invalid or outdated GPU quote.");
  }
  if (!(await accountExists(owner))) return refuse(UNAVAILABLE);
  const ctx = { ...owner, now: Date.now() };
  const id = `gpu:${input.leaseId}`;
  return ctx.storage.transactionSync(() => {
    const prior = ctx.storage.kv.get<Meter>(id);
    const generation = readOwnerState(ctx.db).generation;
    if (input.ownerGeneration !== undefined && input.ownerGeneration !== generation) return refuse(UNAVAILABLE);
    if (prior) {
      // A lost launch response must never extend the lease or change its quote.
      if (
        prior.stopped ||
        prior.fundedUntil <= ctx.now ||
        prior.ownerGeneration !== generation ||
        prior.capMicroCents !== input.capMicroCents ||
        prior.centsPerHour !== input.centsPerHour ||
        prior.providerUsdPerHour !== input.providerUsdPerHour ||
        prior.sku !== input.sku ||
        prior.provider !== input.provider
      ) {
        return refuse(CLOSED);
      }
      const held = reservationHeld(ctx, id);
      const access = accessFor(ctx, generation, held);
      const required = gpuChargeMicroCents(prior.centsPerHour, prior.fundedSeconds) - prior.chargedMicroCents;
      if (
        !access.allowed ||
        (access.availableMicroCents !== null && Math.min(held, access.availableMicroCents) < required)
      ) {
        return refuse(access.message || LOW_BUDGET);
      }
      return { reserved: true, message: "", fundedSeconds: prior.fundedSeconds, fundedUntil: prior.fundedUntil };
    }
    const meter: Meter = {
      ...input,
      ...NONE,
      ownerGeneration: generation,
      startedAt: ctx.now,
      seconds: 0,
      chargedMicroCents: 0,
      stopped: false,
    };
    const funding = renew(ctx, id, meter);
    if (!funding) return refuse(LOW_BUDGET);
    ctx.storage.kv.put(id, { ...meter, ...funding });
    return { reserved: true, message: "", ...funding };
  });
};

export const settleGpu = (
  ctx: OwnerContext,
  input: GpuSettlement,
): Funding & { chargedMicroCents: number; stop: boolean; message: string } => {
  if (
    !LEASE_ID.test(input.leaseId) ||
    !Number.isSafeInteger(input.seconds) ||
    input.seconds < 0 ||
    (input.providerSeconds !== undefined && (!Number.isSafeInteger(input.providerSeconds) || input.providerSeconds < 0))
  ) {
    throw new Error("Invalid GPU meter reading.");
  }
  const id = `gpu:${input.leaseId}`;
  return ctx.storage.transactionSync(() => {
    const meter = ctx.storage.kv.get<Meter>(id);
    if (!meter) {
      // A final call can beat a delayed reserve. Tombstone its id even if
      // nothing was held; retries recover the total from durable costs.
      if (input.final) cancelSpend(ctx, id);
      // Preserve a long-running lease's total even after early ticks fall
      // out of ledger retention. Padded provider seconds keep this indexed.
      const last = ctx.db.one<{ total: number }>(
        `SELECT json_extract(quantity_json, '$.cumulativeMicroCents') AS total
           FROM billing_cost_ledger WHERE id GLOB ? AND category = 'gpu' ORDER BY id DESC LIMIT 1`,
        `${id}/*`,
      );
      return { ...NONE, chargedMicroCents: last?.total ?? 0, stop: true, message: CLOSED };
    }
    const held = reservationHeld(ctx, id);
    // A very late final can arrive outside the shared grant grace period.
    // Remove its hold atomically rather than adding it back if it already
    // stopped reducing available usage. Other reservations remain protected.
    const expired = ctx.now > meter.fundedUntil;
    if (expired) releaseSpend(ctx, id);
    const access = accessFor(ctx, meter.ownerGeneration, expired ? 0 : held);
    const seconds = Math.max(meter.seconds, input.seconds);
    const target = gpuChargeMicroCents(meter.centsPerHour, Math.min(seconds, meter.fundedSeconds));
    const delta =
      meter.stopped || !access.allowed
        ? 0
        : Math.min(
            target - meter.chargedMicroCents,
            access.availableMicroCents === null ? Infinity : Math.min(held, access.availableMicroCents),
          );
    const chargedMicroCents = meter.chargedMicroCents + delta;
    const providerSeconds = input.final ? Math.max(seconds, input.providerSeconds ?? 0) : seconds;
    if (providerSeconds > meter.seconds) {
      const receiptId = `${id}/${String(providerSeconds).padStart(16, "0")}`;
      // Provider cost includes any overrun absorbed by Stella, never
      // recovered from a newly replenished balance on a later tick.
      const cost = (s: number) => usdToMicroCents((meter.providerUsdPerHour * s) / 3_600);
      const result = settleSpend(ctx, {
        receiptId,
        reservationId: id,
        chargeMicroCents: delta,
        cost: {
          id: receiptId,
          requestId: id,
          category: "gpu",
          provider: meter.provider,
          sku: meter.sku,
          quantity: { seconds: providerSeconds - meter.seconds, cumulativeMicroCents: chargedMicroCents },
          providerCostMicroCents: cost(providerSeconds) - cost(meter.seconds),
          basis: "actual",
          outcome: seconds === 0 ? "failed" : "succeeded",
        },
      });
      if (!result.charged) throw new Error("GPU settlement cursor conflicts with the billing ledger.");
    }
    // The fleet may finish preflight before the paid provider clock starts.
    // Anchor the meter once, never slide the deadline on a duplicate tick.
    const startedAt =
      meter.seconds === 0 &&
      seconds > 0 &&
      input.startedAt !== undefined &&
      Number.isSafeInteger(input.startedAt) &&
      input.startedAt >= meter.startedAt &&
      input.startedAt <= ctx.now
        ? input.startedAt
        : meter.startedAt;
    const next = { ...meter, startedAt, seconds, chargedMicroCents };
    const stop =
      input.final ||
      meter.stopped ||
      !access.allowed ||
      seconds > meter.fundedSeconds ||
      expired ||
      chargedMicroCents < target;
    const funding = stop ? null : renew(ctx, id, next);
    if (!funding) cancelSpend(ctx, id);
    if (input.final) ctx.storage.kv.delete(id);
    else ctx.storage.kv.put(id, { ...next, ...funding, stopped: !funding });
    return {
      ...(funding ?? NONE),
      chargedMicroCents,
      stop: !funding,
      message: funding ? "" : access.message || (input.final ? CLOSED : LOW_BUDGET),
    };
  });
};

// Purging the owner revokes both active and stopped-but-not-final meters.
// A late fleet retry must not revive one against a new account generation.
export const purgeGpuMeters: PurgeDef = (ctx) =>
  ctx.storage.transactionSync(() => {
    for (const [id] of ctx.storage.kv.list({ prefix: "gpu:" })) {
      cancelSpend(ctx, id);
      ctx.storage.kv.delete(id);
    }
    return { pending: false };
  });
