import type { UserAskQuestion } from "@stella/contracts/user-ask";
import type { ToolContext } from "./types.js";

/**
 * When a task last drove this computer's browser or screen (`browser`, `sky` in its code). A card it asks soon
 * after about something on screen needs hands at this computer (a CAPTCHA, a sign-in in that browser), so it is
 * computer-bound: shown here only and never pushed to a phone. The task's `at_computer` overrides this either way.
 */
const HANDS_ON_WINDOW_MS = 10 * 60_000;
const HANDS_ON_MAX = 500;

const lastHandsOn = (): Map<string, number> => {
  const holder = globalThis as { __stellaHandsOn?: Map<string, number> };
  holder.__stellaHandsOn ??= new Map();
  return holder.__stellaHandsOn;
};

export const handsOnKey = (context: Pick<ToolContext, "agentId" | "conversationId"> | undefined): string | undefined =>
  context?.agentId ? `agent:${context.agentId}` : context?.conversationId ? `conversation:${context.conversationId}` : undefined;

export const noteHandsOn = (key: string | undefined, now = Date.now()): void => {
  if (!key) return;
  const seen = lastHandsOn();
  seen.delete(key);
  seen.set(key, now);
  if (seen.size > HANDS_ON_MAX) seen.delete(seen.keys().next().value!);
};

export const handsOnRecently = (key: string | undefined, now = Date.now()): boolean => {
  const at = key ? lastHandsOn().get(key) : undefined;
  return at !== undefined && now - at < HANDS_ON_WINDOW_MS;
};

const SCREEN_WORDS =
  /\b(captcha|recaptcha|hcaptcha|i'?m not a robot|verify (?:you(?:'re| are) )?human|(?:in|on) (?:the |your |this )?(?:browser|chrome|safari|firefox)|pop-?up|dialog|on (?:the |your |this )?(?:screen|computer|mac|desktop|laptop)|this (?:computer|mac|machine)|solve|puzzle|sign[ -]?in (?:page|window|screen)|allow (?:access|the prompt)|permission prompt)\b/i;

/** Whether a card's wording is about something on this computer's screen. */
export const askTouchesScreen = (questions: readonly UserAskQuestion[]): boolean =>
  questions.some((question) =>
    [question.question, question.detail ?? "", ...question.options.map((option) => `${option.label} ${option.hint ?? ""}`)].some((text) =>
      SCREEN_WORDS.test(text),
    ),
  );