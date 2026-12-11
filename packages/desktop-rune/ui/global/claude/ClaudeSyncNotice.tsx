import { Dialog, DialogDescription, DialogHeader, DialogTitle, Button } from "../../kit";
import { useAccountDialogs } from "../feedback/account-dialogs.styles";
import { useCallback, useEffect, useState } from "react";
import { useDesktopAuthSession } from "@/global/auth/services/auth-session";
import { useT } from "@/shared/i18n";
import { isSelfHostedServer } from "@/platform/backend/server-discovery";
import { useAccountPrompt } from "@/platform/account-prompts/account-prompts";

const K = "settings.engineAccounts";
const SEEN_KEY = "stella.claude-sync-notice-seen";

const seenKey = (userId: string) => `${SEEN_KEY}:${userId}`;

const readSeen = (userId: string): boolean => {
  try {
    return window.localStorage.getItem(seenKey(userId)) === "1";
  } catch {
    return false;
  }
};

const writeSeen = (userId: string) => {
  try {
    window.localStorage.setItem(seenKey(userId), "1");
  } catch {}
};

export function useClaudeSyncNotice() {
  const session = useDesktopAuthSession();
  const userId =
    (session.data as { user?: { id?: string } } | null | undefined)?.user?.id ??
    null;
  const [open, setOpen] = useState(false);
  const [pending, setPending] = useState(false);
  const prompt = useAccountPrompt("claude-sync-notice", userId && readSeen(userId) ? "seen" : null);
  const seenOnAccount = prompt.record != null;
  const accountKnown = prompt.record !== undefined;
  const answerOnAccount = prompt.answer;

  useEffect(() => {
    if (seenOnAccount) {
      setOpen(false);
      setPending(false);
    } else if (pending && accountKnown) {
      setPending(false);
      setOpen(true);
    }
  }, [seenOnAccount, accountKnown, pending]);

  // Waits for the account's answer when it isn't known yet, so a notice seen on another device never flashes here.
  const announce = useCallback(() => {
    if (!userId || readSeen(userId) || seenOnAccount) return;
    if (accountKnown) setOpen(true);
    else setPending(true);
  }, [userId, seenOnAccount, accountKnown]);

  const dismiss = useCallback(() => {
    if (userId) writeSeen(userId);
    setOpen(false);
    void answerOnAccount("seen").catch(() => undefined);
  }, [userId, answerOnAccount]);

  return { open, announce, dismiss };
}

export function ClaudeSyncNoticeDialog({
  open,
  onDismiss,
}: {
  open: boolean;
  onDismiss: () => void;
}) {
  const s = useAccountDialogs();
  const t = useT();
  return (
    <Dialog id="claude-sync-notice" open={open} onOpenChange={(next) => {
        if (!next) onDismiss();
      }} fit>
        <DialogHeader>
          <DialogTitle>{t(`${K}.claudeTitle`)}</DialogTitle>
        </DialogHeader>
        <DialogDescription>
          {t(isSelfHostedServer() ? `${K}.claudeSyncNoteSelfHosted` : `${K}.claudeSyncNote`)}
        </DialogDescription>
        <row {...s.sidebarConfirmActions}>
          <Button variant="primary" size="lg" onPress={onDismiss} autoFocus>
            {t("common.gotIt")}
          </Button>
        </row>
    </Dialog>
  );
}
