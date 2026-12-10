import { memo, useEffect, useMemo, useState } from "react";
import type { SocialConversation, SocialMessage, SocialPerson, SocialThread } from "@stella/contracts/backend/social";
import { useT, useTPlural } from "@/shared/i18n";
import { copyTextToClipboard } from "@/shared/lib/clipboard";
import { DropdownMenu, Icon, IconButton, Icons, MenuItem, MenuSeparator, WorkingDots } from "../../kit";
import { StellaCharacter } from "../../kit/StellaCharacter";
import { derive, fixed, fontSize, look, mixOklch, radius, useTokens, type Tokens } from "../../theme";
import { useChatSurfaceLook } from "../../chat/chat-text";
import { ChatTimeDivider } from "../../chat/ChatTimeDivider";
import { MessagesIcons } from "./icons";
import { ChannelGlyph, GroupAvatar, PersonAvatar, PRESENCE_COLORS } from "./PersonAvatar";
import { messagesNav } from "./messages-nav";
import { socialCall, useAttachmentSource, useSocialInbox, useSocialThread } from "./social-source";
import { clockTime, sameDay } from "./time";

const NAME = look(fontSize.sm, 600, { lh: 1.3 });
const SMALL = look(fontSize.xs, 400, { lh: 1.35 });
const HEADER_TITLE = look(fontSize.lg, 600, { lh: 1.25, em: -0.01 });
const QUICK_REACTIONS = ["👍", "❤️", "😂", "🎉", "😮", "🙏"];
const RUN_GAP_MS = 5 * 60_000;
const AVATAR = 30;
const AVATAR_GAP = 10;
const CONTENT_MAX_W = 800;

const bubbleLook = (t: Tokens) =>
  derive(t, "messages-bubble", (t) => ({
    theirs: t.dark ? mixOklch(t.c.foreground, 11, t.c.background) : mixOklch(t.c.foreground, 7, t.c.background),
    theirsText: t.c.textStrong,
    quoteBar: mixOklch(t.c.foreground, t.dark ? 35 : 28, "transparent"),
    quoteFill: mixOklch(t.c.foreground, t.dark ? 6 : 5, "transparent"),
    chip: t.dark ? mixOklch(t.c.foreground, 8, t.c.background) : mixOklch(t.c.foreground, 5, t.c.background),
    chipMine: mixOklch(t.c.primary, t.dark ? 22 : 14, t.c.background),
    chipMineBorder: mixOklch(t.c.primary, 55, "transparent"),
    actionBar: t.dark ? mixOklch(t.c.foreground, 9, t.c.background) : t.c.background,
    divider: mixOklch(fixed.badge, 70, "transparent"),
    unreadText: t.dark ? "#ff6b61" : "#e5484d",
    card: t.dark ? mixOklch(t.c.foreground, 5, t.c.background) : mixOklch(t.c.foreground, 3, t.c.background),
  }));

type Row =
  | { kind: "day"; key: string; at: number }
  | { kind: "unread"; key: string }
  | { kind: "system"; key: string; message: SocialMessage }
  | { kind: "message"; key: string; message: SocialMessage; first: boolean; last: boolean };

function buildRows(messages: SocialMessage[], lastReadSeq: number, unread: number): Row[] {
  const rows: Row[] = [];
  let prev: SocialMessage | null = null;
  messages.forEach((m, i) => {
    if (!prev || !sameDay(prev.createdAt, m.createdAt)) rows.push({ kind: "day", key: `day-${m.seq}`, at: m.createdAt });
    if (unread > 0 && m.seq === lastReadSeq + 1) rows.push({ kind: "unread", key: "unread" });
    if (m.system) {
      rows.push({ kind: "system", key: `m-${m.seq}`, message: m });
      prev = m;
      return;
    }
    const next = messages[i + 1];
    const joinsPrev = Boolean(prev && !prev.system && prev.authorId === m.authorId && m.createdAt - prev.createdAt < RUN_GAP_MS && sameDay(prev.createdAt, m.createdAt) && !(unread > 0 && m.seq === lastReadSeq + 1));
    const joinsNext = Boolean(next && !next.system && next.authorId === m.authorId && next.createdAt - m.createdAt < RUN_GAP_MS && sameDay(next.createdAt, m.createdAt) && !(unread > 0 && next.seq === lastReadSeq + 1));
    rows.push({ kind: "message", key: `m-${m.seq}`, message: m, first: !joinsPrev, last: !joinsNext });
    prev = m;
  });
  return rows;
}

function systemText(m: SocialMessage, people: Record<string, SocialPerson>, meId: string | undefined, t: ReturnType<typeof useT>): string {
  const name = (id: string | undefined) => (id && id === meId ? t("messages.you") : id ? (people[id]?.name.split(" ")[0] ?? t("messages.someone")) : t("messages.someone"));
  const e = m.system!;
  switch (e.event) {
    case "created":
      return t("messages.system.created", { name: name(e.actorId) });
    case "added":
      return t("messages.system.added", { name: name(e.actorId), people: e.targetIds.map(name).join(", ") });
    case "joined":
      return t("messages.system.joined", { name: name(e.actorId) });
    case "left":
      return t("messages.system.left", { name: name(e.actorId) });
    case "removed":
      return t("messages.system.removed", { name: name(e.actorId), person: name(e.targetId) });
    case "renamed":
      return t("messages.system.renamed", { name: name(e.actorId), title: e.title });
    case "pinned":
      return t("messages.system.pinned", { name: name(e.actorId) });
    case "call_started":
      return t("messages.system.callStarted", { name: name(e.actorId) });
    case "call_ended":
      return t("messages.system.callEnded");
  }
}

function MessageText({ text, color }: { text: string; color: string }) {
  const s = useChatSurfaceLook();
  const parts = text.split(/(@[a-z0-9_]{3,20}|https?:\/\/\S+)/giu);
  const t = useTokens();
  return (
    <text size={s.text.size} weight={s.text.weight} lineHeight={s.text.lineHeight} color={color} selectable wrapAnywhere spans={parts.filter(Boolean).map((p) => (p.startsWith("@") ? { t: p, c: t.c.primary } : /^https?:/u.test(p) ? { t: p, c: t.c.primary, href: p } : { t: p }))} />
  );
}

function ReplyQuote({ preview, mine }: { preview: NonNullable<SocialMessage["replyTo"]>; mine: boolean }) {
  const tk = useTokens();
  const l = bubbleLook(tk);
  return (
    <row w="fit" maxW="full" minW={0} gap={8} pl={8} pr={10} py={5} mb={4} radius={radius.lg} fill={l.quoteFill} align="stretch">
      <box w={2.5} radius={radius.xs} fill={mine ? mixOklch(tk.c.chatUserBubbleText, 45, "transparent") : l.quoteBar} shrink={false} />
      <col minW={0} shrink>
        <text {...NAME} size={fontSize.xs} color={mine ? tk.c.chatUserBubbleText : tk.c.textStrong} nowrap truncate>
          {preview.authorName}
        </text>
        <text {...SMALL} size={fontSize.sm} color={mine ? mixOklch(tk.c.chatUserBubbleText, 75, "transparent") : tk.c.textWeak} maxLines={2} truncate>
          {preview.text}
        </text>
      </col>
    </row>
  );
}

function Reactions({ m, conversationId, mine }: { m: SocialMessage; conversationId: string; mine: boolean }) {
  const tk = useTokens();
  const l = bubbleLook(tk);
  if (m.reactions.length === 0) return null;
  return (
    <row gap={4} wrap justify={mine ? "end" : "start"} mt={4}>
      {m.reactions.map((r) => (
        <row
          key={r.emoji}
          id={`messages-reaction-${m.seq}-${r.emoji}`}
          role="button"
          selected={r.mine}
          focusable
          h={24}
          px={8}
          gap={5}
          align="center"
          radius={radius.xl}
          fill={r.mine ? l.chipMine : l.chip}
          border={r.mine ? l.chipMineBorder : tk.c.borderWeak}
          onPress={() => void socialCall("social.react", { conversationId, seq: m.seq, emoji: r.emoji, on: !r.mine })}
        >
          <text size={fontSize.base} lineHeight={16}>
            {r.emoji}
          </text>
          <text size={fontSize.xs} weight={600} lineHeight={14} features="'tnum' 1" color={r.mine ? tk.c.textStrong : tk.c.textWeak}>
            {String(r.count)}
          </text>
        </row>
      ))}
    </row>
  );
}

function LinkCard({ preview }: { preview: NonNullable<SocialMessage["linkPreview"]> }) {
  const tk = useTokens();
  const l = bubbleLook(tk);
  return (
    <col w={340} maxW="full" mt={6} py={10} px={12} gap={3} radius={radius.xl} fill={l.card} border={tk.c.borderWeak}>
      <text {...SMALL} color={tk.c.textWeaker} nowrap truncate>
        {preview.siteName}
      </text>
      <text {...NAME} size={fontSize.base} color={tk.c.primary} nowrap truncate>
        {preview.title}
      </text>
      <text {...SMALL} size={fontSize.sm} color={tk.c.textWeak} maxLines={2} truncate>
        {preview.description}
      </text>
    </col>
  );
}

function ImageAttachment({ conversationId, attachment }: { conversationId: string; attachment: SocialMessage["attachments"][number] }) {
  const src = useAttachmentSource(conversationId, attachment.id);
  const w = 320;
  const h = attachment.width && attachment.height ? Math.round((w * attachment.height) / attachment.width) : 240;
  return <image src={src} w={w} h={h} fit="cover" radius={radius["3xl"]} />;
}

function MessageMenu({ m, conversationId, mine, author, open, onOpenChange }: { m: SocialMessage; conversationId: string; mine: boolean; author: SocialPerson | undefined; open: boolean; onOpenChange: (open: boolean) => void }) {
  const t = useT();
  const tk = useTokens();
  return (
    <DropdownMenu
      id={`messages-menu-${m.seq}`}
      open={open}
      onOpenChange={onOpenChange}
      side="bottom"
      align={mine ? "end" : "start"}
      minW={220}
      trigger={(trigger) => <IconButton id={trigger.id} icon={Icons.stella.MoreHorizontal} label={t("messages.actions.more")} title={t("messages.actions.more")} size="sm" expanded={trigger.open} onPress={trigger.toggle} />}
    >
      <row gap={2} px={4} pt={2} pb={4} justify="between">
        {QUICK_REACTIONS.map((emoji) => (
          <box key={emoji} id={`messages-menu-react-${emoji}`} role="button" label={emoji} focusable w={30} h={30} center radius={radius.full} hover={mixOklch(tk.c.foreground, 9, "transparent")} onPress={() => { onOpenChange(false); void socialCall("social.react", { conversationId, seq: m.seq, emoji, on: true }); }}>
            <text size={fontSize.xl} lineHeight={20}>
              {emoji}
            </text>
          </box>
        ))}
      </row>
      <MenuSeparator />
      <MenuItem id="messages-action-reply" icon={Icons.stella.Reply} onSelect={() => messagesNav.replyTo({ conversationId, seq: m.seq })}>
        {t("messages.actions.reply")}
      </MenuItem>
      <MenuItem id="messages-action-pin" icon={MessagesIcons.Pin} onSelect={() => void socialCall("social.pin", { conversationId, seq: m.seq, on: !m.pinned })}>
        {m.pinned ? t("messages.actions.unpin") : t("messages.actions.pin")}
      </MenuItem>
      <MenuItem id="messages-action-copy" icon={Icons.stella.Copy} onSelect={() => void copyTextToClipboard(m.text)}>
        {t("messages.actions.copy")}
      </MenuItem>
      {mine ? (
        <>
          <MenuItem id="messages-action-edit" icon={Icons.stella.Pencil}>
            {t("messages.actions.edit")}
          </MenuItem>
          <MenuSeparator />
          <MenuItem id="messages-action-delete" icon={Icons.stella.Trash2} destructive onSelect={() => void socialCall("social.delete", { conversationId, seq: m.seq })}>
            {t("messages.actions.delete")}
          </MenuItem>
        </>
      ) : (
        <>
          <MenuSeparator />
          <MenuItem id="messages-action-report" icon={MessagesIcons.Flag} destructive>
            {t("messages.actions.report")}
          </MenuItem>
          <MenuItem id="messages-action-block" icon={MessagesIcons.Ban} destructive>
            {t("messages.actions.block", { name: author?.name.split(" ")[0] ?? t("messages.someone") })}
          </MenuItem>
        </>
      )}
    </DropdownMenu>
  );
}

function HoverActions({ m, conversationId, mine, author }: { m: SocialMessage; conversationId: string; mine: boolean; author: SocialPerson | undefined }) {
  const t = useT();
  const tk = useTokens();
  const l = bubbleLook(tk);
  const [open, setOpen] = useState(false);
  return (
    <row gap={0} align="center" px={2} h={32} radius={radius.full} fill={l.actionBar} border={tk.c.borderWeak} shadow={[0, 2, mixOklch(fixed.black, tk.dark ? 30 : 8, "transparent")]} hoverOpacity={open ? undefined : [0, 1]} opacity={open ? 1 : undefined} motion={{ dur: 0.12 }}>
      <IconButton id={`messages-react-${m.seq}`} icon={MessagesIcons.Smile} label={t("messages.actions.react")} title={t("messages.actions.react")} size="sm" onPress={() => setOpen(true)} />
      <IconButton id={`messages-reply-${m.seq}`} icon={Icons.stella.Reply} label={t("messages.actions.reply")} title={t("messages.actions.reply")} size="sm" onPress={() => messagesNav.replyTo({ conversationId, seq: m.seq })} />
      <MessageMenu m={m} conversationId={conversationId} mine={mine} author={author} open={open} onOpenChange={setOpen} />
    </row>
  );
}

const MessageRow = memo(function MessageRow({ m, first, last, mine, author, showName, conversationId }: { m: SocialMessage; first: boolean; last: boolean; mine: boolean; author: SocialPerson | undefined; showName: boolean; conversationId: string }) {
  const t = useT();
  const tk = useTokens();
  const s = useChatSurfaceLook();
  const l = bubbleLook(tk);
  const fill = mine ? tk.c.chatUserBubbleFill : l.theirs;
  const color = mine ? tk.c.chatUserBubbleText : l.theirsText;
  const hasText = m.text.trim().length > 0;
  const image = m.attachments.find((a) => a.contentType.startsWith("image/"));
  const caption = [m.editedAt ? t("messages.edited") : null].filter(Boolean).join(" · ");
  const bubble = hasText ? (
    <col maxW="full" minW={0} py={s.user.py + 1} px={s.user.px + 1} radius={s.user.radius} fill={fill} align="start">
      {m.replyTo ? <ReplyQuote preview={m.replyTo} mine={mine} /> : null}
      <MessageText text={m.deleted ? t("messages.deleted") : m.text} color={color} />
    </col>
  ) : null;
  return (
    <row w="full" justify={mine ? "end" : "start"} align="start" gap={AVATAR_GAP} pt={first ? 10 : 2} hoverGroup>
      {mine ? null : first ? <PersonAvatar id={author?.id ?? "x"} name={author?.name ?? "?"} src={author?.avatarUrl} size={AVATAR} /> : <box w={AVATAR} shrink={false} />}
      <col maxW="78%" minW={0} align={mine ? "end" : "start"} gap={2}>
        {!mine && first && showName ? (
          <row gap={8} align="center" pl={4} pb={2}>
            <text {...NAME} color={tk.c.textStrong} nowrap>
              {author?.name ?? t("messages.someone")}
            </text>
            <text {...SMALL} color={tk.c.textWeaker} nowrap>
              {clockTime(m.createdAt)}
            </text>
          </row>
        ) : null}
        <row align="center" gap={6} justify={mine ? "end" : "start"} minW={0}>
          {mine ? <HoverActions m={m} conversationId={conversationId} mine author={author} /> : null}
          <col minW={0} shrink align={mine ? "end" : "start"} gap={4}>
            {image ? <ImageAttachment conversationId={conversationId} attachment={image} /> : null}
            {bubble}
          </col>
          {mine ? null : <HoverActions m={m} conversationId={conversationId} mine={false} author={author} />}
        </row>
        {m.linkPreview ? <LinkCard preview={m.linkPreview} /> : null}
        <Reactions m={m} conversationId={conversationId} mine={mine} />
        {m.pinned || m.via === "stella" || caption ? (
          <row gap={10} align="center" px={4} pt={2}>
            {m.pinned ? (
              <row gap={4} align="center">
                <Icon icon={MessagesIcons.Pin} size={11} color={tk.c.textWeaker} />
                <text {...SMALL} color={tk.c.textWeaker}>
                  {t("messages.pinned")}
                </text>
              </row>
            ) : null}
            {m.via === "stella" ? (
              <row gap={5} align="center">
                <StellaCharacter size={12} state="idle" eyeColor={tk.c.surfaceBase} />
                <text {...SMALL} color={tk.c.textWeaker}>
                  {t("messages.viaStella")}
                </text>
              </row>
            ) : null}
            {caption ? (
              <text {...SMALL} color={tk.c.textWeaker}>
                {caption}
              </text>
            ) : null}
          </row>
        ) : null}
        {last && mine && !showName ? null : null}
      </col>
    </row>
  );
});

function ActivityLine({ activity, people }: { activity: SocialThread["activity"]; people: Record<string, SocialPerson> }) {
  const t = useT();
  const tk = useTokens();
  const typing = activity.filter((a) => a.kind === "typing").map((a) => people[a.personId]?.name.split(" ")[0] ?? t("messages.someone"));
  const stella = activity.filter((a) => a.kind === "stella").map((a) => people[a.personId]?.name.split(" ")[0] ?? t("messages.someone"));
  if (typing.length === 0 && stella.length === 0) return null;
  const label = stella.length > 0 ? t("messages.activity.stellaWorking", { name: stella[0] }) : typing.length === 1 ? t("messages.activity.typingOne", { name: typing[0] }) : t("messages.activity.typingMany", { names: typing.join(", ") });
  return (
    <row gap={8} align="center" pl={AVATAR + AVATAR_GAP + 4} pt={8} h={28}>
      {stella.length > 0 ? <StellaCharacter size={14} state="working" eyeColor={tk.c.surfaceBase} /> : <WorkingDots />}
      <text {...SMALL} color={tk.c.textWeak} nowrap>
        {label}
      </text>
    </row>
  );
}

export function useConversationPresentation(conversation: SocialConversation | null) {
  const t = useT();
  const tPlural = useTPlural();
  const inbox = useSocialInbox();
  if (!conversation) return null;
  const team = conversation.communityId ? inbox?.communities.find((c) => c.id === conversation.communityId) : undefined;
  const peer = conversation.peer;
  const subtitle =
    conversation.kind === "dm"
      ? peer?.status || (peer?.presence === "online" ? t("messages.presence.online") : peer?.presence === "idle" ? t("messages.presence.idle") : `@${peer?.handle ?? ""}`)
      : conversation.kind === "channel"
        ? conversation.topic || (team?.name ?? "")
        : tPlural("messages.members", conversation.memberCount);
  return { title: conversation.title, subtitle, team, peer };
}

/** The conversation's name, who it is with, and its actions; drawn above the conversation where the list sits beside it. */
export function ConversationHeader({ conversation }: { conversation: SocialConversation }) {
  const t = useT();
  const tk = useTokens();
  const p = useConversationPresentation(conversation)!;
  return (
    <row w="full" h={52} px={16} gap={12} align="center" shrink={false} borderSides={[0, 0, 1, 0]} border={tk.c.borderWeak}>
      {conversation.kind === "channel" ? (
        <box w={30} h={30} center radius={radius.lg} fill={mixOklch(tk.c.foreground, tk.dark ? 8 : 5, "transparent")}>
          <ChannelGlyph size={16} isPrivate={conversation.private} color={tk.c.textBase} />
        </box>
      ) : conversation.kind === "group" ? (
        <GroupAvatar size={30} />
      ) : (
        <PersonAvatar id={p.peer?.id ?? conversation.id} name={conversation.title} size={30} presence={p.peer?.presence} />
      )}
      <col grow={1} minW={0}>
        <row gap={8} align="center">
          <text {...HEADER_TITLE} color={tk.c.textStrong} nowrap truncate shrink>
            {conversation.title}
          </text>
          {conversation.kind === "channel" && p.team ? (
            <text {...SMALL} size={fontSize.sm} color={tk.c.textWeaker} nowrap>
              {p.team.name}
            </text>
          ) : null}
        </row>
        <row gap={6} align="center">
          {conversation.kind === "dm" && p.peer?.presence && p.peer.presence !== "offline" ? <box w={7} h={7} radius={radius.full} fill={PRESENCE_COLORS[p.peer.presence]} /> : null}
          <text {...SMALL} size={fontSize.sm} color={tk.c.textWeak} nowrap truncate>
            {p.subtitle}
          </text>
        </row>
      </col>
      <row gap={2} align="center" shrink={false}>
        <IconButton id="messages-header-call" icon={MessagesIcons.Phone} label={t("messages.header.call")} title={t("messages.header.call")} size="md" />
        <IconButton id="messages-header-pins" icon={MessagesIcons.Pin} label={t("messages.header.pins")} title={t("messages.header.pins")} size="md" />
        <IconButton id="messages-header-search" icon={Icons.stella.Search} label={t("messages.header.search")} title={t("messages.header.search")} size="md" />
        {conversation.kind !== "dm" ? <IconButton id="messages-header-members" icon={MessagesIcons.Users} label={t("messages.header.members")} title={t("messages.header.members")} size="md" /> : null}
        <IconButton id="messages-header-more" icon={Icons.stella.MoreHorizontal} label={t("messages.header.more")} title={t("messages.header.more")} size="md" />
      </row>
    </row>
  );
}

/** One conversation's messages: day lines, the unread line, people's bubbles with their pictures, and who is typing. */
export const ConversationTimeline = memo(function ConversationTimeline({ conversationId, topInset, bottomInset }: { conversationId: string; topInset: number; bottomInset: number }) {
  const t = useT();
  const tk = useTokens();
  const l = bubbleLook(tk);
  const thread = useSocialThread(conversationId);
  const inbox = useSocialInbox();
  const meId = inbox?.me?.id;
  const conversation = thread?.conversation ?? null;
  const [readMark] = useState(() => ({ lastReadSeq: conversation?.lastReadSeq ?? 0, unread: conversation?.unread ?? 0 }));
  const rows = useMemo(() => (thread ? buildRows(thread.messages, readMark.lastReadSeq, readMark.unread) : []), [thread, readMark]);
  useEffect(() => {
    const last = thread?.messages[thread.messages.length - 1];
    if (last) void socialCall("social.markRead", { conversationId, seq: last.seq });
  }, [conversationId, thread]);
  if (!thread || !conversation) return null;
  const showNames = conversation.kind !== "dm";
  return (
    <col id={`messages-timeline-${conversationId.replace(/[^\w-]/gu, "_")}`} w="full" h="full" scrollY stickBottom>
      <col w="full" grow={1} />
      <col w="full" maxW={CONTENT_MAX_W} selfAlign="center" px={24} pt={topInset} pb={bottomInset}>
        {rows.map((row) => {
          if (row.kind === "day") return <ChatTimeDivider key={row.key} timestampMs={row.at} />;
          if (row.kind === "unread")
            return (
              <row key={row.key} w="full" align="center" gap={10} py={10}>
                <box grow={1} h={1} fill={l.divider} />
                <text {...SMALL} weight={600} color={l.unreadText} nowrap>
                  {t("messages.newMessages")}
                </text>
                <box grow={1} h={1} fill={l.divider} />
              </row>
            );
          if (row.kind === "system")
            return (
              <row key={row.key} w="full" justify="center" py={6}>
                <text {...SMALL} color={tk.c.textWeaker} textAlign="center">
                  {systemText(row.message, thread.people, meId, t)}
                </text>
              </row>
            );
          const m = row.message;
          return <MessageRow key={row.key} m={m} first={row.first} last={row.last} mine={m.authorId === meId} author={m.authorId ? thread.people[m.authorId] : undefined} showName={showNames} conversationId={conversationId} />;
        })}
        <ActivityLine activity={thread.activity} people={thread.people} />
      </col>
    </col>
  );
});