import { engine } from "../../../../ui/kit/engine";
import { font } from "../../../../ui/theme/scale";

export const FONT_FILES: string[] = [];

/** No font file the page can read on the web: HTML views there keep their own fallback fonts. */
export const MONA_SANS_FILE = "";

let loaded = false;

export function loadFonts() {
  if (loaded) return;
  loaded = true;
  engine.fonts(FONT_FILES, font.sans, font.mono);
}
