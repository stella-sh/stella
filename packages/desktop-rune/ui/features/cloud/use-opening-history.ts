import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { isSilentAssistantChatEvent, isUiDisplayableChatEvent } from "@stella/contracts/chat-event-visibility";
import type { MessageRecord } from "@stella/contracts/local-chat";
import type { ConversationState } from "./conversation-store";

const EMPTY: MessageRecord[] = [];

function hasContext(messages: MessageRecord[], replacing: boolean): boolean {
  let rows = 0;
  for (const message of messages) {
    if (!isUiDisplayableChatEvent(message) || isSilentAssistantChatEvent(message)) continue;
    // A watch delivery is a real reply, but not a replacement for a whole
    // screen. Keep the prior window until we have scrollback or it rejoins.
    // On a fresh open show real messages immediately, as before.
    if (!replacing && (message.type === "user_message" ||
        (typeof message.payload?.text === "string" && message.payload.text.trim()))) return true;
    // A history made entirely of cards can itself fill the screen.
    if (++rows >= 16) return true;
  }
  return false;
}

/**
 * A fresh opening can start beyond the cached cursor. Never splice across that
 * gap in the journal. Keep the confirmed screen while paging the new window,
 * then publish the new projection together. The loader is bound to one store
 * (account, owner generation and conversation); a rewind or purge invalidates it.
 */
export function useOpeningHistory(
  state: ConversationState,
  loadOlder: (() => boolean) | null,
  messages: MessageRecord[],
  sentHere: boolean,
) {
  const prior = useRef<{
    loader: typeof loadOlder;
    epoch: number | null;
    first: number;
    last: number;
    messages: MessageRecord[];
  } | null>(null);
  const first = state.records[0]?.seq;
  const last = state.records.at(-1)?.seq;
  const held = prior.current;
  const previous = loadOlder && held && held.loader === loadOlder && held.epoch === state.epoch &&
    held.first >= state.floorSeq && held.last <= state.headSeq && first !== undefined && first > held.last
    ? held : null;
  const sparse = loadOlder && state.hasOlder && first !== undefined && !state.olderNotice &&
    !hasContext(messages, !!previous);
  const seeking = sparse && state.status === "live" && !state.catchingUp;
  // With no previous screen, ChatTimeline sees the short projection and
  // pages it itself. A held screen looks full, so drive that read here.
  const fillBehindPreview = seeking && !!previous;
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    if (!fillBehindPreview || !loadOlder || state.loadingOlder || loadOlder()) return;
    const timer = setTimeout(() => setRetry((n) => n + 1), 1_000);
    return () => clearTimeout(timer);
  }, [fillBehindPreview, first, state.loadingOlder, loadOlder, retry]);
  useLayoutEffect(() => {
    if (previous && sparse) return;
    prior.current = loadOlder && first !== undefined && last !== undefined && !sparse
      ? { loader: loadOlder, epoch: state.epoch, first, last, messages }
      : null;
  }, [first, last, loadOlder, messages, previous, sparse, state.epoch]);
  if (sparse && previous) return previous.messages;
  // The first window comes in pieces, oldest first. Shown early, it opens on an old message and then jumps.
  if (loadOlder && state.catchingUp && (state.openingToSeq ?? null) !== null && !sentHere) return EMPTY;
  // No prior screen: keep the opening loader rather than presenting a lone
  // notice as the entire conversation. Offline or failed reads still show it.
  return seeking ? EMPTY : messages;
}
