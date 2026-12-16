import { useMemo, useSyncExternalStore } from "react";
import { readBackendAccountEpoch, subscribeBackendAccount } from "@/platform/backend/backend-client";
import { ownViewDrive, useIndexedOwner } from "./view-drive-access";

/** A capability unique to this mounted document and account. No grant for
 * unindexed, taken, history, shared, private-review or inline surfaces. */
export function useViewMediaOwner(filePath?: string) {
  const epoch = useSyncExternalStore(subscribeBackendAccount, readBackendAccountEpoch);
  const owned = useIndexedOwner(ownViewDrive(filePath ?? ""));
  return useMemo(() => filePath && owned ? { filePath, epoch } : undefined, [filePath, owned, epoch]);
}
