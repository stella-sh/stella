import {
  TAU,
  flattenPath,
  boundsCenter,
  radialProfile,
  smoothProfile,
  profileMax,
  profileToRing,
  toPath,
  fitFace,
  type Point,
  type Ring,
} from "./geometry";

export type StarProfileOptions = {
  core?: number;
  gamma?: number;
  sharp?: number;
  even?: number;
  balance?: number;
  smooth?: number;
};

export type CharacterShape = {
  label: string;
  puff: number;
  profile: Float64Array;
  ring: Ring;
  path: string;
  face: ReturnType<typeof fitFace>;
};

export const N = 96;

export const C = 114.2705;
export const BLEED = 15;
export const VIEWBOX = `${-BLEED} ${-BLEED} ${C * 2 + BLEED * 2} ${C * 2 + BLEED * 2}`;
export const VIEW_CENTER = -BLEED + (C * 2 + BLEED * 2) / 2;

export const BRAND_STAR_PATH =
  "M50 8 L49.68 12.93 L49.39 15.14 L48.66 19.35 L47.69 23.64 L46.51 27.96 L45.01 32.61 L43.33 37.2 L41.47 41.76 L37.04 42.37 L32.26 42.65 L28.42 42.57 L25.56 42.29 L23.96 42.04 L23.45 42.14 L26.19 43.4 L29.44 45.25 L32.6 47.4 L35.9 50 L32.6 52.6 L29.44 54.75 L26.19 56.6 L23.45 57.86 L23.96 57.96 L26.7 57.57 L29.13 57.39 L33.05 57.37 L35.58 57.5 L38.27 57.76 L41.62 58.24 L42.57 58.4 L42.63 58.48 L44.28 62.84 L45.73 67.12 L47 71.37 L48.01 75.34 L48.74 78.8 L49.43 82.9 L49.69 85.07 L50 89.9 L50.31 85.07 L50.57 82.9 L51.26 78.8 L51.99 75.34 L53.13 70.93 L54.36 66.84 L55.89 62.36 L57.43 58.4 L62.52 57.68 L67.33 57.36 L71.58 57.43 L74.44 57.71 L76.04 57.96 L76.55 57.86 L73.81 56.6 L70.56 54.75 L67.4 52.6 L64.1 50 L67.4 47.4 L70.56 45.25 L73.81 43.4 L76.55 42.14 L76.04 42.04 L74.44 42.29 L71.58 42.57 L67.74 42.65 L62.96 42.37 L58.53 41.76 L56.67 37.2 L54.99 32.61 L53.49 27.96 L52.31 23.64 L51.34 19.35 L50.61 15.14 L50.32 12.93 Z";

const CENTER: Point = [C, C];

let brandStarCache: {
  raw: Float64Array;
  peaks: { angle: number; height: number }[];
  evenAngles: number[];
} | null = null;

function brandStarData() {
  if (brandStarCache) return brandStarCache;
  const rawPts = flattenPath(BRAND_STAR_PATH, 0.4);
  const rawCenter = boundsCenter(rawPts);
  const p = radialProfile(rawPts, rawCenter, N);
  const m = profileMax(p);
  const raw = Float64Array.from(p, (v) => v / m);
  let lo = 1;
  for (const v of raw) if (v < lo) lo = v;
  const gate = lo + 0.28 * (1 - lo);
  const peaks: { angle: number; height: number }[] = [];
  for (let i = 0; i < N; i++) {
    const prev = raw[(i - 1 + N) % N],
      cur = raw[i],
      next = raw[(i + 1) % N];
    if (cur >= prev && cur > next && cur > gate)
      peaks.push({ angle: (i / N) * TAU, height: cur });
  }
  const evenAngles = peaks.map(
    (_, k) => -Math.PI / 2 + (k * TAU) / peaks.length,
  );
  brandStarCache = { raw, peaks, evenAngles };
  return brandStarCache;
}

const angDist = (a: number, b: number): number => {
  const d = Math.abs((((a - b) % TAU) + TAU) % TAU);
  return d > Math.PI ? TAU - d : d;
};

export function starProfile(
  puff: number,
  opts: StarProfileOptions = {},
): Float64Array {
  const { raw: RAW, peaks: PEAKS, evenAngles: EVEN_ANGLES } = brandStarData();
  const {
    core = 0.44,
    gamma = 1.15,
    sharp = 1,
    even = 0.9,
    balance = 0.92,
    smooth = 0.7,
  } = opts;
  let lo = 1,
    hi = 0;
  for (const v of RAW) {
    if (v < lo) lo = v;
    if (v > hi) hi = v;
  }
  const span = Math.max(hi - lo, 1e-6);

  const rays = PEAKS.map((p, k) => {
    const h = (p.height - lo) / span;

    const delta = ((EVEN_ANGLES[k] - p.angle + Math.PI * 3) % TAU) - Math.PI;
    return { angle: p.angle + delta * even, height: h + (1 - h) * balance };
  });

  const halfWidth = (Math.PI / rays.length) * sharp;
  const out = new Float64Array(N);
  for (let i = 0; i < N; i++) {
    const th = (i / N) * TAU;
    let ridge = 0;
    for (const r of rays) {
      const t = 1 - angDist(th, r.angle) / halfWidth;
      if (t <= 0) continue;
      const v = r.height * Math.pow(t, gamma);
      if (v > ridge) ridge = v;
    }
    const shaped = core + (1 - core) * ridge;
    out[i] = RAW[i] + (shaped - RAW[i]) * puff;
  }
  const sm = smoothProfile(out, smooth * puff);
  const m = profileMax(sm) || 1;
  return Float64Array.from(sm, (v) => v / m);
}

/** Exact IEEE-754 output of `starProfile(1, { core: 0.46, gamma: 1.15, sharp: 1.2, even: 1, balance: 0.94, smooth: 0.7 })`. */
const STAR_PROFILE_DATA = new Float64Array([
  0.6304589839180031, 0.6444404263221855, 0.6849210243679594, 0.7399337297302628,
  0.8011497928600868, 0.8642236165246067, 0.9237995728526814, 0.9696589829618606,
  0.9866313848998842, 0.9696589829618598, 0.9237995728526804, 0.8642236165246057,
  0.8011497928600859, 0.7398611395672661, 0.6845618540527316, 0.6433751075034418,
  0.6282131970694533, 0.6430922435454761, 0.684025562502662, 0.7391069780274472,
  0.8001964351716291, 0.8630738161692232, 0.9224642238962176, 0.9681808054229187,
  0.9851003470187732, 0.9681808054229187, 0.9224642238962176, 0.8630738161692232,
  0.8001964351716291, 0.7391795681904434, 0.6843702030506104, 0.6440928485261114,
  0.6302804283022465, 0.6468456052453168, 0.6895892496146357, 0.7465188674812866,
  0.8094742583399805, 0.8742633670642438, 0.9354594843699219, 0.9825660356295618,
  0.9999999999999999, 0.9825660356295614, 0.9354594843699213, 0.8742633670642432,
  0.80947425833998, 0.7465188674812862, 0.6895892496146352, 0.646845605245316,
  0.6302804283022456, 0.6440928485261107, 0.6843702030506098, 0.739179568190443,
  0.8001964351716285, 0.8630738161692227, 0.9224642238962174, 0.9681808054229185,
  0.9851003470187734, 0.9681808054229193, 0.9224642238962181, 0.8630738161692234,
  0.8001964351716294, 0.7391069780274474, 0.6840255625026624, 0.6430922435454766,
  0.6282131970694538, 0.6433751075034421, 0.684561854052732, 0.7398611395672663,
  0.8011497928600864, 0.8642236165246063, 0.9237995728526813, 0.9696589829618607,
  0.9866313848998849, 0.9696589829618607, 0.9237995728526812, 0.864223616524606,
  0.801149792860086, 0.7399337297302622, 0.6849210243679589, 0.6444404263221853,
  0.6304589839180033, 0.646910319083425, 0.689603779381915, 0.7465188674812869,
  0.8094742583399807, 0.8742633670642438, 0.9354594843699219, 0.982566035629562,
  1, 0.9825660356295617, 0.9354594843699214, 0.8742633670642433,
  0.80947425833998, 0.7465188674812862, 0.6896037793819141, 0.6469103190834246,
]);
const STAR_FACE_DATA = {
  dx: -1.1405749999999983,
  dy: 0.8647500000000008,
  rx: 70.70545805199035,
  ry: 70.70545805199035,
};
const ORB_PROFILE_DATA = new Float64Array(N).fill(1);
const ORB_FACE_DATA = {
  dx: 0.8594250000000017,
  dy: 0.8647500000000008,
  rx: 113.05132422825287,
  ry: 113.05132422825287,
};

function makeShape(
  label: string,
  puff: number,
  prof: Float64Array,
  precomputedFace?: CharacterShape["face"],
): CharacterShape {
  const ring = profileToRing(prof, C, CENTER);
  let path: string | undefined;
  let face = precomputedFace;
  return {
    label,
    puff,
    profile: prof,
    ring,
    get path() {
      return (path ??= toPath(ring));
    },
    get face() {
      return (face ??= fitFace(ring, CENTER, C));
    },
  };
}

/** The outlines the mark wears: the Stella icon's curved star, and the orb the thinking dots morph into. */
export const SHAPES = {
  star: makeShape("Star", 1, STAR_PROFILE_DATA, STAR_FACE_DATA),
  orb: makeShape("Orb", 1, ORB_PROFILE_DATA, ORB_FACE_DATA),
};

export const ORB_RING = SHAPES.orb.ring;

export const SPARKLE_PATH = (() => {
  const pts: string[] = [];
  const n = 8;
  for (let i = 0; i < n; i++) {
    const a = -Math.PI / 2 + (i * TAU) / n;
    const r = i % 2 === 0 ? 1 : 0.19;
    pts.push(`${(Math.cos(a) * r).toFixed(3)} ${(Math.sin(a) * r).toFixed(3)}`);
  }

  return "M" + pts.join("L") + "Z";
})();
