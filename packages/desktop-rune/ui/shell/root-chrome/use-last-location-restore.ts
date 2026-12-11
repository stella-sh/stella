import { useEffect, useRef } from "react";
import { readPersistedLastLocation } from "@/shared/lib/last-location";
import type { RouteStore } from "../../app/route-store";

/** desktop-ui's `useLastLocationRestore`: once per launch, back to the last route that wasn't the chat. */
export function useLastLocationRestore(router: RouteStore): void {
  const restoredRef = useRef(false);
  useEffect(() => {
    if (restoredRef.current) return;
    restoredRef.current = true;

    const target = readPersistedLastLocation();
    if (!target || target === "/chat" || target === "/") return;

    const queryIndex = target.indexOf("?");
    const pathname = queryIndex === -1 ? target : target.slice(0, queryIndex);
    if (!Object.prototype.hasOwnProperty.call(router.routesByPath, pathname)) return;

    const search = queryIndex === -1 ? "" : target.slice(queryIndex + 1);
    void router.navigate({ to: pathname, search: Object.fromEntries(new URLSearchParams(search)) });
  }, [router]);
}
