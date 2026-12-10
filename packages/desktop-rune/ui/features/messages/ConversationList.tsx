import { memo, useEffect, useMemo, useRef, useState } from "react";
import { rune } from "../../chat/engine";
import type { SocialCommunity, SocialConversation, SocialInbox } from "@stella/contracts/backend/social";
import { useLocale, useT, useTPlural } from "@/shared/i18n";
import { localeDir } from "@stella/contracts/locales";
import { DropdownMenu, Icon, IconButton, Icons, MenuItem } from "../../kit";
import { derive, fontSize, look, mixOklch, radius, useTokens, type Tokens } from "../../theme";
import { StellaCharacter } from "../../kit/StellaCharacter";
import { MessagesIcons } from "./icons";
import { ChannelGlyph, GroupAvatar, PersonAvatar, TeamAvatar } from "./PersonAvatar";
import { messagesNav } from "./messages-nav";
import { prefetchThread, useSocialInbox, useSocialInboxProblem } from "./social-source";
import { MyProfileButton, useNeedsProfile } from "./profile";
import { listTextDir, textDir } from "./text-dir";
import { TeamMenuButton } from "./team/TeamMenu";
import { messagesLinks } from "./messages-links";
import { groupTitleInText, handleBesideName, looksLikeStella, nameInText } from "./person-name";
import { peoplePlainText } from "./people-text";
import { attachmentPreview } from "./attachment-name";
import { newConversation } from "./NewConversationDialog";
import { useStellaRow } from "./stella-row";
import { CallMark, CallRailMark } from "../calls/CallMark";
import { systemText } from "./ConversationView";
import { messagesPanel, SWITCHER_SHORTCUT_LABEL } from "./search/panel-store";
import { EmoteGlyph } from "./emotes/EmoteParts";
import { SOCIAL_EMOTE_IN_TEXT } from "@stella/contracts/backend/social-emotes";

const TITLE = look(fontSize.md, 500, { lh: 1.3, em: -0.006 });
const PREVIEW = look(fontSize.sm, 400, { lh: 1.35 });
const PREVIEW_EMOTE = 16;
const META = look(fontSize.xs, 400, { lh: 1.3 });
const SECTION = look(fontSize.xs, 600, { lh: 1.3, em: 0.01 });
const ROW_H = 44;
const LIST_SCROLL_ID = "messages-list-scroll";
/** Set when a row of the list itself was pressed, so the list doesn't scroll to what is already under the pointer. */
let pickedInList = false;
const pick = (conversationId: string) => {
  pickedInList = true;
  messagesNav.select(conversationId);
};
const AVATAR = 28;

export const listLook = (t: Tokens) =>
  derive(t, "messages-list", (t) => ({
    hover: mixOklch(t.c.foreground, t.dark ? 6 : 4.5, "transparent"),
    selected: mixOklch(t.c.foreground, t.dark ? 10 : 7.5, "transparent"),
    badge: t.c.primary,
    badgeText: t.c.primaryForeground,
    quietBadge: mixOklch(t.c.foreground, t.dark ? 16 : 12, "transparent"),
    panel: t.dark ? mixOklch(t.c.foreground, 3.5, t.c.background) : mixOklch(t.c.foreground, 2.5, t.c.background),
    hairline: t.c.borderWeak,
    call: "#30a46c",
  }));

export function Badge({ count, quiet, mention }: { count: number; quiet?: boolean; mention?: boolean }) {
  const t = useTokens();
  const l = listLook(t);
  if (count <= 0 && !mention) return null;
  const label = mention ? "@" : count > 99 ? "99+" : String(count);
  return (
    <box h={18} minW={18} px={5} center radius={radius.full} fill={quiet ? l.quietBadge : l.badge} shrink={false}>
      <text size={fontSize.xs} weight={650} lineHeight={13} features="'tnum' 1" color={quiet ? t.c.textBase : l.badgeText} nowrap>
        {label}
      </text>
    </box>
  );
}

const withPrefix = (who: string, text: string) => (who ? `\u2068${who}\u2069: \u2068${text}\u2069` : text);

function previewLine(c: SocialConversation, meId: string | undefined, t: ReturnType<typeof useT>, tPlural: ReturnType<typeof useTPlural>): string {
  if (!c.last) return "";
  if (c.last.system) {
    const people = Object.fromEntries(Object.entries(c.last.names ?? {}).map(([id, name]) => [id, { name }]));
    return systemText(c.last, people, meId, t, c.kind);
  }
  const you = t("messages.list.you");
  // A sent message always has text or files, so a preview with neither is a deleted last message.
  return withPrefix(c.last.authorId === meId ? you : c.kind === "dm" ? "" : nameInText({ name: c.last.authorName, handle: c.last.authorHandle }, t("messages.someone")), c.last.attachments ? attachmentPreview(c.last.attachments, { photo: t("messages.photo"), files: (count) => tPlural("messages.search.attachments", count) }) : c.last.text.trim() ? peoplePlainText(c.last.text) : t("messages.deleted"));
}

/** A preview line; a custom emote the message carries draws small in place of its `:name:`. */
function PreviewText({ text, emotes, color }: { text: string; emotes: Record<string, string> | undefined; color: string }) {
  const uiDir = localeDir(useLocale());
  const parts = useMemo(() => {
    if (!emotes) return null;
    const out: Array<{ text: string } | { name: string; url: string }> = [];
    let at = 0;
    for (const match of text.matchAll(SOCIAL_EMOTE_IN_TEXT)) {
      const url = emotes[match[1]!];
      if (!url) continue;
      if (match.index > at) out.push({ text: text.slice(at, match.index) });
      out.push({ name: match[1]!, url });
      at = match.index + match[0].length;
    }
    if (out.length === 0) return null;
    if (at < text.length) out.push({ text: text.slice(at) });
    return out;
  }, [text, emotes]);
  if (!parts)
    return (
      <text {...PREVIEW} color={color} grow={1} shrink minW={0} nowrap truncate {...listTextDir(text, uiDir)}>
        {text}
      </text>
    );
  return (
    <row grow={1} shrink minW={0} align="center" clip={0} dir={textDir(text)} justify={(textDir(text) ?? uiDir) === uiDir ? "start" : "end"}>
      {parts.map((part, i) =>
        "url" in part ? (
          <box key={i} px={1} shrink={false}>
            <EmoteGlyph url={part.url} size={PREVIEW_EMOTE} label={`:${part.name}:`} />
          </box>
        ) : (
          <text key={i} {...PREVIEW} color={color} nowrap shrink minW={0} truncate>
            {part.text}
          </text>
        ),
      )}
    </row>
  );
}
/** One line of the list: a picture, a name and the last thing said. Stella's own row is drawn by the same piece. */
function Row({ id, label, selected, onPress, onHover, picture, title, beside, preview, previewEmotes, strong, trailing }: { id: string; label: string; selected: boolean; onPress: () => void; onHover?: (inside: boolean) => void; picture: React.ReactNode; title: string; beside?: React.ReactNode; preview: string; previewEmotes?: Record<string, string>; strong: boolean; trailing?: React.ReactNode }) {
  const uiDir = localeDir(useLocale());
  const tk = useTokens();
  const l = listLook(tk);
  return (
    <row id={id} role="button" selected={selected} label={label} focusable w="full" h={ROW_H} px={8} gap={10} align="center" radius={radius.lg} fill={selected ? l.selected : undefined} hover={selected ? l.selected : l.hover} hoverGroup focusRing={{ width: 2, offset: 0, color: tk.c.ring, radius: radius.lg }} onPress={onPress} onHover={onHover}>
      {picture}
      <col grow={1} minW={0}>
        <row w="full" align="center" gap={6}>
          <text {...TITLE} weight={strong ? 600 : 500} color={strong || selected ? tk.c.textStrong : tk.c.textBase} grow={1} shrink minW={0} nowrap truncate {...listTextDir(title, uiDir)}>
            {title}
          </text>
          {beside}
        </row>
        {preview ? (
          <row w="full" align="center" gap={8}>
            <PreviewText text={preview} emotes={previewEmotes} color={strong ? tk.c.textBase : tk.c.textWeak} />
            {trailing}
          </row>
        ) : null}
      </col>
      {preview ? null : trailing}
    </row>
  );
}

/** Stella, first under Direct messages: her chat's last line, her star working while she works, and replies you haven't seen. */
const StellaListRow = memo(function StellaListRow({ selected }: { selected: boolean }) {
  const t = useT();
  const tk = useTokens();
  const s = useStellaRow();
  const unread = selected ? 0 : s.unread;
  return (
    <Row
      id="messages-row-stella"
      label="Stella"
      selected={selected}
      onPress={() => messagesNav.close()}
      picture={
        <box w={AVATAR} h={AVATAR} center shrink={false}>
          <StellaCharacter size={24} state={s.working ? "working" : "idle"} eyeColor={tk.c.surfaceBase} />
        </box>
      }
      title="Stella"
      preview={s.text ? withPrefix(s.mine ? t("messages.list.you") : "", s.text) : ""}
      strong={unread > 0}
      trailing={<Badge count={unread} />}
    />
  );
});

const ConversationRow = memo(function ConversationRow({ c, selected, meId }: { c: SocialConversation; selected: boolean; meId: string | undefined }) {
  const t = useT();
  const tPlural = useTPlural();
  const tk = useTokens();
  const unread = c.notify === "none" ? 0 : c.unread;
  const guard = c.kind === "dm" ? handleBesideName(c.peer ?? undefined) : looksLikeStella(c.title) ? t("messages.list.groupTag") : null;
  return (
    <Row
      id={`messages-row-${c.id.replace(/[^\w-]/gu, "_")}`}
      label={c.title}
      selected={selected}
      onPress={() => pick(c.id)}
      onHover={(inside) => inside && prefetchThread(c.id)}
      picture={c.kind === "group" ? <GroupAvatar size={AVATAR} src={c.avatarUrl} /> : <PersonAvatar id={c.peer?.id ?? c.id} name={c.title} src={c.avatarUrl} size={AVATAR} presence={c.peer?.presence} ring={selected ? undefined : tk.c.background} />}
      title={c.title}
      beside={
        <>
          {guard ? (
            <text {...META} color={tk.c.textWeak} nowrap shrink={false}>
              {guard}
            </text>
          ) : null}
          {c.notify === "none" ? <Icon icon={MessagesIcons.BellOff} size={12} color={tk.c.textWeaker} /> : null}
          <CallMark conversation={c} />
        </>
      }
      preview={previewLine(c, meId, t, tPlural)}
      previewEmotes={c.last && !c.last.system ? c.last.emotes : undefined}
      strong={unread > 0 || c.mentioned}
      trailing={c.mentioned ? <Badge count={1} mention /> : <Badge count={unread} quiet={c.notify !== "all"} />}
    />
  );
});

const ChannelRow = memo(function ChannelRow({ c, selected }: { c: SocialConversation; selected: boolean }) {
  const uiDir = localeDir(useLocale());
  const tk = useTokens();
  const l = listLook(tk);
  const unread = c.notify === "none" ? 0 : c.unread;
  const strong = unread > 0 || c.mentioned;
  return (
    <row id={`messages-row-${c.id.replace(/[^\w-]/gu, "_")}`} role="button" selected={selected} label={c.title} focusable w="full" h={32} pl={12} pr={8} gap={8} align="center" radius={radius.md} fill={selected ? l.selected : undefined} hover={selected ? l.selected : l.hover} focusRing={{ width: 2, offset: 0, color: tk.c.ring, radius: radius.md }} onPress={() => pick(c.id)} onHover={(inside) => inside && prefetchThread(c.id)}>
      <ChannelGlyph size={14} isPrivate={c.private} color={strong || selected ? tk.c.textStrong : tk.c.textWeak} />
      <text {...TITLE} size={fontSize.base} weight={strong ? 600 : 450} color={strong || selected ? tk.c.textStrong : tk.c.textWeak} grow={1} shrink minW={0} nowrap truncate {...listTextDir(c.title, uiDir)}>
        {c.title}
      </text>
      <CallMark conversation={c} />
      {c.mentioned ? <Badge count={1} mention /> : <Badge count={unread} quiet={c.notify !== "all"} />}
    </row>
  );
});

function SectionLabel({ label }: { label: string }) {
  const tk = useTokens();
  return (
    <row w="full" h={30} pl={10} pr={4} align="center" mt={6}>
      <text {...SECTION} color={tk.c.textWeaker} nowrap>
        {label}
      </text>
    </row>
  );
}

function TeamBlock({ team, selectedId }: { team: SocialCommunity; selectedId: string | null }) {
  const uiDir = localeDir(useLocale());
  const tk = useTokens();
  const l = listLook(tk);
  const [open, setOpen] = useState(true);
  return (
    <col w="full" gap={1}>
      <row id={`messages-team-${team.id}`} role="button" expanded={open} focusable w="full" h={40} px={8} gap={10} align="center" radius={radius.lg} hover={l.hover} hoverGroup onPress={() => setOpen((v) => !v)}>
        <TeamAvatar id={team.id} name={team.name} src={team.iconUrl} size={24} />
        <text {...TITLE} weight={600} color={tk.c.textStrong} grow={1} shrink minW={0} nowrap truncate {...listTextDir(team.name, uiDir)}>
          {team.name}
        </text>
        <TeamMenuButton team={team} size="sm" />
        <Icon icon={open ? Icons.stella.ChevronDown : Icons.stella.ChevronRight} size={14} color={tk.c.textWeaker} />
      </row>
      {open ? <TeamChannels team={team} selectedId={selectedId} /> : null}
    </col>
  );
}

/** A team's joined channels and the way to browse the rest. */
function TeamChannels({ team, selectedId }: { team: SocialCommunity; selectedId: string | null }) {
  const t = useT();
  const tk = useTokens();
  const l = listLook(tk);
  return (
    <col w="full" gap={1} pl={8}>
      {team.channels.map((c) => (
        <ChannelRow key={c.id} c={c} selected={selectedId === c.id} />
      ))}
      <row id={`messages-browse-${team.id}`} role="button" focusable onPress={() => messagesLinks.teamAdmin({ kind: "browse", communityId: team.id })} w="full" h={32} pl={12} gap={8} align="center" radius={radius.md} hover={l.hover} hoverGroup>
        <Icon icon={MessagesIcons.Compass} size={14} color={tk.c.textWeaker} hoverColor={tk.c.textBase} />
        <text {...TITLE} size={fontSize.base} weight={450} color={tk.c.textWeaker} hoverColor={tk.c.textBase} nowrap>
          {t("messages.list.browseChannels")}
        </text>
      </row>
    </col>
  );
}

/** Whether Messages can show people yet; until then the list holds Stella and a quiet way in. */
export function useMessagesReady(): boolean {
  const needsProfile = useNeedsProfile();
  const problem = useSocialInboxProblem();
  return !needsProfile && !problem;
}

export function ListHeader({ onCollapse }: { onCollapse: () => void }) {
  const t = useT();
  const tk = useTokens();
  const ready = useMessagesReady();
  const [newOpen, setNewOpen] = useState(false);
  return (
    <row w="full" h={44} pl={10} pr={2} align="center" gap={2} shrink={false}>
      <text {...SECTION} color={tk.c.textWeaker} grow={1} nowrap>
        {t("messages.title")}
      </text>
      {ready ? (
        <>
          <MyProfileButton variant="sidebar" />
          <FriendsButton id="messages-add-friend" size="sm" />
          <IconButton id="messages-jump" icon={Icons.stella.Search} label={t("messages.list.jump")} title={`${t("messages.list.jump")} (${SWITCHER_SHORTCUT_LABEL})`} size="sm" onPress={() => messagesPanel.setSwitcherOpen(true)} />
          <DropdownMenu
            id="messages-new"
            open={newOpen}
            onOpenChange={setNewOpen}
            side="bottom"
            align="end"
            minW={200}
            trigger={(trigger) => <IconButton id={trigger.id} icon={Icons.stella.Pencil} label={t("messages.list.newConversation")} title={t("messages.list.newConversation")} size="sm" expanded={trigger.open} onPress={trigger.toggle} />}
          >
            <MenuItem id="messages-new-message" icon={MessagesIcons.Messages} onSelect={() => newConversation.open()}>
              {t("messages.new.message")}
            </MenuItem>
            <MenuItem id="messages-new-group" icon={MessagesIcons.Users} onSelect={() => messagesLinks.teamAdmin({ kind: "newGroup" })}>
              {t("messages.new.group")}
            </MenuItem>
            <MenuItem id="messages-new-team" icon={MessagesIcons.Hash} onSelect={() => messagesLinks.teamAdmin({ kind: "create" })}>
              {t("messages.new.team")}
            </MenuItem>
          </DropdownMenu>
        </>
      ) : null}
      <IconButton id="messages-sidebar-collapse" icon={MessagesIcons.PanelLeft} label={t("messages.sidebar.collapse")} title={t("messages.sidebar.collapse")} size="sm" onPress={onCollapse} />
    </row>
  );
}

/** Before Messages is set up (or while signed out): one quiet row that opens the way in. */
function SetupRow({ selected }: { selected: boolean }) {
  const t = useT();
  const tk = useTokens();
  return (
    <Row
      id="messages-row-setup"
      label={t("messages.list.setUp")}
      selected={selected}
      onPress={() => messagesNav.open(null)}
      picture={
        <box w={AVATAR} h={AVATAR} center shrink={false} radius={radius.full} border={tk.c.borderWeak}>
          <Icon icon={MessagesIcons.UserPlus} size={14} color={tk.c.textWeak} />
        </box>
      }
      title={t("messages.list.setUp")}
      preview=""
      strong={false}
    />
  );
}

/** Stella first under Direct messages, then everyone you talk to, then each team with the channels you joined. */
export const ConversationList = memo(function ConversationList({ selectedId, stellaSelected }: { selectedId: string | null; stellaSelected: boolean }) {
  const t = useT();
  const inbox = useSocialInbox();
  const ready = useMessagesReady();
  const hasInbox = inbox !== undefined;
  useEffect(() => {
    const fromList = pickedInList;
    pickedInList = false;
    if (selectedId && hasInbox && !fromList) void rune().scroll.toKey(LIST_SCROLL_ID, `messages-row-${selectedId.replace(/[^\w-]/gu, "_")}`, 120);
  }, [selectedId, hasInbox]);
  return (
    <col id={LIST_SCROLL_ID} w="full" grow={1} minH={0} scrollY gap={1} px={6} pb={12}>
      <SectionLabel label={t("messages.list.direct")} />
      <StellaListRow selected={stellaSelected} />
      {ready && inbox ? <PeopleRows inbox={inbox} selectedId={selectedId} /> : !ready ? <SetupRow selected={!stellaSelected} /> : null}
    </col>
  );
});

const NO_CONVERSATIONS: SocialConversation[] = [];

/** The inbox's conversations newest first, each kept as the same object while unchanged, so only rows that changed re-render when the inbox is re-sent. */
function useSortedConversations(list: SocialConversation[] | undefined): SocialConversation[] {
  const held = useRef<{ byId: Map<string, { c: SocialConversation; json: string }>; out: SocialConversation[] }>({ byId: new Map(), out: NO_CONVERSATIONS });
  return useMemo(() => {
    if (!list) return NO_CONVERSATIONS;
    const prev = held.current;
    const byId = new Map<string, { c: SocialConversation; json: string }>();
    const out = [...list]
      .sort((a, b) => b.sortAt - a.sortAt)
      .map((c) => {
        const json = JSON.stringify(c);
        const was = prev.byId.get(c.id);
        const kept = was && was.json === json ? was.c : c;
        byId.set(c.id, { c: kept, json });
        return kept;
      });
    const same = out.length === prev.out.length && out.every((c, i) => c === prev.out[i]);
    held.current = { byId, out: same ? prev.out : out };
    return held.current.out;
  }, [list]);
}
function PeopleRows({ inbox, selectedId }: { inbox: SocialInbox; selectedId: string | null }) {
  const t = useT();
  const conversations = useSortedConversations(inbox.conversations);
  return (
    <>
      <list w="full" gap={1} estimate={ROW_H + 1} growth={false}>
        {conversations.map((c) => (
          <ConversationRow key={c.id} c={c} selected={selectedId === c.id} meId={inbox.me?.id} />
        ))}
      </list>
      {inbox.communities.length > 0 ? <SectionLabel label={t("messages.list.teams")} /> : null}
      {inbox.communities.map((team) => (
        <TeamBlock key={team.id} team={team} selectedId={selectedId} />
      ))}
    </>
  );
}

/** The collapsed sidebar: Stella first, then everyone as a picture with their unread count. */
export const ConversationRail = memo(function ConversationRail({ selectedId, stellaSelected }: { selectedId: string | null; stellaSelected: boolean }) {
  const inbox = useSocialInbox();
  const ready = useMessagesReady();
  const stella = useStellaRow();
  const tk = useTokens();
  const t = useT();
  const l = listLook(tk);
  const conversations = useSortedConversations(ready ? inbox?.conversations : undefined);
  const item = (id: string, label: string, selected: boolean, onPress: () => void, child: React.ReactNode, count: number, quiet: boolean, mention: boolean, calls: SocialConversation[] = []) => (
    <box key={id} id={`messages-rail-${id.replace(/[^\w-]/gu, "_")}`} role="button" label={label} title={label} titleSide="right" focusable selected={selected} w={44} h={44} shrink={false} center radius={radius.xl} fill={selected ? l.selected : undefined} hover={selected ? l.selected : l.hover} onPress={onPress}>
      {child}
      <CallRailMark conversations={calls} />
      {mention || count > 0 ? (
        <box absolute={{ right: -2, top: -2 }}>
          <Badge count={count} quiet={quiet} mention={mention} />
        </box>
      ) : null}
    </box>
  );
  return (
    <col w="full" grow={1} minH={0} align="center" gap={4}>
      <col w="full" grow={1} minH={0} scrollY align="center" gap={4}>
        {item("stella", "Stella", stellaSelected, () => messagesNav.close(), <StellaCharacter size={24} state={stella.working ? "working" : "idle"} eyeColor={tk.c.surfaceBase} />, stellaSelected ? 0 : stella.unread, false, false)}
        {!ready ? item("setup", t("messages.list.setUp"), !stellaSelected, () => messagesNav.open(null), <Icon icon={MessagesIcons.UserPlus} size={16} color={tk.c.textWeak} />, 0, false, false) : null}
        <list w="full" align="center" gap={4} estimate={48} growth={false}>
        {conversations.map((c) =>
          item(c.id, c.kind === "dm" ? nameInText(c.peer, c.title, true) : groupTitleInText(c.title, t("messages.list.groupTag")), selectedId === c.id, () => messagesNav.select(c.id), c.kind === "group" ? <GroupAvatar size={32} src={c.avatarUrl} /> : <PersonAvatar id={c.peer?.id ?? c.id} name={c.title} src={c.avatarUrl} size={32} presence={c.peer?.presence} />, c.notify === "none" ? 0 : c.unread, c.notify !== "all", c.mentioned, [c]),
        )}
        </list>
        {ready && inbox
          ? inbox.communities.map((team) =>
              item(team.id, groupTitleInText(team.name, t("messages.list.teamTag")), team.channels.some((c) => c.id === selectedId), () => messagesNav.select(team.channels[0]?.id ?? null), <TeamAvatar id={team.id} name={team.name} src={team.iconUrl} size={32} />, team.channels.reduce((s, c) => s + (c.notify === "none" ? 0 : c.unread), 0), false, team.channels.some((c) => c.mentioned), team.channels),
            )
          : null}
      </col>
      {ready ? <FriendsButton id="messages-rail-friends" size="md" /> : null}
      <IconButton id="messages-sidebar-expand" icon={MessagesIcons.PanelLeft} label={t("messages.sidebar.expand")} title={t("messages.sidebar.expand")} size="md" onPress={() => messagesNav.setSidebarCollapsed(false)} />
    </col>
  );
});

/** Opens Friends; carries a badge while friend requests wait. */
export function FriendsButton({ id, size }: { id: string; size: "sm" | "md" }) {
  const t = useT();
  const tPlural = useTPlural();
  const inbox = useSocialInbox();
  const waiting = inbox?.incomingRequests.length ?? 0;
  const label = waiting > 0 ? tPlural("messages.list.friendsBadge", waiting) : t("messages.friends.title");
  return (
    <box>
      <IconButton id={id} icon={MessagesIcons.UserPlus} label={label} title={label} size={size} onPress={() => messagesNav.setAddFriendOpen(true)} />
      {waiting > 0 ? (
        <box absolute={{ top: -3, right: -3 }} inert>
          <Badge count={waiting} />
        </box>
      ) : null}
    </box>
  );
}