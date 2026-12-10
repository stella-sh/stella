import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { useT } from "@/shared/i18n";
import { router, useRouterState } from "@/app/route-store";
import { setAppBadgePart } from "@/features/chat-alerts/app-badge";
import { displayTabs } from "@/features/workspace-display/tab-store";
import { fileViewer, useFileViewerStageOpen } from "@/features/workspace-display/file-viewer-store";
import { sidebarSections } from "@/features/workspace-display/sidebar-sections";
import { useTabStageVisible } from "@/features/workspace-display/tab-stage-visible";
import { settingsDialog, useSettingsDialogOpen } from "@/shell/settings-dialog-store";
import { messagesNav, useMessagesNav } from "../messages-nav";
import { useSocialAvailable, useSocialInbox } from "../social-source";
import { backendClient } from "@/platform/backend/backend-client";
import { createMessagesNotifier, type NotifierState } from "./notifier";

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

/** Brings Stella's window to a conversation: the chat page, uncovered, with that conversation in place of her chat. */
export function showConversationFromNotification(conversationId: string): void {
  settingsDialog.close();
  if (router.snapshot().location.pathname !== "/chat") void router.navigate({ to: "/chat" });
  const active = sidebarSections.getActiveTab();
  if (active && displayTabs.getLayoutSnapshot().panelOpen && sidebarSections.getSnapshot().tabs.some((tab) => tab.id === active.id)) displayTabs.setPanelOpen(false);
  const viewer = fileViewer.getSnapshot();
  if (viewer.fileId && viewer.mode === "stage") fileViewer.collapse();
  messagesNav.select(conversationId);
}

/** OS notifications for people's messages, and their share of the app badge. Mounted once. */
/** Friends only when something on screen already watches them (for a nickname in a group notification); notifications don't keep `social.contacts` live on their own. */
const knownFriends = () => backendClient.peek("social.contacts", {})?.value?.friends;

export function MessagesNotifications() {
  const available = useSocialAvailable();
  const inbox = useSocialInbox();
  const t = useT();
  const nav = useMessagesNav();
  const attentive = useSyncExternalStore(subscribeAttention, readAttention);
  const onChatPage = useRouterState({ select: (state) => state.location.pathname === "/chat" });
  const stageCovers = useTabStageVisible();
  const viewerCovers = useFileViewerStageOpen();
  const settingsCovers = useSettingsDialogOpen();
  const onScreen = attentive && onChatPage && !stageCovers && !viewerCovers && !settingsCovers && nav.open ? nav.conversationId : null;
  const shown = available ? inbox : undefined;

  const live = useRef<NotifierState>({ inbox: shown, friends: undefined, t, onScreen });
  live.current = { inbox: shown, friends: knownFriends(), t, onScreen };
  const [notifier] = useState(() => createMessagesNotifier(() => live.current));
  useEffect(() => () => notifier.dispose(), [notifier]);
  useEffect(() => notifier.inboxChanged(shown), [notifier, shown]);

  const badge = shown?.me ? shown.unread : 0;
  useEffect(() => setAppBadgePart("messages", badge), [badge]);
  useEffect(() => () => setAppBadgePart("messages", 0), []);

  useEffect(() => window.desktop?.system?.onMessagesNotificationClick?.(({ conversationId }) => showConversationFromNotification(conversationId)), []);

  return null;
}