import { CONVERSATION_ID_PATTERN, PI_AGENT_THREAD_ID_PATTERN } from "@stella/contracts/turn-plane/turn-start";

// Desktop Claude sync uses the engine's sessionKey, NOT the helper's ID.
// Keep the wire key intact for storage. Never infer a scope by stripping a
// caller-supplied tag: parse exactly one conversation and at most one helper.
export const parseSessionKey = (key: string) => {
  const [conversation, helper, extra] = key.split(":", 3);
  if (!conversation || !CONVERSATION_ID_PATTERN.test(conversation) || extra !== undefined) return;
  if (helper !== undefined && !PI_AGENT_THREAD_ID_PATTERN.test(helper)) return;
  return { conversation, helper };
};

export const sessionOwnership = (
  key: ReturnType<typeof parseSessionKey>,
  tag: string,
  thread?: string | null,
  holder?: string | null,
) => {
  if (!key) return "unreadable";
  if (key.conversation !== tag) return "mismatch";
  if (!key.helper) return "mainChat";
  if ((thread != null && thread !== tag) || (holder != null && holder !== tag)) return "mismatch";
  return thread != null || holder != null ? "helperMatched" : "helperMissing";
};
