import { useEffect, useMemo } from "react";
import { backendClient, readBackendAccountEpoch, readBackendAccountSubject, subscribeBackendAccount } from "@/platform/backend/backend-client";

/** A saved share is still someone else's code. Only positive membership in the current
 * account's live index grants media access. Wait for that first answer on a cold open. */
export function useOwnMediaGrant(filePath: string | null) {
  const grant = useMemo(() => {
    const epoch = readBackendAccountEpoch();
    let own = false;
    let settled = false;
    const waiters = new Set<() => void>();
    const revoke = new Set<() => void>();
    const allowed = () => own && epoch === readBackendAccountEpoch() && !!readBackendAccountSubject();
    const answer = (next: boolean) => {
      const lost = own && !next;
      own = next;
      settled = true;
      for (const resolve of waiters) resolve();
      waiters.clear();
      if (lost) for (const reset of revoke) reset();
    };
    return {
      allowed,
      async wait() {
        if (!settled) await new Promise<void>((resolve) => waiters.add(resolve));
        return allowed();
      },
      onRevoke(reset: () => void) {
        revoke.add(reset);
        return () => { revoke.delete(reset); };
      },
      follow() {
        if (!filePath || !readBackendAccountSubject()) return answer(false);
        let closed = false;
        const stopAccount = subscribeBackendAccount(() => { closed = true; answer(false); });
        const stop = backendClient.watch("viewIndex.list", {}, (views) => {
          const matches = views?.filter((view) => view.filePath === filePath);
          answer(!closed && matches?.length === 1 && !!matches[0]?.conversationId && matches[0].conversationId !== "shared");
        }, () => answer(false));
        return () => {
          closed = true;
          answer(false);
          stopAccount();
          stop();
        };
      },
    };
  }, [filePath]);
  useEffect(grant.follow, [grant]);
  return grant;
}