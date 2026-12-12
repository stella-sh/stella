import { useEffect, useMemo } from "react";
import { backendClient, readBackendAccountEpoch, readBackendAccountSubject } from "@/platform/backend/backend-client";

/** Sharing (including a share saved to Apps) never grants access to the recipient's Drive.
 * Require positive membership in the current account's live index, not a cached Apps list or
 * the absence of a shared entry. Unknown, removed, disconnected or signed out means no grant. */
export function useOwnAudioGrant(filePath: string | null): () => boolean {
  const grant = useMemo(() => {
    const epoch = readBackendAccountEpoch();
    let own = false;
    return {
      allowed: () => own && epoch === readBackendAccountEpoch() && !!readBackendAccountSubject(),
      follow() {
        if (!filePath || !readBackendAccountSubject()) return;
        let closed = false;
        const stop = backendClient.watch("viewIndex.list", {}, (views) => {
          const matches = views?.filter((view) => view.filePath === filePath);
          own = !closed && matches?.length === 1 && !!matches[0]?.conversationId && matches[0].conversationId !== "shared";
        }, () => { own = false; });
        return () => {
          closed = true;
          own = false;
          stop();
        };
      },
    };
  }, [filePath]);
  useEffect(grant.follow, [grant]);
  return grant.allowed;
}