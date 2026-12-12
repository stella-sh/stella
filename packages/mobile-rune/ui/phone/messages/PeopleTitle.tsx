import { memo, useEffect, useState, useSyncExternalStore, type ReactNode } from "react";
import { peoplePlainText } from "../../../../desktop-rune/ui/features/messages/people-text";
import type { SocialCommunity, SocialConversation, SocialInvite, SocialMember, SocialMessage, SocialPerson, SocialSearchHit } from "@stella/contracts/backend/social";
import { useT, useTPlural } from "@/shared/i18n";
import { Icon } from "../../../../desktop-rune/ui/kit";
import { alpha, layer, radius, useTokens } from "../../../../desktop-rune/ui/theme";
import { ChannelGlyph, GroupAvatar, PersonAvatar, PRESENCE_COLORS, TeamAvatar } from "../../../../desktop-rune/ui/features/messages/PersonAvatar";
import { socialCall, useSocialContacts, useSocialInbox, useSocialThread } from "../../../../desktop-rune/ui/features/messages/social-source";
import { shortTime } from "../../../../desktop-rune/ui/features/messages/time";
import { rune } from "../../../../desktop-rune/ui/chat/engine";
import { glyph } from "../icons";
import { phoneMenu, phoneSheet } from "../ask";
import { usePhoneInsets } from "../insets";
import { Button, errorText, Field, GlassCircle, Hairline, Note, PRESS, rt, SectionLabel, Spinner, tapLight, TEXT, useRn, notifySuccess, phoneGlass } from "../kit";
import { firstName, messagesPage, newClientId, openConversation, openStella, shownName } from "./state";
import { jumpTo } from "./jump";
import { pickNotify, pickPicture, SearchHitRow, shareTeamInvite, tellNotAdded } from "./ConversationsPanel";
import { phoneCalls, useActiveConversation } from "../calls/controller";
import { useCallsAvailable } from "./calls-available";
import { blockPerson, report } from "./safety";

// The top bar's middle over a conversation with people (as Stella's status pill is over her chat):
// who it is with; a tap opens the conversation's sheet (members, pins, search, notifications, the
// team's channels and its admin, leave, block and report).

let sheet: { conversationId: string; page: SheetPage } | null = null;
type SheetPage = "main" | "pins" | "search" | "members" | "add" | "invites";
const listeners = new Set<() => void>();
const setSheet = (next: typeof sheet) => {
  sheet = next;
  listeners.forEach((l) => l());
};
const subscribe = (l: () => void) => {
  listeners.add(l);
  return () => {
    listeners.delete(l);
  };
};
const useSheet = () => useSyncExternalStore(subscribe, () => sheet, () => sheet);
export const openConversationSheet = (conversationId: string, page: SheetPage = "main") => setSheet({ conversationId, page });

function useTeam(conversation: SocialConversation | null | undefined): SocialCommunity | undefined {
  const inbox = useSocialInbox();
  return conversation?.communityId ? inbox?.communities.find((c) => c.id === conversation.communityId) : undefined;
}

function Avatar({ conversation, size }: { conversation: SocialConversation; size: number }) {
  const c = useRn();
  if (conversation.kind === "channel")
    return (
      <box w={size} h={size} radius={radius.full} fill={c.surfaceInset} center>
        <ChannelGlyph size={Math.round(size * 0.5)} isPrivate={conversation.private} color={c.text} />
      </box>
    );
  if (conversation.kind === "group") return conversation.avatarUrl ? <PersonAvatar id={conversation.id} name={conversation.title} src={conversation.avatarUrl} size={size} /> : <GroupAvatar size={size} />;
  return <PersonAvatar id={conversation.peer?.id ?? conversation.id} name={conversation.title} src={conversation.peer?.avatarUrl ?? conversation.avatarUrl} size={size} presence={conversation.peer?.presence} ring={c.background} />;
}

export function useSubtitle(conversation: SocialConversation | null | undefined): string {
  const t = useT();
  const tPlural = useTPlural();
  const team = useTeam(conversation);
  if (!conversation) return "";
  if (conversation.kind === "dm") {
    const peer = conversation.peer;
    return peer?.status || (peer?.presence === "online" ? t("messages.presence.online") : peer?.presence === "idle" ? t("messages.presence.idle") : `@${peer?.handle ?? ""}`);
  }
  if (conversation.kind === "channel") return team?.name ?? "";
  return tPlural("messages.members", conversation.memberCount);
}

export const PeopleTitle = memo(function PeopleTitle({ conversationId, maxWidth }: { conversationId: string; maxWidth: number }) {
  const active = useActiveConversation();
  const callsOn = useCallsAvailable() && active !== conversationId;
  const t = useT();
  const tk = useTokens();
  const c = useRn();
  const thread = useSocialThread(conversationId);
  const conversation = thread?.conversation;
  const subtitle = useSubtitle(conversation);
  const g = phoneGlass(tk);
  if (!conversation) return null;
  return (
    <row maxW={maxWidth} align="center" gap={6}>
    <row id="phone-people-title" role="button" label={t("messages.phone.detailsFor", { name: conversation.title })} focusable maxW={Math.max(72, maxWidth - (callsOn && conversation.canSend ? 50 : 0))} h={44} pl={4} pr={14} gap={8} align="center" radius={22} {...g} {...PRESS} onPress={() => openConversationSheet(conversationId)}>
      <Avatar conversation={conversation} size={34} />
      <col minW={0} shrink>
        <text {...rt(15, 700, -0.3, 19)} color={c.text} maxLines={1}>
          {conversation.kind === "channel" ? `#${conversation.title}` : conversation.kind === "dm" && conversation.peer ? shownName(conversation.peer, conversation.title) : conversation.title}
        </text>
        {subtitle ? (
          <text {...rt(12, 500, 0, 15)} color={c.textMuted} maxLines={1}>
            {subtitle}
          </text>
        ) : null}
      </col>
    </row>
    {callsOn && conversation.canSend ? <GlassCircle id="phone-call-start" icon={glyph("phone-call")} iconSize={20} label={t(conversation.call ? "calls.join" : "calls.start")} onPress={() => phoneCalls.start(conversation)} /> : null}
    </row>
  );
});

const SHEET_ENTER = { y: 600, opacity: 0, dur: 0.38, bounce: 0.08 };
const SHEET_EXIT = { y: 600, opacity: 0, dur: 0.25, bounce: 0 };

/** The conversation's sheet, over everything: mounted once in the phone's chrome. */
export function ConversationSheetLayer() {
  const s = useSheet();
  const insets = usePhoneInsets();
  const tk = useTokens();
  const c = useRn();
  if (!s) return null;
  return (
    <col id="phone-people-sheet-layer" fixed inset={0} raise={layer.menu - 1} modal={{ clickOutside: false }} onDismiss={() => setSheet(null)}>
      <box absolute={{ left: 0, top: 0, right: 0, bottom: 0 }} fill="#00000066" enter={{ opacity: 0, dur: 0.25 }} exit={{ opacity: 0, dur: 0.2 }} onPress={() => setSheet(null)} />
      <col
        id="phone-people-sheet"
        role="dialog"
        absolute={{ left: 0, right: 0, bottom: 0, top: insets.top + 12 }}
        radius={radius["4xl"]}
        clip={radius["4xl"]}
        fill={tk.c.background}
        border={c.border}
        enter={SHEET_ENTER}
        exit={SHEET_EXIT}
        onPress={() => undefined}
      >
        <SheetBody conversationId={s.conversationId} page={s.page} bottom={insets.bottom} />
      </col>
    </col>
  );
}

function SheetBody({ conversationId, page, bottom }: { conversationId: string; page: SheetPage; bottom: number }) {
  const t = useT();
  const c = useRn();
  const thread = useSocialThread(conversationId);
  const conversation = thread?.conversation;
  const go = (next: SheetPage) => {
    tapLight();
    setSheet({ conversationId, page: next });
  };
  const titles: Record<SheetPage, string> = { main: "", pins: t("messages.header.pins"), search: t("messages.header.search"), members: t("messages.header.members"), add: t("messages.phone.addPeople"), invites: t("messages.phone.inviteLinks") };
  return (
    <col w="full" h="full">
      <row w="full" h={56} px={14} align="center" gap={8} shrink={false}>
        {page === "main" ? <box w={44} /> : <GlassCircle id="phone-people-sheet-back" icon={glyph("chevron-left")} label={t("mobile.common.back")} onPress={() => go("main")} />}
        <text {...rt(17, 700, -0.3, 22)} color={c.text} grow={1} textAlign="center" maxLines={1}>
          {titles[page]}
        </text>
        <GlassCircle id="phone-people-sheet-close" icon={glyph("xmark")} label={t("common.close")} onPress={() => setSheet(null)} />
      </row>
      <col key={page} w="full" grow={1} minH={0} scrollY px={20} pb={bottom + 24} enter={page === "main" ? undefined : { opacity: 0, x: 24, dur: 0.22, bounce: 0 }}>
        {!conversation ? (
          <Spinner color={c.textMuted} />
        ) : page === "main" ? (
          <MainPage conversation={conversation} go={go} />
        ) : page === "pins" ? (
          <PinsPage conversationId={conversationId} />
        ) : page === "search" ? (
          <InSearchPage conversation={conversation} />
        ) : page === "members" ? (
          <MembersPage conversation={conversation} go={go} />
        ) : page === "add" ? (
          <AddPeoplePage conversation={conversation} />
        ) : (
          <InvitesPage conversation={conversation} />
        )}
      </col>
    </col>
  );
}

function ActionTile({ id, icon, label, onPress }: { id: string; icon: Parameters<typeof glyph>[0]; label: string; onPress: () => void }) {
  const c = useRn();
  return (
    <col id={id} role="button" label={label} focusable grow={1} h={66} gap={6} center radius={radius["2xl"]} fill={c.surfaceInset} {...PRESS} onPress={onPress}>
      <Icon icon={glyph(icon)} size={20} color={c.text} />
      <text {...rt(12, 600, 0, 15)} color={c.text} maxLines={1}>
        {label}
      </text>
    </col>
  );
}

function Row({ id, icon, label, detail, danger, onPress }: { id: string; icon?: Parameters<typeof glyph>[0]; label: string; detail?: string; danger?: boolean; onPress: () => void }) {
  const c = useRn();
  return (
    <row id={id} role="button" label={label} focusable minH={50} gap={12} align="center" {...PRESS} onPress={onPress}>
      {icon ? <Icon icon={glyph(icon)} size={19} color={danger ? c.danger : c.text} /> : null}
      <text {...rt(17, 500, -0.3, 22)} color={danger ? c.danger : c.text} grow={1} maxLines={1}>
        {label}
      </text>
      {detail ? (
        <text {...rt(15, 500, -0.2, 20)} color={c.textMuted} maxLines={1}>
          {detail}
        </text>
      ) : null}
    </row>
  );
}

const fail = (t: ReturnType<typeof useT>) => (e: unknown) => void phoneSheet({ title: t("messages.phone.failed"), message: errorText(e), actions: [], cancel: t("common.gotIt"), alert: true });

function MainPage({ conversation, go }: { conversation: SocialConversation; go: (p: SheetPage) => void }) {
  const callsOn = useCallsAvailable();
  const t = useT();
  const tPlural = useTPlural();
  const c = useRn();
  const team = useTeam(conversation);
  const subtitle = useSubtitle(conversation);
  const peer = conversation.peer;
  const [title, setTitle] = useState(conversation.title);
  const admin = team ? team.role !== "member" : true;
  const notifyLabel = t(`messages.phone.notify.${conversation.notify}`);
  const leave = async () => {
    const sure = await phoneSheet({ title: conversation.kind === "channel" ? t("messages.phone.leaveChannelTitle", { name: conversation.title }) : t("messages.phone.leaveGroupTitle"), actions: [{ id: "leave", label: t("messages.phone.leave") }], destructive: "leave", cancel: t("mobile.common.cancel"), alert: true });
    if (sure !== "leave") return;
    await socialCall("social.leave", { conversationId: conversation.id }).then(() => {
      setSheet(null);
      openStella();
    }, fail(t));
  };
  return (
    <col w="full" gap={4}>
      <col w="full" align="center" gap={6} pt={4} pb={14}>
        <Avatar conversation={conversation} size={76} />
        <text {...rt(24, 700, -0.6, 30)} color={c.text} textAlign="center" maxLines={2}>
          {conversation.kind === "channel" ? `#${conversation.title}` : conversation.title}
        </text>
        {subtitle ? <text {...TEXT.listDetail} color={c.textMuted} textAlign="center">{subtitle}</text> : null}
        {conversation.kind === "channel" && conversation.topic ? <text {...TEXT.listDetail} color={c.textMuted} textAlign="center">{conversation.topic}</text> : null}
        {conversation.kind === "dm" && peer?.presence && peer.presence !== "offline" ? (
          <row gap={6} align="center">
            <box w={8} h={8} radius={radius.full} fill={PRESENCE_COLORS[peer.presence]} />
            <text {...rt(13, 500, 0, 17)} color={c.textMuted}>
              {peer.presence === "online" ? t("messages.presence.online") : t("messages.presence.idle")}
            </text>
          </row>
        ) : null}
      </col>
      <row w="full" gap={8}>
        <ActionTile id="phone-people-sheet-search" icon="search" label={t("messages.phone.searchShort")} onPress={() => go("search")} />
        <ActionTile id="phone-people-sheet-pins" icon="pin" label={t("messages.phone.pinsShort")} onPress={() => go("pins")} />
        {conversation.kind === "dm" ? null : <ActionTile id="phone-people-sheet-members" icon="people" label={t("messages.header.members")} onPress={() => go("members")} />}
        <ActionTile id="phone-people-sheet-notify" icon={conversation.notify === "none" ? "bell-slash" : "bell"} label={notifyLabel} onPress={() => void pickNotify({ conversationId: conversation.id }, conversation.notify, t)} />
      </row>
      {callsOn && conversation.canSend ? (
        <row id="phone-call-from-sheet" role="button" onPress={() => { setSheet(null); phoneCalls.start(conversation); }} w="full" mt={12} px={14} h={52} gap={10} align="center" radius={radius["2xl"]} fill={alpha(c.ok, 0.14)}>
          <Icon icon={glyph("phone-call")} size={16} color={c.ok} />
          <text {...TEXT.listDetail} color={c.text} grow={1}>
            {t(conversation.call ? "calls.join" : "calls.start")}
          </text>
        </row>
      ) : null}
      {team ? (
        <col w="full" mt={6}>
          <Hairline space={14} />
          <row gap={10} align="center" mb={6}>
            <TeamAvatar id={team.id} name={team.name} size={30} />
            <col grow={1} minW={0}>
              <text {...TEXT.listTitle} color={c.text} maxLines={1}>{team.name}</text>
              <text {...TEXT.listDetail} size={13} color={c.textMuted}>{tPlural("messages.members", team.memberCount)}</text>
            </col>
          </row>
          <SectionLabel>{t("messages.phone.channels")}</SectionLabel>
          {team.channels.map((ch) => (
            <row key={ch.id} id={`phone-people-sheet-channel-${ch.title}`} role="button" label={`#${ch.title}`} selected={ch.id === conversation.id} focusable h={44} mx={-10} px={10} gap={10} align="center" radius={radius.xl} fill={ch.id === conversation.id ? c.pill : undefined} {...PRESS} onPress={() => {
              setSheet(null);
              openConversation(ch.id);
            }}>
              <ChannelGlyph size={15} isPrivate={ch.private} color={c.textMuted} />
              <text {...TEXT.listDetail} size={16} weight={600} color={c.text} grow={1} maxLines={1}>{ch.title}</text>
              {ch.unread > 0 ? <text {...rt(13, 700, 0, 16)} color={c.danger}>{String(ch.unread)}</text> : null}
            </row>
          ))}
          <Row id="phone-people-sheet-browse" icon="plus" label={t("messages.list.browseChannels")} onPress={() => {
            setSheet(null);
            messagesPage.open({ name: "browse", communityId: team.id });
          }} />
          {admin ? <Row id="phone-people-sheet-invite" icon="link" label={t("messages.phone.inviteLink")} onPress={() => void shareTeamInvite(team.id, t)} /> : null}
          {admin ? <Row id="phone-people-sheet-invites" icon="list" label={t("messages.phone.inviteLinks")} onPress={() => go("invites")} /> : null}
          {admin ? <Row id="phone-people-sheet-team-picture" icon="photo" label={t("messages.phone.teamPicture")} onPress={() => void pickPicture().then((id) => void (id ? socialCall("social.updateCommunity", { communityId: team.id, iconAttachmentId: id }).then(() => notifySuccess()) : undefined), fail(t))} /> : null}
          <Row id="phone-people-sheet-team-notify" icon="bell" label={t("messages.phone.teamNotifications")} detail={t(`messages.phone.notify.${team.notify}`)} onPress={() => void pickNotify({ communityId: team.id }, team.notify, t)} />
        </col>
      ) : null}
      {conversation.kind === "group" && conversation.canSend ? (
        <col w="full" gap={8} mt={6}>
          <Hairline space={12} />
          <SectionLabel>{t("messages.phone.groupName")}</SectionLabel>
          <Field id="phone-people-sheet-rename" value={title} onChange={setTitle} placeholder={t("messages.phone.groupName")} onSubmit={() => void socialCall("social.updateGroup", { conversationId: conversation.id, title: title.trim() }).then(() => notifySuccess(), fail(t))} />
          <Row id="phone-people-sheet-add" icon="person-plus" label={t("messages.phone.addPeople")} onPress={() => go("add")} />
          <Row id="phone-people-sheet-picture" icon="photo" label={t("messages.phone.changePicture")} onPress={() => void pickPicture().then((id) => void (id ? socialCall("social.updateGroup", { conversationId: conversation.id, avatarAttachmentId: id }).then(() => notifySuccess()) : undefined), fail(t))} />
        </col>
      ) : null}
      <Hairline space={14} />
      {conversation.kind === "dm" && peer ? (
        <>
          <Row id="phone-people-sheet-block" icon="nosign" label={t("messages.phone.blockName", { name: firstName(peer.name) })} danger onPress={() => void blockPerson(peer, t)} />
          <Row id="phone-people-sheet-report" icon="flag" label={t("messages.phone.reportName", { name: firstName(peer.name) })} danger onPress={() => void report({ kind: "person", personId: peer.id }, peer, t)} />
        </>
      ) : null}
      {conversation.kind !== "dm" && conversation.canSend ? <Row id="phone-people-sheet-leave" icon="door-exit" label={conversation.kind === "channel" ? t("messages.phone.leaveChannel") : t("messages.phone.leaveGroup")} danger onPress={() => void leave()} /> : null}
      {team ? (
        <>
          <Row id="phone-people-sheet-leave-team" icon="door-exit" label={t("messages.phone.leaveTeam")} danger onPress={() => void phoneSheet({ title: t("messages.phone.leaveTeamTitle", { name: team.name }), actions: [{ id: "leave", label: t("messages.phone.leaveTeam") }], destructive: "leave", cancel: t("mobile.common.cancel"), alert: true }).then((r) => {
            if (r === "leave") void socialCall("social.leaveCommunity", { communityId: team.id }).then(() => (setSheet(null), openStella()), fail(t));
          })} />
          <Row id="phone-people-sheet-report-team" icon="flag" label={t("messages.phone.reportTeam")} danger onPress={() => void report({ kind: "community", communityId: team.id }, undefined, t)} />
        </>
      ) : null}
      <Note>{t("messages.phone.notInThisBuild")}</Note>
    </col>
  );
}

function MessageLine({ m, people, onPress }: { m: SocialMessage; people: Record<string, SocialPerson>; onPress: () => void }) {
  const c = useRn();
  const author = m.authorId ? people[m.authorId] : undefined;
  return (
    <row id={`phone-people-pin-${m.seq}`} role="button" label={m.text} focusable w="full" py={10} gap={10} align="start" {...PRESS} onPress={onPress}>
      <PersonAvatar id={author?.id ?? "x"} name={author?.name ?? "?"} src={author?.avatarUrl} size={28} />
      <col grow={1} minW={0} gap={2}>
        <row gap={6}>
          <text {...rt(14, 700, -0.1, 18)} color={c.text} maxLines={1} shrink>{author?.name ?? ""}</text>
          <text {...rt(12, 500, 0, 18)} color={c.textWeaker}>{shortTime(m.createdAt)}</text>
        </row>
        <text {...TEXT.listDetail} color={c.textMuted} maxLines={4}>{peoplePlainText(m.text) || m.attachments[0]?.name || ""}</text>
      </col>
    </row>
  );
}

function PinsPage({ conversationId }: { conversationId: string }) {
  const t = useT();
  const c = useRn();
  const [pins, setPins] = useState<{ messages: SocialMessage[]; people: Record<string, SocialPerson> } | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    void socialCall("social.pins", { conversationId }).then(setPins, (e: unknown) => setError(errorText(e)));
  }, [conversationId]);
  if (error) return <Note tone="danger">{error}</Note>;
  if (!pins) return <Spinner color={c.textMuted} />;
  if (pins.messages.length === 0) return <Note>{t("messages.phone.noPins")}</Note>;
  return (
    <col w="full">
      {pins.messages.map((m) => (
        <MessageLine key={m.seq} m={m} people={pins.people} onPress={() => {
          jumpTo(conversationId, m.seq);
          setSheet(null);
        }} />
      ))}
    </col>
  );
}

function InSearchPage({ conversation }: { conversation: SocialConversation }) {
  const t = useT();
  const c = useRn();
  const [query, setQuery] = useState("");
  const [result, setResult] = useState<{ hits: SocialSearchHit[]; people: Record<string, SocialPerson> } | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    const q = query.trim();
    if (q.length < 2) return setResult(null);
    const timer = setTimeout(() => {
      setBusy(true);
      void socialCall("social.search", { query: q, conversationId: conversation.id, limit: 30 })
        .then(setResult, () => setResult({ hits: [], people: {} }))
        .finally(() => setBusy(false));
    }, 300);
    return () => clearTimeout(timer);
  }, [query, conversation.id]);
  return (
    <col w="full" gap={8}>
      <Field id="phone-people-sheet-search-field" value={query} onChange={setQuery} placeholder={t("messages.phone.searchIn", { name: conversation.title })} trailing={busy ? <Spinner color={c.textMuted} size={16} /> : undefined} />
      {result && result.hits.length === 0 ? <Note>{t("messages.phone.noResults")}</Note> : null}
      {(result?.hits ?? []).map((hit) => (
        <SearchHitRow key={hit.message.seq} hit={hit} author={hit.message.authorId ? result?.people[hit.message.authorId]?.name : undefined} onOpen={() => setSheet(null)} />
      ))}
    </col>
  );
}

function MembersPage({ conversation, go }: { conversation: SocialConversation; go: (p: SheetPage) => void }) {
  const t = useT();
  const c = useRn();
  const team = useTeam(conversation);
  const inbox = useSocialInbox();
  const [members, setMembers] = useState<SocialMember[] | null>(null);
  const [cursor, setCursor] = useState<string | null>(null);
  const scope = conversation.kind === "channel" && team ? { communityId: team.id } : { conversationId: conversation.id };
  const load = (from?: string) => void socialCall("social.members", { ...scope, limit: 100, ...(from ? { cursor: from } : {}) }).then((r) => {
    setMembers((prev) => [...(from ? (prev ?? []) : []), ...r.members]);
    setCursor(r.cursor);
  }, fail(t));
  useEffect(() => load(), [conversation.id]);
  const myRole = team?.role ?? "member";
  const admin = myRole !== "member";
  const meId = inbox?.me?.id;
  const act = async (m: SocialMember) => {
    if (m.id === meId) return;
    const items = [
      ...(m.canMessage ? [{ id: "message", label: t("messages.phone.message") }] : []),
      ...(m.relation === "none" ? [{ id: "friend", label: t("messages.list.addFriend") }] : []),
      ...(team && admin && m.role !== "owner" ? [{ id: m.role === "admin" ? "member" : "admin", label: m.role === "admin" ? t("messages.phone.makeMember") : t("messages.phone.makeAdmin"), separatorBefore: true }] : []),
      ...(team && admin && m.role !== "owner" ? [{ id: "kick", label: t("messages.phone.kick"), destructive: true }, { id: "ban", label: t("messages.phone.ban"), destructive: true }] : []),
      ...(!team && conversation.kind === "group" ? [{ id: "remove", label: t("messages.phone.removeFromGroup"), destructive: true }] : []),
      { id: "report", label: t("messages.phone.reportName", { name: firstName(m.name) }), destructive: true, separatorBefore: true },
    ];
    const picked = await phoneMenu(`phone-people-member-${m.handle}`, items, t("mobile.common.cancel"));
    if (picked === "message") await socialCall("social.openDm", { personId: m.id }).then((r) => (setSheet(null), openConversation(r.conversationId)), fail(t));
    if (picked === "friend") await socialCall("social.requestFriend", { personId: m.id }).then(() => notifySuccess(), fail(t));
    if ((picked === "admin" || picked === "member") && team) await socialCall("social.setRole", { communityId: team.id, personId: m.id, role: picked }).then(() => load(), fail(t));
    if ((picked === "kick" || picked === "ban") && team) await socialCall("social.kick", { communityId: team.id, personId: m.id, ban: picked === "ban" }).then(() => load(), fail(t));
    if (picked === "remove") await socialCall("social.removeMember", { conversationId: conversation.id, personId: m.id }).then(() => load(), fail(t));
    if (picked === "report") await report({ kind: "person", personId: m.id }, m, t);
  };
  return (
    <col w="full">
      {conversation.kind === "group" ? <Row id="phone-people-members-add" icon="person-plus" label={t("messages.phone.addPeople")} onPress={() => go("add")} /> : null}
      {conversation.kind === "group" && conversation.canSend && members?.some((m) => m.id === meId && m.role === "owner") ? <GroupLinkRow conversationId={conversation.id} /> : null}
      {!members ? <Spinner color={c.textMuted} /> : null}
      {(members ?? []).map((m) => (
        <row key={m.id} id={`phone-people-member-${m.handle}`} role="button" label={m.name} focusable h={56} gap={12} align="center" {...PRESS} onPress={() => void act(m)}>
          <PersonAvatar id={m.id} name={m.name} src={m.avatarUrl} size={36} presence={m.presence} ring={c.background} />
          <col grow={1} minW={0}>
            <text {...TEXT.listTitle} color={c.text} maxLines={1}>{m.id === meId ? `${m.name} (${t("messages.list.you")})` : shownName(m)}</text>
            <text {...TEXT.listDetail} size={14} color={c.textMuted} maxLines={1}>@{m.handle}{m.status ? ` · ${m.status}` : ""}</text>
          </col>
          {m.role !== "member" ? <text {...rt(12, 700, 0.3, 16)} color={c.textMuted}>{t(`messages.phone.role.${m.role}`)}</text> : null}
        </row>
      ))}
      {cursor ? <Button id="phone-people-members-more" label={t("messages.phone.more")} onPress={() => load(cursor)} /> : null}
    </col>
  );
}

function AddPeoplePage({ conversation }: { conversation: SocialConversation }) {
  const t = useT();
  const c = useRn();
  const contacts = useSocialContacts();
  const [picked, setPicked] = useState<ReadonlySet<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const add = () => {
    setBusy(true);
    void socialCall("social.addMembers", { conversationId: conversation.id, memberIds: [...picked] })
      .then((r) => {
        if (r.notAdded.length) tellNotAdded(r.notAdded, contacts?.friends ?? [], t);
        else notifySuccess();
        setSheet({ conversationId: conversation.id, page: "main" });
      }, fail(t))
      .finally(() => setBusy(false));
  };
  return (
    <col w="full" gap={6}>
      {(contacts?.friends ?? []).map((f) => (
        <row key={f.id} id={`phone-people-add-${f.handle}`} role="checkbox" selected={picked.has(f.id)} label={f.name} focusable h={54} gap={12} align="center" {...PRESS} onPress={() => setPicked((p) => {
          const next = new Set(p);
          if (next.has(f.id)) next.delete(f.id);
          else next.add(f.id);
          return next;
        })}>
          <PersonAvatar id={f.id} name={f.name} src={f.avatarUrl} size={34} />
          <text {...TEXT.listTitle} color={c.text} grow={1} maxLines={1}>{f.nickname ?? f.name}</text>
          <box w={22} h={22} radius={radius.full} border={picked.has(f.id) ? undefined : c.borderStrong} borderWidth={1.5} fill={picked.has(f.id) ? c.accent : undefined} center>
            {picked.has(f.id) ? <Icon icon={glyph("check")} size={13} color={c.accentForeground} /> : null}
          </box>
        </row>
      ))}
      {contacts && contacts.friends.length === 0 ? <Note>{t("messages.phone.noFriendsYet")}</Note> : null}
      <Button id="phone-people-add-confirm" variant="primary" label={t("messages.phone.addPeople")} busy={busy} disabled={picked.size === 0} onPress={add} />
    </col>
  );
}

function InvitesPage({ conversation }: { conversation: SocialConversation }) {
  const t = useT();
  const c = useRn();
  const team = useTeam(conversation);
  const [invites, setInvites] = useState<SocialInvite[] | null>(null);
  const load = () => team && void socialCall("social.invites", { communityId: team.id }).then((r) => setInvites(r.invites), fail(t));
  useEffect(() => void load(), [team?.id]);
  if (!team) return null;
  const create = (maxUses?: number, expiresInMs?: number) => void socialCall("social.createInvite", { communityId: team.id, clientId: newClientId(), ...(maxUses ? { maxUses } : {}), ...(expiresInMs ? { expiresInMs } : {}) }).then(() => load(), fail(t));
  return (
    <col w="full" gap={8}>
      <row gap={8}>
        <Button id="phone-people-invites-new" size="sm" variant="primary" label={t("messages.phone.newInvite")} onPress={() => create()} />
        <Button id="phone-people-invites-new-day" size="sm" label={t("messages.phone.newInviteDay")} onPress={() => create(undefined, 86_400_000)} />
        <Button id="phone-people-invites-new-once" size="sm" label={t("messages.phone.newInviteOnce")} onPress={() => create(1)} />
      </row>
      {!invites ? <Spinner color={c.textMuted} /> : invites.length === 0 ? <Note>{t("messages.phone.noInvites")}</Note> : null}
      {(invites ?? []).map((inv) => (
        <row key={inv.code} id={`phone-people-invite-${inv.code}`} minH={56} gap={8} align="center">
          <col grow={1} minW={0}>
            <text {...TEXT.listDetail} color={c.text} maxLines={1} selectable>{inv.url}</text>
            <text {...rt(12, 500, 0, 16)} color={c.textMuted} maxLines={1}>
              {t("messages.phone.inviteUses", { uses: inv.uses, max: inv.maxUses ?? "∞" })}
              {inv.expiresAt ? ` · ${t("messages.phone.inviteExpires", { when: shortTime(inv.expiresAt) })}` : ""}
            </text>
          </col>
          <Button id={`phone-people-invite-copy-${inv.code}`} size="sm" label={t("messages.addFriend.copy")} onPress={() => void rune().clipboard.writeText(inv.url).then(() => notifySuccess())} />
          <Button id={`phone-people-invite-revoke-${inv.code}`} size="sm" label={t("messages.phone.revoke")} onPress={() => void socialCall("social.revokeInvite", { communityId: team.id, code: inv.code }).then(() => load(), fail(t))} />
        </row>
      ))}
    </col>
  );
}

export type { ReactNode };
/** A group's invite link, for its owner: make one (7 days), copy or share it, turn it off. */
function GroupLinkRow({ conversationId }: { conversationId: string }) {
  const t = useT();
  const [link, setLink] = useState<SocialInvite | null | undefined>(undefined);
  useEffect(() => {
    let live = true;
    const now = Date.now();
    void socialCall("social.invites", { groupId: conversationId }).then(
      (r) => live && setLink(r.invites.find((i) => (i.expiresAt === null || i.expiresAt > now) && (i.maxUses === null || i.uses < i.maxUses)) ?? null),
      () => live && setLink(null),
    );
    return () => void (live = false);
  }, [conversationId]);
  const press = async () => {
    if (link === undefined) return;
    if (!link) {
      const made = await socialCall("social.createInvite", { groupId: conversationId, expiresInMs: 7 * 24 * 60 * 60_000 }).catch(fail(t));
      if (made) (setLink(made), notifySuccess());
      return;
    }
    const picked = await phoneMenu("phone-people-group-link", [{ id: "copy", label: t("messages.addFriend.copy") }, { id: "share", label: t("messages.phone.share") }, { id: "off", label: t("messages.team.group.linkOff"), destructive: true, separatorBefore: true }], t("mobile.common.cancel"));
    if (picked === "copy") void rune().clipboard.writeText(link.url).then(() => notifySuccess());
    if (picked === "share") __native.post(JSON.stringify({ cmd: "share", text: link.url }));
    if (picked === "off") await socialCall("social.revokeInvite", { groupId: conversationId, code: link.code }).then(() => setLink(null), fail(t));
  };
  return <Row id="phone-people-group-link" icon="link" label={link ? t("messages.team.invite.link") : t("messages.team.group.linkMake")} detail={link ? link.url.replace(/^https?:\/\//u, "") : undefined} onPress={() => void press()} />;
}
