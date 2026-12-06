import { PRICE_LINE } from "@/lib/answers";
import type { Metadata } from "next";
import Link from "next/link";
import {
  Bot,
  Check,
  FolderOpen,
  KeyRound,
  MonitorSmartphone,
  Plus,
  Wand2,
  type LucideIcon,
} from "lucide-react";
import { Finale } from "@/components/landing/closing";
import { InView } from "@/components/landing/in-view";
import { PageShell } from "@/components/landing/page-shell";
import pg from "@/components/landing/page.module.css";
import f from "@/components/landing/faq.module.css";
import {
  FEATURED_PLAN,
  INCLUDED_IN_EVERY_PLAN,
  PLAN_CATALOG,
  PLAN_ORDER,
  formatPlanPrice,
  planSummary,
} from "@/lib/plans";
import { BudgetVisual, PaceVisual } from "./budget-visuals";
import pr from "./pricing.module.css";
import { websiteOpenGraph } from "@/lib/social-metadata";

export const metadata: Metadata = {
  title: "Pricing",
  description: `Stella plans: ${PLAN_ORDER.map(planSummary).join("; ")}. One budget pays for everything Stella runs for you.`,
  alternates: { canonical: "/pricing" },
  openGraph: websiteOpenGraph("/pricing"),
};

const INCLUDED_ICONS: Record<(typeof INCLUDED_IN_EVERY_PLAN)[number], LucideIcon> = {
  "Desktop, web and mobile apps": MonitorSmartphone,
  "Change Stella by asking it": Wand2,
  "Work with your files and apps": FolderOpen,
  "Use your own Claude, ChatGPT or Gemini plan": Bot,
  "Bring your own models and keys": KeyRound,
  "Top up with extra credit anytime": Plus,
};

const QUESTIONS = [
  {
    q: "What's the difference between Plus, Pro and Max?",
    a: "All three run GPT-6.1 Terra in chat and DeepSeek V4.1 Flash in tasks. Pro gives 2.5 times Plus's usage and runs many tasks at once; Max gives 5 times. It's one budget, so that holds whatever mix you use.",
  },
  {
    q: "What does the budget cover?",
    a: "Everything Stella runs on its servers: its AI, tasks, image, video, music and 3D, live voice, web search, the cloud and hosted sites and previews. One pool for all of it. Spent only on live voice, it lasts about 400 minutes a month on Plus, 1,000 on Pro and 2,000 on Max.",
  },
  {
    q: "What happens near a limit?",
    a: "New chats switch to a lighter model until the limit resets. At 100%, Stella pauses until then, or add extra credit to keep going.",
  },
  {
    q: "Do my own models count against it?",
    a: "No. Your Claude, ChatGPT or Gemini plan, API keys and local models never touch it.",
  },
  {
    q: "Can I change or cancel?",
    a: "Anytime, in the app or at stella.sh/billing. Cancelling keeps your plan to the end of the month.",
  },
] as const;

export default function Pricing() {
  return (
    <PageShell closing={<Finale title="Choose Stella and get started" note={`${PRICE_LINE} No credit card.`} />}>
      <section className={`${pg.hero} ${pg.center} ${pr.hero}`} data-tone="light" data-bg="#ffffff">
        <p className={pg.eyebrow}>Pricing</p>
        <h1 className={pg.title}>Free with your AI plan</h1>
        <p className={`${pg.lede} ${pr.heroLede}`}>
          No AI plan? Plus, Pro and Max give you Stella&rsquo;s AI. Have one? They add images, video, music, live voice and cloud tasks.
        </p>
      </section>

      <section className={pr.plans} data-tone="light" data-bg="#ffffff" aria-label="Plans">
        <InView className={pr.table} threshold={0.15}>
          {PLAN_ORDER.map((id, i) => {
            const plan = PLAN_CATALOG[id];
            const featured = id === FEATURED_PLAN;
            return (
              <article key={id} className={pr.col} data-featured={featured ? "1" : "0"} style={{ ["--i" as string]: i }}>
                <p className={pr.flag}>{featured ? "Recommended" : "\u00a0"}</p>
                <h2 className={pr.name}>{plan.label}</h2>
                <p className={pr.tagline}>{id === "free" ? "On your ChatGPT, Claude or Gemini plan" : plan.tagline}</p>
                <p className={pr.price}>
                  <span className={pr.amount}>{formatPlanPrice(plan.monthlyPriceCents)}</span>
                  <span className={pr.period}>{plan.interval ? "per month" : "No card needed"}</span>
                </p>
                {plan.interval ? (
                  <Link className={featured ? pr.ctaPrimary : pr.cta} href={`/billing?plan=${id}`}>
                    Choose {plan.label}
                  </Link>
                ) : (
                  <a className={pr.cta} href="#get">
                    Get Stella
                  </a>
                )}
                <ul className={pr.features}>
                  {plan.includes.map((line) => (
                    <li key={line}>
                      <Check size={15} strokeWidth={2.4} aria-hidden="true" />
                      {line}
                    </li>
                  ))}
                </ul>
              </article>
            );
          })}
        </InView>
        <div className={pr.pool}>
          <h2 id="budget-title" className={pr.poolTitle}>
            One budget for everything
          </h2>
          <p>
            Stella&rsquo;s models, voice, images, video, music, 3D and cloud all draw from it, in any mix. Pro and Max
            multiply the whole budget.
          </p>
        </div>
      </section>

      <section className={`${pg.split} ${pr.act}`} data-tone="light" data-bg="#f1f1f4" aria-labelledby="mix-title">
        <div className={pg.copy}>
          <h2 id="mix-title" className={pg.h2}>
            Spend it any way
          </h2>
          <p>Chat, tasks, voice, images: one pool.</p>
        </div>
        <div className={pr.stage}>
          <BudgetVisual />
        </div>
      </section>

      <section className={`${pg.split} ${pg.flip} ${pr.act}`} data-tone="light" data-bg="#f1f1f4" aria-labelledby="pace-title">
        <div className={pg.copy}>
          <h2 id="pace-title" className={pg.h2}>
            Paced to last the month
          </h2>
          <p>Limits reset every 5 hours and every week. Extra credit covers the gap.</p>
        </div>
        <div className={pr.stage}>
          <PaceVisual />
        </div>
      </section>

      <section className={pr.included} data-tone="light" data-bg="#ffffff" aria-labelledby="included-title">
        <div className={pr.includedHead}>
          <h2 id="included-title" className={pg.h2}>
            Every plan includes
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
                <p>{label}</p>
              </div>
            );
          })}
        </InView>
      </section>

      <section className={f.faq} data-tone="light" data-bg="#ffffff" aria-labelledby="pricing-faq-title">
        <div className={f.head}>
          <h2 id="pricing-faq-title" className={f.title}>
            Questions.
          </h2>
        </div>
        <div className={f.list}>
          {QUESTIONS.map((item, i) => (
            <details key={item.q} className={f.item} open={i === 0}>
              <summary className={f.q}>
                <span>{item.q}</span>
                <i className={f.icon} aria-hidden="true" />
              </summary>
              <div className={f.a}>
                <p>{item.a}</p>
              </div>
            </details>
          ))}
        </div>
      </section>
    </PageShell>
  );
}
