import { useCallback, useEffect, useRef, useState } from "react";
import { backendOrigin, getJson, putJson } from "./http";

const PATH = "/api/user-asks/notifications";

export type AskNotificationsView = {
  /** Null until the account's setting has been read; a change waits for it. */
  enabled: boolean | null;
  update: (next: boolean) => void;
};

const enabledOf = (payload: unknown): boolean | null => {
  const value = (payload as { enabled?: unknown } | null)?.enabled;
  return typeof value === "boolean" ? value : null;
};

/** Whether questions from Stella may notify outside the chat, kept on the account. */
export function useAskNotifications(signedIn: boolean, ownerKey?: string | null): AskNotificationsView {
  const [enabled, setEnabled] = useState<boolean | null>(null);
  const current = useRef<boolean | null>(null);
  current.current = enabled;

  useEffect(() => {
    setEnabled(null);
    if (!signedIn) return;
    let cancelled = false;
    void getJson(PATH, { origin: backendOrigin() })
      .then((payload) => {
        if (!cancelled) setEnabled(enabledOf(payload));
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [signedIn, ownerKey]);

  const update = useCallback((next: boolean) => {
    const previous = current.current;
    if (previous === null) return;
    setEnabled(next);
    void putJson(PATH, { enabled: next }, { origin: backendOrigin() })
      .then((payload) => setEnabled(enabledOf(payload) ?? next))
      .catch(() => setEnabled(previous));
  }, []);

  return { enabled, update };
}
