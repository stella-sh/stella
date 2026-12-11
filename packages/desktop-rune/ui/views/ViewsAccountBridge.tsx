import { useEffect } from "react";
import { useAuthSessionState } from "@/global/auth/hooks/use-auth-session-state";
import { backendClient } from "@/platform/backend/backend-client";
import { useLocalOwnerMode } from "@/platform/backend/use-backend-view";
import { routeViewOwners } from "@stella/views/owner-route";
import { setViewDriveClient } from "./view-drive";
import { STELLA_VIEW_TRANSCRIBE_EVENT, type StellaViewTranscribeDetail } from "@/shared/lib/stella-view-transcribe";
import { viewTranscript } from "./view-transcribe";
import { createRemoteHelpers } from "./remote-helper";

const LOCAL_OWNER_SCOPE = "local-owner";

const remoteHelpers = createRemoteHelpers();

const viewsBackend = routeViewOwners(backendClient, (conversationId) => globalThis.stella.host?.p2p?.conversations.owner(conversationId) ?? null);

export function ViewsAccountBridge() {
  const { hasSession, isLoading, cacheScope } = useAuthSessionState();
  const local = useLocalOwnerMode();
  useEffect(() => {
    if (isLoading) return;
    const owned = hasSession || local;
    globalThis.stella.views?.connectBackend?.(owned ? viewsBackend : null, hasSession ? cacheScope : local ? LOCAL_OWNER_SCOPE : null);
    setViewDriveClient(owned ? backendClient : null);
    // Apps whose helpers run on another computer (the account's, or one paired over the direct link) reach them there.
    globalThis.stella.views?.connectRemoteHelpers?.(remoteHelpers);
  }, [hasSession, isLoading, cacheScope, local]);
  useEffect(() => {
    const onTranscribe = (event: Event) => {
      const detail = (event as CustomEvent<StellaViewTranscribeDetail>).detail;
      if (!detail || detail.taken) return;
      detail.taken = true;
      viewTranscript(detail.wav).then(detail.resolve, (error: unknown) => detail.reject(error instanceof Error ? error : new Error(String(error))));
    };
    window.addEventListener(STELLA_VIEW_TRANSCRIBE_EVENT, onTranscribe);
    return () => window.removeEventListener(STELLA_VIEW_TRANSCRIBE_EVENT, onTranscribe);
  }, []);
  return null;
}
