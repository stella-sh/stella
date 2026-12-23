import { useEffect } from "react";
import { useCloudConversationSession } from "@/global/auth/hooks/use-cloud-conversation-session";
import { accountHintChanged } from "@/global/auth/hooks/use-account-hint";
import {
  isAccountScope,
  lastAccountScope,
  rememberAccountScope,
  wipeAccountsFromThisComputer,
} from "@/features/cloud/paused-account";

export function AccountSwitchGuard() {
  const { accountScope, isCloudConversationReady } = useCloudConversationSession();
  useEffect(() => {
    if (!isCloudConversationReady || !isAccountScope(accountScope)) return;
    const previous = lastAccountScope();
    if (!previous || previous === accountScope) {
      rememberAccountScope(accountScope);
      return;
    }
    // Only the copies that download again: the account that left was told its chat is hidden here until it signs back in.
    void wipeAccountsFromThisComputer(accountScope, { keepUnsent: true }).then(accountHintChanged, (error: unknown) =>
      console.warn("[auth] Couldn't clear the previous account's copy.", error),
    );
  }, [accountScope, isCloudConversationReady]);
  return null;
}
