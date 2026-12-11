import { useChatStoreIfAny } from "@/context/chat-store-context";
import { useAuthState } from "@/global/auth/BackendAuthProvider";
import { platformCapabilities } from "@/platform/capabilities";

/**
 * The web chat with no account (stella.sh/chat signed out): every message there waits for a
 * sign-in, unlike the desktop, where signed-out chats run on the trial. False while the session
 * is still being read, so a signed-in visitor never sees the signed-out line flash by.
 */
export function useSignedOutWebsite(): boolean {
  const store = useChatStoreIfAny();
  const { isLoading, isAuthenticated } = useAuthState();
  return (
    platformCapabilities.website &&
    !isLoading &&
    !isAuthenticated &&
    store !== null &&
    !store.cloudFeaturesEnabled &&
    !store.cloudChatPaused
  );
}
