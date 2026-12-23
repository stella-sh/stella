import { showToast } from "../../kit";
import { useCallback, useEffect, useRef } from "react";
import { useT } from "@/shared/i18n";
import {
  clearLocalChatSync,
  createPrivateConversation,
  getChatStorageMode,
  isSignedOutLocalMode,
  markLocalChatSync,
  noteSignedOutMoveFrom,
  noteSignedOutMoveTo,
  pendingLocalChatSync,
  settleSignedOutLocalMode,
  useSignedOutLocalMode,
} from "@/features/chat/services/chat-storage-preference";
import { importLocalPiChat } from "@/features/chat/pi/pi-chat-store";
import { parseWelcomeMark } from "@stella/contracts/welcome-message";

export function SignedOutLocalSync({
  signedIn,
  isPrivate,
  conversationId,
}: {
  signedIn: boolean;
  isPrivate: boolean;
  conversationId: string | null;
}) {
  const t = useT();
  const signedOutLocal = useSignedOutLocalMode();
  const settling = useRef(false);

  useEffect(() => {
    if (!signedIn || !signedOutLocal || settling.current) return;
    const localChat = window.desktop?.localChat;
    if (!localChat) return;
    settling.current = true;
    void (async () => {
      const id = await localChat.getOrCreateDefaultConversationId();
      noteSignedOutMoveFrom(id);
      const window_ = await localChat.listMessages({ conversationId: id, maxVisibleMessages: 2 });
      const chatEmpty = window_.messages.every((message) =>
        Boolean(parseWelcomeMark((message.payload?.metadata as { welcome?: unknown } | undefined)?.welcome)),
      );
      if (!isSignedOutLocalMode()) return;
      if (!chatEmpty) markLocalChatSync(id);
      await settleSignedOutLocalMode("cloud");
    })()
      .catch((error: unknown) => {
        clearLocalChatSync();
        console.warn("[local-mode] Couldn't move the local chat to the account.", error);
      })
      .finally(() => {
        settling.current = false;
      });
  }, [signedIn, signedOutLocal]);

  const importing = useRef<string | null>(null);
  const runImport = useCallback(
    (target: string) => {
      const from = pendingLocalChatSync();
      if (!from) {
        noteSignedOutMoveTo(target);
        return;
      }
      if (importing.current === target) return;
      importing.current = target;
      const wanted = () =>
        importing.current === target && getChatStorageMode() === "cloud" && pendingLocalChatSync() === from;
      void importLocalPiChat(target, from, wanted)
        .then(async (imported) => {
          if (imported === null) return;
          noteSignedOutMoveTo(target);
          if (imported !== "kept") await createPrivateConversation();
          clearLocalChatSync();
          if (imported && imported !== "kept") showToast({ title: t("global.localMode.synced"), variant: "success" });
        })
        .catch((error: unknown) => {
          console.warn("[local-mode] Copying the local chat to the account failed.", error);
          showToast({
            title: t("global.localMode.syncFailed"),
            variant: "error",
            action: { label: t("common.tryAgain"), onClick: () => runImport(target) },
          });
        })
        .finally(() => {
          if (importing.current === target) importing.current = null;
        });
    },
    [t],
  );

  useEffect(() => {
    if (!signedIn || isPrivate || !conversationId || conversationId.startsWith("local_")) return;
    runImport(conversationId);
  }, [conversationId, isPrivate, runImport, signedIn]);

  return null;
}
