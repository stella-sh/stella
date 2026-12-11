import { CHATGPT_MODEL_OUT_OF_USAGE_MS, chatGptModelUsageKey } from "@stella/contracts/always-on";

const outOfUsageAt = new Map<string, number>();

export const noteChatGptOutOfUsage = (modelId: string, at = Date.now()): void => {
  outOfUsageAt.set(chatGptModelUsageKey(modelId), at);
};

/** ChatGPT models this process saw refused for the plan's usage limit within the last few hours. */
export const chatGptModelsOutOfUsage = (now = Date.now()): ReadonlySet<string> => {
  const out = new Set<string>();
  for (const [key, at] of outOfUsageAt) {
    if (now - at < CHATGPT_MODEL_OUT_OF_USAGE_MS) out.add(key);
    else outOfUsageAt.delete(key);
  }
  return out;
};
