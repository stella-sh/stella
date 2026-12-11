import { getPlatform } from "@/platform/desktop/platform";

const FLAG_PAIR = /[\u{1F1E6}-\u{1F1FF}]{2}/gu;
const ANY_FLAG = /[\u{1F1E6}-\u{1F1FF}]{2}/u;
const REGIONAL_A = 0x1f1e6;
const JOINS_ON = /^(?:[\p{L}\p{N}]|[\u{1F1E6}-\u{1F1FF}])/u;

/**
 * Windows has no flag glyphs: Segoe UI Emoji draws a flag as two white outlined letters that vanish on a light chip.
 * There each flag reads as its two country letters in the text's own colour ("JP"), kept apart from a letter, digit
 * or flag right after it; elsewhere the text is unchanged.
 */
export function readableFlags(text: string): string {
  if (getPlatform() !== "win32" || !ANY_FLAG.test(text)) return text;
  return text.replace(FLAG_PAIR, (pair: string, at: number, whole: string) => {
    const letters = [...pair].map((c) => String.fromCharCode(65 + (c.codePointAt(0)! - REGIONAL_A))).join("");
    return JOINS_ON.test(whole.slice(at + pair.length)) ? `${letters}\u2009` : letters;
  });
}
