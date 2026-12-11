import { useEffect, useState } from "react";
import { isPaidBillingPlan } from "@stella/contracts/billing-plans";
import {
  isRealtimeVoiceEnabled,
  type RealtimeVoicePreferences,
  type RealtimeVoiceProvider,
} from "@stella/contracts/local-preferences";
import { useAuthState } from "@/global/auth/BackendAuthProvider";
import { platformCapabilities } from "@/platform/capabilities";
import { useBackendValue } from "@/platform/backend/use-backend-view";

const PREFERENCES_CHANGED_EVENT = "stella:local-model-preferences-changed";

let cachedEnabled = false;
let cachedProvider: RealtimeVoiceProvider = "stella";
let loaded = false;
let inFlight: Promise<boolean> | null = null;

const listeners = new Set<(enabled: boolean) => void>();

const publish = (enabled: boolean, provider: RealtimeVoiceProvider = cachedProvider) => {
  const changed = cachedEnabled !== enabled || cachedProvider !== provider || !loaded;
  cachedEnabled = enabled;
  cachedProvider = provider;
  loaded = true;
  if (!changed) return;
  for (const listener of listeners) listener(enabled);
};

const readFromDisk = (): Promise<boolean> => {
  if (inFlight) return inFlight;
  const request = Promise.resolve(
    window.desktop?.system?.getLocalModelPreferences?.(),
  )
    .then((preferences) => {
      const enabled = isRealtimeVoiceEnabled(preferences?.realtimeVoice);
      publish(enabled, preferences?.realtimeVoice?.provider ?? "stella");
      return enabled;
    })
    .catch(() => {
      publish(false);
      return false;
    })
    .finally(() => {
      inFlight = null;
    });
  inFlight = request;
  return request;
};

if (typeof window !== "undefined" && platformCapabilities.realtimeVoice) {
  window.addEventListener(PREFERENCES_CHANGED_EVENT, () => {
    void readFromDisk();
  });
}

export const loadRealtimeVoiceVisible = (): Promise<boolean> =>
  platformCapabilities.realtimeVoice
    ? loaded
      ? Promise.resolve(cachedEnabled)
      : readFromDisk()
    : Promise.resolve(false);

export const realtimeVoiceVisible = (): boolean =>
  platformCapabilities.realtimeVoice && cachedEnabled;

export const setRealtimeVoiceVisible = async (
  enabled: boolean,
): Promise<void> => {
  const current = await window.desktop?.system?.getLocalModelPreferences?.();
  const next: RealtimeVoicePreferences = {
    ...(current?.realtimeVoice ?? { provider: "stella" }),
    enabled,
  };
  await window.desktop?.system?.setLocalModelPreferences?.({
    realtimeVoice: next,
  });
  publish(enabled);
  window.dispatchEvent(new CustomEvent(PREFERENCES_CHANGED_EVENT));
};

export const useRealtimeVoiceVisible = (): boolean => {
  const [enabled, setEnabled] = useState(() => realtimeVoiceVisible());

  useEffect(() => {
    if (!platformCapabilities.realtimeVoice) return;
    const listener = (next: boolean) => setEnabled(next);
    listeners.add(listener);
    if (loaded) {
      setEnabled(cachedEnabled);
    } else {
      void readFromDisk();
    }
    return () => {
      listeners.delete(listener);
    };
  }, []);

  return platformCapabilities.realtimeVoice && enabled;
};

/**
 * Stella's own live voice is a paid-plan feature: the backend refuses Free.
 * True while the signed-in account is on Plus, Pro or Max (a self-hosted
 * backend without billing reports Max).
 */
export const useStellaLiveVoicePlan = (): boolean => {
  const { isAuthenticated } = useAuthState();
  const billing = useBackendValue(
    "billing.status",
    isAuthenticated && platformCapabilities.realtimeVoice ? {} : "skip",
  );
  return Boolean(billing && isPaidBillingPlan(billing.plan));
};

const useRealtimeVoiceProvider = (): RealtimeVoiceProvider => {
  const [provider, setProvider] = useState(() => cachedProvider);
  useEffect(() => {
    if (!platformCapabilities.realtimeVoice) return;
    const listener = () => setProvider(cachedProvider);
    listeners.add(listener);
    setProvider(cachedProvider);
    return () => {
      listeners.delete(listener);
    };
  }, []);
  return provider;
};

/**
 * Whether to offer a live voice conversation (composer and companion buttons,
 * its shortcut and wake word): voice is turned on, and it runs on the user's
 * own OpenAI or xAI key, or on Stella's voice with a paid plan.
 */
export const useRealtimeVoiceOffered = (): boolean => {
  const visible = useRealtimeVoiceVisible();
  const provider = useRealtimeVoiceProvider();
  const paid = useStellaLiveVoicePlan();
  return visible && (provider !== "stella" || paid);
};
