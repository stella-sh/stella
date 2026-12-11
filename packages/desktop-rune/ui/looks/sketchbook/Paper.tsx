import { useMemo } from "react";
import { useTokens } from "../../theme/ThemeProvider";
import { useSceneLive, useSceneTick } from "../seams";
import { boilBeat, scene, useSize } from "./ink";
import { Margins } from "./Margins";
import { BIND_W, GRID, hasMargin, usePageBlank, usePageMargin } from "./measures";
import { page, type Page } from "./page";
import { draw, nib, rng } from "./rough";

const TILE = 240;
const DOTS = GRID;

/** One square of the page: fibre grain, a few stray fibres, and the dot grid, repeating without a seam. */
function tile(p: Page, dark: boolean, seed: number): string {
  const rand = rng(seed);
  let fibres = "";
  for (let i = 0; i < 26; i++) {
    const x = 14 + rand() * (TILE - 28);
    const y = 14 + rand() * (TILE - 28);
    const a = rand() * Math.PI;
    const len = 4 + rand() * 9;
    const bend = (rand() - 0.5) * 5;
    const ex = x + Math.cos(a) * len;
    const ey = y + Math.sin(a) * len;
    fibres += `<path d="M${x.toFixed(1)} ${y.toFixed(1)}Q${((x + ex) / 2 + bend).toFixed(1)} ${((y + ey) / 2 - bend).toFixed(1)} ${ex.toFixed(1)} ${ey.toFixed(1)}" stroke-opacity="${(0.05 + rand() * 0.1).toFixed(2)}"/>`;
  }
  let dots = "";
  for (let y = DOTS / 2; y < TILE; y += DOTS) for (let x = DOTS / 2; x < TILE; x += DOTS) dots += `<circle cx="${x}" cy="${y}" r="0.95"/>`;
  const [r, g, b] = dark ? [1, 1, 1] : [0.36, 0.3, 0.2];
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${TILE}" height="${TILE}" viewBox="0 0 ${TILE} ${TILE}"><filter id="g" x="0" y="0" width="100%" height="100%"><feTurbulence type="fractalNoise" baseFrequency="0.85" numOctaves="2" seed="${seed}" stitchTiles="stitch"/><feColorMatrix values="0 0 0 0 ${r} 0 0 0 0 ${g} 0 0 0 0 ${b} 0 0 0 ${dark ? 0.16 : 0.34} ${dark ? -0.055 : -0.1}"/></filter><rect width="${TILE}" height="${TILE}" filter="url(#g)"/><g fill="none" stroke="${p.fibre}" stroke-width="0.6" stroke-linecap="round">${fibres}</g><g fill="${p.grid}">${dots}</g></svg>`;
}

const RING_GAP = GRID;

/** A length of the spiral binding at the page's left edge: punched holes and the wire through each, repeating down the page. */
function binding(p: Page, dark: boolean): string {
  let holes = "";
  let wire = "";
  for (let y = RING_GAP / 2; y < TILE; y += RING_GAP) {
    holes += `<ellipse cx="11" cy="${y}" rx="4.1" ry="4.5"/>`;
    wire += `<path d="M-4 ${y + 5.5}C-1 ${y - 4.5} 7 ${y - 6.5} 11.5 ${y - 0.5}"/>`;
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${BIND_W}" height="${TILE}" viewBox="0 0 ${BIND_W} ${TILE}"><g fill="${p.hole}" stroke="${p.pencil}" stroke-opacity="${dark ? 0.5 : 0.65}" stroke-width="0.8">${holes}</g><g fill="none" stroke-linecap="round"><g stroke="${dark ? "#000000" : p.ink}" stroke-opacity="0.16" stroke-width="3.4" transform="translate(0.9 1.5)">${wire}</g><g stroke="${p.ring}" stroke-width="2.7">${wire}</g><g stroke="${p.ringShine}" stroke-width="0.9" transform="translate(-0.3 -0.7)">${wire}</g></g></svg>`;
}

const sheets = new WeakMap<Page, [string, string]>();
const sheetsOf = (p: Page, dark: boolean) => {
  let made = sheets.get(p);
  if (!made) sheets.set(p, (made = [tile(p, dark, 3), tile(p, dark, 8)]));
  return made;
};

/** The paper's squares over a patch of the window that begins `left` points in, laid as the page lays them so the patch cannot be told from it. */
export function PaperPatch({ p, dark, left, w, h }: { p: Page; dark: boolean; left: number; w: number; h: number }) {
  const tiles = sheetsOf(p, dark);
  const squares = [];
  for (let y = 0; y * TILE < h; y++)
    for (let x = Math.floor(left / TILE); x * TILE < left + w; x++)
      squares.push(<vector key={`${x}:${y}`} absolute={{ left: x * TILE - left, top: y * TILE }} w={TILE} h={TILE} svg={tiles[(x + y * 3) % 2]} inert noLook enter="none" />);
  return <>{squares}</>;
}

/** The page itself: paper with tooth and a dot grid, its binding and ruled margin, and what is drawn on it. */
export function Paper() {
  const t = useTokens();
  const p = page(t);
  const [measured, setSize] = useSize();
  const size = measured ?? { w: window.innerWidth || 1400, h: window.innerHeight || 940 };
  const margin = usePageMargin();
  const blank = usePageBlank();
  scene.live = useSceneLive();
  useSceneTick(boilBeat, { fps: 10, idleFps: 2 });
  const rows = Math.ceil(size.h / TILE);
  const rings = useMemo(() => binding(p, t.dark), [p, t.dark]);
  const rule = useMemo(() => nib(draw([[margin, -6], [margin + 1.5, size.h + 6]], { seed: 41, weight: 1.3, wander: 1.4, boil: 0 }), p.margin), [p, size.h, margin]);
  return (
    <box id="sketchbook-paper" absolute={{ left: 0, top: 0, right: 0, bottom: 0 }} fill={p.paper} clip={0} noLook onSize={setSize}>
      <PaperPatch p={p} dark={t.dark} left={0} w={size.w} h={size.h} />
      {hasMargin(margin) ? <vector absolute={{ left: 0, top: 0 }} w={margin + 12} h={size.h} viewBox={[margin + 12, size.h]} paths={rule} opacity={0.7} cache inert noLook enter="none" /> : null}
      {Array.from({ length: rows }, (_, y) => (
        <vector key={y} absolute={{ left: 0, top: y * TILE }} w={BIND_W} h={TILE} svg={rings} inert noLook enter="none" />
      ))}
      <Margins page={p} w={size.w} h={size.h} margin={margin} blank={blank} />
    </box>
  );
}
