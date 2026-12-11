// The phone's AccountSwitchGuard (desktop-ui/src/global/local-mode/AccountSwitchGuard.tsx): the
// same wipe of the previous account's chat when another account signs in, told as this phone.
import { useEffect } from "react";
import { useT } from "@/shared/i18n";
import { showToast } from "@/ui/toast";
import { useCloudConversationSession } from "@/global/auth/hooks/use-cloud-conversation-session";
import { accountHintChanged } from "@/global/auth/hooks/use-account-hint";
import { forgetAccountFiles } from "../../../../../ui/servers/account-files";
import { isAccountScope, lastAccountScope, rememberAccountScope, wipeAccountsFromThisComputer } from "@/features/cloud/paused-account";

export function AccountSwitchGuard() {
  const t = useT();
  const { accountScope, isCloudConversationReady } = useCloudConversationSession();
  useEffect(() => {
    if (!isCloudConversationReady || !isAccountScope(accountScope)) return;
    const previous = lastAccountScope();
    if (!previous || previous === accountScope) {
      rememberAccountScope(accountScope);
      return;
    }
    // The Files tab's phone-side lists (pictures, pages, artifacts, outputs, thumbnails) are the
    // previous account's too, whoever signed in after it.
    forgetAccountFiles();
    void wipeAccountsFromThisComputer(accountScope)
      .then(() => {
        accountHintChanged();
        showToast({ title: t("global.switchAccount.phoneRemoved") });
      })
      .catch((error: unknown) => console.warn("[auth] Couldn't remove the previous account's chat.", error));
  }, [accountScope, isCloudConversationReady, t]);
  return null;
}
