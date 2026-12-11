/**
 * Brand colours: the only literal colours allowed in ui/** outside the theme. Third-party marks
 * (providers, sign-in buttons) and Stella's own mark keep their colours; everything else draws from theme tokens.
 */
export const brand = {
  /** OpenAI / ChatGPT green. */
  openai: "#10a37f",
  /** OpenRouter indigo. */
  openrouter: "#6467f2",
} as const;

/** Stella's own mark: the character's ink ramps, start to end. */
export const stellaMark = {
  aurora: ["#00aad8", "#3493d9", "#4878db", "#7449c5", "#be57a4"],
  vivid: ["#4ffff7", "#00b5ff", "#3164ff", "#703cff", "#ff45c3"],
} as const;

/** A provider's tint for its single-colour glyph, by brand key. */
export const BRAND_TINTS: Record<string, string> = { openai: brand.openai, openrouter: brand.openrouter };
