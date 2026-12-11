// A picture of a view's first screen, taken where the `view` tool saves it, so the model that wrote
// it sees what the user will see (layout, overflow, empty states, an error on screen) without
// building a preview of its own. The desktop draws it with the real renderer in a hidden window
// (desktop-rune ui/views/ViewShots.tsx); the cloud draws it with the shared-view page in the
// cloud browser (workers/browser-gateway src/view-capture.ts, through cloud-builder src/cloud-view-shot.ts). Both take it at the size of Stella's side
// panel and hand back the same shape. Platform-neutral: no Node or DOM.

/** The width the picture is taken at, in points: Stella's side panel, where a view first opens. */
export const VIEW_SHOT_WIDTH = 480;
/** The first screen: how much of the view the panel shows before the user scrolls. */
export const VIEW_SHOT_HEIGHT = 800;
/** The panel's padding around a view. */
export const VIEW_SHOT_PAD = 20;
/** Pixels per point in the picture a model gets: small text stays legible at about 800 tokens a picture. */
export const VIEW_SHOT_SCALE = 1.25;
export const VIEW_SHOT_JPEG_QUALITY = 84;
/** The picture's size in pixels when the view fills the first screen. */
export const VIEW_SHOT_PIXELS = { width: Math.round(VIEW_SHOT_WIDTH * VIEW_SHOT_SCALE), height: Math.round(VIEW_SHOT_HEIGHT * VIEW_SHOT_SCALE) };
/** After a view's first screen, how long its later screens (images arriving, data loading, an entrance) still count. */
export const VIEW_SHOT_SETTLE_MS = 700;
/** The longest a picture waits for the view to sit still (an animation never does). */
export const VIEW_SHOT_SETTLE_MAX_MS = 2_000;

export type ViewShotProblem = { phase: string; message: string; line?: number };

/** A picture of a view's first screen, as its host took it. */
export type ViewShot = {
  image: Uint8Array;
  mimeType: "image/jpeg" | "image/png";
  /** The picture's size in pixels. */
  pixelWidth: number;
  pixelHeight: number;
  /** How tall the view's content is in points, past the first screen too (null when unknown). */
  contentHeight: number | null;
  /** The theme it was drawn in: the user's. */
  dark: boolean;
  /** An error the view showed on screen while the picture was taken (the user sees it the same way). */
  problem: ViewShotProblem | null;
  /** The first screen as text, for a model that can't see pictures. */
  alt: string;
};

/** What the `view` tool says about the picture beside it. */
export function viewShotNote(shot: Pick<ViewShot, "contentHeight" | "dark">): string {
  const theme = shot.dark ? "dark" : "light";
  const tall = shot.contentHeight;
  const below =
    tall !== null && tall > VIEW_SHOT_HEIGHT + 4
      ? ` The view is about ${Math.round(tall)} pt tall, so the picture shows its top ${VIEW_SHOT_HEIGHT} pt; the user scrolls for the rest.`
      : "";
  return ` The picture attached is its first screen as the user sees it: Stella's side panel, ${VIEW_SHOT_WIDTH} pt wide, ${theme} theme.${below} Check it for anything off (clipped or overlapping text, empty areas, wrong numbers, a layout that doesn't fit the width) and fix it with edits; don't build your own preview.`;
}

/** An element the renderer drew, in the window's points. */
export type ViewShotElement = { role: string; label: string | null; text: string | null; rect: readonly [number, number, number, number] };

const MAX_ALT_CHARS = 2_000;

/**
 * The first screen as text, top to bottom, one line per row of things side by side: what a model
 * that can't see the picture reads instead.
 */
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
    // A control's label repeats the text inside it; say each thing once.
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

/** The picture's text for a model that can't see it. */
export const viewShotAltText = (alt: string): string =>
  alt ? `[The view's first screen as text, top to bottom (this model can't see the picture):\n${alt}]` : "[The view's first screen drew no text.]";
