import { useCallback, useEffect, useSyncExternalStore } from "react";
import { uiState } from "@/platform/ui-state";
import { invalidateFirstRunPreseed } from "@/features/welcome/first-run";
import { clearOnboardingDraft } from "./chat/pending-handoff";
import { clearPostOnboardingHints } from "./post-onboarding-hints";

const ONBOARDING_COMPLETE_KEY = "stella-onboarding-complete";
const ONBOARDING_COMPLETE_EVENT = "stella:onboarding-complete-changed";

let localCompletedCache: boolean | null = null;

const readRawLocalOnboardingCompleted = () =>
  uiState.getItem(ONBOARDING_COMPLETE_KEY) === "true";

export const readLocalOnboardingCompleted = () => {
  if (localCompletedCache === null) {
    localCompletedCache = readRawLocalOnboardingCompleted();
  }
  return localCompletedCache;
};

const writeLocalOnboardingCompleted = (completed: boolean) => {
  localCompletedCache = completed;
  if (completed) {
    uiState.setItem(ONBOARDING_COMPLETE_KEY, "true");
    return;
  }
  uiState.removeItem(ONBOARDING_COMPLETE_KEY);
};

const subscribers = new Set<() => void>();
let listenersAttached = false;
let durableHydrated = false;
let durableCompleted = false;
let durableRevision = 0;
let hydrationPromise: Promise<void> | null = null;
let dispatchingLocalEvent = false;

let stopExternalChanges: (() => void) | null = null;

const notifyAll = () => {
  for (const notify of subscribers) notify();
};

const applyExternalCompleted = (notify: boolean) => {
  const next = readRawLocalOnboardingCompleted();
  const prev = durableHydrated ? durableCompleted : localCompletedCache;
  localCompletedCache = next;
  if (prev !== next) {
    durableRevision += 1;
    if (durableHydrated) {
      durableCompleted = next;
    }
    if (!next) {
      invalidateFirstRunPreseed();
    }
    if (notify) notifyAll();
  }
};

const handleExternalChange = (key: string) => {
  if (key !== ONBOARDING_COMPLETE_KEY) return;
  applyExternalCompleted(true);
};

const handleCustomEvent = () => {
  if (dispatchingLocalEvent) return;
  applyExternalCompleted(true);
};

const attachWindowListeners = () => {
  if (listenersAttached || typeof window === "undefined") return;
  listenersAttached = true;
  // Reconcile any external change that happened while no subscribers were attached.
  applyExternalCompleted(false);
  stopExternalChanges = uiState.onExternalChange(handleExternalChange);
  window.addEventListener(ONBOARDING_COMPLETE_EVENT, handleCustomEvent);
};

const detachWindowListeners = () => {
  if (!listenersAttached || typeof window === "undefined") return;
  if (subscribers.size > 0) return;
  listenersAttached = false;
  stopExternalChanges?.();
  stopExternalChanges = null;
  window.removeEventListener(ONBOARDING_COMPLETE_EVENT, handleCustomEvent);
};

const subscribe = (notify: () => void) => {
  subscribers.add(notify);
  attachWindowListeners();
  return () => {
    subscribers.delete(notify);
    detachWindowListeners();
  };
};

const getSnapshot = () =>
  durableHydrated ? durableCompleted : readLocalOnboardingCompleted();
const getHydratedSnapshot = () => durableHydrated;
const getServerSnapshot = () => false;

const dispatchCompleteChanged = () => {
  if (typeof window === "undefined") return;
  dispatchingLocalEvent = true;
  try {
    window.dispatchEvent(new Event(ONBOARDING_COMPLETE_EVENT));
  } finally {
    dispatchingLocalEvent = false;
  }
};

const hydrateOnboardingCompleted = async () => {
  if (typeof window === "undefined") return;
  if (durableHydrated) return;
  if (hydrationPromise) return hydrationPromise;

  hydrationPromise = (async () => {
    const revisionAtStart = durableRevision;
    const localCompleted = readLocalOnboardingCompleted();
    const preferencesApi = window.desktop?.system;

    if (!preferencesApi?.getOnboardingCompleted) {
      durableCompleted = localCompleted;
      durableHydrated = true;
      notifyAll();
      return;
    }

    try {
      const persistedCompleted =
        (await preferencesApi.getOnboardingCompleted()) === true;

      if (revisionAtStart !== durableRevision) {
        durableCompleted = readLocalOnboardingCompleted();
        durableHydrated = true;
        notifyAll();
        return;
      }

      const nextCompleted = persistedCompleted || localCompleted;
      durableCompleted = nextCompleted;
      durableHydrated = true;
      if (nextCompleted !== localCompleted) {
        writeLocalOnboardingCompleted(nextCompleted);
      }

      if (
        localCompleted &&
        !persistedCompleted &&
        preferencesApi.setOnboardingCompleted
      ) {
        void preferencesApi.setOnboardingCompleted(true).catch((error) => {
          console.warn("Failed to migrate onboarding completion", error);
        });
      }
    } catch (error) {
      console.warn("Failed to hydrate onboarding completion", error);
      durableCompleted = readLocalOnboardingCompleted();
      durableHydrated = true;
    } finally {
      notifyAll();
      hydrationPromise = null;
    }
  })();

  return hydrationPromise;
};

// Overlap the persisted onboarding check with initial React mount so FullShell
// can load OnboardingChat or enter chat without waiting for a post-commit effect.
if (typeof window !== "undefined" && window.desktop?.system?.getOnboardingCompleted) {
  void hydrateOnboardingCompleted();
}

export function useOnboardingState() {
  const completed = useSyncExternalStore(
    subscribe,
    getSnapshot,
    getServerSnapshot,
  );
  const hydrated = useSyncExternalStore(
    subscribe,
    getHydratedSnapshot,
    getServerSnapshot,
  );

  useEffect(() => {
    if (!durableHydrated) void hydrateOnboardingCompleted();
  }, []);

  const complete = useCallback(() => {
    durableRevision += 1;
    durableCompleted = true;
    durableHydrated = true;
    writeLocalOnboardingCompleted(true);
    clearOnboardingDraft();
    dispatchCompleteChanged();
    notifyAll();
    void window.desktop?.system
      .setOnboardingCompleted?.(true)
      .catch((error) => {
        console.warn("Failed to persist onboarding completion", error);
      });
  }, []);

  const reset = useCallback(() => {
    durableRevision += 1;
    durableCompleted = false;
    durableHydrated = true;
    invalidateFirstRunPreseed();
    writeLocalOnboardingCompleted(false);
    clearOnboardingDraft();
    clearPostOnboardingHints();
    dispatchCompleteChanged();
    notifyAll();
    void window.desktop?.system
      .setOnboardingCompleted?.(false)
      .catch((error) => {
        console.warn("Failed to reset onboarding completion", error);
      });
  }, []);

  return { completed, hydrated, complete, reset };
}
