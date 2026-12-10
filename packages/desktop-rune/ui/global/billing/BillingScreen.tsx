import { getBillingReturnUrl } from "@/global/billing/billing-return-url";
import { Button, ConfirmDialog, Segmented } from "../../kit";
import { useBillingScreen } from "./BillingScreen.styles";
import { mixOklch, useTokens, type Style } from "../../theme";
import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import type { BillingStatus } from "@stella/contracts/backend/billing";
import {
  PAYING_SUBSCRIPTION_STATUSES,
  PLAN_CATALOG,
  SOLD_PLAN_ORDER,
  formatStorageSize,
  isLegacyBillingPlan,
  isPaidBillingPlan,
  nextPlanUp,
  normalizeBillingPlan,
  type BillingPlan,
  type PaidBillingPlan,
} from "@stella/contracts/billing-plans";
import { backendClient } from "@/platform/backend/backend-client";
import { useBackendValue } from "@/platform/backend/use-backend-view";
import { useLocale, useT } from "@/shared/i18n";
import { useAuthSessionState } from "@/global/auth/hooks/use-auth-session-state";
import { openExternalUrl } from "@/platform/desktop/open-external";
import { planUsageDialog } from "@/global/billing/plan-usage-dialog-store";
import { useTopInset } from "../../shell/top-inset";
import { lighterModelLine, outLimitCopy } from "@stella/contracts/billing-usage-copy";
import {
  connectPlanActionLabel,
  connectPlanCopy,
  connectPlanOfferEnabled,
  openConnectPlan,
} from "@/features/chat/connect-plan/connect-plan";
import { getCachedDateTimeFormat, getCachedNumberFormat } from "@/app/usage/format";
import { openSignInDialogFrom } from "@/global/auth/sign-in-from";

type Translate = ReturnType<typeof useT>;
type Busy = "checkout" | "portal" | "credit" | null;

const HOUR = 60 * 60 * 1000;

const USD_OPTS: Intl.NumberFormatOptions = { style: "currency", currency: "USD", minimumFractionDigits: 2 };
const WHOLE_USD_OPTS: Intl.NumberFormatOptions = { style: "currency", currency: "USD", maximumFractionDigits: 0 };
const TIME_OPTS: Intl.DateTimeFormatOptions = { hour: "numeric", minute: "2-digit" };
const WEEKDAY_OPTS: Intl.DateTimeFormatOptions = { weekday: "long", hour: "numeric", minute: "2-digit" };
const DAY_OPTS: Intl.DateTimeFormatOptions = { month: "short", day: "numeric" };
const PERCENT_OPTS: Intl.NumberFormatOptions = { style: "percent", maximumFractionDigits: 0 };

const useFormatters = (locale: string) =>
  useMemo(
    () => ({
      percent: (used: number, limit: number) =>
        getCachedNumberFormat(locale, "billing:pct", PERCENT_OPTS).format(usedShare(used, limit) / 100),
      usd: (value: number) => getCachedNumberFormat(locale, "billing:usd", USD_OPTS).format(value),
      amount: (value: number) =>
        (Number.isInteger(value)
          ? getCachedNumberFormat(locale, "billing:whole", WHOLE_USD_OPTS)
          : getCachedNumberFormat(locale, "billing:usd", USD_OPTS)
        ).format(value),
      day: (ms: number) => getCachedDateTimeFormat(locale, "billing:day", DAY_OPTS).format(ms),
      when: (ms: number, now: number) =>
        ms - now < 24 * HOUR
          ? getCachedDateTimeFormat(locale, "billing:time", TIME_OPTS).format(ms)
          : ms - now < 7 * 24 * HOUR
            ? getCachedDateTimeFormat(locale, "billing:weekday", WEEKDAY_OPTS).format(ms)
            : getCachedDateTimeFormat(locale, "billing:day", DAY_OPTS).format(ms),
    }),
    [locale],
  );

type Formatters = ReturnType<typeof useFormatters>;

const pct = (used: number, limit: number) =>
  !Number.isFinite(limit) || limit <= 0 ? 0 : Math.min(100, Math.max(0, (used / limit) * 100));

export const usedShare = (used: number, limit: number): number => {
  if (!Number.isFinite(limit) || limit <= 0 || !(used > 0)) return 0;
  if (used >= limit) return 100;
  return Math.min(99, Math.max(1, Math.floor((used / limit) * 100)));
};

const errorText = (error: unknown, fallback: string) =>
  error instanceof Error && error.message ? error.message : fallback;

const openSignInDialog = () => openSignInDialogFrom("billing");

export const RECOMMENDED_PLAN: PaidBillingPlan = "cloud";

/** "Stella Cloud" already says Stella; the legacy plans read "Stella Plus". */
export const stellaPlanName = (plan: BillingPlan): string => {
  const label = PLAN_CATALOG[plan].label;
  return label.startsWith("Stella") ? label : `Stella ${label}`;
};

/** A Plus, Pro or Max subscription that is still paid: kept as it is, though no longer sold. */
export const holdsLegacyPlan = (status: Pick<BillingStatus, "plan" | "subscriptionStatus"> | null | undefined): boolean =>
  Boolean(status) &&
  isLegacyBillingPlan(normalizeBillingPlan(status!.plan)) &&
  PAYING_SUBSCRIPTION_STATUSES.has(status!.subscriptionStatus ?? "");

export const planTagline = (plan: BillingPlan, t: Translate): string => t(`billing.v3.tagline.${plan}`);

export const planIncludesLines = (plan: BillingPlan, t: Translate): string[] => {
  const def = PLAN_CATALOG[plan];
  const drive = t("billing.v3.includes.drive", { size: formatStorageSize(def.limits.driveBytes) });
  if (plan === "free") {
    return [t("billing.v3.includes.wholeApp"), t("billing.v3.includes.ownAi"), t("billing.v3.includes.shared"), t("billing.v3.includes.dictation"), drive];
  }
  if (plan === "cloud") {
    return [t("billing.v3.includes.cloudTasks"), drive, t("billing.v3.includes.liveVoicePlain"), t("billing.v3.includes.media")];
  }
  const included = [
    t("billing.v3.includes.models"),
    t("billing.v3.includes.liveVoice"),
    t("billing.v3.includes.mediaIncluded"),
    t("billing.v3.includes.cloud"),
  ];
  if (plan === "plus") {
    return [...included, drive];
  }
  if (plan === "pro") {
    return [t("billing.v3.includes.proUsage"), t("billing.v3.includes.manyTasks"), ...included, drive];
  }
  return [t("billing.v3.includes.maxUsage"), ...included, drive];
};

type Layout = { narrow: boolean };

function Row({ label, hint, children }: { label: string; hint?: ReactNode; children: ReactNode }) {
  const s = useBillingScreen();
  return (
    <row {...s.billingRow}>
      <col {...s.billingRowText}>
        <text {...s.billingRowLabel}>{label}</text>
        {hint ? <text {...s.billingRowHint}>{hint}</text> : null}
      </col>
      <row {...s.billingRowControl}>{children}</row>
    </row>
  );
}

function svgPaint(color: string): string {
  const m = color.match(/^#([0-9a-f]{6})([0-9a-f]{2})?$/i);
  if (!m) return `fill="${color}"`;
  return `fill="#${m[1]}" fill-opacity="${m[2] ? (parseInt(m[2], 16) / 255).toFixed(3) : "1"}"`;
}

function HeldStripes({ band, size }: { band: number; size: number }) {
  const t = useTokens();
  const strong = mixOklch(t.c.foreground, 40, "transparent");
  const weak = mixOklch(t.c.foreground, 16, "transparent");
  const svg = `<defs><pattern id="held" width="${band * 2}" height="${band * 2}" patternUnits="userSpaceOnUse" patternTransform="rotate(45)"><rect width="${band}" height="${band * 2}" ${svgPaint(strong)}/><rect x="${band}" width="${band}" height="${band * 2}" ${svgPaint(weak)}/></pattern></defs><rect width="${size}" height="${size}" fill="url(#held)"/>`;
  return <icon absolute={{ left: 0, top: 0 }} svg={svg} name={`billing/held-${band}-${size}-${strong}-${weak}`} view={size} size={size} inert />;
}

function MeterTrack({
  used,
  limit,
  reserved = 0,
  label,
  compact = false,
}: {
  used: number;
  limit: number;
  reserved?: number;
  label: string;
  compact?: boolean;
}) {
  const s = useBillingScreen();
  const usedPct = pct(used, limit);
  const heldPct = Math.min(100 - usedPct, pct(reserved, limit));
  return (
    <row {...s.billingMeterTrack} {...(compact ? s.billingMeterTrackCompact : null)} role="progressbar" label={label} aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(usedPct)}>
      <row {...s.billingMeterUsed} w={`${usedPct}%`} {...(limit > 0 && used >= limit ? s.billingMeterUsedFull : null)} />
      {heldPct > 0 ? (
        <row {...s.billingMeterHeld} w={`${heldPct}%`}>
          <HeldStripes band={3} size={720} />
        </row>
      ) : null}
    </row>
  );
}

function Section({ id, title, lede, first = false, children, ...style }: { id?: string; title?: string; lede?: string; first?: boolean; children: ReactNode } & Style) {
  const s = useBillingScreen();
  return (
    <col {...s.billingSection} {...style} {...(first ? s.billingSectionFirst : null)} id={id}>
      {title ? (
        <col {...s.billingSectionHead}>
          <text role="heading" {...s.billingSectionTitle}>{title}</text>
          {lede ? <text {...s.billingSectionLede}>{lede}</text> : null}
        </col>
      ) : null}
      {children}
    </col>
  );
}

function BillingSkeleton() {
  const s = useBillingScreen();
  return (
    <col {...s.billingPanel} {...s.billingPanelLoading} aria-busy="true">
      <box {...s.billingSkeletonHead} />
      <box {...s.billingSkeletonBar} />
      <row {...s.billingSkeletonGrid} columns={4}>
        <box {...s.billingSkeletonCol} />
        <box {...s.billingSkeletonCol} />
        <box {...s.billingSkeletonCol} />
        <box {...s.billingSkeletonCol} />
      </row>
    </col>
  );
}

export function BillingPanel() {
  const s = useBillingScreen();
  const { hasConnectedAccount } = useAuthSessionState();
  const t = useT();
  const f = useFormatters(useLocale());
  const status = useBackendValue("billing.status", hasConnectedAccount ? {} : "skip");
  const [now, setNow] = useState(() => Date.now());
  const [busy, setBusy] = useState<Busy>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [width, setWidth] = useState(0);
  const layout: Layout = { narrow: width > 0 && width <= 640 };

  const hasAccount = Boolean(hasConnectedAccount && status?.authenticated && !status.isAnonymous);

  useEffect(() => {
    if (!hasAccount) return;
    const id = window.setInterval(() => setNow(Date.now()), 60_000);
    return () => window.clearInterval(id);
  }, [hasAccount]);

  const loaded = status !== undefined;
  useEffect(() => {
    if (!loaded || !planUsageDialog.consumeFocusPlans()) return;
    document.getElementById("billing-plans")?.scrollIntoView({ block: "start" });
  }, [loaded]);

  const run = useCallback(
    async (kind: Exclude<Busy, null>, action: (returnUrl: string) => Promise<{ url: string }>) => {
      if (!hasAccount) {
        openSignInDialog();
        return;
      }
      setError(null);
      setNotice(null);
      setBusy(kind);
      try {
        const session = await action(await getBillingReturnUrl());
        openExternalUrl(session.url);
        setNotice(kind === "portal" ? t("billing.v3.notice.portalOpened") : t("billing.v3.notice.checkoutOpened"));
      } catch (err) {
        setError(errorText(err, kind === "portal" ? t("billing.v3.notice.portalFailed") : t("billing.v3.notice.checkoutFailed")));
      } finally {
        setBusy(null);
      }
    },
    [hasAccount, t],
  );

  const checkout = useCallback(
    (plan: PaidBillingPlan) => void run("checkout", (returnUrl) => backendClient.call("billing.checkout", { plan, returnUrl })),
    [run],
  );
  const portal = useCallback(
    () => void run("portal", (returnUrl) => backendClient.call("billing.portal", { returnUrl })),
    [run],
  );
  const buyCredit = useCallback(
    (amountCents: number) =>
      void run("credit", (returnUrl) => backendClient.call("billing.creditCheckout", { amountCents, returnUrl })),
    [run],
  );

  const measure = (r: { w: number }) => setWidth((prev) => (Math.abs(prev - r.w) < 0.5 ? prev : r.w));

  if (!hasConnectedAccount) {
    return (
      <col {...s.billingPanel} onLayout={measure}>
        <>
          <col {...s.billingEmpty} role="status">
            <text {...s.billingEmptyTitle}>{t("billing.v3.signIn.title")}</text>
            <text {...s.billingEmptyBody}>{t("billing.v3.signIn.body")}</text>
            <Button variant="primary" size="lg" onPress={openSignInDialog}>
              {t("common.signIn")}
            </Button>
          </col>
        </>
      </col>
    );
  }

  if (!status) return <BillingSkeleton />;

  const plan = normalizeBillingPlan(status.plan);
  const usageShown = Boolean(status.usage) && status.usagePolicy.kind === "managed_cost" && (plan !== "free" || status.hostedModels !== false);

  return (
    <col {...s.billingPanel} onLayout={measure}>
      <>
        {error ? (
          <text {...s.billingBanner} {...s.billingBannerError} role="alert">
            {error}
          </text>
        ) : null}
        {notice ? (
          <text {...s.billingBanner} role="status">
            {notice}
          </text>
        ) : null}
        <UsageSection status={status} plan={plan} now={now} f={f} t={t} busy={busy} layout={layout} onCheckout={checkout} onPortal={portal} />
        <PlanSection status={status} plan={plan} f={f} t={t} busy={busy} layout={layout} first={!usageShown} onCheckout={checkout} onPortal={portal} />
        {plan === "cloud" || holdsLegacyPlan(status) ? (
          <CreditSection status={status} f={f} t={t} busy={busy} layout={layout} onBuy={buyCredit} />
        ) : null}
      </>
    </col>
  );
}

function UsageWindow({ label, used, limit, resetsAt, f, t, resets }: { label: string; used: number; limit: number; resetsAt: number; f: Formatters; t: Translate; resets: (at: number | undefined) => string }) {
  const s = useBillingScreen();
  return (
    <col {...s.billingWindow}>
      <row {...s.billingWindowHead}>
        <text {...s.billingWindowLabel}>{label}</text>
        <row {...s.billingWindowMeta}>
          <text {...s.billingWindowMetaText}>{t("billing.v3.usage.percentUsed", { percent: f.percent(used, limit) })}</text>
          <text {...s.billingWindowMetaText} {...s.billingMuted}>{used > 0 ? resets(resetsAt) : t("billing.v3.usage.startsNext")}</text>
        </row>
      </row>
      <MeterTrack compact label={label} used={used} limit={limit} />
    </col>
  );
}

function UsageSection({
  status,
  plan,
  now,
  f,
  t,
  busy,
  layout,
  onCheckout,
  onPortal,
}: {
  status: BillingStatus;
  plan: BillingPlan;
  now: number;
  f: Formatters;
  t: Translate;
  busy: Busy;
  layout: Layout;
  onCheckout: (plan: PaidBillingPlan) => void;
  onPortal: () => void;
}) {
  const s = useBillingScreen();
  const locale = useLocale();
  const usage = status.usage;
  if (!usage || status.usagePolicy.kind !== "managed_cost") return null;
  // Free runs on the person's own AI: there is no allowance of Stella's to show (an account from before the change
  // with credit or a free allowance still sees it).
  if (plan === "free" && status.hostedModels === false) return null;

  const def = PLAN_CATALOG[plan];
  const oneTime = plan === "free" && usage.lifetimeLimitUsd !== null;
  const mainLimit = oneTime ? (usage.lifetimeLimitUsd ?? 0) : usage.monthlyLimitUsd;
  const mainUsed = Math.min(mainLimit, oneTime ? usage.lifetimeUsedUsd : usage.monthlyUsedUsd);
  const credit = status.credits.balanceUsd;
  const reserved = Number.isFinite(usage.reservedUsd) ? usage.reservedUsd : 0;
  const available: number | null | undefined = usage.availableUsd;
  const blocked = typeof available === "number" && available <= 0.0001;
  const next = nextPlanUp(plan);
  const resets = (at: number | undefined) =>
    typeof at === "number" && at > 0 ? t("billing.v3.usage.resets", { date: f.when(at, now) }) : "";
  const resetText = oneTime ? t("billing.v3.usage.oneTimeNote") : resets(usage.monthlyResetsAt);
  const lighterText = blocked ? null : lighterModelLine(status, now, locale, t);
  const out = oneTime ? null : outLimitCopy(status, t);
  const resumesAt = out?.resetsAt ?? null;
  const offerConnect = oneTime && connectPlanOfferEnabled();
  const onOtherAccount = oneTime && status.usageLimit?.cause === "computer";
  const rollingLabel = t("billing.v3.usage.rolling", { hours: def.budget.rollingWindowHours });

  return (
    <col {...s.billingSection} {...s.billingSectionFirst} {...s.billingSectionUsage}>
      <row {...s.billingUsageHeader}>
        <row {...s.billingUsageIdentity}>
          <text role="heading" {...s.billingUsageTitle}>{stellaPlanName(plan)}</text>
          <row {...s.billingUsageSummary}>
            <text {...s.billingUsagePct}>{f.percent(mainUsed, mainLimit)}</text>
            <text {...s.billingUsageSummaryText} {...s.billingMuted}>
              {oneTime ? t("billing.v3.usage.usedOneTime") : t("billing.v3.usage.usedMonth")}
            </text>
          </row>
        </row>
        {resetText ? <text {...s.billingUsageReset}>{resetText}</text> : null}
      </row>

      {plan === "cloud" ? <text {...s.billingSectionLede}>{t("billing.v3.usage.cloudCovers")}</text> : null}

      <MeterTrack label={t("billing.v3.usage.title")} used={mainUsed} limit={mainLimit} reserved={reserved} />

      {reserved > 0 ? (
        <row {...s.billingMeterCaption}>
          <row {...s.billingLegend}>
            <row {...s.billingLegendSwatch} {...s.billingLegendUsed} />
            <text {...s.billingLegendText}>{t("billing.v3.usage.used")}</text>
            <row {...s.billingLegendSwatch} {...s.billingLegendHeld}>
              <HeldStripes band={2} size={8} />
            </row>
            <text {...s.billingLegendText}>{t("billing.v3.usage.held")}</text>
          </row>
        </row>
      ) : null}

      {lighterText ? (
        <row {...s.billingCallout} role="status">
          <col {...s.billingCalloutText}>
            <text {...s.billingCalloutBody}>{lighterText}</text>
          </col>
        </row>
      ) : null}

      {blocked ? (
        <row {...s.billingCallout} role="status">
          <col {...s.billingCalloutText}>
            <text {...s.billingCalloutTitle}>{onOtherAccount ? connectPlanCopy("allowance", { onOtherAccount }).title : oneTime ? t("billing.v3.usage.freeOutTitle") : (out?.title ?? t("billing.v3.usage.outTitle"))}</text>
            <text {...s.billingCalloutBody}>
              {onOtherAccount
                ? connectPlanCopy("allowance", { onOtherAccount }).description
                : oneTime
                ? connectPlanOfferEnabled()
                  ? connectPlanCopy("allowance").description
                  : t("billing.v3.usage.freeOutBody")
                : resumesAt
                  ? t("billing.v3.usage.outBody", { date: f.when(resumesAt, now) })
                  : t("billing.v3.usage.outBodyNoDate")}
            </text>
          </col>
          <row {...s.billingCalloutActions}>
            {next ? (
              <Button variant="primary" size="lg" disabled={busy !== null} onPress={() => onCheckout(next)}>
                {t("billing.v3.plan.get", { plan: PLAN_CATALOG[next].label })}
              </Button>
            ) : null}
            {offerConnect ? (
              <Button size="lg"
                onPress={() => {
                  planUsageDialog.close();
                  openConnectPlan({ conversationId: null, reason: "no-engine" });
                }}
              >
                {connectPlanActionLabel()}
              </Button>
            ) : null}
          </row>
        </row>
      ) : resumesAt !== null && credit > 0 ? (
        <row {...s.billingCallout} role="status">
          <col {...s.billingCalloutText}>
            <text {...s.billingCalloutTitle}>{t("billing.v3.usage.creditTitle")}</text>
            <text {...s.billingCalloutBody}>{t("billing.v3.usage.creditBody", { date: f.when(resumesAt, now) })}</text>
          </col>
        </row>
      ) : null}

      {oneTime ? null : (
        <row {...s.billingWindows} {...(layout.narrow ? s.billingWindowsNarrow : null)} columns={layout.narrow ? 1 : 2}>
          <UsageWindow label={rollingLabel} used={usage.rollingUsedUsd} limit={usage.rollingLimitUsd} resetsAt={usage.rollingResetsAt} f={f} t={t} resets={resets} />
          <UsageWindow label={t("billing.v3.usage.weekly")} used={usage.weeklyUsedUsd} limit={usage.weeklyLimitUsd} resetsAt={usage.weeklyResetsAt} f={f} t={t} resets={resets} />
        </row>
      )}
    </col>
  );
}

type PlanAction = { label: string; primary: boolean; onClick: () => void };

function PlanSection({
  status,
  plan,
  f,
  t,
  busy,
  layout,
  first,
  onCheckout,
  onPortal,
}: {
  status: BillingStatus;
  plan: BillingPlan;
  f: Formatters;
  t: Translate;
  busy: Busy;
  layout: Layout;
  first: boolean;
  onCheckout: (plan: PaidBillingPlan) => void;
  onPortal: () => void;
}) {
  const s = useBillingScreen();
  const isPaid = isPaidBillingPlan(plan);
  const legacy = holdsLegacyPlan(status);
  const [confirmSwitch, setConfirmSwitch] = useState(false);
  const periodEnd = status.currentPeriodEnd ? f.day(status.currentPeriodEnd) : null;
  const priceOf = (id: BillingPlan) => t("billing.v3.plan.perMonth", { price: f.amount(PLAN_CATALOG[id].monthlyPriceCents / 100) });
  // What anyone can choose today (Free, Stella Cloud). Someone still paying for Plus, Pro or Max sees theirs first,
  // as it is: no longer sold, kept while they stay subscribed.
  const shown: readonly BillingPlan[] = legacy ? [plan, ...SOLD_PLAN_ORDER.filter((id) => id !== "free")] : SOLD_PLAN_ORDER;
  const cols = layout.narrow ? 1 : shown.length;

  const actionFor = (id: BillingPlan): PlanAction | null => {
    if (id === plan) return null;
    const label = PLAN_CATALOG[id].label;
    if (id === "free") return isPaid ? { label: t("billing.v3.plan.switchTo", { plan: label }), primary: false, onClick: onPortal } : null;
    if (legacy) return { label: t("billing.v3.plan.switchTo", { plan: label }), primary: false, onClick: () => setConfirmSwitch(true) };
    return { label: t("billing.v3.plan.get", { plan: label }), primary: true, onClick: () => onCheckout(id as PaidBillingPlan) };
  };

  return (
    <Section id="billing-plans" first={first} title={t(legacy ? "billing.v3.plan.headingYours" : "billing.v3.plan.heading")} lede={t("billing.v3.plan.ownAiLede")}>
      <row {...s.billingPlans} columns={cols} role="list">
        {shown.map((id, index) => {
          const def = PLAN_CATALOG[id];
          const current = id === plan;
          const action = actionFor(id);
          const column = index % cols;
          const sides: [number, number, number, number] = [index >= cols ? 1 : 0, 0, 0, column === 0 ? 0 : 1];
          return (
            <col
              {...s.billingPlan}
              key={id}
              id={`billing-plan-${id}`}
              column={column}
              role="listitem"
              border={sides.some(Boolean) ? s.billingLine.fill : undefined}
              borderSides={sides}
              pt={(s.billingPlan.pt as number) + sides[0]}
              pl={column === 0 ? 0 : (s.billingPlan.px as number) + sides[3]}
              pr={column === cols - 1 ? 0 : s.billingPlan.px}
            >
              <row {...s.billingPlanTop}>
                <text {...s.billingPlanName}>{def.label}</text>
                {current && def.sold === false ? <text {...s.billingPlanTag}>{t("billing.v3.plan.yours")}</text> : null}
              </row>
              <text {...s.billingPlanTagline}>{planTagline(id, t)}</text>
              <row {...s.billingPlanPrice}>
                <text {...s.billingPlanAmount}>{f.amount(def.monthlyPriceCents / 100)}</text>
                <text {...s.billingPlanPer}>{def.interval ? t("billing.v3.plan.month") : t("billing.v3.plan.noCard")}</text>
              </row>
              <row {...s.billingPlanCta}>
                {action ? (
                  <Button id={`billing-plan-${id}-action`} variant={action.primary ? "primary" : "secondary"} size="lg" w="full" disabled={busy !== null} onPress={action.onClick}>
                    {action.label}
                  </Button>
                ) : (
                  <row {...s.billingPlanCurrent} aria-current="true">
                    <box {...s.billingPlanCurrentDot} />
                    <text {...s.billingPlanCurrentText}>{t("billing.v3.plan.currentPlan")}</text>
                  </row>
                )}
              </row>
              <col {...s.billingPlanFeatures}>
                {planIncludesLines(id, t).map((line) => (
                  <text key={line} {...s.billingPlanFeature}>{line}</text>
                ))}
              </col>
            </col>
          );
        })}
      </row>
      {busy === "checkout" || busy === "portal" ? (
        <text {...s.billingPlansNote}>{t("billing.v3.opening")}</text>
      ) : null}
      {isPaid ? (
        <col {...s.billingRows}>
          <Row
            label={status.cancelAtPeriodEnd ? t("billing.v3.plan.ends") : t("billing.v3.plan.renews")}
            hint={
              status.cancelAtPeriodEnd
                ? t("billing.v3.plan.endsHint", { plan: PLAN_CATALOG[plan].label })
                : t("billing.v3.plan.renewsHint", { price: priceOf(plan) })
            }
          >
            <text {...s.billingValue}>{periodEnd ?? "—"}</text>
          </Row>
          <Row label={t("billing.v3.plan.manage")} hint={t("billing.v3.plan.manageHint")}>
            <Button size="sm" disabled={busy !== null} busy={busy === "portal"} onPress={onPortal}>
              {t("billing.v3.plan.manageButton")}
            </Button>
          </Row>
        </col>
      ) : null}
      {legacy ? (
        <ConfirmDialog
          id="billing-switch-to-cloud"
          open={confirmSwitch}
          onOpenChange={setConfirmSwitch}
          title={t("billing.v3.plan.switchTitle", { plan: PLAN_CATALOG.cloud.label })}
          body={t("billing.v3.plan.switchBody", { from: PLAN_CATALOG[plan].label, to: PLAN_CATALOG.cloud.label })}
          confirmLabel={t("billing.v3.plan.switchTo", { plan: PLAN_CATALOG.cloud.label })}
          onConfirm={() => onCheckout("cloud")}
        />
      ) : null}
    </Section>
  );
}
function CreditSection({
  status,
  f,
  t,
  busy,
  layout,
  onBuy,
}: {
  status: BillingStatus;
  f: Formatters;
  t: Translate;
  busy: Busy;
  layout: Layout;
  onBuy: (amountCents: number) => void;
}) {
  const s = useBillingScreen();
  const options = status.creditPurchase;
  const [preset, setPreset] = useState<number | null>(options.presetAmountCents[1] ?? options.presetAmountCents[0] ?? null);
  const [custom, setCustom] = useState("");
  const [inputError, setInputError] = useState<string | null>(null);
  const [focused, setFocused] = useState(false);

  const amountCents = (() => {
    if (!custom.trim()) return preset;
    const parsed = Number(custom.trim().replace(",", "."));
    return Number.isFinite(parsed) && parsed > 0 ? Math.round(parsed * 100) : null;
  })();

  const submit = () => {
    if (amountCents === null) return setInputError(t("billing.v3.credit.invalid"));
    if (amountCents < options.minAmountCents)
      return setInputError(t("billing.v3.credit.min", { amount: f.usd(options.minAmountCents / 100) }));
    if (amountCents > options.maxAmountCents)
      return setInputError(t("billing.v3.credit.max", { amount: f.usd(options.maxAmountCents / 100) }));
    setInputError(null);
    onBuy(amountCents);
  };

  return (
    <Section {...s.billingSectionCredit}>
      <row {...s.billingCreditLayout}>
        <col {...s.billingCreditCopy}>
          <row {...s.billingCreditHead}>
            <text role="heading" {...s.billingSectionTitle}>{t("billing.v3.credit.title")}</text>
            <text {...s.billingBalanceInline}>{f.usd(status.credits.balanceUsd)}</text>
          </row>
          <text {...s.billingSectionLede}>{t("billing.v3.credit.lede")}</text>
        </col>
        <col {...s.billingTopup} {...(layout.narrow ? s.billingTopupNarrow : null)}>
          <row {...s.billingCredit} {...(layout.narrow ? s.billingCreditNarrow : null)}>
            <Segmented
              id="billing-credit-preset"
              label={t("billing.v3.credit.add")}
              value={custom.trim() || preset === null ? "" : String(preset)}
              items={options.presetAmountCents.map((cents) => ({ value: String(cents), label: f.amount(cents / 100) }))}
              onValueChange={(value) => {
                setPreset(Number(value));
                setCustom("");
                setInputError(null);
              }}
            />
            <row {...s.billingInputWrap} {...(focused ? s.billingInputWrapFocused : null)}>
              <text {...s.billingInputDollar}>$</text>
              <input
                id="billing-credit-amount"
                {...s.billingInput}
                placeholder={t("billing.v3.credit.other")}
                placeholderColor={s.billingInputDollar.color}
                label={t("billing.v3.credit.other")}
                value={custom}
                onFocus={setFocused}
                onInput={(next: string) => {
                  setCustom(next);
                  setInputError(null);
                }}
                onSubmit={() => {
                  if (busy === null && amountCents !== null) void submit();
                }}
              />
            </row>
            <Button variant="primary" size="lg" disabled={busy !== null || amountCents === null} onPress={submit}>
              {busy === "credit"
                ? t("billing.v3.opening")
                : amountCents
                  ? t("billing.v3.credit.addAmount", { amount: f.usd(amountCents / 100) })
                  : t("billing.v3.credit.add")}
            </Button>
          </row>
          {inputError ? <text {...s.billingFieldError}>{inputError}</text> : null}
        </col>
      </row>
    </Section>
  );
}

export function BillingScreen() {
  const s = useBillingScreen();
  const inset = useTopInset();
  return (
    <col w="full" h="full">
      <col w="full" grow={1} shrink minH={0}>
        <col w="full" {...s.billingScreenScroll} pt={(s.billingScreenScroll.py ?? 0) + inset}>
          <BillingPanel />
        </col>
      </col>
    </col>
  );
}
