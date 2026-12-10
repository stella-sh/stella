import { useSyncExternalStore } from "react";
import { useRouterState } from "@/app/route-store";
import { useFileViewerStageOpen } from "@/features/workspace-display/file-viewer-store";
import { useTabStageVisible } from "@/features/workspace-display/tab-stage-visible";
import { useSettingsDialogOpen } from "@/shell/settings-dialog-store";
import { useMessagesNavValue } from "../messages-nav";

const readAttention = () => typeof document !== "undefined" && document.visibilityState === "visible" && document.hasFocus();

const subscribeAttention = (listener: () => void) => {
  window.addEventListener("focus", listener);
  window.addEventListener("blur", listener);
  document.addEventListener("visibilitychange", listener);
  return () => {
    window.removeEventListener("focus", listener);
    window.removeEventListener("blur", listener);
    document.removeEventListener("visibilitychange", listener);
  };
};

/** The conversation a person is looking at right now: Stella's window focused and visible, on the chat page, with the conversation open and nothing (stage, file viewer, Settings) covering it. */
export function useOnScreenConversation(): string | null {
  const attentive = useSyncExternalStore(subscribeAttention, readAttention);
  const onChatPage = useRouterState({ select: (state) => state.location.pathname === "/chat" });
  const stageCovers = useTabStageVisible();
  const viewerCovers = useFileViewerStageOpen();
  const settingsCovers = useSettingsDialogOpen();
  const open = useMessagesNavValue((n) => n.open);
  const conversationId = useMessagesNavValue((n) => n.conversationId);
  return attentive && onChatPage && !stageCovers && !viewerCovers && !settingsCovers && open ? conversationId : null;
}