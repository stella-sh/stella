import { useChatStoreIfAny } from "@/context/chat-store-context";
import { useAuthState } from "@/global/auth/BackendAuthProvider";
import { platformCapabilities } from "@/platform/capabilities";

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
