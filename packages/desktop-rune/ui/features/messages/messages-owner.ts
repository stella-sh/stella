import { getAuthSessionSnapshot, subscribeAuthSession } from "@/global/auth/services/auth-session";
import { LOCAL_OWNER, readBackendAccountOwner, subscribeBackendAccount } from "@/platform/backend/backend-client";

/** The auth bridge may seed a stale session while checking credentials. An owner label is not confirmation. */
export function messagesOwner(): string | null {
  const { status, data, isPending } = getAuthSessionSnapshot();
  const owner = readBackendAccountOwner();
  const user = (data as { user?: { id?: string; isAnonymous?: boolean } } | null)?.user;
  return status === "authenticated" && !isPending && owner && owner !== LOCAL_OWNER && !user?.isAnonymous && user?.id === owner ? owner : null;
}

export function subscribeMessagesOwner(listener: () => void): () => void {
  const stopAuth = subscribeAuthSession(listener);
  const stopBackend = subscribeBackendAccount(listener);
  return () => { stopAuth(); stopBackend(); };
}

/** Unknown at startup or during revalidation is not a sign-out. Hide persisted data until confirmed. */
export function messagesSignedOut(): boolean {
  const { status, data } = getAuthSessionSnapshot();
  return status === "signed_out" || status === "reauth_required" || (status === "authenticated" && !!(data as { user?: { isAnonymous?: boolean } } | null)?.user?.isAnonymous);
}
