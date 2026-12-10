import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useT } from "@/shared/i18n";
import { tapLight } from "../kit";
import { ONBOARDING_STEPS, phoneOnboarding, type OnboardingAnswer, type OnboardingProgress, type OnboardingStep } from "./state";

// packages/mobile's use-onboarding-chat: Stella types, says the step's line with its card under
// it, the person answers (their reply lands as their own bubble), and she types the next one.

export type OnboardingEntry = { kind: "assistant"; id: string; step: OnboardingStep; fresh: boolean } | { kind: "user"; id: string; text: string; fresh: boolean };

const TYPING_DELAY_MS = 380;
const TYPING_HOLD_MS = 950;
const INTRO_TYPING_AT_MS = 650;

const REPLY_KEYS: Record<OnboardingStep, Partial<Record<OnboardingAnswer, string>>> = {
  hello: { done: "mobile.onboarding.replies.helloDone" },
  showcase: { done: "mobile.onboarding.replies.showcaseDone" },
  computer: { done: "mobile.onboarding.replies.computerDone", skipped: "mobile.onboarding.replies.computerSkipped" },
  account: { done: "mobile.onboarding.replies.accountDone", skipped: "mobile.onboarding.replies.accountSkipped" },
  ai: { done: "mobile.onboarding.replies.aiDone", skipped: "mobile.onboarding.replies.aiSkipped" },
  gmail: { done: "mobile.onboarding.replies.gmailDone", skipped: "mobile.onboarding.replies.gmailSkipped" },
  theme: { done: "mobile.onboarding.replies.themeDone", skipped: "mobile.onboarding.replies.themeSkipped" },
  ready: {},
};

const nextStep = (steps: readonly OnboardingStep[], step: OnboardingStep): OnboardingStep | null => {
  const index = steps.indexOf(step);
  return index >= 0 && index < steps.length - 1 ? steps[index + 1]! : null;
};

const assistantEntry = (step: OnboardingStep, fresh: boolean): OnboardingEntry => ({ kind: "assistant", id: `assistant:${step}`, step, fresh });

function buildEntries(progress: OnboardingProgress, t: (key: string) => string): OnboardingEntry[] {
  const entries: OnboardingEntry[] = [];
  for (const step of ONBOARDING_STEPS) {
    if (step === progress.step) break;
    const answer = progress.answers[step];
    if (!answer) continue;
    entries.push(assistantEntry(step, false));
    const key = REPLY_KEYS[step][answer];
    if (key) entries.push({ kind: "user", id: `user:${step}`, text: t(key), fresh: false });
  }
  entries.push(assistantEntry(progress.step, false));
  return entries;
}

export function useOnboardingChat({ skipComputer, skipAi, skipGmail }: { skipComputer: boolean; skipAi: boolean; skipGmail: boolean }) {
  const t = useT();
  const [initial] = useState(() => {
    const saved = phoneOnboarding.readProgress();
    return { resumed: saved !== null, progress: saved ?? { step: "hello" as const, answers: {} } };
  });
  const [progress, setProgress] = useState<OnboardingProgress>(initial.progress);
  const [entries, setEntries] = useState<OnboardingEntry[]>(() => (initial.resumed ? buildEntries(initial.progress, t) : []));
  const [typing, setTyping] = useState(false);
  const [handoff, setHandoff] = useState(false);
  const busyRef = useRef(!initial.resumed);
  const timersRef = useRef<ReturnType<typeof setTimeout>[]>([]);
  const progressRef = useRef(progress);
  progressRef.current = progress;

  const steps = useMemo(() => {
    const keep = (step: OnboardingStep, skip: boolean) => !skip || progress.step === step || progress.answers[step] !== undefined;
    return ONBOARDING_STEPS.filter((step) => (step !== "computer" || keep(step, skipComputer)) && (step !== "ai" || keep(step, skipAi)) && (step !== "gmail" || keep(step, skipGmail)));
  }, [progress.answers, progress.step, skipComputer, skipAi, skipGmail]);
  const stepsRef = useRef(steps);
  stepsRef.current = steps;

  const schedule = useCallback((ms: number, fn: () => void) => {
    const id = setTimeout(() => {
      timersRef.current = timersRef.current.filter((other) => other !== id);
      fn();
    }, ms);
    timersRef.current.push(id);
  }, []);

  useEffect(
    () => () => {
      for (const id of timersRef.current) clearTimeout(id);
      timersRef.current = [];
    },
    [],
  );

  const [introPending, setIntroPending] = useState(!initial.resumed);
  useEffect(() => {
    if (!introPending) return;
    const typingAt = setTimeout(() => setTyping(true), INTRO_TYPING_AT_MS);
    const greet = setTimeout(() => {
      setIntroPending(false);
      setTyping(false);
      setHandoff(true);
      setEntries([assistantEntry("hello", true)]);
      busyRef.current = false;
    }, INTRO_TYPING_AT_MS + TYPING_HOLD_MS);
    return () => {
      clearTimeout(typingAt);
      clearTimeout(greet);
    };
  }, [introPending]);

  const answer = useCallback(
    (step: OnboardingStep, kind: OnboardingAnswer) => {
      const current = progressRef.current;
      if (busyRef.current || current.step !== step) return;
      const next = nextStep(stepsRef.current, step);
      if (!next) return;
      tapLight();
      const key = REPLY_KEYS[step][kind];
      if (key) setEntries((prev) => [...prev, { kind: "user", id: `user:${step}`, text: t(key), fresh: true }]);
      const nextProgress: OnboardingProgress = { step: next, answers: { ...current.answers, [step]: kind } };
      progressRef.current = nextProgress;
      setProgress(nextProgress);
      phoneOnboarding.writeProgress(nextProgress);

      busyRef.current = true;
      schedule(TYPING_DELAY_MS, () => {
        setHandoff(false);
        setTyping(true);
      });
      schedule(TYPING_DELAY_MS + TYPING_HOLD_MS, () => {
        setTyping(false);
        setHandoff(true);
        setEntries((prev) => [...prev, assistantEntry(next, true)]);
        busyRef.current = false;
      });
    },
    [schedule, t],
  );

  return { entries, steps, currentStep: progress.step, answers: progress.answers, typing, handoff, answer };
}
