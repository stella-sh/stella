import {
  lastAccountScope,
  readActiveCloudConversationIdCache,
  readOwnerGeneration,
} from "./cloud-conversation-cache";
import { cloudConversationCacheClient } from "./cloud-conversation-cache-client";

const LAUNCH_PREFETCH_DONE = Symbol.for("stella.launchTranscriptPrefetch");

const prefetchLaunchTranscript = (): void => {
  const host = globalThis as { [LAUNCH_PREFETCH_DONE]?: true };
  if (host[LAUNCH_PREFETCH_DONE] || globalThis.stella?.store.get().launched) return;
  host[LAUNCH_PREFETCH_DONE] = true;
  const accountScope = lastAccountScope();
  if (!accountScope) return;
  const ownerGeneration = readOwnerGeneration(accountScope);
  const conversationId = readActiveCloudConversationIdCache(accountScope);
  if (!ownerGeneration || !conversationId) return;
  cloudConversationCacheClient.prefetch({
    accountScope,
    ownerGeneration,
    conversationId,
  });
};

prefetchLaunchTranscript();