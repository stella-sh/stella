import { engine } from "../../../../ui/kit/engine";
import { font } from "../../../../ui/theme/scale";

export const FONT_FILES: string[] = [];

let loaded = false;

export function loadFonts() {
  if (loaded) return;
  loaded = true;
  engine.fonts(FONT_FILES, font.sans, font.mono);
}
