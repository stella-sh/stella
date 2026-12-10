const RTL_FIRST = /^[^\p{L}]*[\u0590-\u08FF\uFB1D-\uFDFF\uFE70-\uFEFF]/u;
const HAS_LETTER = /\p{L}/u;

/** People's own text reads in its own direction (its first strong letter), not the app's: Latin text in an Arabic UI keeps its punctuation on the right side. */
/** A line the app composed from isolated parts (`name: message`, each wrapped in U+2068…U+2069) follows the app's direction instead. */
export function textDir(text: string | null | undefined): "ltr" | "rtl" | undefined {
  if (!text || text.startsWith("\u2068") || !HAS_LETTER.test(text)) return undefined;
  return RTL_FIRST.test(text) ? "rtl" : "ltr";
}