import { useEffect, useMemo, useState } from "react";
import type { SocialConversation, SocialMessage, SocialPerson } from "@stella/contracts/backend/social";
import { useT } from "@/shared/i18n";
import { Button, EmptyState, IconButton, WorkingDots } from "../../../kit";
import { fontSize, look, useTokens } from "../../../theme";
import { SearchIcons } from "./icons";
import { socialCall, useSocialInbox, useSocialThread } from "../social-source";
import { MessageCard } from "./MessageCard";
import { canPin } from "../messages-links";
import { jumpToMessage } from "./hit-text";

const NOTE = look(fontSize.sm, 400, { lh: 1.4 });

type Pins = { conversationId: string; status: "loading" | "done" | "error"; messages: SocialMessage[]; people: Record<string, SocialPerson> };

/** The conversation's pinned messages, newest pin first; each opens the conversation at that message. */
export function PinsPanel({ conversation }: { conversation: SocialConversation }) {
  const t = useT();
  const tk = useTokens();
  const inbox = useSocialInbox();
  const thread = useSocialThread(conversation.id);
  const meId = inbox?.me?.id;
  const [pins, setPins] = useState<Pins | null>(null);
  const [retry, setRetry] = useState(0);
  const [unpinFailed, setUnpinFailed] = useState(false);
  const pinSignature = useMemo(() => {
    if (!thread) return "";
    const pinned = thread.messages.filter((m) => m.pinned).map((m) => m.seq);
    const events = thread.messages.filter((m) => m.system?.event === "pinned").length;
    return `${pinned.join(",")}|${events}`;
  }, [thread]);

  useEffect(() => {
    let live = true;
    setPins((prev) => (prev && prev.conversationId === conversation.id ? prev : { conversationId: conversation.id, status: "loading", messages: [], people: {} }));
    void socialCall("social.pins", { conversationId: conversation.id })
      .then((r) => live && setPins({ conversationId: conversation.id, status: "done", messages: [...r.messages].filter((m) => !m.deleted), people: r.people }))
      .catch(() => live && setPins((prev) => (prev && prev.conversationId === conversation.id && prev.status === "done" ? prev : { conversationId: conversation.id, status: "error", messages: [], people: {} })));
    return () => {
      live = false;
    };
  }, [conversation.id, pinSignature, retry]);

  const unpin = (m: SocialMessage) => {
    setUnpinFailed(false);
    setPins((prev) => (prev ? { ...prev, messages: prev.messages.filter((p) => p.seq !== m.seq) } : prev));
    void socialCall("social.pin", { conversationId: conversation.id, seq: m.seq, on: false }).catch(() => {
      setUnpinFailed(true);
      setRetry((n) => n + 1);
    });
  };

  const current = pins && pins.conversationId === conversation.id ? pins : null;
  if (!current || (current.status === "loading" && current.messages.length === 0)) {
    return (
      <row w="full" h={60} center>
        <WorkingDots />
      </row>
    );
  }
  if (current.status === "error") {
    return (
      <col w="full" grow={1} center gap={12} pb={40} px={24}>
        <text {...NOTE} color={tk.c.textWeak} textAlign="center">
          {t("messages.search.pins.failed")}
        </text>
        <Button id="messages-pins-retry" variant="secondary" size="sm" onPress={() => setRetry((n) => n + 1)}>
          {t("messages.search.retry")}
        </Button>
      </col>
    );
  }
  if (current.messages.length === 0) {
    return (
      <col w="full" grow={1} center pb={40}>
        <EmptyState id="messages-pins-empty" motif="blank" size="compact" title={t("messages.search.pins.emptyTitle")} body={t("messages.search.pins.emptyBody")} />
      </col>
    );
  }
  return (
    <col id="messages-pins-list" w="full" grow={1} minH={0} scrollY px={8} pb={12}>
      {unpinFailed ? (
        <text {...NOTE} color={tk.c.destructive} px={10} pb={6}>
          {t("messages.search.pins.unpinFailed")}
        </text>
      ) : null}
      {current.messages.map((m) => (
        <MessageCard
          key={m.seq}
          id={`messages-pin-${m.seq}`}
          message={m}
          author={m.authorId ? (current.people[m.authorId] ?? thread?.people[m.authorId]) : undefined}
          terms={[]}
          active={false}
          meId={meId}
          trailing={
            conversation.canSend && canPin(inbox, conversation.id) ? (
              <box hoverOpacity={[0, 1]} motion={{ dur: 0.12 }} mt={-4} mb={-4}>
                <IconButton id={`messages-pin-unpin-${m.seq}`} icon={SearchIcons.PinOff} label={t("messages.actions.unpin")} title={t("messages.actions.unpin")} size="sm" onPress={() => unpin(m)} />
              </box>
            ) : null
          }
          onPress={() => jumpToMessage(conversation.id, m.seq)}
        />
      ))}
    </col>
  );
}