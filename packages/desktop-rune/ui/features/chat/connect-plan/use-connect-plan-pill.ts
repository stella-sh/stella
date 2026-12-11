import { useCallback, useEffect, useState, useSyncExternalStore } from "react";
import { CONNECT_PLAN_OFFER_ENABLED } from "@stella/contracts/connect-plan-offer";
import { isPaidBillingPlan } from "@stella/contracts/billing-plans";
import { useBackendValue } from "@/platform/backend/use-backend-view";
import { useAuthState } from "@/global/auth/BackendAuthProvider";
import { useCloudEngines } from "@/features/cloud/cloud-engines-api";
import { isStellaModelId } from "@/global/settings/lib/engine-model-routing";
import { isSelfHostedServer } from "@/platform/backend/server-discovery";
import { uiState } from "@/platform/ui-state";
import { useT } from "@/shared/i18n";
import { useConnectChoicesShown } from "./choices-shown";
import { connectPlanChatGptOnly, openConnectPlan } from "./connect-plan";

const DISMISSED_KEY = "stella.connectPlan.pillDismissed";
const PREFERENCES_CHANGED_EVENT = "stella:local-model-preferences-changed";

export type LocalModelPreferencesValue = Awaited<
  ReturnType<
    NonNullable<
      NonNullable<NonNullable<typeof window.desktop>["system"]>["getLocalModelPreferences"]
    >
  >
>;

export type LocalModelPreferencesSnapshot = {
  readonly loaded: boolean;
  readonly value: LocalModelPreferencesValue | null;
};

const hasLocalPreferences = (): boolean =>
  typeof window !== "undefined" && Boolean(window.desktop?.system?.getLocalModelPreferences);

const isOnStellaPreferences = (
  preferences: LocalModelPreferencesValue | null | undefined,
): boolean =>
  Boolean(preferences) &&
  (preferences!.agentRuntimeEngine ?? "default") === "default" &&
  isStellaModelId(preferences!.modelOverrides?.orchestrator ?? "");

let preferencesSnapshot: LocalModelPreferencesSnapshot = { loaded: false, value: null };
let cachedOnStella: boolean | null = null;
let preferencesGeneration = 0;
let inflightPreferences: Promise<LocalModelPreferencesValue | null> | null = null;
const preferencesListeners = new Set<() => void>();
const onStellaListeners = new Set<() => void>();
let localPrefsListenerAttached = false;

const notifyPreferencesListeners = () => {
  for (const listener of preferencesListeners) listener();
};

const notifyOnStellaListeners = () => {
  for (const listener of onStellaListeners) listener();
};

const handlePreferencesChanged = () => {
  void fetchLocalModelPreferences(true);
};

const ensurePreferencesListener = () => {
  if (localPrefsListenerAttached || typeof window === "undefined") return;
  localPrefsListenerAttached = true;
  // Keep invalidation live for the window lifetime so preference changes across
  // onboarding, chat, and other windows never leave the shared cache stale.
  window.addEventListener(PREFERENCES_CHANGED_EVENT, handlePreferencesChanged);
};

const applyPreferencesSnapshot = (
  loaded: boolean,
  value: LocalModelPreferencesValue | null,
): void => {
  const prevSnapshot = preferencesSnapshot;
  if (prevSnapshot.loaded !== loaded || prevSnapshot.value !== value) {
    preferencesSnapshot = { loaded, value };
    notifyPreferencesListeners();
  }
  const nextOnStella = loaded ? isOnStellaPreferences(value) : null;
  if (cachedOnStella !== nextOnStella) {
    cachedOnStella = nextOnStella;
    notifyOnStellaListeners();
  }
};

export const seedLocalModelPreferences = (
  preferences: LocalModelPreferencesValue | null,
): void => {
  ensurePreferencesListener();
  preferencesGeneration += 1;
  inflightPreferences = null;
  if (preferences === null && hasLocalPreferences()) {
    // Keep unknown/null local results retryable rather than freezing stale null.
    applyPreferencesSnapshot(false, null);
    return;
  }
  applyPreferencesSnapshot(true, preferences);
};

export const getCachedLocalModelPreferences = (): LocalModelPreferencesSnapshot =>
  preferencesSnapshot;

export const fetchLocalModelPreferences = (
  force = false,
): Promise<LocalModelPreferencesValue | null> => {
  ensurePreferencesListener();
  if (!force && preferencesSnapshot.loaded && !inflightPreferences) {
    return Promise.resolve(preferencesSnapshot.value);
  }
  if (!force && inflightPreferences) return inflightPreferences;
  const read = window.desktop?.system?.getLocalModelPreferences;
  if (!read) {
    preferencesGeneration += 1;
    applyPreferencesSnapshot(true, null);
    return Promise.resolve(null);
  }
  const readGeneration = force ? ++preferencesGeneration : preferencesGeneration;
  const request = read()
    .then((preferences) => {
      // Drop stale reads if a newer write or force-refresh superseded this call.
      if (preferencesGeneration !== readGeneration) {
        return preferencesSnapshot.value;
      }
      if (!preferences) {
        // Leave unknown local results retryable instead of locking in null.
        applyPreferencesSnapshot(false, null);
        return null;
      }
      applyPreferencesSnapshot(true, preferences);
      return preferences;
    })
    .catch(() => {
      if (preferencesGeneration === readGeneration && !preferencesSnapshot.loaded) {
        applyPreferencesSnapshot(false, null);
      }
      return preferencesSnapshot.value;
    })
    .finally(() => {
      if (inflightPreferences === request) inflightPreferences = null;
    });
  inflightPreferences = request;
  return request;
};

const subscribePreferences = (listener: () => void) => {
  const wasEmpty = preferencesListeners.size === 0 && onStellaListeners.size === 0;
  preferencesListeners.add(listener);
  ensurePreferencesListener();
  if (wasEmpty && !preferencesSnapshot.loaded) {
    void fetchLocalModelPreferences(false);
  }
  return () => {
    preferencesListeners.delete(listener);
  };
};

const subscribeLocalOnStella = (listener: () => void) => {
  const wasEmpty = preferencesListeners.size === 0 && onStellaListeners.size === 0;
  onStellaListeners.add(listener);
  ensurePreferencesListener();
  if (wasEmpty && !preferencesSnapshot.loaded) {
    void fetchLocalModelPreferences(false);
  }
  return () => {
    onStellaListeners.delete(listener);
  };
};

const getPreferencesSnapshot = () => preferencesSnapshot;
const SERVER_PREFERENCES_SNAPSHOT: LocalModelPreferencesSnapshot = { loaded: false, value: null };
const getServerPreferencesSnapshot = () => SERVER_PREFERENCES_SNAPSHOT;
const getLocalOnStellaSnapshot = () => cachedOnStella;
const getServerOnStellaSnapshot = () => null;

// Prefetch local model preferences once at boot so Onboarding SignInCard and
// ConnectPlanPill render with the active model immediately without an extra IPC commit.
if (hasLocalPreferences()) {
  void fetchLocalModelPreferences(false);
}

/** Shared authoritative local model preferences snapshot across onboarding and chat. */
export function useLocalModelPreferences(enabled = true): LocalModelPreferencesSnapshot {
  const snapshot = useSyncExternalStore(
    enabled ? subscribePreferences : noopSubscribe,
    enabled ? getPreferencesSnapshot : getServerPreferencesSnapshot,
    getServerPreferencesSnapshot,
  );
  useEffect(() => {
    if (!enabled) return;
    if (!preferencesSnapshot.loaded) {
      void fetchLocalModelPreferences(false);
    }
  }, [enabled]);
  return snapshot;
}

/** Whether this computer's assistant runs on Stella's own models (null until known). */
function useLocalOnStella(enabled: boolean): boolean | null {
  const value = useSyncExternalStore(
    enabled ? subscribeLocalOnStella : noopSubscribe,
    enabled ? getLocalOnStellaSnapshot : getServerOnStellaSnapshot,
    getServerOnStellaSnapshot,
  );
  useEffect(() => {
    if (!enabled) return;
    if (!preferencesSnapshot.loaded) {
      void fetchLocalModelPreferences(false);
    }
  }, [enabled]);
  return value;
}

const noopSubscribe = () => () => undefined;

/**
 * The quiet "You're on Starter AI. Have Claude, ChatGPT, or Gemini? Connect for $0 extra"
 * line over the composer while the chat runs on Stella's own AI (paid Stella plans get the
 * plain "Have Claude, ChatGPT, or Gemini? Connect your plan"). Dismissing it is permanent;
 * connecting a plan hides it on its own.
 */
/** Whether the assistant runs on Stella's own AI: this computer's choice, or the account's in a browser. */
export function useOnStellaModel(enabled: boolean): boolean {
  const local = hasLocalPreferences();
  const localOnStella = useLocalOnStella(enabled && local);
  const { isAuthenticated } = useAuthState();
  const engines = useCloudEngines(enabled && !local && isAuthenticated);
  return local ? localOnStella === true : !isAuthenticated || engines?.execution.engine === "stella";
}

export function useConnectPlanPill(conversationId: string | null) {
  const t = useT();
  const [dismissed, setDismissed] = useState(() => Boolean(uiState.getItem(DISMISSED_KEY)));
  const offered = CONNECT_PLAN_OFFER_ENABLED && !dismissed && !isSelfHostedServer();
  const onStella = useOnStellaModel(offered);
  const choicesShown = useConnectChoicesShown(conversationId);
  // Signed out (the trial) or on Free, Stella's AI is the starter one; a paid Stella plan keeps the plain line.
  const { isAuthenticated } = useAuthState();
  const billing = useBackendValue("billing.status", offered && onStella && isAuthenticated ? {} : "skip");
  const starter = !isAuthenticated || (billing != null && !isPaidBillingPlan(billing.plan));

  const dismiss = useCallback(() => {
    uiState.setItem(DISMISSED_KEY, "1");
    setDismissed(true);
  }, []);
  const open = useCallback(() => {
    openConnectPlan({ conversationId, reason: "no-engine" });
  }, [conversationId]);

  if (!offered || !onStella || choicesShown) return null;
  const chatGptOnly = connectPlanChatGptOnly();
  return {
    lead: starter
      ? t(chatGptOnly ? "chat.connectPlan.starterLeadChatGpt" : "chat.connectPlan.starterLead")
      : t(chatGptOnly ? "chat.connectPlan.pillLeadChatGpt" : "chat.connectPlan.pillLead"),
    action: t(starter ? "chat.connectPlan.starterAction" : "chat.connectPlan.pillAction"),
    dismissLabel: t("common.close"),
    open,
    dismiss,
  };
}

export type ConnectPlanPill = NonNullable<ReturnType<typeof useConnectPlanPill>>;
