import { STELLA_PROMPT_DEFAULTS } from "./defaults.generated.js";

export const bundledPrompt = (id: string): string => {
  const prompt = STELLA_PROMPT_DEFAULTS.prompts.find(
    (candidate) => candidate.id === id,
  );
  if (!prompt) throw new Error(`Bundled prompt ${id} is missing.`);
  return prompt.content;
};
