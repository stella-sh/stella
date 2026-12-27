import { useCallback, useEffect, useSyncExternalStore } from "react";
import type {
  ChatGptProfileSummary,
  ChatGptProfilesState,
} from "@stella/contracts/chatgpt-siwc-types";
import { subscribeBackendAccount } from "@/platform/backend/backend-client";
import { translateNow } from "@/shared/i18n";

type StoreSnapshot = {
  state: ChatGptProfilesState | null;
  signingIn: boolean;
};

let current: StoreSnapshot = { state: null, signingIn: false };
let generation = 0;
let inFlight: Promise<void> | null = null;
let needsTrailingRefresh = false;
let staleOnAttach = true;
let hostUnsubscribe: (() => void) | null = null;
const listeners = new Set<() => void>();

const emit = () => {
  for (const listener of [...listeners]) listener();
};

const update = (patch: Partial<StoreSnapshot>) => {
  current = { ...current, ...patch };
  emit();
};

const reloadShared = async (options?: { force?: boolean }): Promise<void> => {
  const list = window.desktop?.system?.listChatGptProfiles;
  if (!list) return;
  if (inFlight) {
    if (options?.force) needsTrailingRefresh = true;
    await inFlight;
    if (needsTrailingRefresh && !inFlight) {
      return reloadShared({ force: true });
    }
    return;
  }
  const runGen = generation;
  staleOnAttach = false;
  needsTrailingRefresh = false;
  const run = (async () => {
    try {
      const next = await list();
      if (runGen === generation) {
        update({ state: next });
      }
    } catch {}
  })().finally(() => {
    if (inFlight === run) {
      inFlight = null;
      if (needsTrailingRefresh && runGen === generation && (listeners.size > 0 || options?.force)) {
        needsTrailingRefresh = false;
        void reloadShared({ force: true });
      }
    }
  });
  inFlight = run;
  return run;
};

const subscribeStore = (listener: () => void) => {
  const wasEmpty = listeners.size === 0;
  listeners.add(listener);
  if (wasEmpty && typeof window !== "undefined") {
    if (!hostUnsubscribe) {
      hostUnsubscribe =
        window.desktop?.system?.onChatGptProfilesChanged?.(() => {
          void reloadShared({ force: true });
        }) ?? null;
    }
    if (staleOnAttach || current.state === null) {
      void reloadShared({ force: true });
    }
  }
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) {
      staleOnAttach = true;
      if (hostUnsubscribe) {
        hostUnsubscribe();
        hostUnsubscribe = null;
      }
    }
  };
};

subscribeBackendAccount(() => {
  generation += 1;
  needsTrailingRefresh = false;
  inFlight = null;
  staleOnAttach = true;
  current = { state: null, signingIn: false };
  emit();
  if (listeners.size > 0) void reloadShared({ force: true });
});

export function useChatGptProfiles() {
  const available =
    typeof window !== "undefined" && Boolean(window.desktop?.system?.listChatGptProfiles);
  const snap = useSyncExternalStore(subscribeStore, () => current, () => current);

  const reload = useCallback(async () => {
    await reloadShared({ force: true });
  }, []);

  useEffect(() => {
    if (available && (snap.state === null || staleOnAttach)) {
      void reloadShared({ force: true });
    }
  }, [available, snap.state]);

  const signIn = useCallback(
    async (options?: {
      profileId?: string;
      sharedClientId?: string;
      enablePlanUsage?: boolean;
    }): Promise<ChatGptProfileSummary | null> => {
      const run = window.desktop?.system?.signInChatGpt;
      if (!run) throw new Error(translateNow("chatgptLogin.needsDesktop"));
      const signInGen = generation;
      update({ signingIn: true });
      try {
        return await run(options);
      } catch (error) {
        const message = error instanceof Error ? error.message : "";
        if (/cancel/iu.test(message)) return null;
        throw error;
      } finally {
        if (signInGen === generation) {
          update({ signingIn: false });
          void reloadShared({ force: true });
        }
      }
    },
    [],
  );

  const cancelSignIn = useCallback(() => {
    void window.desktop?.system?.cancelChatGptSignIn?.().catch(() => undefined);
  }, []);

  const act = useCallback(
    async <T,>(action: () => Promise<T> | undefined): Promise<T | undefined> => {
      const actionGen = generation;
      try {
        return await action();
      } finally {
        if (actionGen === generation) {
          void reloadShared({ force: true });
        }
      }
    },
    [],
  );

  const profiles = snap.state?.profiles ?? [];
  const active = profiles.find((profile) => profile.active);
  const usable = active?.status === "signed_in" && active.planUsage;

  return {
    available,
    loaded: snap.state !== null && active?.status !== "checking",
    listed: snap.state !== null,
    profiles,
    usable,
    signingIn: snap.signingIn,
    signIn,
    cancelSignIn,
    setActive: (profileId: string) =>
      act(() => window.desktop?.system?.setActiveChatGptProfile?.(profileId)),
    signOut: (profileId: string) =>
      act(() => window.desktop?.system?.signOutChatGptProfile?.(profileId)),
    remove: (profileId: string) =>
      act(() => window.desktop?.system?.removeChatGptProfile?.(profileId)),
    reload,
  };
}

