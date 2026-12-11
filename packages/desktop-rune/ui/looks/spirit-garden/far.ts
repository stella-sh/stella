import { between, blob, brushes, dab, dragged, edged, frayed, n, path, pick, ridge, rng, svg, under, type Point, type Rand } from "./paint";

/** The distance: sky, the summer clouds, the blue hills and the meadow. Painted wide (2:1) and laid over the window from its bottom centre. */
export const FAR_W = 720;
export const FAR_H = 360;

export type FarPaint = {
  night: boolean;
  /** Sky from the top down to the haze at the horizon. */
  sky: [string, string, string, string];
  /** A cloud's lit side, its body, its shade, its deepest shade, and the warmth its base picks up from the land. */
  cloud: [string, string, string, string, string];
  /** Hills from the farthest forward. */
  hills: [string, string, string, string];
  /** What a brush leaves on a hill: a lighter and a darker touch. */
  hillLight: string;
  hillShade: string;
  meadow: [string, string, string];
  meadowLight: string;
  /** A copse out in the meadow: shade, body, lit side. */
  copse: [string, string, string];
  specks: string[];
  bloom: string;
};

let clips = 0;

/** One billow of a cloud: a bumpy mass, lit from the upper left, shaded in its lower right. */
function billow(r: Rand, p: FarPaint, cx: number, cy: number, size: number, defs: string[]): string {
  const puffs: string[] = [];
  const count = Math.round(between(r, 5, 8));
  for (let i = 0; i < count; i++) {
    const a = (i / count) * Math.PI * 2 + r();
    const reach = size * between(r, 0.28, 0.5);
    const radius = size * between(r, 0.34, 0.52);
    puffs.push(blob(r, cx + Math.cos(a) * reach * 1.25, cy + Math.sin(a) * reach * 0.8, radius, radius * 0.9, 0.12, 8));
  }
  puffs.push(blob(r, cx, cy, size * 0.62, size * 0.5, 0.1, 9));
  const id = `b${clips++}`;
  defs.push(`<clipPath id="${id}">${puffs.map((d) => `<path d="${d}"/>`).join("")}</clipPath>`);
  const whole = puffs.map((d) => path(d, p.cloud[1])).join("");
  const shade =
    path(blob(r, cx + size * 0.4, cy + size * 0.62, size * 1.1, size * 0.56, 0.16, 9), p.cloud[2], 0.9) +
    path(blob(r, cx + size * 0.7, cy + size * 0.8, size * 0.7, size * 0.36, 0.2, 8), p.cloud[3], 0.55) +
    path(blob(r, cx - size * 0.4, cy + size * 0.9, size * 0.6, size * 0.26, 0.2, 8), p.cloud[4], 0.6);
  const lit = path(blob(r, cx - size * 0.3, cy - size * 0.3, size * 0.62, size * 0.42, 0.22, 8), p.cloud[0]) + path(blob(r, cx + size * 0.2, cy - size * 0.42, size * 0.4, size * 0.24, 0.24, 7), p.cloud[0], 0.8);
  return `${whole}<g clip-path="url(#${id})">${shade}${lit}</g>`;
}

/** A summer cloud standing on the haze: billows stacked from the back top to the front base. */
function cloud(r: Rand, p: FarPaint, cx: number, base: number, wide: number, tall: number, defs: string[]): string {
  const size = Math.min(wide * 0.2, 44);
  const levels = Math.max(2, Math.ceil(tall / (size * 0.95)));
  const lean = between(r, -0.12, 0.12);
  let out = path(blob(r, cx, base - 4, wide * 0.58, wide * 0.05 + 7, 0.1, 10), p.cloud[2]);
  for (let level = levels - 1; level >= 0; level--) {
    const u = level / (levels - 1);
    const span = wide * (0.5 - 0.4 * u ** 0.8) * (1 + 0.16 * Math.sin(level * 2.3 + cx));
    const middle = cx + wide * lean * Math.sin(u * 2.8 + cx * 0.02) + wide * 0.1 * u;
    const count = Math.max(1, Math.ceil((span * 2) / (size * 1.25)));
    for (let i = 0; i < count; i++) {
      const v = count === 1 ? 0 : i / (count - 1) - 0.5;
      const s = size * between(r, 0.82, 1.12) * (1 - u * 0.22);
      out += billow(r, p, middle + v * span * 2 + between(r, -5, 5), base - s * 0.5 - u * (tall - size) + between(r, -4, 4) - Math.abs(v) * -6, s, defs);
    }
  }
  return out;
}

function wisps(r: Rand, p: FarPaint): string {
  let out = "";
  for (let i = 0; i < 5; i++) {
    out += path(dab(between(r, 40, FAR_W - 40), between(r, 20, 150), between(r, 60, 150), between(r, 1.2, 2.6), between(r, -0.05, 0.02)), p.cloud[1], between(r, 0.1, 0.22));
  }
  return out;
}

function hill(r: Rand, line: Point[], fill: string, trees: number): string {
  let out = path(under(line, FAR_H), fill);
  for (let i = 0; i < trees; i++) {
    const at = pick(r, line);
    const size = between(r, 3.5, 8);
    out += path(blob(r, at[0] + between(r, -14, 14), at[1] - size * 0.1, size * between(r, 0.9, 1.6), size, 0.25, 7), fill);
  }
  return out;
}

function touches(r: Rand, p: FarPaint, line: Point[], count: number): string {
  let out = "";
  for (let i = 0; i < count; i++) {
    const at = pick(r, line);
    out += path(dab(at[0] + between(r, -24, 24), at[1] + between(r, 4, 26), between(r, 18, 60), between(r, 1.6, 4), between(r, -0.2, 0.2)), r() < 0.55 ? p.hillLight : p.hillShade, between(r, 0.12, 0.26));
  }
  return out;
}

/** A round tree out in the meadow with the shadow it throws to the right. */
function copse(r: Rand, p: FarPaint, x: number, y: number, size: number): string {
  let out = `<ellipse cx="${n(x + size * 0.7)}" cy="${n(y + size * 0.1)}" rx="${n(size * 1.5)}" ry="${n(size * 0.22)}" fill="${p.copse[0]}" opacity=".32"/>`;
  out += `<rect x="${n(x - size * 0.07)}" y="${n(y - size * 0.5)}" width="${n(size * 0.14)}" height="${n(size * 0.6)}" fill="${p.copse[0]}"/>`;
  out += path(blob(r, x, y - size, size * 0.95, size * 0.8, 0.18, 9), p.copse[1]);
  out += path(blob(r, x + size * 0.3, y - size * 0.72, size * 0.62, size * 0.5, 0.2, 8), p.copse[0], 0.75);
  out += path(blob(r, x - size * 0.28, y - size * 1.28, size * 0.5, size * 0.34, 0.24, 7), p.copse[2], 0.9);
  out += path(blob(r, x - size * 0.5, y - size * 0.95, size * 0.26, size * 0.2, 0.24, 6), p.copse[2], 0.7);
  return out;
}

/** Where the moon hangs in the painting, and by day where the tallest cloud stands. */
export const MOON: Point = [529, 98];
export const MOON_RADIUS = 17;
const MOONLIGHT = "#dfe9dc";
/** How much of the moon's light reaches a point of the sky: all of it beside the moon, none a third of the sky away. */
const moonlit = (x: number, y: number) => Math.max(0, 1 - Math.hypot(x - MOON[0], (y - MOON[1]) * 1.5) / 250);

/** The night's stars, thickest overhead, with a river of faint ones rising from the left. */
function stars(r: Rand): string {
  let out = "";
  const star = (x: number, y: number, size: number, opacity: number) => {
    if (Math.hypot(x - MOON[0], y - MOON[1]) < MOON_RADIUS + 13) return;
    const dimmed = opacity * (1 - 0.6 * moonlit(x, y));
    if (size > 0.95) out += `<circle cx="${n(x)}" cy="${n(y)}" r="${n(size * 4.5)}" fill="url(#star-g)" opacity="${n(dimmed)}"/>`;
    out += `<circle cx="${n(x)}" cy="${n(y)}" r="${n(size)}" fill="#fdf6dc" opacity="${n(dimmed)}"/>`;
  };
  for (let i = 0; i < 150; i++) star(between(r, 0, FAR_W), 232 * r() ** 1.3, r() < 0.1 ? between(r, 0.85, 1.3) : between(r, 0.3, 0.7), between(r, 0.35, 0.95));
  for (let i = 0; i < 170; i++) {
    const along = r();
    const across = (r() + r() - 1) * 24;
    star(30 + along * 430 + across * 0.4, 158 - along * 150 + across, between(r, 0.2, 0.45), between(r, 0.35, 0.8));
  }
  return out;
}

type Veil = { body: string; edge: string };

/** A veil of high cloud: long soft strokes laid side by side, each one's upper edge catching the moon. */
function veil(r: Rand, p: FarPaint, cx: number, cy: number, len: number, deep: number, weight = 1): Veil {
  const out: Veil = { body: "", edge: "" };
  const strokes = Math.round(len / 26) + 3;
  for (let i = 0; i < strokes; i++) {
    const x = cx + between(r, -0.4, 0.4) * len;
    const y = cy + between(r, -1, 1) * deep;
    const reach = len * between(r, 0.3, 0.62);
    const wide = between(r, 2.6, 5.4) * weight;
    const tilt = between(r, -0.03, 0.01);
    const light = moonlit(x, y);
    out.body += path(dab(x + 4, y + wide * 0.7, reach, wide * 1.1, tilt), p.cloud[3], between(r, 0.35, 0.55));
    out.body += path(dab(x, y, reach * 0.94, wide, tilt), p.cloud[1], between(r, 0.4, 0.62));
    out.body += path(dab(x - reach * 0.05, y - wide * 0.3, reach * 0.7, wide * 0.5, tilt), p.cloud[0], 0.16 + 0.5 * light);
    out.edge += path(dab(x - reach * 0.03, y - wide * 0.62, reach * 0.74, 0.8 + 0.7 * light, tilt), MOONLIGHT, light > 0.06 ? light * between(r, 0.5, 0.85) : between(r, 0.07, 0.14));
  }
  return out;
}
const veils = (all: Veil[]) => `<g filter="url(#soft)">${all.map((v) => v.body).join("")}</g><g filter="url(#lit)">${all.map((v) => v.edge).join("")}</g>`;

/** A bank of cloud lying low along the horizon: dark against the haze, its crest rimmed by the moon. */
function bank(r: Rand, p: FarPaint, from: number, to: number, base: number, tall: number): string {
  let body = "";
  let crest = "";
  let rim = "";
  for (let x = from; x <= to; x += between(r, 20, 32)) {
    const u = (x - from) / (to - from);
    const rise = tall * (0.5 + 0.5 * Math.sin(u * Math.PI) ** 0.5) * between(r, 0.8, 1.08);
    const rx = between(r, 34, 58);
    const light = moonlit(x, base - rise * 2.4);
    body += path(blob(r, x, base - rise * 0.5, rx, rise * 0.56, 0.1, 9), p.cloud[2]);
    crest += path(dab(x - rx * 0.1, base - rise * 0.84, rx * 1.3, rise * 0.16, between(r, -0.05, 0.05)), p.cloud[0], 0.1 + 0.4 * light);
    rim += path(dab(x - rx * 0.12, base - rise * 1.03, rx * 1.2, 1.5, between(r, -0.06, 0.06)), MOONLIGHT, 0.08 + 0.7 * light);
  }
  const middle = (from + to) / 2;
  const span = to - from;
  return `${body}${crest}${path(dab(middle, base - tall * 0.1, span * 1.06, tall * 0.42, 0), p.cloud[3], 0.9)}<g filter="url(#lit)">${rim}</g>`;
}

export function paintFar(p: FarPaint): string {
  const r = rng(p.night ? 41 : 7);
  const horizon = 238;
  const defs: string[] = [
    brushes(5),
    dragged(18, p.bloom),
    `<linearGradient id="sky" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="${p.sky[0]}"/><stop offset=".3" stop-color="${p.sky[1]}"/><stop offset=".54" stop-color="${p.sky[2]}"/><stop offset=".68" stop-color="${p.sky[3]}"/></linearGradient>`,
    `<linearGradient id="settle-g" x1="0" y1="0" x2="0" y2="1"><stop offset=".52" stop-color="#fff"/><stop offset=".68" stop-color="#fff" stop-opacity=".1"/></linearGradient>`,
    `<mask id="settle"><rect width="${FAR_W}" height="${FAR_H}" fill="url(#settle-g)"/></mask>`,
    `<linearGradient id="haze" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="${p.sky[3]}" stop-opacity="0"/><stop offset=".5" stop-color="${p.sky[3]}" stop-opacity=".55"/><stop offset="1" stop-color="${p.sky[3]}" stop-opacity="0"/></linearGradient>`,
    `<radialGradient id="sun" cx=".14" cy=".06" r=".8"><stop offset="0" stop-color="${p.bloom}" stop-opacity="${p.night ? 0.08 : 0.5}"/><stop offset="1" stop-color="${p.bloom}" stop-opacity="0"/></radialGradient>`,
    `<radialGradient id="moon-g" cx=".5" cy=".5" r=".5"><stop offset="0" stop-color="#f4f0d8" stop-opacity=".5"/><stop offset=".22" stop-color="#cfe0d8" stop-opacity=".22"/><stop offset=".5" stop-color="#cfe0d8" stop-opacity=".08"/><stop offset=".78" stop-color="#cfe0d8" stop-opacity=".02"/><stop offset="1" stop-color="#cfe0d8" stop-opacity="0"/></radialGradient>`,
    `<filter id="lit" x="-5%" y="-40%" width="110%" height="180%"><feGaussianBlur stdDeviation=".55"/></filter>`,
    `<radialGradient id="star-g"><stop offset="0" stop-color="#fdf6dc" stop-opacity=".5"/><stop offset=".25" stop-color="#fdf6dc" stop-opacity=".14"/><stop offset="1" stop-color="#fdf6dc" stop-opacity="0"/></radialGradient>`,
    `<linearGradient id="near-g" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="${p.meadow[0]}"/><stop offset="1" stop-color="${p.meadow[1]}"/></linearGradient>`,
  ];

  let body = `<rect width="${FAR_W}" height="${FAR_H}" fill="url(#sky)"/><rect width="${FAR_W}" height="${FAR_H}" fill="url(#sun)"/>`;

  if (p.night) {
    body += stars(r);
    body += veils([veil(r, p, 200, 58, 250, 5, 0.8), veil(r, p, 668, 44, 130, 4, 0.7), veil(r, p, 150, 176, 230, 6)]);
    body += `<g transform="translate(${MOON[0]} ${MOON[1]})"><circle r="150" fill="url(#moon-g)"/><circle r="${MOON_RADIUS}" fill="#f6f1da"/><circle cx="-5" cy="-4" r="4" fill="#e3e0c8" opacity=".5"/><circle cx="5" cy="5" r="2.6" fill="#e3e0c8" opacity=".45"/><circle cx="3" cy="-8" r="1.6" fill="#e3e0c8" opacity=".4"/></g>`;
    body += veils([veil(r, p, 548, 111, 200, 5, 0.85), veil(r, p, 372, 150, 280, 7, 1.15)]);
    body += `<g mask="url(#settle)">${edged(bank(r, p, 360, 770, horizon + 6, 46) + bank(r, p, -40, 190, horizon + 5, 26))}</g>`;
  } else {
    body += wisps(r, p);
    const clouds = cloud(r, p, 470, horizon + 4, 120, 70, defs) + cloud(r, p, 596, horizon + 2, 230, 200, defs) + cloud(r, p, 110, horizon + 4, 170, 110, defs) + cloud(r, p, 290, horizon + 6, 100, 40, defs);
    body += `<g mask="url(#settle)">${edged(clouds)}</g>`;
  }

  const lines = [ridge(r, FAR_W, horizon - 4, 12, 36), ridge(r, FAR_W, horizon + 9, 11, 30), ridge(r, FAR_W, horizon + 26, 9, 28), ridge(r, FAR_W, horizon + 41, 7, 24)];
  const field = ridge(r, FAR_W, horizon + 56, 5, 34);
  let land = hill(r, lines[0]!, p.hills[0], 0) + hill(r, lines[1]!, p.hills[1], 14);
  land += `<rect y="${horizon - 16}" width="${FAR_W}" height="60" fill="url(#haze)"/>`;
  land += hill(r, lines[2]!, p.hills[2], 30) + hill(r, lines[3]!, p.hills[3], 40);
  land += path(under(field, FAR_H), "url(#near-g)");
  land += copse(r, p, 86, horizon + 78, 11) + copse(r, p, 112, horizon + 74, 8) + copse(r, p, 640, horizon + 86, 14) + copse(r, p, 668, horizon + 80, 9) + copse(r, p, 566, horizon + 68, 6);
  body += edged(land);

  let strokes = touches(r, p, lines[0]!, 8) + touches(r, p, lines[1]!, 14) + touches(r, p, lines[2]!, 22) + touches(r, p, lines[3]!, 26);
  for (let i = 0; i < 80; i++) {
    const y = between(r, horizon + 62, FAR_H);
    const depth = (y - horizon - 62) / (FAR_H - horizon - 62);
    strokes += path(dab(between(r, -20, FAR_W + 20), y, between(r, 40, 150) * (0.5 + depth), between(r, 1.4, 3.4) * (0.6 + depth * 1.6), between(r, -0.05, 0.05)), pick(r, [p.meadow[1], p.meadow[2], p.meadowLight, p.meadowLight]), between(r, 0.2, 0.5));
  }
  body += frayed(strokes);

  let specks = "";
  for (let i = 0; i < 280; i++) {
    const y = horizon + 62 + (FAR_H - horizon - 62) * r() ** 1.4;
    const depth = (y - horizon - 62) / (FAR_H - horizon - 62);
    specks += `<circle cx="${n(between(r, 0, FAR_W))}" cy="${n(y)}" r="${n(0.4 + depth * 1.2 * r())}" fill="${pick(r, p.specks)}" opacity="${n(between(r, 0.5, 0.95))}"/>`;
  }
  body += specks;

  body += `<rect width="${FAR_W}" height="${FAR_H}" fill="url(#drag)" opacity="${p.night ? 0.06 : 0.1}"/>`;
  return svg(FAR_W, FAR_H, defs.join(""), body);
}
