const RTL_FIRST = /^[^\p{L}]*[\u0590-\u08FF\uFB1D-\uFDFF\uFE70-\uFEFF]/u;
const HAS_LETTER = /\p{L}/u;

/** People's own text reads in its own direction (its first strong letter), not the app's: Latin text in an Arabic UI keeps its punctuation on the right side. */
/** A line the app composed from isolated parts (`name: message`, each wrapped in U+2068…U+2069) follows the app's direction instead. */
export function textDir(text: string | null | undefined): "ltr" | "rtl" | undefined {
  if (!text || text.startsWith("\u2068") || !HAS_LETTER.test(text)) return undefined;
  return RTL_FIRST.test(text) ? "rtl" : "ltr";
}
/**
 * A one-line name or preview in a list keeps its own reading order but sits on the UI's start edge like every other
 * row: Latin names in a Hebrew UI line up on the right with the Hebrew ones, not each on its own script's side.
 */
export function listTextDir(text: string | null | undefined, uiDir: "ltr" | "rtl"): { dir?: "ltr" | "rtl"; textAlign?: "start" | "end" } {
  const dir = textDir(text);
  return dir ? { dir, textAlign: dir === uiDir ? "start" : "end" } : {};
}
