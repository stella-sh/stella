import { SOCIAL_CALL_LIMITS, type SocialCallMedia } from "@stella/contracts/backend/social-calls";
import type { CallPagePerson } from "../protocol";

export type TileKind = "camera" | "screen" | "avatar";
export type Tile = { id: string; key: string; kind: TileKind; me: boolean };
export type Rect = { x: number; y: number; w: number; h: number };
export type PlacedTile = Tile & Rect & { role: "grid" | "main" | "strip" };
export type Rid = "f" | "h" | "q";

export const CAMERA_LAYERS: ReadonlyArray<{ rid: Rid; scale: number; maxBitrate: number }> = [
  { rid: "f", scale: 1, maxBitrate: 1_200_000 },
  { rid: "h", scale: 2, maxBitrate: 400_000 },
  { rid: "q", scale: 4, maxBitrate: 120_000 },
];

/** The SFU session publishing one of a person's tracks: a native screen publisher has its own. */
export const sessionFor = (person: CallPagePerson, media: SocialCallMedia) =>
  (media === "screen" || media === "screenAudio" ? person.screenSessionId ?? person.sessionId : person.sessionId) ?? null;

const GAP = 8;
const PAD = 8;
const ASPECT = 16 / 9;

export const stageTiles = (
  people: CallPagePerson[],
  local: { camera: boolean; screen: boolean },
  focus: string | null,
): Tile[] => {
  const screens: Tile[] = [];
  const cameras: Tile[] = [];
  for (const person of people) {
    const has = (media: "camera" | "screen") => (person.me ? local[media] : Boolean(sessionFor(person, media) && person.tracks[media]));
    if (has("screen")) screens.push({ id: `${person.key}:screen`, key: person.key, kind: "screen", me: person.me });
    if (has("camera")) cameras.push({ id: `${person.key}:camera`, key: person.key, kind: "camera", me: person.me });
  }
  screens.sort((a, b) => Number(a.me) - Number(b.me));
  const video = [...screens, ...cameras];
  if (video.length === 0) return people.map((person) => ({ id: `${person.key}:avatar`, key: person.key, kind: "avatar", me: person.me }));
  const max = SOCIAL_CALL_LIMITS.videoTilesMax;
  if (video.length <= max) return video;
  const shown = video.slice(0, max);
  const focused = video.find((tile) => tile.id === focus);
  if (focused && !shown.includes(focused)) shown[max - 1] = focused;
  return shown;
};

const grid = (tiles: Tile[], area: Rect, role: PlacedTile["role"]): PlacedTile[] => {
  const n = tiles.length;
  if (n === 0 || area.w <= 0 || area.h <= 0) return [];
  let best = { cols: 1, rows: n, w: 0 };
  for (let cols = 1; cols <= n; cols++) {
    const rows = Math.ceil(n / cols);
    const w = Math.min((area.w - GAP * (cols - 1)) / cols, ((area.h - GAP * (rows - 1)) / rows) * ASPECT);
    if (w > best.w) best = { cols, rows, w };
  }
  const w = Math.floor(best.w);
  const h = Math.floor(w / ASPECT);
  const top = area.y + (area.h - (best.rows * h + GAP * (best.rows - 1))) / 2;
  return tiles.map((tile, i) => {
    const row = Math.floor(i / best.cols);
    const inRow = row === best.rows - 1 ? n - row * best.cols : best.cols;
    const left = area.x + (area.w - (inRow * w + GAP * (inRow - 1))) / 2;
    return { ...tile, role, x: Math.round(left + (i % best.cols) * (w + GAP)), y: Math.round(top + row * (h + GAP)), w, h };
  });
};

const strip = (tiles: Tile[], area: Rect): PlacedTile[] => {
  if (tiles.length === 0) return [];
  let h = area.h;
  let w = h * ASPECT;
  const fit = (area.w - GAP * (tiles.length - 1)) / tiles.length;
  if (w > fit) {
    w = fit;
    h = w / ASPECT;
  }
  w = Math.floor(w);
  h = Math.floor(h);
  const left = area.x + (area.w - (tiles.length * w + GAP * (tiles.length - 1))) / 2;
  const top = area.y + (area.h - h);
  return tiles.map((tile, i) => ({ ...tile, role: "strip" as const, x: Math.round(left + i * (w + GAP)), y: Math.round(top), w, h }));
};

/** Screens first and larger: a focused tile (or the shares) fill the stage, the rest sit in a strip below. */
export const placeTiles = (tiles: Tile[], focus: string | null, width: number, height: number): PlacedTile[] => {
  const area: Rect = { x: PAD, y: PAD, w: width - PAD * 2, h: height - PAD * 2 };
  const focused = tiles.find((tile) => tile.id === focus && tile.kind !== "avatar");
  const screens = tiles.filter((tile) => tile.kind === "screen");
  let main: Tile[];
  if (focused) main = [focused];
  else if (screens.length > 0 && screens.length < tiles.length) main = screens;
  else return grid(tiles, area, "grid");
  const rest = tiles.filter((tile) => !main.includes(tile));
  const stripH = rest.length ? Math.min(Math.max(area.h * 0.2, 72), 180) : 0;
  return [
    ...grid(main, { ...area, h: area.h - (stripH ? stripH + GAP : 0) }, "main"),
    ...strip(rest, { x: area.x, y: area.y + area.h - stripH, w: area.w, h: stripH }),
  ];
};

/** The camera layer a tile of this size needs on this display. */
export const ridFor = (tile: PlacedTile, devicePixelRatio: number): Rid => {
  const pixels = tile.w * devicePixelRatio;
  if (tile.role === "main" || pixels >= 800) return "f";
  return pixels >= 360 ? "h" : "q";
};