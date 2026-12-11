export const VIEW_SHOT_WIDTH = 480;
export const VIEW_SHOT_HEIGHT = 800;
export const VIEW_SHOT_PAD = 20;
export const VIEW_SHOT_SCALE = 1.25;
export const VIEW_SHOT_JPEG_QUALITY = 84;
export const VIEW_SHOT_PIXELS = { width: Math.round(VIEW_SHOT_WIDTH * VIEW_SHOT_SCALE), height: Math.round(VIEW_SHOT_HEIGHT * VIEW_SHOT_SCALE) };
export const VIEW_SHOT_SETTLE_MS = 700;
export const VIEW_SHOT_SETTLE_MAX_MS = 2_000;

export type ViewShotProblem = { phase: string; message: string; line?: number };

export type ViewShot = {
  image: Uint8Array;
  mimeType: "image/jpeg" | "image/png";
  pixelWidth: number;
  pixelHeight: number;
  contentHeight: number | null;
  dark: boolean;
  problem: ViewShotProblem | null;
  alt: string;
};

export function viewShotNote(shot: Pick<ViewShot, "contentHeight" | "dark">): string {
  const theme = shot.dark ? "dark" : "light";
  const tall = shot.contentHeight;
  const below =
    tall !== null && tall > VIEW_SHOT_HEIGHT + 4
      ? ` The view is about ${Math.round(tall)} pt tall, so the picture shows its top ${VIEW_SHOT_HEIGHT} pt; the user scrolls for the rest.`
      : "";
  return ` The picture attached is its first screen as the user sees it: Stella's side panel, ${VIEW_SHOT_WIDTH} pt wide, ${theme} theme.${below} Check it for anything off (clipped or overlapping text, empty areas, wrong numbers, a layout that doesn't fit the width) and fix it with edits; don't build your own preview.`;
}

export type ViewShotElement = { role: string; label: string | null; text: string | null; rect: readonly [number, number, number, number] };

const MAX_ALT_CHARS = 2_000;

export function viewShotAlt(elements: readonly ViewShotElement[], height = VIEW_SHOT_HEIGHT): string {
  const placed: { words: string; x: number; y: number; w: number; h: number }[] = [];
  const overlaps = (a: { x: number; y: number; w: number; h: number }, b: { x: number; y: number; w: number; h: number }) =>
    a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
  const items = elements
    .map((e) => {
      const words = (e.text ?? e.label ?? "").replace(/\s+/gu, " ").trim();
      const [x, y, w, h] = e.rect;
      return { words, x, y, w, h, role: e.role };
    })
    .filter((e) => e.words && e.w >= 1 && e.h >= 1 && e.y < height && e.y + e.h > 0)
    .sort((a, b) => a.y - b.y || a.x - b.x);
  const rows: { y: number; bottom: number; parts: string[] }[] = [];
  for (const item of items) {
    if (placed.some((p) => (p.words === item.words || p.words.includes(item.words) || item.words.includes(p.words)) && overlaps(p, item))) continue;
    placed.push(item);
    const words = item.role === "button" ? `[${item.words}]` : item.words;
    const row = rows.at(-1);
    if (row && item.y < row.bottom - Math.min(item.h, row.bottom - row.y) / 2) {
      row.parts.push(words);
      row.bottom = Math.max(row.bottom, item.y + item.h);
    } else {
      rows.push({ y: item.y, bottom: item.y + item.h, parts: [words] });
    }
  }
  let out = "";
  for (const row of rows) {
    const line = row.parts.join("  ·  ");
    if (out.length + line.length + 1 > MAX_ALT_CHARS) {
      out += "…";
      break;
    }
    out += `${out ? "\n" : ""}${line}`;
  }
  return out;
}

export const viewShotAltText = (alt: string): string =>
  alt ? `[The view's first screen as text, top to bottom (this model can't see the picture):\n${alt}]` : "[The view's first screen drew no text.]";
