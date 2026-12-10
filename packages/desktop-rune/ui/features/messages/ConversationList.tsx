import { memo, useState } from "react";
import type { SocialCommunity, SocialContact, SocialConversation, SocialInbox } from "@stella/contracts/backend/social";
import { useT, useTPlural } from "@/shared/i18n";
import { DropdownMenu, Icon, IconButton, Icons, MenuItem, withStroke } from "../../kit";
import { derive, fontSize, look, mixOklch, radius, useTokens, type Tokens } from "../../theme";
import { StellaCharacter } from "../../kit/StellaCharacter";
import { MessagesIcons } from "./icons";
import { ChannelGlyph, GroupAvatar, PersonAvatar, TeamAvatar } from "./PersonAvatar";
import { messagesNav } from "./messages-nav";
import { socialCall, useSocialInbox } from "./social-source";
import { messagesLinks } from "./messages-links";
import { handleBesideName } from "./person-name";
import { newConversation } from "./NewConversationDialog";
import { shortTime } from "./time";

export type ListVariant = "page" | "sidebar" | "full";

const TITLE = look(fontSize.md, 500, { lh: 1.3, em: -0.006 });
const PREVIEW = look(fontSize.sm, 400, { lh: 1.35 });
const META = look(fontSize.xs, 400, { lh: 1.3 });
const SECTION = look(fontSize.xs, 600, { lh: 1.3, em: 0.01 });
const HEADING = look(fontSize.xl, 650, { lh: 1.2, em: -0.02, family: "Mona Sans" });
const HEADING_FULL = look(fontSize["3xl"], 650, { lh: 1.2, em: -0.03, family: "Mona Sans" });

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

const sizes = {
  page: { rowH: 52, avatar: 34, padX: 10, gap: 10 },
  sidebar: { rowH: 44, avatar: 28, padX: 8, gap: 10 },
  full: { rowH: 60, avatar: 40, padX: 14, gap: 14 },
} as const;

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

function previewLine(c: SocialConversation, meId: string | undefined, you: string): string {
  if (!c.last) return "";
  const who = c.last.authorId === meId ? you : c.kind === "dm" ? "" : c.last.authorName.split(" ")[0];
  return who ? `${who}: ${c.last.text}` : c.last.text;
}

const ConversationRow = memo(function ConversationRow({ c, variant, selected, meId }: { c: SocialConversation; variant: ListVariant; selected: boolean; meId: string | undefined }) {
  const t = useT();
  const tk = useTokens();
  const l = listLook(tk);
  const s = sizes[variant];
  const quiet = c.notify !== "all";
  const unread = c.notify === "none" ? 0 : c.unread;
  const strong = unread > 0 || c.mentioned;
  const preview = previewLine(c, meId, t("messages.list.you"));
  return (
    <row
      id={`messages-row-${c.id.replace(/[^\w-]/gu, "_")}`}
      role="button"
      selected={selected}
      label={c.title}
      focusable
      w="full"
      h={s.rowH}
      px={s.padX}
      gap={s.gap}
      align="center"
      radius={radius.lg}
      fill={selected ? l.selected : undefined}
      hover={selected ? l.selected : l.hover}
      hoverGroup
      focusRing={{ width: 2, offset: 0, color: tk.c.ring, radius: radius.lg }}
      onPress={() => messagesNav.select(c.id)}
    >
      {c.kind === "group" ? <GroupAvatar size={s.avatar} /> : <PersonAvatar id={c.peer?.id ?? c.id} name={c.title} src={c.avatarUrl} size={s.avatar} presence={c.peer?.presence} ring={selected ? undefined : tk.c.background} />}
      <col grow={1} minW={0} gap={variant === "sidebar" ? 0 : 1}>
        <row w="full" align="center" gap={6}>
          <text {...TITLE} weight={strong ? 600 : 500} color={strong || selected ? tk.c.textStrong : tk.c.textBase} grow={1} shrink minW={0} nowrap truncate>
            {c.title}
          </text>
          {c.kind === "dm" && handleBesideName(c.peer ?? undefined) ? (
            <text {...META} color={tk.c.textWeak} nowrap shrink={false}>
              {handleBesideName(c.peer ?? undefined)}
            </text>
          ) : null}
          {c.notify === "none" ? <Icon icon={MessagesIcons.BellOff} size={12} color={tk.c.textWeaker} /> : null}
          {variant !== "sidebar" && c.last ? (
            <text {...META} color={strong ? tk.c.textBase : tk.c.textWeaker} nowrap shrink={false}>
              {shortTime(c.sortAt)}
            </text>
          ) : null}
        </row>
        <row w="full" align="center" gap={8}>
          <text {...PREVIEW} color={strong ? tk.c.textBase : tk.c.textWeak} grow={1} shrink minW={0} nowrap truncate>
            {preview}
          </text>
          {c.mentioned ? <Badge count={1} mention /> : null}
          {!c.mentioned ? <Badge count={unread} quiet={quiet} /> : null}
        </row>
      </col>
    </row>
  );
});

const ChannelRow = memo(function ChannelRow({ c, selected, variant }: { c: SocialConversation; selected: boolean; variant: ListVariant }) {
  const tk = useTokens();
  const t = useT();
  const l = listLook(tk);
  const unread = c.notify === "none" ? 0 : c.unread;
  const strong = unread > 0 || c.mentioned;
  return (
    <row
      id={`messages-row-${c.id.replace(/[^\w-]/gu, "_")}`}
      role="button"
      selected={selected}
      label={c.title}
      focusable
      w="full"
      h={variant === "full" ? 40 : 32}
      pl={variant === "full" ? 18 : 12}
      pr={variant === "sidebar" ? 8 : variant === "full" ? 14 : 10}
      gap={8}
      align="center"
      radius={radius.md}
      fill={selected ? l.selected : undefined}
      hover={selected ? l.selected : l.hover}
      focusRing={{ width: 2, offset: 0, color: tk.c.ring, radius: radius.md }}
      onPress={() => messagesNav.select(c.id)}
    >
      <ChannelGlyph size={14} isPrivate={c.private} color={strong || selected ? tk.c.textStrong : tk.c.textWeak} />
      <text {...TITLE} size={variant === "full" ? fontSize.md : fontSize.base} weight={strong ? 600 : 450} color={strong || selected ? tk.c.textStrong : tk.c.textWeak} grow={1} shrink minW={0} nowrap truncate>
        {c.title}
      </text>
      {c.call ? (
        <row align="center" gap={4} shrink={false} title={t("messages.list.callLive", { count: c.call.participants })}>
          <Icon icon={MessagesIcons.Phone} size={12} color={l.call} />
          <text {...META} color={l.call} weight={600}>
            {String(c.call.participants)}
          </text>
        </row>
      ) : null}
      {c.mentioned ? <Badge count={1} mention /> : <Badge count={unread} quiet={c.notify !== "all"} />}
    </row>
  );
});

function SectionLabel({ label, trailing, variant }: { label: string; trailing?: React.ReactNode; variant: ListVariant }) {
  const tk = useTokens();
  return (
    <row w="full" h={variant === "full" ? 36 : 30} pl={variant === "full" ? 14 : 10} pr={4} align="center" justify="between" mt={6}>
      <text {...SECTION} color={tk.c.textWeaker} nowrap>
        {label}
      </text>
      {trailing}
    </row>
  );
}

function RequestRow({ request, variant }: { request: SocialContact; variant: ListVariant }) {
  const t = useT();
  const tk = useTokens();
  const s = sizes[variant];
  return (
    <row w="full" minH={s.rowH} px={s.padX} gap={s.gap} align="center">
      <PersonAvatar id={request.id} name={request.name} size={s.avatar} />
      <col grow={1} minW={0}>
        <text {...TITLE} color={tk.c.textStrong} nowrap truncate>
          {request.name}
        </text>
        <text {...PREVIEW} color={tk.c.textWeak} nowrap truncate>
          {variant === "sidebar" ? `@${request.handle}` : t("messages.list.wantsToBeFriends", { handle: request.handle })}
        </text>
      </col>
      <row gap={4} align="center" shrink={false}>
        <IconButton id={`messages-request-decline-${request.handle}`} icon={Icons.stella.X} label={t("messages.requests.decline")} size="sm" onPress={() => void socialCall("social.respondFriend", { personId: request.id, accept: false })} />
        <IconButton id={`messages-request-accept-${request.handle}`} icon={withStroke(Icons.stella.Check, 2.4)} label={t("messages.requests.accept")} size="sm" variant="primary" onPress={() => void socialCall("social.respondFriend", { personId: request.id, accept: true })} />
      </row>
    </row>
  );
}

function TeamBlock({ team, selectedId, variant }: { team: SocialCommunity; selectedId: string | null; variant: ListVariant }) {
  const tk = useTokens();
  const l = listLook(tk);
  const [open, setOpen] = useState(true);
  const s = sizes[variant];
  return (
    <col w="full" gap={1}>
      <row
        id={`messages-team-${team.id}`}
        role="button"
        expanded={open}
        focusable
        w="full"
        h={variant === "full" ? 48 : 40}
        px={s.padX}
        gap={10}
        align="center"
        radius={radius.lg}
        hover={l.hover}
        hoverGroup
        onPress={() => setOpen((v) => !v)}
      >
        <TeamAvatar id={team.id} name={team.name} size={variant === "full" ? 32 : variant === "page" ? 28 : 24} />
        <text {...TITLE} weight={600} color={tk.c.textStrong} grow={1} shrink minW={0} nowrap truncate>
          {team.name}
        </text>
        <Icon icon={open ? Icons.stella.ChevronDown : Icons.stella.ChevronRight} size={14} color={tk.c.textWeaker} />
      </row>
      {open ? <TeamChannels team={team} selectedId={selectedId} variant={variant} /> : null}
    </col>
  );
}

/** A team's joined channels and the way to browse the rest. */
export function TeamChannels({ team, selectedId, variant, onPick }: { team: SocialCommunity; selectedId: string | null; variant: ListVariant; onPick?: () => void }) {
  const t = useT();
  const tk = useTokens();
  const l = listLook(tk);
  return (
        <col w="full" gap={1} pl={variant === "sidebar" ? 8 : onPick ? 0 : 12} onPress={onPick}>
          {team.channels.map((c) => (
            <ChannelRow key={c.id} c={c} selected={selectedId === c.id} variant={variant} />
          ))}
          <row id={`messages-browse-${team.id}`} role="button" focusable onPress={() => messagesLinks.teamAdmin({ kind: "browse", communityId: team.id })} w="full" h={variant === "full" ? 40 : 32} pl={variant === "full" ? 18 : 12} gap={8} align="center" radius={radius.md} hover={l.hover} hoverGroup>
            <Icon icon={MessagesIcons.Compass} size={14} color={tk.c.textWeaker} hoverColor={tk.c.textBase} />
            <text {...TITLE} size={fontSize.base} weight={450} color={tk.c.textWeaker} hoverColor={tk.c.textBase} nowrap>
              {t("messages.list.browseChannels")}
            </text>
          </row>
        </col>
  );
}

export function ListHeader({ variant, onCollapse }: { variant: ListVariant; onCollapse?: () => void }) {
  const t = useT();
  const tk = useTokens();
  const [newOpen, setNewOpen] = useState(false);
  return (
    <row w="full" h={variant === "full" ? 56 : 44} pl={variant === "full" ? 14 : 10} pr={variant === "sidebar" ? 2 : 4} align="center" gap={2} shrink={false}>
      <text {...(variant === "full" ? HEADING_FULL : variant === "page" ? HEADING : SECTION)} color={variant === "sidebar" ? tk.c.textWeaker : tk.c.textStrong} grow={1} nowrap>
        {t("messages.title")}
      </text>
      <IconButton id={`messages-add-friend-${variant}`} icon={MessagesIcons.UserPlus} label={t("messages.list.addFriend")} title={t("messages.list.addFriend")} size="sm" onPress={() => messagesNav.setAddFriendOpen(true)} />
      <DropdownMenu
        id={`messages-new-${variant}`}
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
      {onCollapse ? <IconButton id="messages-sidebar-collapse" icon={MessagesIcons.PanelLeft} label={t("messages.sidebar.collapse")} title={t("messages.sidebar.collapse")} size="sm" onPress={onCollapse} /> : null}
    </row>
  );
}

/** Friend requests, direct conversations and groups, then each team with the channels you joined. */
export const ConversationList = memo(function ConversationList({ variant, selectedId, header = true }: { variant: ListVariant; selectedId: string | null; header?: boolean }) {
  const inbox = useSocialInbox();
  if (!inbox) return null;
  return (
    <col w="full" grow={1} minH={0}>
      {header ? <ListHeader variant={variant} /> : null}
      <col w="full" grow={1} minH={0} scrollY gap={1} px={variant === "full" ? 0 : 6} pb={12}>
        <ListBody inbox={inbox} variant={variant} selectedId={selectedId} />
      </col>
    </col>
  );
});

export function ListBody({ inbox, variant, selectedId }: { inbox: SocialInbox; variant: ListVariant; selectedId: string | null }) {
  const t = useT();
  const tPlural = useTPlural();
  const conversations = [...inbox.conversations].sort((a, b) => b.sortAt - a.sortAt);
  return (
    <>
      {inbox.incomingRequests.length > 0 ? (
        <>
          <SectionLabel variant={variant} label={tPlural("messages.list.requests", inbox.incomingRequests.length)} />
          {inbox.incomingRequests.map((r) => (
            <RequestRow key={r.id} request={r} variant={variant} />
          ))}
        </>
      ) : null}
      <SectionLabel variant={variant} label={t("messages.list.direct")} />
      {conversations.map((c) => (
        <ConversationRow key={c.id} c={c} variant={variant} selected={selectedId === c.id} meId={inbox.me?.id} />
      ))}
      {inbox.communities.length > 0 ? <SectionLabel variant={variant} label={t("messages.list.teams")} /> : null}
      {inbox.communities.map((team) => (
        <TeamBlock key={team.id} team={team} selectedId={selectedId} variant={variant} />
      ))}
    </>
  );
}

/** The collapsed sidebar: Stella, then everyone as a picture with their unread count. */
export const ConversationRail = memo(function ConversationRail({ selectedId, stellaSelected }: { selectedId: string | null; stellaSelected: boolean }) {
  const inbox = useSocialInbox();
  const tk = useTokens();
  const t = useT();
  const l = listLook(tk);
  if (!inbox) return null;
  const conversations = [...inbox.conversations].sort((a, b) => b.sortAt - a.sortAt);
  const item = (id: string, label: string, selected: boolean, onPress: () => void, child: React.ReactNode, count: number, quiet: boolean, mention: boolean) => (
    <box key={id} id={`messages-rail-${id.replace(/[^\w-]/gu, "_")}`} role="button" label={label} title={label} titleSide="right" focusable selected={selected} w={44} h={44} center radius={radius.xl} fill={selected ? l.selected : undefined} hover={selected ? l.selected : l.hover} onPress={onPress}>
      {child}
      {mention || count > 0 ? (
        <box absolute={{ right: -2, top: -2 }}>
          <Badge count={count} quiet={quiet} mention={mention} />
        </box>
      ) : null}
    </box>
  );
  return (
    <col w="full" grow={1} minH={0} align="center" gap={4}>
      {item("stella", "Stella", stellaSelected, () => messagesNav.select(null), <StellaCharacter size={24} state="idle" eyeColor={tk.c.surfaceBase} />, 0, false, false)}
      <box w={24} h={1} my={6} fill={l.hairline} />
      <col w="full" grow={1} minH={0} scrollY align="center" gap={4}>
        {conversations.map((c) =>
          item(c.id, c.title, selectedId === c.id, () => messagesNav.select(c.id), c.kind === "group" ? <GroupAvatar size={32} /> : <PersonAvatar id={c.peer?.id ?? c.id} name={c.title} size={32} presence={c.peer?.presence} />, c.notify === "none" ? 0 : c.unread, c.notify !== "all", c.mentioned),
        )}
        {inbox.communities.map((team) =>
          item(team.id, team.name, team.channels.some((c) => c.id === selectedId), () => messagesNav.select(team.channels[0]?.id ?? null), <TeamAvatar id={team.id} name={team.name} size={32} />, team.channels.reduce((s, c) => s + (c.notify === "none" ? 0 : c.unread), 0), false, team.channels.some((c) => c.mentioned)),
        )}
      </col>
      <IconButton id="messages-sidebar-expand" icon={MessagesIcons.PanelLeft} label={t("messages.sidebar.expand")} title={t("messages.sidebar.expand")} size="md" onPress={() => messagesNav.setSidebarCollapsed(false)} />
    </col>
  );
});

