import type {
  BillingCalls,
  BillingPlan,
  BillingStatus,
  CloudSandboxAccess,
} from "@stella/contracts/backend/billing";
import {
  GATEWAY_SESSION_BUDGET_CHUNK_MICRO_CENTS,
  limitsAudienceFor,
  type IdentityLevel,
} from "@stella/contracts/gateway/api";
import {
  GATEWAY_BUDGET_UNLIMITED,
  type ManagedModelAudience,
} from "@stella/contracts/gateway/capability";
import type { GatewayUsageEvent } from "@stella/contracts/gateway/usage";
import {
  STELLA_USAGE_LIMIT_MESSAGES,
  type StellaUsageLimit,
} from "@stella/contracts/stella-usage-limit";
import {
  LIGHTER_MODEL_AT_USED_SHARE,
  PLAN_CATALOG,
  normalizeBillingPlan,
} from "@stella/contracts/billing-plans";
import {
  FIXED_INFRA_TARIFF,
  TARIFF_VERSION,
  usdToMicroCents,
  type CostEntry,
} from "@stella/contracts/billing-tariffs";
import {
  BillingConfigError,
  billingConfig,
  planForStripePrice,
  priceMismatch,
  StripePriceMismatchError,
  verifyStripePrice,
  type BillingConfig,
} from "../../billing/plans.js";
import type { StripeEvent } from "../../billing/stripe.js";

const loadStripe = () => import("../../billing/stripe.js");

const isStripeError = (error: unknown): error is Error & { status: number } =>
  error instanceof Error &&
  error.name === "StripeError" &&
  typeof (error as { status?: unknown }).status === "number";
import { costExportJobs, purgeCostExport, scheduleCostExport } from "./billing-costs.js";
import { log } from "../../build-session/shared/keys.js";
import { empty, literal, number, object, optional, string } from "../args.js";
import { RpcError } from "../errors.js";
import { enforceOwnerRateLimit } from "../rate-limit.js";
import { SELFHOST_OWNER_EMAIL_DOMAIN } from "../../selfhost/owner-mode.js";
import type { OwnerContext, OwnerDb, OwnerDbReader, OwnerDomain } from "../registry.js";

const MICRO_CENTS_PER_USD = 100_000_000;
const LIFETIME_RETRY_AFTER_MS = 24 * 60 * 60 * 1000;
const GRANT_SETTLEMENT_GRACE_MS = 10 * 60 * 1000;
const RECEIPT_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
const ACTIVE_SUBSCRIPTION_STATUSES = new Set(["active", "trialing", "past_due", "complimentary"]);
const CREDIT_CURRENCY = "usd";
const CREDIT_MIN_CENTS = 100;
const CREDIT_MAX_CENTS = 50_000;
// Managed Payments refuses products without a tax code: software as a service, personal use.
const CREDIT_TAX_CODE = "txcd_10103000";
const CREDIT_PRESET_CENTS = [500, 1_000, 2_500, 5_000];
const STRIPE_RATE_LIMIT = { count: 10, windowMs: 60_000 };
const COST_LEDGER_RETENTION_MS = 120 * 24 * 60 * 60 * 1000;
/** Less than one small model request left counts as used up. */
const MIN_MODEL_REQUEST_MICRO_CENTS = 2_000_000;

export const BILLING_MIGRATION = {
  id: "billing.1-ledger",
  statements: [
    `CREATE TABLE billing_account (
       id INTEGER PRIMARY KEY CHECK (id = 1),
       plan TEXT NOT NULL,
       usage_mode TEXT NOT NULL,
       subscription_status TEXT NOT NULL,
       stripe_customer_id TEXT,
       stripe_subscription_id TEXT,
       stripe_price_id TEXT,
       current_period_end INTEGER NOT NULL,
       cancel_at_period_end INTEGER NOT NULL,
       payment_method_brand TEXT,
       payment_method_last4 TEXT,
       monthly_anchor_at INTEGER NOT NULL,
       rolling_used INTEGER NOT NULL,
       rolling_started_at INTEGER NOT NULL,
       weekly_used INTEGER NOT NULL,
       weekly_started_at INTEGER NOT NULL,
       monthly_used INTEGER NOT NULL,
       monthly_started_at INTEGER NOT NULL,
       total_used INTEGER NOT NULL,
       total_requests INTEGER NOT NULL,
       credit_balance INTEGER NOT NULL,
       credit_purchased INTEGER NOT NULL,
       credit_consumed INTEGER NOT NULL,
       is_anonymous INTEGER NOT NULL,
       identity_level INTEGER NOT NULL,
       reported_plan TEXT,
       updated_at INTEGER NOT NULL
     )`,
    `CREATE TABLE billing_grants (
       jti TEXT PRIMARY KEY,
       budget INTEGER NOT NULL,
       settled INTEGER NOT NULL,
       expires_at INTEGER NOT NULL
     )`,
    `CREATE TABLE billing_receipts (
       id TEXT PRIMARY KEY,
       charged INTEGER NOT NULL,
       created_at INTEGER NOT NULL
     )`,
    "CREATE INDEX billing_receipts_created ON billing_receipts (created_at)",
    `CREATE TABLE billing_stripe_events (
       id TEXT PRIMARY KEY,
       created_at INTEGER NOT NULL
     )`,
    `CREATE TABLE billing_credit_purchases (
       checkout_session_id TEXT PRIMARY KEY,
       amount INTEGER NOT NULL,
       created_at INTEGER NOT NULL
     )`,
  ],
};

export const BILLING_COST_LEDGER_MIGRATION = {
  id: "billing.2-cost-ledger",
  statements: [
    "UPDATE billing_account SET plan = 'plus' WHERE plan = 'go'",
    `CREATE TABLE billing_cost_ledger (
       id TEXT PRIMARY KEY,
       at INTEGER NOT NULL,
       category TEXT NOT NULL,
       provider TEXT NOT NULL,
       sku TEXT,
       quantity_json TEXT,
       provider_cost INTEGER NOT NULL,
       basis TEXT NOT NULL,
       outcome TEXT NOT NULL,
       attempt INTEGER NOT NULL,
       request_id TEXT,
       charged INTEGER NOT NULL,
       tariff_version TEXT NOT NULL,
       plan TEXT NOT NULL,
       identity_level INTEGER NOT NULL
     )`,
    "CREATE INDEX billing_cost_ledger_at ON billing_cost_ledger (at)",
    `CREATE TABLE billing_cost_daily (
       day TEXT NOT NULL,
       category TEXT NOT NULL,
       provider TEXT NOT NULL,
       sku TEXT NOT NULL,
       basis TEXT NOT NULL,
       plan TEXT NOT NULL,
       tariff_version TEXT NOT NULL,
       attempts INTEGER NOT NULL,
       failures INTEGER NOT NULL,
       provider_cost INTEGER NOT NULL,
       charged INTEGER NOT NULL,
       updated_at INTEGER NOT NULL,
       exported_at INTEGER NOT NULL DEFAULT 0,
       PRIMARY KEY (day, category, provider, sku, basis, plan, tariff_version)
     )`,
    "ALTER TABLE billing_grants ADD COLUMN category TEXT",
  ],
};

export const BILLING_CREDIT_NOTE_MIGRATION = {
  id: "billing.3-credit-note",
  statements: ["ALTER TABLE billing_credit_purchases ADD COLUMN note TEXT"],
};

export const BILLING_COST_CREDIT_MIGRATION = {
  id: "billing.4-cost-credit",
  statements: [
    "ALTER TABLE billing_cost_ledger ADD COLUMN from_credit INTEGER NOT NULL DEFAULT 0",
    "ALTER TABLE billing_cost_daily ADD COLUMN from_credit INTEGER NOT NULL DEFAULT 0",
  ],
};

/** The device signing key a session grant was minted for, so the device's next mint replaces it. */
export const BILLING_GRANT_HOLDER_MIGRATION = {
  id: "billing.5-grant-holder",
  statements: [
    "ALTER TABLE billing_grants ADD COLUMN holder TEXT",
    "CREATE INDEX billing_grants_holder ON billing_grants (holder)",
  ],
};

const SUBSCRIPTION_REFRESH_JOB = "billing.subscription-refresh";

/**
 * Before every Stripe import took turns, an older read could land after a newer one and put a
 * subscription back on its previous plan; each account with a subscription reads it once more.
 */
export const BILLING_SUBSCRIPTION_REFRESH_MIGRATION = {
  id: "billing.6-subscription-refresh",
  statements: [
    `INSERT INTO owner_jobs (id, kind, run_at, payload, attempts)
       SELECT '${SUBSCRIPTION_REFRESH_JOB}', '${SUBSCRIPTION_REFRESH_JOB}', 0, 'null', 0
         FROM billing_account
        WHERE stripe_subscription_id IS NOT NULL AND subscription_status != 'complimentary'
     ON CONFLICT (id) DO NOTHING`,
  ],
};

const CHECKOUT_REPAIR_JOB = "billing.checkout-repair";

/**
 * Every Checkout Session this Stella opens is recorded before the buyer sees it, so a missed or
 * unowned webhook can't strand a payment: the repair job reads each open one back from Stripe and
 * fulfills, syncs or closes it. A credit purchase also keeps its PaymentIntent and how much of it
 * refunds and disputes have taken back, so a reversal applies once.
 */
export const BILLING_CHECKOUT_MIGRATION = {
  id: "billing.7-checkouts",
  statements: [
    `CREATE TABLE billing_checkouts (
       session_id TEXT PRIMARY KEY,
       kind TEXT NOT NULL,
       plan TEXT,
       amount_cents INTEGER,
       url TEXT,
       state TEXT NOT NULL,
       created_at INTEGER NOT NULL,
       expires_at INTEGER NOT NULL,
       resolved_at INTEGER
     )`,
    "CREATE INDEX billing_checkouts_open ON billing_checkouts (state, kind, created_at)",
    "ALTER TABLE billing_credit_purchases ADD COLUMN payment_intent TEXT",
    "ALTER TABLE billing_credit_purchases ADD COLUMN reversed INTEGER NOT NULL DEFAULT 0",
    "ALTER TABLE billing_credit_purchases ADD COLUMN disputed INTEGER NOT NULL DEFAULT 0",
    "ALTER TABLE billing_credit_purchases ADD COLUMN dispute_taken INTEGER NOT NULL DEFAULT 0",
    "ALTER TABLE billing_credit_purchases ADD COLUMN unrecovered INTEGER NOT NULL DEFAULT 0",
    "CREATE INDEX billing_credit_purchases_intent ON billing_credit_purchases (payment_intent)",
  ],
};

/**
 * What Stripe has said about each credit payment's refunds and dispute, kept apart from the
 * purchase: Stripe doesn't order its events, so a refund or dispute can arrive before the
 * checkout is posted (it is applied when the purchase is), and a closed dispute stays closed
 * when an older "created" event arrives after it.
 */
export const BILLING_PAYMENT_ADJUSTMENT_MIGRATION = {
  id: "billing.8-payment-adjustments",
  statements: [
    `CREATE TABLE billing_payment_adjustments (
       payment_intent TEXT PRIMARY KEY,
       checkout_session_id TEXT NOT NULL,
       charge_amount INTEGER,
       refunded INTEGER NOT NULL DEFAULT 0,
       dispute_id TEXT,
       dispute_amount INTEGER,
       dispute_state TEXT,
       dispute_applied TEXT,
       updated_at INTEGER NOT NULL
     )`,
    "CREATE INDEX billing_payment_adjustments_session ON billing_payment_adjustments (checkout_session_id)",
  ],
};

type AccountRow = {
  plan: string;
  usage_mode: string;
  subscription_status: string;
  stripe_customer_id: string | null;
  stripe_subscription_id: string | null;
  stripe_price_id: string | null;
  current_period_end: number;
  cancel_at_period_end: number;
  payment_method_brand: string | null;
  payment_method_last4: string | null;
  monthly_anchor_at: number;
  rolling_used: number;
  rolling_started_at: number;
  weekly_used: number;
  weekly_started_at: number;
  monthly_used: number;
  monthly_started_at: number;
  total_used: number;
  total_requests: number;
  credit_balance: number;
  credit_purchased: number;
  credit_consumed: number;
  is_anonymous: number;
  identity_level: number;
  reported_plan: string | null;
  updated_at: number;
};

const weekBounds = (now: number) => {
  const date = new Date(now);
  const start = new Date(date);
  start.setUTCDate(date.getUTCDate() - ((date.getUTCDay() + 6) % 7));
  start.setUTCHours(0, 0, 0, 0);
  return { start: start.getTime(), end: start.getTime() + 7 * 24 * 60 * 60 * 1000 };
};

const monthBounds = (now: number, anchor: number) => {
  const a = new Date(anchor);
  const at = (year: number, month: number) => {
    const maxDay = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
    return Date.UTC(
      year,
      month,
      Math.min(a.getUTCDate(), maxDay),
      a.getUTCHours(),
      a.getUTCMinutes(),
      a.getUTCSeconds(),
      a.getUTCMilliseconds(),
    );
  };
  const shift = (year: number, month: number, delta: number) => {
    const total = year * 12 + month + delta;
    return [Math.floor(total / 12), ((total % 12) + 12) % 12] as const;
  };
  const date = new Date(now);
  let [year, month] = [date.getUTCFullYear(), date.getUTCMonth()];
  let start = at(year, month);
  if (start > now) {
    [year, month] = shift(year, month, -1);
    start = at(year, month);
  }
  const [endYear, endMonth] = shift(year, month, 1);
  return { start, end: at(endYear, endMonth) };
};

const defaultAccount = (now: number): AccountRow => ({
  plan: "free",
  usage_mode: "default",
  subscription_status: "none",
  stripe_customer_id: null,
  stripe_subscription_id: null,
  stripe_price_id: null,
  current_period_end: 0,
  cancel_at_period_end: 0,
  payment_method_brand: null,
  payment_method_last4: null,
  monthly_anchor_at: now,
  rolling_used: 0,
  rolling_started_at: now,
  weekly_used: 0,
  weekly_started_at: weekBounds(now).start,
  monthly_used: 0,
  monthly_started_at: monthBounds(now, now).start,
  total_used: 0,
  total_requests: 0,
  credit_balance: 0,
  credit_purchased: 0,
  credit_consumed: 0,
  is_anonymous: 0,
  identity_level: 1,
  reported_plan: null,
  updated_at: now,
});

const readAccount = (db: OwnerDbReader, now: number): AccountRow =>
  db.one<AccountRow>("SELECT * FROM billing_account WHERE id = 1") ?? defaultAccount(now);

const ensureAccount = (db: OwnerDb, now: number): AccountRow => {
  const row = db.one<AccountRow>("SELECT * FROM billing_account WHERE id = 1");
  if (row) return row;
  const created = defaultAccount(now);
  const columns = Object.keys(created);
  // sql-binds: one value per billing_account column
  db.run(
    `INSERT INTO billing_account (id, ${columns.join(", ")}) VALUES (1, ${columns.map(() => "?").join(", ")})`,
    ...columns.map((column) => created[column as keyof AccountRow]),
  );
  return created;
};

const updateAccount = (db: OwnerDb, fields: Partial<AccountRow>): void => {
  const entries = Object.entries(fields);
  if (entries.length === 0) return;
  // sql-binds: one value per billing_account column
  db.run(
    `UPDATE billing_account SET ${entries.map(([column]) => `${column} = ?`).join(", ")} WHERE id = 1`,
    ...entries.map(([, value]) => value as number | string | null),
  );
};

const plan = (row: AccountRow): BillingPlan => normalizeBillingPlan(row.plan);

const hasLiveSubscription = (row: AccountRow): boolean =>
  plan(row) !== "free" && ACTIVE_SUBSCRIPTION_STATUSES.has(row.subscription_status);

const isPaying = (row: AccountRow): boolean =>
  (plan(row) !== "free" && ACTIVE_SUBSCRIPTION_STATUSES.has(row.subscription_status)) ||
  row.credit_balance > 0;

const identityLevel = (row: AccountRow): IdentityLevel =>
  isPaying(row) ? 3 : (Math.min(2, Math.max(1, row.identity_level)) as IdentityLevel);

type Window = { used: number; limit: number; resetAt: number; exceeded: boolean };

type UsageSnapshot = {
  rolling: Window;
  weekly: Window;
  monthly: Window;
  lifetime: Window | null;
  normalized: Pick<
    AccountRow,
    "rolling_used" | "rolling_started_at" | "weekly_used" | "weekly_started_at" | "monthly_used" | "monthly_started_at"
  >;
};

/**
 * Spend the included allowance has paid for, ever. Prepaid credit pays for the
 * rest of `total_used`, so it never counts against an included limit.
 */
const includedLifetimeUsed = (row: AccountRow): number =>
  Math.max(0, row.total_used - Math.max(0, row.credit_consumed));

const usageSnapshot = (config: BillingConfig, row: AccountRow, now: number): UsageSnapshot => {
  const current = plan(row);
  const planConfig = config.plans[current];
  const share = current === "free" && identityLevel(row) === 1 ? config.freeEmailAllowanceShare : 1;
  const limit = (usd: number) => Math.round(usd * share * MICRO_CENTS_PER_USD);

  const rollingMs = Math.max(1, Math.floor(planConfig.rollingWindowHours * 60 * 60 * 1000));
  const rollingActive = row.rolling_started_at > 0 && row.rolling_started_at >= now - rollingMs;
  const rollingStart = rollingActive ? row.rolling_started_at : now;
  const rollingUsed = rollingActive ? row.rolling_used : 0;

  const week = weekBounds(now);
  const weeklyActive = row.weekly_started_at >= week.start;
  const weeklyUsed = weeklyActive ? row.weekly_used : 0;

  const month = monthBounds(now, row.monthly_anchor_at > 0 ? row.monthly_anchor_at : now);
  const monthlyActive = row.monthly_started_at >= month.start;
  const monthlyUsed = monthlyActive ? row.monthly_used : 0;

  const window = (used: number, max: number, resetAt: number): Window => ({
    used,
    limit: max,
    resetAt,
    exceeded: used >= max,
  });
  return {
    rolling: window(rollingUsed, limit(planConfig.rollingLimitUsd), rollingStart + rollingMs),
    weekly: window(weeklyUsed, limit(planConfig.weeklyLimitUsd), week.end),
    monthly: window(monthlyUsed, limit(planConfig.monthlyLimitUsd), month.end),
    lifetime:
      planConfig.lifetimeLimitUsd === undefined
        ? null
        : window(includedLifetimeUsed(row), limit(planConfig.lifetimeLimitUsd), now + LIFETIME_RETRY_AFTER_MS),
    normalized: {
      rolling_used: rollingUsed,
      rolling_started_at: rollingStart,
      weekly_used: weeklyUsed,
      weekly_started_at: weeklyActive ? row.weekly_started_at : week.start,
      monthly_used: monthlyUsed,
      monthly_started_at: monthlyActive ? row.monthly_started_at : month.start,
    },
  };
};

const includedHeadroom = (snapshot: UsageSnapshot): number =>
  Math.max(
    0,
    Math.min(
      snapshot.rolling.limit - snapshot.rolling.used,
      snapshot.weekly.limit - snapshot.weekly.used,
      snapshot.monthly.limit - snapshot.monthly.used,
      snapshot.lifetime ? snapshot.lifetime.limit - snapshot.lifetime.used : Number.POSITIVE_INFINITY,
    ),
  );

/**
 * Paid plans past LIGHTER_MODEL_AT_USED_SHARE of a limit: new conversations use
 * the lighter model until every limit past it resets. Credit and unlimited
 * accounts never switch.
 */
const lighterModelUntil = (
  current: BillingPlan,
  snapshot: UsageSnapshot,
  row: AccountRow,
): number | null => {
  if (current === "free" || row.usage_mode === "unlimited" || row.credit_balance > 0) return null;
  const near = [snapshot.rolling, snapshot.weekly, snapshot.monthly].filter(
    (window) => window.limit > 0 && window.used >= window.limit * LIGHTER_MODEL_AT_USED_SHARE,
  );
  return near.length > 0 ? Math.max(...near.map((window) => window.resetAt)) : null;
};

export type BillingAccess = {
  plan: BillingPlan;
  identityLevel: IdentityLevel;
  unlimited: boolean;
  allowed: boolean;
  downgraded: boolean;
  audience: ManagedModelAudience;
  retryAfterMs: number;
  message: string;
  remainingMicroCents: number | null;
  availableMicroCents: number | null;
  reservedMicroCents: number;
  usageLimit?: StellaUsageLimit;
  lighterModelUntil: number | null;
};

const audienceFor = (current: BillingPlan): ManagedModelAudience => current;

const accessFor = (
  config: BillingConfig,
  row: AccountRow,
  now: number,
  reserved: number,
  floorMicroCents = 0,
): BillingAccess => {
  const current = config.enabled ? plan(row) : "max";
  const unlimited = row.usage_mode === "unlimited" || !config.enabled;
  const snapshot = usageSnapshot(config, row, now);
  const credit = Math.max(0, row.credit_balance);
  const remaining = includedHeadroom(snapshot) + credit;
  const base = {
    plan: current,
    identityLevel: identityLevel(row),
    unlimited,
    remainingMicroCents: unlimited ? null : remaining,
    availableMicroCents: unlimited ? null : Math.max(0, remaining - reserved),
    reservedMicroCents: reserved,
    lighterModelUntil: unlimited ? null : lighterModelUntil(current, snapshot, row),
  };
  const blocks = (window: Window) => {
    const left = Math.max(0, window.limit - window.used) + credit;
    return left <= 0 || left < floorMicroCents;
  };
  const blocking = unlimited
    ? null
    : snapshot.lifetime && blocks(snapshot.lifetime)
      ? { window: snapshot.lifetime, lifetime: true }
      : [snapshot.rolling, snapshot.weekly, snapshot.monthly]
          .filter(blocks)
          .map((window) => ({ window, lifetime: false }))[0] ?? null;
  if (!blocking) {
    return {
      ...base,
      allowed: true,
      downgraded: false,
      audience: audienceFor(current),
      retryAfterMs: 0,
      message: "",
    };
  }
  const retryAfterMs = Math.max(1_000, blocking.window.resetAt - now);
  const label = config.plans[current].label;
  const freeAllowance = current === "free";
  const message = freeAllowance
    ? STELLA_USAGE_LIMIT_MESSAGES.free_allowance
    : `You've reached your ${label} plan's usage limit for now. Add credit or upgrade to keep going, or wait until it resets.`;
  return {
    ...base,
    allowed: false,
    downgraded: false,
    audience: audienceFor(current),
    retryAfterMs,
    message,
    usageLimit: freeAllowance
      ? { reason: "free_allowance", message }
      : { reason: "plan_limit", message, retryAfterMs },
  };
};

const reservedGrants = (db: OwnerDbReader, now: number): number =>
  db.one<{ reserved: number | null }>(
    "SELECT SUM(MAX(0, budget - settled)) AS reserved FROM billing_grants WHERE expires_at + ? >= ?",
    GRANT_SETTLEMENT_GRACE_MS,
    now,
  )?.reserved ?? 0;

/**
 * A session gets a quarter of what's left (at least the plan's floor), capped
 * by the plan's chunk. `minimum` is what one of the device's requests needs
 * held at once (the gateway's `requiredMicroCents`): a long conversation's
 * input can exceed a quarter of a small remaining allowance, and the gateway
 * then refused it as "too many requests in flight" while the allowance could
 * cover it. The grant grows to fit that request, never past what is
 * available or the chunk.
 */
const capabilityBudget = (access: BillingAccess, reserved: number, minimum = 0): number => {
  if (access.remainingMicroCents === null) return GATEWAY_BUDGET_UNLIMITED;
  const plan = limitsAudienceFor(access.audience);
  const chunk = GATEWAY_SESSION_BUDGET_CHUNK_MICRO_CENTS[plan];
  const floor = Math.round(PLAN_CATALOG[plan].limits.modelHoldFloorUsd * MICRO_CENTS_PER_USD);
  const available = Math.max(0, Math.floor(access.remainingMicroCents - reserved));
  const share = Math.max(Math.floor(available / 4), Math.min(available, floor), Math.max(0, Math.ceil(minimum)));
  return Math.min(available, share, chunk);
};

export const recordBillingIdentity = (
  ctx: OwnerContext,
  identity: { identityLevel?: IdentityLevel },
): void => {
  const row = ensureAccount(ctx.db, ctx.now);
  const level = identity.identityLevel ?? row.identity_level;
  if (row.is_anonymous === 0 && row.identity_level === level) return;
  updateAccount(ctx.db, { is_anonymous: 0, identity_level: level });
};

export const billingPaying = (ctx: { db: OwnerDbReader; now: number }): boolean =>
  isPaying(readAccount(ctx.db, ctx.now));

const billingOff = (env: Cloudflare.Env): boolean => {
  try {
    return !billingConfig(env).enabled;
  } catch {
    return false;
  }
};

export const billingPlan = (ctx: {
  db: OwnerDbReader;
  env: Cloudflare.Env;
  now: number;
}): { plan: BillingPlan; unlimited: boolean } => {
  if (billingOff(ctx.env)) return { plan: "max", unlimited: true };
  const row = readAccount(ctx.db, ctx.now);
  return { plan: plan(row), unlimited: row.usage_mode === "unlimited" };
};

export const billingAccess = (ctx: { db: OwnerDbReader; env: Cloudflare.Env; now: number }): BillingAccess =>
  accessFor(billingConfig(ctx.env), readAccount(ctx.db, ctx.now), ctx.now, reservedGrants(ctx.db, ctx.now));

/**
 * Access to Stella's models. What can't pay for one smallest model request
 * counts as used up: a session capability sized from it is refused by the
 * gateway's first reservation (budget_exhausted), so the desktop re-minted in
 * a loop and showed an unexplained error instead of the usage-limit notice.
 */
const modelAccess = (ctx: { db: OwnerDbReader; env: Cloudflare.Env; now: number }): BillingAccess =>
  accessFor(
    billingConfig(ctx.env),
    readAccount(ctx.db, ctx.now),
    ctx.now,
    reservedGrants(ctx.db, ctx.now),
    MIN_MODEL_REQUEST_MICRO_CENTS,
  );

const subscribedPlan = (row: AccountRow): BillingPlan =>
  plan(row) !== "free" && ACTIVE_SUBSCRIPTION_STATUSES.has(row.subscription_status) ? plan(row) : "free";

export const cloudSandboxAccess = (ctx: {
  db: OwnerDbReader;
  env: Cloudflare.Env;
  now: number;
}): CloudSandboxAccess => {
  let config: BillingConfig;
  try {
    config = billingConfig(ctx.env);
  } catch (error) {
    if (error instanceof BillingConfigError) return { enabled: false };
    throw error;
  }
  if (!config.enabled) return config.plans.max.cloudSandbox;
  const row = readAccount(ctx.db, ctx.now);
  return config.plans[subscribedPlan(row)].cloudSandbox;
};

export const turnAllowance = (ctx: { db: OwnerDbReader; env: Cloudflare.Env; now: number }) => {
  const access = modelAccess(ctx);
  return {
    plan: access.plan,
    identityLevel: access.identityLevel,
    ...(access.usageLimit ? { usageLimit: access.usageLimit } : {}),
    allowance: {
      audience: access.audience,
      budgetMicroCents: capabilityBudget(access, reservedGrants(ctx.db, ctx.now)),
      ...(access.lighterModelUntil !== null ? { lighterUntil: access.lighterModelUntil } : {}),
    },
  };
};

/** A device's session grants that still reserve allowance they haven't spent. */
export const openHolderGrants = (
  ctx: { db: OwnerDbReader; now: number },
  holder: string,
): Array<{ jti: string; budget: number; expiresAt: number }> =>
  ctx.db
    .all<{ jti: string; budget: number; expires_at: number }>(
      "SELECT jti, budget, expires_at FROM billing_grants WHERE holder = ? AND budget > settled AND expires_at + ? >= ?",
      holder,
      GRANT_SETTLEMENT_GRACE_MS,
      ctx.now,
    )
    .map((row) => ({ jti: row.jti, budget: row.budget, expiresAt: row.expires_at }));

/** A grant whose capability the gateway has closed: it keeps only what it spent and still holds. */
export type ReplacedGrant = { jti: string; keepMicroCents: number };

/**
 * Grants a session capability. A device's earlier capabilities that the
 * gateway has closed (`replaced`) stop reserving allowance they will never
 * spend. Without that, every re-mint by a device whose parallel requests had
 * outgrown its capability reserved a quarter of what was left on top of the
 * old grants, the capabilities shrank below one request, and accounts were
 * refused (budget_exhausted) with most of their allowance unspent.
 */
export const reserveSessionGrant = (
  ctx: OwnerContext,
  input: {
    jti: string;
    expiresAt: number;
    holder?: string;
    replaced?: readonly ReplacedGrant[];
    minimumMicroCents?: number;
  },
): BillingAccess & { budgetMicroCents: number } => {
  ctx.db.run(
    "DELETE FROM billing_grants WHERE expires_at + ? < ?",
    GRANT_SETTLEMENT_GRACE_MS,
    ctx.now,
  );
  const holder = input.holder;
  for (const grant of holder ? (input.replaced ?? []) : []) {
    ctx.db.run(
      "UPDATE billing_grants SET budget = MIN(budget, MAX(settled, ?)) WHERE jti = ? AND holder = ?",
      Math.max(0, Math.ceil(grant.keepMicroCents)),
      grant.jti,
      holder ?? null,
    );
  }
  const access = modelAccess(ctx);
  const budgetMicroCents = capabilityBudget(access, reservedGrants(ctx.db, ctx.now), input.minimumMicroCents);
  if (budgetMicroCents !== GATEWAY_BUDGET_UNLIMITED) {
    ctx.db.run(
      "INSERT INTO billing_grants (jti, budget, settled, expires_at, holder) VALUES (?, ?, 0, ?, ?)",
      input.jti,
      budgetMicroCents,
      input.expiresAt,
      input.holder ?? null,
    );
  }
  return { ...access, budgetMicroCents };
};

export type SpendReservation = BillingAccess & {
  reserved: boolean;
  reservedMicroCents: number;
};

const pruneGrants = (ctx: OwnerContext): void => {
  ctx.db.run("DELETE FROM billing_grants WHERE expires_at + ? < ?", GRANT_SETTLEMENT_GRACE_MS, ctx.now);
};

export const reserveSpend = (
  ctx: OwnerContext,
  input: {
    id: string;
    microCents: number;
    expiresAt: number;
    category?: string;
    minimumMicroCents?: number;
  },
): SpendReservation => {
  pruneGrants(ctx);
  const access = billingAccess(ctx);
  const wanted = Math.max(0, Math.ceil(input.microCents));
  if (!access.allowed || spendCancelled(ctx, input.id)) return { ...access, reserved: false, reservedMicroCents: 0 };
  if (access.availableMicroCents === null) return { ...access, reserved: true, reservedMicroCents: wanted };
  const existing = ctx.db.one<{ budget: number; settled: number }>(
    "SELECT budget, settled FROM billing_grants WHERE jti = ?",
    input.id,
  );
  const held = existing ? Math.max(0, existing.budget - existing.settled) : 0;
  const available = access.availableMicroCents + held;
  const floor = Math.max(0, Math.ceil(input.minimumMicroCents ?? wanted));
  const amount = Math.min(wanted, available);
  if (amount < floor || (wanted > 0 && amount <= 0)) {
    return { ...access, reserved: false, reservedMicroCents: 0 };
  }
  ctx.db.run(
    `INSERT INTO billing_grants (jti, budget, settled, expires_at, category) VALUES (?, ?, 0, ?, ?)
     ON CONFLICT(jti) DO UPDATE SET budget = billing_grants.settled + excluded.budget,
       expires_at = excluded.expires_at, category = excluded.category`,
    input.id,
    amount,
    input.expiresAt,
    input.category ?? null,
  );
  return {
    ...access,
    availableMicroCents: Math.max(0, available - amount),
    reservedMicroCents: amount,
    reserved: true,
  };
};

export const reservationHeld = (ctx: { db: OwnerDbReader }, id: string): number => {
  const row = ctx.db.one<{ budget: number; settled: number }>(
    "SELECT budget, settled FROM billing_grants WHERE jti = ?",
    id,
  );
  return row ? Math.max(0, row.budget - row.settled) : 0;
};

export const releaseSpend = (ctx: OwnerContext, id: string): void => {
  ctx.db.run("DELETE FROM billing_grants WHERE jti = ?", id);
};

const cancelledSpendReceipt = (id: string): string => `cancelled:${id}`;

const spendCancelled = (ctx: OwnerContext, id: string): boolean =>
  Boolean(ctx.db.one("SELECT 1 AS seen FROM billing_receipts WHERE id = ?", cancelledSpendReceipt(id)));

/** Releases a reservation for good: a reserve under its id that arrives later (a delayed or retried hold) is refused. */
export const cancelSpend = (ctx: OwnerContext, id: string): void => {
  releaseSpend(ctx, id);
  claimReceipt(ctx, cancelledSpendReceipt(id), 0);
};

/**
 * Charges the account and returns the part of it paid from prepaid credit.
 * The included allowance pays first; what it can't cover comes from credit.
 * Only the included part advances the 5-hour, weekly and monthly meters:
 * credit-funded use must not eat into later included use (on Plus, $3 of
 * included use plus $4 of credit used to leave the weekly meter at $7).
 * `total_used` keeps the full charge for reporting.
 */
const charge = (ctx: OwnerContext, costMicroCents: number): number => {
  const cost = Math.max(0, Math.floor(costMicroCents));
  const row = ensureAccount(ctx.db, ctx.now);
  const snapshot = usageSnapshot(billingConfig(ctx.env), row, ctx.now);
  const fromCredit =
    row.usage_mode === "unlimited"
      ? 0
      : Math.min(Math.max(0, row.credit_balance), Math.max(0, cost - includedHeadroom(snapshot)));
  const included = cost - fromCredit;
  updateAccount(ctx.db, {
    ...snapshot.normalized,
    rolling_used: snapshot.normalized.rolling_used + included,
    weekly_used: snapshot.normalized.weekly_used + included,
    monthly_used: snapshot.normalized.monthly_used + included,
    total_used: row.total_used + cost,
    total_requests: row.total_requests + 1,
    credit_balance: row.credit_balance - fromCredit,
    credit_consumed: row.credit_consumed + fromCredit,
    updated_at: ctx.now,
  });
  return fromCredit;
};

const utcDay = (at: number): string => new Date(at).toISOString().slice(0, 10);

const rollUp = (
  ctx: OwnerContext,
  entry: {
    category: string;
    provider: string;
    sku: string;
    basis: string;
    plan: string;
    tariffVersion: string;
    failed: boolean;
    providerCost: number;
    charged: number;
    fromCredit: number;
  },
): void => {
  ctx.db.run(
    `INSERT INTO billing_cost_daily
       (day, category, provider, sku, basis, plan, tariff_version, attempts, failures, provider_cost, charged,
        from_credit, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?)
     ON CONFLICT(day, category, provider, sku, basis, plan, tariff_version) DO UPDATE SET
       attempts = attempts + 1,
       failures = failures + excluded.failures,
       provider_cost = provider_cost + excluded.provider_cost,
       charged = charged + excluded.charged,
       from_credit = from_credit + excluded.from_credit,
       updated_at = MAX(excluded.updated_at, updated_at + 1)`,
    utcDay(ctx.now),
    entry.category,
    entry.provider,
    entry.sku,
    entry.basis,
    entry.plan,
    entry.tariffVersion,
    entry.failed ? 1 : 0,
    entry.providerCost,
    entry.charged,
    entry.fromCredit,
    ctx.now,
  );
};

const allocateFixedInfra = (ctx: OwnerContext, currentPlan: string, level: number): void => {
  const day = utcDay(ctx.now);
  const id = `infra:${day}`;
  if (ctx.db.one("SELECT 1 AS seen FROM billing_cost_ledger WHERE id = ?", id)) return;
  const cost = usdToMicroCents(FIXED_INFRA_TARIFF.usdPerActiveDay);
  ctx.db.run(
    `INSERT INTO billing_cost_ledger
       (id, at, category, provider, sku, quantity_json, provider_cost, basis, outcome, attempt, request_id,
        charged, tariff_version, plan, identity_level)
     VALUES (?, ?, 'infra_fixed', 'cloudflare', 'active_day', NULL, ?, 'estimated', 'succeeded', 1, NULL, 0, ?, ?, ?)`,
    id,
    ctx.now,
    cost,
    TARIFF_VERSION,
    currentPlan,
    level,
  );
  rollUp(ctx, {
    category: "infra_fixed",
    provider: "cloudflare",
    sku: "active_day",
    basis: "estimated",
    plan: currentPlan,
    tariffVersion: TARIFF_VERSION,
    failed: false,
    providerCost: cost,
    charged: 0,
    fromCredit: 0,
  });
};

export const recordCost = (
  ctx: OwnerContext,
  entry: CostEntry,
  chargedMicroCents: number,
  fromCreditMicroCents = 0,
): boolean => {
  const row = ensureAccount(ctx.db, ctx.now);
  const currentPlan = plan(row);
  const level = identityLevel(row);
  const providerCost = Math.max(0, Math.round(entry.providerCostMicroCents));
  const charged = Math.max(0, Math.floor(chargedMicroCents));
  const fromCredit = Math.min(charged, Math.max(0, Math.floor(fromCreditMicroCents)));
  const tariffVersion = entry.tariffVersion ?? TARIFF_VERSION;
  if (ctx.db.one("SELECT 1 AS seen FROM billing_cost_ledger WHERE id = ?", entry.id)) return false;
  ctx.db.run(
    `INSERT INTO billing_cost_ledger
       (id, at, category, provider, sku, quantity_json, provider_cost, basis, outcome, ended_by, reason, platform,
        attempt, request_id, charged, from_credit, tariff_version, plan, identity_level)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    entry.id,
    ctx.now,
    entry.category,
    entry.provider,
    entry.sku ?? null,
    entry.quantity ? JSON.stringify(entry.quantity) : null,
    providerCost,
    entry.basis,
    entry.outcome,
    entry.endedBy ?? null,
    entry.reason ?? null,
    entry.platform ?? null,
    entry.attempt ?? 1,
    entry.requestId ?? null,
    charged,
    fromCredit,
    tariffVersion,
    currentPlan,
    level,
  );
  rollUp(ctx, {
    category: entry.category,
    provider: entry.provider,
    sku: entry.sku ?? "",
    basis: entry.basis,
    plan: currentPlan,
    tariffVersion,
    failed: entry.outcome !== "succeeded",
    providerCost,
    charged,
    fromCredit,
  });
  rollUpOutcome(ctx, entry, charged);
  allocateFixedInfra(ctx, currentPlan, level);
  scheduleCostExport(ctx);
  if (Math.random() < 0.01) {
    ctx.db.run("DELETE FROM billing_cost_ledger WHERE at < ?", ctx.now - COST_LEDGER_RETENTION_MS);
  }
  return true;
};

export const settleSpend = (
  ctx: OwnerContext,
  input: {
    receiptId: string;
    chargeMicroCents: number;
    cost?: CostEntry;
    reservationId?: string;
    release?: boolean;
  },
): { charged: boolean } => {
  pruneReceipts(ctx);
  const amount = Math.max(0, Math.floor(input.chargeMicroCents));
  const fresh = claimReceipt(ctx, input.receiptId, amount);
  if (!fresh) {
    // A retry resends what it sent first; a different amount under the same receipt is a meter fault, never billed.
    const first = ctx.db.one<{ charged: number }>("SELECT charged FROM billing_receipts WHERE id = ?", input.receiptId);
    if (first && first.charged !== amount) {
      console.error(
        JSON.stringify({
          level: "error",
          event: "billing_receipt_conflict",
          receiptId: input.receiptId,
          firstChargedMicroCents: first.charged,
          retriedChargedMicroCents: amount,
        }),
      );
    }
  }
  if (fresh) {
    const fromCredit = amount > 0 ? charge(ctx, amount) : 0;
    if (input.reservationId && amount > 0) {
      ctx.db.run("UPDATE billing_grants SET settled = settled + ? WHERE jti = ?", amount, input.reservationId);
    }
    if (input.cost) recordCost(ctx, input.cost, amount, fromCredit);
  }
  if (input.reservationId && input.release) releaseSpend(ctx, input.reservationId);
  return { charged: fresh };
};

/** What a settled receipt charged, or null when nothing has settled under it yet. */
export const receiptCharged = (ctx: OwnerContext, id: string): number | null =>
  ctx.db.one<{ charged: number }>("SELECT charged FROM billing_receipts WHERE id = ?", id)?.charged ?? null;

const claimReceipt = (ctx: OwnerContext, id: string, charged: number): boolean => {
  if (ctx.db.one("SELECT 1 AS seen FROM billing_receipts WHERE id = ?", id)) return false;
  ctx.db.run(
    "INSERT INTO billing_receipts (id, charged, created_at) VALUES (?, ?, ?)",
    id,
    Math.max(0, Math.floor(charged)),
    ctx.now,
  );
  return true;
};

const pruneReceipts = (ctx: OwnerContext): void => {
  ctx.db.run("DELETE FROM billing_receipts WHERE created_at < ?", ctx.now - RECEIPT_RETENTION_MS);
};

export type UsageBatchResult = {
  accepted: string[];
  duplicate: string[];
  rejected: Array<{ requestId: string; reason: string }>;
};

export const applyGatewayUsage = (ctx: OwnerContext, events: GatewayUsageEvent[]): UsageBatchResult => {
  const result: UsageBatchResult = { accepted: [], duplicate: [], rejected: [] };
  pruneReceipts(ctx);
  for (const event of events) {
    if (event.ownerId !== ctx.ownerId) {
      result.rejected.push({ requestId: event.requestId, reason: "owner_mismatch" });
      continue;
    }
    const charged = event.billable ? Math.max(0, Math.floor(event.chargedMicroCents)) : 0;
    const attempt = Math.max(1, Math.floor(event.attempt ?? 1));
    const scope = `${event.capabilityId}:${event.requestId}${attempt > 1 ? `:${attempt}` : ""}`;
    const legacyReceipt =
      attempt === 1 && ctx.db.one("SELECT 1 AS seen FROM billing_receipts WHERE id = ?", `gw:${event.requestId}`);
    if (legacyReceipt || !claimReceipt(ctx, `gw:${scope}`, charged)) {
      result.duplicate.push(event.requestId);
      continue;
    }
    ctx.db.run("UPDATE billing_grants SET settled = settled + ? WHERE jti = ?", charged, event.capabilityId);
    if (event.kind === "turn" && event.turnId) {
      ctx.db.run("UPDATE billing_grants SET settled = settled + ? WHERE jti = ?", charged, `turn:${event.turnId}`);
    }
    const fromCredit = charged > 0 ? charge(ctx, charged) : 0;
    const providerCost = event.providerCostMicroCents ?? event.usage.costMicroCents ?? event.chargedMicroCents;
    if (event.billable || providerCost > 0) {
      recordCost(
        ctx,
        {
          id: `model:${scope}`,
          category: "model",
          provider: event.provider,
          sku: event.resolvedModel || event.requestedModel,
          quantity: {
            inputTokens: event.usage.inputTokens,
            outputTokens: event.usage.outputTokens,
            cachedInputTokens: event.usage.cachedInputTokens ?? 0,
            cacheWriteTokens: event.usage.cacheWriteTokens ?? 0,
            reasoningTokens: event.usage.reasoningTokens ?? 0,
            durationMs: Math.max(0, event.finishedAt - event.startedAt),
          },
          providerCostMicroCents: event.billable ? providerCost : 0,
          basis: event.costBasis ?? (event.usage.reported && event.usage.costMicroCents !== undefined ? "actual" : "estimated"),
          outcome: event.outcome === "succeeded" ? "succeeded" : event.outcome === "aborted" ? "aborted" : "failed",
          attempt,
          requestId: event.requestId,
          ...(event.tariffVersion ? { tariffVersion: event.tariffVersion } : {}),
        },
        charged,
        fromCredit,
      );
    }
    result.accepted.push(event.requestId);
  }
  return result;
};

export const setAdminPlan = (
  ctx: OwnerContext,
  input: {
    plan?: BillingPlan;
    usageMode?: "default" | "unlimited";
    resetUsage?: boolean;
    spendAllowance?: boolean;
    /** Dev test accounts: 90% of the 5-hour limit used, past the lighter-model share. */
    nearLimit?: boolean;
    complimentary?: boolean;
  },
): void => {
  const row = ensureAccount(ctx.db, ctx.now);
  const nextPlan = input.plan ?? plan(row);
  const planChanged = nextPlan !== plan(row);
  const usageMode = input.usageMode ?? (planChanged ? "default" : row.usage_mode);
  const anchor = nextPlan === "free" ? row.monthly_anchor_at : ctx.now;
  updateAccount(ctx.db, {
    plan: nextPlan,
    usage_mode: usageMode,
    subscription_status: nextPlan === "free" ? "none" : "active",
    current_period_end: 0,
    cancel_at_period_end: 0,
    monthly_anchor_at: anchor,
    ...(input.resetUsage ?? (planChanged || usageMode !== row.usage_mode)
      ? resetWindows(ctx.now, anchor)
      : {}),
    ...(input.spendAllowance
      ? {
          ...resetWindows(ctx.now, anchor),
          rolling_used: SPENT_ALLOWANCE_MICRO_CENTS,
          weekly_used: SPENT_ALLOWANCE_MICRO_CENTS,
          monthly_used: SPENT_ALLOWANCE_MICRO_CENTS,
          total_used: SPENT_ALLOWANCE_MICRO_CENTS,
          credit_balance: 0,
        }
      : {}),
    ...(input.nearLimit
      ? {
          ...resetWindows(ctx.now, anchor),
          rolling_used: Math.round(billingConfig(ctx.env).plans[nextPlan].rollingLimitUsd * 0.9 * MICRO_CENTS_PER_USD),
          credit_balance: 0,
        }
      : {}),
    ...(input.complimentary
      ? { stripe_subscription_id: null, stripe_price_id: null, subscription_status: nextPlan === "free" ? "none" : "complimentary" }
      : {}),
    updated_at: ctx.now,
  });
  // A test account jumped to 90% would otherwise keep its earlier sessions'
  // reservations and get a zero budget; release them as real use would have.
  if (input.nearLimit) ctx.db.run("UPDATE billing_grants SET settled = budget");
};

export const grantAdminCredit = (
  ctx: OwnerContext,
  input: { grantId: string; amountCents: number; note: string },
): { granted: boolean } => {
  const id = `admin:${input.grantId}`;
  if (ctx.db.one("SELECT 1 AS seen FROM billing_credit_purchases WHERE checkout_session_id = ?", id)) {
    return { granted: false };
  }
  const amount = input.amountCents * 1_000_000;
  ctx.db.run(
    "INSERT INTO billing_credit_purchases (checkout_session_id, amount, created_at, note) VALUES (?, ?, ?, ?)",
    id,
    amount,
    ctx.now,
    input.note,
  );
  const row = ensureAccount(ctx.db, ctx.now);
  updateAccount(ctx.db, {
    credit_balance: row.credit_balance + amount,
    credit_purchased: row.credit_purchased + amount,
    updated_at: ctx.now,
  });
  scheduleCostExport(ctx);
  return { granted: true };
};

/**
 * Live voice from 2026-10-07 until the hang-up fix never managed to hang up a
 * provider call (the attach used a wss:// URL, which a Worker's fetch()
 * refuses), so the reaper gave up after the reservation window and billed every
 * delivered call up to its five-minute cap as a separate `voice:<lease>:hangup`
 * receipt. Each such receipt's charge is exactly what was overcharged. This puts
 * it back the way it was taken, once per account: included use inside the
 * current month goes back to the meters it advanced, included use from a month
 * that has already reset comes back as credit (the only way left to return it),
 * and credit-funded use goes back to the credit balance. The ledger and daily
 * rollups stop counting those receipts as charges or attempts.
 */
export const VOICE_HANGUP_REFUND_JOB = "billing.voiceHangupRefund";
const VOICE_HANGUP_REFUND_RECEIPT = "refund:voice-hangup-overcharge";
const VOICE_HANGUP_CREDIT_ID = "admin:voice-hangup-overcharge";
const VOICE_HANGUP_ROWS = "category = 'voice' AND id LIKE 'voice:%:hangup' AND charged > 0";

/** Who ended each attempt and why, and where it came from, plus a daily rollup of attempts by that. */
export const BILLING_COST_OUTCOME_MIGRATION = {
  id: "billing.10-cost-outcome",
  statements: [
    "ALTER TABLE billing_cost_ledger ADD COLUMN ended_by TEXT",
    "ALTER TABLE billing_cost_ledger ADD COLUMN reason TEXT",
    "ALTER TABLE billing_cost_ledger ADD COLUMN platform TEXT",
    `CREATE TABLE billing_outcome_daily (
       day TEXT NOT NULL,
       category TEXT NOT NULL,
       provider TEXT NOT NULL,
       sku TEXT NOT NULL,
       outcome TEXT NOT NULL,
       ended_by TEXT NOT NULL,
       reason TEXT NOT NULL,
       platform TEXT NOT NULL,
       attempts INTEGER NOT NULL,
       charged INTEGER NOT NULL,
       updated_at INTEGER NOT NULL,
       exported_at INTEGER NOT NULL DEFAULT 0,
       PRIMARY KEY (day, category, provider, sku, outcome, ended_by, reason, platform)
     )`,
  ],
};

/** Categories whose attempts the outcome rollup counts: what a person starts and waits on. */
const OUTCOME_CATEGORIES = new Set(["media", "tts", "dictation", "voice"]);

const rollUpOutcome = (ctx: OwnerContext, entry: CostEntry, charged: number): void => {
  if (!OUTCOME_CATEGORIES.has(entry.category)) return;
  ctx.db.run(
    `INSERT INTO billing_outcome_daily
       (day, category, provider, sku, outcome, ended_by, reason, platform, attempts, charged, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)
     ON CONFLICT(day, category, provider, sku, outcome, ended_by, reason, platform) DO UPDATE SET
       attempts = attempts + 1,
       charged = charged + excluded.charged,
       updated_at = MAX(excluded.updated_at, updated_at + 1)`,
    utcDay(ctx.now),
    entry.category,
    entry.provider,
    entry.sku ?? "",
    entry.outcome,
    entry.endedBy ?? "",
    entry.reason ?? "",
    entry.platform ?? "",
    charged,
    ctx.now,
  );
};

export const BILLING_VOICE_HANGUP_REFUND_MIGRATION = {
  id: "billing.9-voice-hangup-refund",
  statements: [
    `INSERT OR IGNORE INTO owner_jobs (id, kind, run_at, payload)
       SELECT '${VOICE_HANGUP_REFUND_JOB}', '${VOICE_HANGUP_REFUND_JOB}', 0, 'null'
       WHERE EXISTS (SELECT 1 FROM billing_cost_ledger WHERE ${VOICE_HANGUP_ROWS})`,
  ],
};

type HangupRow = {
  id: string;
  at: number;
  provider: string;
  sku: string | null;
  basis: string;
  plan: string;
  tariff_version: string;
  outcome: string;
  charged: number;
  from_credit: number;
};

const restoreVoiceHangupOvercharge = (ctx: OwnerContext): void => {
  const rows = ctx.db.all<HangupRow>(
    `SELECT id, at, provider, sku, basis, plan, tariff_version, outcome, charged, from_credit
       FROM billing_cost_ledger WHERE ${VOICE_HANGUP_ROWS}`,
  );
  if (rows.length === 0) return;
  const total = rows.reduce((sum, row) => sum + row.charged, 0);
  const apply = () => {
    if (!claimReceipt(ctx, VOICE_HANGUP_REFUND_RECEIPT, total)) return null;
    const account = ensureAccount(ctx.db, ctx.now);
    const windows = usageSnapshot(billingConfig(ctx.env), account, ctx.now).normalized;
    let rolling = 0;
    let weekly = 0;
    let monthly = 0;
    let expired = 0;
    let credit = 0;
    for (const row of rows) {
      const fromCredit = Math.min(row.charged, Math.max(0, row.from_credit));
      const included = row.charged - fromCredit;
      credit += fromCredit;
      if (row.at < windows.monthly_started_at) {
        expired += included;
        continue;
      }
      monthly += included;
      if (row.at >= windows.weekly_started_at) weekly += included;
      if (row.at >= windows.rolling_started_at) rolling += included;
    }
    const restoredCredit = Math.min(credit, Math.max(0, account.credit_consumed));
    updateAccount(ctx.db, {
      ...windows,
      rolling_used: Math.max(0, windows.rolling_used - rolling),
      weekly_used: Math.max(0, windows.weekly_used - weekly),
      monthly_used: Math.max(0, windows.monthly_used - monthly),
      total_used: Math.max(0, account.total_used - total),
      credit_balance: account.credit_balance + restoredCredit + expired,
      credit_consumed: account.credit_consumed - restoredCredit,
      credit_purchased: account.credit_purchased + expired,
      updated_at: ctx.now,
    });
    if (expired > 0) {
      ctx.db.run(
        "INSERT OR IGNORE INTO billing_credit_purchases (checkout_session_id, amount, created_at, note) VALUES (?, ?, ?, ?)",
        VOICE_HANGUP_CREDIT_ID,
        expired,
        ctx.now,
        "Live voice overcharge from a past billing month, returned as credit",
      );
    }
    for (const row of rows) {
      ctx.db.run("UPDATE billing_cost_ledger SET charged = 0, from_credit = 0 WHERE id = ?", row.id);
      ctx.db.run(
        `UPDATE billing_cost_daily SET
           attempts = MAX(0, attempts - 1),
           failures = MAX(0, failures - ?),
           charged = MAX(0, charged - ?),
           from_credit = MAX(0, from_credit - ?),
           updated_at = MAX(updated_at + 1, ?)
         WHERE day = ? AND category = 'voice' AND provider = ? AND sku = ? AND basis = ? AND plan = ? AND tariff_version = ?`,
        row.outcome === "succeeded" ? 0 : 1,
        row.charged,
        row.from_credit,
        ctx.now,
        utcDay(row.at),
        row.provider,
        row.sku ?? "",
        row.basis,
        row.plan,
        row.tariff_version,
      );
    }
    return { allowance: monthly, credit: restoredCredit, expiredAsCredit: expired };
  };
  const restored = ctx.db.transaction ? ctx.db.transaction(apply) : apply();
  if (!restored) return;
  scheduleCostExport(ctx);
  log("info", "voice_overcharge_restored", {
    ownerId: ctx.ownerId,
    receipts: rows.length,
    refundedMicroCents: total,
    allowanceMicroCents: restored.allowance,
    creditMicroCents: restored.credit,
    expiredAsCreditMicroCents: restored.expiredAsCredit,
  });
};

const SPENT_ALLOWANCE_MICRO_CENTS = 10_000_000_000_000;

const resetWindows = (now: number, anchor: number): Partial<AccountRow> => ({
  rolling_used: 0,
  rolling_started_at: now,
  weekly_used: 0,
  weekly_started_at: weekBounds(now).start,
  monthly_used: 0,
  monthly_started_at: monthBounds(now, anchor).start,
});

type StripeItemPrice = {
  active: boolean;
  currency: string;
  unit_amount: number | null;
  type: string;
  recurring?: { interval?: string; interval_count?: number; usage_type?: string } | null;
};

type StripeSubscription = {
  id: string;
  status: string;
  customer: string;
  cancel_at_period_end?: boolean;
  current_period_start?: number;
  current_period_end?: number;
  metadata?: Record<string, string>;
  items?: {
    data?: Array<{
      price?: { id?: string } & Partial<StripeItemPrice>;
      current_period_start?: number;
      current_period_end?: number;
    }>;
  };
  default_payment_method?: { card?: { brand?: string; last4?: string } } | string | null;
};

const normalizeReturnUrl = (value: string): string => {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new RpcError("BAD_REQUEST", "Invalid return URL.");
  }
  const host = parsed.hostname.toLowerCase();
  const local = host === "localhost" || host === "127.0.0.1" || host === "[::1]";
  if (!local && parsed.protocol !== "https:") {
    throw new RpcError("BAD_REQUEST", "Return URL must use HTTPS outside local development.");
  }
  return parsed.toString();
};

const withCheckoutStatus = (returnUrl: string, status: "success" | "cancel"): string => {
  const parsed = new URL(returnUrl);
  parsed.searchParams.set("checkout", status);
  return parsed.toString();
};

const stripeUnavailable = (error: unknown): RpcError =>
  new RpcError(
    "UNAVAILABLE",
    isStripeError(error) && error.status < 500
      ? error.message
      : "Billing is temporarily unavailable. Try again.",
    { retryable: !(isStripeError(error) && error.status < 500) },
  );

const requireBilling = (env: Cloudflare.Env): void => {
  if (!billingConfig(env).enabled) {
    throw new RpcError("UNAVAILABLE", "Billing isn't set up on this Stella.", { retryable: false });
  }
};

const EMAIL_SHAPE = /^[^\s@<>"]+@[^\s@<>"]+\.[^\s@<>"]+$/;
/** Filling in the email must never cost checkout its deadline: a slow Stripe call is given up quickly. */
const CUSTOMER_EMAIL_TIMEOUT_MS = 4_000;

/**
 * The owner's sign-in email from the account database; null for guests, for the self-hosted owner's
 * placeholder address, or when it isn't a usable address.
 */
const accountEmail = async (ctx: OwnerContext): Promise<string | null> => {
  const row = await ctx.env.DB?.prepare('SELECT "email", "isAnonymous" FROM "user" WHERE "id" = ?')
    .bind(ctx.ownerId)
    .first<{ email: string | null; isAnonymous: number | null }>();
  const email = row && !row.isAnonymous ? row.email?.trim() : null;
  if (!email || email.length > 254 || !EMAIL_SHAPE.test(email)) return null;
  return email.toLowerCase().endsWith(SELFHOST_OWNER_EMAIL_DOMAIN) ? null : email;
};

/**
 * Gives the Stripe customer the account's email when it has none, so Checkout opens with it filled
 * in and receipts reach the right inbox. An email already on the customer is never replaced: the
 * person may have changed it in Stripe. Best effort: checkout goes on without it.
 */
const fillCustomerEmail = async (ctx: OwnerContext, customer: string, known: "empty" | "unknown"): Promise<void> => {
  try {
    const { stripeRequest } = await loadStripe();
    const timeoutMs = CUSTOMER_EMAIL_TIMEOUT_MS;
    if (known === "unknown") {
      const current = await stripeRequest<{ email?: string | null; deleted?: boolean }>(
        ctx.env,
        "GET",
        `/customers/${encodeURIComponent(customer)}`,
        {},
        { timeoutMs },
      );
      if (current.deleted || current.email) return;
    }
    const email = await accountEmail(ctx);
    if (!email) return;
    await stripeRequest(ctx.env, "POST", `/customers/${encodeURIComponent(customer)}`, { email }, { timeoutMs });
  } catch (error) {
    log("error", "billing_customer_email_failed", {
      ownerId: ctx.ownerId,
      customer,
      error: error instanceof Error ? error.message : String(error),
    });
  }
};

const ensureCustomer = async (ctx: OwnerContext): Promise<string> => {
  const row = ensureAccount(ctx.db, ctx.now);
  if (row.stripe_customer_id) {
    await fillCustomerEmail(ctx, row.stripe_customer_id, "unknown");
    return row.stripe_customer_id;
  }
  const { stripeRequest } = await loadStripe();
  // The create stays metadata-only so its idempotency key always replays the same request; the
  // email follows as its own best-effort update.
  const customer = await stripeRequest<{ id: string; email?: string | null }>(
    ctx.env,
    "POST",
    "/customers",
    { metadata: { ownerId: ctx.ownerId } },
    { idempotencyKey: `stella-customer-${ctx.ownerId}` },
  );
  updateAccount(ctx.db, { stripe_customer_id: customer.id, updated_at: ctx.now });
  if (!customer.email) await fillCustomerEmail(ctx, customer.id, "empty");
  return customer.id;
};

const ALREADY_SUBSCRIBED = "You already have a subscription. Use Manage billing to change it.";

const refuseSecondSubscription = (row: AccountRow): void => {
  if (hasLiveSubscription(row)) throw new RpcError("CONFLICT", ALREADY_SUBSCRIBED);
};

const liveStripeSubscription = async (
  ctx: OwnerContext,
  customer: string,
): Promise<StripeSubscription | null> => {
  const { stripeRequest } = await loadStripe();
  const list = await stripeRequest<{ data?: StripeSubscription[] }>(ctx.env, "GET", "/subscriptions", {
    customer,
    status: "all",
    limit: 10,
    expand: ["data.default_payment_method"],
  });
  const active = (list.data ?? []).filter(
    (subscription) => subscription.status !== "complimentary" && ACTIVE_SUBSCRIPTION_STATUSES.has(subscription.status),
  );
  if (active.length > 1) {
    // More than one live subscription can't be represented by one account; flag it for a person
    // to resolve (refund or cancel the extra one) rather than silently tracking one of them.
    console.error(
      JSON.stringify({
        level: "error",
        event: "billing_duplicate_subscriptions",
        ownerId: ctx.ownerId,
        subscriptionIds: active.map((subscription) => subscription.id),
      }),
    );
  }
  const tracked = readAccount(ctx.db, ctx.now).stripe_subscription_id;
  return active.find((subscription) => subscription.id === tracked) ?? active[0] ?? null;
};

type CheckoutKind = "subscription" | "credit";

type CheckoutRow = {
  session_id: string;
  kind: CheckoutKind;
  plan: string | null;
  amount_cents: number | null;
  url: string | null;
  state: "open" | "fulfilled" | "expired";
  created_at: number;
  expires_at: number;
};

type StripeCheckoutSession = {
  id: string;
  status?: "open" | "complete" | "expired" | null;
  url?: string | null;
  mode?: string;
  payment_status?: string;
  subscription?: string | { id?: string } | null;
  payment_intent?: string | { id?: string } | null;
  metadata?: Record<string, string> | null;
  amount_subtotal?: number | null;
};

/** Stripe allows 30 minutes to 24 hours; two hours bounds how long an open checkout can linger. */
const CHECKOUT_LIFETIME_MS = 2 * 60 * 60 * 1000;
/** A completed checkout the webhook hasn't posted by then is read back from Stripe. */
const CHECKOUT_REPAIR_DELAY_MS = 15 * 60 * 1000;
/**
 * Delayed payment methods can settle days after the session completes. A checkout still open
 * after this is read back less often, but stays open until Stripe gives a final answer.
 */
const CHECKOUT_REPAIR_HORIZON_MS = 8 * 24 * 60 * 60 * 1000;
const CHECKOUT_SLOW_REPAIR_DELAY_MS = 6 * 60 * 60 * 1000;

const idOf = (value: unknown): string | null =>
  typeof value === "string"
    ? value
    : value && typeof value === "object" && typeof (value as { id?: unknown }).id === "string"
      ? (value as { id: string }).id
      : null;

const recordCheckout = (
  ctx: OwnerContext,
  session: { id: string; url: string },
  kind: CheckoutKind,
  details: { plan?: string; amountCents?: number },
): void => {
  ctx.db.run(
    `INSERT INTO billing_checkouts (session_id, kind, plan, amount_cents, url, state, created_at, expires_at)
     VALUES (?, ?, ?, ?, ?, 'open', ?, ?)
     ON CONFLICT(session_id) DO NOTHING`,
    session.id,
    kind,
    details.plan ?? null,
    details.amountCents ?? null,
    session.url,
    ctx.now,
    ctx.now + CHECKOUT_LIFETIME_MS,
  );
  scheduleCheckoutRepair(ctx, ctx.now + CHECKOUT_REPAIR_DELAY_MS);
};

const resolveCheckout = (ctx: OwnerContext, sessionId: string, state: "fulfilled" | "expired"): void => {
  ctx.db.run(
    "UPDATE billing_checkouts SET state = ?, url = NULL, resolved_at = ? WHERE session_id = ? AND state = 'open'",
    state,
    ctx.now,
    sessionId,
  );
};

const scheduleCheckoutRepair = (ctx: OwnerContext, runAt: number): void => {
  const pending = ctx.db.one<{ run_at: number }>("SELECT run_at FROM owner_jobs WHERE id = ?", CHECKOUT_REPAIR_JOB);
  if (pending && pending.run_at <= runAt) return;
  ctx.jobs.schedule(CHECKOUT_REPAIR_JOB, runAt, null, { id: CHECKOUT_REPAIR_JOB });
};

const fetchCheckoutSession = async (ctx: OwnerContext, id: string): Promise<StripeCheckoutSession> => {
  const { stripeRequest } = await loadStripe();
  return await stripeRequest<StripeCheckoutSession>(ctx.env, "GET", `/checkout/sessions/${encodeURIComponent(id)}`);
};

/** Posts a paid credit checkout once, keyed by its Checkout Session. */
const fulfillCredit = (ctx: OwnerContext, session: StripeCheckoutSession): void => {
  const metadata = session.metadata ?? {};
  const chosen = Number(metadata.amountCents);
  const cents = Number.isSafeInteger(chosen) && chosen > 0
    ? chosen
    : Math.max(0, Math.floor(Number(session.amount_subtotal ?? 0)));
  const paymentIntent = idOf(session.payment_intent);
  const known = ctx.db.one<{ payment_intent: string | null }>(
    "SELECT payment_intent FROM billing_credit_purchases WHERE checkout_session_id = ?",
    session.id,
  );
  if (known) {
    if (!known.payment_intent && paymentIntent) {
      ctx.db.run(
        "UPDATE billing_credit_purchases SET payment_intent = ? WHERE checkout_session_id = ?",
        paymentIntent,
        session.id,
      );
    }
    resolveCheckout(ctx, session.id, "fulfilled");
    reconcilePaymentAdjustments(ctx, session.id);
    return;
  }
  const amount = cents * 1_000_000;
  ctx.db.run(
    "INSERT INTO billing_credit_purchases (checkout_session_id, amount, created_at, payment_intent) VALUES (?, ?, ?, ?)",
    session.id,
    amount,
    ctx.now,
    paymentIntent,
  );
  const row = ensureAccount(ctx.db, ctx.now);
  updateAccount(ctx.db, {
    credit_balance: row.credit_balance + amount,
    credit_purchased: row.credit_purchased + amount,
    updated_at: ctx.now,
  });
  resolveCheckout(ctx, session.id, "fulfilled");
  // A refund or dispute Stripe reported before this purchase was posted applies now.
  reconcilePaymentAdjustments(ctx, session.id);
  scheduleCostExport(ctx);
};

/**
 * Applies what Stripe says about one of this owner's checkouts: a paid credit
 * purchase is posted, a completed subscription checkout imports the
 * subscription, an expired one is closed. Anything else stays open.
 */
const settleCheckoutSession = async (ctx: OwnerContext, session: StripeCheckoutSession): Promise<void> => {
  const metadata = session.metadata ?? {};
  if (session.mode === "payment" && metadata.purpose === "usage_credit") {
    if (session.status === "complete" && session.payment_status === "paid") fulfillCredit(ctx, session);
    else if (session.status === "expired") resolveCheckout(ctx, session.id, "expired");
    return;
  }
  if (session.mode === "subscription") {
    const subscriptionId = idOf(session.subscription);
    if (session.status === "complete" && subscriptionId) {
      syncSubscription(ctx, await fetchSubscription(ctx, subscriptionId));
      resolveCheckout(ctx, session.id, "fulfilled");
    } else if (session.status === "expired") {
      resolveCheckout(ctx, session.id, "expired");
    }
  }
};

/**
 * A credit checkout Stripe calls complete but unpaid is waiting on a delayed payment; its
 * PaymentIntent says whether that payment failed for good. Paid ones are posted by the session.
 */
const closeFailedCreditPayment = async (ctx: OwnerContext, session: StripeCheckoutSession): Promise<void> => {
  const metadata = session.metadata ?? {};
  if (session.mode !== "payment" || metadata.purpose !== "usage_credit") return;
  if (session.status !== "complete" || session.payment_status === "paid") return;
  const paymentIntent = idOf(session.payment_intent);
  if (!paymentIntent) return;
  const { stripeRequest } = await loadStripe();
  const intent = await stripeRequest<{ status?: string }>(
    ctx.env,
    "GET",
    `/payment_intents/${encodeURIComponent(paymentIntent)}`,
  );
  if (intent.status === "canceled" || intent.status === "requires_payment_method") {
    resolveCheckout(ctx, session.id, "expired");
  }
};

/**
 * Reads every open checkout back from Stripe and settles it from Stripe's answer; a checkout is
 * never closed from its age alone. Reschedules itself while any is still open, less often once
 * all of them are past the horizon.
 */
const repairCheckouts = (ctx: OwnerContext): Promise<void> =>
  inStripeOrder(ctx, async () => {
    const open = ctx.db.all<CheckoutRow>(
      "SELECT * FROM billing_checkouts WHERE state = 'open' ORDER BY created_at LIMIT 25",
    );
    const { StripeError } = await loadStripe();
    for (const row of open) {
      let session: StripeCheckoutSession;
      try {
        session = await fetchCheckoutSession(ctx, row.session_id);
      } catch (error) {
        if (error instanceof StripeError && error.status === 404) {
          resolveCheckout(ctx, row.session_id, "expired");
          continue;
        }
        throw error;
      }
      await settleCheckoutSession(ctx, session);
      await closeFailedCreditPayment(ctx, session);
    }
    const left = ctx.db.one<{ count: number; newest: number | null }>(
      "SELECT COUNT(*) AS count, MAX(created_at) AS newest FROM billing_checkouts WHERE state = 'open'",
    );
    if ((left?.count ?? 0) > 0) {
      const recent = (left?.newest ?? 0) >= ctx.now - CHECKOUT_REPAIR_HORIZON_MS;
      const delay = recent ? CHECKOUT_REPAIR_DELAY_MS : CHECKOUT_SLOW_REPAIR_DELAY_MS;
      ctx.jobs.schedule(CHECKOUT_REPAIR_JOB, ctx.now + delay, null, { id: CHECKOUT_REPAIR_JOB });
    }
  });

/**
 * At most one subscription checkout is open per account. A second request for
 * the same plan gets the same checkout back; one for another plan expires the
 * open one first. Two devices could otherwise each open a checkout and both be
 * paid, leaving two subscriptions that one local subscription id can't track.
 */
const reuseOpenSubscriptionCheckout = async (
  ctx: OwnerContext,
  wanted: string,
): Promise<{ url: string; sessionId: string } | null> => {
  const open = ctx.db.all<CheckoutRow>(
    "SELECT * FROM billing_checkouts WHERE state = 'open' AND kind = 'subscription' ORDER BY created_at DESC",
  );
  const { stripeRequest, StripeError } = await loadStripe();
  for (const row of open) {
    let session: StripeCheckoutSession;
    try {
      session = await fetchCheckoutSession(ctx, row.session_id);
    } catch (error) {
      if (error instanceof StripeError && error.status === 404) {
        resolveCheckout(ctx, row.session_id, "expired");
        continue;
      }
      throw error;
    }
    if (session.status !== "open") {
      await settleCheckoutSession(ctx, session);
      if (session.status === "complete") throw new RpcError("CONFLICT", ALREADY_SUBSCRIBED);
      continue;
    }
    if (row.plan === wanted && session.url) return { url: session.url, sessionId: session.id };
    try {
      await stripeRequest(ctx.env, "POST", `/checkout/sessions/${encodeURIComponent(session.id)}/expire`);
    } catch (error) {
      // It may have completed in the meantime: read it again and settle that instead.
      const again = await fetchCheckoutSession(ctx, session.id);
      if (again.status === "open") throw error;
      await settleCheckoutSession(ctx, again);
      if (again.status === "complete") throw new RpcError("CONFLICT", ALREADY_SUBSCRIBED);
      continue;
    }
    resolveCheckout(ctx, session.id, "expired");
  }
  return null;
};

const checkoutExpiry = (ctx: OwnerContext): number => Math.floor((ctx.now + CHECKOUT_LIFETIME_MS) / 1000);

const checkout = async (
  ctx: OwnerContext,
  args: BillingCalls["billing.checkout"]["args"],
): Promise<{ url: string; sessionId: string }> => {
  requireBilling(ctx.env);
  const source = args.source?.trim().toLowerCase() || "web";
  if (source === "ios" && args.appStoreCountry?.trim().toUpperCase() !== "USA") {
    throw new RpcError("FORBIDDEN", "In-app subscriptions aren't available in your App Store region.");
  }
  enforceOwnerRateLimit(
    ctx.db,
    ctx.now,
    "billing.stripe",
    STRIPE_RATE_LIMIT,
    "Too many checkout requests. Please wait a moment and try again.",
  );
  const config = billingConfig(ctx.env);
  const returnUrl = normalizeReturnUrl(args.returnUrl);
  refuseSecondSubscription(ensureAccount(ctx.db, ctx.now));
  try {
    const customer = await ensureCustomer(ctx);
    // One checkout decision at a time per account, in the same order as Stripe imports.
    return await inStripeOrder(ctx, async () => {
      const live = await liveStripeSubscription(ctx, customer);
      if (live) {
        syncSubscription(ctx, live);
        refuseSecondSubscription(ensureAccount(ctx.db, ctx.now));
        throw new RpcError("CONFLICT", ALREADY_SUBSCRIBED);
      }
      const reused = await reuseOpenSubscriptionCheckout(ctx, args.plan);
      if (reused) return reused;
      const metadata = { ownerId: ctx.ownerId, plan: args.plan, source };
      const { stripeRequest, StripeError } = await loadStripe();
      const priceId = await verifyStripePrice(ctx.env, config, args.plan);
      const session = await stripeRequest<{ id: string; url: string | null }>(ctx.env, "POST", "/checkout/sessions", {
        mode: "subscription",
        ui_mode: "hosted_page",
        customer,
        client_reference_id: ctx.ownerId,
        line_items: [{ price: priceId, quantity: 1 }],
        allow_promotion_codes: true,
        success_url: withCheckoutStatus(returnUrl, "success"),
        cancel_url: withCheckoutStatus(returnUrl, "cancel"),
        managed_payments: { enabled: true },
        billing_address_collection: "auto",
        customer_update: { address: "auto", name: "auto" },
        expires_at: checkoutExpiry(ctx),
        metadata,
        subscription_data: { metadata },
      });
      if (!session.url) throw new StripeError(502, "Stripe returned no checkout URL.");
      recordCheckout(ctx, { id: session.id, url: session.url }, "subscription", { plan: args.plan });
      return { url: session.url, sessionId: session.id };
    });
  } catch (error) {
    if (error instanceof RpcError) throw error;
    if (error instanceof StripePriceMismatchError) {
      throw new RpcError("UNAVAILABLE", "This plan can't be bought right now. Try again later.", { retryable: false });
    }
    throw stripeUnavailable(error);
  }
};

const creditCheckout = async (
  ctx: OwnerContext,
  args: BillingCalls["billing.creditCheckout"]["args"],
): Promise<{ url: string; sessionId: string }> => {
  requireBilling(ctx.env);
  const amountCents = Math.floor(args.amountCents);
  if (amountCents < CREDIT_MIN_CENTS || amountCents > CREDIT_MAX_CENTS) {
    throw new RpcError(
      "BAD_REQUEST",
      `Credit amount must be between $${CREDIT_MIN_CENTS / 100} and $${CREDIT_MAX_CENTS / 100}.`,
    );
  }
  enforceOwnerRateLimit(
    ctx.db,
    ctx.now,
    "billing.stripe",
    STRIPE_RATE_LIMIT,
    "Too many checkout requests. Please wait a moment and try again.",
  );
  const returnUrl = normalizeReturnUrl(args.returnUrl);
  try {
    const { stripeRequest, StripeError } = await loadStripe();
    const customer = await ensureCustomer(ctx);
    const metadata = { ownerId: ctx.ownerId, purpose: "usage_credit", amountCents: String(amountCents) };
    const session = await stripeRequest<{ id: string; url: string | null }>(ctx.env, "POST", "/checkout/sessions", {
      mode: "payment",
      ui_mode: "hosted_page",
      customer,
      client_reference_id: ctx.ownerId,
      line_items: [
        {
          price_data: {
            currency: CREDIT_CURRENCY,
            unit_amount: amountCents,
            product_data: { name: "Stella extra usage credit", tax_code: CREDIT_TAX_CODE },
          },
          quantity: 1,
        },
      ],
      success_url: withCheckoutStatus(returnUrl, "success"),
      cancel_url: withCheckoutStatus(returnUrl, "cancel"),
      managed_payments: { enabled: true },
      billing_address_collection: "auto",
      customer_update: { address: "auto", name: "auto" },
      expires_at: checkoutExpiry(ctx),
      metadata,
      payment_intent_data: { metadata },
    });
    if (!session.url) throw new StripeError(502, "Stripe returned no checkout URL.");
    recordCheckout(ctx, { id: session.id, url: session.url }, "credit", { amountCents });
    return { url: session.url, sessionId: session.id };
  } catch (error) {
    if (error instanceof RpcError) throw error;
    throw stripeUnavailable(error);
  }
};

const portal = async (
  ctx: OwnerContext,
  args: BillingCalls["billing.portal"]["args"],
): Promise<{ url: string }> => {
  const customer = readAccount(ctx.db, ctx.now).stripe_customer_id;
  if (!customer) throw new RpcError("NOT_FOUND", "There is no billing account to manage yet.");
  enforceOwnerRateLimit(
    ctx.db,
    ctx.now,
    "billing.stripe",
    STRIPE_RATE_LIMIT,
    "Too many billing requests. Please wait a moment and try again.",
  );
  try {
    const { stripeRequest } = await loadStripe();
    const session = await stripeRequest<{ url: string }>(ctx.env, "POST", "/billing_portal/sessions", {
      customer,
      return_url: normalizeReturnUrl(args.returnUrl),
    });
    return { url: session.url };
  } catch (error) {
    throw stripeUnavailable(error);
  }
};

const syncSubscription = (ctx: OwnerContext, subscription: StripeSubscription): void => {
  const row = ensureAccount(ctx.db, ctx.now);
  if (row.stripe_customer_id && subscription.customer !== row.stripe_customer_id) return;
  const item = subscription.items?.data?.[0];
  const priceId = item?.price?.id ?? null;
  const mapped = planForStripePrice(billingConfig(ctx.env), priceId);
  const mismatch = mapped && item?.price?.unit_amount !== undefined
    ? priceMismatch(mapped, { ...(item.price as StripeItemPrice), active: true, id: priceId ?? "" })
    : null;
  if (mismatch) {
    console.error(JSON.stringify({ event: "billing_subscription_price_mismatch", plan: mapped, priceId, mismatch }));
  }
  const paid = mismatch ? null : mapped;
  const live = subscription.status !== "complimentary" && ACTIVE_SUBSCRIPTION_STATUSES.has(subscription.status);
  // A live subscription on a price this Stella can't map (a legacy, archived or
  // misconfigured price) is quarantined, not demoted: an account already on a
  // paid plan from this same subscription keeps it until someone resolves the
  // price. Only a subscription that never mapped stays on Free, and it is logged.
  const quarantined = live && !paid;
  const keepsPlan =
    quarantined && row.stripe_subscription_id === subscription.id && plan(row) !== "free" ? plan(row) : null;
  if (quarantined) {
    console.error(
      JSON.stringify({
        level: "error",
        event: "billing_subscription_unmapped_price",
        ownerId: ctx.ownerId,
        subscriptionId: subscription.id,
        priceId,
        keptPlan: keepsPlan,
      }),
    );
  }
  const nextPlan: BillingPlan = live && paid ? paid : (keepsPlan ?? "free");
  if (row.subscription_status === "complimentary" && subscription.id !== row.stripe_subscription_id) return;
  if (
    row.stripe_subscription_id &&
    row.stripe_subscription_id !== subscription.id &&
    nextPlan === "free" &&
    plan(row) !== "free"
  ) {
    return;
  }
  const periodStart = (item?.current_period_start ?? subscription.current_period_start ?? 0) * 1000;
  const periodEnd = (item?.current_period_end ?? subscription.current_period_end ?? 0) * 1000;
  const anchor = nextPlan === "free" ? row.monthly_anchor_at : periodStart || ctx.now;
  const card =
    typeof subscription.default_payment_method === "object" && subscription.default_payment_method
      ? subscription.default_payment_method.card
      : undefined;
  // Meters start over only when a Free account starts paying. A change between
  // tiers (or back to Free) keeps the use already incurred in the current
  // windows, measured against the new plan's limits; the monthly window still
  // restarts on its own when Stripe starts a new billing period.
  const startsPaying = plan(row) === "free" && nextPlan !== "free";
  updateAccount(ctx.db, {
    plan: nextPlan,
    usage_mode: nextPlan === plan(row) ? row.usage_mode : "default",
    subscription_status: subscription.status,
    stripe_customer_id: subscription.customer,
    stripe_subscription_id: subscription.id,
    stripe_price_id: nextPlan === "free" ? null : (keepsPlan ? row.stripe_price_id : priceId),
    current_period_end: periodEnd,
    cancel_at_period_end: subscription.cancel_at_period_end ? 1 : 0,
    ...(card ? { payment_method_brand: card.brand ?? null, payment_method_last4: card.last4 ?? null } : {}),
    monthly_anchor_at: anchor,
    ...(startsPaying ? resetWindows(ctx.now, anchor) : {}),
    updated_at: ctx.now,
  });
  if (nextPlan !== plan(row)) scheduleCostExport(ctx);
};

const fetchSubscription = async (ctx: OwnerContext, id: string) => {
  const { stripeRequest } = await loadStripe();
  return await stripeRequest<StripeSubscription>(ctx.env, "GET", `/subscriptions/${encodeURIComponent(id)}`, {
    expand: ["default_payment_method"],
  });
};

const subscriptionIdOf = (object: Record<string, unknown>): string | null => {
  const direct = object.subscription;
  if (typeof direct === "string") return direct;
  const parent = object.parent as { subscription_details?: { subscription?: unknown } } | undefined;
  const nested = parent?.subscription_details?.subscription;
  return typeof nested === "string" ? nested : null;
};

const stripeOrder = new Map<string, Promise<unknown>>();

/**
 * Every import of a Stripe subscription into the account runs here, one at a time per account,
 * from before its read of Stripe until its write. A Stripe read dates only the moment it was
 * sampled, so two imports that overlap could otherwise write an older plan over a newer one.
 */
const inStripeOrder = <T>(ctx: OwnerContext, work: () => Promise<T>): Promise<T> => {
  const previous = stripeOrder.get(ctx.ownerId) ?? Promise.resolve();
  const run = previous.catch(() => undefined).then(work);
  stripeOrder.set(ctx.ownerId, run);
  void run
    .catch(() => undefined)
    .finally(() => {
      if (stripeOrder.get(ctx.ownerId) === run) stripeOrder.delete(ctx.ownerId);
    });
  return run;
};

export const applyStripeEvent = (ctx: OwnerContext, event: StripeEvent): Promise<void> =>
  inStripeOrder(ctx, () => applyStripeEventInOrder(ctx, event));

const refreshSubscription = (ctx: OwnerContext): Promise<void> =>
  inStripeOrder(ctx, async () => {
    const id = readAccount(ctx.db, ctx.now).stripe_subscription_id;
    if (!id) return;
    const { StripeError } = await loadStripe();
    let subscription: StripeSubscription;
    try {
      subscription = await fetchSubscription(ctx, id);
    } catch (error) {
      if (error instanceof StripeError && error.status === 404) return;
      throw error;
    }
    syncSubscription(ctx, subscription);
  });

type CreditPurchaseRow = {
  checkout_session_id: string;
  amount: number;
  payment_intent: string | null;
  reversed: number;
  disputed: number;
  dispute_taken: number;
  unrecovered: number;
};

type DisputeState = "open" | "won" | "lost";

type PaymentAdjustmentRow = {
  payment_intent: string;
  checkout_session_id: string;
  /** The charge in cents; refunds and disputes take back that share of the purchase. */
  charge_amount: number | null;
  /** Stripe's cumulative `amount_refunded`, in cents; only ever grows. */
  refunded: number;
  dispute_id: string | null;
  dispute_amount: number | null;
  /** What Stripe last said about the dispute; once won or lost it never changes back. */
  dispute_state: DisputeState | null;
  /** How much of the dispute the purchase reflects: nothing yet, held, or closed as won or lost. */
  dispute_applied: "held" | DisputeState | null;
};

/**
 * The credit checkout a payment paid for, and its posted purchase if there is one yet: by its
 * PaymentIntent, else via the Checkout Session Stripe has for it. A payment that isn't one of
 * this owner's credit checkouts (a subscription invoice) is null.
 */
const creditPaymentFor = async (
  ctx: OwnerContext,
  paymentIntent: string | null,
): Promise<{ sessionId: string; purchase: CreditPurchaseRow | null } | null> => {
  if (!paymentIntent) return null;
  const direct = ctx.db.one<CreditPurchaseRow>(
    "SELECT * FROM billing_credit_purchases WHERE payment_intent = ?",
    paymentIntent,
  );
  if (direct) return { sessionId: direct.checkout_session_id, purchase: direct };
  const known = ctx.db.one<{ checkout_session_id: string }>(
    "SELECT checkout_session_id FROM billing_payment_adjustments WHERE payment_intent = ?",
    paymentIntent,
  );
  let sessionId = known?.checkout_session_id ?? null;
  if (!sessionId) {
    const { stripeRequest } = await loadStripe();
    const list = await stripeRequest<{ data?: StripeCheckoutSession[] }>(ctx.env, "GET", "/checkout/sessions", {
      payment_intent: paymentIntent,
      limit: 1,
    });
    const session = list.data?.[0];
    if (!session?.id) return null;
    const metadata = session.metadata ?? {};
    const ours =
      ctx.db.one("SELECT 1 AS found FROM billing_credit_purchases WHERE checkout_session_id = ?", session.id) ||
      ctx.db.one("SELECT 1 AS found FROM billing_checkouts WHERE session_id = ? AND kind = 'credit'", session.id) ||
      (session.mode === "payment" && metadata.purpose === "usage_credit" && metadata.ownerId === ctx.ownerId);
    if (!ours) return null;
    sessionId = session.id;
  }
  const purchase = ctx.db.one<CreditPurchaseRow>(
    "SELECT * FROM billing_credit_purchases WHERE checkout_session_id = ?",
    sessionId,
  );
  if (purchase && !purchase.payment_intent) {
    ctx.db.run(
      "UPDATE billing_credit_purchases SET payment_intent = ? WHERE checkout_session_id = ?",
      paymentIntent,
      sessionId,
    );
  }
  return { sessionId, purchase: purchase ? { ...purchase, payment_intent: paymentIntent } : null };
};

/** The payment's adjustment row, created on first sight; a hold placed before it existed is carried over. */
const ensurePaymentAdjustment = (
  ctx: OwnerContext,
  paymentIntent: string,
  payment: { sessionId: string; purchase: CreditPurchaseRow | null },
): PaymentAdjustmentRow => {
  ctx.db.run(
    `INSERT INTO billing_payment_adjustments (payment_intent, checkout_session_id, dispute_applied, updated_at)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(payment_intent) DO NOTHING`,
    paymentIntent,
    payment.sessionId,
    payment.purchase && payment.purchase.disputed > 0 ? "held" : null,
    ctx.now,
  );
  return ctx.db.one<PaymentAdjustmentRow>(
    "SELECT * FROM billing_payment_adjustments WHERE payment_intent = ?",
    paymentIntent,
  )!;
};

/**
 * Takes credit back from the balance, never below zero. What was already spent
 * can't be taken back here; it is recorded on the purchase and logged for a
 * person to settle, never turned into a debt that blocks the account.
 */
const takeBackCredit = (
  ctx: OwnerContext,
  purchase: CreditPurchaseRow,
  amount: number,
  reason: "refund" | "dispute",
): number => {
  const row = ensureAccount(ctx.db, ctx.now);
  const taken = Math.min(amount, Math.max(0, row.credit_balance));
  const unrecovered = amount - taken;
  updateAccount(ctx.db, { credit_balance: row.credit_balance - taken, updated_at: ctx.now });
  if (unrecovered > 0) {
    ctx.db.run(
      "UPDATE billing_credit_purchases SET unrecovered = unrecovered + ? WHERE checkout_session_id = ?",
      unrecovered,
      purchase.checkout_session_id,
    );
    console.error(
      JSON.stringify({
        level: "error",
        event: "billing_credit_reversal_unrecovered",
        reason,
        ownerId: ctx.ownerId,
        checkoutSessionId: purchase.checkout_session_id,
        unrecoveredUsd: usd(unrecovered),
      }),
    );
  }
  scheduleCostExport(ctx);
  return taken;
};

const reduceCreditPurchased = (ctx: OwnerContext, amount: number): void => {
  const row = ensureAccount(ctx.db, ctx.now);
  updateAccount(ctx.db, { credit_purchased: Math.max(0, row.credit_purchased - amount), updated_at: ctx.now });
};

const readPurchase = (ctx: OwnerContext, sessionId: string): CreditPurchaseRow | null =>
  ctx.db.one<CreditPurchaseRow>("SELECT * FROM billing_credit_purchases WHERE checkout_session_id = ?", sessionId);

/** The part of a purchase that `cents` of its charge paid for; all of it when the charge is unknown. */
const shareOf = (purchase: CreditPurchaseRow, cents: number | null, chargeAmount: number | null): number =>
  chargeAmount && chargeAmount > 0 && cents !== null && cents > 0
    ? Math.min(purchase.amount, Math.floor((purchase.amount * Math.min(cents, chargeAmount)) / chargeAmount))
    : purchase.amount;

/**
 * Brings a posted purchase in line with everything Stripe has said about its payment. Each
 * step applies once however often this runs, in whatever order the events came: a refund
 * reverses its share once, an open dispute holds its share once, and a closed dispute
 * returns or reverses the hold (or, closed before it was ever held, reverses a lost share).
 */
const reconcilePaymentAdjustments = (ctx: OwnerContext, sessionId: string): void => {
  const adjustment = ctx.db.one<PaymentAdjustmentRow>(
    "SELECT * FROM billing_payment_adjustments WHERE checkout_session_id = ?",
    sessionId,
  );
  let purchase = readPurchase(ctx, sessionId);
  if (!adjustment || !purchase) return;

  if (adjustment.refunded > 0 && adjustment.charge_amount) {
    const target = shareOf(purchase, adjustment.refunded, adjustment.charge_amount);
    const delta = target - purchase.reversed;
    if (delta > 0) {
      ctx.db.run(
        "UPDATE billing_credit_purchases SET reversed = reversed + ? WHERE checkout_session_id = ?",
        delta,
        sessionId,
      );
      takeBackCredit(ctx, purchase, delta, "refund");
      reduceCreditPurchased(ctx, delta);
      purchase = readPurchase(ctx, sessionId)!;
    }
  }

  const state = adjustment.dispute_state;
  const applied = state === "open" ? "held" : state;
  if (!state || adjustment.dispute_applied === applied) return;
  const share = shareOf(purchase, adjustment.dispute_amount, adjustment.charge_amount);
  if (state === "open") {
    if (adjustment.dispute_applied !== null) return;
    const held = Math.max(0, Math.min(share, purchase.amount - purchase.reversed));
    const taken = held > 0 ? takeBackCredit(ctx, purchase, held, "dispute") : 0;
    ctx.db.run(
      "UPDATE billing_credit_purchases SET disputed = ?, dispute_taken = ? WHERE checkout_session_id = ?",
      held,
      taken,
      sessionId,
    );
  } else if (adjustment.dispute_applied === "held") {
    if (state === "won") {
      const row = ensureAccount(ctx.db, ctx.now);
      updateAccount(ctx.db, { credit_balance: row.credit_balance + purchase.dispute_taken, updated_at: ctx.now });
      ctx.db.run(
        `UPDATE billing_credit_purchases
            SET unrecovered = MAX(0, unrecovered - ?), disputed = 0, dispute_taken = 0
          WHERE checkout_session_id = ?`,
        purchase.disputed - purchase.dispute_taken,
        sessionId,
      );
    } else {
      ctx.db.run(
        "UPDATE billing_credit_purchases SET reversed = reversed + disputed, disputed = 0, dispute_taken = 0 WHERE checkout_session_id = ?",
        sessionId,
      );
      reduceCreditPurchased(ctx, purchase.disputed);
    }
    scheduleCostExport(ctx);
  } else if (state === "lost") {
    // Closed as lost before any hold was placed: reverse the disputed share directly.
    const lost = Math.max(0, Math.min(share, purchase.amount - purchase.reversed));
    if (lost > 0) {
      ctx.db.run(
        "UPDATE billing_credit_purchases SET reversed = reversed + ? WHERE checkout_session_id = ?",
        lost,
        sessionId,
      );
      takeBackCredit(ctx, purchase, lost, "dispute");
      reduceCreditPurchased(ctx, lost);
    }
  }
  ctx.db.run(
    "UPDATE billing_payment_adjustments SET dispute_applied = ?, updated_at = ? WHERE payment_intent = ?",
    applied,
    ctx.now,
    adjustment.payment_intent,
  );
};

/** Records a charge's cumulative refund on its credit payment and applies it if the purchase is posted. */
const recordRefund = async (ctx: OwnerContext, charge: Record<string, unknown>): Promise<void> => {
  const paymentIntent = idOf(charge.payment_intent);
  const paid = Number(charge.amount);
  const refunded = Number(charge.amount_refunded);
  if (!paymentIntent || !Number.isFinite(paid) || paid <= 0 || !Number.isFinite(refunded) || refunded <= 0) return;
  const payment = await creditPaymentFor(ctx, paymentIntent);
  if (!payment) return;
  ensurePaymentAdjustment(ctx, paymentIntent, payment);
  ctx.db.run(
    `UPDATE billing_payment_adjustments
        SET refunded = MAX(refunded, ?), charge_amount = COALESCE(charge_amount, ?), updated_at = ?
      WHERE payment_intent = ?`,
    Math.floor(refunded),
    Math.floor(paid),
    ctx.now,
    paymentIntent,
  );
  reconcilePaymentAdjustments(ctx, payment.sessionId);
};

/**
 * Records what a dispute event says on its credit payment and applies it if the purchase is
 * posted. A closed event wins over any open one, whichever arrives first: Stripe doesn't
 * order its events, and an older "created" must not hold credit for a dispute already closed.
 */
const recordDispute = async (
  ctx: OwnerContext,
  dispute: Record<string, unknown>,
  closed: boolean,
): Promise<void> => {
  let paymentIntent = idOf(dispute.payment_intent);
  let chargeAmount: number | null = null;
  const chargeId = idOf(dispute.charge);
  if (chargeId) {
    const { stripeRequest } = await loadStripe();
    const charge = await stripeRequest<{ amount?: number; payment_intent?: unknown }>(
      ctx.env,
      "GET",
      `/charges/${encodeURIComponent(chargeId)}`,
    );
    chargeAmount = typeof charge.amount === "number" && charge.amount > 0 ? charge.amount : null;
    paymentIntent ??= idOf(charge.payment_intent);
  }
  if (!paymentIntent) return;
  const payment = await creditPaymentFor(ctx, paymentIntent);
  if (!payment) return;
  const adjustment = ensurePaymentAdjustment(ctx, paymentIntent, payment);
  const disputeId = typeof dispute.id === "string" ? dispute.id : null;
  if (adjustment.dispute_id && disputeId && adjustment.dispute_id !== disputeId) {
    // A charge has at most one dispute; another id is logged rather than mixed into this one.
    console.error(
      JSON.stringify({
        level: "error",
        event: "billing_second_dispute",
        ownerId: ctx.ownerId,
        paymentIntent,
        disputeId,
        knownDisputeId: adjustment.dispute_id,
      }),
    );
    return;
  }
  const status = String(dispute.status ?? "");
  const said: DisputeState = status === "lost" ? "lost" : closed || status === "won" || status === "warning_closed" ? "won" : "open";
  const terminal = adjustment.dispute_state === "won" || adjustment.dispute_state === "lost";
  const amount = Number(dispute.amount);
  ctx.db.run(
    `UPDATE billing_payment_adjustments
        SET dispute_id = COALESCE(dispute_id, ?), dispute_amount = COALESCE(?, dispute_amount),
            charge_amount = COALESCE(charge_amount, ?), dispute_state = ?, updated_at = ?
      WHERE payment_intent = ?`,
    disputeId,
    Number.isFinite(amount) && amount > 0 ? Math.floor(amount) : null,
    chargeAmount,
    terminal ? adjustment.dispute_state : said,
    ctx.now,
    paymentIntent,
  );
  reconcilePaymentAdjustments(ctx, payment.sessionId);
};

const applyStripeEventInOrder = async (ctx: OwnerContext, event: StripeEvent): Promise<void> => {
  if (ctx.db.one("SELECT 1 AS seen FROM billing_stripe_events WHERE id = ?", event.id)) return;
  const object = event.data.object;
  switch (event.type) {
    case "checkout.session.completed":
    case "checkout.session.async_payment_succeeded":
    case "checkout.session.expired": {
      const session = object as unknown as StripeCheckoutSession;
      const metadata = session.metadata ?? {};
      if (session.mode === "payment" && metadata.purpose === "usage_credit") {
        await settleCheckoutSession(ctx, session);
        break;
      }
      if (event.type === "checkout.session.expired") {
        resolveCheckout(ctx, String(session.id), "expired");
        break;
      }
      const subscriptionId = subscriptionIdOf(object);
      if (subscriptionId) {
        syncSubscription(ctx, await fetchSubscription(ctx, subscriptionId));
        resolveCheckout(ctx, String(session.id), "fulfilled");
      }
      break;
    }
    case "checkout.session.async_payment_failed":
      // Stripe's final word on a delayed payment: the checkout took no money.
      resolveCheckout(ctx, String(object.id), "expired");
      break;
    case "charge.refunded":
      await recordRefund(ctx, object);
      break;
    case "charge.dispute.created":
    case "charge.dispute.funds_withdrawn":
      await recordDispute(ctx, object, false);
      break;
    case "charge.dispute.closed":
      await recordDispute(ctx, object, true);
      break;
    case "customer.subscription.created":
    case "customer.subscription.updated":
    case "customer.subscription.deleted":
    case "customer.subscription.paused":
    case "customer.subscription.resumed":
      syncSubscription(ctx, await fetchSubscription(ctx, String(object.id)));
      break;
    case "invoice.paid":
    case "invoice.payment_succeeded":
    case "invoice.payment_failed": {
      const subscriptionId = subscriptionIdOf(object);
      if (subscriptionId) syncSubscription(ctx, await fetchSubscription(ctx, subscriptionId));
      break;
    }
    case "customer.deleted": {
      const row = ensureAccount(ctx.db, ctx.now);
      if (row.stripe_customer_id !== object.id) break;
      updateAccount(ctx.db, {
        stripe_customer_id: null,
        stripe_subscription_id: null,
        stripe_price_id: null,
        subscription_status: "none",
        cancel_at_period_end: 0,
        current_period_end: 0,
        payment_method_brand: null,
        payment_method_last4: null,
        ...(plan(row) !== "free" ? { plan: "free", ...resetWindows(ctx.now, row.monthly_anchor_at) } : {}),
        updated_at: ctx.now,
      });
      break;
    }
    default:
      break;
  }
  ctx.db.run("INSERT INTO billing_stripe_events (id, created_at) VALUES (?, ?)", event.id, ctx.now);
  ctx.db.run("DELETE FROM billing_stripe_events WHERE created_at < ?", ctx.now - RECEIPT_RETENTION_MS);
};

export const stopStripeRenewal = async (ctx: OwnerContext): Promise<void> => {
  const row = readAccount(ctx.db, ctx.now);
  if (!row.stripe_subscription_id || row.cancel_at_period_end === 1) return;
  if (!ACTIVE_SUBSCRIPTION_STATUSES.has(row.subscription_status ?? "")) return;
  const { stripeRequest, StripeError } = await loadStripe();
  try {
    await stripeRequest(ctx.env, "POST", `/subscriptions/${encodeURIComponent(row.stripe_subscription_id)}`, {
      cancel_at_period_end: true,
    });
  } catch (error) {
    if (!(error instanceof StripeError && error.status === 404)) throw error;
    return;
  }
  updateAccount(ctx.db, { cancel_at_period_end: 1, updated_at: ctx.now });
};

export const closeStripeCustomer = async (ctx: OwnerContext): Promise<void> => {
  const row = readAccount(ctx.db, ctx.now);
  if (!row.stripe_customer_id) return;
  const { stripeRequest, StripeError } = await loadStripe();
  try {
    await stripeRequest(ctx.env, "DELETE", `/customers/${encodeURIComponent(row.stripe_customer_id)}`);
  } catch (error) {
    if (!(error instanceof StripeError && error.status === 404)) throw error;
  }
};

const usd = (microCents: number) => Number((microCents / MICRO_CENTS_PER_USD).toFixed(4));

const status = (ctx: {
  db: OwnerDbReader;
  env: Cloudflare.Env;
  now: number;
}): BillingStatus => {
  const config = billingConfig(ctx.env);
  const row = readAccount(ctx.db, ctx.now);
  const snapshot = usageSnapshot(config, row, ctx.now);
  const access = accessFor(config, row, ctx.now, reservedGrants(ctx.db, ctx.now), MIN_MODEL_REQUEST_MICRO_CENTS);
  return {
    authenticated: true,
    isAnonymous: false,
    identityLevel: identityLevel(row),
    plan: config.enabled ? plan(row) : "max",
    cloudSandbox: cloudSandboxAccess(ctx),
    ...(access.usageLimit ? { usageLimit: access.usageLimit } : {}),
    subscriptionStatus: row.subscription_status,
    cancelAtPeriodEnd: row.cancel_at_period_end === 1,
    currentPeriodEnd: row.current_period_end > 0 ? row.current_period_end : null,
    usage: {
      rollingUsedUsd: usd(snapshot.rolling.used),
      rollingLimitUsd: usd(snapshot.rolling.limit),
      weeklyUsedUsd: usd(snapshot.weekly.used),
      weeklyLimitUsd: usd(snapshot.weekly.limit),
      monthlyUsedUsd: usd(snapshot.monthly.used),
      monthlyLimitUsd: usd(snapshot.monthly.limit),
      lifetimeUsedUsd: usd(includedLifetimeUsed(row)),
      lifetimeLimitUsd: snapshot.lifetime ? usd(snapshot.lifetime.limit) : null,
      rollingResetsAt: snapshot.rolling.resetAt,
      weeklyResetsAt: snapshot.weekly.resetAt,
      monthlyResetsAt: snapshot.monthly.resetAt,
      reservedUsd: usd(access.reservedMicroCents),
      availableUsd: access.availableMicroCents === null ? null : usd(access.availableMicroCents),
      lighterModelUntil: access.lighterModelUntil,
    },
    usagePolicy: { kind: "managed_cost" },
    plans: config.plans,
    credits: {
      currency: CREDIT_CURRENCY,
      balanceUsd: usd(Math.max(0, row.credit_balance)),
      totalPurchasedUsd: usd(row.credit_purchased),
      totalConsumedUsd: usd(row.credit_consumed),
    },
    creditPurchase: {
      currency: CREDIT_CURRENCY,
      minAmountCents: CREDIT_MIN_CENTS,
      maxAmountCents: CREDIT_MAX_CENTS,
      presetAmountCents: [...CREDIT_PRESET_CENTS],
    },
    checkouts: {
      confirming:
        ctx.db.one<{ count: number }>(
          "SELECT COUNT(*) AS count FROM billing_checkouts WHERE state = 'open' AND expires_at > ?",
          ctx.now,
        )?.count ?? 0,
    },
  };
};

const returnUrlArg = string({ min: 1, max: 2_048 });

export const billingDomain = {
  name: "billing",
  migrations: [
    BILLING_MIGRATION,
    BILLING_COST_LEDGER_MIGRATION,
    BILLING_CREDIT_NOTE_MIGRATION,
    BILLING_COST_CREDIT_MIGRATION,
    BILLING_GRANT_HOLDER_MIGRATION,
    BILLING_SUBSCRIPTION_REFRESH_MIGRATION,
    BILLING_CHECKOUT_MIGRATION,
    BILLING_PAYMENT_ADJUSTMENT_MIGRATION,
    BILLING_VOICE_HANGUP_REFUND_MIGRATION,
    BILLING_COST_OUTCOME_MIGRATION,
  ],
  calls: {
    "billing.checkout": {
      scope: "owner",
      parse: object({
        plan: literal("plus", "pro", "max"),
        returnUrl: returnUrlArg,
        source: optional(string({ max: 32 })),
        appStoreCountry: optional(string({ max: 8 })),
      }),
      handler: (ctx: OwnerContext, args: BillingCalls["billing.checkout"]["args"]) => checkout(ctx, args),
    },
    "billing.creditCheckout": {
      scope: "owner",
      parse: object({
        amountCents: number({ int: true, min: CREDIT_MIN_CENTS, max: CREDIT_MAX_CENTS }),
        returnUrl: returnUrlArg,
      }),
      handler: (ctx: OwnerContext, args: BillingCalls["billing.creditCheckout"]["args"]) =>
        creditCheckout(ctx, args),
    },
    "billing.portal": {
      scope: "owner",
      parse: object({ returnUrl: returnUrlArg }),
      handler: (ctx: OwnerContext, args: BillingCalls["billing.portal"]["args"]) => portal(ctx, args),
    },
  },
  views: {
    "billing.status": {
      parse: empty(),
      read: (ctx) => status(ctx),
    },
  },
  jobs: {
    ...costExportJobs,
    [SUBSCRIPTION_REFRESH_JOB]: { run: (ctx: OwnerContext) => refreshSubscription(ctx), maxAttempts: 8 },
    [CHECKOUT_REPAIR_JOB]: { run: (ctx: OwnerContext) => repairCheckouts(ctx), maxAttempts: 12 },
    [VOICE_HANGUP_REFUND_JOB]: { run: (ctx: OwnerContext) => restoreVoiceHangupOvercharge(ctx), maxAttempts: 5 },
  },
  purge: purgeCostExport,
} satisfies OwnerDomain;
