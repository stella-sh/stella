"use client";

import { useEffect, useState, useSyncExternalStore } from "react";

export const SESSION_TOKEN_KEY = "better-auth_session_token";
export const SESSION_TOKEN_EVENT = "stella:session-token-change";

export type DesktopBridgeUser = {
  id?: string;
  email?: string;
  name?: string;
  isAnonymous?: boolean | null;
};

type DesktopStoreBridge = {
  getAuthToken?: () => Promise<string | null>;
};

export type SessionChangeSource = "write" | "rotation" | "storage";

export type SessionChangeEvent = {
  generation: number;
  identityGeneration: number;
  token: string;
  source: SessionChangeSource;
  identityChanged: boolean;
};

type SessionChangeListener = (event: SessionChangeEvent) => void;

let currentSessionToken: string | undefined;
let sessionGeneration = 0;
let identityGeneration = 0;
let storageListenerInstalled = false;
const sessionChangeListeners = new Set<SessionChangeListener>();

const readStorageToken = (): string => {
  if (typeof window === "undefined") return "";
  try {
    return window.localStorage.getItem(SESSION_TOKEN_KEY)?.trim() ?? "";
  } catch {
    return "";
  }
};

const notifySessionChange = (event: SessionChangeEvent): void => {
  for (const listener of sessionChangeListeners) {
    try {
      listener(event);
    } catch {
      // Keep notifying remaining listeners.
    }
  }
  if (typeof window !== "undefined") {
    window.dispatchEvent(new Event(SESSION_TOKEN_EVENT));
  }
};

const applySessionToken = (
  token: string | null,
  options: { persist: boolean; source: SessionChangeSource },
): boolean => {
  ensureSessionState();
  const next = token?.trim() ?? "";
  const prev = currentSessionToken ?? "";
  const changed = prev !== next;
  currentSessionToken = next;

  if (options.persist && typeof window !== "undefined") {
    try {
      if (next) window.localStorage.setItem(SESSION_TOKEN_KEY, next);
      else window.localStorage.removeItem(SESSION_TOKEN_KEY);
    } catch {
      // Keep the in-memory bearer when localStorage writes fail (private mode / quota).
    }
  }

  if (!changed) return false;

  sessionGeneration += 1;
  // A server-issued rotation on an already-authenticated request refreshes the same session;
  // any sign-in, sign-out, explicit token write, or cross-tab storage change switches identity.
  const identityChanged =
    options.source !== "rotation" || prev === "" || next === "";
  if (identityChanged) {
    identityGeneration += 1;
  }

  notifySessionChange({
    generation: sessionGeneration,
    identityGeneration,
    token: next,
    source: options.source,
    identityChanged,
  });
  return true;
};

const ensureSessionState = (): void => {
  if (typeof window === "undefined") return;
  if (!storageListenerInstalled) {
    storageListenerInstalled = true;
    window.addEventListener("storage", (event) => {
      if (event.key !== null && event.key !== SESSION_TOKEN_KEY) return;
      const next =
        event.key === null
          ? readStorageToken()
          : (event.newValue?.trim() ?? "");
      applySessionToken(next, { persist: false, source: "storage" });
    });
  }
  if (currentSessionToken === undefined) {
    currentSessionToken = readStorageToken();
  }
};

export const readSessionToken = (): string => {
  ensureSessionState();
  return currentSessionToken ?? "";
};

export const writeSessionToken = (
  token: string | null,
  options?: { source?: "write" | "rotation" },
): void => {
  applySessionToken(token, {
    persist: true,
    source: options?.source ?? "write",
  });
};

export const getSessionGeneration = (): number => {
  ensureSessionState();
  return sessionGeneration;
};

export const getIdentityGeneration = (): number => {
  ensureSessionState();
  return identityGeneration;
};

export const onSessionChange = (
  listener: SessionChangeListener,
): (() => void) => {
  ensureSessionState();
  sessionChangeListeners.add(listener);
  return () => {
    sessionChangeListeners.delete(listener);
  };
};

export const hasStoredSessionToken = (): boolean => readSessionToken() !== "";

export const hasDesktopBridgeAuth = (): boolean => {
  if (typeof window === "undefined") return false;
  return Boolean(
    (window as Window & { stellaDesktopStore?: DesktopStoreBridge })
      .stellaDesktopStore?.getAuthToken,
  );
};

export const hasStoredAuth = (): boolean =>
  hasStoredSessionToken() || hasDesktopBridgeAuth();

/** Returns -1 when signed out, or the monotonic identity generation (>= 0) when signed in. */
export const getAuthKey = (): number =>
  hasStoredAuth() ? identityGeneration : -1;

export const subscribeStoredAuth = (onStoreChange: () => void): (() => void) => {
  if (typeof window === "undefined") return () => {};
  ensureSessionState();
  window.addEventListener(SESSION_TOKEN_EVENT, onStoreChange);
  return () => {
    window.removeEventListener(SESSION_TOKEN_EVENT, onStoreChange);
  };
};

const readServerStoredAuth = () => false;
const readServerAuthKey = () => -1;

export function useHasStoredAuth(): boolean {
  return useSyncExternalStore(
    subscribeStoredAuth,
    hasStoredAuth,
    readServerStoredAuth,
  );
}

export function useAuthKey(): number {
  return useSyncExternalStore(
    subscribeStoredAuth,
    getAuthKey,
    readServerAuthKey,
  );
}

const decodeJwtPayload = (token: string): Record<string, unknown> | null => {
  const payload = token.split(".")[1];
  if (!payload) return null;
  try {
    return JSON.parse(
      atob(payload.replace(/-/g, "+").replace(/_/g, "/")),
    ) as Record<string, unknown>;
  } catch {
    return null;
  }
};

const userFromToken = (token: string): DesktopBridgeUser | null => {
  const payload = decodeJwtPayload(token);
  if (!payload) return null;
  const id = typeof payload.sub === "string" ? payload.sub : undefined;
  const email = typeof payload.email === "string" ? payload.email : undefined;
  const name = typeof payload.name === "string" ? payload.name : undefined;
  const isAnonymous =
    typeof payload.isAnonymous === "boolean" ? payload.isAnonymous : null;
  if (!id && !email) return null;
  return { id, email, name, isAnonymous };
};

export function useDesktopBridgeAuthUser(): DesktopBridgeUser | null {
  const [user, setUser] = useState<DesktopBridgeUser | null>(null);

  useEffect(() => {
    let cancelled = false;
    const bridge = (
      window as Window & { stellaDesktopStore?: DesktopStoreBridge }
    ).stellaDesktopStore;
    if (!bridge?.getAuthToken) return;

    void bridge
      .getAuthToken()
      .then((token) => (token ? userFromToken(token) : null))
      .then((nextUser) => {
        if (cancelled) return;
        setUser(nextUser);
      })
      .catch(() => {
        if (!cancelled) setUser(null);
      });

    return () => {
      cancelled = true;
    };
  }, []);

  return user;
}
