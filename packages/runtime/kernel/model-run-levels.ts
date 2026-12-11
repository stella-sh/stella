import type { Api, Model } from "@earendil-works/pi-ai";
import { getSupportedThinkingLevels } from "@earendil-works/pi-ai/models";
import { CHATGPT_PROVIDER_ID, chatGptModel } from "@stella/agent/provider/chatgpt";
import { reasoningEffortLadder, type ReasoningEffortLevel } from "@stella/contracts/reasoning-effort";

/**
 * The levels a run on `model` is really sent at: pi-ai's own for the model the
 * run builds (a ChatGPT plan run builds its model from pi-ai's OpenAI template).
 * pi-ai sends any other level as the nearest of these.
 */
export const modelRunLevels = (model: Model<Api>): ReasoningEffortLevel[] => {
  const runs = model.provider === CHATGPT_PROVIDER_ID ? (chatGptModel(model.id) ?? model) : model;
  return runs.reasoning ? reasoningEffortLadder(getSupportedThinkingLevels(runs)) : [];
};
