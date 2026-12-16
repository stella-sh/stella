import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { backendClient, readBackendAccountEpoch, readBackendAccountSubject, subscribeBackendAccount } from "@/platform/backend/backend-client";

/** A capability unique to this mounted document and account. Absence from the
 * shared list isn't ownership; require one positive match in the live index. */
export function useViewMediaOwner(filePath?: string) {
  const epoch = useSyncExternalStore(subscribeBackendAccount, readBackendAccountEpoch);
  const scope = useMemo(() => ({ filePath, epoch }), [filePath, epoch]);
  const [grant, setGrant] = useState<typeof scope>();
  useEffect(() => {
    if (!filePath || !readBackendAccountSubject()) return;
    let closed = false;
    const stop = backendClient.watch("viewIndex.list", {}, (views) => {
      if (closed) return;
      const matches = views?.filter((view) => view.filePath === filePath);
      const own = matches?.length === 1 && !!matches[0]?.conversationId && matches[0].conversationId !== "shared";
      setGrant(own ? scope : undefined);
    }, () => { if (!closed) setGrant(undefined); });
    return () => { closed = true; stop(); };
  }, [filePath, scope]);
  return grant === scope ? grant : undefined;
}
