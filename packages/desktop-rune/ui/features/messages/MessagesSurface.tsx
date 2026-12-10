import { memo, useEffect, useState } from "react";
import { Panel } from "../../shell/topbar/chrome";
import { useT, useTPlural } from "@/shared/i18n";
import { useViewport } from "../../kit/viewport";
import { EmptyState, Icon, IconButton, Icons } from "../../kit";
import { StellaCharacter } from "../../kit/StellaCharacter";
import { fontSize, look, radius, useTokens } from "../../theme";
import { chromeGlass, GlassSheen } from "../../shell/glass";
import { SHELL_TOPBAR_HEIGHT } from "../../shell/metrics";
import { ConversationList, ConversationRail, ListBody, ListHeader, listLook, TeamChannels } from "./ConversationList";
import { ConversationHeader, ConversationMenu, ConversationTimeline, useConversationPresentation } from "./ConversationView";
import { MessagesIcons } from "./icons";
import { messagesPanel, useMessagesPanel } from "./search/panel-store";
import { ChannelGlyph, GroupAvatar, PersonAvatar, TeamAvatar } from "./PersonAvatar";
import { messagesNav, useMessagesNav, useMessagesPlacement, type MessagesNav, type MessagesPlacement } from "./messages-nav";
import { openSignInDialogFrom } from "@/global/auth/sign-in-from";
import { useSocialInboxProblem, useSocialInbox, useSocialThread } from "./social-source";
import { InviteHost, MyProfileHost, PersonCardHost, ProfileSetup, useNeedsProfile } from "./profile";
import { AddFriendDialog } from "./AddFriendDialog";
import { TeamDialogs } from "./team/TeamDialogs";
import { MessageDialogs } from "./MessageDialogs";
import { NewConversationDialog } from "./NewConversationDialog";
import { MessagesSidePanel } from "./search/MessagesSidePanel";
import { QuickSwitcher } from "./search/QuickSwitcher";

export const LIST_PANEL_W = 316;
export const SIDEBAR_W = 280;
export const RAIL_W = 68;

/** Whether search and pins float over the conversation instead of taking a column beside it (narrow windows, and C). */
export function useSidePanelOverlays(): boolean {
  const placement = useMessagesPlacement();
  const collapsed = useMessagesNav().sidebarCollapsed;
  const beside = placement === "A" ? LIST_PANEL_W : placement === "B" ? (collapsed ? RAIL_W : SIDEBAR_W) : 0;
  const narrow = useViewport((w) => w - beside < 760);
  return placement === "C" || narrow;
}

/** Whether a people conversation (or the Messages list) takes the chat's place right now. */
export const peopleShownFor = (placement: MessagesPlacement, nav: MessagesNav) => nav.open && (placement !== "B" || nav.conversationId !== null);

/** Placement A: the list beside the conversation, only while Messages is open. */
export const MessagesListPanel = memo(function MessagesListPanel() {
  const nav = useMessagesNav();
  const inbox = useSocialInbox();
  const needsProfile = useNeedsProfile();
  const problem = useSocialInboxProblem();
  const latest = inbox ? [...inbox.conversations].sort((a, b) => b.sortAt - a.sortAt)[0]?.id : undefined;
  useEffect(() => {
    if (nav.open && !nav.conversationId && latest) messagesNav.select(latest);
  }, [latest, nav.conversationId, nav.open]);
  const tk = useTokens();
  const l = listLook(tk);
  if (needsProfile || problem) return null;
  return (
    <col id="messages-list-panel" w={LIST_PANEL_W} shrink={false} h="full" pt={SHELL_TOPBAR_HEIGHT + 4} pb={12} pl={12}>
      <col w="full" grow={1} minH={0} radius={radius["3xl"]} fill={l.panel} border={tk.c.borderWeak} pt={6} clip={radius["3xl"]}>
        <ConversationList variant="page" selectedId={nav.conversationId} />
      </col>
    </col>
  );
});

/** Placement B: a sidebar with Stella first, then everyone; collapses to pictures. */
export const MessagesSidebar = memo(function MessagesSidebar() {
  const nav = useMessagesNav();
  const tk = useTokens();
  const l = listLook(tk);
  const stellaSelected = !nav.open || nav.conversationId === null;
  if (nav.sidebarCollapsed) {
    return (
      <col id="messages-sidebar" w={RAIL_W} shrink={false} h="full" pt={SHELL_TOPBAR_HEIGHT + 4} pb={12} align="center">
        <ConversationRail selectedId={nav.open ? nav.conversationId : null} stellaSelected={stellaSelected} />
      </col>
    );
  }
  return (
    <col id="messages-sidebar" w={SIDEBAR_W} shrink={false} h="full" pt={SHELL_TOPBAR_HEIGHT + 4} pb={12} pl={10} borderSides={[0, 1, 0, 0]} border={l.hairline}>
      <row
        id="messages-sidebar-stella"
        role="button"
        selected={stellaSelected}
        focusable
        h={44}
        mx={6}
        px={8}
        gap={10}
        align="center"
        radius={radius.lg}
        fill={stellaSelected ? l.selected : undefined}
        hover={stellaSelected ? l.selected : l.hover}
        onPress={() => messagesNav.close()}
      >
        <box w={28} h={28} center>
          <StellaCharacter size={24} state="idle" eyeColor={tk.c.surfaceBase} />
        </box>
        <text size={fontSize.md} weight={600} lineHeight={18} color={tk.c.textStrong} grow={1}>
          Stella
        </text>
      </row>
      <box h={1} mx={14} my={8} fill={l.hairline} />
      <col w="full" grow={1} minH={0}>
        <row w="full" pl={6}>
          <ListHeader variant="sidebar" onCollapse={() => messagesNav.setSidebarCollapsed(true)} />
        </row>
        <ConversationList variant="sidebar" selectedId={nav.open ? nav.conversationId : null} header={false} />
      </col>
    </col>
  );
});

/** Placement C: the list as a page of its own. */
const MessagesListPage = memo(function MessagesListPage({ bottomInset }: { bottomInset: number }) {
  const inbox = useSocialInbox();
  if (!inbox) return null;
  return (
    <col id="messages-list-page" w="full" h="full" pt={SHELL_TOPBAR_HEIGHT}>
     <col w="full" grow={1} minH={0} scrollY clipFade={[0, 20, 0, 0]}>
      <col w="full" maxW={680} selfAlign="center" px={24} pt={28} pb={bottomInset + 12} gap={1}>
        <ListHeader variant="full" />
        <ListBody inbox={inbox} variant="full" selectedId={null} />
      </col>
     </col>
    </col>
  );
});

/** What takes the chat's place: the open conversation (with its header where a list sits beside it), or C's list page. */
export const MessagesMain = memo(function MessagesMain({ bottomInset }: { bottomInset: number }) {
  const nav = useMessagesNav();
  const placement = useMessagesPlacement();
  const t = useT();
  const needsProfile = useNeedsProfile();
  const inbox = useSocialInbox();
  const problem = useSocialInboxProblem();
  const thread = useSocialThread(nav.conversationId);
  const listedConversation = nav.conversationId === null || !inbox ? undefined : (inbox.conversations.find((c) => c.id === nav.conversationId) ?? inbox.communities.flatMap((team) => team.channels).find((c) => c.id === nav.conversationId));
  const conversation = thread?.conversation ?? listedConversation ?? null;
  const listed = listedConversation !== undefined;
  const narrow = useSidePanelOverlays();
  const [seen, setSeen] = useState<string | null>(null);
  if (listed && seen !== nav.conversationId) setSeen(nav.conversationId);
  const vanished = inbox !== undefined && !listed && seen !== null && seen === nav.conversationId;
  useEffect(() => {
    if (vanished) messagesNav.backToList();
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
  if (placement === "C" && !nav.conversationId) return <MessagesListPage bottomInset={bottomInset + 16} />;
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
  if (placement === "C") {
    return (
      <col w="full" h="full" pt={SHELL_TOPBAR_HEIGHT}>
        <box w="full" grow={1} minH={0} clipFade={[0, 20, 0, 0]}>
          <ConversationTimeline key={conversation.id} conversationId={conversation.id} topInset={20} bottomInset={bottomInset + 16} />
        </box>
        <MessagesSidePanel conversation={conversation} overlay bottomInset={bottomInset} />
      </col>
    );
  }
  return (
    <col w="full" h="full" pt={SHELL_TOPBAR_HEIGHT}>
      <ConversationHeader conversation={conversation} />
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

/** Placement C's top-centre: who you are talking to, a way back to the list, and Stella beside it. */
export const MessagesTopIdentity = memo(function MessagesTopIdentity({ stella }: { stella: React.ReactNode }) {
  const tPlural = useTPlural();
  const tk0 = useTokens();
  const glass0 = chromeGlass(tk0).controls;
  const home = (
    <box id="messages-back-to-stella" role="button" label="Stella" title="Stella" titleSide="bottom" focusable noWindowDrag w={38} h={38} center radius={radius.full} fx={glass0.fx} fill={glass0.fill} border={glass0.border} shadows={glass0.shadows} onPress={() => messagesNav.close()}>
      <GlassSheen radius={19} />
      <StellaCharacter size={22} state="idle" eyeColor={tk0.c.surfaceBase} />
    </box>
  );
  const nav = useMessagesNav();
  const t = useT();
  const tk = useTokens();
  const thread = useSocialThread(nav.conversationId);
  const conversation = thread?.conversation ?? null;
  const p = useConversationPresentation(conversation);
  const [switcherOpen, setSwitcherOpen] = useState(false);
  const panel = useMessagesPanel();
  if (!conversation || !p) return <>{stella}</>;
  const m = chromeGlass(tk).controls;
  return (
    <row gap={8} align="center">
      {home}
      <row id="messages-top-identity" h={38} pl={4} pr={16} gap={8} align="center" radius={radius.full} fx={m.fx} fill={m.fill} border={m.border} shadows={m.shadows} noWindowDrag>
        <GlassSheen radius={19} />
        <IconButton id="messages-back-to-list" icon={Icons.stella.ChevronLeft} label={t("messages.backToList")} title={t("messages.backToList")} size="md" onPress={() => messagesNav.backToList()} />
        {conversation.kind === "channel" ? (
          <ChannelGlyph size={15} isPrivate={conversation.private} color={tk.c.textBase} />
        ) : conversation.kind === "group" ? (
          <GroupAvatar size={24} src={conversation.avatarUrl} />
        ) : (
          <PersonAvatar id={p.peer?.id ?? conversation.id} name={conversation.title} size={24} presence={p.peer?.presence} ring={tk.c.surfaceBase} />
        )}
        <text size={fontSize.base} weight={600} lineHeight={17} color={tk.c.textStrong} nowrap>
          {conversation.title}
        </text>
        <text {...look(fontSize.sm, 400, { lh: 1.3 })} color={tk.c.textWeak} nowrap maxW={220} truncate>
          {p.subtitle}
        </text>
        {p.team ? (
          <box id="messages-channel-switcher" role="button" label={p.team.name} focusable w={24} h={24} center radius={radius.full} hover={listLook(tk).hover} onPress={() => setSwitcherOpen((v) => !v)}>
            <Icon icon={Icons.stella.ChevronDown} size={14} color={tk.c.textWeak} />
          </box>
        ) : null}
      </row>
      <row id="messages-top-tools" h={38} px={3} gap={0} align="center" radius={radius.full} fx={m.fx} fill={m.fill} border={m.border} shadows={m.shadows} noWindowDrag>
        <GlassSheen radius={19} />
        <IconButton id="messages-header-pins" icon={MessagesIcons.Pin} label={t("messages.header.pins")} title={t("messages.header.pins")} size="md" active={panel.kind === "pins"} onPress={() => messagesPanel.toggle("pins")} />
        <IconButton id="messages-header-search" icon={Icons.stella.Search} label={t("messages.header.search")} title={t("messages.header.search")} size="md" active={panel.kind === "search"} onPress={() => messagesPanel.toggle("search")} />
        <ConversationMenu conversation={conversation} />
      </row>
      {p.team ? (
        <Panel id="messages-channel-switcher-panel" anchor="messages-top-identity" open={switcherOpen} onClose={() => setSwitcherOpen(false)} side="bottom" align="center" gap={8} w={300} label={p.team.name}>
          <col w="full" pad={8} gap={2}>
            <row w="full" h={40} px={6} gap={10} align="center">
              <TeamAvatar id={p.team.id} name={p.team.name} src={p.team.iconUrl} size={26} />
              <col grow={1} minW={0}>
                <text size={fontSize.base} weight={600} lineHeight={17} color={tk.c.textStrong} nowrap truncate>
                  {p.team.name}
                </text>
                <text size={fontSize.xs} lineHeight={14} color={tk.c.textWeak} nowrap>
                  {tPlural("messages.members", p.team.memberCount)}
                </text>
              </col>
            </row>
            <TeamChannels team={p.team} selectedId={conversation.id} variant="page" onPick={() => setSwitcherOpen(false)} />
          </col>
        </Panel>
      ) : null}
    </row>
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
    </>
  );
}
