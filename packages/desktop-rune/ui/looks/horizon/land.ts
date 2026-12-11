/**
 * What stands still in the scene: the ridges along the horizon and the clouds' shapes. Both are
 * made once from fixed seeds, so the view out of the window is the same place every day.
 */

/** The land's drawing box, in its own units; the horizon lies `SEA` down from its top. */
export const LAND = { w: 1000, h: 200, sea: 56 };

type Ridge = { base: number; rise: number; waves: [length: number, height: number, phase: number][] };

/** Farthest first: long low swells far off, sharper shoulders close by. */
const RIDGES: Ridge[] = [
  { base: 50, rise: 20, waves: [[520, 1, 0.4], [210, 0.5, 2.1], [97, 0.22, 4.4], [41, 0.08, 1.2]] },
  { base: 76, rise: 20, waves: [[610, 1, 3.3], [260, 0.55, 0.7], [118, 0.3, 5.2], [53, 0.12, 2.6], [23, 0.04, 0.3]] },
  { base: 106, rise: 22, waves: [[700, 1, 1.9], [310, 0.6, 4.6], [140, 0.34, 0.2], [61, 0.15, 3.8], [29, 0.06, 5.5]] },
];

/** The ground the strip stands on: the nearest rise, drawn in points so its crest keeps one height whatever the window's. */
export const GROUND = { h: 240, swell: 7 };
const GROUND_WAVES: Ridge["waves"] = [[830, 1, 5.1], [370, 0.62, 2.4], [170, 0.36, 4.0], [74, 0.12, 0.9]];

export const RIDGE_BASES = RIDGES.map((ridge) => ridge.base);

/** Each ridge's outline, closed along the bottom of the box. */
function outline({ base, rise, waves }: Ridge, floor: number) {
  const total = waves.reduce((sum, wave) => sum + wave[1], 0);
  let d = `M0 ${floor}`;
  for (let x = 0; x <= LAND.w; x += 5) {
    let y = 0;
    // A ridge is sharper at its crests than in its saddles.
    for (const [length, height, phase] of waves) y += height * (1 - Math.abs(Math.sin((x / length) * Math.PI + phase))) * 2 - height;
    d += `L${x} ${(base - (y / total) * rise).toFixed(1)}`;
  }
  return `${d}L${LAND.w} ${floor}Z`;
}

export const RIDGE_PATHS = RIDGES.map((ridge) => outline(ridge, LAND.h));

export const GROUND_PATH = outline({ base: GROUND.swell, rise: GROUND.swell, waves: GROUND_WAVES }, GROUND.h);

const cloud = (seed: number, grain: string, gain: number, floor: number) =>
  `data:image/svg+xml;utf8,${encodeURIComponent(
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 480 120" width="480" height="120"><defs><filter id="f" x="0" y="0" width="100%" height="100%"><feTurbulence type="fractalNoise" baseFrequency="${grain}" numOctaves="5" seed="${seed}"/><feColorMatrix values="0 0 0 0 1  0 0 0 0 1  0 0 0 0 1  ${gain} 0 0 0 ${floor}"/><feGaussianBlur stdDeviation="0.8"/></filter><radialGradient id="m"><stop offset="0" stop-color="#fff"/><stop offset="0.55" stop-color="#fff" stop-opacity="0.75"/><stop offset="1" stop-color="#fff" stop-opacity="0"/></radialGradient><mask id="k"><ellipse cx="240" cy="60" rx="240" ry="60" fill="url(#m)"/></mask></defs><rect width="480" height="120" filter="url(#f)" mask="url(#k)"/></svg>`,
  )}`;

/** Three weathers of cloud: a high streak, a broken mid layer, a low band. */
const SHAPES = [cloud(7, "0.005 0.05", 2.3, -0.92), cloud(21, "0.011 0.034", 2.5, -1.08), cloud(4, "0.007 0.07", 2.1, -0.84)];

export type Cloud = {
  src: string;
  /** Its centre's height in the sky, 0 at the top of the window to 1 at the horizon. */
  v: number;
  /** Width and height as fractions of the sky's. */
  w: number;
  h: number;
  /** Where it starts across the window, 0..1, and its drift in points a second. */
  u: number;
  speed: number;
  density: number;
};

export const CLOUDS: Cloud[] = [
  { src: SHAPES[0]!, v: 0.15, w: 0.66, h: 0.2, u: 0.08, speed: 2.4, density: 0.7 },
  { src: SHAPES[1]!, v: 0.33, w: 0.42, h: 0.15, u: 0.66, speed: 3.1, density: 0.8 },
  { src: SHAPES[2]!, v: 0.52, w: 0.52, h: 0.12, u: 0.3, speed: 1.7, density: 0.85 },
  { src: SHAPES[0]!, v: 0.68, w: 0.6, h: 0.1, u: 0.74, speed: 1.1, density: 1 },
  { src: SHAPES[1]!, v: 0.79, w: 0.4, h: 0.075, u: 0.04, speed: 0.8, density: 1 },
];
