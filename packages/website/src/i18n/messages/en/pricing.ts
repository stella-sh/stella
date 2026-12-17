import {
  BUDGET_COVERS,
  INCLUDED_IN_EVERY_PLAN,
  PLAN_CATALOG,
  PLAN_ORDER,
  type BillingPlan,
} from "@stella/contracts/billing-plans";
import { PRICE_LINE } from "@/lib/answers";
import { planIncludeParams } from "@/lib/plan-copy";

/**
 * Plan names, taglines and feature lines come from PLAN_CATALOG so English stays
 * single-sourced; numbers inside them (storage, usage multiples) become
 * `{placeholders}` filled from the catalog at render time (see lib/plan-copy.ts).
 */
function planTemplate(id: BillingPlan, line: string): string {
  const { drive, multiple } = planIncludeParams(id);
  return line.split(drive).join("{drive}").split(`${multiple}x `).join("{multiple}x ");
}

const planCopy = (id: BillingPlan) => ({
  label: PLAN_CATALOG[id].label,
  tagline: PLAN_CATALOG[id].tagline,
  includes: PLAN_CATALOG[id].includes.map((line) => planTemplate(id, line)),
});

/** /pricing. */
export const pricing = {
  meta: {
    title: "Pricing",
    description: "Stella plans: {plans}. One budget pays for everything Stella runs for you.",
    /** One plan in the description list, e.g. "Plus — $20/mo, more use, plus cloud tasks and live voice". */
    planSummary: "{plan} — {price}, {tagline}",
    /** Lowercase taglines as they read mid-sentence in the description. */
    planSummaryTaglines: Object.fromEntries(
      PLAN_ORDER.map((id) => [id, PLAN_CATALOG[id].tagline.toLowerCase()]),
    ) as Record<BillingPlan, string>,
  },
  pricePerMonth: "{price}/mo",
  plans: {
    free: planCopy("free"),
    plus: planCopy("plus"),
    pro: planCopy("pro"),
    max: planCopy("max"),
  },
  hero: {
    eyebrow: "Pricing",
    title: "Free with your AI plan",
    lede: "No AI plan? Plus, Pro and Max give you Stella’s AI. Have one? Use your budget for media, live voice, cloud tasks and GPUs.",
  },
  table: {
    label: "Plans",
    recommended: "Recommended",
    freeTagline: "On your ChatGPT, Claude or Gemini plan",
    perMonth: "per month",
    noCardNeeded: "No card needed",
    choosePlan: "Choose {plan}",
    getStella: "Get Stella",
  },
  pool: {
    title: "One budget for everything",
    body: "Stella’s models, voice, images, video, music, 3D, cloud tasks and GPUs all draw from it, in any mix. Pro and Max multiply the whole budget.",
  },
  mix: {
    title: "Spend it any way",
    body: "Chat, tasks, voice, images and cloud GPUs share one budget.",
  },
  pace: {
    title: "Paced to last the month",
    body: "Limits reset every 5 hours and every week. Extra credit covers the gap.",
  },
  included: {
    title: "Every plan includes",
    /** Same order as INCLUDED_IN_EVERY_PLAN. */
    items: [...INCLUDED_IN_EVERY_PLAN] as string[],
  },
  faq: {
    title: "Questions.",
    items: [
      {
        q: "What's the difference between Plus, Pro and Max?",
        a: "All three run GPT-6.1 Terra in chat and DeepSeek V4.1 Flash in tasks. Pro gives 2.5 times Plus's usage and runs many tasks at once; Max gives 5 times. It's one budget, so that holds whatever mix you use.",
      },
      {
        q: "What does the budget cover?",
        a: "Everything Stella runs on its servers: its AI, tasks, image, video, music and 3D, live voice, web search, cloud tasks, GPUs, hosted sites and previews. One pool for all of it. Spent only on live voice, it lasts about 400 minutes a month on Plus, 1,000 on Pro and 2,000 on Max.",
      },
      {
        q: "What happens near a limit?",
        a: "New chats switch to a lighter model until the limit resets. At 100%, Stella pauses until then, or add extra credit to keep going.",
      },
      {
        q: "Do my own models count against it?",
        a: "No. Model calls on your Claude, ChatGPT or Gemini plan, API keys or local models don’t count. Cloud GPU rentals use your Stella budget.",
      },
      {
        q: "How do I rent cloud GPUs?",
        a: "Sign in on any personal plan to rent cloud GPUs when available. Each second costs what the provider charges and draws from your plan first (a one-time trial on Free), then any prepaid credits.",
      },
      {
        q: "Can I change or cancel?",
        a: "Anytime, in the app or at <ltr>stella.sh/billing</ltr>. Cancelling keeps your plan to the end of the month.",
      },
    ],
  },
  finale: {
    title: "Choose Stella and get started",
    note: `${PRICE_LINE} No credit card.`,
  },
  /** The animated usage panels (mock app UI). */
  panel: {
    planTab: "Plan",
    usageTab: "Usage",
    monthLabel: "Example: a month on {plan}",
    renews: "{price} · Renews Nov 3",
    usedThisMonth: "used this month",
    /** Same order as BUDGET_COVERS. */
    budgetCovers: [...BUDGET_COVERS] as string[],
    windowsLabel: "Example: usage windows on {plan}",
    nextHours: "Next {hours} hours",
    thisWeek: "This week",
    thisMonth: "This month",
    percentUsed: "{percent} used",
    resetsTime: "Resets 4:10 PM",
    resetsMonday: "Resets Monday",
    resetsDate: "Resets Nov 3",
    usedUp: "Used up · {reset}",
    extraCredit: "Extra credit",
    extraCreditNote: "Keeps you going until the reset",
  },
};