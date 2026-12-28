import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { readBackendAccountEpoch } from "@/platform/backend/backend-client";
import { showToast } from "@/kit";
import { isMobileRuneHost } from "@/platform/capabilities";

// A live snapshot can replace a card or the entire chat during a send. Keep the
// reservation outside React, but never put field values in a store or on disk.
let pending: ReadonlySet<string> = new Set();
const listeners = new Set<() => void>();
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
};
const snapshot = () => pending;
export const usePhoneDeliveries = () => useSyncExternalStore(subscribe, snapshot, snapshot);

function publish(next: Set<string>) {
  pending = next;
  for (const notify of listeners) notify();
}

/** Reserve before the first await. Let the native fields leave the scene and
 * the chat commit before any device work (including saved-login lookup). */
export async function deliverPhoneCard<T>(id: string, work: (current: () => boolean) => Promise<T>, failed: T): Promise<T> {
  if (!isMobileRuneHost()) return work(() => true);
  if (pending.has(id)) return failed;
  const epoch = readBackendAccountEpoch();
  const current = () => epoch === readBackendAccountEpoch();
  publish(new Set(pending).add(id));
  try {
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    if (!current()) return failed;
    const result = await work(current);
    return current() ? result : failed;
  } catch {
    return failed;
  } finally {
    const next = new Set(pending);
    next.delete(id);
    publish(next);
  }
}

// If the user left the chat while delivery was pending, there is no longer
// a mounted error banner. Notify them without reviving a closed request.
export function useCardError() {
  const [error, setError] = useState<string | null>(null);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  const epoch = readBackendAccountEpoch();
  const report = useCallback((message: string | null) => {
    if (epoch !== readBackendAccountEpoch()) return;
    if (mounted.current) setError(message);
    else if (message && isMobileRuneHost()) showToast({ title: message, variant: "error" });
  }, [epoch]);
  return [error, report] as const;
}
