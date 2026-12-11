import { useMemo } from "react";
import { Button } from "../../kit";
import { useLocalMode } from "./local-mode.styles";
import { useT } from "@/shared/i18n";
import { useCloudConversationSession } from "@/global/auth/hooks/use-cloud-conversation-session";
import {
  removeWaitingMessage,
  useWaitingMessages,
  waitsFor,
} from "@/features/cloud/paused-account";

/** The messages waiting for sign-in that go into this chat. */
export function WaitingMessages({ conversationId }: { conversationId: string | null }) {
  const s = useLocalMode();
  const t = useT();
  const { accountScope, isCloudConversationReady } = useCloudConversationSession();
  const all = useWaitingMessages(accountScope);
  const waiting = useMemo(() => all.filter((message) => waitsFor(message, conversationId)), [all, conversationId]);
  if (!waiting.length) return null;
  return (
    <col {...s.waitingMessages}>
      {waiting.map((message) => (
        <text w="full" {...s.waitingMessage} key={message.id}>
          {message.text}
        </text>
      ))}
      <row {...s.waitingMessagesNote}>
        <text {...s.waitingMessagesNoteText}>
          {isCloudConversationReady
            ? t("global.sessionPaused.sending")
            : t("global.sessionPaused.waiting")}
        </text>
        {isCloudConversationReady ? null : (
          <Button variant="ghost" size="sm" onPress={() => {
              for (const message of waiting) removeWaitingMessage(accountScope, message.id);
            }}>
            {t("global.sessionPaused.dontSend")}
          </Button>
        )}
      </row>
    </col>
  );
}
