import { useConversationActivity, type ConversationActivityFeed } from "./use-conversation-activity";
import { useConversationFiles, type ConversationFilesFeed } from "./use-conversation-files";
import { useConversationMessages, type ConversationMessagesState } from "./use-conversation-messages";

export type LocalConversationFeeds = {
  localMessageFeed: ConversationMessagesState;
  localActivityFeed: ConversationActivityFeed;
  localFileFeed: ConversationFilesFeed;
};

/** The native conversation cache supplements the shell's cloud (or private local) conversation. */
export function useLocalConversationFeeds(conversationId?: string): LocalConversationFeeds {
  const localMessageFeed = useConversationMessages(conversationId);
  const localActivityFeed = useConversationActivity(conversationId);
  const localFileFeed = useConversationFiles(conversationId);
  return { localMessageFeed, localActivityFeed, localFileFeed };
}
