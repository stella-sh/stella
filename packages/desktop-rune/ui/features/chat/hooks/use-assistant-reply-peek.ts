import { useCallback, useMemo, useState, useSyncExternalStore } from "react";
import type { MessageRecord } from "@stella/contracts/local-chat";
import { getLatestAssistantPreview } from "@/features/chat/lib/latest-assistant-preview";
import type { ChatScrollFlagStore } from "@/features/chat/chat-scroll-flags";

type UseAssistantReplyPeekOptions = {
  messages: MessageRecord[];
  /** The list's scroll flags: the peek shows a reply that landed while the user was away from the end. */
  flags: ChatScrollFlagStore;
};

export function useAssistantReplyPeek({
  messages,
  flags,
}: UseAssistantReplyPeekOptions) {
  const latest = useMemo(() => getLatestAssistantPreview(messages), [messages]);
  const latestId = latest?.id ?? null;

  const [baselineId, setBaselineId] = useState<string | null>(latestId);
  const [dismissedId, setDismissedId] = useState<string | null>(null);

  // Where the list stands matters only while a reply is unseen, so scrolling over a chat with
  // nothing new doesn't render the caller.
  const unseen = latestId !== baselineId;
  const atLatest = useSyncExternalStore(flags.subscribe, () => {
    if (!unseen) return false;
    const f = flags.get();
    return f.isFollowingLatest || f.isNearBottom;
  });

  if (unseen && atLatest) {
    setBaselineId(latestId);
  }

  const dismiss = useCallback(() => {
    if (latestId) setDismissedId(latestId);
  }, [latestId]);

  const visible =
    latest !== null &&
    unseen &&
    !atLatest &&
    latestId !== dismissedId;

  return {
    visible,
    previewText: latest?.text ?? "",
    dismiss,
  };
}
