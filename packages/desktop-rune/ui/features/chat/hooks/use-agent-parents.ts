import { useMemo } from "react";
import { isPrivateConversationId } from "@/features/chat/services/chat-storage-preference";
import type { DesktopThreadActivityRecord } from "@/features/chat/thread-activity-types";
import { useCloudConversationSession } from "@/global/auth/hooks/use-cloud-conversation-session";
import { useAgentThreadLinks } from "@/features/cloud/use-agent-thread-links";

export const useAgentParents = (
  conversationId: string | null | undefined,
  records: readonly DesktopThreadActivityRecord[],
): ReadonlyMap<string, string> => {
  const { isCloudConversationReady } = useCloudConversationSession();
  const cloudEnabled =
    Boolean(conversationId) &&
    isCloudConversationReady &&
    !isPrivateConversationId(conversationId);
  const threads = useAgentThreadLinks(
    cloudEnabled && conversationId ? conversationId : null,
  );
  const key = useMemo(() => {
    const pairs = new Set<string>();
    for (const record of records) {
      if (record.parentAgentId && record.parentAgentId !== record.threadId) {
        pairs.add(`${record.threadId}\u001f${record.parentAgentId}`);
      }
    }
    for (const thread of threads ?? []) {
      if (thread.parentThreadId && thread.parentThreadId !== thread.threadId) {
        pairs.add(`${thread.threadId}\u001f${thread.parentThreadId}`);
      }
    }
    return [...pairs].sort().join("\u001e");
  }, [records, threads]);
  return useMemo(() => {
    const parents = new Map<string, string>();
    if (!key) return parents;
    for (const entry of key.split("\u001e")) {
      const [threadId, parentId] = entry.split("\u001f");
      if (threadId && parentId) parents.set(threadId, parentId);
    }
    return parents;
  }, [key]);
};
