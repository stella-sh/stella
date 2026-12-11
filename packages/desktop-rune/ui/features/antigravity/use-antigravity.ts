import { useCallback, useEffect, useSyncExternalStore } from "react";
import type { AntigravitySignInProgress, AntigravityStatus } from "@stella/contracts/antigravity";
import { subscribeBackendAccount } from "@/platform/backend/backend-client";
import { createResourceStore, useResourceStore } from "@/shared/lib/resource-cache";

const KEY = "default" as const;

const statusStore = createResourceStore<typeof KEY, AntigravityStatus | null>({
  fetcher: async () => (await window.desktop?.system?.antigravityStatus?.()) ?? null,
  staleMs: 30_000,
});

export type AntigravitySignIn =
  | { state: "idle" }
  | { state: "running"; progress: AntigravitySignInProgress; submitting: boolean }
  | { state: "failed"; message: string };

const STATUS_RETRY_MS = 2_000;

const IDLE: AntigravitySignIn = { state: "idle" };
// @reloadable a sign-in under way in the host; a reload only loses this view of it
let current: AntigravitySignIn = IDLE;
let signInGeneration = 0;
let focusSubscribers = 0;
let focusRefreshInFlight: Promise<unknown> | null = null;
const listeners = new Set<() => void>();
const set = (next: AntigravitySignIn) => {
  current = next;
  for (const listener of [...listeners]) listener();
};
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};

// Deduplicate forced focus reads across all mounted hooks so quick external sign-outs are never missed.
const forceRefreshStatus = (): Promise<unknown> => {
  if (focusRefreshInFlight) return focusRefreshInFlight;
  const run = statusStore
    .ensure(KEY, { force: true })
    .catch(() => undefined)
    .finally(() => {
      if (focusRefreshInFlight === run) focusRefreshInFlight = null;
    });
  focusRefreshInFlight = run;
  return run;
};

const onWindowFocus = () => {
  void forceRefreshStatus();
};

subscribeBackendAccount(() => {
  signInGeneration += 1;
  focusRefreshInFlight = null;
  statusStore.invalidate(KEY);
  if (current.state !== "idle") set(IDLE);
});

const messageOf = (error: unknown): string =>
  (error instanceof Error ? error.message : "").replace(/^Error invoking remote method '[^']*': (?:Error: )?/u, "");

export function useAntigravity() {
  const { data: status, error, refresh } = useResourceStore(statusStore, KEY);
  const signIn = useSyncExternalStore(subscribe, () => current, () => current);
  const available = Boolean(window.desktop?.system?.signInAntigravity);

  useEffect(() => {
    if (!error) return;
    const timer = window.setTimeout(() => void refresh(), STATUS_RETRY_MS);
    return () => window.clearTimeout(timer);
  }, [error, refresh]);

  useEffect(() => {
    if (!available) return;
    const wasIdle = focusSubscribers === 0;
    focusSubscribers += 1;
    if (wasIdle) {
      window.addEventListener("focus", onWindowFocus);
      void forceRefreshStatus();
    }
    return () => {
      focusSubscribers = Math.max(0, focusSubscribers - 1);
      if (focusSubscribers === 0) {
        window.removeEventListener("focus", onWindowFocus);
      }
    };
  }, [available]);

  const start = useCallback(async (): Promise<boolean> => {
    const system = window.desktop?.system;
    if (!system?.signInAntigravity) return false;
    const runGen = signInGeneration;
    set({ state: "running", progress: { phase: "preparing" }, submitting: false });
    const stop = system.onAntigravitySignInProgress((progress) => {
      if (runGen === signInGeneration) {
        set({ state: "running", progress, submitting: false });
      }
    });
    try {
      const next = await system.signInAntigravity();
      if (runGen === signInGeneration) {
        statusStore.set(KEY, next);
        set(IDLE);
      }
      return true;
    } catch (error) {
      if (runGen === signInGeneration) {
        const message = messageOf(error);
        set(/cancel/iu.test(message) ? IDLE : { state: "failed", message });
      }
      return false;
    } finally {
      stop();
    }
  }, []);

  const submit = useCallback(async (code: string): Promise<void> => {
    if (current.state !== "running" || current.progress.phase !== "code" || !code.trim()) return;
    const runGen = signInGeneration;
    const { progress } = current;
    set({ state: "running", progress, submitting: true });
    try {
      await window.desktop?.system?.answerAntigravitySignIn(progress.loginId, code);
    } catch (error) {
      if (runGen === signInGeneration) {
        set({ state: "running", progress, submitting: false });
      }
      throw new Error(messageOf(error));
    }
  }, []);

  const cancel = useCallback(() => {
    set(IDLE);
    void window.desktop?.system?.cancelAntigravitySignIn();
  }, []);

  const signOut = useCallback(async () => {
    const runGen = signInGeneration;
    const next = await window.desktop?.system?.signOutAntigravity();
    if (next && runGen === signInGeneration) statusStore.set(KEY, next);
  }, []);

  return { available, status: status ?? null, signIn, start, submit, cancel, signOut };
}

export type Antigravity = ReturnType<typeof useAntigravity>;
