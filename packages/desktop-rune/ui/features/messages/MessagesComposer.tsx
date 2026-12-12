import { memo, useCallback, useEffect, useMemo, useRef, useState, type MutableRefObject, type SetStateAction } from "react";
import { AttachmentProgressContext, type AttachmentProgress } from "../../chat/attachment-progress";
import type { SocialMessage, SocialPerson } from "@stella/contracts/backend/social";
import { SOCIAL_LIMITS } from "@stella/contracts/backend/social";
import type { ChatContext } from "@/shared/types/desktop";
import { translateNow, useLocale, useT, useTPlural } from "@/shared/i18n";
import { Composer } from "../../chat/Composer";
import { Button, IconButton, Icons, showToast } from "../../kit";
import { fontSize, look, mixOklch, radius, useTokens } from "../../theme";
import { chromeGlass } from "../../shell/glass";
import { messagesNav, useMessagesNav } from "./messages-nav";
import { EmojiPicker } from "./EmojiPicker";
import { emojiName, searchEmoji } from "./emoji/emoji-catalog";
import { ColonSuggestions, colonChoices, replaceColonQuery, type ColonChoice } from "./emotes/EmoteParts";
import { rememberEmote, requestEmoteMaker, takeEmoteMakerPrompt, useEmoteMakerRequest, useSendableEmotes } from "./emotes/emotes-store";
import { MessagesIcons } from "./icons";
import { PersonAvatar } from "./PersonAvatar";
import { StellaCharacter } from "../../kit/StellaCharacter";
import { peoplePlainText } from "./people-text";
import { groupTitleInText, nameInText, handleText } from "./person-name";
import { useWindowKeys } from "../../shell/window-keys";
import { socialCall, useSocialInbox, useSocialThread } from "./social-source";
import { attachmentPreview } from "./attachment-name";
import { messagesOutbox, useComposerContext, useComposerUploads } from "./outbox";

const SMALL = look(fontSize.sm, 400, { lh: 1.35 });
const TYPING_EVERY_MS = 3_500;
const BAR_W = 752;

const failedEdits = new Map<string, string>();
messagesOutbox.onTooBig((name) => showToast({ title: translateNow("messages.fileTooBig", { name }), variant: "error" }));

function EmojiButton({ onPick, communityId }: { onPick: (emoji: string) => void; communityId: string | null }) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const request = useEmoteMakerRequest();
  const [makePrompt, setMakePrompt] = useState<string | null>(null);
  useEffect(() => {
    if (!request) return;
    setMakePrompt(takeEmoteMakerPrompt());
    setOpen(true);
  }, [request?.nonce]);
  return (
    <>
      <IconButton id="messages-composer-emoji" slot="composer.control" slotVariant="tool" size="lg" icon={MessagesIcons.Smile} label={t("messages.emoji.title")} title={t("messages.emoji.title")} expanded={open} onPress={() => setOpen((v) => !v)} />
      <EmojiPicker
        key={makePrompt === null ? "grid" : `make:${request?.nonce ?? 0}`}
        id="messages-composer-emoji-picker"
        anchor="messages-composer-emoji"
        open={open}
        side="top"
        align="end"
        communityId={communityId}
        makePrompt={makePrompt}
        onClose={() => {
          setOpen(false);
          setMakePrompt(null);
        }}
        onPick={onPick}
      />
    </>
  );
}

function ComposerBar({ id, label, text, onCancel, cancelLabel }: { id: string; label: string; text: string; onCancel: () => void; cancelLabel: string }) {
  const tk = useTokens();
  const glass = chromeGlass(tk).composer;
  return (
    <row id={id} w="full" maxW={BAR_W} selfAlign="center" mb={6} pl={14} pr={4} h={36} gap={8} align="center" radius={radius.xl} fill={glass.fill} border={glass.border}>
      <box w={2.5} h={18} radius={radius.xs} fill={mixOklch(tk.c.primary, 80, "transparent")} />
      <text {...SMALL} color={tk.c.textWeak} nowrap shrink={false}>
        {label}
      </text>
      <text {...SMALL} color={tk.c.textBase} grow={1} shrink minW={0} nowrap truncate>
        {text}
      </text>
      <IconButton id={`${id}-cancel`} icon={Icons.stella.X} label={cancelLabel} size="sm" onPress={onCancel} />
    </row>
  );
}

const MENTION_AT_END = /(^|\s)@([a-z0-9_]{0,20})$/iu;

type MentionChoice = { handle: string; person: SocialPerson | null };
const STELLA_CHOICE = "stella";
const MENTION_KEYS = ["ArrowUp", "ArrowDown", "Tab", "Enter", "Escape"];
const COLON_MAKE_KEYS = ["Tab", "Escape"];

function mentionChoices(message: string, people: SocialPerson[], everyone: boolean): MentionChoice[] {
  const match = MENTION_AT_END.exec(message);
  if (!match) return [];
  const q = (match[2] ?? "").toLowerCase();
  const found = people.filter((p) => p.handle.startsWith(q) || p.name.toLowerCase().split(" ").some((part) => part.startsWith(q))).slice(0, 6);
  const out: MentionChoice[] = found.map((p) => ({ handle: p.handle, person: p }));
  if (STELLA_CHOICE.startsWith(q)) out.push({ handle: STELLA_CHOICE, person: null });
  if (everyone && "everyone".startsWith(q)) out.push({ handle: "everyone", person: null });
  return out;
}

type MemberList = { people: SocialPerson[]; complete: boolean };
const memberLists = new Map<string, MemberList>();

/** The people in a group or channel right now, loaded once "@" is typed. Keyed by member count so a join or leave reloads it. A channel bigger than one page also offers past speakers. */
function useMentionMembers(conversationId: string, kind: string | undefined, memberCount: number, wanted: boolean): MemberList | null {
  const key = `${conversationId}:${memberCount}`;
  const [list, setList] = useState<{ key: string; list: MemberList } | null>(() => (memberLists.has(key) ? { key, list: memberLists.get(key)! } : null));
  const needed = wanted && (kind === "group" || kind === "channel");
  useEffect(() => {
    if (!needed) return;
    const known = memberLists.get(key);
    if (known) {
      setList({ key, list: known });
      return;
    }
    let live = true;
    void socialCall("social.members", { conversationId, limit: SOCIAL_LIMITS.membersPageMax })
      .then((result) => {
        const next = { people: result.members.filter((p) => p.relation !== "self" && p.relation !== "blocked"), complete: result.cursor === null };
        memberLists.set(key, next);
        if (live) setList({ key, list: next });
      })
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [needed, key, conversationId]);
  return list?.key === key ? list.list : null;
}

function MentionSuggestions({ choices, active, onPick }: { choices: MentionChoice[]; active: number; onPick: (handle: string) => void }) {
  const tk = useTokens();
  const glass = chromeGlass(tk).composer;
  if (choices.length === 0) return null;
  const hover = mixOklch(tk.c.foreground, tk.dark ? 9 : 5, "transparent");
  return (
    <col id="messages-mentions" w="full" maxW={BAR_W} selfAlign="center" mb={6} pad={4} gap={1} radius={radius.xl} fill={glass.fill} border={glass.border}>
      {choices.map((c, i) => (
        <row key={c.handle} id={`messages-mention-${c.handle}`} role="button" focusable w="full" h={34} px={8} gap={8} align="center" radius={radius.lg} fill={i === active ? hover : "transparent"} hover={hover} onPress={() => onPick(c.handle)}>
          {c.person ? (
            <PersonAvatar id={c.person.id} name={c.person.name} src={c.person.avatarUrl} size={22} />
          ) : c.handle === STELLA_CHOICE ? (
            <box w={22} h={22} center shrink={false}>
              <StellaCharacter size={20} state="idle" eyeColor={tk.c.surfaceBase} />
            </box>
          ) : null}
          <text {...look(fontSize.base, 500)} color={tk.c.textStrong} nowrap>
            {c.person ? c.person.name : c.handle === STELLA_CHOICE ? "Stella" : "@everyone"}
          </text>
          {c.person || c.handle === STELLA_CHOICE ? (
            <text {...SMALL} color={tk.c.textWeaker} nowrap>
              {handleText(c.handle)}
            </text>
          ) : null}
        </row>
      ))}
    </col>
  );
}
/** Stella's own composer, writing to the people in this conversation. Each conversation keeps its own draft. */
/** `isDragOver` and `dropTextRef` come from the chat column's drop target, which routes files dropped on an open conversation here. */
export const MessagesComposer = memo(function MessagesComposer({ conversationId, isDragOver, dropTextRef }: { conversationId: string; isDragOver?: boolean; dropTextRef?: MutableRefObject<((text: string) => void) | null> }) {
  const t = useT();
  const tPlural = useTPlural();
  const thread = useSocialThread(conversationId);
  const inbox = useSocialInbox();
  const nav = useMessagesNav();
  const [message, setMessageState] = useState(() => messagesNav.draft(conversationId));
  const chatContext = useComposerContext(conversationId);
  const setChatContext = useCallback((next: SetStateAction<ChatContext | null>) => messagesOutbox.setContext(conversationId, next), [conversationId]);
  const uploads = useComposerUploads(conversationId);
  const tk = useTokens();
  const driveFull = uploads.some((upload) => upload.failure === "driveFull");
  const checkingStorage = uploads.some((upload) => upload.state === "preparing");
  const [selectedText, setSelectedText] = useState<string | null>(null);
  const [focusAsk, setFocusAsk] = useState(0);
  const editing = nav.editing?.conversationId === conversationId ? nav.editing : null;
  const editTarget = useRef<SocialMessage | null>(null);
  const typedAt = useRef(0);
  useEffect(() => setMessageState(messagesNav.draft(conversationId)), [conversationId]);

  useEffect(() => {
    if (!editing) {
      if (editTarget.current) {
        editTarget.current = null;
        setMessageState(messagesNav.draft(conversationId));
      }
      return;
    }
    const target = thread?.messages.find((m) => m.seq === editing.seq) ?? null;
    if (!target) return;
    editTarget.current = target;
    const key = `${conversationId}:${target.seq}`;
    setMessageState(failedEdits.get(key) ?? target.text);
    failedEdits.delete(key);
    // Editing starts with the keyboard in the composer, the way the reply bar does.
    setFocusAsk((n) => n + 1);
  }, [editing?.seq, conversationId]);

  const setMessage = useCallback(
    (next: SetStateAction<string>) =>
      setMessageState((prev) => {
        const value = typeof next === "function" ? next(prev) : next;
        if (!editTarget.current) {
          messagesNav.setDraft(conversationId, value);
          const now = Date.now();
          if (value.length > prev.length && now - typedAt.current > TYPING_EVERY_MS) {
            typedAt.current = now;
            void socialCall("social.typing", { conversationId }).catch(() => {});
          }
        }
        return value;
      }),
    [conversationId],
  );

  const conversation = thread?.conversation;
  const placeholder = useMemo(() => {
    if (!conversation) return "";
    if (!conversation.canSend) return t("messages.composer.readOnly");
    if (conversation.kind === "channel") return t("messages.composer.channel", { name: conversation.title });
    if (conversation.kind === "dm") return t("messages.composer.person", { name: nameInText(conversation.peer, conversation.title) });
    return t("messages.composer.group", { name: groupTitleInText(conversation.title, t("messages.list.groupTag")) });
  }, [conversation, t]);
  const meId = inbox?.me?.id ?? null;
  useEffect(() => messagesOutbox.setPersonId(meId), [meId]);
  const progressOf = useCallback(
    (item: object): AttachmentProgress | null => {
      const upload = messagesOutbox.uploadFor(conversationId, item);
      if (!upload || upload.state === "done") return null;
      return { fraction: upload.bytes > 0 ? upload.sent / upload.bytes : 0, failed: upload.state === "failed" };
    },
    [conversationId, uploads],
  );
  const team = conversation?.communityId ? inbox?.communities.find((c) => c.id === conversation.communityId) : undefined;
  const canEveryone = conversation?.kind === "group" || team?.role === "owner" || team?.role === "admin";
  const mentionTyping = MENTION_AT_END.test(message);
  const members = useMentionMembers(conversationId, conversation?.kind, conversation?.memberCount ?? 0, mentionTyping);
  const mentionPeople = useMemo(() => {
    const meId = inbox?.me?.id;
    const speakers = Object.values(thread?.people ?? {}).filter((p) => p.id !== meId);
    if (conversation?.kind !== "group" && conversation?.kind !== "channel") return speakers;
    if (!members) return [];
    const current = new Map(members.people.filter((p) => p.id !== meId).map((p) => [p.id, p] as const));
    const recent = speakers.filter((p) => current.has(p.id)).map((p) => current.get(p.id)!);
    const rest = [...current.values()].filter((p) => !thread?.people?.[p.id]);
    const past = members.complete ? [] : speakers.filter((p) => !current.has(p.id));
    return [...recent, ...rest, ...past];
  }, [thread?.people, inbox?.me?.id, conversation?.kind, members]);

  const onSend = useCallback(() => {
    const text = message.trim();
    if (editTarget.current) {
      const target = editTarget.current;
      if (!text || text === target.text) {
        messagesNav.edit(null);
        return;
      }
      messagesNav.edit(null);
      void socialCall("social.edit", { conversationId, seq: target.seq, text }).catch(() => {
        failedEdits.set(`${conversationId}:${target.seq}`, text);
        showToast({ title: t("messages.editFailed"), variant: "error" });
        if (!messagesNav.get().editing) messagesNav.edit({ conversationId, seq: target.seq });
      });
      return;
    }
    if (driveFull || checkingStorage || (!text && uploads.length === 0)) return;
    const replyTo = nav.replyTo?.conversationId === conversationId ? nav.replyTo : null;
    messagesOutbox.send(conversationId, text, replyTo);
    setMessage("");
    messagesNav.replyTo(null);
    typedAt.current = 0;
  }, [conversationId, message, nav.replyTo, setMessage, uploads.length, t, driveFull, checkingStorage]);

  const replyTarget = nav.replyTo?.conversationId === conversationId ? nav.replyTo : null;
  const replySeq = replyTarget?.seq;
  useEffect(() => {
    if (replySeq !== undefined) setFocusAsk((n) => n + 1);
  }, [replySeq]);
  useWindowKeys(
    ["escape", "Escape"],
    () => {
      if (messagesNav.get().editing) messagesNav.edit(null);
      else if (messagesNav.get().replyTo) messagesNav.replyTo(null);
      else return false;
    },
    Boolean(editing || replyTarget),
  );
  const lastMine = useMemo(() => {
    const meId = inbox?.me?.id;
    const list = thread?.messages ?? [];
    for (let i = list.length - 1; i >= 0; i -= 1) if (list[i]!.authorId === meId && !list[i]!.deleted && list[i]!.text) return list[i]!.seq;
    return null;
  }, [thread?.messages, inbox?.me?.id]);
  const pickMention = useCallback((handle: string) => setMessage((prev) => prev.replace(MENTION_AT_END, (_m, lead: string) => `${lead}@${handle} `)), [setMessage]);
  const [mentionActive, setMentionActive] = useState(0);
  const [mentionDismissedAt, setMentionDismissedAt] = useState<string | null>(null);
  const allChoices = useMemo(() => mentionChoices(message, mentionPeople, canEveryone), [message, mentionPeople, canEveryone]);
  const choices = mentionDismissedAt === message ? [] : allChoices;
  const active = Math.min(mentionActive, Math.max(0, choices.length - 1));
  useEffect(() => setMentionActive(0), [allChoices.length]);
  const communityId = conversation?.communityId ?? null;
  const locale = useLocale();
  const sendableEmotes = useSendableEmotes(communityId);
  const allColon = useMemo(
    () => (allChoices.length > 0 ? [] : colonChoices(message, sendableEmotes, (q) => searchEmoji(q, locale, 8).map((e) => ({ glyph: e.glyph, name: `:${emojiName(e, locale).replace(/\s+/gu, "_")}:` })))),
    [allChoices.length, message, sendableEmotes, locale],
  );
  const [colonActive, setColonActive] = useState(0);
  const [colonDismissedAt, setColonDismissedAt] = useState<string | null>(null);
  const colon = colonDismissedAt === message ? [] : allColon;
  const colonAt = Math.min(colonActive, Math.max(0, colon.length - 1));
  useEffect(() => setColonActive(0), [allColon.length]);
  const pickColon = useCallback(
    (choice: ColonChoice) => {
      if (choice.make) {
        setMessage((prev) => replaceColonQuery(prev, ""));
        requestEmoteMaker(choice.make);
      } else {
        if (choice.url) rememberEmote(choice.insert.trim());
        setMessage((prev) => replaceColonQuery(prev, choice.insert));
      }
    },
    [setMessage],
  );
  const onlyMake = colon.length === 1 && Boolean(colon[0]!.make);
  const canEditLast = message.length === 0 && lastMine !== null && !editing;
  const composerKeys = useMemo(() => {
    if (choices.length > 0) return MENTION_KEYS;
    if (colon.length > 0) return onlyMake ? COLON_MAKE_KEYS : MENTION_KEYS;
    const keys: string[] = [];
    if (canEditLast) keys.push("ArrowUp");
    if (editing || replyTarget) keys.push("Escape");
    return keys;
  }, [choices.length, colon.length, onlyMake, canEditLast, editing, replyTarget]);
  const onComposerKey = (key: string): boolean => {
    if (choices.length > 0) {
      if (key === "ArrowDown") setMentionActive((active + 1) % choices.length);
      else if (key === "ArrowUp") setMentionActive((active - 1 + choices.length) % choices.length);
      else if (key === "Tab" || key === "Enter") pickMention(choices[active]!.handle);
      else if (key === "Escape") setMentionDismissedAt(message);
      else return false;
      return true;
    }
    if (colon.length > 0) {
      if (key === "ArrowDown") setColonActive((colonAt + 1) % colon.length);
      else if (key === "ArrowUp") setColonActive((colonAt - 1 + colon.length) % colon.length);
      else if (key === "Tab" || (key === "Enter" && !onlyMake)) pickColon(colon[colonAt]!);
      else if (key === "Escape") setColonDismissedAt(message);
      else return false;
      return true;
    }
    if (key === "ArrowUp" && canEditLast && lastMine !== null) {
      messagesNav.edit({ conversationId, seq: lastMine });
      return true;
    }
    if (key === "Escape" && (editing || replyTarget)) {
      if (editing) messagesNav.edit(null);
      else messagesNav.replyTo(null);
      return true;
    }
    return false;
  };
  const composerKeyRef = useRef(onComposerKey);
  composerKeyRef.current = onComposerKey;
  const people = useMemo(
    () => ({ placeholder, accessory: (
        <EmojiButton
          communityId={communityId}
          onPick={(emoji) => {
            setMessage((m) => (emoji.startsWith(":") ? `${m}${m && !/\s$/u.test(m) ? " " : ""}${emoji} ` : m + emoji));
            setFocusAsk((n) => n + 1);
          }}
        />
      ), keys: composerKeys, onKey: (key: string) => composerKeyRef.current(key) }),
    [placeholder, setMessage, composerKeys, communityId],
  );  const tooLong = message.length > SOCIAL_LIMITS.messageMaxChars;
  return (
    <col w="full">
      {editing ? (
        <ComposerBar id="messages-editing" label={t("messages.editing")} text={editTarget.current?.text ?? ""} cancelLabel={t("messages.cancelEdit")} onCancel={() => messagesNav.edit(null)} />
      ) : replyTarget ? (
        <ComposerBar id="messages-replying" label={t("messages.replyingTo", { name: replyTarget.authorName ?? t("messages.someone") })} text={peoplePlainText(replyTarget.text ?? "") || (replyTarget.attachments ? attachmentPreview(replyTarget.attachments, { photo: t("messages.photo"), files: (count) => tPlural("messages.search.attachments", count) }) : "")} cancelLabel={t("messages.cancelReply")} onCancel={() => messagesNav.replyTo(null)} />
      ) : null}
      <MentionSuggestions choices={choices} active={active} onPick={pickMention} />
      <ColonSuggestions choices={colon} active={colonAt} onPick={pickColon} maxW={BAR_W} />
      {driveFull ? (
        <row id="messages-drive-full" selfAlign="center" w="full" maxW={BAR_W} align="center" px={10} py={6} gap={8}>
          <text {...SMALL} color={tk.c.textBase} grow={1} shrink minW={0}>{t("messages.driveFull")}</text>
          <Button id="messages-drive-retry" variant="secondary" size="sm" onPress={() => messagesOutbox.retryStorage(conversationId)}>{t("messages.outbox.retry")}</Button>
        </row>
      ) : null}
      <AttachmentProgressContext.Provider value={progressOf}>
      <Composer
        message={message}
        setMessage={setMessage}
        focusRequestId={focusAsk || undefined}
        chatContext={chatContext}
        setChatContext={setChatContext}
        selectedText={selectedText}
        setSelectedText={setSelectedText}
        isStreaming={false}
        canSubmit={(message.trim().length > 0 || uploads.length > 0) && !tooLong && !driveFull && !checkingStorage && conversation?.canSend !== false}
        conversationId={conversationId}
        onSend={onSend}
        onStop={() => undefined}
        isDragOver={isDragOver}
        dropTextRef={dropTextRef}
        people={people}
      />
      </AttachmentProgressContext.Provider>
    </col>
  );
});