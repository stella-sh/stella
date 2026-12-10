import { memo, useCallback, useEffect, useMemo, useState, type SetStateAction } from "react";
import type { ChatContext } from "@/shared/types/desktop";
import { useT } from "@/shared/i18n";
import { Composer } from "../../chat/Composer";
import { IconButton, Icons } from "../../kit";
import { fontSize, look, mixOklch, radius, useTokens } from "../../theme";
import { chromeGlass } from "../../shell/glass";
import { messagesNav, useMessagesNav } from "./messages-nav";
import { socialCall, useSocialThread } from "./social-source";

const SMALL = look(fontSize.sm, 400, { lh: 1.35 });

function ReplyingTo({ conversationId }: { conversationId: string }) {
  const t = useT();
  const tk = useTokens();
  const nav = useMessagesNav();
  const thread = useSocialThread(conversationId);
  const target = nav.replyTo?.conversationId === conversationId ? thread?.messages.find((m) => m.seq === nav.replyTo?.seq) : undefined;
  if (!target) return null;
  const author = target.authorId ? thread?.people[target.authorId] : undefined;
  const glass = chromeGlass(tk).composer;
  return (
    <row id="messages-replying" w="full" maxW={752} selfAlign="center" mb={6} pl={14} pr={4} h={36} gap={8} align="center" radius={radius.xl} fill={glass.fill} border={glass.border}>
      <box w={2.5} h={18} radius={radius.xs} fill={mixOklch(tk.c.primary, 80, "transparent")} />
      <text {...SMALL} color={tk.c.textWeak} nowrap shrink={false}>
        {t("messages.replyingTo", { name: author?.name.split(" ")[0] ?? t("messages.someone") })}
      </text>
      <text {...SMALL} color={tk.c.textBase} grow={1} shrink minW={0} nowrap truncate>
        {target.text || t("messages.photo")}
      </text>
      <IconButton id="messages-replying-cancel" icon={Icons.stella.X} label={t("messages.cancelReply")} size="sm" onPress={() => messagesNav.replyTo(null)} />
    </row>
  );
}

/** Stella's own composer, writing to the people in this conversation. Each conversation keeps its own draft. */
export const MessagesComposer = memo(function MessagesComposer({ conversationId }: { conversationId: string }) {
  const t = useT();
  const thread = useSocialThread(conversationId);
  const nav = useMessagesNav();
  const [message, setMessageState] = useState(() => messagesNav.draft(conversationId));
  const [chatContext, setChatContext] = useState<ChatContext | null>(null);
  const [selectedText, setSelectedText] = useState<string | null>(null);
  useEffect(() => setMessageState(messagesNav.draft(conversationId)), [conversationId]);
  const setMessage = useCallback(
    (next: SetStateAction<string>) =>
      setMessageState((prev) => {
        const value = typeof next === "function" ? next(prev) : next;
        messagesNav.setDraft(conversationId, value);
        return value;
      }),
    [conversationId],
  );
  const conversation = thread?.conversation;
  const placeholder = useMemo(() => {
    if (!conversation) return "";
    if (conversation.kind === "channel") return t("messages.composer.channel", { name: conversation.title });
    if (conversation.kind === "dm") return t("messages.composer.person", { name: conversation.title.split(" ")[0] });
    return t("messages.composer.group", { name: conversation.title });
  }, [conversation, t]);
  const people = useMemo(() => ({ placeholder }), [placeholder]);
  const onSend = useCallback(() => {
    const text = message.trim();
    if (!text) return;
    const replyToSeq = nav.replyTo?.conversationId === conversationId ? nav.replyTo.seq : undefined;
    setMessage("");
    messagesNav.replyTo(null);
    void socialCall("social.send", { conversationId, clientId: `c-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`, text, ...(replyToSeq ? { replyToSeq } : {}) });
  }, [conversationId, message, nav.replyTo, setMessage]);
  return (
    <col w="full">
      <ReplyingTo conversationId={conversationId} />
      <Composer
        message={message}
        setMessage={setMessage}
        chatContext={chatContext}
        setChatContext={setChatContext}
        selectedText={selectedText}
        setSelectedText={setSelectedText}
        isStreaming={false}
        canSubmit={message.trim().length > 0 && conversation?.canSend !== false}
        conversationId={conversationId}
        onSend={onSend}
        onStop={() => undefined}
        people={people}
      />
    </col>
  );
});