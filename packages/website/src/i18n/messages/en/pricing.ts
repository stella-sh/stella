import {
  BUDGET_COVERS,
  INCLUDED_IN_EVERY_PLAN,
  PLAN_CATALOG,
  SOLD_PLAN_ORDER,
  type BillingPlan,
} from "@stella/contracts/billing-plans";
import { PRICE_LINE } from "@/lib/answers";
import { planIncludeParams } from "@/lib/plan-copy";

/**
 * Plan names, taglines and feature lines come from PLAN_CATALOG so English stays
 * single-sourced; numbers inside them (storage) become `{placeholders}` filled from
 * the catalog at render time (see lib/plan-copy.ts). Only the plans on sale
 * (SOLD_PLAN_ORDER: Free and Stella Cloud) appear here.
 */
function planTemplate(id: BillingPlan, line: string): string {
  const { drive } = planIncludeParams(id);
  return line.split(drive).join("{drive}");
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
    description: "Stella is free on your own AI. Plans: {plans}.",
    /** One plan in the description list, e.g. "Stella Cloud — $20/mo, Stella keeps working with your computer off". */
    planSummary: "{plan} — {price}, {tagline}",
    /** Taglines as they read mid-sentence in the description (both start with "Stella"). */
    planSummaryTaglines: Object.fromEntries(SOLD_PLAN_ORDER.map((id) => [id, PLAN_CATALOG[id].tagline])) as Record<
      "free" | "cloud",
      string
    >,
  },
  pricePerMonth: "{price}/mo",
  plans: {
    free: planCopy("free"),
    cloud: planCopy("cloud"),
  },
  hero: {
    eyebrow: "Pricing",
    title: "Free on your own AI",
    lede: "Stella is free. You bring the AI: a plan you already have, an API key, or one of the free options below. Stella Cloud keeps Stella working with your computer off.",
  },
  table: {
    label: "Plans",
    perMonth: "per month",
    noCardNeeded: "No card needed",
    choosePlan: "Choose {plan}",
    getStella: "Get Stella",
  },
  legacy: {
    title: "On Plus, Pro or Max?",
    body: "Nothing changes while you stay subscribed: same models, same usage, same price. These plans are no longer sold.",
    link: "See your plan",
  },
  ai: {
    title: "What the AI costs",
    lede: "Stella doesn’t sell AI. It thinks with the one you connect, and you can mix several.",
    lanes: [
      {
        name: "A plan you already have",
        cost: "Nothing extra",
        body: "Your ChatGPT, Claude or Gemini plan. What Stella does counts against that plan.",
      },
      {
        name: "A free Gemini API key",
        cost: "Free",
        body: "Google AI Studio’s free tier: Gemini 4 Hydrogen, with Google’s rate limits. Google may use what you send to improve its products. Works on desktop, phone and web.",
      },
      {
        name: "Gemini with your Google account",
        cost: "Free",
        body: "Google’s free plan, on the desktop app: Gemini 4 Hydrogen, with a weekly limit Google sets.",
      },
      {
        name: "OpenRouter’s free models",
        cost: "Free",
        body: "About 50 requests a day, set by OpenRouter. Works on desktop, phone and web.",
      },
      {
        name: "A local model",
        cost: "Free",
        body: "Ollama or LM Studio on your own computer. Your hardware does the work.",
      },
      {
        name: "An API key",
        cost: "What you use",
        body: "OpenRouter, Anthropic, OpenAI, Google and more. The provider bills you; Stella adds nothing.",
      },
    ],
    note: "Free options are set by Google, OpenRouter and the model makers, and can change.",
    link: "How to connect each",
  },
  pool: {
    title: "What Stella Cloud pays for",
    body: "Cloud tasks, images, video, music, 3D, live voice and web search draw on one monthly allowance, in any mix. Your own AI never touches it.",
  },
  mix: {
    title: "One allowance",
    body: "The work Stella runs on its own servers, in any mix.",
  },
  pace: {
    title: "Paced to last the month",
    body: "Limits reset every 5 hours and every week. Extra credit covers the gap.",
  },
  included: {
    title: "Free and Stella Cloud both include",
    /** Same order as INCLUDED_IN_EVERY_PLAN. */
    items: [...INCLUDED_IN_EVERY_PLAN] as string[],
  },
  faq: {
    title: "Questions.",
    items: [
      {
        q: "Do I need to pay for an AI?",
        a: "No. A plan you already have costs nothing extra, and there are free options: a Gemini API key from Google AI Studio, Gemini with your Google account on the desktop app, OpenRouter’s free models, or a local model. Each has its own limits, set by whoever runs it.",
      },
      {
        q: "Does Stella Cloud include an AI model?",
        a: "No. Stella Cloud runs your tasks in the cloud on your own AI: your ChatGPT or Claude plan, or an API key. Gemini through your Google account runs only on your computer and isn’t part of Stella Cloud.",
      },
      {
        q: "What does Stella Cloud’s allowance cover?",
        a: "What Stella runs on its own servers: tasks in the cloud, image, video, music and 3D, live voice and read-aloud, web search, maps and the cloud browser, and hosted sites. Near a limit you can wait for the reset or add extra credit.",
      },
      {
        q: "I’m on Plus, Pro or Max. What changes?",
        a: "Nothing, while you stay subscribed: the same models, usage and price. Those plans are no longer sold, so if you cancel, you move to Free and can take Stella Cloud whenever you like.",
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