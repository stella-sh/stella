import type { StripeEvent } from "./stripe.js";

const MONEY_SUBSCRIPTION_STATUSES = new Set(["active", "trialing", "past_due"]);

/**
 * What a Stripe event for a deleted account says about money, from the event itself (no Stripe requests, no owner,
 * customer or personal details), or null when it isn't about money: a refund, a dispute, a paid invoice, a completed
 * checkout, or a subscription Stripe still reports as active.
 */
export const stripeMoneyFacts = (event: StripeEvent): Record<string, unknown> | null => {
  const object = (event.data?.object ?? {}) as Record<string, unknown>;
  const kind = typeof object.object === "string" ? object.object : "";
  const money =
    event.type === "charge.refunded" ||
    event.type.startsWith("charge.dispute.") ||
    event.type === "invoice.paid" ||
    event.type === "invoice.payment_succeeded" ||
    event.type === "checkout.session.completed" ||
    event.type === "checkout.session.async_payment_succeeded" ||
    (kind === "subscription" && MONEY_SUBSCRIPTION_STATUSES.has(String(object.status)));
  if (!money) return null;
  const id = (value: unknown): string | undefined => (typeof value === "string" && value ? value : undefined);
  const own = (name: string): string | undefined => (kind === name ? id(object.id) : undefined);
  const amount = [object.amount, object.amount_total, object.amount_paid].find((value) => typeof value === "number");
  const evidence = object.evidence_details as { due_by?: unknown } | undefined;
  const facts: Record<string, unknown> = {
    id: event.id,
    type: event.type,
    charge: own("charge") ?? id(object.charge),
    paymentIntent: id(object.payment_intent),
    dispute: own("dispute"),
    invoice: own("invoice") ?? id(object.invoice),
    subscription:
      own("subscription") ??
      id(object.subscription) ??
      id((object.parent as { subscription_details?: { subscription?: unknown } } | undefined)?.subscription_details?.subscription),
    checkoutSession: own("checkout.session"),
    amount,
    amountRefunded: typeof object.amount_refunded === "number" ? object.amount_refunded : undefined,
    currency: id(object.currency),
    ...(kind === "subscription" ? { subscriptionStatus: id(object.status) } : {}),
    ...(kind === "dispute"
      ? {
          disputeStatus: id(object.status),
          disputeReason: id(object.reason),
          evidenceDueBy: typeof evidence?.due_by === "number" ? new Date(evidence.due_by * 1000).toISOString() : undefined,
        }
      : {}),
  };
  return Object.fromEntries(Object.entries(facts).filter(([, value]) => value !== undefined));
};
