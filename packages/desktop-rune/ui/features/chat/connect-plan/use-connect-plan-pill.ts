import { useCallback, useEffect, useReducer, useSyncExternalStore } from "react";
import { CONNECT_PLAN_OFFER_ENABLED } from "@stella/contracts/connect-plan-offer";
import { useAuthState } from "@/global/auth/BackendAuthProvider";
import { useCloudEngines } from "@/features/cloud/cloud-engines-api";
import { isStellaModelId } from "@/global/settings/lib/engine-model-routing";
import { isSelfHostedServer } from "@/platform/backend/server-discovery";
import { uiState } from "@/platform/ui-state";
import { useAccountPrompt, writeAccountPromptAnswer } from "@/platform/account-prompts/account-prompts";
import { useT } from "@/shared/i18n";
import { useConnectChoicesShown } from "./choices-shown";
import { connectPlanChatGptOnly, openConnectPlan } from "./connect-plan";
import { useAwaitingFirstAnswer } from "@/features/welcome/first-run";
import { useNeedsOwnAi } from "@/features/own-ai/own-ai-state";
import { openConnectAi } from "@/features/own-ai/connect-ai";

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
      if (preferencesGeneration !== readGeneration) {
        return preferencesSnapshot.value;
      }
      if (!preferences) {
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

if (hasLocalPreferences()) {
  void fetchLocalModelPreferences(false);
}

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

export function useOnStellaModel(enabled: boolean): boolean {
  const local = hasLocalPreferences();
  const localOnStella = useLocalOnStella(enabled && local);
  const { isAuthenticated } = useAuthState();
  const engines = useCloudEngines(enabled && !local && isAuthenticated);
  return local ? localOnStella === true : !isAuthenticated || engines?.execution.engine === "stella";
}

export function useConnectPlanPill(conversationId: string | null) {
  const t = useT();
  const [, reread] = useReducer((n: number) => n + 1, 0);
  const prompt = useAccountPrompt("connect-plan-pill");
  const { owner, record } = prompt;
  const { isAuthenticated } = useAuthState();
  // Signed out, the dismissal is this computer's (the unscoped key, also where answers before account-wide ones were
  // kept); signed in, it's the account's, mirrored here per account.
  const unowned = Boolean(uiState.getItem(DISMISSED_KEY));
  const dismissedHere = owner ? unowned || Boolean(uiState.getItem(`${DISMISSED_KEY}:${owner}`)) : unowned;
  const dismissed = dismissedHere || record != null || (isAuthenticated && record === undefined);
  const answerOnAccount = prompt.answer;

  // An unowned dismissal goes to the first account that reads its answers here, once, and then belongs to that account.
  useEffect(() => {
    if (!owner || record === undefined || !uiState.getItem(DISMISSED_KEY)) return;
    uiState.setItem(`${DISMISSED_KEY}:${owner}`, "1");
    uiState.removeItem(DISMISSED_KEY);
    if (record === null) void writeAccountPromptAnswer("connect-plan-pill", "dismissed", { ifUnanswered: true, owner }).catch(() => undefined);
    reread();
  }, [owner, record]);
  const awaitingFirstAnswer = useAwaitingFirstAnswer();
  const offered = CONNECT_PLAN_OFFER_ENABLED && !dismissed && !awaitingFirstAnswer && !isSelfHostedServer();
  const onStella = useOnStellaModel(offered);
  const choicesShown = useConnectChoicesShown(conversationId);
  const needsOwnAi = useNeedsOwnAi();

  const dismiss = useCallback(() => {
    uiState.setItem(owner ? `${DISMISSED_KEY}:${owner}` : DISMISSED_KEY, "1");
    reread();
    if (owner) void answerOnAccount("dismissed").catch(() => undefined);
  }, [owner, answerOnAccount]);
  const open = useCallback(() => {
    openConnectPlan({ conversationId, reason: "no-engine" });
  }, [conversationId]);

  // Nothing connected and no Stella model to run on: a standing line, not dismissable, until an AI is connected.
  if (needsOwnAi && !isSelfHostedServer()) {
    return {
      lead: t("chat.ownAi.pillLead"),
      action: t("chat.ownAi.connect"),
      dismissLabel: t("common.close"),
      open: () => openConnectAi({ conversationId, entry: "settings" }),
      dismiss: null,
    };
  }
  if (!offered || !onStella || choicesShown) return null;
  const chatGptOnly = connectPlanChatGptOnly();
  return {
    lead: t(chatGptOnly ? "chat.connectPlan.pillLeadChatGpt" : "chat.connectPlan.pillLead"),
    action: t("chat.connectPlan.pillAction"),
    dismissLabel: t("common.close"),
    open,
    dismiss: dismiss as (() => void) | null,
  };
}

export type ConnectPlanPill = NonNullable<ReturnType<typeof useConnectPlanPill>>;
