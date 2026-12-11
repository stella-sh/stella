import type { LocalConversationFeeds } from "@/features/chat/hooks/use-local-conversation-feeds";

const noPage = () => false as const;
const noMoreEvents = () => {};
const emptyFeeds: LocalConversationFeeds = {
  localMessageFeed: {
    messages: [],
    hasOlderMessages: false,
    hasNewerMessages: false,
    isLoadingOlder: false,
    isLoadingNewer: false,
    isInitialLoading: false,
    loadOlder: noPage,
    loadNewer: noPage,
    loadLatest: noPage,
  },
  localActivityFeed: {
    activities: [],
    hasOlderActivity: false,
    isLoadingOlder: false,
    isInitialLoading: false,
    loadOlder: noMoreEvents,
  },
  localFileFeed: {
    files: [],
    hasOlderFiles: false,
    isLoadingOlder: false,
    isInitialLoading: false,
    loadOlder: noMoreEvents,
  },
};

/** Web has no window.desktop.localChat bridge. The cloud feeds still supply the real conversation. */
export function useLocalConversationFeeds(_conversationId?: string): LocalConversationFeeds {
  return emptyFeeds;
}
