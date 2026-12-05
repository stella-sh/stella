export const brand = {
  openai: "#10a37f",
  openrouter: "#6467f2",
} as const;

export const stellaMark = {
  aurora: ["#00aad8", "#3493d9", "#4878db", "#7449c5", "#be57a4"],
  vivid: ["#4ffff7", "#00b5ff", "#3164ff", "#703cff", "#ff45c3"],
} as const;

export const BRAND_TINTS: Record<string, string> = { openai: brand.openai, openrouter: brand.openrouter };
