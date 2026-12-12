import { memo, useEffect, useState, useSyncExternalStore } from "react";
import { useT } from "@/shared/i18n";
import { useViewport } from "../../kit/viewport";
import { EmptyState } from "../../kit";
import { SHELL_TOPBAR_HEIGHT } from "../../shell/metrics";
import { useTokens } from "../../theme";
import { ConversationList, ConversationRail, ListHeader, listLook } from "./ConversationList";
import { ConversationHeader, ConversationTimeline } from "./ConversationView";
import { messagesOwner, subscribeMessagesOwner } from "./messages-owner";
import { messagesNav, useMessagesNav, useSidebarCollapsed } from "./messages-nav";
import { openSignInDialogFrom } from "@/global/auth/sign-in-from";
import { useSocialInboxProblem, useSocialInbox, useSocialThread } from "./social-source";
import { InviteHost, MyProfileHost, PersonCardHost, ProfileSetup, useNeedsProfile } from "./profile";
import { AddFriendDialog } from "./AddFriendDialog";
import { TeamDialogs } from "./team/TeamDialogs";
import { MessageDialogs } from "./MessageDialogs";
import { NewConversationDialog } from "./NewConversationDialog";
import { MessagesSidePanel } from "./search/MessagesSidePanel";
import { QuickSwitcher } from "./search/QuickSwitcher";
import { CallStage } from "../calls/CallStage";
import { MessagesNotifications } from "./notify/MessagesNotifications";

export const SIDEBAR_W = 280;
export const RAIL_W = 68;

/** Whether search and pins float over the conversation instead of taking a column beside it (narrow windows). */
export function useSidePanelOverlays(): boolean {
  const beside = useSidebarCollapsed() ? RAIL_W : SIDEBAR_W;
  return useViewport((w) => w - beside < 760);
}

/** The left sidebar: Stella first under Direct messages, then everyone; folds to pictures. */
export const MessagesSidebar = memo(function MessagesSidebar() {
  const nav = useMessagesNav();
  const collapsed = useSidebarCollapsed();
  const tk = useTokens();
  const l = listLook(tk);
  const stellaSelected = !nav.open;
  const selectedId = nav.open ? nav.conversationId : null;
  if (collapsed) {
    return (
      <col id="messages-sidebar" w={RAIL_W} shrink={false} h="full" pt={SHELL_TOPBAR_HEIGHT + 4} pb={12} align="center">
        <ConversationRail selectedId={selectedId} stellaSelected={stellaSelected} />
      </col>
    );
  }
  return (
    <col id="messages-sidebar" w={SIDEBAR_W} shrink={false} h="full" pt={SHELL_TOPBAR_HEIGHT + 4} pb={12} pl={10} borderSides={[0, 1, 0, 0]} border={l.hairline}>
      <row w="full" pl={6}>
        <ListHeader onCollapse={() => messagesNav.setSidebarCollapsed(true)} />
      </row>
      <ConversationList selectedId={selectedId} stellaSelected={stellaSelected} />
    </col>
  );
});

/** What takes the chat's place: the open conversation, or the way into Messages. */
export const MessagesMain = memo(function MessagesMain({ bottomInset }: { bottomInset: number }) {
  const nav = useMessagesNav();
  const t = useT();
  const needsProfile = useNeedsProfile();
  const inbox = useSocialInbox();
  const problem = useSocialInboxProblem();
  const owner = useSyncExternalStore(subscribeMessagesOwner, messagesOwner);
  const thread = useSocialThread(nav.conversationId);
  const listedConversation = nav.conversationId === null || !inbox ? undefined : (inbox.conversations.find((c) => c.id === nav.conversationId) ?? inbox.communities.flatMap((team) => team.channels).find((c) => c.id === nav.conversationId));
  const conversation = thread?.conversation ?? listedConversation ?? null;
  const listed = listedConversation !== undefined;
  const narrow = useSidePanelOverlays();
  const [seen, setSeen] = useState<string | null>(null);
  if (listed && seen !== nav.conversationId) setSeen(nav.conversationId);
  const vanished = inbox !== undefined && !listed && seen !== null && seen === nav.conversationId;
  useEffect(() => {
    if (vanished) messagesNav.leaveConversation();
  }, [vanished]);
  if (needsProfile) return <ProfileSetup />;
  if (problem) {
    return (
      <col w="full" h="full" pt={SHELL_TOPBAR_HEIGHT} center>
        <EmptyState
          id="messages-problem"
          motif="inbox"
          size="regular"
          title={problem === "signedOut" ? t("messages.problem.signedOutTitle") : t("messages.problem.failedTitle")}
          body={problem === "signedOut" ? t("messages.problem.signedOutBody") : t("messages.problem.failedBody")}
          action={problem === "signedOut" ? { label: t("messages.problem.signIn"), onClick: () => openSignInDialogFrom("other") } : undefined}
        />
      </col>
    );
  }
  if (nav.conversationId && !conversation) return <col w="full" h="full" />;
  if (!conversation) {
    const none = inbox !== undefined && inbox.conversations.length === 0 && inbox.communities.length === 0;
    return (
      <col w="full" h="full" center>
        {inbox === undefined ? null : (
          <EmptyState
            id="messages-empty"
            motif="inbox"
            size="regular"
            title={none ? t("messages.empty.firstTitle") : t("messages.empty.title")}
            body={none ? t("messages.empty.firstBody") : t("messages.empty.body")}
            action={none ? { label: t("messages.list.addFriend"), onClick: () => messagesNav.setAddFriendOpen(true) } : undefined}
          />
        )}
      </col>
    );
  }
  return (
    <col key={owner ?? undefined} w="full" h="full" pt={SHELL_TOPBAR_HEIGHT}>
      <ConversationHeader conversation={conversation} />
      <CallStage conversationId={conversation.id} />
      <row w="full" grow={1} minH={0}>
        <box grow={1} minW={0} h="full" clipFade={[0, 18, 0, 0]}>
          <ConversationTimeline key={conversation.id} conversationId={conversation.id} topInset={12} bottomInset={bottomInset + 16} />
        </box>
        {narrow ? null : <MessagesSidePanel conversation={conversation} bottomInset={bottomInset} />}
      </row>
      {narrow ? <MessagesSidePanel conversation={conversation} overlay bottomInset={bottomInset} /> : null}
    </col>
  );
});

/** Dialogs and cards Messages opens over everything; mounted once. */
export function MessagesOverlays() {
  return (
    <>
      <AddFriendDialog />
      <TeamDialogs />
      <PersonCardHost />
      <MyProfileHost />
      <InviteHost />
      <MessageDialogs />
      <NewConversationDialog />
      <QuickSwitcher />
      <MessagesNotifications />
    </>
  );
}