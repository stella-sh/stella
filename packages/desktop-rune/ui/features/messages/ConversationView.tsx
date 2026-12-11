import { Fragment, memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ScrollPos } from "../../rune";
import type { SocialConversation, SocialConversationKind, SocialMessage, SocialPerson, SocialSystemEvent, SocialThread } from "@stella/contracts/backend/social";
import { useT, useTPlural, useLocale } from "@/shared/i18n";
import { translateNow } from "@/shared/i18n/active-translator";
import { copyTextToClipboard } from "@/shared/lib/clipboard";
import { DropdownMenu, Icon, IconButton, Icons, MenuItem, MenuLabel, MenuRadioItem, MenuSeparator, showToast, WorkingDots } from "../../kit";
import { StellaCharacter } from "../../kit/StellaCharacter";
import { derive, fixed, fontSize, look, mixOklch, radius, useTokens, type Tokens } from "../../theme";
import { useChatSurfaceLook } from "../../chat/chat-text";
import { ChatTimeDivider } from "../../chat/ChatTimeDivider";
import { MessagesIcons } from "./icons";
import { ChannelGlyph, GroupAvatar, PersonAvatar, PRESENCE_COLORS } from "./PersonAvatar";
import { messagesNav, useSidebarCollapsed, useMessagesNavValue } from "./messages-nav";
import { holdFocus, socialCall, useSocialActivity, useSocialInbox, useSocialInboxValue } from "./social-source";
import { useTileSource } from "./attachment-pictures";
import { ChatRowHydrationContext, useChatRowHydrated, type RowHydrationStore } from "../../chat/row-visibility";
import { canPin, messagesLinks } from "./messages-links";
import { EmojiPicker } from "./EmojiPicker";
import { EmoteMessageMenuItems, EmoteMessageText, ReactionGlyph } from "./emotes/EmoteParts";
import { useCommunityOf, useSendableEmotes } from "./emotes/emotes-store";
import { textDir } from "./text-dir";
import { cleanPeopleText, PEOPLE_MARKDOWN_HINT, peoplePlainText, urlHost } from "./people-text";
import { cleanFileName, fileNameParts, runsCode } from "./attachment-name";
import { openReceivedFile, showReceivedFileInFolder } from "./received-files";
import { revealLabel } from "@/shared/lib/reveal-in-folder";
import { linkHref } from "../../chat/text-links";
import { openPersonLink, PeopleMarkdown } from "./PeopleMarkdown";
import { TeamMenuButton } from "./team/TeamMenu";
import { messageDialogs } from "./MessageDialogs";
import { useThreadWindow } from "./thread-window";
import { useOnScreenConversation } from "./notify/on-screen";
import { handleBesideName, nameInText, handleText } from "./person-name";
import { messagesPanel, useMessagesPanel } from "./search/panel-store";
import { rune } from "../../chat/engine";
import { clockTime, sameDay } from "./time";
import { CallHeaderButton } from "../calls/CallHeaderButton";
import { CallLine } from "../calls/CallLine";
import { messagesOutbox, useOutboxEntries, withOutbox } from "./outbox";
import { OutboxStatus, UploadBar } from "./OutboxStatus";

const NAME = look(fontSize.sm, 600, { lh: 1.3 });
const SMALL = look(fontSize.xs, 400, { lh: 1.35 });
const HEADER_TITLE = look(fontSize.lg, 600, { lh: 1.25, em: -0.01 });
const QUICK_REACTIONS = ["👍", "❤️", "😂", "🎉", "😮", "🙏"];
const RUN_GAP_MS = 5 * 60_000;
const AVATAR = 30;
const AVATAR_GAP = 10;
const CONTENT_MAX_W = 800;

export const bubbleLook = (t: Tokens) =>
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
    unreadText: fixed.badge,
    mention: t.dark ? mixOklch(t.c.primary, 16, t.c.background) : mixOklch(t.c.primary, 10, t.c.background),
    highlight: mixOklch(t.c.primary, t.dark ? 16 : 10, "transparent"),
    card: t.dark ? mixOklch(t.c.foreground, 5, t.c.background) : mixOklch(t.c.foreground, 3, t.c.background),
  }));

type Row =
  | { kind: "day"; key: string; at: number }
  | { kind: "unread"; key: string }
  | { kind: "system"; key: string; message: SocialMessage }
  | { kind: "call"; key: string; seq: number; started: SocialMessage | null; ended: SocialMessage | null }
  | { kind: "message"; key: string; message: SocialMessage; first: boolean; last: boolean };

/** A message's row key: a message sent from this computer keeps the key of its pending row. */
const rowKeyOf = (m: SocialMessage): string => messagesOutbox.rowKey(m.id) ?? (m.id.startsWith("outbox:") ? messagesOutbox.pendingRowKey(m.id.slice(7)) : `m-${m.seq}`);
/** A message row's element id. A message sent from here keeps its pending row's id, so the engine doesn't swap the element when the server copy lands. */
const messageElementId = (m: SocialMessage): string => {
  const key = rowKeyOf(m);
  return key.startsWith("m-") ? `messages-msg-${m.seq}` : `messages-msg-${key}`;
};

export function buildRows(messages: SocialMessage[], lastReadSeq: number, unread: number): Row[] {
  const rows: Row[] = [];
  // A call reads as one line: each call_started pairs with the next call_ended, which carries it.
  const startedOf = new Map<number, SocialMessage>();
  let open: SocialMessage | null = null;
  for (const m of messages) {
    if (m.system?.event === "call_started") open = m;
    else if (m.system?.event === "call_ended" && open) {
      startedOf.set(m.seq, open);
      open = null;
    }
  }
  const paired = new Set([...startedOf.values()].map((m) => m.seq));
  let prev: SocialMessage | null = null;
  messages.forEach((m, i) => {
    if (paired.has(m.seq)) return;
    if (!prev || !sameDay(prev.createdAt, m.createdAt)) rows.push({ kind: "day", key: `day-${m.seq}`, at: m.createdAt });
    if (unread > 0 && m.seq === lastReadSeq + 1) rows.push({ kind: "unread", key: "unread" });
    if (m.system?.event === "call_started" || m.system?.event === "call_ended") {
      const started = m.system.event === "call_started" ? m : (startedOf.get(m.seq) ?? null);
      rows.push({ kind: "call", key: `m-${m.seq}`, seq: started?.seq ?? m.seq, started, ended: m.system.event === "call_ended" ? m : null });
      prev = m;
      return;
    }
    if (m.system) {
      rows.push({ kind: "system", key: `m-${m.seq}`, message: m });
      prev = m;
      return;
    }
    const next = messages[i + 1];
    const joinsPrev = Boolean(prev && !prev.system && prev.authorId === m.authorId && m.createdAt - prev.createdAt < RUN_GAP_MS && sameDay(prev.createdAt, m.createdAt) && !(unread > 0 && m.seq === lastReadSeq + 1));
    const joinsNext = Boolean(next && !next.system && next.authorId === m.authorId && next.createdAt - m.createdAt < RUN_GAP_MS && sameDay(next.createdAt, m.createdAt) && !(unread > 0 && next.seq === lastReadSeq + 1));
    rows.push({ kind: "message", key: rowKeyOf(m), message: m, first: !joinsPrev, last: !joinsNext });
    prev = m;
  });
  return rows;
}

export function systemText(m: { system?: SocialSystemEvent | null }, people: Record<string, { name: string; handle?: string | null }>, meId: string | undefined, t: ReturnType<typeof useT>, kind?: SocialConversationKind): string {
  const name = (id: string | undefined) => nameInText(id ? people[id] : undefined, t("messages.someone"));
  const e = m.system!;
  const actorId = "actorId" in e ? e.actorId : undefined;
  const byMe = actorId !== undefined && actorId === meId;
  const actor = name(actorId);
  switch (e.event) {
    case "created":
      if (kind === "channel") return byMe ? t("messages.system.youCreatedChannel") : t("messages.system.createdChannel", { name: actor });
      return byMe ? t("messages.system.youCreated") : t("messages.system.created", { name: actor });
    case "added": {
      const others = e.targetIds.filter((id) => id !== meId).map(name).join(", ");
      if (byMe) return t("messages.system.youAdded", { people: others });
      if (meId && e.targetIds.includes(meId)) return others ? t("messages.system.addedYouAnd", { name: actor, people: others }) : t("messages.system.addedYou", { name: actor });
      return t("messages.system.added", { name: actor, people: others });
    }
    case "joined":
      return byMe ? t("messages.system.youJoined") : t("messages.system.joined", { name: actor });
    case "left":
      return byMe ? t("messages.system.youLeft") : t("messages.system.left", { name: actor });
    case "removed":
      if (byMe) return t("messages.system.youRemoved", { person: name(e.targetId) });
      if (e.targetId === meId) return t("messages.system.removedYou", { name: actor });
      return t("messages.system.removed", { name: actor, person: name(e.targetId) });
    case "renamed":
      return byMe ? t("messages.system.youRenamed", { title: e.title }) : t("messages.system.renamed", { name: actor, title: e.title });
    case "pinned":
      return byMe ? t("messages.system.youPinned") : t("messages.system.pinned", { name: actor });
    case "call_started":
      return byMe ? t("messages.system.youCallStarted") : t("messages.system.callStarted", { name: actor });
    case "call_ended":
      // Nobody answered: the timeline's call line's words, "No answer" for the person who called.
      if (e.durationMs > 0) return t("messages.system.callEnded");
      return e.startedBy !== undefined && e.startedBy === meId ? t("calls.timeline.noAnswer") : t("calls.timeline.missed");
  }
}

/** In your own bubble the accent would vanish into the bubble fill, so mentions and links take the bubble's text colour there. */
export function MessageText({ m, color, mine = false, conversationId }: { m: SocialMessage; color: string; mine?: boolean; conversationId?: string }) {
  const s = useChatSurfaceLook();
  const t = useTokens();
  const text = useMemo(() => cleanPeopleText(m.text), [m.text]);
  const rich = useMemo(() => PEOPLE_MARKDOWN_HINT.test(text), [text]);
  const communityId = useCommunityOf(conversationId);
  const spans = useMemo(
    () =>
      rich
        ? []
        : text
            .split(/(@[a-z0-9_]{3,20}\b|https?:\/\/[^\s<>]+[^\s<>.,;:!?'")\]])/giu)
            .filter(Boolean)
            .map((p) => (p.startsWith("@") ? (mine ? { t: p, c: color, w: 650 } : { t: p, c: t.c.primary, w: 550 }) : /^https?:/u.test(p) ? (mine ? { t: p, c: color, u: color, href: p } : { t: p, c: t.c.primary, href: p }) : { t: p })),
    [rich, text, t.c.primary, mine, color],
  );
  const chat = useMemo(() => ({ ...s.markdown, color }), [s.markdown, color]);
  const plain = rich ? (
    <col minW={0} dir={textDir(text)}>
      <PeopleMarkdown id={`social:${m.id}:${m.editedAt ?? 0}`} text={text} chat={chat} mine={mine} />
    </col>
  ) : (
    <text dir={textDir(text)} size={s.text.size} weight={s.text.weight} lineHeight={s.text.lineHeight} color={color} selectable wrapAnywhere spans={spans} onLink={(link) => { const href = linkHref(spans, link); if (href) openPersonLink(href); }} />
  );
  if (m.emotes) return <EmoteMessageText m={m} color={color} mine={mine} communityId={communityId} fallback={plain} />;
  return plain;
}
export function ReplyQuote({ preview, mine, conversationId }: { preview: NonNullable<SocialMessage["replyTo"]>; mine: boolean; conversationId: string }) {
  const t = useT();
  const tk = useTokens();
  const author = nameInText({ name: preview.authorName, handle: preview.authorHandle }, t("messages.someone"), true);
  const l = bubbleLook(tk);
  return (
    <row role="button" label={author} focusable w="fit" maxW="full" minW={0} gap={8} pl={8} pr={10} py={5} mb={4} radius={radius.lg} fill={l.quoteFill} align="stretch" onPress={() => messagesNav.jumpTo(conversationId, preview.seq)}>
      <box w={2.5} radius={radius.xs} fill={mine ? mixOklch(tk.c.chatUserBubbleText, 45, "transparent") : l.quoteBar} shrink={false} />
      <col minW={0} shrink>
        <text {...NAME} size={fontSize.xs} color={mine ? tk.c.chatUserBubbleText : tk.c.textStrong} nowrap truncate>
          {author}
        </text>
        <text {...SMALL} size={fontSize.sm} color={mine ? mixOklch(tk.c.chatUserBubbleText, 75, "transparent") : tk.c.textWeak} maxLines={2} truncate dir={textDir(preview.text)}>
          {peoplePlainText(preview.text)}
        </text>
      </col>
    </row>
  );
}

export function Reactions({ m, conversationId, mine }: { m: SocialMessage; conversationId: string; mine: boolean }) {
  const tk = useTokens();
  const l = bubbleLook(tk);
  const communityId = useCommunityOf(conversationId);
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
          onPress={() => react(conversationId, m, r.emoji)}
        >
          <ReactionGlyph reaction={r} communityId={communityId} />
          <text size={fontSize.xs} weight={600} lineHeight={14} features="'tnum' 1" color={r.mine ? tk.c.textStrong : tk.c.textWeak}>
            {String(r.count)}
          </text>
        </row>
      ))}
    </row>
  );
}

export function LinkCard({ preview, conversationId }: { preview: NonNullable<SocialMessage["linkPreview"]>; conversationId: string }) {
  const tk = useTokens();
  const l = bubbleLook(tk);
  const image = useTileSource(conversationId, preview.imageAttachmentId);
  const host = urlHost(preview.url);
  if (!host) return null;
  const site = cleanPeopleText(preview.siteName).replace(/\s+/gu, " ").trim();
  const where = site && site.toLowerCase() !== host.replace(/^www\./u, "") && site.toLowerCase() !== host ? `${host} · ${site}` : host;
  return (
    <col role="link" label={`${preview.title || host} (${host})`} focusable w={340} maxW="full" mt={6} radius={radius.xl} fill={l.card} border={tk.c.borderWeak} hover={mixOklch(tk.c.foreground, tk.dark ? 9 : 5, l.card)} onPress={() => openPersonLink(preview.url)}>
      {image ? <image src={image} w="full" h={170} maxRasterPt={340} fit="cover" corners={[radius.xl, radius.xl, 0, 0]} /> : null}
      <col w="full" py={10} px={12} gap={3}>
        <text {...SMALL} color={tk.c.textWeaker} nowrap truncate>
          {where}
        </text>
        {preview.title ? (
          <text {...NAME} size={fontSize.base} color={tk.c.primary} maxLines={2} truncate>
            {preview.title}
          </text>
        ) : null}
        {preview.description ? (
          <text {...SMALL} size={fontSize.sm} color={tk.c.textWeak} maxLines={3} truncate>
            {preview.description}
          </text>
        ) : null}
      </col>
    </col>
  );
}

/** A picture's drawn size, known from its width and height before it loads (the row estimate uses it too, so a jump lands where it means to). */
function imageTileSize(attachment: { width?: number; height?: number }): { w: number; h: number } {
  const w = attachment.width && attachment.width < 320 ? attachment.width : 320;
  const h = attachment.width && attachment.height ? Math.min(420, Math.round((w * attachment.height) / attachment.width)) : 240;
  return { w, h };
}

export function ImageAttachment({ conversationId, attachment }: { conversationId: string; attachment: SocialMessage["attachments"][number] }) {
  const tk = useTokens();
  const local = messagesOutbox.thumb(attachment.id);
  const remote = useTileSource(conversationId, local ? null : attachment.id);
  const src = local ?? remote;
  const { w, h } = imageTileSize(attachment);
  return (
    <box w={w} h={h} radius={radius["3xl"]} fill={src ? undefined : bubbleLook(tk).chip}>
      {src ? <image role="button" label={cleanFileName(attachment.name)} src={src} w={w} h={h} maxRasterPt={Math.max(w, h)} fit="cover" radius={radius["3xl"]} onPress={() => void openAttachment(conversationId, attachment)} /> : null}
      <UploadBar conversationId={conversationId} attachmentId={attachment.id} corner={radius["3xl"]} />
    </box>
  );
}

/** Attachments shown as file chips (pictures draw inline and open in the viewer instead). */
const fileAttachments = (m: SocialMessage) => m.attachments.filter((a) => !a.contentType.startsWith("image/"));

const openAttachment = (conversationId: string, attachment: SocialMessage["attachments"][number]) => openReceivedFile(conversationId, attachment);

/** What a reply bar names when the message has no words: its one picture, its file, or how many. */
const replyAttachments = (m: SocialMessage) =>
  m.attachments.length > 0 ? { count: m.attachments.length, image: m.attachments[0]!.contentType.startsWith("image/"), name: m.attachments[0]!.name } : undefined;

/** Opens a file through the system; a type that runs code asks first, naming what it is and who sent it. */
function openFile(conversationId: string, attachment: SocialMessage["attachments"][number], from: string) {
  const { stem, ext } = fileNameParts(attachment.name);
  if (!runsCode(ext)) return void openAttachment(conversationId, attachment);
  messageDialogs.open({ kind: "openFile", name: stem + ext, ext, from, open: () => void openAttachment(conversationId, attachment) });
}

const fileIcon = (ext: string, contentType: string) =>
  runsCode(ext)
    ? Icons.stella.AlertCircle
    : contentType.startsWith("image/")
      ? Icons.stella.Image
      : contentType.startsWith("video/")
        ? Icons.stella.Film
        : contentType.startsWith("audio/")
          ? Icons.stella.Music
          : /^\.(zip|rar|7z|tar|gz|tgz|bz2|xz)$/u.test(ext)
            ? Icons.stella.Archive
            : /^\.(csv|xlsx?|ods|numbers)$/u.test(ext)
              ? Icons.stella.FileSpreadsheet
              : /^\.(pdf|docx?|odt|rtf|txt|md|pages)$/u.test(ext)
                ? Icons.stella.FileText
                : Icons.stella.File;

const formatBytes = (bytes: number) => (bytes < 1024 ? `${bytes} B` : bytes < 1024 * 1024 ? `${Math.round(bytes / 1024)} KB` : `${(bytes / (1024 * 1024)).toFixed(1)} MB`);

export function FileAttachment({ conversationId, attachment, mine, from }: { conversationId: string; attachment: SocialMessage["attachments"][number]; mine: boolean; from: string }) {
  const tk = useTokens();
  const l = bubbleLook(tk);
  const { stem, ext } = fileNameParts(attachment.name);
  const risky = runsCode(ext);
  return (
    <row id={`messages-file-${attachment.id}`} role="button" label={stem + ext} focusable w={280} maxW="full" h={52} px={12} gap={10} align="center" radius={radius.xl} fill={mine ? l.chipMine : l.card} border={tk.c.borderWeak} hover={mixOklch(tk.c.foreground, tk.dark ? 12 : 6, l.card)} onPress={() => openFile(conversationId, attachment, from)}>
      <box w={30} h={30} center radius={radius.md} fill={risky ? mixOklch(tk.c.danger, tk.dark ? 18 : 12, "transparent") : mixOklch(tk.c.foreground, tk.dark ? 10 : 6, "transparent")}>
        <Icon icon={fileIcon(ext, attachment.contentType)} size={16} color={risky ? tk.c.danger : tk.c.textBase} />
      </box>
      <col grow={1} minW={0}>
        <text {...NAME} size={fontSize.base} color={tk.c.textStrong} nowrap truncate="middle">
          {stem + ext}
        </text>
        <text {...SMALL} color={risky ? tk.c.danger : tk.c.textWeaker} nowrap>
          {ext ? `${ext.slice(1).toUpperCase()} · ${formatBytes(attachment.bytes)}` : formatBytes(attachment.bytes)}
        </text>
      </col>
      <Icon icon={Icons.stella.Download} size={15} color={tk.c.textWeak} />
      <UploadBar conversationId={conversationId} attachmentId={attachment.id} corner={radius.xl} />
    </row>
  );
}

function MessageMenu({ m, conversationId, mine, author, open, onOpenChange }: { m: SocialMessage; conversationId: string; mine: boolean; author: SocialPerson | undefined; open: boolean; onOpenChange: (open: boolean) => void }) {
  const t = useT();
  const tk = useTokens();
  const inbox = useSocialInbox();
  const first = nameInText(author, t("messages.someone"));
  const moderate = !mine && messagesLinks.canModerate(inbox, conversationId);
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
          <box key={emoji} id={`messages-menu-react-${emoji}`} role="button" label={emoji} focusable w={30} h={30} center radius={radius.full} hover={mixOklch(tk.c.foreground, 9, "transparent")} onPress={() => { onOpenChange(false); react(conversationId, m, emoji); }}>
            <text size={fontSize.xl} lineHeight={20}>
              {emoji}
            </text>
          </box>
        ))}
      </row>
      <MenuSeparator />
      {m.deleted ? null : fileAttachments(m).map((attachment, i, all) => {
        const { stem, ext } = fileNameParts(attachment.name);
        const which = all.length > 1 ? ` · ${stem + ext}` : "";
        return (
          <Fragment key={attachment.id}>
            <MenuItem id={`messages-action-open-file-${i}`} icon={Icons.stella.ExternalLink} onSelect={() => openFile(conversationId, attachment, first)}>
              {t("contextMenu.open") + which}
            </MenuItem>
            <MenuItem id={`messages-action-show-file-${i}`} icon={Icons.stella.Folder} onSelect={() => void showReceivedFileInFolder(conversationId, attachment)}>
              {revealLabel() + which}
            </MenuItem>
          </Fragment>
        );
      })}
      <MenuItem id="messages-action-reply" icon={Icons.stella.Reply} onSelect={() => messagesNav.replyTo({ conversationId, seq: m.seq, authorName: nameInText(author, t("messages.someone")), text: m.text, attachments: replyAttachments(m) })}>
        {t("messages.actions.reply")}
      </MenuItem>
      {canPin(inbox, conversationId) ? (
        <MenuItem id="messages-action-pin" icon={MessagesIcons.Pin} onSelect={() => void socialCall("social.pin", { conversationId, seq: m.seq, on: !m.pinned }).catch(() => showToast(t("messages.failed")))}>
          {m.pinned ? t("messages.actions.unpin") : t("messages.actions.pin")}
        </MenuItem>
      ) : null}
      {m.text ? (
        <MenuItem id="messages-action-copy" icon={Icons.stella.Copy} onSelect={() => void copyTextToClipboard(m.text)}>
          {t("messages.actions.copy")}
        </MenuItem>
      ) : null}
      {(m.emotes || m.reactions.some((r) => r.emote)) && !m.deleted ? <EmoteMessageMenuItems m={m} conversationId={conversationId} /> : null}
      {mine ? (
        <>
          {m.text ? (
            <MenuItem id="messages-action-edit" icon={Icons.stella.Pencil} onSelect={() => messagesNav.edit({ conversationId, seq: m.seq })}>
              {t("messages.actions.edit")}
            </MenuItem>
          ) : null}
          <MenuSeparator />
          <MenuItem id="messages-action-delete" icon={Icons.stella.Trash2} destructive onSelect={() => messageDialogs.open({ kind: "delete", conversationId, seq: m.seq })}>
            {t("messages.actions.delete")}
          </MenuItem>
        </>
      ) : (
        <>
          <MenuSeparator />
          {moderate ? (
            <MenuItem id="messages-action-remove" icon={Icons.stella.Trash2} destructive onSelect={() => messagesLinks.removeMessage(conversationId, m.seq)}>
              {t("messages.actions.remove")}
            </MenuItem>
          ) : null}
          <MenuItem id="messages-action-report" icon={MessagesIcons.Flag} destructive onSelect={() => messageDialogs.open({ kind: "report", target: { kind: "message", conversationId, seq: m.seq }, personId: m.authorId ?? undefined, name: first })}>
            {t("messages.actions.report")}
          </MenuItem>
          {author ? (
            <MenuItem id="messages-action-block" icon={MessagesIcons.Ban} destructive onSelect={() => messageDialogs.open({ kind: "block", personId: author.id, name: first })}>
              {t("messages.actions.block", { name: first })}
            </MenuItem>
          ) : null}
        </>
      )}
    </DropdownMenu>
  );
}

/** `ownUrl` is the picture your own `:name:` draws as here, so picking it again leaves the chip it made (keyed by that picture). */
function react(conversationId: string, m: SocialMessage, emoji: string, ownUrl?: string) {
  const held = m.reactions.find((r) => r.emoji === emoji || (ownUrl !== undefined && r.emote?.url === ownUrl));
  void socialCall("social.react", { conversationId, seq: m.seq, emoji: held?.mine ? held.emoji : emoji, on: !held?.mine }).catch(() => showToast(translateNow("messages.failed")));
}

/** The hover action bar's width, held empty on rows that aren't in use so text never reflows when it appears. */
const ACTIONS_W = 88;

function HoverActions({ m, conversationId, mine, author, open, setOpen, picker, setPicker }: { m: SocialMessage; conversationId: string; mine: boolean; author: SocialPerson | undefined; open: boolean; setOpen: (open: boolean) => void; picker: boolean; setPicker: React.Dispatch<React.SetStateAction<boolean>> }) {
  const t = useT();
  const tk = useTokens();
  const l = bubbleLook(tk);
  const pickerAnchor = `messages-react-${m.seq}`;
  const communityId = useCommunityOf(conversationId);
  const sendable = useSendableEmotes(communityId);
  return (
    <row gap={0} align="center" justify="center" w={ACTIONS_W} shrink={false} h={32} radius={radius.full} fill={l.actionBar} border={tk.c.borderWeak} shadow={[0, 2, mixOklch(fixed.black, tk.dark ? 30 : 8, "transparent")]} hoverOpacity={open || picker ? undefined : [0, 1]} opacity={open || picker ? 1 : undefined} motion={{ dur: 0.12 }}>
      <IconButton id={pickerAnchor} icon={MessagesIcons.Smile} label={t("messages.actions.react")} title={t("messages.actions.react")} size="sm" expanded={picker} onPress={() => setPicker((v) => !v)} />
      <IconButton id={`messages-reply-${m.seq}`} icon={Icons.stella.Reply} label={t("messages.actions.reply")} title={t("messages.actions.reply")} size="sm" onPress={() => messagesNav.replyTo({ conversationId, seq: m.seq, authorName: nameInText(author, t("messages.someone")), text: m.text, attachments: replyAttachments(m) })} />
      <MessageMenu m={m} conversationId={conversationId} mine={mine} author={author} open={open} onOpenChange={setOpen} />
      <EmojiPicker id={`${pickerAnchor}-picker`} anchor={pickerAnchor} open={picker} communityId={communityId} onClose={() => setPicker(false)} onPick={(emoji) => react(conversationId, m, emoji, sendable.find((e) => `:${e.name}:` === emoji)?.url)} />
    </row>
  );
}

export const MessageRow = memo(function MessageRow({ m, first, mine, author, showName, conversationId, highlight = false, editing = false, actions = true }: { m: SocialMessage; first: boolean; last?: boolean; mine: boolean; author: SocialPerson | undefined; showName: boolean; conversationId: string; highlight?: boolean; editing?: boolean; actions?: boolean }) {
  const locale = useLocale();
  const t = useT();
  const tk = useTokens();
  const [menuOpen, setMenuOpen] = useState(false);
  const [picker, setPicker] = useState(false);
  const [pointerIn, setPointerIn] = useState(false);
  const [focusIn, setFocusIn] = useState(false);
  const s = useChatSurfaceLook();
  const l = bubbleLook(tk);
  const fill = m.deleted ? "transparent" : mine ? tk.c.chatUserBubbleFill : m.mentionsMe ? l.mention : l.theirs;
  const color = m.deleted ? tk.c.textWeaker : mine ? tk.c.chatUserBubbleText : l.theirsText;
  const hasText = m.deleted || m.text.trim().length > 0;
  const images = m.deleted ? [] : m.attachments.filter((a) => a.contentType.startsWith("image/"));
  const files = m.deleted ? [] : m.attachments.filter((a) => !a.contentType.startsWith("image/"));
  const caption = m.editedAt && !m.deleted ? t("messages.edited") : null;
  const openAuthor = author ? () => messagesLinks.openPerson(author, `messages-author-${m.seq}`) : undefined;
  const pendingId = m.id.startsWith("outbox:") ? m.id.slice(7) : null;
  const acts = actions && !pendingId;
  // The action bar is built only for the row in use, not for every row on screen.
  const showActs = acts && !m.deleted && (pointerIn || focusIn || menuOpen || picker);
  const bubble = hasText ? (
    <col maxW="full" minW={0} py={s.user.py + 1} px={s.user.px + 1} radius={s.user.radius} fill={fill} border={m.deleted ? tk.c.borderWeak : editing ? tk.c.primary : undefined} align="start">
      {m.replyTo && !m.deleted ? <ReplyQuote preview={m.replyTo} mine={mine} conversationId={conversationId} /> : null}
      {m.deleted ? (
        <text {...SMALL} size={fontSize.base} color={color} italic>
          {t("messages.deleted")}
        </text>
      ) : (
        <MessageText m={m} color={color} mine={mine} conversationId={conversationId} />
      )}
    </col>
  ) : null;
  return (
    <row id={messageElementId(m)} onContextMenu={acts && !m.deleted ? () => setMenuOpen(true) : undefined} onHover={acts ? setPointerIn : undefined} onFocusWithin={acts ? setFocusIn : undefined} focusable={acts && !m.deleted} w="full" justify={mine ? "end" : "start"} align="start" gap={AVATAR_GAP} pt={first ? 10 : 2} px={6} mx={-6} radius={radius.xl} fill={highlight ? l.highlight : "transparent"} motion={{ dur: highlight ? 0.15 : 1.2 }} hoverGroup>
      {!mine && first ? (
        <box id={`messages-author-${m.seq}`} role="button" label={author?.name ?? t("messages.someone")} focusable radius={radius.full} onPress={openAuthor}>
          <PersonAvatar id={author?.id ?? "x"} name={author?.name ?? "?"} src={author?.avatarUrl} size={AVATAR} />
        </box>
      ) : null}
      {/* A grouped row holds the picture's place with a margin, not a spacer node: fewer nodes per row keep long scrolls cheap. */}
      <col maxW="78%" minW={0} ml={!mine && !first ? AVATAR + AVATAR_GAP : undefined} align={mine ? "end" : "start"} gap={2}>
        {!mine && first && showName ? (
          <row gap={8} align="center" pl={4} pb={2}>
            <text {...NAME} color={tk.c.textStrong} hoverColor={tk.c.primary} nowrap onPress={openAuthor}>
              {author?.name ?? t("messages.someone")}
            </text>
            {handleBesideName(author) ? (
              <text {...SMALL} color={tk.c.textWeak} nowrap>
                {handleBesideName(author)}
              </text>
            ) : null}
            <text {...SMALL} color={tk.c.textWeaker} nowrap>
              {clockTime(m.createdAt, locale)}
            </text>
          </row>
        ) : null}
        {/* The hover actions' place is padding until they show; the files column only exists when there are files. */}
        <row align="center" gap={6} justify={mine ? "end" : "start"} minW={0} pl={acts && mine && !m.deleted && !showActs ? ACTIONS_W + 6 : undefined} pr={acts && !mine && !m.deleted && !showActs ? ACTIONS_W + 6 : undefined}>
          {showActs && mine ? <HoverActions m={m} conversationId={conversationId} mine author={author} open={menuOpen} setOpen={setMenuOpen} picker={picker} setPicker={setPicker} /> : null}
          {images.length + files.length > 0 ? (
            <col minW={0} shrink align={mine ? "end" : "start"} gap={4}>
              {images.map((a) => (
                <ImageAttachment key={a.id} conversationId={conversationId} attachment={a} />
              ))}
              {files.map((a) => (
                <FileAttachment key={a.id} conversationId={conversationId} attachment={a} mine={mine} from={nameInText(author, t("messages.someone"))} />
              ))}
              {bubble}
            </col>
          ) : (
            bubble
          )}
          {showActs && !mine ? <HoverActions m={m} conversationId={conversationId} mine={false} author={author} open={menuOpen} setOpen={setMenuOpen} picker={picker} setPicker={setPicker} /> : null}
        </row>
        {m.linkPreview && !m.deleted ? <LinkCard preview={m.linkPreview} conversationId={conversationId} /> : null}
        <Reactions m={m} conversationId={conversationId} mine={mine} />
        {pendingId ? <OutboxStatus conversationId={conversationId} clientId={pendingId} /> : null}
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
      </col>
    </row>
  );
});

export function ConversationStart({ conversation }: { conversation: SocialConversation }) {
  const t = useT();
  const tk = useTokens();
  const p = useConversationPresentation(conversation)!;
  const title =
    conversation.kind === "dm" ? t("messages.start.dm", { name: conversation.title }) : conversation.kind === "channel" ? t("messages.start.channel", { name: conversation.title }) : t("messages.start.group", { name: conversation.title });
  return (
    <col w="full" gap={10} pt={24} pb={18} align="center">
      {conversation.kind === "dm" ? (
        <PersonAvatar id={p.peer?.id ?? conversation.id} name={conversation.title} src={p.peer?.avatarUrl} size={64} />
      ) : conversation.kind === "group" ? (
        <GroupAvatar size={64} src={conversation.avatarUrl} />
      ) : (
        <box w={64} h={64} center radius={radius["4xl"]} fill={mixOklch(tk.c.foreground, tk.dark ? 8 : 5, "transparent")}>
          <ChannelGlyph size={28} isPrivate={conversation.private} color={tk.c.textBase} />
        </box>
      )}
      <text {...HEADER_TITLE} size={fontSize["2xl"]} color={tk.c.textStrong} textAlign="center">
        {title}
      </text>
      {conversation.kind === "channel" && conversation.topic ? (
        <text {...SMALL} size={fontSize.base} color={tk.c.textWeak} textAlign="center" maxW={440}>
          {conversation.topic}
        </text>
      ) : conversation.kind === "dm" && p.peer ? (
        <text {...SMALL} size={fontSize.base} color={tk.c.textWeak}>
          {handleText(p.peer.handle)}
        </text>
      ) : null}
    </col>
  );
}
/** The typing line, fed by its own live view so the timeline doesn't re-render when someone types. */
function LiveActivity({
  conversationId,
  people,
  meId,
  notice,
}: {
  conversationId: string;
  people: Record<string, SocialPerson>;
  meId: string | undefined;
  notice: SocialThread["stellaNotice"];
}) {
  const live = useSocialActivity(conversationId);
  const known = useMemo(() => (live ? { ...live.people, ...people } : people), [live, people]);
  return <ActivityLine activity={live?.activity ?? NO_ACTIVITY} people={known} meId={meId} notice={notice} />;
}
const NO_ACTIVITY: SocialThread["activity"] = [];
const NOTICE_KEY = {
  needs_computer: "messages.activity.stellaNeedsComputer",
  failed: "messages.activity.stellaFailed",
  timed_out: "messages.activity.stellaTimedOut",
} as const satisfies Record<NonNullable<SocialThread["stellaNotice"]>, string>;

export function ActivityLine({
  activity: all,
  people,
  meId,
  notice,
}: {
  activity: SocialThread["activity"];
  people: Record<string, SocialPerson>;
  meId: string | undefined;
  notice?: SocialThread["stellaNotice"];
}) {
  const t = useT();
  const tk = useTokens();
  const activity = all.filter((a) => a.personId !== meId || a.kind === "stella");
  const typing = activity.filter((a) => a.kind === "typing").map((a) => nameInText(people[a.personId], t("messages.someone")));
  const stella = activity.filter((a) => a.kind === "stella").map((a) => nameInText(people[a.personId], t("messages.someone")));
  if (typing.length === 0 && stella.length === 0) {
    if (!notice) return null;
    return (
      <row gap={8} align="center" pl={AVATAR + AVATAR_GAP + 4} pt={8} h={28}>
        <StellaCharacter size={14} eyeColor={tk.c.surfaceBase} />
        <text {...SMALL} color={tk.c.textWeak} nowrap>
          {t(NOTICE_KEY[notice])}
        </text>
      </row>
    );
  }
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
  const guard = conversation.kind === "dm" ? handleBesideName(peer ?? undefined) : null;
  const plain =
    conversation.kind === "dm"
      ? peer?.status || (peer?.presence === "online" ? t("messages.presence.online") : peer?.presence === "idle" ? t("messages.presence.idle") : handleText(peer?.handle ?? ""))
      : conversation.kind === "channel"
        ? conversation.topic || (team?.name ?? "")
        : tPlural("messages.members", conversation.memberCount);
  const subtitle = guard && !plain.startsWith("@") ? `${guard} · ${plain}` : plain;
  return { title: conversation.title, subtitle, team, peer };
}

export function ConversationMenu({ conversation }: { conversation: SocialConversation }) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const notify = (level: SocialConversation["notify"]) => void socialCall("social.setNotify", { conversationId: conversation.id, notify: level }).catch(() => showToast(t("messages.failed")));
  const peer = conversation.peer;
  const first = nameInText(peer, conversation.title);
  return (
    <DropdownMenu
      id="messages-header-more"
      open={open}
      onOpenChange={setOpen}
      side="bottom"
      align="end"
      minW={230}
      trigger={(trigger) => <IconButton id={trigger.id} icon={Icons.stella.MoreHorizontal} label={t("messages.header.more")} title={t("messages.header.more")} size="md" expanded={trigger.open} onPress={trigger.toggle} />}
    >
      <MenuLabel>{t("messages.notify.title")}</MenuLabel>
      <MenuRadioItem id="messages-notify-all" checked={conversation.notify === "all"} onSelect={() => notify("all")}>
        {t("messages.notify.all")}
      </MenuRadioItem>
      <MenuRadioItem id="messages-notify-mentions" checked={conversation.notify === "mentions"} onSelect={() => notify("mentions")}>
        {t("messages.notify.mentions")}
      </MenuRadioItem>
      <MenuRadioItem id="messages-notify-none" checked={conversation.notify === "none"} onSelect={() => notify("none")}>
        {t("messages.notify.none")}
      </MenuRadioItem>
      <MenuSeparator />
      {conversation.kind === "dm" && peer ? (
        <>
          <MenuItem id="messages-more-profile" icon={MessagesIcons.Users} onSelect={() => messagesLinks.openPerson(peer)}>
            {t("messages.more.profile")}
          </MenuItem>
          <MenuSeparator />
          <MenuItem id="messages-more-report" icon={MessagesIcons.Flag} destructive onSelect={() => messageDialogs.open({ kind: "report", target: { kind: "person", personId: peer.id }, personId: peer.id, name: first })}>
            {t("messages.more.report", { name: first })}
          </MenuItem>
          <MenuItem id="messages-more-block" icon={MessagesIcons.Ban} destructive onSelect={() => messageDialogs.open({ kind: "block", personId: peer.id, name: first })}>
            {t("messages.actions.block", { name: first })}
          </MenuItem>
        </>
      ) : conversation.kind === "group" ? (
        <>
          <MenuItem id="messages-more-members" icon={MessagesIcons.Users} onSelect={() => messagesLinks.teamAdmin({ kind: "members", conversationId: conversation.id })}>
            {t("messages.more.groupSettings")}
          </MenuItem>
          <MenuSeparator />
          <MenuItem id="messages-more-leave" icon={Icons.stella.LogOut} destructive onSelect={() => messageDialogs.open({ kind: "leave", conversationId: conversation.id, title: conversation.title })}>
            {t("messages.more.leaveGroup")}
          </MenuItem>
        </>
      ) : (
        <MenuItem id="messages-more-leave" icon={Icons.stella.LogOut} destructive onSelect={() => messageDialogs.open({ kind: "leave", conversationId: conversation.id, title: `#${conversation.title}` })}>
          {t("messages.more.leaveChannel")}
        </MenuItem>
      )}
    </DropdownMenu>
  );
}
/** The conversation's name, who it is with, and its actions; drawn above the conversation where the list sits beside it. */
export function ConversationHeader({ conversation }: { conversation: SocialConversation }) {
  const t = useT();
  const tk = useTokens();
  const p = useConversationPresentation(conversation)!;
  const panel = useMessagesPanel();
  const listHidden = useSidebarCollapsed();
  const peer = conversation.kind === "dm" ? p.peer : null;
  const openPeer = peer ? () => messagesLinks.openPerson(peer, "messages-header-person") : undefined;
  return (
    <row w="full" h={52} px={16} gap={12} align="center" shrink={false} borderSides={[0, 0, 1, 0]} border={tk.c.borderWeak}>
      {conversation.kind === "channel" ? (
        <box w={30} h={30} center radius={radius.lg} fill={mixOklch(tk.c.foreground, tk.dark ? 8 : 5, "transparent")}>
          <ChannelGlyph size={16} isPrivate={conversation.private} color={tk.c.textBase} />
        </box>
      ) : conversation.kind === "group" ? (
        <GroupAvatar size={30} src={conversation.avatarUrl} />
      ) : (
        <box id="messages-header-person" role="button" label={conversation.title} focusable radius={radius.full} onPress={openPeer}>
          <PersonAvatar id={p.peer?.id ?? conversation.id} name={conversation.title} size={30} presence={p.peer?.presence} />
        </box>
      )}
      <col grow={1} minW={0} onPress={openPeer}>
        <row gap={8} align="center">
          <text {...HEADER_TITLE} color={tk.c.textStrong} nowrap truncate shrink dir={textDir(conversation.title)}>
            {conversation.title}
          </text>
          {conversation.kind === "channel" && p.team && conversation.topic ? (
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
        <CallHeaderButton conversation={conversation} />
        <IconButton id="messages-header-pins" icon={MessagesIcons.Pin} label={t("messages.header.pins")} title={t("messages.header.pins")} size="md" active={panel.kind === "pins"} onPress={() => messagesPanel.toggle("pins")} />
        <IconButton id="messages-header-search" icon={Icons.stella.Search} label={t("messages.header.search")} title={t("messages.header.search")} size="md" active={panel.kind === "search"} onPress={() => messagesPanel.toggle("search")} />
        {p.team && listHidden ? <TeamMenuButton team={p.team} size="md" /> : null}
        {conversation.kind !== "dm" ? <IconButton id="messages-header-members" icon={MessagesIcons.Users} label={t("messages.header.members")} title={t("messages.header.members")} size="md" onPress={() => messagesLinks.teamAdmin({ kind: "members", conversationId: conversation.id })} /> : null}
        <ConversationMenu conversation={conversation} />
      </row>
    </row>
  );
}

/** Same fade as Stella's chat where the timeline runs under the composer and dock. */
const END_FADE_STOPS: [number, number][] = [
  [0.4, 0.86],
  [0.72, 0.62],
  [1, 0.4],
];
const TOP_FADE = { size: 20, linear: true };

/** One conversation's messages: day lines, the unread line, people's bubbles with their pictures, and who is typing. */

const INITIAL_HYDRATE_ROWS = 16;
const HYDRATE_OVERSCAN_ROWS = 8;

/** A row's drawn height before it is built, so offscreen rows hold about the right space. */
function estimatedRowHeight(row: Row, showName: boolean): number {
  if (row.kind === "day") return 40;
  if (row.kind === "unread") return 38;
  if (row.kind === "system") return 30;
  if (row.kind === "call") return 56;
  const m = row.message;
  const lines = m.text ? Math.max(1, Math.min(24, Math.ceil(m.text.length / 60))) : 0;
  const files = m.attachments.reduce((sum, a) => sum + 6 + (a.contentType.startsWith("image/") ? imageTileSize(a).h : 52), 0);
  return (row.first ? 8 : 0) + (row.first && showName ? 22 : 0) + 18 + lines * 22 + (m.replyTo ? 46 : 0) + files + (m.linkPreview ? 90 : 0) + (m.reactions.length > 0 ? 30 : 0);
}

const KEEP_BUILT_ROWS = 24;
const HYDRATE_STEP = 8;
/** Rows built per frame when the window moves; rows on screen never wait. */
const BUILD_PER_FRAME = 3;
const RELEASE_PER_FRAME = 6;

const nextFrame = (run: () => void) => (typeof requestAnimationFrame === "function" ? requestAnimationFrame(run) : setTimeout(run, 16));

/** Which rows are built in full: the newest few, the ones around the viewport, and nothing else, so a long scroll doesn't leave hundreds of built rows behind it.
 *  A window move builds rows on screen at once and the overscan ones a few per frame, nearest first, then releases the far ones a few per frame: one ~200-op commit becomes several small ones. */
function createWindowHydrationStore(): RowHydrationStore {
  let key: string | null | undefined;
  let tail = new Set<string>();
  let near = new Set<string>();
  const extra = new Set<string>();
  /** What rows draw built right now; moves toward the wanted set a few rows per frame. */
  let shown = new Set<string>();
  let order: readonly string[] = [];
  let center = 0;
  let scheduled = false;
  const listeners = new Map<string, Set<() => void>>();
  const notify = (id: string) => {
    for (const listener of listeners.get(id) ?? []) listener();
  };
  const wanted = (id: string) => tail.has(id) || near.has(id) || extra.has(id);
  const show = (id: string) => {
    if (shown.has(id)) return;
    shown.add(id);
    notify(id);
  };
  const step = () => {
    scheduled = false;
    const index = new Map(order.map((id, i) => [id, i]));
    const distance = (id: string) => Math.abs((index.get(id) ?? center) - center);
    const adds = [...tail, ...near, ...extra].filter((id) => !shown.has(id)).sort((a, b) => distance(a) - distance(b));
    for (const id of adds.slice(0, BUILD_PER_FRAME)) show(id);
    if (adds.length <= BUILD_PER_FRAME) {
      const releases = [...shown].filter((id) => !wanted(id)).sort((a, b) => distance(b) - distance(a));
      for (const id of releases.slice(0, RELEASE_PER_FRAME)) {
        shown.delete(id);
        notify(id);
      }
      if (releases.length <= RELEASE_PER_FRAME) return;
    }
    schedule();
  };
  const schedule = () => {
    if (scheduled) return;
    scheduled = true;
    nextFrame(step);
  };
  return {
    reset(nextKey, initialIds) {
      if (nextKey !== key) {
        key = nextKey;
        tail = new Set(initialIds);
        near = new Set();
        extra.clear();
        shown = new Set(initialIds);
        return;
      }
      if (initialIds.every((id) => tail.has(id)) && initialIds.length === tail.size) return;
      tail = new Set(initialIds);
      // The newest rows draw at once (a new message must not wait a frame); rows that left the tail go with the next frames.
      for (const id of tail) show(id);
      schedule();
    },
    hydrateRange(visibleFirst, visibleLast, rowIds) {
      order = rowIds;
      // On screen now, without the overscan the caller added: these build in this commit.
      const onFirst = Math.max(0, visibleFirst + HYDRATE_OVERSCAN_ROWS);
      const onLast = Math.min(rowIds.length - 1, visibleLast - HYDRATE_OVERSCAN_ROWS);
      center = Math.round((onFirst + onLast) / 2);
      // The window moves in steps of a few rows, so scrolling commits once per step instead of once per row.
      const first = Math.floor(visibleFirst / HYDRATE_STEP) * HYDRATE_STEP;
      const last = Math.ceil((visibleLast + 1) / HYDRATE_STEP) * HYDRATE_STEP - 1;
      const next = new Set<string>();
      for (let i = Math.max(0, first); i <= Math.min(rowIds.length - 1, last); i += 1) next.add(rowIds[i]!);
      for (let i = onFirst; i <= onLast; i += 1) show(rowIds[i]!);
      if (next.size === near.size && [...next].every((id) => near.has(id))) return;
      const keep = new Set<string>();
      for (let i = Math.max(0, first - KEEP_BUILT_ROWS); i <= Math.min(rowIds.length - 1, last + KEEP_BUILT_ROWS); i += 1) if (near.has(rowIds[i]!)) keep.add(rowIds[i]!);
      near = new Set([...keep, ...next]);
      schedule();
    },
    hydrateId(rowId) {
      extra.add(rowId);
      show(rowId);
    },
    isHydrated: (id) => shown.has(id),
    subscribe(rowId, listener) {
      let set = listeners.get(rowId);
      if (!set) listeners.set(rowId, (set = new Set()));
      set.add(listener);
      return () => {
        set!.delete(listener);
        if (set!.size === 0) listeners.delete(rowId);
      };
    },
  };
}/** Only rows near the viewport are built in full; the rest are sized boxes carrying the row's id, so jumps still find them. */
function HydratedRow({ rowKey, id, h, eager, children }: { rowKey: string; id: string | undefined; h: number; eager: boolean; children: React.ReactElement }) {
  const hydrated = useChatRowHydrated(rowKey, eager);
  return hydrated ? children : <box id={id} w="full" h={h} />;
}

/** The same object while its content is unchanged, so memoized rows don't rebuild on every live update. */
function useStableValue<T>(value: T): T {
  const ref = useRef<{ value: T; json: string } | null>(null);
  const json = JSON.stringify(value ?? null);
  if (ref.current === null || ref.current.json !== json) ref.current = { value, json };
  return ref.current.value;
}
const NO_ARRIVED: string[] = [];

export const ConversationTimeline = memo(function ConversationTimeline({ conversationId, topInset, bottomInset }: { conversationId: string; topInset: number; bottomInset: number }) {
  const t = useT();
  const tPlural = useTPlural();
  const tk = useTokens();
  const l = bubbleLook(tk);
  const win = useThreadWindow(conversationId);
  const meId = useSocialInboxValue((i) => i?.me?.id);
  const navJump = useMessagesNavValue((n) => n.jump);
  const navEditing = useMessagesNavValue((n) => n.editing);
  const conversation = win?.thread.conversation ?? null;
  const scrollId = `messages-timeline-${conversationId.replace(/[^\w-]/gu, "_")}`;
  const [readMark, setReadMark] = useState<{ lastReadSeq: number; unread: number } | null>(null);
  if (readMark === null && conversation) setReadMark({ lastReadSeq: conversation.lastReadSeq, unread: conversation.unread });
  const mark = readMark ?? { lastReadSeq: 0, unread: 0 };
  const winMessages = win?.messages;
  const detached = win?.detached ?? false;
  const outbox = useOutboxEntries(conversationId);
  const merged = useMemo(() => (winMessages && !detached ? withOutbox(winMessages, outbox, meId) : { messages: winMessages ?? [], arrived: NO_ARRIVED }), [winMessages, detached, outbox, meId]);
  useEffect(() => messagesOutbox.landed(conversationId, merged.arrived), [conversationId, merged.arrived]);
  const outboxCount = outbox.length;
  const sentCount = useRef(outboxCount);
  useEffect(() => {
    if (outboxCount > sentCount.current) void rune().scroll.to(scrollId, "end", { animate: true });
    sentCount.current = outboxCount;
  }, [outboxCount, scrollId]);
  const rows = useMemo(() => (winMessages ? buildRows(merged.messages, mark.lastReadSeq, mark.unread) : []), [winMessages, merged.messages, mark.lastReadSeq, mark.unread]);
  const [away, setAway] = useState(false);
  const [highlight, setHighlight] = useState<number | null>(null);
  const atEndRef = useRef(true);
  const markedRef = useRef(0);
  const winRef = useRef(win);
  winRef.current = win;

  const latestSeq = win?.thread.messages[win.thread.messages.length - 1]?.seq ?? 0;
  const shown = useOnScreenConversation() === conversationId;
  const shownRef = useRef(shown);
  shownRef.current = shown;
  const markRead = useCallback(() => {
    const w = winRef.current;
    if (!shownRef.current || !w || w.detached || !w.thread.conversation) return;
    const seq = w.thread.messages[w.thread.messages.length - 1]?.seq ?? 0;
    if (seq <= markedRef.current || (seq <= w.thread.conversation.lastReadSeq && w.thread.conversation.unread === 0)) return;
    markedRef.current = seq;
    void socialCall("social.markRead", { conversationId, seq }).catch(() => {
      markedRef.current = 0;
    });
  }, [conversationId]);
  useEffect(() => {
    if (shown && atEndRef.current) markRead();
  }, [latestSeq, shown, markRead]);
  // A window away from the live end (a jump, or a gap the live window jumped over) is read from where it shows: the end
  // counts as reached again only when the person scrolls there, not because the view was at the end before.
  useEffect(() => {
    if (detached) atEndRef.current = false;
  }, [detached]);

  // social.focus is what keeps a Team channel delivering live messages here, so it runs while the conversation is open,
  // whether or not the window has focus; only read marking waits for the person to actually be looking.
  // A remount (the pane briefly empty while a new conversation's thread arrives) keeps the hold without a gap.
  useEffect(() => holdFocus(conversationId), [conversationId]);

  const landedRef = useRef(false);
  useEffect(() => {
    if (landedRef.current || !win || !readMark) return;
    landedRef.current = true;
    if (readMark.unread <= 0 || navJump) return;
    const firstUnread = readMark.lastReadSeq + 1;
    void win.reveal(firstUnread).then((found) => {
      if (found) setTimeout(() => void rune().scroll.toKey(scrollId, "messages-unread-line", 120), 60);
    });
  }, [win, readMark, navJump, scrollId]);

  const jump = navJump && navJump.conversationId === conversationId ? navJump : null;
  const viewportRef = useRef(600);
  useEffect(() => {
    if (!jump || !win) return;
    let live = true;
    void win.reveal(jump.seq).then((found) => {
      if (!live) return;
      messagesNav.clearJump();
      if (!found) return;
      const sentHere = messagesOutbox.rowKeyOfSeq(conversationId, jump.seq);
      const centre = () => void rune().scroll.toKey(scrollId, sentHere ? `messages-msg-${sentHere}` : `messages-msg-${jump.seq}`, Math.max(topInset + 24, viewportRef.current / 2 - 48));
      setTimeout(() => {
        centre();
        setTimeout(centre, 220);
        // Pictures and link cards above can still settle after the first two; one more catches them.
        setTimeout(centre, 700);
        setHighlight(jump.seq);
        setTimeout(() => setHighlight((h) => (h === jump.seq ? null : h)), 1600);
      }, 60);
    });
    return () => {
      live = false;
    };
  }, [jump?.nonce, Boolean(win)]);

  const onScroll = useCallback(
    (p: ScrollPos) => {
      const viewport = p.viewport[1];
      viewportRef.current = viewport;
      const fromEnd = p.maxY - p.y;
      const atEnd = fromEnd < 24;
      if (atEnd !== atEndRef.current) {
        atEndRef.current = atEnd;
        if (atEnd) markRead();
      }
      setAway(fromEnd > viewport * 0.75);
      const w = winRef.current;
      if (!w) return;
      if (p.y < viewport * 1.5 && w.hasOlder) void w.loadOlder();
      if (w.detached && fromEnd < viewport * 1.5) void w.loadNewer();
    },
    [markRead],
  );

  const toLatest = useCallback(() => {
    const w = winRef.current;
    if (w?.detached) {
      w.toLatest();
      setTimeout(() => void rune().scroll.to(scrollId, "end", { animate: false }), 30);
    } else void rune().scroll.to(scrollId, "end", { animate: true });
  }, [scrollId]);

  const showNames = conversation ? conversation.kind !== "dm" : false;
  const editingSeq = navEditing?.conversationId === conversationId ? navEditing.seq : null;
  const people = win?.people;
  const stableConversation = useStableValue(conversation);
  const items = useMemo(() => {
    if (!people) return [];
    const draw = (row: Row): React.ReactElement => {
      if (row.kind === "day") return <ChatTimeDivider timestampMs={row.at} />;
      if (row.kind === "unread")
        return (
          <row id="messages-unread-line" w="full" align="center" gap={10} py={10}>
            <box grow={1} h={1} fill={l.divider} />
            <text {...SMALL} weight={600} color={l.unreadText} nowrap>
              {t("messages.newMessages")}
            </text>
            <box grow={1} h={1} fill={l.divider} />
          </row>
        );
      if (row.kind === "call") return <CallLine id={`messages-msg-${row.seq}`} started={row.started} ended={row.ended} people={people} meId={meId} conversation={stableConversation} />;
      if (row.kind === "system")
        return (
          <row id={`messages-msg-${row.message.seq}`} w="full" justify="center" py={6}>
            <text {...SMALL} color={tk.c.textWeaker} textAlign="center">
              {systemText(row.message, people, meId, t, stableConversation?.kind)}
            </text>
          </row>
        );
      const m = row.message;
      return (
        <MessageRow
          m={m}
          first={row.first}
          last={row.last}
          mine={m.authorId === meId}
          author={m.authorId ? people[m.authorId] : undefined}
          showName={showNames}
          conversationId={conversationId}
          highlight={highlight === m.seq}
          editing={editingSeq === m.seq}
        />
      );
    };
    return rows.map((row) => {
      const seq = row.kind === "message" || row.kind === "system" ? row.message.seq : row.kind === "call" ? row.seq : null;
      const eager = row.kind === "day" || row.kind === "unread" || (seq !== null && (seq === highlight || seq === editingSeq));
      return (
        <HydratedRow key={row.key} rowKey={row.key} id={row.kind === "message" || row.kind === "system" ? messageElementId(row.message) : seq === null ? undefined : `messages-msg-${seq}`} h={estimatedRowHeight(row, showNames)} eager={eager}>
          {draw(row)}
        </HydratedRow>
      );
    });
  }, [rows, people, meId, showNames, conversationId, highlight, editingSeq, stableConversation, t, tk, l]);
  const rowHydration = useMemo(() => createWindowHydrationStore(), []);
  const rowKeys = useMemo(() => rows.map((row) => row.key), [rows]);
  rowHydration.reset(conversationId, rowKeys.slice(-INITIAL_HYDRATE_ROWS));
  const rowKeysRef = useRef(rowKeys);
  rowKeysRef.current = rowKeys;
  const onVisibleRows = useCallback(
    (r: { first: number; last: number; end: number }) => {
      if (r.end > r.first) rowHydration.hydrateRange(r.first - HYDRATE_OVERSCAN_ROWS, r.last + HYDRATE_OVERSCAN_ROWS, rowKeysRef.current);
    },
    [rowHydration],
  );

  if (!win || !conversation || !people) return null;
  const newSinceAway = conversation.unread;
  return (
    <box w="full" h="full">
      <col id={scrollId} w="full" h="full" scrollY stickBottom={!win.detached} onScroll={onScroll} selectionGroup scrollFade={bottomInset > 0 ? { top: TOP_FADE, bottom: { size: bottomInset, stops: END_FADE_STOPS } } : { top: TOP_FADE }}>
        <col w="full" grow={1} />
        <col w="full" maxW={CONTENT_MAX_W} selfAlign="center" px={24} pt={topInset} pb={bottomInset}>
          {win.hasOlder ? (
            <row w="full" h={36} center>
              <WorkingDots />
            </row>
          ) : (
            <ConversationStart conversation={conversation} />
          )}
          <ChatRowHydrationContext.Provider value={rowHydration}>
            <list w="full" estimate={56} growth={false} onVisibleRows={onVisibleRows}>
              {items}
            </list>
          </ChatRowHydrationContext.Provider>
          {win.detached ? null : <LiveActivity conversationId={conversationId} people={people} meId={meId} notice={win.thread.stellaNotice} />}
        </col>
      </col>
      {away || win.detached ? (
        <box absolute={{ bottom: bottomInset + 12, left: 0, right: 0 }} raise={2} h={34} center>
          <row
            id="messages-jump-latest"
            role="button"
            focusable
            h={32}
            px={14}
            gap={6}
            align="center"
            radius={radius.full}
            fill={l.actionBar}
            border={tk.c.borderWeak}
            shadow={[0, 2, mixOklch(fixed.black, tk.dark ? 30 : 8, "transparent")]}
            hover={mixOklch(tk.c.foreground, tk.dark ? 14 : 6, l.actionBar)}
            onPress={toLatest}
          >
            <Icon icon={Icons.stella.ChevronDown} size={14} color={tk.c.textBase} />
            <text {...SMALL} size={fontSize.sm} weight={550} color={tk.c.textBase} nowrap>
              {newSinceAway > 0 ? tPlural("messages.jumpNew", newSinceAway) : t("messages.jumpLatest")}
            </text>
          </row>
        </box>
      ) : null}
    </box>
  );
});