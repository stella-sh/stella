/**
 * OpenAI bills a GPT-5.4-and-later prompt above 272K input tokens at 2x input
 * and 1.5x output for the whole request, although the models accept 1.05M.
 * Verified 2026-11-06 on developers.openai.com model pages.
 */
export const OPENAI_LONG_CONTEXT_INPUT_TOKENS = 272_000;

/**
 * Muse Ember 1.0 bills a prompt above 200K input tokens at 3x for the whole
 * request (OpenRouter's Google Vertex and Meta endpoints, checked 2026-11-29),
 * although it accepts 1,048,576. Ember 1.1 has no long-context rate, but its
 * fallback is 1.0, so 1.1 conversations are held to the same window.
 */
export const MUSE_EMBER_LONG_CONTEXT_INPUT_TOKENS = 200_000;

const EFFECTIVE_CONTEXT_WINDOWS: Readonly<Record<string, number>> = {
  "gpt-5.4": OPENAI_LONG_CONTEXT_INPUT_TOKENS,
  "gpt-5.5": OPENAI_LONG_CONTEXT_INPUT_TOKENS,
  "gpt-5.6-luna": OPENAI_LONG_CONTEXT_INPUT_TOKENS,
  "gpt-5.6-sol": OPENAI_LONG_CONTEXT_INPUT_TOKENS,
  "gpt-5.6-terra": OPENAI_LONG_CONTEXT_INPUT_TOKENS,
  "gpt-6-astra": OPENAI_LONG_CONTEXT_INPUT_TOKENS,
  "gpt-6-sol": OPENAI_LONG_CONTEXT_INPUT_TOKENS,
  "gpt-6-luna": OPENAI_LONG_CONTEXT_INPUT_TOKENS,
  "gpt-6.1-sol": OPENAI_LONG_CONTEXT_INPUT_TOKENS,
  "gpt-6.1-terra": OPENAI_LONG_CONTEXT_INPUT_TOKENS,
  "gpt-6.2-sol": OPENAI_LONG_CONTEXT_INPUT_TOKENS,
  "gpt-6.2-astra": OPENAI_LONG_CONTEXT_INPUT_TOKENS,
  "gpt-6.3-astra": OPENAI_LONG_CONTEXT_INPUT_TOKENS,
  "muse-ember": MUSE_EMBER_LONG_CONTEXT_INPUT_TOKENS,
  "muse-ember-1.1": MUSE_EMBER_LONG_CONTEXT_INPUT_TOKENS,
};

const familyOf = (modelId: string): string =>
  modelId
    .trim()
    .toLowerCase()
    .replace(/^.*\//, "")
    .replace(/:batch$/, "")
    .replace(/(-pro|-fast|-decisions)+$/, "");

/**
 * OpenAI's default window for a model on a ChatGPT plan, where subscription
 * usage has no long-context surcharge ("GPT-6.1 Sol uses a default context
 * window of 500K tokens in Codex and ChatGPT Work"; Codex's model list gives
 * GPT-6.2 Sol the same 500K). Keyed by provider id.
 */
const PLAN_CONTEXT_WINDOWS: Readonly<Record<string, Readonly<Record<string, number>>>> = {
  chatgpt: { "gpt-6.1-sol": 500_000, "gpt-6.2-sol": 500_000 },
};

export const effectiveContextWindow = (modelId: string, advertised: number, provider?: string): number => {
  const family = familyOf(modelId);
  const plan = provider === undefined ? undefined : PLAN_CONTEXT_WINDOWS[provider]?.[family];
  if (plan !== undefined) return plan;
  const effective = EFFECTIVE_CONTEXT_WINDOWS[family];
  return effective !== undefined && effective < advertised ? effective : advertised;
};
