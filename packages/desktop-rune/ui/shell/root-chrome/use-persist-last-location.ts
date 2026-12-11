import { useEffect } from "react";
import { writePersistedLastLocation } from "@/shared/lib/last-location";
import type { RouteStore } from "../../app/route-store";

export function usePersistLastLocation(router: RouteStore): void {
  useEffect(
    () => router.onResolved(({ toLocation }) => writePersistedLastLocation(toLocation.pathname === "/chat" ? "/chat" : toLocation.href)),
    [router],
  );
}
