import { useSyncExternalStore } from "react";
import {
  isRemoteConversationAway,
  subscribeRemoteConversations,
} from "@stella/contracts/remote-conversations";
import { sendStateInFlight } from "@stella/contracts/send-state";
import { remotePendingPrompts } from "./conversation-outbox";

/** The computer holding this chat can't be reached right now; false for any chat kept elsewhere. */
export const useRemoteAway = (conversationId: string | null | undefined): boolean =>
  useSyncExternalStore(
    subscribeRemoteConversations,
    () => isRemoteConversationAway(conversationId),
    () => false,
  );

/** A message to this chat is waiting for its computer to come back. */
export const useHeldRemoteSend = (conversationId: string | null | undefined): boolean => {
  const away = useRemoteAway(conversationId);
  const pending = useSyncExternalStore(
    remotePendingPrompts.subscribe,
    remotePendingPrompts.getSnapshot,
    remotePendingPrompts.getServerSnapshot,
  );
  return (
    away &&
    pending.some((entry) => entry.conversationId === conversationId && sendStateInFlight(entry.send))
  );
};
