import { useEffect, useRef, useState } from "react";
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