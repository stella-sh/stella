import { memo, useContext, useEffect, useRef, useMemo, useState, type ReactNode } from "react";
import type { MessageRecord } from "@stella/contracts/local-chat";
import { isUiHiddenChatMessagePayload } from "@stella/contracts/chat-event-visibility";
import { ChatMessagesContext } from "@/context/chat-messages-context";
import type { SocialCommunity, SocialContact, SocialConversation, SocialInbox, SocialInvitePreview, SocialSearchHit } from "@stella/contracts/backend/social";
import { normalizeSocialChannelName, normalizeSocialHandle, SOCIAL_CHANNEL_NAME_PATTERN, SOCIAL_HANDLE_PATTERN } from "@stella/contracts/backend/social";
import { useAuthSessionState } from "@/global/auth/hooks/use-auth-session-state";
import { useT, useTPlural } from "@/shared/i18n";
import { Icon } from "../../../../desktop-rune/ui/kit";
import { StellaCharacter } from "../../../../desktop-rune/ui/kit/StellaCharacter";
import { alpha, fixed, radius, useTokens } from "../../../../desktop-rune/ui/theme";
import { ChannelGlyph, GroupAvatar, PersonAvatar, TeamAvatar } from "../../../../desktop-rune/ui/features/messages/PersonAvatar";
import { socialCall, useSocialContacts, useSocialInbox } from "../../../../desktop-rune/ui/features/messages/social-source";
import { messagesNav, useMessagesNav } from "../../../../desktop-rune/ui/features/messages/messages-nav";
import { shortTime } from "../../../../desktop-rune/ui/features/messages/time";
import { rune } from "../../../../desktop-rune/ui/chat/engine";
import type { PhoneInsets } from "../insets";
import { glyph } from "../icons";
import { phoneMenu, phoneSheet } from "../ask";
import { rt, Button, DrawerPage, DrawerTitle, errorText, Field, GlassCircle, Hairline, Note, PanelPageHeader, PRESS, Rise, SectionLabel, Spinner, tapLight, TEXT, notifySuccess, useRn, Toggle, SettingsRow } from "../kit";
import { useWarmMount } from "../stage";
import { useDrawerBack, useDrawerSubpage } from "../nav";
import { countLabel, UnreadBadge } from "./unread";
import { firstName, messagesPage, newClientId, openConversation, openStella, shownName, useActionId, useMessagesPage, type MessagesPage } from "./state";
import { jumpTo } from "./jump";
import { useCallsAvailable } from "./calls-available";
import { answerPendingInvite, inviteCodeOf, inviteEventKind, recordInviteStep } from "./invite";
import { systemLine, upload } from "./PeopleChat";
import { peoplePlainText } from "../../../../desktop-rune/ui/features/messages/people-text";

/** Says who couldn't be added to a group, channel or team: one line each, never why. */
export function tellNotAdded(ids: readonly string[] | undefined, people: readonly { id: string; name: string; nickname?: string | null }[], t: ReturnType<typeof useT>): void {
  if (!ids?.length) return;
  const names = ids.map((id) => {
    const p = people.find((x) => x.id === id);
    return p ? (p.nickname ?? p.name) : null;
  });
  const lines = names.map((name) => (name ? t("messages.phone.notAdded", { name }) : t("messages.phone.notAddedSomeone")));
  void phoneSheet({ message: [...new Set(lines)].join("\n"), actions: [], cancel: t("common.gotIt"), alert: true });
}

/** Picks one photo and uploads it as a picture (no conversation). */
export async function pickPicture(): Promise<string | null> {
  const paths = (await rune().dialog.openFile({ multi: false, source: "photos" })) as string[] | null | undefined;
  const path = paths?.[0];
  if (!path) return null;
  const name = path.split("/").pop() ?? "picture.jpg";
  const ext = name.split(".").pop()?.toLowerCase() ?? "jpg";
  const type = ext === "png" ? "image/png" : ext === "heic" ? "image/heic" : ext === "webp" ? "image/webp" : "image/jpeg";
  return upload(undefined, { path, name, type });
}

// The drawer at the start, as Discord's sidebar: direct conversations and groups with Stella
// first among them (drawn as a person is), friend requests behind the Friends button, and each team with the channels joined in it; adding a friend,
// starting a group, joining or making a team and search are a page of it each.

const ROW_H = 60;
const AVATAR = 40;

export const ConversationsPanel = memo(function ConversationsPanel({ showing, open, insets }: { showing: boolean; open: boolean; width: number; insets: PhoneInsets }) {
  const mounted = useWarmMount(showing);
  if (!mounted) return null;
  return <Pages showing={showing} open={open} insets={insets} />;
});

function Pages({ showing, open, insets }: { showing: boolean; open: boolean; insets: PhoneInsets }) {
  const t = useT();
  const page = useMessagesPage();
  const [firstMount] = useState(open);
  const inbox = useSocialInbox();
  const { user, hasConnectedAccount } = useAuthSessionState();
  const signedIn = Boolean(user) && hasConnectedAccount && !user?.isAnonymous;
  // Every opening starts on the list (a page asked for from outside sets itself as it opens).
  useEffect(() => {
    if (!showing && messagesPage.get().name !== "list") messagesPage.set({ name: "list" });
  }, [showing]);
  const sub = page.name !== "list";
  useDrawerBack("conversations", open && sub, () => messagesPage.set({ name: "list" }));
  useDrawerSubpage("conversations", sub);
  const back = () => {
    tapLight();
    messagesPage.set({ name: "list" });
  };
  const needsProfile = signedIn && inbox !== undefined && !inbox.me;
  return (
    <col grow={1} minH={0} w="full">
      <DrawerPage key="list" id="phone-messages-list" insets={insets} hidden={sub || needsProfile}>
        <ListRoot inbox={inbox} signedIn={signedIn} open={open} fromClosed={firstMount} />
      </DrawerPage>
      {needsProfile && !sub ? (
        <DrawerPage key="setup" id="phone-messages-setup" insets={insets}>
          <ProfilePage setup showing={showing} />
        </DrawerPage>
      ) : null}
      {sub ? (
        <DrawerPage key={`sub:${page.name}`} id={`phone-messages-${page.name}`} insets={insets} enter="right">
          <PanelPageHeader backLabel={t("mobile.common.back")} onBack={back} title={pageTitle(page, t, inbox)} />
          <SubPage page={page} inbox={inbox} />
        </DrawerPage>
      ) : null}
    </col>
  );
}

function pageTitle(page: MessagesPage, t: ReturnType<typeof useT>, inbox: SocialInbox | undefined): string {
  switch (page.name) {
    case "add-friend":
      return t("messages.phone.friends");
    case "new-group":
      return t("messages.phone.newGroup");
    case "join-team":
      return t("messages.phone.joinTeam");
    case "invite":
      return t("messages.profile.invite.title");
    case "new-team":
      return t("messages.phone.newTeam");
    case "search":
      return t("messages.phone.search");
    case "browse":
      return inbox?.communities.find((c) => c.id === page.communityId)?.name ?? t("messages.list.browseChannels");
    case "profile":
      return t("messages.phone.profile");
    default:
      return t("messages.title");
  }
}

function SubPage({ page, inbox }: { page: MessagesPage; inbox: SocialInbox | undefined }) {
  switch (page.name) {
    case "add-friend":
      return <AddFriendPage />;
    case "new-group":
      return <NewGroupPage />;
    case "join-team":
      return <JoinTeamPage />;
    case "invite":
      return <InvitePage key={page.code} code={page.code} />;
    case "new-team":
      return <NewTeamPage />;
    case "search":
      return <SearchPage />;
    case "browse":
      return <BrowsePage communityId={page.communityId} inbox={inbox} />;
    case "profile":
      return <ProfilePage />;
    default:
      return null;
  }
}

// ── The list ────────────────────────────────────────────────────────────────────────────────────

function ListRoot({ inbox, signedIn, open, fromClosed }: { inbox: SocialInbox | undefined; signedIn: boolean; open: boolean; fromClosed: boolean }) {
  const t = useT();
  const tPlural = useTPlural();
  const c = useRn();
  const nav = useMessagesNav();
  const selected = nav.open ? nav.conversationId : null;
  const direct = useMemo(() => (inbox ? inbox.conversations.filter((x) => x.kind !== "channel").sort((a, b) => b.sortAt - a.sortAt) : []), [inbox]);
  let i = 0;
  const rise = (key: string, children: ReactNode) => (
    <Rise key={key} i={i++} open={open} fromClosed={fromClosed}>
      {children}
    </Rise>
  );
  const add = () => {
    void phoneMenu(
      "phone-messages-add",
      [
        { id: "friend", label: t("messages.list.addFriend"), icon: "person.badge.plus" },
        { id: "group", label: t("messages.phone.newGroup"), icon: "person.2" },
        { id: "join", label: t("messages.phone.joinTeam"), icon: "link", separatorBefore: true },
        { id: "team", label: t("messages.phone.newTeam"), icon: "plus.bubble" },
        { id: "profile", label: t("messages.phone.profile"), icon: "person.crop.circle", separatorBefore: true },
      ],
      t("mobile.common.cancel"),
    ).then((picked) => {
      const to: Record<string, MessagesPage> = { friend: { name: "add-friend" }, group: { name: "new-group" }, join: { name: "join-team" }, team: { name: "new-team" }, profile: { name: "profile" } };
      if (picked && to[picked]) messagesPage.set(to[picked]);
    });
  };
  return (
    <>
      {rise(
        "title",
        <row w="full" align="center" justify="between">
          <DrawerTitle>{t("messages.title")}</DrawerTitle>
          {signedIn && inbox?.me ? (
            <row gap={8} align="center">
              {/* Friend requests wait behind this button (its count), never as rows in the list. */}
              <box>
                <GlassCircle id="phone-messages-friends" icon={glyph("person-plus")} iconSize={20} label={inbox.incomingRequests.length ? t("messages.phone.friendsWaiting", { count: inbox.incomingRequests.length }) : t("messages.phone.friends")} onPress={() => messagesPage.set({ name: "add-friend" })} />
                <UnreadBadge count={inbox.incomingRequests.length} />
              </box>
              <GlassCircle id="phone-messages-add" icon={glyph("plus")} iconSize={20} label={t("messages.phone.add")} onPress={add} />
            </row>
          ) : null}
        </row>,
      )}
      {signedIn && inbox?.me ? rise("search", <col w="full" mt={18}><SearchRow /></col>) : null}
      {inbox?.standing === "suspended" ? rise("standing", <col mt={12}><Note tone="danger">{t("messages.phone.suspended")}</Note></col>) : null}
      {rise(
        "direct",
        <col w="full" mt={signedIn && inbox?.me ? 6 : 18}>
          <SectionLabel>{t("messages.list.direct")}</SectionLabel>
          {/* Stella is the first of the direct conversations, drawn as a person is (Rahul). */}
          <StellaRow selected={selected === null} />
          {!signedIn ? (
            <col mt={10}><Note>{t("messages.phone.signInFirst")}</Note></col>
          ) : !inbox ? (
            <row mt={16} center><Spinner color={c.textMuted} /></row>
          ) : direct.length === 0 ? (
            // The footer's Add friend / New group / Join a team rows follow right under this note.
            <col pt={10}>
              <Note>{t("messages.phone.noConversations")}</Note>
            </col>
          ) : (
            direct.map((conversation) => <ConversationRow key={conversation.id} conversation={conversation} selected={selected === conversation.id} meId={inbox.me?.id} />)
          )}
        </col>,
      )}
      {!signedIn || !inbox ? null : (
        <>
          {inbox.communities.length > 0
            ? rise(
                "teams",
                <col w="full">
                  <Hairline space={16} />
                  <SectionLabel>{t("messages.list.teams")}</SectionLabel>
                  {inbox.communities.map((team) => (
                    <TeamBlock key={team.id} team={team} selected={selected} />
                  ))}
                </col>,
              )
            : null}
          {rise(
            "foot",
            <col w="full" mt={18} gap={2}>
              <FootRow id="phone-messages-foot-add-friend" icon="person-plus" label={t("messages.list.addFriend")} onPress={() => messagesPage.set({ name: "add-friend" })} />
              <FootRow id="phone-messages-foot-new-group" icon="people" label={t("messages.phone.newGroup")} onPress={() => messagesPage.set({ name: "new-group" })} />
              <FootRow id="phone-messages-foot-join-team" icon="link" label={t("messages.phone.joinTeam")} onPress={() => messagesPage.set({ name: "join-team" })} />
            </col>,
          )}
        </>
      )}
    </>
  );
}

function SearchRow() {
  const t = useT();
  const c = useRn();
  return (
    <row id="phone-messages-search" role="button" label={t("messages.phone.search")} focusable h={40} px={12} mb={10} gap={8} align="center" radius={radius.xl} fill={c.pill} {...PRESS} onPress={() => messagesPage.set({ name: "search" })}>
      <Icon icon={glyph("search")} size={16} color={c.textMuted} />
      <text {...TEXT.listDetail} color={c.textMuted} maxLines={1}>
        {t("messages.phone.searchPlaceholder")}
      </text>
    </row>
  );
}

function rowFill(selected: boolean, c: ReturnType<typeof useRn>) {
  return selected ? c.pill : undefined;
}

function stellaLast(messages: readonly MessageRecord[] | null): { text: string; mine: boolean; at: number } | null {
  if (!messages) return null;
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]!;
    if (m.type !== "assistant_message" && m.type !== "user_message") continue;
    if (isUiHiddenChatMessagePayload(m.payload ?? null)) continue;
    const raw = (m.payload as { text?: unknown } | undefined)?.text;
    if (typeof raw !== "string") continue;
    // One line of plain words: markdown marks and links' targets dropped.
    const text = raw.replace(/\[([^\]]*)\]\([^)]*\)/gu, "$1").replace(/[`*_#>~|]+/gu, "").replace(/\s+/gu, " ").trim();
    if (text) return { text: text.slice(0, 160), mine: m.type === "user_message", at: m.timestamp };
  }
  return null;
}

function StellaRow({ selected }: { selected: boolean }) {
  const t = useT();
  const c = useRn();
  const tk = useTokens();
  // Read here (not in the list) so a streaming reply re-renders this row alone.
  const messages = useContext(ChatMessagesContext);
  const last = useMemo(() => stellaLast(messages), [messages]);
  return (
    <row id="phone-messages-stella" role="button" label="Stella" selected={selected} focusable h={ROW_H} mx={-10} px={10} gap={12} align="center" radius={radius["2xl"]} fill={rowFill(selected, c)} {...PRESS} onPress={() => openStella()}>
      <box w={AVATAR} h={AVATAR} radius={radius.full} fill={c.surfaceInset} center shrink={false}>
        <StellaCharacter size={30} state="idle" eyeColor={tk.c.surfaceBase} />
      </box>
      <col grow={1} minW={0} gap={1}>
        <row gap={6} align="center">
          <text {...TEXT.listTitle} weight={600} color={c.text} maxLines={1} shrink>
            Stella
          </text>
          <box grow={1} />
          {last ? (
            <text {...TEXT.listDetail} size={13} color={c.textWeaker} nowrap shrink={false}>
              {shortTime(last.at)}
            </text>
          ) : null}
        </row>
        <text {...TEXT.listDetail} size={15} color={c.textMuted} maxLines={1}>
          {last ? (last.mine ? `${t("messages.list.you")}: ${last.text}` : last.text) : t("messages.phone.stellaRow")}
        </text>
      </col>
    </row>
  );
}

function FootRow({ id, icon, label, onPress }: { id: string; icon: Parameters<typeof glyph>[0]; label: string; onPress: () => void }) {
  const c = useRn();
  return (
    <row id={id} role="button" label={label} focusable h={46} gap={12} align="center" {...PRESS} onPress={onPress}>
      <box w={AVATAR} center>
        <Icon icon={glyph(icon)} size={20} color={c.textMuted} />
      </box>
      <text {...TEXT.listDetail} weight={600} color={c.textMuted} maxLines={1}>
        {label}
      </text>
    </row>
  );
}

function Unread({ conversation }: { conversation: SocialConversation }) {
  const c = useRn();
  if (conversation.unread <= 0 && !conversation.mentioned) return null;
  const muted = conversation.notify === "none";
  const label = conversation.mentioned ? "@" : countLabel(conversation.unread);
  return (
    <row minW={20} h={20} px={6} radius={radius.full} fill={muted ? alpha(c.text, 0.25) : fixed.badge} center shrink={false}>
      <text size={12} weight={700} lineHeight={14} color={fixed.white} features="'tnum' 1">
        {label}
      </text>
    </row>
  );
}

function preview(conversation: SocialConversation, meId: string | undefined, t: ReturnType<typeof useT>, tPlural: ReturnType<typeof useTPlural>): string {
  const last = conversation.last;
  if (!last) return conversation.kind === "dm" && conversation.peer ? `@${conversation.peer.handle}` : "";
  // A conversation event reads as the timeline tells it ("You added Ana"), in the viewer's language.
  if (last.system) return systemLine(last.system, (id) => last.names?.[id], meId, t, conversation.kind);
  // Attachments alone are worded here, in the reader's language (the server's text is English).
  const files = last.attachments;
  const text = files && files.count > 0 && !peoplePlainText(last.text)
    ? files.count > 1 ? tPlural("messages.search.attachments", files.count) : files.image ? t("messages.photo") : files.name || t("messages.photo")
    : peoplePlainText(last.text) || t("messages.deleted"); // a sent message always has text or files: neither is a deleted last message
  if (last.authorId && last.authorId === meId) return `${t("messages.list.you")}: ${text}`;
  if (conversation.kind !== "dm" && last.authorName) {
    // A name that could pass for Stella carries its @handle here too.
    const who = last.authorHandle && shownName({ name: last.authorName, handle: last.authorHandle }) !== last.authorName ? shownName({ name: last.authorName, handle: last.authorHandle }) : firstName(last.authorName);
    return `${who}: ${text}`;
  }
  return text;
}

function ConversationRow({ conversation, selected, meId }: { conversation: SocialConversation; selected: boolean; meId: string | undefined }) {
  const callsOn = useCallsAvailable();
  const t = useT();
  const tPlural = useTPlural();
  const c = useRn();
  const bold = conversation.unread > 0 || conversation.mentioned;
  const muted = conversation.notify === "none";
  return (
    <row
      id={`phone-messages-row-${conversation.id.replace(/[^\w-]/gu, "_")}`}
      role="button"
      label={conversation.title}
      selected={selected}
      focusable
      h={ROW_H}
      mx={-10}
      px={10}
      gap={12}
      align="center"
      radius={radius["2xl"]}
      fill={rowFill(selected, c)}
      {...PRESS}
      onPress={() => openConversation(conversation.id)}
    >
      {conversation.kind === "group" ? (
        conversation.avatarUrl ? <PersonAvatar id={conversation.id} name={conversation.title} src={conversation.avatarUrl} size={AVATAR} /> : <GroupAvatar size={AVATAR} />
      ) : (
        <PersonAvatar id={conversation.peer?.id ?? conversation.id} name={conversation.title} src={conversation.peer?.avatarUrl ?? conversation.avatarUrl} size={AVATAR} presence={conversation.peer?.presence} ring={c.background} />
      )}
      <col grow={1} minW={0} gap={1}>
        <row gap={6} align="center">
          <text {...TEXT.listTitle} weight={bold ? 700 : 600} color={c.text} maxLines={1} shrink>
            {conversation.kind === "dm" && conversation.peer ? shownName(conversation.peer, conversation.title) : conversation.title}
          </text>
          {muted ? <Icon icon={glyph("bell-slash")} size={13} color={c.textWeaker} /> : null}
          <box grow={1} />
          {conversation.last ? (
            <text {...TEXT.listDetail} size={13} color={c.textWeaker} nowrap shrink={false}>
              {shortTime(conversation.last.at)}
            </text>
          ) : null}
        </row>
        <row gap={8} align="center">
          {callsOn && conversation.call ? (
            <row gap={4} align="center" shrink={false}>
              <Icon icon={glyph("phone-call")} size={13} color={c.ok} />
              <text {...TEXT.listDetail} size={14} color={c.ok} nowrap>
                {tPlural("messages.phone.inCall", conversation.call.participants)}
              </text>
            </row>
          ) : (
            <text {...TEXT.listDetail} size={15} color={bold ? c.text : c.textMuted} maxLines={1} grow={1} shrink>
              {preview(conversation, meId, t, tPlural)}
            </text>
          )}
          <Unread conversation={conversation} />
        </row>
      </col>
    </row>
  );
}

function RequestRow({ request, incoming }: { request: SocialContact; incoming: boolean }) {
  const t = useT();
  const c = useRn();
  const [busy, setBusy] = useState(false);
  const answer = (accept: boolean) => {
    tapLight();
    setBusy(true);
    void socialCall("social.respondFriend", { personId: request.id, accept })
      .then((r) => {
        if (accept && r.relation === "friend") notifySuccess();
      })
      .catch((e: unknown) => void phoneSheet({ title: t("messages.phone.failed"), message: errorText(e), actions: [], cancel: t("common.gotIt"), alert: true }))
      .finally(() => setBusy(false));
  };
  const cancel = () => {
    tapLight();
    setBusy(true);
    void socialCall("social.cancelFriendRequest", { personId: request.id }).finally(() => setBusy(false));
  };
  const who = (
    <row h={ROW_H} gap={12} align="center" w="full">
      <PersonAvatar id={request.id} name={request.name} src={request.avatarUrl} size={AVATAR} />
      <col grow={1} minW={0}>
        <text {...TEXT.listTitle} color={c.text} maxLines={1}>
          {shownName(request)}
        </text>
        <text {...TEXT.listDetail} color={c.textMuted} maxLines={1}>
          {incoming ? t("messages.phone.wantsToBeFriends", { handle: request.handle }) : t("messages.phone.requestPending", { name: firstName(request.name) })}
        </text>
      </col>
      {busy ? <Spinner color={c.textMuted} /> : incoming ? null : <Button id={`phone-messages-request-cancel-${request.handle}`} size="sm" label={t("mobile.common.cancel")} onPress={cancel} />}
    </row>
  );
  // An incoming request's answers go on their own line under the name, so a name never gives way to them.
  if (!incoming) return <col id={`phone-messages-request-${request.handle}`} w="full">{who}</col>;
  return (
    <col id={`phone-messages-request-${request.handle}`} w="full" pb={8}>
      {who}
      {busy ? null : (
        <row gap={8} pl={AVATAR + 12}>
          <Button id={`phone-messages-request-accept-${request.handle}`} size="sm" variant="primary" label={t("messages.requests.accept")} onPress={() => answer(true)} />
          <Button id={`phone-messages-request-decline-${request.handle}`} size="sm" label={t("messages.requests.decline")} onPress={() => answer(false)} />
        </row>
      )}
    </col>
  );
}

function TeamBlock({ team, selected }: { team: SocialCommunity; selected: string | null }) {
  const t = useT();
  const c = useRn();
  const anchor = `phone-messages-team-${team.id.replace(/[^\w-]/gu, "_")}`;
  const menu = () => {
    const admin = team.role !== "member";
    void phoneMenu(
      anchor,
      [
        { id: "browse", label: t("messages.list.browseChannels"), icon: "number" },
        ...(admin ? [{ id: "invite", label: t("messages.phone.inviteLink"), icon: "link" }] : []),
        { id: "notify", label: t("messages.phone.notifications"), icon: "bell" },
        { id: "leave", label: t("messages.phone.leaveTeam"), destructive: true, separatorBefore: true },
      ],
      t("mobile.common.cancel"),
    ).then(async (picked) => {
      if (picked === "browse") messagesPage.set({ name: "browse", communityId: team.id });
      if (picked === "invite") await shareTeamInvite(team.id, t);
      if (picked === "notify") await pickNotify({ communityId: team.id }, team.notify, t);
      if (picked === "leave") {
        const sure = await phoneSheet({ title: t("messages.phone.leaveTeamTitle", { name: team.name }), actions: [{ id: "leave", label: t("messages.phone.leaveTeam") }], destructive: "leave", cancel: t("mobile.common.cancel"), alert: true });
        if (sure === "leave") await socialCall("social.leaveCommunity", { communityId: team.id }).catch(() => undefined);
      }
    });
  };
  return (
    <col w="full" mb={6}>
      <row id={anchor} role="button" label={team.name} focusable h={44} gap={10} align="center" {...PRESS} onPress={menu}>
        <TeamAvatar id={team.id} name={team.name} size={28} />
        <text {...TEXT.listTitle} color={c.text} maxLines={1} grow={1} shrink>
          {team.name}
        </text>
        <Icon icon={glyph("ellipsis")} size={18} color={c.textMuted} />
      </row>
      {team.channels.map((channel) => (
        <ChannelRow key={channel.id} channel={channel} selected={selected === channel.id} />
      ))}
      <row id={`${anchor}-browse`} role="button" label={t("messages.list.browseChannels")} focusable h={38} pl={38} gap={8} align="center" {...PRESS} onPress={() => messagesPage.set({ name: "browse", communityId: team.id })}>
        <Icon icon={glyph("plus")} size={14} color={c.textWeaker} />
        <text {...TEXT.listDetail} color={c.textWeaker} maxLines={1}>
          {t("messages.list.browseChannels")}
        </text>
      </row>
    </col>
  );
}

function ChannelRow({ channel, selected }: { channel: SocialConversation; selected: boolean }) {
  const callsOn = useCallsAvailable();
  const c = useRn();
  const bold = channel.unread > 0 || channel.mentioned;
  return (
    <row
      id={`phone-messages-row-${channel.id.replace(/[^\w-]/gu, "_")}`}
      role="button"
      label={`#${channel.title}`}
      selected={selected}
      focusable
      h={40}
      mx={-10}
      pl={48}
      pr={10}
      gap={8}
      align="center"
      radius={radius.xl}
      fill={rowFill(selected, c)}
      {...PRESS}
      onPress={() => openConversation(channel.id)}
    >
      <ChannelGlyph size={15} isPrivate={channel.private} color={bold ? c.text : c.textMuted} />
      <text {...TEXT.listDetail} size={16} weight={bold ? 700 : 500} color={bold || selected ? c.text : c.textMuted} maxLines={1} grow={1} shrink>
        {channel.title}
      </text>
      {callsOn && channel.call ? <Icon icon={glyph("phone-call")} size={13} color={c.ok} /> : null}
      <Unread conversation={channel} />
    </row>
  );
}

// ── Shared actions ──────────────────────────────────────────────────────────────────────────────

export async function shareTeamInvite(communityId: string, t: ReturnType<typeof useT>) {
  try {
    const invite = await socialCall("social.createInvite", { communityId, clientId: newClientId() });
    __native.post(JSON.stringify({ cmd: "share", text: invite.url }));
  } catch (e) {
    void phoneSheet({ title: t("messages.phone.failed"), message: errorText(e), actions: [], cancel: t("common.gotIt"), alert: true });
  }
}

export async function pickNotify(target: { conversationId?: string; communityId?: string }, current: SocialConversation["notify"], t: ReturnType<typeof useT>) {
  const picked = await phoneSheet({
    title: t("messages.phone.notifications"),
    actions: (["all", "mentions", "none"] as const).map((level) => ({ id: level, label: `${t(`messages.phone.notify.${level}`)}${level === current ? "  ✓" : ""}` })),
    cancel: t("mobile.common.cancel"),
  });
  if (picked === "all" || picked === "mentions" || picked === "none") await socialCall("social.setNotify", { ...target, notify: picked }).catch(() => undefined);
}

// ── Pages ───────────────────────────────────────────────────────────────────────────────────────

function useCall<T>() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const run = async (fn: () => Promise<T>): Promise<T | undefined> => {
    setBusy(true);
    setError(null);
    try {
      return await fn();
    } catch (e) {
      setError(errorText(e));
      return undefined;
    } finally {
      setBusy(false);
    }
  };
  return { busy, error, setError, run };
}

function PersonCard({ person, children }: { person: { id: string; name: string; handle: string; avatarUrl: string | null }; children?: ReactNode }) {
  const c = useRn();
  return (
    // What can be done with the person goes under their name, so the name is never cut short for a button.
    <col w="full" py={10} px={12} gap={8} radius={radius["2xl"]} fill={c.surfaceInset}>
      <row w="full" gap={12} align="center">
        <PersonAvatar id={person.id} name={person.name} src={person.avatarUrl} size={AVATAR} />
        <col grow={1} minW={0}>
          <text {...TEXT.listTitle} color={c.text} maxLines={1}>
            {shownName(person)}
          </text>
          <text {...TEXT.listDetail} color={c.textMuted} maxLines={1}>
            @{person.handle}
          </text>
        </col>
      </row>
      {children ? (
        <row pl={AVATAR + 12} align="center">
          {children}
        </row>
      ) : null}
    </col>
  );
}

function AddFriendPage() {
  const t = useT();
  const c = useRn();
  const [handle, setHandle] = useState("");
  const [found, setFound] = useState<SocialContact | null | undefined>(undefined);
  // Their answer arrives with the contacts: once they accept, the found person reads as a friend.
  const friendsNow = useSocialContacts()?.friends;
  useEffect(() => {
    if (!found || found.relation === "friend") return;
    const now = friendsNow?.find((f) => f.id === found.id);
    if (now) setFound({ ...found, ...now, relation: "friend" });
  }, [friendsNow, found]);
  const [link, setLink] = useState<string | null>(null);
  const look = useCall<SocialContact | null>();
  const send = useCall<unknown>();
  useEffect(() => {
    void socialCall("social.friendInvite", {}).then((i) => setLink(i.url)).catch(() => undefined);
  }, []);
  const find = async () => {
    const h = normalizeSocialHandle(handle);
    if (!SOCIAL_HANDLE_PATTERN.test(h)) return look.setError(t("messages.addFriend.notFound"));
    const r = await look.run(() => socialCall("social.lookup", { handle: h }));
    setFound(r ?? null);
    if (r === null) look.setError(t("messages.addFriend.notFound"));
  };
  const request = async () => {
    if (!found) return;
    const r = (await send.run(() => socialCall("social.requestFriend", { personId: found.id }))) as { relation: SocialContact["relation"] } | undefined;
    if (r) {
      notifySuccess();
      setFound({ ...found, relation: r.relation });
    }
  };
  const inbox = useSocialInbox();
  const tPlural = useTPlural();
  const incoming = inbox?.incomingRequests ?? [];
  const outgoing = inbox?.outgoingRequests ?? [];
  // A request of theirs that leaves "Sent" without them becoming a friend (cancelled here, or declined) reads as none again.
  const sentSeen = useRef<string | null>(null);
  const foundSent = found ? outgoing.some((r) => r.id === found.id) : false;
  useEffect(() => {
    if (!found || !inbox) return;
    if (foundSent) {
      sentSeen.current = found.id;
      return;
    }
    if (sentSeen.current === found.id && found.relation === "outgoing" && !friendsNow?.some((f) => f.id === found.id)) {
      sentSeen.current = null;
      setFound({ ...found, relation: "none" });
    }
  }, [foundSent, found, inbox, friendsNow]);
  return (
    <col w="full" gap={14}>
      {incoming.length ? (
        <col w="full">
          <SectionLabel>{tPlural("messages.phone.requests", incoming.length)}</SectionLabel>
          {incoming.map((r) => (
            <RequestRow key={r.id} request={r} incoming />
          ))}
        </col>
      ) : null}
      {outgoing.length ? (
        <col w="full">
          <SectionLabel>{t("messages.phone.sentRequests")}</SectionLabel>
          {outgoing.map((r) => (
            <RequestRow key={r.id} request={r} incoming={false} />
          ))}
        </col>
      ) : null}
      {incoming.length || outgoing.length ? <Hairline space={4} /> : null}
      <SectionLabel>{t("messages.addFriend.byHandle")}</SectionLabel>
      <Field id="phone-messages-handle" value={handle} onChange={(v) => { setHandle(v); setFound(undefined); look.setError(null); }} placeholder={t("messages.phone.handlePlaceholder")} onSubmit={() => void find()} trailing={look.busy ? <Spinner color={c.textMuted} size={16} /> : undefined} />
      {found ? (
        <PersonCard person={found}>
          {/* Friendship first, as on the desktop: someone you share a group with can be messaged and still be asked. */}
          <row gap={8} align="center" wrap>
            {found.relation === "outgoing" ? (
              <text {...TEXT.listDetail} color={c.textMuted}>{t("messages.phone.requested")}</text>
            ) : found.relation === "incoming" ? (
              <Button id="phone-messages-found-accept" size="sm" variant="primary" label={t("messages.requests.accept")} onPress={() => void socialCall("social.respondFriend", { personId: found.id, accept: true }).then((r) => setFound({ ...found, relation: r.relation }))} />
            ) : found.relation === "none" ? (
              <Button id="phone-messages-found-request" size="sm" variant="primary" busy={send.busy} label={t("messages.addFriend.send")} onPress={() => void request()} />
            ) : null}
            {found.canMessage ? (
              <Button id="phone-messages-found-message" size="sm" variant={found.relation === "friend" ? "primary" : "secondary"} label={t("messages.phone.message")} onPress={() => void socialCall("social.openDm", { personId: found.id }).then((r) => openConversation(r.conversationId))} />
            ) : null}
          </row>
        </PersonCard>
      ) : (
        <Button id="phone-messages-find" variant="primary" label={t("messages.phone.find")} busy={look.busy} disabled={!handle.trim()} onPress={() => void find()} />
      )}
      {look.error || send.error ? <Note tone="danger">{look.error ?? send.error}</Note> : null}
      <Hairline space={12} />
      <SectionLabel>{t("messages.addFriend.yourLink")}</SectionLabel>
      <Note>{t("messages.addFriend.linkHint")}</Note>
      {link ? (
        <col w="full" gap={10}>
          <row w="full" h={44} px={14} align="center" radius={radius.xl} fill={c.pill}>
            <text {...TEXT.listDetail} color={c.text} maxLines={1} grow={1} shrink minW={0} selectable>
              {link}
            </text>
          </row>
          <row gap={8}>
          <Button id="phone-messages-link-copy" size="sm" label={t("messages.addFriend.copy")} onPress={() => void rune().clipboard.writeText(link).then(() => notifySuccess())} />
          <Button id="phone-messages-link-share" size="sm" label={t("messages.phone.share")} onPress={() => __native.post(JSON.stringify({ cmd: "share", text: link }))} />
          </row>
        </col>
      ) : (
        <Spinner color={c.textMuted} />
      )}
    </col>
  );
}

function NewGroupPage() {
  const t = useT();
  const c = useRn();
  const contacts = useSocialContacts();
  const [picked, setPicked] = useState<ReadonlySet<string>>(new Set());
  const [title, setTitle] = useState("");
  const create = useCall<{ conversationId: string; notAdded?: string[] }>();
  const action = useActionId();
  const friends = contacts?.friends ?? [];
  const toggle = (id: string) => {
    tapLight();
    setPicked((p) => {
      const next = new Set(p);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };
  const go = async () => {
    const r = await create.run(() => socialCall("social.createGroup", { memberIds: [...picked], ...(title.trim() ? { title: title.trim() } : {}), clientId: action.id() }));
    if (!r) return;
    action.done();
    openConversation(r.conversationId);
    tellNotAdded(r.notAdded, friends, t);
  };
  return (
    <col w="full" gap={12}>
      <Field id="phone-messages-group-title" value={title} onChange={setTitle} placeholder={t("messages.phone.groupNameOptional")} />
      <SectionLabel>{t("messages.phone.pickFriends")}</SectionLabel>
      {!contacts ? <Spinner color={c.textMuted} /> : friends.length === 0 ? <Note>{t("messages.phone.noFriendsYet")}</Note> : null}
      {friends.map((f) => (
        <row key={f.id} id={`phone-messages-pick-${f.handle}`} role="checkbox" selected={picked.has(f.id)} label={f.name} focusable h={56} gap={12} align="center" {...PRESS} onPress={() => toggle(f.id)}>
          <PersonAvatar id={f.id} name={f.name} src={f.avatarUrl} size={36} presence={f.presence} ring={c.background} />
          <col grow={1} minW={0}>
            <text {...TEXT.listTitle} color={c.text} maxLines={1}>
              {f.nickname ?? f.name}
            </text>
            <text {...TEXT.listDetail} color={c.textMuted} maxLines={1}>
              @{f.handle}
            </text>
          </col>
          <box w={24} h={24} radius={radius.full} border={picked.has(f.id) ? undefined : c.borderStrong} borderWidth={1.5} fill={picked.has(f.id) ? c.accent : undefined} center>
            {picked.has(f.id) ? <Icon icon={glyph("check")} size={14} color={c.accentForeground} /> : null}
          </box>
        </row>
      ))}
      <Button id="phone-messages-group-create" variant="primary" label={picked.size === 1 && !title.trim() ? t("messages.phone.message") : t("messages.phone.createGroup")} busy={create.busy} disabled={picked.size === 0} onPress={() => {
        // One friend and no name is a direct message; a name makes it a group, even with one friend.
        if (picked.size === 1 && !title.trim()) {
          const id = [...picked][0]!;
          void create.run(() => socialCall("social.openDm", { personId: id })).then((r) => r && openConversation(r.conversationId));
        } else void go();
      }} />
      {create.error ? <Note tone="danger">{create.error}</Note> : null}
    </col>
  );
}

function JoinTeamPage() {
  const t = useT();
  const [code, setCode] = useState("");
  const [error, setError] = useState<string | null>(null);
  // A pasted link (or code) opens the invite page: who or what it is, and one press to join.
  const check = () => {
    const found = inviteCodeOf(code);
    if (found) messagesPage.set({ name: "invite", code: found });
    else setError(t("messages.profile.invite.failedTitle"));
  };
  return (
    <col w="full" gap={14}>
      <Note>{t("messages.phone.joinHint")}</Note>
      <Field id="phone-messages-invite" value={code} onChange={(v) => { setCode(v); setError(null); }} placeholder={t("messages.phone.invitePlaceholder")} onSubmit={check} />
      <Button id="phone-messages-invite-check" variant="primary" label={t("messages.phone.continue")} disabled={!code.trim()} onPress={check} />
      {error ? <Note tone="danger">{error}</Note> : null}
      <Hairline space={12} />
      <FootRow id="phone-messages-join-new-team" icon="plus" label={t("messages.phone.newTeam")} onPress={() => messagesPage.set({ name: "new-team" })} />
    </col>
  );
}

/** One press: counted, joined or added, and the person lands in the conversation it leads to. */
async function acceptInvite(code: string, preview: SocialInvitePreview): Promise<SocialInvitePreview & { conversationId?: string }> {
  const kind = inviteEventKind(preview);
  recordInviteStep("invite/accept", kind);
  const accepted = await socialCall("social.acceptInvite", { code });
  recordInviteStep("invite/join", kind);
  answerPendingInvite(code);
  return accepted;
}

/** An invite: who or what (friend, group, Team), the primary answer, and Not now (which drops it). */
function InvitePage({ code }: { code: string }) {
  const t = useT();
  const tPlural = useTPlural();
  const c = useRn();
  const [preview, setPreview] = useState<SocialInvitePreview | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const act = useCall<SocialInvitePreview & { conversationId?: string }>();
  const contacts = useSocialContacts();
  useEffect(() => {
    let live = true;
    void socialCall("social.previewInvite", { code }).then((p) => live && setPreview(p), (e: unknown) => live && setFailed(errorText(e)));
    return () => void (live = false);
  }, [code]);
  const notNow = () => {
    answerPendingInvite(code);
    messagesPage.set({ name: "list" });
  };
  const accept = async () => {
    if (!preview) return;
    const r = await act.run(() => acceptInvite(code, preview));
    if (!r) return;
    notifySuccess();
    if (r.conversationId) openConversation(r.conversationId);
    else if (r.kind === "friend") setPreview(r);
    else messagesPage.set({ name: "list" });
  };
  const dm = useCall<{ conversationId: string }>();
  const message = async (personId: string) => {
    const r = await dm.run(() => socialCall("social.openDm", { personId }));
    if (!r) return;
    answerPendingInvite(code);
    openConversation(r.conversationId);
  };
  if (failed) {
    return (
      <col w="full" gap={14}>
        <text {...TEXT.listTitle} color={c.text}>{t("messages.profile.invite.failedTitle")}</text>
        <Note>{failed}</Note>
        <Button id="phone-messages-invite-dismiss" label={t("messages.profile.invite.done")} onPress={notNow} />
      </col>
    );
  }
  if (!preview) return <Spinner color={c.textMuted} />;
  let art: ReactNode;
  let title: string;
  let sub: string;
  let body: string;
  let primary: { id: string; label: string; run: () => void } | null = null;
  let declinable = true;
  if (preview.kind === "friend") {
    const person = preview.person;
    const relation = contacts?.friends.some((f) => f.id === person.id) ? "friend" : preview.relation;
    art = <PersonAvatar id={person.id} name={person.name} src={person.avatarUrl} size={72} />;
    title = person.name;
    sub = `@${person.handle}`;
    body = relation === "self" ? t("messages.profile.invite.yours") : relation === "friend" ? t("messages.profile.invite.friends", { name: person.name }) : relation === "outgoing" ? t("messages.profile.invite.requested", { name: person.name }) : relation === "blocked" ? t("messages.profile.invite.blocked", { name: person.name }) : t("messages.profile.invite.friendBody", { name: person.name });
    if (relation === "friend") primary = { id: "phone-messages-invite-message", label: t("messages.profile.card.message"), run: () => void message(person.id) };
    else if (relation === "none" || relation === "incoming") primary = { id: "phone-messages-invite-accept", label: t("messages.profile.card.addFriend"), run: () => void accept() };
    declinable = relation === "none" || relation === "incoming";
  } else if (preview.kind === "group") {
    const group = preview.group;
    title = group.title || t("messages.profile.invite.groupUntitled");
    art = <GroupAvatar src={group.iconUrl} size={72} />;
    sub = tPlural("messages.members", group.memberCount);
    body = preview.joined ? t("messages.profile.invite.groupJoined") : preview.from ? t("messages.profile.invite.groupFrom", { name: preview.from.name }) : t("messages.profile.invite.groupBody");
    primary = { id: "phone-messages-invite-join", label: preview.joined ? t("messages.phone.open") : t("messages.profile.invite.joinGroup"), run: () => void accept() };
    declinable = !preview.joined;
  } else {
    const team = preview.community;
    title = team.name;
    art = <TeamAvatar id={team.id} name={team.name} src={team.iconUrl} size={72} />;
    sub = tPlural("messages.members", team.memberCount);
    body = preview.joined ? t("messages.profile.invite.teamJoined") : preview.from ? t("messages.profile.invite.teamFrom", { name: preview.from.name }) : t("messages.profile.invite.teamBody");
    primary = { id: "phone-messages-invite-join", label: preview.joined ? t("messages.phone.open") : t("messages.profile.invite.join"), run: () => void accept() };
    declinable = !preview.joined;
  }
  return (
    <col id="phone-messages-invite-card" w="full" gap={16} align="center" pt={8}>
      {art}
      <col w="full" gap={2} align="center">
        <text {...rt(22, 700, -0.4, 28)} color={c.text} textAlign="center" maxLines={2}>{title}</text>
        <text {...TEXT.listDetail} color={c.textMuted} textAlign="center" maxLines={1}>{sub}</text>
      </col>
      <text {...TEXT.listDetail} size={15} color={c.text} textAlign="center">{body}</text>
      {act.error || dm.error ? <Note tone="danger">{act.error ?? dm.error}</Note> : null}
      <col w="full" gap={8}>
        {primary ? <Button id={primary.id} variant="primary" w="full" label={primary.label} busy={act.busy || dm.busy} onPress={primary.run} /> : null}
        {declinable ? <Button id="phone-messages-invite-not-now" w="full" label={t("messages.profile.invite.notNow")} disabled={act.busy} onPress={notNow} /> : <Button id="phone-messages-invite-done" w="full" label={t("messages.profile.invite.done")} onPress={notNow} />}
      </col>
    </col>
  );
}

function NewTeamPage() {
  const t = useT();
  const [name, setName] = useState("");
  const create = useCall<{ communityId: string; conversationId: string }>();
  const action = useActionId();
  const go = async () => {
    const r = await create.run(() => socialCall("social.createCommunity", { name: name.trim(), clientId: action.id() }));
    if (r) action.done();
    if (r) openConversation(r.conversationId);
  };
  return (
    <col w="full" gap={14}>
      <Note>{t("messages.phone.newTeamHint")}</Note>
      <Field id="phone-messages-team-name" value={name} onChange={setName} placeholder={t("messages.phone.teamName")} onSubmit={() => void go()} />
      <Button id="phone-messages-team-create" variant="primary" label={t("messages.phone.createTeam")} busy={create.busy} disabled={!name.trim()} onPress={() => void go()} />
      {create.error ? <Note tone="danger">{create.error}</Note> : null}
    </col>
  );
}

function SearchPage() {
  const t = useT();
  const c = useRn();
  const [query, setQuery] = useState("");
  const [hits, setHits] = useState<SocialSearchHit[] | null>(null);
  const [people, setPeople] = useState<Record<string, { name: string }>>({});
  const search = useCall<{ hits: SocialSearchHit[] }>();
  useEffect(() => {
    const q = query.trim();
    if (q.length < 2) {
      setHits(null);
      return;
    }
    const timer = setTimeout(() => {
      void search.run(() => socialCall("social.search", { query: q, limit: 30 })).then((r) => {
        if (!r) return;
        setHits(r.hits);
        setPeople((r as unknown as { people: Record<string, { name: string }> }).people ?? {});
      });
    }, 300);
    return () => clearTimeout(timer);
  }, [query]);
  return (
    <col w="full" gap={10}>
      <Field id="phone-messages-search-field" value={query} onChange={setQuery} placeholder={t("messages.phone.searchPlaceholder")} trailing={search.busy ? <Spinner color={c.textMuted} size={16} /> : undefined} />
      {search.error ? <Note tone="danger">{search.error}</Note> : null}
      {hits && hits.length === 0 ? <Note>{t("messages.phone.noResults")}</Note> : null}
      {(hits ?? []).map((hit) => (
        <SearchHitRow key={`${hit.conversationId}:${hit.message.seq}`} hit={hit} author={hit.message.authorId ? people[hit.message.authorId]?.name : undefined} />
      ))}
    </col>
  );
}

export function SearchHitRow({ hit, author, onOpen }: { hit: SocialSearchHit; author: string | undefined; onOpen?: () => void }) {
  const c = useRn();
  return (
    <col id={`phone-messages-hit-${hit.message.seq}`} role="button" label={peoplePlainText(hit.message.text)} focusable w="full" py={10} gap={3} {...PRESS} onPress={() => {
      jumpTo(hit.conversationId, hit.message.seq);
      openConversation(hit.conversationId);
      onOpen?.();
    }}>
      <row gap={8} align="center">
        <text {...TEXT.listDetail} weight={700} color={c.text} maxLines={1} shrink>
          {hit.conversationTitle}
        </text>
        <text {...TEXT.listDetail} size={13} color={c.textWeaker} nowrap>
          {shortTime(hit.message.createdAt)}
        </text>
      </row>
      <text {...TEXT.listDetail} color={c.textMuted} maxLines={3}>
        {author ? `${firstName(author)}: ` : ""}
        {peoplePlainText(hit.message.text)}
      </text>
    </col>
  );
}

function BrowsePage({ communityId, inbox }: { communityId: string; inbox: SocialInbox | undefined }) {
  const t = useT();
  const c = useRn();
  const team = inbox?.communities.find((x) => x.id === communityId);
  const [channels, setChannels] = useState<SocialConversation[] | null>(null);
  const [name, setName] = useState("");
  const [isPrivate, setPrivate] = useState(false);
  const load = useCall<{ channels: SocialConversation[] }>();
  const make = useCall<{ conversationId: string }>();
  const action = useActionId();
  const refresh = () => void load.run(() => socialCall("social.browseChannels", { communityId })).then((r) => r && setChannels(r.channels));
  useEffect(refresh, [communityId]);
  const admin = team && team.role !== "member";
  // Any script: the server's own rule, checked as the name is typed.
  const channelName = normalizeSocialChannelName(name);
  const nameOk = SOCIAL_CHANNEL_NAME_PATTERN.test(channelName);
  const create = async () => {
    const r = await make.run(() => socialCall("social.createChannel", { communityId, name: channelName, private: isPrivate, clientId: action.id() }));
    if (r) action.done();
    if (r) openConversation(r.conversationId);
  };
  return (
    <col w="full" gap={6}>
      {!channels ? <Spinner color={c.textMuted} /> : null}
      {(channels ?? []).map((ch) => (
        <row key={ch.id} id={`phone-messages-browse-${ch.title}`} h={58} gap={10} align="center">
          <ChannelGlyph size={16} isPrivate={ch.private} color={c.textMuted} />
          <col grow={1} minW={0}>
            <text {...TEXT.listTitle} color={c.text} maxLines={1}>{ch.title}</text>
            {ch.topic ? <text {...TEXT.listDetail} color={c.textMuted} maxLines={1}>{ch.topic}</text> : null}
          </col>
          {ch.joined ? (
            <Button id={`phone-messages-browse-open-${ch.title}`} size="sm" label={t("messages.phone.open")} onPress={() => openConversation(ch.id)} />
          ) : (
            <Button id={`phone-messages-browse-join-${ch.title}`} size="sm" variant="primary" label={t("messages.phone.join")} onPress={() => void socialCall("social.joinChannel", { conversationId: ch.id }).then(() => openConversation(ch.id))} />
          )}
        </row>
      ))}
      {load.error ? <Note tone="danger">{load.error}</Note> : null}
      {admin ? (
        <col w="full" gap={10} mt={10}>
          <Hairline space={8} />
          <SectionLabel>{t("messages.phone.newChannel")}</SectionLabel>
          <Field id="phone-messages-channel-name" value={name} onChange={setName} placeholder={t("messages.phone.channelName")} />
          <SettingsRow label={t("messages.phone.privateChannel")}>
            <Toggle id="phone-messages-channel-private" label={t("messages.phone.privateChannel")} value={isPrivate} onChange={setPrivate} />
          </SettingsRow>
          <Button id="phone-messages-channel-create" variant="primary" label={t("messages.phone.createChannel")} busy={make.busy} disabled={!nameOk} onPress={() => void create()} />
          {make.error ? <Note tone="danger">{make.error}</Note> : null}
        </col>
      ) : null}
    </col>
  );
}

/** Making the profile on the first open of Messages (a handle suggested from the account's name), and editing it later. */
function ProfilePage({ setup = false, showing = true }: { setup?: boolean; showing?: boolean }) {
  const t = useT();
  const c = useRn();
  const inbox = useSocialInbox();
  const me = inbox?.me ?? null;
  const { user } = useAuthSessionState();
  const [name, setName] = useState(me?.name ?? user?.name?.trim() ?? "");
  const [handle, setHandle] = useState(me?.handle ?? "");
  const [bio, setBio] = useState(me?.bio ?? "");
  const [status, setStatus] = useState(me?.status ?? "");
  const [showActive, setShowActive] = useState(me?.showActive ?? true);
  const [available, setAvailable] = useState<boolean | null>(null);
  const save = useCall<unknown>();
  const picture = useCall<string | null>();
  // A handle suggested from the name, as the desktop does.
  useEffect(() => {
    if (me || handle) return;
    const base = normalizeSocialHandle((user?.name ?? user?.email?.split("@")[0] ?? "").replace(/[^a-z0-9_]/giu, "")).slice(0, 20);
    if (base.length < 3) return;
    void socialCall("social.handleAvailable", { handle: base }).then((r) => setHandle(r.available ? base : (r.suggestion ?? base))).catch(() => undefined);
  }, []);
  useEffect(() => {
    const h = normalizeSocialHandle(handle);
    if (!SOCIAL_HANDLE_PATTERN.test(h) || h === me?.handle) {
      setAvailable(null);
      return;
    }
    const timer = setTimeout(() => void socialCall("social.handleAvailable", { handle: h }).then((r) => setAvailable(r.available)).catch(() => setAvailable(null)), 350);
    return () => clearTimeout(timer);
  }, [handle]);
  const h = normalizeSocialHandle(handle);
  const valid = SOCIAL_HANDLE_PATTERN.test(h) && name.trim().length > 0 && available !== false;
  const go = async () => {
    const r = await save.run(() => socialCall("social.setProfile", { handle: h, name: name.trim(), bio: bio.trim(), status: status.trim(), showActive }));
    if (r) {
      notifySuccess();
      if (!setup) messagesPage.set({ name: "list" });
    }
  };
  // Both drawers stay warm. Keep the draft, but detach the native inputs once the drawer
  // finishes closing: hiding their Rune parent alone can leave them over Settings.
  if (!showing) return null;
  return (
    <col w="full" gap={12}>
      {setup ? (
        <>
          <DrawerTitle>{t("messages.title")}</DrawerTitle>
          <text {...TEXT.emptyMessage} color={c.text} mt={8}>
            {t("messages.phone.setupTitle")}
          </text>
          <Note>{t("messages.phone.setupBody")}</Note>
        </>
      ) : null}
      {me ? (
        <row gap={14} align="center" mb={6}>
          <PersonAvatar id={me.id} name={me.name} src={me.avatarUrl} size={64} />
          <Button id="phone-messages-profile-picture" size="sm" label={t("messages.phone.changePicture")} busy={picture.busy} onPress={() => void picture.run(async () => {
            const id = await pickPicture();
            if (id) await socialCall("social.setProfile", { avatarAttachmentId: id });
            return id;
          })} />
        </row>
      ) : null}
      {picture.error ? <Note tone="danger">{picture.error}</Note> : null}
      <SectionLabel>{t("messages.phone.name")}</SectionLabel>
      <Field id="phone-messages-profile-name" value={name} onChange={setName} placeholder={t("messages.phone.name")} />
      <SectionLabel>{t("messages.phone.handle")}</SectionLabel>
      <Field
        id="phone-messages-profile-handle"
        value={handle}
        onChange={(v) => setHandle(v.replace(/\s+/gu, ""))}
        placeholder="@handle"
        error={available === false}
        trailing={available === true ? <Icon icon={glyph("check")} size={16} color={c.ok} /> : undefined}
      />
      {available === false ? <Note tone="danger">{t("messages.phone.handleTaken")}</Note> : <Note>{t("messages.phone.handleHint")}</Note>}
      {setup ? null : (
        <>
          <SectionLabel>{t("messages.phone.status")}</SectionLabel>
          <Field id="phone-messages-profile-status" value={status} onChange={setStatus} placeholder={t("messages.phone.statusPlaceholder")} />
          <SectionLabel>{t("messages.phone.bio")}</SectionLabel>
          <Field id="phone-messages-profile-bio" value={bio} onChange={setBio} placeholder={t("messages.phone.bioPlaceholder")} />
          <SettingsRow label={t("messages.phone.showActive")}>
            <Toggle id="phone-messages-profile-active" label={t("messages.phone.showActive")} value={showActive} onChange={setShowActive} />
          </SettingsRow>
        </>
      )}
      <Button id="phone-messages-profile-save" variant="primary" label={setup ? t("messages.phone.setupDone") : t("messages.phone.save")} busy={save.busy} disabled={!valid} onPress={() => void go()} />
      {save.error ? <Note tone="danger">{save.error}</Note> : null}
      {setup ? (
        <row mt={6}>
          <Button id="phone-messages-setup-stella" variant="ghost" label={t("messages.phone.backToStella")} onPress={() => openStella()} />
        </row>
      ) : null}
    </col>
  );
}

export { messagesNav };