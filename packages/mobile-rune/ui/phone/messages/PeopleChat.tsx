import { memo, useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type SetStateAction } from "react";
import { BackendRequestError } from "@stella/contracts/backend/client";
import type { SocialConversation, SocialConversationKind, SocialMessage, SocialMessagePreview, SocialPerson, SocialSystemEvent, SocialThread } from "@stella/contracts/backend/social";
import type { ChatContext } from "@/shared/types/desktop";
import { useLocale, useT, useTPlural } from "@/shared/i18n";
import { Icon } from "../../../../desktop-rune/ui/kit";
import { WorkingDots } from "../../../../desktop-rune/ui/kit";
import { StellaCharacter } from "../../../../desktop-rune/ui/kit/StellaCharacter";
import { alpha, fixed, fontSize, mixOklch, radius, useTokens } from "../../../../desktop-rune/ui/theme";
import { Composer } from "../../../../desktop-rune/ui/chat/Composer";
import { ChatTimeDivider } from "../../../../desktop-rune/ui/chat/ChatTimeDivider";
import { HeldBubble, type HeldMessage } from "../../../../desktop-rune/ui/chat/held-bubble";
import { fileFromPath } from "../../../../desktop-rune/ui/chat/attach-paths";
import { rune } from "../../../../desktop-rune/ui/chat/engine";
import { chatAtEnd, chatFit } from "../../../../desktop-rune/ui/chat/chat-at-end";
import { PersonAvatar } from "../../../../desktop-rune/ui/features/messages/PersonAvatar";
import { messagesNav, useMessagesNav } from "../../../../desktop-rune/ui/features/messages/messages-nav";
import { attachmentUrl, holdFocus, socialCall, useSocialInbox, useSocialThread } from "../../../../desktop-rune/ui/features/messages/social-source";
import { clockTime, sameDay } from "../../../../desktop-rune/ui/features/messages/time";
import { ColonSuggestions, colonChoices, EmoteMaker, EmoteMessageText, ReactionGlyph, replaceColonQuery, type ColonChoice } from "../../../../desktop-rune/ui/features/messages/emotes/EmoteParts";
import { useSendableEmotes } from "../../../../desktop-rune/ui/features/messages/emotes/emotes-store";
import { emojiName, searchEmoji } from "../../../../desktop-rune/ui/features/messages/emoji/emoji-catalog";
import { cleanPeopleText, PEOPLE_MARKDOWN_HINT, peoplePlainText, urlHost } from "../../../../desktop-rune/ui/features/messages/people-text";
import { useChatSurfaceLook } from "../../../../desktop-rune/ui/chat/chat-text";
import { linkHref } from "../../../../desktop-rune/ui/chat/text-links";
import type { Run } from "../../../../desktop-rune/ui/rune";
import { openPersonLink, PeopleMarkdown } from "../../../../desktop-rune/ui/features/messages/PeopleMarkdown";
import { attachmentPreview, fileNameParts } from "../../../../desktop-rune/ui/features/messages/attachment-name";
import { messagesOutbox, outboxEntryOf, useOutboxEntries, withOutbox } from "../../../../desktop-rune/ui/features/messages/outbox";
import { refreshTeamEmotes, rememberEmote, useMessageEmotes, useMyEmotes, useQuickReactionEmotes, useTeamEmotes } from "../../../../desktop-rune/ui/features/messages/emotes/emotes-store";
import { addToTeam } from "../../../../desktop-rune/ui/features/messages/emotes/EmoteParts";
import { showToast } from "../../../../desktop-rune/ui/kit/Toast";
import { useBackendView } from "@/platform/backend/use-backend-view";
import { canPin as canPinHere } from "../../../../desktop-rune/ui/features/messages/messages-links";
import { openExternalUrl } from "@/platform/desktop/open-external";
import { attachmentOwnerKey, browserAttachmentUploads, currentBrowserAttachmentOwner, setBrowserAttachmentOwner, useUnsentBrowserAttachments } from "../../../../desktop-rune/ui/features/cloud/browser-chat-attachments";
import { glyph } from "../icons";
import { usePhoneNav } from "../nav";
import { useAppVisible } from "../onboarding/use-app-visible";
import { isChatCovered, subscribeChatCovered } from "../../../../desktop-rune/ui/shell/phone";
import { phoneSheet } from "../ask";
import { errorText, notifyError, rt, useRn } from "../kit";
import { firstName, newClientId, shownName, traceMark } from "./state";
import { takeJump, useJumpTarget } from "./jump";
import { callDuration, phoneCalls, useActiveConversation, useIncomingConversation } from "../calls/controller";
import { useCallsAvailable } from "./calls-available";
import { report, reportMessage, blockPerson } from "./safety";

// A conversation with people on the phone, in the chat's place under the same top bar and over the
// same composer: people's pictures at their bubbles, day lines, the unread line, reactions,
// replies, who is typing and whose Stella is working; older messages load as it scrolls back.

const QUICK_REACTIONS = ["👍", "❤️", "😂", "🎉", "😮", "🙏"];
const RUN_GAP_MS = 5 * 60_000;
const AVATAR = 28;
const AVATAR_GAP = 8;
const OLDER_AT = 400;
const PAGE = 50;
const NAME = rt(13, 600, -0.1, 17);
const SMALL = rt(12, 500, 0, 16);
const BODY = rt(17, 400, -0.2, 23);

export const peopleScrollId = (conversationId: string) => `people-timeline-${conversationId.replace(/[^\w-]/gu, "_")}`;

type Row =
  | { kind: "day"; key: string; at: number }
  | { kind: "unread"; key: string }
  | { kind: "system"; key: string; message: SocialMessage }
  | { kind: "message"; key: string; message: SocialMessage; first: boolean; last: boolean };

function buildRows(messages: SocialMessage[], unreadFrom: number | null): Row[] {
  const rows: Row[] = [];
  // The hub writes call_started and call_ended separately. Keep an active call in place,
  // but let the result stand for both as soon as the end is in the same window.
  const paired = new Set<number>();
  let start: number | null = null;
  for (const m of messages) {
    if (m.system?.event === "call_started") start = m.seq;
    if (m.system?.event === "call_ended" && start !== null) {
      paired.add(start);
      start = null;
    }
  }
  if (paired.size) messages = messages.filter((m) => !paired.has(m.seq));
  if (unreadFrom !== null && paired.has(unreadFrom)) {
    const boundary = unreadFrom;
    unreadFrom = messages.find((m) => m.seq > boundary)?.seq ?? null;
  }
  let prev: SocialMessage | null = null;
  const breaks = (a: SocialMessage | null | undefined, b: SocialMessage) => !a || Boolean(a.system) || a.authorId !== b.authorId || b.createdAt - a.createdAt > RUN_GAP_MS || !sameDay(a.createdAt, b.createdAt) || b.seq === unreadFrom;
  messages.forEach((m, i) => {
    if (!prev || !sameDay(prev.createdAt, m.createdAt)) rows.push({ kind: "day", key: `day-${m.seq}`, at: m.createdAt });
    if (unreadFrom !== null && m.seq === unreadFrom) rows.push({ kind: "unread", key: "unread" });
    if (m.system) rows.push({ kind: "system", key: `m-${m.seq}`, message: m });
    else {
      const next = messages[i + 1];
      rows.push({ kind: "message", key: messagesOutbox.rowKey(m.id) ?? (m.id.startsWith(OUTBOX_ID) ? messagesOutbox.pendingRowKey(m.id.slice(OUTBOX_ID.length)) : `m-${m.seq}`), message: m, first: breaks(prev, m), last: !next || breaks(m, next) });
    }
    prev = m;
  });
  return rows;
}

/** A conversation event as a line; the viewer's own are told in the second person ("You started this group"), as on the desktop. */
function systemText(m: SocialMessage, people: Record<string, SocialPerson>, meId: string | undefined, t: ReturnType<typeof useT>, kind?: SocialConversationKind): string {
  return systemLine(m.system!, (id) => people[id]?.name, meId, t, kind);
}

/** The same line from an event and a way to name people: the timeline's people, or a list row's `names`. */
export function systemLine(e: SocialSystemEvent, nameOf: (id: string) => string | undefined, meId: string | undefined, t: ReturnType<typeof useT>, kind?: SocialConversationKind): string {
  const mine = (id: string | undefined) => Boolean(meId && id === meId);
  const name = (id: string | undefined) => (mine(id) ? t("messages.list.you") : id ? firstName(nameOf(id)) || t("messages.someone") : t("messages.someone"));
  const byMe = e.event !== "call_ended" && mine(e.actorId);
  switch (e.event) {
    case "created":
      if (kind === "channel") return byMe ? t("messages.system.youCreatedChannel") : t("messages.system.createdChannel", { name: name(e.actorId) });
      return byMe ? t("messages.system.youCreated") : t("messages.system.created", { name: name(e.actorId) });
    case "added": {
      if (byMe) return t("messages.system.youAdded", { people: e.targetIds.map(name).join(", ") });
      const others = e.targetIds.filter((id) => !mine(id));
      if (others.length < e.targetIds.length) return others.length ? t("messages.system.addedYouAnd", { name: name(e.actorId), people: others.map(name).join(", ") }) : t("messages.system.addedYou", { name: name(e.actorId) });
      return t("messages.system.added", { name: name(e.actorId), people: e.targetIds.map(name).join(", ") });
    }
    case "joined":
      return byMe ? t("messages.system.youJoined") : t("messages.system.joined", { name: name(e.actorId) });
    case "left":
      return byMe ? t("messages.system.youLeft") : t("messages.system.left", { name: name(e.actorId) });
    case "removed":
      return byMe ? t("messages.system.youRemoved", { person: name(e.targetId) }) : mine(e.targetId) ? t("messages.system.removedYou", { name: name(e.actorId) }) : t("messages.system.removed", { name: name(e.actorId), person: name(e.targetId) });
    case "renamed":
      return byMe ? t("messages.system.youRenamed", { title: e.title }) : t("messages.system.renamed", { name: name(e.actorId), title: e.title });
    case "pinned":
      return byMe ? t("messages.system.youPinned") : t("messages.system.pinned", { name: name(e.actorId) });
    case "call_started":
      return byMe ? t("messages.system.youCallStarted") : t("messages.system.callStarted", { name: name(e.actorId) });
    case "call_ended":
      // Nobody answered: "No answer" for the person who called, "Missed call" for everyone else.
      if (e.durationMs > 0) return t("calls.timeline.call", { duration: callDuration(e.durationMs) });
      return e.startedBy !== undefined && mine(e.startedBy) ? t("calls.timeline.noAnswer") : t("calls.timeline.missed");
  }
}

const useLook = () => {
  const tk = useTokens();
  return useMemo(
    () => ({
      theirs: tk.dark ? mixOklch(tk.c.foreground, 12, tk.c.background) : mixOklch(tk.c.foreground, 7, tk.c.background),
      theirsText: tk.c.textStrong,
      mine: tk.c.chatUserBubbleFill,
      mineText: tk.c.chatUserBubbleText,
      chip: tk.dark ? mixOklch(tk.c.foreground, 9, tk.c.background) : mixOklch(tk.c.foreground, 5, tk.c.background),
      chipMine: mixOklch(tk.c.primary, tk.dark ? 24 : 14, tk.c.background),
      chipMineBorder: mixOklch(tk.c.primary, 55, "transparent"),
      divider: mixOklch(fixed.badge, 70, "transparent"),
      unread: tk.dark ? "#ff6b61" : "#e5484d",
      accent: tk.c.primary,
    }),
    [tk],
  );
};

/** Text with @mentions and links picked out. */
/**
 * Text with emotes in it, while their pictures aren't on disk for the engine's markdown (or on a
 * phone binary whose markdown can't draw them): wrapped runs of words and line-tall pictures.
 * Without emotes in it (or when long), the usual text.
 */
function EmoteRuns({ m, communityId, color, mine }: { m: SocialMessage; communityId: string | null; color: string; mine: boolean }) {
  const emotes = useMessageEmotes(m.emotes, communityId);
  const id = `people-text-${m.id}-${m.editedAt ?? 0}`;
  const runs = useMemo(() => {
    if (!emotes || PEOPLE_MARKDOWN_HINT.test(m.text)) return null;
    const text = cleanPeopleText(m.text);
    const parts = text.split(/(:[a-z0-9_]{2,32}:)/u);
    if (!parts.some((p, i) => i % 2 === 1 && emotes[p.slice(1, -1)])) return null;
    const out: Array<{ word: string } | { url: string; code: string } | { br: true }> = [];
    parts.forEach((p, i) => {
      const url = i % 2 === 1 ? emotes[p.slice(1, -1)] : undefined;
      if (url) return void out.push({ url, code: p });
      p.split(/(\n)/u).forEach((line) => {
        if (line === "\n") return void out.push({ br: true });
        for (const word of line.split(/(?<=\s)/u)) if (word) out.push({ word });
      });
    });
    return out.length <= 160 ? out : null;
  }, [emotes, m.text]);
  if (!runs) return <MessageText id={id} text={m.text} color={color} mine={mine} />;
  return (
    <row id={id} wrap align="center" maxW="full" rowGap={2}>
      {runs.map((r, i) =>
        "br" in r ? <box key={i} w="full" h={0} /> : "url" in r ? <image key={i} src={r.url} w={22} h={22} fit="contain" role="img" label={r.code} /> : <text key={i} {...BODY} color={color} nowrap>{r.word}</text>,
      )}
    </row>
  );
}

function MessageText({ id, text: raw, color, mine = false }: { id: string; text: string; color: string; mine?: boolean }) {
  const tk = useTokens();
  // A person's words: never Stella's chat Markdown. Formatting goes through the people renderer
  // (no images, http(s)/mailto links only); plain words stay plain spans.
  const text = cleanPeopleText(raw);
  // The phone chat's markdown look (17 pt, bold at semibold as in Stella's replies), not the desktop's medium bold.
  const look = useChatSurfaceLook().markdown;
  const chat = useMemo(() => ({ ...look, color }), [look, color]);
  if (PEOPLE_MARKDOWN_HINT.test(text)) return <PeopleMarkdown id={id} text={text} chat={chat} mine={mine} />;
  // A link ends before trailing punctuation ("…/i/abc." opens /i/abc). The engine reports a pressed span link by
  // its id (l<n>), so the press maps back to the run's href before it opens.
  const spans = text
    .split(/(@[a-z0-9_]{3,20}\b|https?:\/\/[^\s<>]+[^\s<>.,;:!?'")\]])/giu)
    .filter(Boolean)
    .map((p): Run => (p.startsWith("@") ? { t: p, c: tk.c.primary } : /^https?:/u.test(p) ? { t: p, c: tk.c.primary, href: p } : { t: p }));
  return <text {...BODY} color={color} wrapAnywhere spans={spans} onLink={(link) => { const href = linkHref(spans, link); if (href) openPersonLink(href); }} />;
}

const thumbUrls = new Map<string, { url: string; expiresAt: number }>();
/** A tile's picture: the server's thumbnail (the original only when the photo is opened). */
function useThumbSource(conversationId: string, attachmentId: string): string | undefined {
  const held = thumbUrls.get(attachmentId);
  const [url, setUrl] = useState(held && held.expiresAt > Date.now() + 60_000 ? held.url : undefined);
  useEffect(() => {
    const h = thumbUrls.get(attachmentId);
    if (h && h.expiresAt > Date.now() + 60_000) return void setUrl(h.url);
    let live = true;
    socialCall("social.attachmentUrl", { conversationId, attachmentId, variant: "thumb" }).then(
      (r) => {
        thumbUrls.set(attachmentId, { url: r.url, expiresAt: r.expiresAt });
        if (live) setUrl(r.url);
      },
      () => undefined,
    );
    return () => {
      live = false;
    };
  }, [conversationId, attachmentId]);
  return url;
}

function ImageAttachment({ conversationId, attachment }: { conversationId: string; attachment: SocialMessage["attachments"][number] }) {
  const src = useThumbSource(conversationId, attachment.id);
  const c = useRn();
  const w = 240;
  const h = attachment.width && attachment.height ? Math.min(320, Math.round((w * attachment.height) / attachment.width)) : 240;
  // Decoded at the tile's size, not the original's (until the backend serves a thumbnail variant).
  return src ? <image src={src} w={w} h={h} fit="cover" radius={radius["3xl"]} maxRasterPt={Math.max(w, h)} /> : <box w={w} h={h} radius={radius["3xl"]} fill={c.surfaceInset} />;
}

function FileAttachment({ conversationId, attachment, mine }: { conversationId: string; attachment: SocialMessage["attachments"][number]; mine: boolean }) {
  const c = useRn();
  const l = useLook();
  const name = fileNameParts(attachment.name);
  const kb = attachment.bytes > 1_000_000 ? `${(attachment.bytes / 1_000_000).toFixed(1)} MB` : `${Math.max(1, Math.round(attachment.bytes / 1000))} KB`;
  return (
    <row role="button" label={attachment.name} focusable h={52} px={12} gap={10} align="center" radius={radius["2xl"]} fill={mine ? l.mine : l.theirs} maxW={260} pressScale={0.97} onPress={() => void attachmentUrl(conversationId, attachment.id).then((url) => (url ? openExternalUrl(url) : notifyError()))}>
      <Icon icon={glyph("doc")} size={22} color={mine ? l.mineText : c.text} />
      <col minW={0} shrink>
        {/* Cut in the middle so the real extension always shows. */}
        <text {...rt(15, 600, -0.2, 19)} color={mine ? l.mineText : c.text} nowrap truncate="middle">
          {`${name.stem}${name.ext}`}
        </text>
        <text {...SMALL} color={mine ? alpha(l.mineText, 0.7) : c.textMuted}>
          {[name.ext.replace(/^\./u, "").toUpperCase(), kb].filter(Boolean).join(" · ")}
        </text>
      </col>
    </row>
  );
}

function Reactions({ m, conversationId, mine, communityId }: { m: SocialMessage; conversationId: string; mine: boolean; communityId: string | null }) {
  const t = useT();
  const l = useLook();
  const c = useRn();
  if (m.reactions.length === 0) return null;
  return (
    <row gap={4} wrap justify={mine ? "end" : "start"} mt={2}>
      {m.reactions.map((r) => (
        <row key={r.emoji} id={`people-reaction-${m.seq}-${r.emoji.replace(/[^\w-]/gu, "_")}`} role="button" label={`${r.emote ? `:${r.emote.name}:` : r.emoji} ${r.count}`} selected={r.mine} focusable h={26} px={8} gap={4} align="center" radius={radius.full} fill={r.mine ? l.chipMine : l.chip} border={r.mine ? l.chipMineBorder : undefined} pressScale={0.92} onPress={() => void socialCall("social.react", { conversationId, seq: m.seq, emoji: r.emoji, on: !r.mine }).catch((e: unknown) => failed(t, e))}>
          <ReactionGlyph reaction={r} communityId={communityId} />
          <text size={12} weight={600} lineHeight={14} features="'tnum' 1" color={r.mine ? c.text : c.textMuted}>
            {String(r.count)}
          </text>
        </row>
      ))}
    </row>
  );
}

/**
 * `social.thread` arrives whole on every change (a new message, someone typing), so every message and person in it
 * is a new object each time. Keep the ones that didn't change, so the rows memoized on them don't draw again.
 */
function useSteady<T>(items: readonly T[] | undefined, keyOf: (item: T) => string | number): T[] {
  const held = useRef(new Map<string | number, { json: string; item: T }>());
  return useMemo(() => {
    const next = new Map<string | number, { json: string; item: T }>();
    const out = (items ?? []).map((item) => {
      const key = keyOf(item);
      const json = JSON.stringify(item);
      const kept = held.current.get(key);
      const steady = kept && kept.json === json ? kept.item : item;
      next.set(key, { json, item: steady });
      return steady;
    });
    held.current = next;
    return out;
  }, [items]);
}

function useSteadyPeople(people: Record<string, SocialPerson> | undefined): Record<string, SocialPerson> {
  const list = useMemo(() => Object.values(people ?? {}), [people]);
  const steady = useSteady(list, (p) => p.id);
  return useMemo(() => Object.fromEntries(steady.map((p) => [p.id, p])), [steady]);
}

/** `text` is what goes in the composer; `original` is the message as sent, for the Editing banner (they differ after a failed save). */
type Editing = { conversationId: string; seq: number; text: string; original: string } | null;
let editing: Editing = null;
const editListeners = new Set<() => void>();
const setEditing = (next: Editing) => {
  editing = next;
  editListeners.forEach((l) => l());
};
function useEditing(): Editing {
  const [, force] = useState(0);
  useEffect(() => {
    const l = () => force((n) => n + 1);
    editListeners.add(l);
    return () => {
      editListeners.delete(l);
    };
  }, []);
  return editing;
}

// What you send shows at once, dimmed, from the shared outbox (features/messages/outbox.ts) until
// the server's copy takes its row; one that didn't go reads "Not sent · Retry" (same clientId).
const OUTBOX_ID = "outbox:";

/** A people conversation is in front of the person: app in the foreground, chat tab, no drawer or covering page. */
function usePeopleOnScreen(): boolean {
  const visible = useAppVisible();
  const nav = usePhoneNav();
  const covered = useSyncExternalStore(subscribeChatCovered, isChatCovered, isChatCovered);
  return visible && nav.tab === "chat" && !nav.shown && !covered;
}
const COLON_QUERY = /(^|\s):([a-z0-9_]{1,32})$/u;
/** What a message's emote actions need to know, read once per conversation: your emotes, and this Team's. */
type EmoteKit = { communityId: string | null; mineByUrl: Map<string, { id: string; name: string }>; teamByUrl: Map<string, string>; removed: Set<string>; canRemove: boolean };

/** One picture's actions (as the desktop's menu items): add it to yours or to this Team, a Team admin's removal, reporting it. */
/** Which of a picture's actions apply here (none for your own picture outside a Team: then it gets no menu item). */
function emoteActionIds(e: { url: string }, kit: EmoteKit): Array<"mine" | "team" | "remove" | "report"> {
  const own = kit.mineByUrl.get(e.url);
  const inTeam = kit.teamByUrl.get(e.url);
  return [
    ...(own ? [] : ["mine" as const]),
    ...(kit.communityId && own && !inTeam ? ["team" as const] : []),
    ...(kit.communityId && kit.canRemove && inTeam ? ["remove" as const] : []),
    ...(own ? [] : ["report" as const]),
  ];
}

async function emoteActions(e: { name: string; url: string }, conversationId: string, kit: EmoteKit, t: ReturnType<typeof useT>) {
  const code = `:${e.name}:`;
  const own = kit.mineByUrl.get(e.url);
  const inTeam = kit.teamByUrl.get(e.url);
  const label = { mine: "messages.emotes.addToMine", team: "messages.emotes.addToTeam", remove: "messages.emotes.removeFromTeam", report: "messages.emotes.report" } as const;
  const actions = emoteActionIds(e, kit).map((id) => ({ id, label: t(label[id], { name: code }) }));
  if (actions.length === 0) return;
  const picked = await phoneSheet({ title: code, actions, destructive: "report", cancel: t("mobile.common.cancel") });
  try {
    if (picked === "mine") {
      const kept = await socialCall("social.addEmote", { url: e.url, name: e.name });
      showToast(t("messages.emotes.added", { name: `:${kept.name}:` }));
    } else if (picked === "team" && own && kit.communityId) await addToTeam(kit.communityId, own.id, e.name);
    else if (picked === "remove" && kit.communityId && inTeam) {
      await socialCall("social.removeTeamEmote", { communityId: kit.communityId, name: inTeam });
      await refreshTeamEmotes(kit.communityId, true);
    } else if (picked === "report") await report({ kind: "emote", pictureId: e.url.slice(e.url.lastIndexOf("/") + 1), conversationId }, undefined, t);
  } catch (error) {
    failed(t, error);
  }
}

const MessageRow = memo(function MessageRow({ m, first, last, mine, author, showName, conversationId, communityId, canSend, canPin, highlight, emotes, emoteKit, outbox }: { m: SocialMessage; first: boolean; last: boolean; mine: boolean; author: SocialPerson | undefined; showName: boolean; conversationId: string; communityId: string | null; canSend: boolean; canPin: boolean; highlight: boolean; emotes: Array<{ code: string; url: string }>; emoteKit?: EmoteKit; outbox?: "sending" | "failed" | "sent" }) {
  const t = useT();
  const c = useRn();
  const l = useLook();
  const fill = mine ? l.mine : l.theirs;
  const color = mine ? l.mineText : l.theirsText;
  const hasText = m.deleted || m.text.trim().length > 0;
  // Only emotes (as chat apps do): drawn large, without a bubble behind them.
  const emoteOnly = useMemo(() => {
    if (m.deleted || m.replyTo || !m.emotes) return false;
    const parts = m.text.trim().split(/\s+/u);
    return parts.length > 0 && parts.length <= 12 && parts.every((part) => {
      const name = /^:([a-z0-9_]{2,32}):$/u.exec(part)?.[1];
      return Boolean(name && m.emotes?.[name]);
    });
  }, [m.deleted, m.replyTo, m.emotes, m.text]);
  const images = m.deleted ? [] : m.attachments.filter((a) => a.contentType.startsWith("image/"));
  const files = m.deleted ? [] : m.attachments.filter((a) => !a.contentType.startsWith("image/"));
  // An emote reaction's chip is keyed by its picture (`emote:<id>`): picking your own `:name:` again leaves the chip it made.
  const react = (emoji: string) => {
    if (emoji.startsWith(":")) rememberEmote(emoji);
    const ownUrl = emoji.startsWith(":") ? emotes.find((e) => e.code === emoji)?.url : undefined;
    const held = m.reactions.find((r) => r.emoji === emoji || (ownUrl !== undefined && r.emote?.url === ownUrl));
    void socialCall("social.react", { conversationId, seq: m.seq, emoji: held?.mine ? held.emoji : emoji, on: !held?.mine }).catch((e: unknown) => failed(t, e));
  };
  // The emotes this message shows (its text's and its reactions'), once per picture: each opens add / Team / report.
  const shownEmotes = useMemo(() => {
    if (m.deleted || !emoteKit) return [];
    const out: Array<{ name: string; url: string }> = [];
    const seen = new Set<string>();
    for (const [name, url] of [...Object.entries(m.emotes ?? {}), ...m.reactions.flatMap((r) => (r.emote ? [[r.emote.name, r.emote.url] as const] : []))]) {
      if (seen.has(url) || emoteKit.removed.has(url) || emoteActionIds({ url }, emoteKit).length === 0) continue;
      seen.add(url);
      out.push({ name, url });
    }
    // Two people's same-named pictures read apart by their place: ":kitty: (1)", ":kitty: (2)".
    const kept = out.slice(0, 3);
    return kept.map((e, i) => {
      const same = kept.filter((x) => x.name === e.name);
      return { ...e, label: same.length > 1 ? `:${e.name}: (${same.indexOf(e) + 1})` : `:${e.name}:` };
    });
  }, [m.deleted, m.emotes, m.reactions, emoteKit]);
  const held: HeldMessage = {
    role: mine ? "user" : "assistant",
    messageKey: `people-${conversationId}-${m.seq}`,
    text: m.text || (m.attachments[0]?.name ?? ""),
    shown: m.text,
    onReply: null,
    readAloud: false,
    people: m.deleted || m.id.startsWith(OUTBOX_ID)
      ? undefined
      : {
          reactions: canSend ? QUICK_REACTIONS : [],
          emotes: canSend ? emotes : [],
          react,
          actions: [
            ...(canSend ? [{ id: "reply", label: t("messages.actions.reply"), icon: "reply", run: () => messagesNav.replyTo({ conversationId, seq: m.seq }) }] : []),
            ...(m.text ? [{ id: "copy", label: t("messages.actions.copy"), icon: "copy", run: () => void rune().clipboard.writeText(m.text) }] : []),
            ...(canSend && canPin ? [{ id: "pin", label: m.pinned ? t("messages.actions.unpin") : t("messages.actions.pin"), icon: "pin", run: () => void socialCall("social.pin", { conversationId, seq: m.seq, on: !m.pinned }).catch((e: unknown) => failed(t, e)) }] : []),
            ...shownEmotes.map((e) => ({ id: `emote-${e.url.slice(e.url.lastIndexOf("/") + 1)}`, label: e.label, icon: "smile", afterClose: true, run: () => void emoteActions(e, conversationId, emoteKit!, t) })),
            ...(mine && m.text && canSend ? [{ id: "edit", label: t("messages.actions.edit"), icon: "pencil", run: () => setEditing({ conversationId, seq: m.seq, text: m.text, original: m.text }) }] : []),
            ...(mine
              ? [{ id: "delete", label: t("messages.actions.delete"), icon: "trash", destructive: true, afterClose: true, run: () => void confirmDelete(conversationId, m.seq, t) }]
              : [
                  { id: "report", label: t("messages.actions.report"), icon: "flag", destructive: true, afterClose: true, run: () => void reportMessage(conversationId, m.seq, author, t) },
                  ...(author ? [{ id: "block", label: t("messages.actions.block", { name: firstName(author.name) }), icon: "nosign", destructive: true, afterClose: true, run: () => void blockPerson(author, t) }] : []),
                ]),
          ],
        },
  };
  const bubble = hasText ? (
    <HeldBubble message={held} bubble={emoteOnly ? { maxW: "full", minW: 0, py: 2, px: 2, radius: 20, align: "start" } : { maxW: "full", minW: 0, py: 8, px: 13, radius: 20, fill, align: "start" }}>
      {() => (
        <>
          {m.replyTo ? (
            <row maxW="full" minW={0} gap={8} pl={8} pr={10} py={5} mb={4} radius={radius.lg} fill={mine ? alpha(l.mineText, 0.12) : alpha(c.text, 0.06)} align="stretch">
              <box w={2.5} radius={radius.xs} fill={mine ? alpha(l.mineText, 0.5) : alpha(c.text, 0.3)} shrink={false} />
              <col minW={0} shrink>
                <text {...NAME} size={12} color={color} maxLines={1}>
                  {m.replyTo.authorName}
                </text>
                <text {...SMALL} size={13} color={mine ? alpha(l.mineText, 0.75) : c.textMuted} maxLines={2}>
                  {peoplePlainText(m.replyTo.text) || t("messages.photo")}
                </text>
              </col>
            </row>
          ) : null}
          {m.deleted ? (
            <text {...BODY} color={alpha(color, 0.6)}>
              {t("messages.deleted")}
            </text>
          ) : (
            // Emotes draw as pictures (only emotes: large); anything else reads as plain text.
            <EmoteMessageText m={m} color={color} mine={mine} communityId={communityId} fallback={<EmoteRuns m={m} communityId={communityId} color={color} mine={mine} />} />
          )}
        </>
      )}
    </HeldBubble>
  ) : null;
  const marks = [m.editedAt && !m.deleted ? t("messages.edited") : null].filter(Boolean).join(" · ");
  // An outbox message that didn't go: its key, for Retry and Delete.
  const notSent = outbox === "failed" ? m.id.slice(OUTBOX_ID.length) : null;
  return (
    // A grouped row keeps the picture's place as padding, not a spacer box (fewer nodes per row, as the desktop's).
    <row id={`people-row-${m.seq}`} w="full" justify={mine ? "end" : "start"} align="end" gap={AVATAR_GAP} pt={first ? 10 : 2} pl={!mine && !last ? AVATAR + AVATAR_GAP : undefined} fill={highlight ? alpha(l.accent, 0.1) : undefined} radius={radius.xl} opacity={outbox === "sending" ? 0.6 : 1}>
      {!mine && last ? <PersonAvatar id={author?.id ?? "x"} name={author?.name ?? "?"} src={author?.avatarUrl} size={AVATAR} /> : null}
      <col maxW="80%" minW={0} align={mine ? "end" : "start"} gap={3}>
        {!mine && first && showName ? (
          <row gap={6} align="center" pl={12}>
            <text {...NAME} color={c.textMuted} maxLines={1}>
              {shownName(author, t("messages.someone"))}
            </text>
            <text {...SMALL} color={c.textWeaker}>
              {clockTime(m.createdAt)}
            </text>
          </row>
        ) : null}
        {images.map((a) => (
          <ImageAttachment key={a.id} conversationId={conversationId} attachment={a} />
        ))}
        {files.map((a) => (
          <FileAttachment key={a.id} conversationId={conversationId} attachment={a} mine={mine} />
        ))}
        {bubble}
        {m.linkPreview && !m.deleted && urlHost(m.linkPreview.url) ? (
          <col maxW={280} py={8} px={12} gap={2} radius={radius.xl} fill={l.chip} role="link" label={m.linkPreview.title} onPress={() => openPersonLink(m.linkPreview!.url)}>
            {/* The real host first: a card can't pass for another site under its own name. */}
            <text {...SMALL} color={c.textWeaker} maxLines={1}>
              {[urlHost(m.linkPreview.url), m.linkPreview.siteName].filter(Boolean).join(" · ")}
            </text>
            <text {...rt(15, 600, -0.2, 19)} color={l.accent} maxLines={2}>
              {m.linkPreview.title}
            </text>
            {m.linkPreview.description ? (
              <text {...SMALL} size={13} color={c.textMuted} maxLines={2}>
                {m.linkPreview.description}
              </text>
            ) : null}
          </col>
        ) : null}
        <Reactions m={m} conversationId={conversationId} mine={mine} communityId={communityId} />
        {notSent ? (
          <row gap={2} align="center" pl={6}>
            <text {...SMALL} color={c.danger}>
              {t("messages.phone.notSent")}
            </text>
            {/* Finger-sized targets: a bare text's onPress only answers VoiceOver, never a tap. */}
            <box id={`people-retry-${notSent}`} role="button" label={t("messages.phone.retry")} focusable h={32} px={8} center pressScale={0.94} onPress={() => messagesOutbox.retry(conversationId, notSent)}>
              <text {...SMALL} weight={600} color={c.danger}>
                {t("messages.phone.retry")}
              </text>
            </box>
            <box id={`people-drop-${notSent}`} role="button" label={t("messages.actions.delete")} focusable h={32} px={8} center pressScale={0.94} onPress={() => messagesOutbox.discard(conversationId, notSent)}>
              <text {...SMALL} weight={600} color={c.textMuted}>
                {t("messages.actions.delete")}
              </text>
            </box>
          </row>
        ) : null}
        {m.pinned || m.via === "stella" || marks ? (
          <row gap={8} align="center" px={6}>
            {m.pinned ? <Icon icon={glyph("pin")} size={11} color={c.textWeaker} /> : null}
            {m.via === "stella" ? (
              <row gap={4} align="center">
                <StellaCharacter size={12} state="idle" eyeColor={c.background} />
                <text {...SMALL} color={c.textWeaker}>
                  {t("messages.viaStella")}
                </text>
              </row>
            ) : null}
            {marks ? (
              <text {...SMALL} color={c.textWeaker}>
                {marks}
              </text>
            ) : null}
          </row>
        ) : null}
      </col>
    </row>
  );
});

const failed = (t: ReturnType<typeof useT>, e: unknown) => void phoneSheet({ title: t("messages.phone.failed"), message: e instanceof BackendRequestError && e.reason === "social_drive_full" ? t("messages.driveFull") : errorText(e), actions: [], cancel: t("common.gotIt"), alert: true });

async function confirmDelete(conversationId: string, seq: number, t: ReturnType<typeof useT>) {
  const sure = await phoneSheet({ title: t("messages.phone.deleteTitle"), actions: [{ id: "delete", label: t("messages.actions.delete") }], destructive: "delete", cancel: t("mobile.common.cancel"), alert: true });
  if (sure === "delete") await socialCall("social.delete", { conversationId, seq }).catch((e: unknown) => failed(t, e));
}

/** Who is typing, and whose Stella is working: its own small view (`social.activity`), so a typing ping never re-sends the thread. */
function ActivityLine({ conversationId, fallback, people: threadPeople, meId, notice }: { conversationId: string; fallback: SocialThread["activity"] | undefined; people: Record<string, SocialPerson>; meId: string | undefined; notice?: SocialThread["stellaNotice"] }) {
  const t = useT();
  const c = useRn();
  const live = useBackendView("social.activity", { conversationId }).value;
  const activity = live?.activity ?? fallback ?? [];
  const people = live ? { ...threadPeople, ...live.people } : threadPeople;
  const others = activity.filter((a) => a.personId !== meId || a.kind === "stella");
  const typing = others.filter((a) => a.kind === "typing").map((a) => firstName(people[a.personId]?.name) || t("messages.someone"));
  const stella = others.filter((a) => a.kind === "stella").map((a) => firstName(people[a.personId]?.name) || t("messages.someone"));
  if (typing.length === 0 && stella.length === 0) {
    // Seen only by me: why my Stella couldn't answer a mention here (cleared by its next reply).
    if (!notice) return null;
    const noticeText = notice === "needs_computer" ? t("messages.activity.stellaNeedsComputer") : notice === "timed_out" ? t("messages.activity.stellaTimedOut") : t("messages.activity.stellaFailed");
    return (
      <row id="people-stella-notice" gap={8} align="center" pl={AVATAR + AVATAR_GAP + 4} pt={8} minH={28}>
        <StellaCharacter size={14} eyeColor={c.background} />
        <text {...SMALL} size={13} color={c.textMuted} grow={1} minW={0} maxLines={2}>
          {noticeText}
        </text>
      </row>
    );
  }
  const label = stella.length > 0 ? t("messages.activity.stellaWorking", { name: stella[0] }) : typing.length === 1 ? t("messages.activity.typingOne", { name: typing[0] }) : t("messages.activity.typingMany", { names: typing.join(", ") });
  return (
    <row id="people-activity" gap={8} align="center" pl={AVATAR + AVATAR_GAP + 4} pt={8} h={28}>
      {stella.length > 0 ? <StellaCharacter size={14} state="working" eyeColor={c.background} /> : <WorkingDots />}
      <text {...SMALL} size={13} color={c.textMuted} maxLines={1}>
        {label}
      </text>
    </row>
  );
}

/** The call line's height and gap under it, kept clear at the top of the conversation it floats over. */
const CALL_LINE_SPACE = 52;

function CallLine({ conversation }: { conversation: SocialConversation }) {
  const t = useT();
  const c = useRn();
  const label = t(conversation.kind === "channel" ? "calls.joinVoice" : "calls.join");
  return (
    <row id="people-call-line" role="button" focusable label={label} w="full" h={44} px={14} gap={10} align="center" radius={radius["2xl"]} fill={alpha(c.ok, 0.14)} onPress={() => phoneCalls.start(conversation)}>
      <Icon icon={glyph("phone-call")} size={16} color={c.ok} />
      <text {...rt(14, 600, -0.1, 18)} color={c.text} grow={1} minW={0} maxLines={1}>{t("messages.phone.callGoing", { count: conversation.call?.participants ?? 0 })}</text>
      <text {...rt(14, 700, -0.1, 18)} color={c.ok} maxLines={1}>{label}</text>
    </row>
  );
}
/** The conversation's messages: what is live (`social.thread`), what was read back before it (`social.history`), or the stretch around a message jumped to. */
export const PeopleTimeline = memo(function PeopleTimeline({ conversationId, topPad, bottomInset }: { conversationId: string; topPad: number; bottomInset: number }) {
  const callsOn = useCallsAvailable();
  const inCallHere = useActiveConversation() === conversationId;
  const ringingHere = useIncomingConversation() === conversationId;
  const t = useT();
  const c = useRn();
  const l = useLook();
  const thread = useSocialThread(conversationId);
  const inbox = useSocialInbox();
  const meId = inbox?.me?.id;
  const conversation = thread?.conversation ?? null;
  // In a team only its owners and admins pin; in direct messages and groups anyone can (the desktop's rule).
  const canPin = canPinHere(inbox ?? undefined, conversationId);
  const scrollId = peopleScrollId(conversationId);
  // Where the unread line goes: fixed as the conversation opens.
  const [unreadFrom, setUnreadFrom] = useState<number | null | undefined>(undefined);
  if (unreadFrom === undefined && conversation) setUnreadFrom(conversation.unread > 0 ? conversation.lastReadSeq + 1 : null);
  const [older, setOlder] = useState<{ messages: SocialMessage[]; people: Record<string, SocialPerson>; hasOlder: boolean } | null>(null);
  const [windowed, setWindowed] = useState<{ messages: SocialMessage[]; people: Record<string, SocialPerson>; target: number } | null>(null);
  const loading = useRef(false);
  const live = useSteady(thread?.messages, (m) => m.seq);
  const threadPeople = useSteadyPeople(thread?.people);
  // The live window jumped past what the list showed (more than a window's worth arrived between two snapshots: a
  // sleep, a dropped connection, a burst): what was shown stays as the gap's window and the messages between page in
  // below it until it joins the live window, never a silent hole. Read marking and following the end wait until the
  // person has scrolled to the end.
  const [gapState, setGap] = useState<{ conversationId: string; messages: SocialMessage[]; people: Record<string, SocialPerson>; hasOlder: boolean } | null>(null);
  const gap = gapState?.conversationId === conversationId ? gapState : null;
  const [holdReadFor, setHoldReadFor] = useState<string | null>(null);
  const holdRead = holdReadFor === conversationId;
  const shownRef = useRef<{ conversationId: string; tail: number | undefined; messages: SocialMessage[]; people: Record<string, SocialPerson> }>({ conversationId, tail: undefined, messages: [], people: {} });
  if (shownRef.current.conversationId !== conversationId) shownRef.current = { conversationId, tail: undefined, messages: [], people: {} };
  {
    const shownTail = shownRef.current.tail;
    const heldTail = Math.max(shownTail ?? Number.NEGATIVE_INFINITY, older?.messages[older.messages.length - 1]?.seq ?? Number.NEGATIVE_INFINITY);
    const liveFirst = live[0]?.seq;
    if (!gap && !windowed && shownTail !== undefined && liveFirst !== undefined && liveFirst > heldTail + 1 && thread?.hasOlder) {
      setGap({ conversationId, messages: shownRef.current.messages, people: shownRef.current.people, hasOlder: older ? older.hasOlder : true });
      setHoldReadFor(conversationId);
    }
  }
  const entries = useOutboxEntries(conversationId);
  // Your emotes, then this Team's: offered as reactions in every message's menu.
  const sendable = useSendableEmotes(conversation?.communityId ?? null);
  const recent = useQuickReactionEmotes(conversation?.communityId ?? null, 3);
  const myEmotes = useMyEmotes();
  const teamEmotes = useTeamEmotes(conversation?.communityId ?? null);
  const emoteKit = useMemo<EmoteKit>(
    () => ({
      communityId: conversation?.communityId ?? null,
      mineByUrl: new Map(myEmotes.map((e) => [e.url, { id: e.id, name: e.name }])),
      teamByUrl: new Map((teamEmotes?.emotes ?? []).map((e) => [e.url, e.name])),
      removed: new Set(teamEmotes?.removed ?? []),
      canRemove: teamEmotes?.canRemove ?? false,
    }),
    [conversation?.communityId, myEmotes, teamEmotes],
  );
  const reactionEmotes = useMemo(() => {
    const first = recent.map((e) => ({ code: e.emoji, url: e.url }));
    const seen = new Set(first.map((e) => e.code));
    return [...first, ...sendable.map((e) => ({ code: `:${e.name}:`, url: e.url })).filter((e) => !seen.has(e.code))];
  }, [recent, sendable]);
  // The outbox's own messages at the end, each taking the server's copy's place once it arrives.
  const outboxed = useMemo(() => withOutbox(live, entries, meId), [live, entries, meId]);
  useEffect(() => {
    if (outboxed.arrived.length) messagesOutbox.landed(conversationId, outboxed.arrived);
  }, [conversationId, outboxed.arrived]);
  // Edits, deletes, reactions and pins on messages older than the live window come as `changed`:
  // the copies held from older pages (or a jump's window) are replaced by seq.
  const changed = thread?.changed;
  const fresh = useMemo(() => {
    if (!changed?.length) return null;
    return new Map(changed.map((m) => [m.seq, m]));
  }, [changed]);
  const messages = useMemo(() => {
    const swap = (list: SocialMessage[]) => (fresh ? list.map((m) => fresh.get(m.seq) ?? m) : list);
    if (windowed) return swap(windowed.messages);
    if (gap) return swap(gap.messages);
    const now = outboxed.messages;
    if (!older) return now;
    const first = live[0]?.seq ?? Number.MAX_SAFE_INTEGER;
    return [...swap(older.messages.filter((m) => m.seq < first)), ...now];
  }, [live, older, windowed, gap, outboxed, fresh]);
  const people = useMemo(() => ({ ...(older?.people ?? {}), ...(gap?.people ?? {}), ...(windowed?.people ?? {}), ...threadPeople }), [older, gap, windowed, threadPeople]);
  // What this render shows, for the next snapshot to be compared with; a jump's window isn't the live list, so after
  // one the comparison starts over.
  if (windowed) shownRef.current = { conversationId, tail: undefined, messages: [], people: {} };
  else {
    const server = messages.filter((m) => !m.id.startsWith(OUTBOX_ID));
    shownRef.current = { conversationId, tail: server[server.length - 1]?.seq, messages: server, people };
  }

  const liveFirstRef = useRef<number | undefined>(undefined);
  liveFirstRef.current = live[0]?.seq;
  const gapRef = useRef(gap);
  gapRef.current = gap;
  const newerLoading = useRef(false);
  const loadNewer = useCallback(() => {
    const from = gapRef.current;
    if (!from || newerLoading.current) return;
    const last = from.messages[from.messages.length - 1]?.seq;
    if (last === undefined) return;
    newerLoading.current = true;
    void socialCall("social.history", { conversationId, afterSeq: last, limit: PAGE })
      .then((r) => {
        if (gapRef.current !== from) return;
        const seen = new Set(from.messages.map((m) => m.seq));
        const joined = [...from.messages, ...r.messages.filter((m) => !seen.has(m.seq))].sort((a, b) => a.seq - b.seq);
        const end = joined[joined.length - 1]?.seq ?? last;
        const liveFirst = liveFirstRef.current;
        const people = { ...from.people, ...r.people };
        if (!r.hasNewer || (liveFirst !== undefined && end >= liveFirst - 1)) {
          shownRef.current = { conversationId, tail: end, messages: joined, people };
          setOlder({ messages: joined, people, hasOlder: from.hasOlder });
          setGap(null);
        } else setGap({ ...from, messages: joined, people });
      })
      .catch(() => undefined)
      .finally(() => {
        newerLoading.current = false;
      });
  }, [conversationId]);
  // A gap opened: its first page of newer messages comes at once, so there is something below to read on to.
  const gapOpen = gap !== null;
  useEffect(() => {
    if (gapOpen) loadNewer();
  }, [gapOpen, loadNewer]);
  const toLatest = useCallback(() => {
    setWindowed(null);
    setGap(null);
    setHoldReadFor(null);
    setOlder(null);
    setTimeout(() => void rune().scroll.to(scrollId, "end", { animate: false }).catch(() => undefined), 60);
  }, [scrollId]);
  const hasOlder = windowed ? true : gap ? gap.hasOlder : older ? older.hasOlder : (thread?.hasOlder ?? false);
  const rows = useMemo(() => buildRows(messages, unreadFrom ?? null), [messages, unreadFrom]);

  const loadOlder = useCallback(() => {
    if (loading.current || !hasOlder || windowed) return;
    const first = messages[0];
    if (!first) return;
    loading.current = true;
    const into = gapRef.current;
    void socialCall("social.history", { conversationId, beforeSeq: first.seq, limit: PAGE })
      .then((r) => {
        if (into) {
          if (gapRef.current === into) setGap({ ...into, messages: [...r.messages, ...into.messages].sort((a, b) => a.seq - b.seq), people: { ...into.people, ...r.people }, hasOlder: r.hasOlder });
          return;
        }
        setOlder((prev) => ({ messages: [...r.messages, ...(prev?.messages ?? [])].sort((a, b) => a.seq - b.seq), people: { ...(prev?.people ?? {}), ...r.people }, hasOlder: r.hasOlder }));
      })
      .catch(() => undefined)
      .finally(() => {
        loading.current = false;
      });
  }, [conversationId, hasOlder, messages, windowed]);

  // A search hit or a pin: the messages around it, until "Jump to latest".
  // One that the live thread holds (or will, when it is among the newest) stays live, marked and scrolled to.
  const jump = useJumpTarget();
  const [liveTarget, setLiveTarget] = useState<number | null>(null);
  useEffect(() => setLiveTarget(null), [conversationId]);
  useEffect(() => {
    const seq = takeJump(conversationId);
    if (seq === null) return;
    if (live.some((m) => m.seq === seq)) {
      setWindowed(null);
      setLiveTarget(seq);
      return;
    }
    void socialCall("social.history", { conversationId, aroundSeq: seq, limit: PAGE })
      .then((r) => {
        if (!r.hasNewer) {
          setWindowed(null);
          setLiveTarget(seq);
          return;
        }
        setWindowed({ messages: r.messages, people: r.people, target: seq });
        setTimeout(() => void rune().scroll.intoView(`people-row-${seq}`).catch(() => undefined), 160);
      })
      .catch(() => undefined);
  }, [jump, conversationId]);

  const liveTargetShown = liveTarget !== null && !windowed && live.some((m) => m.seq === liveTarget);
  useEffect(() => {
    if (!liveTargetShown || liveTarget === null) return;
    const timer = setTimeout(() => void rune().scroll.intoView(`people-row-${liveTarget}`).catch(() => undefined), 120);
    return () => clearTimeout(timer);
  }, [liveTargetShown, liveTarget]);

  // Read only while it is really in front of the person: the app open, the chat tab showing it, no
  // drawer or page over it. Otherwise new messages stay unread, notify and push as they should.
  const onScreen = usePeopleOnScreen();
  const lastSeq = live[live.length - 1]?.seq ?? 0;
  useEffect(() => {
    if (!conversation || windowed || gap || holdRead || !onScreen) return;
    if (lastSeq > conversation.lastReadSeq || conversation.unread > 0 || conversation.mentioned) void socialCall("social.markRead", { conversationId, seq: lastSeq }).catch(() => undefined);
  }, [conversationId, lastSeq, conversation?.unread, conversation?.mentioned, windowed, gap, holdRead, onScreen]);

  // Open here: social.focus keeps a Team channel delivering live to this phone (and its pushes away), so it runs
  // whenever the conversation is open with the app in front, drawer or other tab or not (as the desktop does,
  // fa224f0e0b); only read marking waits for it to be on screen. In the background the server must push instead.
  // The shared holder (as the desktop's): one conversation held at a time, its calls in order, so leaving one for
  // another never lands a release after the next hold.
  const appVisible = useAppVisible();
  useEffect(() => (appVisible ? holdFocus(conversationId) : undefined), [conversationId, appVisible]);

  useEffect(() => () => void (chatAtEnd.current = true), []);
  // Dev timing: each time the newest message shown changes (like Stella's chat.tail), for switch and receive times.
  const tail = messages[messages.length - 1];
  useEffect(() => {
    if (tail) traceMark(`people.tail ${messages.length} ${tail.text.slice(0, 16).replace(/\s+/gu, " ")}`);
  }, [conversationId, tail?.seq]);
  if (!thread || !conversation) {
    return <col w="full" h="full" />;
  }
  const showNames = conversation.kind !== "dm";
  const call = callsOn && !inCallHere && !ringingHere ? conversation.call : null;
  return (
    <box w="full" h="full">
    <col
      id={scrollId}
      w="full"
      h="full"
      scrollY
      stickBottom={!windowed && !gap && !holdRead}
      onScroll={(p) => {
        if (p.y < OLDER_AT) loadOlder();
        if (gap && p.maxY - p.y < p.viewport[1] * 1.5) loadNewer();
        chatAtEnd.current = p.maxY - p.y < 24;
        if (chatAtEnd.current && holdRead && !gap) setHoldReadFor(null);
        chatFit.view = p.viewport[1];
        chatFit.content = p.viewport[1] + p.maxY;
      }}
    >
      <col w="full" grow={1} />
      <col w="full" px={12} pt={topPad + (call ? CALL_LINE_SPACE : 0)} pb={bottomInset}>
        {hasOlder ? null : (
          <col w="full" align="center" py={18} gap={4}>
            <text {...rt(20, 700, -0.4, 26)} color={c.text} textAlign="center">
              {conversation.kind === "channel" ? `#${conversation.title}` : conversation.title}
            </text>
            <text {...SMALL} size={14} color={c.textMuted} textAlign="center">
              {conversation.kind === "channel" ? conversation.topic || t("messages.phone.channelStart") : conversation.kind === "dm" ? t("messages.phone.dmStart", { name: firstName(conversation.title) }) : t("messages.phone.groupStart")}
            </text>
          </col>
        )}
        {rows.map((row) => {
          if (row.kind === "day") return <ChatTimeDivider key={row.key} timestampMs={row.at} />;
          if (row.kind === "unread")
            return (
              <row key={row.key} id="people-unread-line" w="full" align="center" gap={10} py={10}>
                <box grow={1} h={1} fill={l.divider} />
                <text {...SMALL} weight={700} color={l.unread} nowrap>
                  {t("messages.newMessages")}
                </text>
                <box grow={1} h={1} fill={l.divider} />
              </row>
            );
          if (row.kind === "system")
            return (
              <row key={row.key} w="full" justify="center" py={6}>
                <text {...SMALL} size={13} color={row.message.system?.event === "call_ended" && !row.message.system.durationMs && row.message.system.startedBy !== meId ? c.danger : c.textWeaker} textAlign="center">
                  {systemText(row.message, people, meId, t, conversation?.kind)}
                </text>
              </row>
            );
          const m = row.message;
          return <MessageRow key={row.key} m={m} first={row.first} last={row.last} mine={m.authorId === meId} author={m.authorId ? people[m.authorId] : undefined} showName={showNames} conversationId={conversationId} communityId={conversation.communityId ?? null} emotes={reactionEmotes} emoteKit={emoteKit} canSend={conversation.canSend} canPin={canPin} highlight={(windowed ? windowed.target : liveTarget) === m.seq} outbox={m.id.startsWith(OUTBOX_ID) ? outboxEntryOf(conversationId, m)?.state : undefined} />;
        })}
        {windowed || gap ? (
          <row w="full" justify="center" pt={10}>
            <row id="people-jump-latest" role="button" label={t("messages.phone.jumpLatest")} h={36} px={16} gap={6} align="center" radius={radius.full} fill={l.chip} pressScale={0.96} onPress={toLatest}>
              <text {...rt(14, 600, -0.1, 18)} color={l.accent}>
                {t("messages.phone.jumpLatest")}
              </text>
            </row>
          </row>
        ) : (
          <ActivityLine conversationId={conversationId} fallback={thread.activity} people={people} meId={meId} notice={thread.stellaNotice} />
        )}
        {conversation.canSend ? null : (
          <row w="full" justify="center" pt={14}>
            <text {...SMALL} size={13} color={c.textMuted} textAlign="center">
              {t("messages.phone.cantSend")}
            </text>
          </row>
        )}
      </col>
    </col>
    {call ? (
      <box absolute={{ left: 12, right: 12, top: topPad }} radius={radius["2xl"]} fill={c.background}>
        <CallLine conversation={conversation} />
      </box>
    ) : null}
    </box>
  );
});

type Pick = { path: string; name: string; type: string; width?: number; height?: number; file?: File; trayId?: string };

/** The files and photos a draft holds, wherever the composer put them (picked files, photos). */
function picksOf(context: ChatContext | null): Pick[] {
  if (!context) return [];
  const out: Pick[] = [];
  for (const value of Object.values(context as Record<string, unknown>)) {
    if (!Array.isArray(value)) continue;
    for (const item of value as Array<Record<string, unknown>>) {
      const path = typeof item?.path === "string" ? item.path : typeof item?.localPath === "string" ? item.localPath : null;
      if (!path) continue;
      const name = typeof item.name === "string" ? item.name : (path.split("/").pop() ?? "file");
      const type = typeof item.mimeType === "string" ? item.mimeType : typeof item.type === "string" ? item.type : "";
      out.push({ path, name, type, width: typeof item.width === "number" ? item.width : undefined, height: typeof item.height === "number" ? item.height : undefined });
    }
  }
  return out;
}

/**
 * While a people conversation is open, what the + menu picks belongs to it, not to Stella's chat under it (the tray is
 * keyed by owner); Stella's owner comes back when it closes.
 */
function usePeopleAttachmentOwner(conversationId: string): void {
  useEffect(() => {
    const previous = currentBrowserAttachmentOwner();
    const scope = previous.split("\u0000")[0] ?? "";
    if (!scope) return;
    setBrowserAttachmentOwner(attachmentOwnerKey(scope, `people:${conversationId}`));
    return () => setBrowserAttachmentOwner(previous);
  }, [conversationId]);
}

/**
 * Photos and files the phone's + menu picked: on the phone they wait in the browser upload tray (the composer shows
 * them there), not in the chat context, so a send to people takes them from it.
 */
function trayPicks(): Pick[] {
  const owner = currentBrowserAttachmentOwner();
  return browserAttachmentUploads
    .unsentIds(owner)
    .map((id) => browserAttachmentUploads.find(id))
    .flatMap((entry) => {
      if (!entry) return [];
      const path = entry.localPath ?? "";
      if (!entry.file && !path) return [];
      return [{ path, name: entry.name, type: entry.contentType, trayId: entry.id, ...(entry.file ? { file: entry.file } : {}) }];
    });
}

/** Uploads one file for a message (or, without a conversation, for a picture: a profile's, a group's, a team's). */
export async function upload(conversationId: string | undefined, pick: Pick): Promise<string> {
  const file = pick.file ?? fileFromPath(pick.path);
  const contentType = pick.type || file.type || "application/octet-stream";
  const up = await socialCall("social.attach", { ...(conversationId ? { conversationId } : {}), name: pick.name, contentType, bytes: file.size, ...(pick.width && pick.height ? { width: pick.width, height: pick.height } : {}) });
  const res = await fetch(up.uploadUrl, { method: "PUT", headers: { "content-type": contentType, ...up.headers }, body: file });
  if (!res.ok) throw new Error(`upload ${res.status}`);
  return up.attachmentId;
}

const TYPING_EVERY_MS = 3_000;

/** The phone's composer, writing to the people here: a draft per conversation, a reply or an edit above it, photos and files sent with the text. */
export const PeopleComposer = memo(function PeopleComposer({ conversationId }: { conversationId: string }) {
  const t = useT();
  const c = useRn();
  const thread = useSocialThread(conversationId);
  const nav = useMessagesNav();
  const edit = useEditing();
  const editingHere = edit?.conversationId === conversationId ? edit : null;
  const [message, setMessageState] = useState(() => messagesNav.draft(conversationId));
  const [chatContext, setChatContext] = useState<ChatContext | null>(null);
  const [selectedText, setSelectedText] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const lastTyping = useRef(0);
  useEffect(() => setMessageState(messagesNav.draft(conversationId)), [conversationId]);
  useEffect(() => {
    if (editingHere) setMessageState(editingHere.text);
  }, [editingHere?.seq]);
  const setMessage = useCallback(
    (next: SetStateAction<string>) =>
      setMessageState((prev) => {
        const value = typeof next === "function" ? next(prev) : next;
        if (!editing) messagesNav.setDraft(conversationId, value);
        const now = Date.now();
        if (value && now - lastTyping.current > TYPING_EVERY_MS) {
          lastTyping.current = now;
          void socialCall("social.typing", { conversationId }).catch(() => undefined);
        }
        return value;
      }),
    [conversationId],
  );
  const conversation = thread?.conversation;
  const placeholder = useMemo(() => {
    if (!conversation) return "";
    if (conversation.kind === "channel") return t("messages.composer.channel", { name: conversation.title });
    if (conversation.kind === "dm") return t("messages.composer.person", { name: firstName(conversation.title) });
    return t("messages.composer.group", { name: conversation.title });
  }, [conversation, t]);
  const people = useMemo(() => ({ placeholder }), [placeholder]);
  usePeopleAttachmentOwner(conversationId);
  const tray = useUnsentBrowserAttachments();
  const picks = picksOf(chatContext);
  const onSend = useCallback(() => {
    const text = message.trim();
    if (editingHere) {
      if (!text) return;
      setEditing(null);
      setMessageState(messagesNav.draft(conversationId));
      const was = editingHere;
      void socialCall("social.edit", { conversationId, seq: was.seq, text }).catch(() => {
        // A failed edit keeps its words: back in edit mode with them.
        notifyError();
        void phoneSheet({ message: t("messages.editFailed"), actions: [], cancel: t("common.gotIt"), alert: true });
        setEditing({ conversationId, seq: was.seq, text, original: was.original });
      });
      return;
    }
    const files = [...picksOf(chatContext), ...trayPicks()];
    if (!text && files.length === 0) return;
    const replyToSeq = nav.replyTo?.conversationId === conversationId ? nav.replyTo.seq : undefined;
    const clientId = newClientId();
    setMessage("");
    setChatContext(null);
    messagesNav.replyTo(null);
    setSending(files.length > 0);
    // Words alone show at once; photos wait for their upload under the "Sending" line.
    const quoted = replyToSeq ? thread?.messages.find((m) => m.seq === replyToSeq) : undefined;
    if (!files.length) {
      // Words go through the shared outbox: shown at once, "Not sent · Retry" if they don't go.
      const replyTo = replyToSeq ? { conversationId, seq: replyToSeq, ...(quoted ? { authorName: (quoted.authorId && thread?.people[quoted.authorId]?.name) || "", text: quoted.text } : {}) } : null;
      messagesOutbox.send(conversationId, text, replyTo);
      return;
    }
    void (async () => {
      try {
        const attachmentIds = files.length ? await Promise.all(files.map((f) => upload(conversationId, f))) : undefined;
        await socialCall("social.send", { conversationId, clientId, text, ...(attachmentIds ? { attachmentIds } : {}), ...(replyToSeq ? { replyToSeq } : {}) });
        // Sent: out of the tray (and their copies for Stella's chat with them).
        for (const f of files) if (f.trayId) browserAttachmentUploads.remove(f.trayId);
      } catch (e) {
        failed(t, e);
        // Back into this conversation's own draft (never another's), unless something new was typed there.
        if (text && !messagesNav.draft(conversationId)) {
          messagesNav.setDraft(conversationId, text);
          setMessage(text);
        }
      } finally {
        setSending(false);
      }
    })();
  }, [chatContext, conversationId, editingHere, message, nav.replyTo, setMessage, t, thread]);
  const tPlural = useTPlural();
  const target = nav.replyTo?.conversationId === conversationId ? thread?.messages.find((m) => m.seq === nav.replyTo?.seq) : undefined;
  // Starting a reply or an edit from the message menu brings the keyboard up, as a phone's messages app does.
  const [focusRequestId, setFocusRequestId] = useState(0);
  const replyingSeq = nav.replyTo?.conversationId === conversationId ? nav.replyTo.seq : null;
  useEffect(() => {
    if (replyingSeq !== null || editingHere) setFocusRequestId((n) => n + 1);
  }, [replyingSeq, editingHere?.seq]);
  const author = target?.authorId ? thread?.people[target.authorId] : undefined;
  // The `:` menu: your emotes, this Team's, standard emoji; "Make …" when nothing matches opens the maker.
  const locale = useLocale();
  const sendable = useSendableEmotes(conversation?.communityId ?? null);
  const colon = useMemo(() => colonChoices(message, sendable, (q) => searchEmoji(q, locale, 8).map((e) => ({ glyph: e.glyph, name: `:${emojiName(e, locale).replace(/\s+/gu, "_")}:` }))), [message, sendable, locale]);
  const [maker, setMaker] = useState<string | null>(null);
  useEffect(() => setMaker(null), [conversationId]);
  const pickColon = (choice: ColonChoice) => {
    if (choice.make) setMaker(choice.make);
    else {
      if (choice.url) rememberEmote(choice.insert.trim());
      setMessage(replaceColonQuery(message, choice.insert));
      // The tap on the row took the keyboard's focus: give it back to keep typing.
      setFocusRequestId((n) => n + 1);
    }
  };
  const banner = editingHere ? { label: t("messages.phone.editing"), text: peoplePlainText(editingHere.original), cancel: () => (setEditing(null), setMessageState(messagesNav.draft(conversationId))) } : target ? { label: t("messages.replyingTo", { name: firstName(author?.name) || t("messages.someone") }), text: peoplePlainText(target.text) || (target.attachments.length ? attachmentPreview({ count: target.attachments.length, image: target.attachments[0]!.contentType.startsWith("image/"), name: target.attachments[0]!.name }, { photo: t("messages.photo"), files: (count) => tPlural("messages.search.attachments", count) }) : t("messages.photo")), cancel: () => messagesNav.replyTo(null) } : sending ? { label: t("messages.phone.sending"), text: "", cancel: null } : null;
  return (
    <col w="full">
      {maker !== null ? (
        <col id="people-emote-maker" mx={16} mb={6} pad={12} radius={radius.xl} fill={c.surface} border={c.border}>
          <EmoteMaker
            id="phone-emote-maker"
            initialPrompt={maker}
            communityId={conversation?.communityId ?? null}
            onKept={(code) => {
              setMaker(null);
              setMessage(COLON_QUERY.test(message) ? replaceColonQuery(message, `${code} `) : `${message}${message && !message.endsWith(" ") ? " " : ""}${code} `);
              setFocusRequestId((n) => n + 1);
            }}
            onBack={() => setMaker(null)}
          />
        </col>
      ) : colon.length ? (
        <col id="people-colon-panel" mx={16} mb={6} radius={radius.xl} fill={c.surface} border={c.border}>
          <ColonSuggestions choices={colon} active={-1} onPick={pickColon} maxW={10_000} />
        </col>
      ) : null}
      {banner ? (
        <row id="people-composer-banner" mx={16} mb={4} pl={12} pr={4} h={38} gap={8} align="center" radius={radius.xl} fill={c.surface} border={c.border}>
          <box w={2.5} h={18} radius={radius.xs} fill={c.accent} />
          <text {...rt(13, 600, 0, 17)} color={c.textMuted} nowrap shrink={false}>
            {banner.label}
          </text>
          <text {...rt(13, 500, 0, 17)} color={c.text} grow={1} shrink minW={0} maxLines={1}>
            {banner.text}
          </text>
          {banner.cancel ? (
            <box id="people-composer-banner-cancel" role="button" label={t("messages.cancelReply")} w={32} h={32} center onPress={banner.cancel}>
              <Icon icon={glyph("xmark")} size={14} color={c.textMuted} />
            </box>
          ) : null}
        </row>
      ) : null}
      {conversation && !conversation.canSend ? null : (
        <Composer
          message={message}
          setMessage={setMessage}
          chatContext={chatContext}
          setChatContext={setChatContext}
          selectedText={selectedText}
          setSelectedText={setSelectedText}
          isStreaming={false}
          canSubmit={(message.trim().length > 0 || picks.length > 0 || tray.length > 0) && conversation?.canSend !== false}
          conversationId={conversationId}
          onSend={onSend}
          onStop={() => undefined}
          focusRequestId={focusRequestId}
          people={people}
        />
      )}
    </col>
  );
});

export { fontSize };