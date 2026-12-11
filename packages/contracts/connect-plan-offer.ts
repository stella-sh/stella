export const CONNECT_PLAN_OFFER_ENABLED: boolean = true;

export const CONNECT_PLAN_OFFER_MOBILE_ENABLED: boolean = false;

export const CONNECT_PLAN_COPY = {
  outTitle: "You've used your free usage",
  outBody: "Choose a Stella plan to keep going, or connect a ChatGPT, Claude or Gemini plan you already have.",
  outBodyChatGpt: "Choose a Stella plan to keep going, or connect a ChatGPT plan you already have.",
  connectChatGpt: "Connect ChatGPT",
  plans: "Choose a plan",
} as const;

export const CONNECT_PLAN_NEAR_SHARE = 0.8;

/**
 * Says "free Stella allowance": desktops and phones from before 2026-12-01
 * recognise running out of the free allowance only by that phrase (or
 * "free allowance"), and otherwise show a plan limit that "resets".
 */
export const CONNECT_PLAN_FREE_ALLOWANCE_MESSAGE =
  "You've used your free Stella allowance. Choose a Stella plan to keep going, or connect your ChatGPT, Claude or Gemini plan.";
