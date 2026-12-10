import {
  CONVERSATION_AGENT_THREADS_MAX,
  type AgentThreadLink,
} from "@stella/contracts/backend/agent-threads";
import { isUnknownBackendView, useBackendView } from "@/platform/backend/use-backend-view";

/**
 * Which thread started which, for the conversation's newest threads. `agentThreads.links` holds only the
 * ids and goes as row changes; a server without it gets the whole thread page (every thread's report,
 * sent again on each change), as before.
 */
export const useAgentThreadLinks = (
  conversationId: string | null,
): readonly AgentThreadLink[] | undefined => {
  const links = useBackendView(
    "agentThreads.links",
    conversationId ? { conversationId, limit: CONVERSATION_AGENT_THREADS_MAX } : "skip",
  );
  const legacy = useBackendView(
    "agentThreads.forConversation",
    conversationId && isUnknownBackendView(links)
      ? { conversationId, limit: CONVERSATION_AGENT_THREADS_MAX }
      : "skip",
  );
  return isUnknownBackendView(links) ? legacy.value?.threads : links.value;
};
