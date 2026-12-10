"use client";

import type { BillingStatus } from "@stella/contracts/backend/billing";
import { getBackendClient, isBackendConfigured, useBackendValue } from "@/lib/backend";
import { useCallback, useEffect, useState, useSyncExternalStore, type ReactNode } from "react";
import Link from "next/link";
import { openSignInDialog } from "@/components/auth/sign-in-dialog-events";
import { authClient } from "@/lib/auth-client";
import { signOut } from "@/lib/sign-out";
import { useAuthKey, useDesktopBridgeAuthUser } from "@/lib/desktop-bridge-auth";
import {
  CLOUD_PLAN,
  PLAN_CATALOG,
  SOLD_PLAN_ORDER,
  formatUsd,
  isLegacyBillingPlan,
  isPaidBillingPlan,
  normalizeBillingPlan,
  planPriceLabel,
  type BillingPlan,
} from "@/lib/plans";
import { LIGHTER_MODEL_AT_USED_SHARE, limitingUsageLimit } from "@stella/contracts/billing-plans";
import type { BillingMockMode } from "./billing-mock";

const DEV_BILLING_MOCK_MODES: readonly BillingMockMode[] = [
  "free",
  "free-credit",
  "cloud",
  "cloud-out",
  "plus",
  "plus-near",
  "plus-out",
  "pro",
  "pro-limit",
  "max-cancel",
  "signed-out",
];

const readDevBillingMockMode = (): BillingMockMode | null => {
  if (process.env.NODE_ENV !== "development" || typeof window === "undefined") return null;
  const mode = new URL(window.location.href).searchParams.get("mock");
  return (DEV_BILLING_MOCK_MODES as readonly (string | null)[]).includes(mode) ? (mode as BillingMockMode) : null;
};

const usd = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", minimumFractionDigits: 2 });
const dateFormat = new Intl.DateTimeFormat("en-US", { month: "long", day: "numeric" });
const timeFormat = new Intl.DateTimeFormat("en-US", { hour: "numeric", minute: "2-digit" });
const weekdayFormat = new Intl.DateTimeFormat("en-US", { weekday: "long", hour: "numeric", minute: "2-digit" });

const whenLabel = (at: number, now: number): string => {
  const ms = at - now;
  if (ms <= 0) return "now";
  if (ms < 24 * 60 * 60 * 1000) return `at ${timeFormat.format(at)}`;
  if (ms < 7 * 24 * 60 * 60 * 1000) return `on ${weekdayFormat.format(at).replace(" at", ",")}`;
  return `on ${dateFormat.format(at)}`;
};

const resetLabel = (at: number | undefined, now: number): string =>
  typeof at === "number" && at > 0 ? `Resets ${whenLabel(at, now)}` : "";

const usedPercent = (used: number, limit: number): string => {
  if (!Number.isFinite(limit) || limit <= 0 || !(used > 0)) return "0%";
  if (used >= limit) return "100%";
  return `${Math.min(99, Math.max(1, Math.floor((used / limit) * 100)))}%`;
};

/** The only plan a checkout can start. */
type SoldPaidPlan = typeof CLOUD_PLAN;

const LEGACY_LEDE = "No longer sold. Yours, unchanged, for as long as you stay subscribed.";

const planFeatures = (plan: BillingPlan): readonly string[] => PLAN_CATALOG[plan].includes;

const pct = (used: number, limit: number) =>
  !Number.isFinite(limit) || limit <= 0 ? 0 : Math.min(100, Math.max(0, (used / limit) * 100));

const errorText = (error: unknown, fallback: string) =>
  error instanceof Error && error.message ? error.message : fallback;

// window.open with noopener returns null even on success, so a failed open can't be detected.
const openExternal = (url: string) => {
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.target = "_blank";
  anchor.rel = "noopener noreferrer";
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
};

const returnUrl = () => new URL("/billing", window.location.origin).toString();

const CHECKOUT_CANCELLED = "Checkout cancelled. Nothing changed.";

type CheckoutFrom = "app" | "chat" | null;
type Boot = { mock: BillingMockMode | null; checkout: string | null; plan: BillingPlan | null; from: CheckoutFrom };
let bootSnapshot: Boot | null = null;
const readBoot = (): Boot => {
  if (!bootSnapshot) {
    const params = new URL(window.location.href).searchParams;
    const plan = params.get("plan");
    const from = params.get("from");
    bootSnapshot = {
      mock: readDevBillingMockMode(),
      checkout: params.get("checkout"),
      plan: plan ? normalizeBillingPlan(plan) : null,
      from: from === "app" || from === "chat" ? from : null,
    };
  }
  return bootSnapshot;
};
const subscribeNever = () => () => {};

export function BillingClient() {
  const boot = useSyncExternalStore(subscribeNever, readBoot, () => null);
  const authKey = useAuthKey();

  useEffect(() => {
    const url = new URL(window.location.href);
    if (!url.searchParams.has("checkout")) return;
    url.searchParams.delete("checkout");
    url.searchParams.delete("from");
    window.history.replaceState(null, "", url.toString());
  }, []);

  if (boot === null) return <Shell />;
  if (process.env.NODE_ENV === "development" && boot.mock) return <MockAccount boot={boot} mode={boot.mock} />;
  if (!isBackendConfigured()) {
    return (
      <Shell>
        <Notice title="Not available here">This build of the site isn&apos;t connected to Stella.</Notice>
      </Shell>
    );
  }
  if (authKey < 0) return <SignedOut boot={boot} />;
  return <LiveAccount key={authKey} boot={boot} />;
}

type AccountUser = { email?: string; name?: string; isAnonymous?: boolean | null };

function MockAccount({ boot, mode }: { boot: Boot; mode: BillingMockMode }) {
  const [status, setStatus] = useState<BillingStatus | null | undefined>(undefined);
  useEffect(() => {
    let cancelled = false;
    void import("./billing-mock").then(({ billingMockStatus }) => {
      if (!cancelled) setStatus(billingMockStatus(mode));
    });
    return () => {
      cancelled = true;
    };
  }, [mode]);
  if (status === undefined) return <Shell />;
  if (!status) return <SignedOut boot={boot} />;
  return <Account boot={boot} status={status} user={{ email: "you@example.com", name: "Alex Rivera" }} />;
}

function LiveAccount({ boot }: { boot: Boot }) {
  const session = authClient.useSession();
  const desktopUser = useDesktopBridgeAuthUser();
  const user: AccountUser | null =
    (session.data as { user?: AccountUser } | null | undefined)?.user ?? desktopUser;
  const signedIn = Boolean(user) && user?.isAnonymous !== true;
  const status = useBackendValue("billing.status", signedIn ? {} : "skip");
  if (session.isPending && !desktopUser) return <Shell />;
  if (!signedIn || !user) return <SignedOut boot={boot} />;
  if (!status) return <Shell user={user} />;
  if (!status.authenticated || status.isAnonymous) return <SignedOut boot={boot} />;
  return <Account boot={boot} status={status} user={user} />;
}

function Shell({ user, children }: { user?: AccountUser; children?: ReactNode }) {
  const [signingOut, setSigningOut] = useState(false);
  const email = user?.email?.trim();
  return (
    <main className="billing-main">
      <div className="billing-shell">
        <header className="billing-head">
          <div>
            <h1 className="billing-title">Plan &amp; usage</h1>
            <p className="billing-lede">{email ? `Signed in as ${email}` : " "}</p>
          </div>
          {user ? (
            <div className="billing-head-actions">
              <Link className="billing-btn billing-btn--ghost" href="/crew">
                Crew
              </Link>
              <button
                type="button"
                className="billing-btn billing-btn--ghost"
                disabled={signingOut}
                onClick={() => {
                  setSigningOut(true);
                  void signOut()
                    .catch(() => undefined)
                    .then(() => window.location.reload());
                }}
              >
                {signingOut ? "Signing out…" : "Sign out"}
              </button>
            </div>
          ) : null}
        </header>
        {children ?? (
          <div className="billing-loading" aria-live="polite">
            <span className="billing-spinner" aria-hidden="true" />
            Loading
          </div>
        )}
      </div>
    </main>
  );
}

function Notice({ title, children, action }: { title: string; children: ReactNode; action?: ReactNode }) {
  return (
    <div className="billing-notice">
      <h2 className="billing-notice-title">{title}</h2>
      <p className="billing-notice-text">{children}</p>
      {action ? <div className="billing-notice-actions">{action}</div> : null}
    </div>
  );
}

function BackToStella({ from, primary }: { from: CheckoutFrom; primary?: boolean }) {
  const className = `billing-btn ${primary ? "billing-btn--primary" : "billing-btn--ghost"}`;
  if (from === "chat") {
    return (
      <Link className={className} href="/chat">
        Back to chat
      </Link>
    );
  }
  return (
    <a className={className} href="stella://open">
      Open Stella
    </a>
  );
}

function SignedOut({ boot }: { boot: Boot }) {
  if (boot.checkout === "success" || boot.checkout === "cancel") {
    const paid = boot.checkout === "success";
    return (
      <Shell>
        <Notice
          title={paid ? "Checkout complete" : "Checkout cancelled"}
          action={
            <div className="billing-notice-row">
              <BackToStella from={boot.from} primary />
              <button type="button" className="billing-btn billing-btn--ghost" onClick={() => openSignInDialog()}>
                Sign in to see your plan
              </button>
            </div>
          }
        >
          {paid
            ? "Head back to Stella to see your updated plan and keep going."
            : "Nothing changed. You can pick a plan any time from Stella."}
        </Notice>
      </Shell>
    );
  }
  return (
    <Shell>
      <Notice
        title="Sign in to see your plan"
        action={
          <button type="button" className="billing-btn billing-btn--primary" onClick={() => openSignInDialog()}>
            Sign in
          </button>
        }
      >
        Your plan, usage and extra credit belong to your Stella account.
      </Notice>
    </Shell>
  );
}

function Section({ id, title, lede, children }: { id: string; title: string; lede?: ReactNode; children: ReactNode }) {
  return (
    <section className="billing-section" id={id} aria-labelledby={`${id}-title`}>
      <header className="billing-section-head">
        <h2 className="billing-section-title" id={`${id}-title`}>
          {title}
        </h2>
        {lede ? <p className="billing-section-lede">{lede}</p> : null}
      </header>
      {children}
    </section>
  );
}

function Row({ label, hint, children }: { label: string; hint?: ReactNode; children: ReactNode }) {
  return (
    <div className="billing-row">
      <div className="billing-row-text">
        <span className="billing-row-label">{label}</span>
        {hint ? <p className="billing-row-hint">{hint}</p> : null}
      </div>
      <div className="billing-row-control">{children}</div>
    </div>
  );
}

function Meter({
  used,
  limit,
  reserved = 0,
  caption,
  large = false,
}: {
  used: number;
  limit: number;
  reserved?: number;
  caption: ReactNode;
  large?: boolean;
}) {
  const usedPct = pct(used, limit);
  const heldPct = Math.min(100 - usedPct, pct(reserved, limit));
  const full = used >= limit && limit > 0;
  return (
    <div className="billing-meter" data-large={large ? "" : undefined}>
      <div
        className="billing-meter-track"
        role="progressbar"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={Math.round(usedPct)}
        aria-valuetext={`${usedPercent(used, limit)} used`}
      >
        <span className="billing-meter-used" data-full={full ? "" : undefined} style={{ width: `${usedPct}%` }} />
        {heldPct > 0 ? <span className="billing-meter-held" style={{ width: `${heldPct}%` }} /> : null}
      </div>
      <div className="billing-meter-caption">{caption}</div>
    </div>
  );
}

/** Extra credit is sold with Stella Cloud and the legacy plans; a Free account sees it only while it still holds a balance. */
const showCredit = (status: BillingStatus, plan: BillingPlan): boolean => isPaidBillingPlan(plan) || status.credits.balanceUsd > 0;

const sectionsFor = (status: BillingStatus, plan: BillingPlan) => [
  { id: "plan", label: "Plan" },
  { id: "usage", label: "Usage" },
  ...(showCredit(status, plan) ? [{ id: "credit", label: "Extra credit" }] : []),
];

function Account({ boot, status, user }: { boot: Boot; status: BillingStatus; user: AccountUser }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = window.setInterval(() => setNow(Date.now()), 60_000);
    return () => window.clearInterval(id);
  }, []);

  const plan = normalizeBillingPlan(status.plan);
  const isPaid = isPaidBillingPlan(plan);
  const confirming = (status.checkouts?.confirming ?? 0) > 0;
  const [notice, setNotice] = useState<string | null>(() =>
    boot.checkout === "success"
      ? "checkout-success"
      : boot.checkout === "cancel"
        ? CHECKOUT_CANCELLED
        : null,
  );
  const shownNotice =
    notice === "checkout-success"
      ? confirming
        ? "Confirming your payment. Your plan and credit update here once Stripe confirms it."
        : "Payment confirmed."
      : notice;
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<"checkout" | "portal" | "credit" | null>(null);

  const run = useCallback(async (kind: "checkout" | "portal" | "credit", action: () => Promise<{ url: string }>) => {
    setError(null);
    setNotice(null);
    setBusy(kind);
    try {
      const session = await action();
      openExternal(session.url);
      setNotice(
        kind === "portal"
          ? "Billing opened in a new tab. Changes show up here automatically."
          : "Checkout opened in a new tab. This page updates once payment completes.",
      );
    } catch (err) {
      setError(errorText(err, kind === "portal" ? "Couldn't open billing right now." : "Couldn't start checkout right now."));
    } finally {
      setBusy(null);
    }
  }, []);

  const mock = boot.mock !== null;
  const checkout = (target: SoldPaidPlan) =>
    mock
      ? setNotice(`Mock: would open checkout for ${PLAN_CATALOG[target].label}.`)
      : void run("checkout", () => getBackendClient().call("billing.checkout", { plan: target, returnUrl: returnUrl() }));
  const portal = () =>
    mock
      ? setNotice("Mock: would open Stripe billing.")
      : void run("portal", () => getBackendClient().call("billing.portal", { returnUrl: returnUrl() }));
  const buyCredit = (amountCents: number) =>
    mock
      ? setNotice(`Mock: would open checkout for ${usd.format(amountCents / 100)} of credit.`)
      : void run("credit", () => getBackendClient().call("billing.creditCheckout", { amountCents, returnUrl: returnUrl() }));

  return (
    <Shell user={user}>
      {error ? (
        <p className="billing-banner billing-banner--error" role="alert">
          {error}
        </p>
      ) : null}
      {shownNotice ? (
        <div className="billing-banner billing-banner--row" role="status">
          <span>{shownNotice}</span>
          {boot.from && (notice === "checkout-success" || notice === CHECKOUT_CANCELLED) ? (
            <BackToStella from={boot.from} primary={notice === "checkout-success" && !confirming} />
          ) : null}
        </div>
      ) : null}
      <div className="billing-layout">
        <nav className="billing-nav" aria-label="Sections">
          <ul>
            {sectionsFor(status, plan).map((s) => (
              <li key={s.id}>
                <a href={`#${s.id}`}>{s.label}</a>
              </li>
            ))}
          </ul>
        </nav>
        <div className="billing-sections">
          <PlanSection
            status={status}
            plan={plan}
            isPaid={isPaid}
            initial={boot.plan}
            busy={busy}
            onCheckout={checkout}
            onPortal={portal}
          />
          <UsageSection status={status} plan={plan} now={now} onUpgrade={checkout} busy={busy} />
          {showCredit(status, plan) ? <CreditSection status={status} plan={plan} busy={busy} onBuy={buyCredit} /> : null}
        </div>
      </div>
    </Shell>
  );
}

function UsageSection({
  status,
  plan,
  now,
  busy,
  onUpgrade,
}: {
  status: BillingStatus;
  plan: BillingPlan;
  now: number;
  busy: string | null;
  onUpgrade: (plan: SoldPaidPlan) => void;
}) {
  const usage = status.usage;
  const def = PLAN_CATALOG[plan];
  const legacy = isLegacyBillingPlan(plan);
  const lede = legacy
    ? "One budget pays for everything Stella runs for you, Stella's models included."
    : "One allowance pays for what Stella runs on its own servers. Your own AI never touches it.";
  if (!usage || status.usagePolicy.kind !== "managed_cost") {
    return (
      <Section id="usage" title="Usage" lede={lede}>
        <p className="billing-muted">Usage isn&apos;t metered on this server.</p>
      </Section>
    );
  }

  const credit = status.credits.balanceUsd;
  const oneTime = plan === "free" && (usage.lifetimeLimitUsd ?? 0) > 0;
  const mainLimit = oneTime ? (usage.lifetimeLimitUsd ?? 0) : usage.monthlyLimitUsd;
  if (plan === "free" && !(mainLimit > 0)) {
    return (
      <Section id="usage" title="Usage">
        <div className="billing-callout billing-callout--info">
          <div>
            <strong>Free runs on your own AI</strong>
            <span>
              There&apos;s no Stella allowance to use up: your own plan, key or local model does the thinking.
              {status.hostedModels && credit > 0 ? " Your prepaid credit still pays for Stella's models until it's spent." : ""}{" "}
              {PLAN_CATALOG.cloud.label} adds cloud tasks, media and live voice, with a monthly allowance.
            </span>
          </div>
          <button type="button" className="billing-btn billing-btn--primary" disabled={busy !== null} onClick={() => onUpgrade(CLOUD_PLAN)}>
            Get {PLAN_CATALOG.cloud.label}
          </button>
        </div>
      </Section>
    );
  }

  const mainUsed = Math.min(mainLimit, oneTime ? usage.lifetimeUsedUsd : usage.monthlyUsedUsd);
  const reserved = Number.isFinite(usage.reservedUsd) ? usage.reservedUsd : 0;
  const available: number | null | undefined = usage.availableUsd;
  const blocked = typeof available === "number" && available <= 0.0001;
  const hours = def.budget.rollingWindowHours;
  const limitName = (kind: "rolling" | "weekly" | "monthly") =>
    kind === "rolling" ? `your ${hours}-hour limit` : kind === "weekly" ? "your weekly limit" : "this month's allowance";
  const outLimit = oneTime ? null : limitingUsageLimit(usage, 1);
  const blockingReset = outLimit?.resetsAt ?? null;
  const lighterUntil =
    legacy && typeof usage.lighterModelUntil === "number" && usage.lighterModelUntil > now ? usage.lighterModelUntil : null;
  const lighterLimit = lighterUntil ? limitingUsageLimit(usage, LIGHTER_MODEL_AT_USED_SHARE) : null;
  const windowCaption = (used: number, limit: number, at: number) => (
    <>
      <span>{usedPercent(used, limit)} used</span>
      <span className="billing-muted">{used > 0 ? resetLabel(at, now) : "Starts with your next use"}</span>
    </>
  );

  return (
    <Section id="usage" title="Usage" lede={lede}>
      <div className="billing-total">
        <div className="billing-total-head">
          <span className="billing-total-amount">{usedPercent(mainUsed, mainLimit)}</span>
          <span className="billing-muted">{oneTime ? "of your free usage used" : "used this month"}</span>
        </div>
        <Meter
          large
          used={mainUsed}
          limit={mainLimit}
          reserved={reserved}
          caption={
            <>
              <span className="billing-legend">
                <i className="billing-legend-used" aria-hidden="true" />
                Used
                {reserved > 0 ? (
                  <>
                    <i className="billing-legend-held" aria-hidden="true" />
                    Held by running work
                  </>
                ) : null}
              </span>
              <span className="billing-muted">{oneTime ? "One-time, doesn't reset" : resetLabel(usage.monthlyResetsAt, now)}</span>
            </>
          }
        />
      </div>

      {lighterUntil && lighterLimit && lighterLimit.kind !== "lifetime" && !blocked ? (
        <div className="billing-callout billing-callout--info" role="status">
          <div>
            <span>
              You&apos;ve used {usedPercent(lighterLimit.share, 1)} of {limitName(lighterLimit.kind)}, so new chats use the
              lighter model until {whenLabel(lighterUntil, now).replace(/^(at|on) /, "")}.
            </span>
          </div>
        </div>
      ) : null}

      {blocked ? (
        <div className="billing-callout" role="status">
          <div>
            <strong>
              {oneTime
                ? "You've used your free usage"
                : outLimit && outLimit.kind !== "lifetime"
                  ? `You've used all of ${limitName(outLimit.kind)}`
                  : "You're out of usage for now"}
            </strong>
            <span>
              {oneTime
                ? `Stella runs on your own AI from here. ${PLAN_CATALOG.cloud.label} adds cloud tasks, media and live voice.`
                : blockingReset
                  ? `It resets ${whenLabel(blockingReset, now)}. Add credit to keep going now.`
                  : "Add credit to keep going now."}
            </span>
          </div>
          {oneTime ? (
            <button type="button" className="billing-btn billing-btn--primary" disabled={busy !== null} onClick={() => onUpgrade(CLOUD_PLAN)}>
              Get {PLAN_CATALOG.cloud.label}
            </button>
          ) : null}
        </div>
      ) : blockingReset !== null && credit > 0 ? (
        <div className="billing-callout billing-callout--info" role="status">
          <div>
            <strong>Running on extra credit</strong>
            <span>Your plan&apos;s limit is used up until {whenLabel(blockingReset, now)}. Credit covers what Stella does until then.</span>
          </div>
        </div>
      ) : null}

      {oneTime ? null : (
        <div className="billing-rows">
          <Row
            label={`${hours}-hour limit`}
            hint="Spreads your usage so one busy stretch can't use up the week."
          >
            <Meter
              used={usage.rollingUsedUsd}
              limit={usage.rollingLimitUsd}
              caption={windowCaption(usage.rollingUsedUsd, usage.rollingLimitUsd, usage.rollingResetsAt)}
            />
          </Row>
          <Row label="Weekly limit" hint="Spreads your usage so one week can't use up the month.">
            <Meter
              used={usage.weeklyUsedUsd}
              limit={usage.weeklyLimitUsd}
              caption={windowCaption(usage.weeklyUsedUsd, usage.weeklyLimitUsd, usage.weeklyResetsAt)}
            />
          </Row>
        </div>
      )}
    </Section>
  );
}
function PlanSection({
  status,
  plan,
  isPaid,
  initial,
  busy,
  onCheckout,
  onPortal,
}: {
  status: BillingStatus;
  plan: BillingPlan;
  isPaid: boolean;
  initial: BillingPlan | null;
  busy: string | null;
  onCheckout: (plan: SoldPaidPlan) => void;
  onPortal: () => void;
}) {
  const periodEnd = status.currentPeriodEnd ? dateFormat.format(status.currentPeriodEnd) : null;
  const legacy = isLegacyBillingPlan(plan);
  const [confirmSwitch, setConfirmSwitch] = useState(false);
  const shown: BillingPlan[] = legacy ? [plan, ...SOLD_PLAN_ORDER] : [...SOLD_PLAN_ORDER];
  const suggested = initial === CLOUD_PLAN || plan === "free" ? CLOUD_PLAN : null;

  const actionFor = (id: BillingPlan) => {
    if (id === plan) return null;
    if (id === CLOUD_PLAN) {
      if (legacy) return { label: `Switch to ${PLAN_CATALOG.cloud.label}`, primary: false, onClick: () => setConfirmSwitch(true) };
      return { label: `Get ${PLAN_CATALOG.cloud.label}`, primary: id === suggested, onClick: () => onCheckout(CLOUD_PLAN) };
    }
    if (id === "free" && isPaid) return { label: "Cancel in billing", primary: false, onClick: onPortal };
    return null;
  };

  return (
    <Section
      id="plan"
      title={legacy ? "Your plan" : "Choose your plan"}
      lede={legacy ? LEGACY_LEDE : "Stella runs on your own AI on every plan."}
    >
      <div className="billing-plans" data-count={shown.length} role="list">
        {shown.map((id) => {
          const def = PLAN_CATALOG[id];
          const current = id === plan;
          const action = actionFor(id);
          return (
            <div key={id} role="listitem" className="billing-plan" data-current={current ? "" : undefined}>
              <span className="billing-plan-flag">{current ? (legacy ? "Your plan" : "Current plan") : ""}</span>
              <span className="billing-plan-name">{def.label}</span>
              <span className="billing-plan-tagline">{def.tagline}</span>
              <span className="billing-plan-price">
                <span className="billing-plan-amount">{planPriceLabel(id).replace("/mo", "")}</span>
                <span className="billing-plan-per">{def.interval ? "per month" : "No card needed"}</span>
              </span>
              {action ? (
                <button
                  type="button"
                  className={`billing-btn billing-plan-btn ${action.primary ? "billing-btn--primary" : "billing-btn--secondary"}`}
                  disabled={busy !== null}
                  onClick={action.onClick}
                >
                  {action.label}
                </button>
              ) : current ? (
                <span className="billing-btn billing-plan-btn billing-plan-btn--current" aria-disabled="true">
                  {legacy ? "Your plan" : "Current plan"}
                </span>
              ) : (
                <span className="billing-plan-btn billing-plan-btn--none" aria-hidden="true" />
              )}
              <ul className="billing-plan-features">
                {planFeatures(id).map((line) => (
                  <li key={line}>{line}</li>
                ))}
              </ul>
            </div>
          );
        })}
      </div>

      {confirmSwitch && legacy ? (
        <div className="billing-confirm" role="alertdialog" aria-labelledby="switch-title" aria-describedby="switch-text">
          <strong id="switch-title">Switch from {PLAN_CATALOG[plan].label} to {PLAN_CATALOG.cloud.label}?</strong>
          <p id="switch-text">
            {PLAN_CATALOG.cloud.label} replaces your {PLAN_CATALOG[plan].label} plan. It doesn&apos;t include Stella&apos;s own models: Stella
            then runs on your own AI. {PLAN_CATALOG[plan].label} is no longer sold, so you can&apos;t switch back. You&apos;ll confirm the
            change and any price difference in Stripe.
          </p>
          <div className="billing-notice-row">
            <button
              type="button"
              className="billing-btn billing-btn--primary"
              disabled={busy !== null}
              onClick={() => {
                setConfirmSwitch(false);
                onCheckout(CLOUD_PLAN);
              }}
            >
              Switch to {PLAN_CATALOG.cloud.label}
            </button>
            <button type="button" className="billing-btn billing-btn--ghost" onClick={() => setConfirmSwitch(false)}>
              Keep {PLAN_CATALOG[plan].label}
            </button>
          </div>
        </div>
      ) : null}

      <p className="billing-plans-note">
        {busy === "checkout" || busy === "portal"
          ? "Opening…"
          : isPaid
            ? "You'll confirm any change in Stripe."
            : "Payment opens in a new tab. Stella Cloud starts right away."}
      </p>

      {isPaid ? (
        <div className="billing-rows">
          <Row
            label={status.cancelAtPeriodEnd ? "Ends" : "Renews"}
            hint={
              status.cancelAtPeriodEnd
                ? legacy
                  ? `${PLAN_CATALOG[plan].label} stays on until then. Resume it from Manage billing before then to keep it; once it ends it can't be bought again.`
                  : `${PLAN_CATALOG[plan].label} stays on until then. Resume it from Manage billing.`
                : `${planPriceLabel(plan)}, billed monthly by Stripe.`
            }
          >
            <span className="billing-value">{periodEnd ?? "—"}</span>
          </Row>
          <Row label="Payment and invoices" hint="Card, invoices, and cancelling.">
            <button type="button" className="billing-btn billing-btn--secondary" disabled={busy !== null} onClick={onPortal}>
              Manage billing
            </button>
          </Row>
        </div>
      ) : null}
    </Section>
  );
}
function CreditSection({
  status,
  plan,
  busy,
  onBuy,
}: {
  status: BillingStatus;
  plan: BillingPlan;
  busy: string | null;
  onBuy: (amountCents: number) => void;
}) {
  const canBuy = isPaidBillingPlan(plan);
  const options = status.creditPurchase;
  const [preset, setPreset] = useState<number | null>(options.presetAmountCents[1] ?? options.presetAmountCents[0] ?? null);
  const [custom, setCustom] = useState("");
  const [inputError, setInputError] = useState<string | null>(null);

  const amountCents = (() => {
    if (!custom.trim()) return preset;
    const parsed = Number(custom.trim());
    return Number.isFinite(parsed) && parsed > 0 ? Math.round(parsed * 100) : null;
  })();

  const submit = () => {
    if (amountCents === null) return setInputError("Enter an amount in dollars.");
    if (amountCents < options.minAmountCents) return setInputError(`The minimum is ${usd.format(options.minAmountCents / 100)}.`);
    if (amountCents > options.maxAmountCents) return setInputError(`The maximum is ${usd.format(options.maxAmountCents / 100)}.`);
    setInputError(null);
    onBuy(amountCents);
  };

  return (
    <Section
      id="credit"
      title="Extra credit"
      lede={
        !canBuy
          ? status.hostedModels
            ? "Credit you bought earlier. It pays for Stella's models until it's spent."
            : "Credit you bought earlier."
          : isLegacyBillingPlan(plan)
            ? "Keeps Stella going when your plan's budget runs out."
            : "Keeps cloud work, media and voice going when your allowance runs out."
      }
    >
      <div className="billing-balance">
        <span className="billing-balance-amount">{usd.format(status.credits.balanceUsd)}</span>
        <span className="billing-muted">Balance</span>
      </div>
      {canBuy ? (
      <div className="billing-topup">
        <div className="billing-credit">
          <div className="billing-segmented" role="radiogroup" aria-label="Amount">
            {options.presetAmountCents.map((cents) => (
              <button
                key={cents}
                type="button"
                role="radio"
                aria-checked={!custom.trim() && preset === cents}
                data-on={!custom.trim() && preset === cents ? "" : undefined}
                onClick={() => {
                  setPreset(cents);
                  setCustom("");
                  setInputError(null);
                }}
              >
                {formatUsd(cents / 100)}
              </button>
            ))}
          </div>
          <label className="billing-input-wrap">
            <span aria-hidden="true">$</span>
            <input
              className="billing-input"
              inputMode="decimal"
              placeholder="Other"
              value={custom}
              aria-label="Other amount in dollars"
              aria-invalid={inputError ? true : undefined}
              onChange={(event) => {
                setCustom(event.target.value);
                setInputError(null);
              }}
            />
          </label>
          <button type="button" className="billing-btn billing-btn--primary" disabled={busy !== null || amountCents === null} onClick={submit}>
            {busy === "credit" ? "Opening…" : amountCents ? `Add ${usd.format(amountCents / 100)}` : "Add credit"}
          </button>
        </div>
        {inputError ? <p className="billing-field-error">{inputError}</p> : null}
        <p className="billing-centered-hint">Pay once with Stripe. No subscription.</p>
      </div>
      ) : (
        <p className="billing-muted">Extra credit comes with {PLAN_CATALOG.cloud.label}.</p>
      )}
    </Section>
  );
}
