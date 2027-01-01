import { TARIFF_VERSION, type CostCategory } from "@stella/contracts/billing-tariffs";
import { number, object, optional, string } from "../args.js";
import type { OwnerContext } from "../registry.js";
import { receiptCharged, reservationHeld, settleSpend } from "./billing.js";

export const SPEND_EXPIRE_JOB = "spend.expire";

const expireJobId = (id: string) => `spend.expire:${id}`;

const EXPIRING_PREFIXES = ["tts:", "dictation:", "maps:", "search:"];
const handlesExpiry = (id: string): boolean => EXPIRING_PREFIXES.some((prefix) => id.startsWith(prefix));

type ExpiryTarget = { id: string; category: CostCategory; provider: string; sku: string; day?: string; chars?: number };

export const expireSpendAt = (ctx: OwnerContext, target: ExpiryTarget, at: number): void => {
  if (!handlesExpiry(target.id)) throw new Error(`spend.expire does not handle ${target.id}.`);
  ctx.jobs.schedule(SPEND_EXPIRE_JOB, at, target, { id: expireJobId(target.id) });
};

export const cancelSpendExpiry = (ctx: OwnerContext, id: string): void => {
  ctx.jobs.cancel(expireJobId(id));
};

const targetArg = object({
  id: string({ min: 1, max: 200 }),
  category: string({ min: 1, max: 40 }),
  provider: string({ min: 1, max: 80 }),
  sku: string({ max: 200 }),
  day: optional(string({ max: 10 })),
  chars: optional(number({ int: true, min: 1 })),
});

// Admission reserves both money and daily characters. The job is the durable
// pending marker even on unlimited accounts (which have no billing grant).
// Both completion and expiry consume it and use the same receipt, so a late
// completion cannot turn an expiry into a second settlement.
export const settleReadAloud = (ctx: OwnerContext, input: Parameters<typeof settleSpend>[1]): number =>
  ctx.storage.transactionSync(() => {
    const id = input.receiptId;
    const job = ctx.db.one<{ payload: string }>("SELECT payload FROM owner_jobs WHERE id = ?", expireJobId(id));
    if (!job) return receiptCharged(ctx, id) ?? 0;
    const { day, chars } = targetArg(JSON.parse(job.payload));
    const { charged: fresh } = settleSpend(ctx, input);
    if (fresh && input.chargeMicroCents === 0 && day && chars) {
      ctx.db.run("UPDATE tts_daily SET chars = MAX(0, chars - ?) WHERE day = ?", chars, day);
    }
    cancelSpendExpiry(ctx, id);
    return fresh ? input.chargeMicroCents : receiptCharged(ctx, id) ?? 0;
  });

const runExpiry = (ctx: OwnerContext, raw: unknown): void => {
  const target = targetArg(raw);
  if (!handlesExpiry(target.id)) return;
  const held = reservationHeld(ctx, target.id);
  const speech = target.id.startsWith("tts:");
  if (!speech && held <= 0) return;
  const now = Date.now();
  const chargedMicroCents = speech || (target.category === "search" && target.provider === "parallel") ? 0 : held;
  const receiptId = speech ? target.id : `${target.id}:expired`;
  const settle = speech ? settleReadAloud : settleSpend;
  settle(
    { ...ctx, now },
    {
      receiptId,
      chargeMicroCents: chargedMicroCents,
      reservationId: target.id,
      release: true,
      cost: {
        id: receiptId,
        category: target.category as CostCategory,
        provider: target.provider,
        sku: target.sku,
        providerCostMicroCents: held,
        basis: "estimated",
        outcome: "expired",
        tariffVersion: TARIFF_VERSION,
      },
    },
  );
  console.log(JSON.stringify({ event: "spend_expired_unsettled", id: target.id, chargedMicroCents }));
};

export const spendExpiryJobs = {
  [SPEND_EXPIRE_JOB]: { run: runExpiry },
};
