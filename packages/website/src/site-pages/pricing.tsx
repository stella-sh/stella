import type { Metadata } from "next";
import type { ReactNode } from "react";
import Link from "next/link";
import {
  ArrowRight,
  Bot,
  Check,
  FolderOpen,
  KeyRound,
  MessagesSquare,
  MonitorSmartphone,
  Wand2,
  type LucideIcon,
} from "lucide-react";
import { Finale } from "@/components/landing/closing";
import { InView } from "@/components/landing/in-view";
import { PageShell } from "@/components/landing/page-shell";
import pg from "@/components/landing/page.module.css";
import f from "@/components/landing/faq.module.css";
import { BudgetVisual, PaceVisual } from "@/app/(site)/pricing/budget-visuals";
import pr from "@/app/(site)/pricing/pricing.module.css";
import { localizeHref, type Locale } from "@/i18n/config";
import { fmt, rich } from "@/i18n/format";
import { MessagesScope } from "@/i18n/scope";
import { getMessages, localeAlternates } from "@/i18n/server";
import { planIncludeParams } from "@/lib/plan-copy";
import {
  CLOUD_PLAN,
  INCLUDED_IN_EVERY_PLAN,
  PLAN_CATALOG,
  SOLD_PLAN_ORDER,
  formatPlanPrice,
  type BillingPlan,
} from "@/lib/plans";
import { websiteOpenGraph } from "@/lib/social-metadata";

type PricingMessages = Awaited<ReturnType<typeof getMessages>>["pricing"];

/** A plan's price as written in running text: "$20/mo", or "$0" for Free. */
const planPrice = (m: PricingMessages, id: BillingPlan): string => {
  const plan = PLAN_CATALOG[id];
  const price = formatPlanPrice(plan.interval ? plan.monthlyPriceCents : 0);
  return plan.interval ? fmt(m.pricePerMonth, { price }) : price;
};

export async function pricingMetadata(locale: Locale): Promise<Metadata> {
  const m = (await getMessages(locale)).pricing;
  const plans = SOLD_PLAN_ORDER.map((id) =>
    fmt(m.meta.planSummary, {
      plan: m.plans[soldId(id)].label,
      price: planPrice(m, id),
      tagline: m.meta.planSummaryTaglines[soldId(id)],
    }),
  ).join("; ");
  return {
    title: m.meta.title,
    description: fmt(m.meta.description, { plans }),
    alternates: localeAlternates("/pricing", locale),
    openGraph: websiteOpenGraph("/pricing", {}, locale),
  };
}

/** The plans on sale, as keys of the pricing messages. */
type SoldId = keyof PricingMessages["plans"];
const soldId = (id: BillingPlan): SoldId => (id === CLOUD_PLAN ? "cloud" : "free");

const INCLUDED_ICONS: Record<(typeof INCLUDED_IN_EVERY_PLAN)[number], LucideIcon> = {
  "Desktop, web and mobile apps": MonitorSmartphone,
  "Change Stella by asking it": Wand2,
  "Work with your files and apps": FolderOpen,
  "Use your own Claude, ChatGPT or Gemini plan": Bot,
  "Bring your own API keys and local models": KeyRound,
  "Messages, shared Views and Apps": MessagesSquare,
};

const ltr = (chunks: ReactNode, key: string) => (
  <span key={key} className="ltr">
    {chunks}
  </span>
);

export async function PricingPage({ locale }: { locale: Locale }) {
  const m = (await getMessages(locale)).pricing;
  return (
    <MessagesScope locale={locale} namespaces={["pricing"]}>
      <PageShell closing={<Finale title={m.finale.title} note={m.finale.note} />}>
        <section className={`${pg.hero} ${pg.center} ${pr.hero}`} data-tone="light" data-bg="#ffffff">
          <p className={pg.eyebrow}>{m.hero.eyebrow}</p>
          <h1 className={pg.title}>{m.hero.title}</h1>
          <p className={`${pg.lede} ${pr.heroLede}`}>{m.hero.lede}</p>
        </section>

        <section className={pr.plans} data-tone="light" data-bg="#ffffff" aria-label={m.table.label}>
          <InView className={pr.table} threshold={0.15}>
            {SOLD_PLAN_ORDER.map((id, i) => {
              const plan = PLAN_CATALOG[id];
              const copy = m.plans[soldId(id)];
              const featured = id === CLOUD_PLAN;
              const params = planIncludeParams(id);
              return (
                <article key={id} className={pr.col} data-featured={featured ? "1" : "0"} style={{ ["--i" as string]: i }}>
                  <h2 className={pr.name}>{copy.label}</h2>
                  <p className={pr.tagline}>{copy.tagline}</p>
                  <p className={pr.price}>
                    <span className={pr.amount}>{formatPlanPrice(plan.monthlyPriceCents)}</span>
                    <span className={pr.period}>{plan.interval ? m.table.perMonth : m.table.noCardNeeded}</span>
                  </p>
                  {plan.interval ? (
                    <Link className={featured ? pr.ctaPrimary : pr.cta} href={`/billing?plan=${id}`}>
                      {fmt(m.table.choosePlan, { plan: copy.label })}
                    </Link>
                  ) : (
                    <a className={pr.cta} href="#get">
                      {m.table.getStella}
                    </a>
                  )}
                  <ul className={pr.features}>
                    {copy.includes.map((line, j) => (
                      <li key={j}>
                        <Check size={15} strokeWidth={2.4} aria-hidden="true" />
                        {fmt(line, params)}
                      </li>
                    ))}
                  </ul>
                </article>
              );
            })}
          </InView>
          <p className={pr.legacy}>
            <b>{m.legacy.title}</b> {m.legacy.body}{" "}
            <Link href="/billing">{m.legacy.link}</Link>
          </p>
        </section>

        <section id="ai" className={pr.ai} data-tone="light" data-bg="#ffffff" aria-labelledby="ai-cost-title">
          <div className={pr.aiHead}>
            <h2 id="ai-cost-title" className={pg.h2}>
              {m.ai.title}
            </h2>
            <p>{m.ai.lede}</p>
          </div>
          <InView className={pr.lanes} threshold={0.1}>
            {m.ai.lanes.map((lane, i) => (
              <div key={i} className={pr.lane} style={{ ["--i" as string]: i }}>
                <p className={pr.laneHead}>
                  <span className={pr.laneName}>{lane.name}</span>
                  <span className={pr.laneCost}>{lane.cost}</span>
                </p>
                <p className={pr.laneBody}>{lane.body}</p>
              </div>
            ))}
          </InView>
          <p className={pr.aiNote}>
            {m.ai.note}{" "}
            <Link href="/docs/connect-your-ai">
              {m.ai.link}
              <ArrowRight size={14} strokeWidth={2.2} aria-hidden="true" />
            </Link>
          </p>
          <div className={pr.pool}>
            <h2 id="budget-title" className={pr.poolTitle}>
              {m.pool.title}
            </h2>
            <p>{m.pool.body}</p>
          </div>
        </section>

        <section className={`${pg.split} ${pr.act}`} data-tone="light" data-bg="#f1f1f4" aria-labelledby="mix-title">
          <div className={pg.copy}>
            <h2 id="mix-title" className={pg.h2}>
              {m.mix.title}
            </h2>
            <p>{m.mix.body}</p>
          </div>
          <div className={pr.stage}>
            <BudgetVisual />
          </div>
        </section>

        <section className={`${pg.split} ${pg.flip} ${pr.act}`} data-tone="light" data-bg="#f1f1f4" aria-labelledby="pace-title">
          <div className={pg.copy}>
            <h2 id="pace-title" className={pg.h2}>
              {m.pace.title}
            </h2>
            <p>{m.pace.body}</p>
          </div>
          <div className={pr.stage}>
            <PaceVisual />
          </div>
        </section>

        <section className={pr.included} data-tone="light" data-bg="#ffffff" aria-labelledby="included-title">
          <div className={pr.includedHead}>
            <h2 id="included-title" className={pg.h2}>
              {m.included.title}
            </h2>
          </div>
          <InView className={pr.tiles}>
            {INCLUDED_IN_EVERY_PLAN.map((label, i) => {
              const Icon = INCLUDED_ICONS[label];
              return (
                <div key={label} className={pr.tile} style={{ ["--i" as string]: i }}>
                  <span className={pr.tileIcon}>
                    <Icon size={22} strokeWidth={1.8} aria-hidden="true" />
                  </span>
                  <p>{m.included.items[i]}</p>
                </div>
              );
            })}
          </InView>
        </section>

        <section className={f.faq} data-tone="light" data-bg="#ffffff" aria-labelledby="pricing-faq-title">
          <div className={f.head}>
            <h2 id="pricing-faq-title" className={f.title}>
              {m.faq.title}
            </h2>
          </div>
          <div className={f.list}>
            {m.faq.items.map((item, i) => (
              <details key={i} className={f.item} open={i === 0}>
                <summary className={f.q}>
                  <span>{item.q}</span>
                  <i className={f.icon} aria-hidden="true" />
                </summary>
                <div className={f.a}>
                  <p>{rich(item.a, { ltr })}</p>
                </div>
              </details>
            ))}
          </div>
        </section>
      </PageShell>
    </MessagesScope>
  );
}