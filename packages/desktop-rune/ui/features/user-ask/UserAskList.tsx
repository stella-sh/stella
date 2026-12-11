import { memo, useEffect, useMemo } from "react";
import { UserAskSecureInputCard } from "@/chat/user-ask/UserAskCard";
import { UserAskDeck } from "@/chat/user-ask/UserAskDeck";
import { ActionCardAsk } from "@/chat/user-ask/ActionCardAsk";
import { refreshUserAsks, useConversationUserAsks } from "./user-ask-store";

export const UserAskList = memo(function UserAskList({
  conversationId,
}: {
  conversationId: string | null;
}) {
  const asks = useConversationUserAsks(conversationId);
  const secureAsks = useMemo(
    () => asks.filter((ask) => ask.detail.kind === "secure_input"),
    [asks],
  );
  const questionAsks = useMemo(
    () => asks.filter((ask) => ask.detail.kind === "question" && !ask.detail.card),
    [asks],
  );
  const cardAsks = useMemo(
    () => asks.filter((ask) => ask.detail.kind === "question" && ask.detail.card),
    [asks],
  );

  useEffect(() => {
    void refreshUserAsks();
  }, []);

  if (secureAsks.length === 0 && questionAsks.length === 0 && cardAsks.length === 0) return null;

  return (
    <>
      {cardAsks.map((ask) =>
        ask.detail.kind === "question" && ask.detail.card ? <ActionCardAsk key={ask.askId} ask={ask} card={ask.detail.card} /> : null,
      )}
      {questionAsks.length > 0 ? <UserAskDeck asks={questionAsks} /> : null}
      {secureAsks.map((ask) =>
        ask.detail.kind === "secure_input" ? (
          <UserAskSecureInputCard
            key={ask.askId}
            ask={ask}
            detail={ask.detail}
          />
        ) : null,
      )}
    </>
  );
});
