import { useCallback, useEffect, useRef, useState, type SetStateAction } from "react";
import { useAuthSessionState } from "@/global/auth/hooks/use-auth-session-state";
import { useBackendView } from "@/platform/backend/use-backend-view";

export function useCloudScheduleRevision(enabled: boolean): number {
  const { hasConnectedAccount } = useAuthSessionState();
  const view = useBackendView("schedules.list", enabled && hasConnectedAccount ? {} : "skip");
  const [revision, setRevision] = useState(0);
  const seen = useRef<unknown>(undefined);
  const value = view.status === "ready" ? view.value : undefined;
  useEffect(() => {
    if (value === undefined) return;
    if (seen.current !== undefined && seen.current !== value) setRevision((current) => current + 1);
    seen.current = value;
  }, [value]);
  return revision;
}

/** Hide the previous account's rows on the switch itself, not once a fresh list arrives. */
export function useScheduleRows<T>(empty: T) {
  const { identityRevision } = useAuthSessionState();
  const [snapshot, setSnapshot] = useState({ identityRevision, rows: empty });
  const setRows = useCallback((next: SetStateAction<T>) => {
    setSnapshot((before) => {
      const previous = before.identityRevision === identityRevision ? before.rows : empty;
      const rows = typeof next === "function" ? (next as (value: T) => T)(previous) : next;
      return before.identityRevision === identityRevision && before.rows === rows ? before : { identityRevision, rows };
    });
  }, [empty, identityRevision]);
  return [snapshot.identityRevision === identityRevision ? snapshot.rows : empty, setRows] as const;
}
