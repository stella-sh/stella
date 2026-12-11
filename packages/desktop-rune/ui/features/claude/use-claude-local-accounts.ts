import { useCallback, useEffect, useSyncExternalStore } from "react";
import type { ClaudeLocalAccountsState } from "@stella/contracts/claude-local-accounts";
import { subscribeBackendAccount } from "@/platform/backend/backend-client";

let snapshot: ClaudeLocalAccountsState | null = null;
let generation = 0;
let inFlight: Promise<void> | null = null;
let needsTrailingRefresh = false;
let staleOnAttach = true;
let hostUnsubscribe: (() => void) | null = null;
const listeners = new Set<() => void>();

const emit = () => {
  for (const listener of [...listeners]) listener();
};

const reloadShared = async (options?: { force?: boolean }): Promise<void> => {
  const list = window.desktop?.system?.listClaudeLocalAccounts;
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
        snapshot = next;
        emit();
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
        window.desktop?.system?.onClaudeLocalAccountsChanged?.(() => {
          void reloadShared({ force: true });
        }) ?? null;
    }
    if (staleOnAttach || snapshot === null) {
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
  snapshot = null;
  emit();
  if (listeners.size > 0) void reloadShared({ force: true });
});

export function useClaudeLocalAccounts() {
  const available =
    typeof window !== "undefined" &&
    Boolean(window.desktop?.system?.listClaudeLocalAccounts);
  const state = useSyncExternalStore(subscribeStore, () => snapshot, () => null);

  const reload = useCallback(async () => {
    await reloadShared({ force: true });
  }, []);

  useEffect(() => {
    if (available && (snapshot === null || staleOnAttach)) {
      void reloadShared({ force: true });
    }
  }, [available]);

  const configs = state?.configs ?? [];
  return {
    available,
    loaded: state !== null,
    cliInstalled: state?.cliInstalled ?? false,
    configs,
    activeConfigId: state?.activeConfigId ?? null,
    activeReason: state?.activeReason,
    attention: state?.attention,
    chosenEmail: state?.chosenEmail,
    signedIn: configs.some((config) => config.loggedIn),
    defaultSignedOut: configs.some((config) => config.isDefault && !config.loggedIn),
    signOut: async (configId: string) => {
      const signOutGen = generation;
      try {
        await window.desktop?.system?.signOutClaudeLocalConfig?.(configId);
      } finally {
        if (signOutGen === generation) {
          void reloadShared({ force: true });
        }
      }
    },
    reload,
  };
}

