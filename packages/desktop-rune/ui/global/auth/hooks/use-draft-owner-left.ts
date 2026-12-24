import { useEffect, useRef } from "react";
import { isAccountScope } from "@/features/cloud/cloud-conversation-cache";
import { resolveAuthSessionCacheScope, type AuthSessionScopeData } from "@/global/auth/lib/auth-session-scope";
import { getAuthSessionSnapshot, subscribeAuthSession } from "@/global/auth/services/auth-session";

/**
 * Tells when what is being written no longer belongs to who is here: the main message box's rule (use-full-shell-chat).
 * It stays with its account, and what was begun while signed out goes along at sign-in.
 */
export function useDraftOwnerLeft(onLeft: (left: string) => void): void {
  const onLeftRef = useRef(onLeft);
  onLeftRef.current = onLeft;
  const ownerRef = useRef<string | null>(null);
  useEffect(() => {
    const follow = () => {
      const session = getAuthSessionSnapshot();
      if (session.isPending) return;
      const owner = resolveAuthSessionCacheScope(session.data as AuthSessionScopeData);
      const before = ownerRef.current;
      ownerRef.current = owner;
      if (before === null || before === owner || (isAccountScope(owner) && !isAccountScope(before))) return;
      onLeftRef.current(before);
    };
    follow();
    return subscribeAuthSession(follow);
  }, []);
}