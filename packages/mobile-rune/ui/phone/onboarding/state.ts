import { useSyncExternalStore } from "react";
import { ONBOARDING_KEY, ONBOARDING_PROGRESS_KEY } from "../../../js/onboarding-gate";

// packages/mobile's lib/onboarding.ts: the steps, the answers so far (so a run resumes where it
// was left), and whether this install still has the onboarding ahead of it.

export type OnboardingStep = "hello" | "showcase" | "computer" | "account" | "ai" | "gmail" | "theme" | "ready";

/** "ai": Stella runs on the user's own AI; a phone with no computer and no AI connected gets the connect card here. */
export const ONBOARDING_STEPS: readonly OnboardingStep[] = ["hello", "showcase", "computer", "account", "ai", "gmail", "theme", "ready"];

export type OnboardingAnswer = "done" | "skipped";

export type OnboardingProgress = {
  step: OnboardingStep;
  answers: Partial<Record<OnboardingStep, OnboardingAnswer>>;
};

const isStep = (value: unknown): value is OnboardingStep => typeof value === "string" && (ONBOARDING_STEPS as readonly string[]).includes(value);
const isAnswer = (value: unknown): value is OnboardingAnswer => value === "done" || value === "skipped";

function parseProgress(raw: string | null): OnboardingProgress | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<OnboardingProgress> | null;
    if (!parsed || !isStep(parsed.step)) return null;
    const answers: OnboardingProgress["answers"] = {};
    if (parsed.answers && typeof parsed.answers === "object") {
      for (const [step, answer] of Object.entries(parsed.answers)) if (isStep(step) && isAnswer(answer)) answers[step] = answer;
    }
    return { step: parsed.step, answers };
  } catch {
    return null;
  }
}

let pending = __native.storageGet(ONBOARDING_KEY) === "pending";
let shown = false;
const listeners = new Set<() => void>();
const changed = () => {
  for (const listener of [...listeners]) listener();
};
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};

export const phoneOnboarding = {
  pending: () => pending,
  /** On screen now: the phone's window drops the tab bar's inset and the drawer swipes while it is. */
  shown: () => shown,
  setShown(next: boolean) {
    if (shown === next) return;
    shown = next;
    changed();
  },
  finish() {
    if (!pending) return;
    pending = false;
    __native.storageSet(ONBOARDING_KEY, "done");
    __native.storageRemove(ONBOARDING_PROGRESS_KEY);
    changed();
  },
  readProgress: (): OnboardingProgress | null => parseProgress(__native.storageGet(ONBOARDING_PROGRESS_KEY)),
  writeProgress(progress: OnboardingProgress) {
    __native.storageSet(ONBOARDING_PROGRESS_KEY, JSON.stringify(progress));
  },
};

export const usePhoneOnboardingPending = () => useSyncExternalStore(subscribe, phoneOnboarding.pending, phoneOnboarding.pending);
export const usePhoneOnboardingShown = () => useSyncExternalStore(subscribe, phoneOnboarding.shown, phoneOnboarding.shown);
