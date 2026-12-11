import type { VectorPath } from "../../vector-path";
import type { Scene, Season } from "../palette";

/** The island's drawings: each returns an SVG document (or paths) in the scene's colours. */

const doc = (w: number, h: number, body: string) => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${w} ${h}">${body}</svg>`;
const n = (v: number) => Math.round(v * 10) / 10;

/** A repeatable pseudo-random stream, so the same island is drawn every time. */
export function seeded(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export const TREE = { w: 200, h: 250, origin: [0.5, 0.97] as [number, number] };

/** A round leafy tree in three soft tiers. */
export function treeSvg(s: Scene, season: Season, variant: 0 | 1): string {
  const autumn = season === "autumn" && variant === 1;
  const crown = autumn ? (s.night ? "#A8643E" : "#F2994A") : s.crown;
  const light = autumn ? (s.night ? "#C27E4E" : "#FFB866") : s.crownLight;
  const dark = autumn ? (s.night ? "#84482E" : "#DB7B33") : s.crownDark;
  const tiers: [number, number, number, number][] = [
    [100, 140, 86, 54],
    [100, 94, 70, 50],
    [100, 54, 48, 42],
  ];
  const blob = (dx: number, dy: number, grow: number) => tiers.map(([cx, cy, rx, ry]) => `<ellipse cx="${cx + dx}" cy="${cy + dy}" rx="${rx + grow}" ry="${ry + grow}"/>`).join("");
  const shine = tiers.map(([cx, cy, rx, ry]) => `<ellipse cx="${n(cx - rx * 0.28)}" cy="${n(cy - ry * 0.3)}" rx="${n(rx * 0.5)}" ry="${n(ry * 0.42)}"/>`).join("");
  const marks = [
    [58, 132], [92, 150], [132, 138], [150, 120], [74, 96], [116, 100], [96, 62], [120, 52], [44, 150], [110, 126],
  ]
    .map(([x, y], i) => `<path d="M${x! - 5} ${y! - 3}l5 6l5-6" stroke="${i % 3 === 0 ? light : dark}" stroke-opacity="${i % 3 === 0 ? 0.9 : 0.55}"/>`)
    .join("");
  const blossom =
    season === "spring" && variant === 0
      ? [[62, 118], [136, 132], [84, 70], [124, 84], [100, 36], [46, 142], [152, 146]]
          .map(([x, y]) => `<circle cx="${x}" cy="${y}" r="6" fill="${s.night ? "#D9A0C4" : "#FFC1DC"}"/><circle cx="${x}" cy="${y}" r="2.2" fill="${s.night ? "#F2D8E6" : "#FFF3F8"}"/>`)
          .join("")
      : "";
  const snow =
    season === "winter"
      ? `<g fill="${s.snow}" opacity="${s.night ? 0.85 : 0.95}"><path d="M60 40q8-26 40-28q32 2 40 28q-12-8-22-2q-8-10-18-4q-10-8-18 0q-10-4-22 6z"/><path d="M36 86q10-14 24-10q-10 2-14 12q-6-4-10-2z"/><path d="M164 88q-10-14-24-10q10 2 14 12q6-4 10-2z"/></g>`
      : "";
  return doc(
    TREE.w,
    TREE.h,
    `<ellipse cx="100" cy="242" rx="52" ry="7" fill="${s.shadow}" opacity="0.22"/>` +
      `<path d="M89 160L87 222Q85 238 72 244H128Q115 238 113 222L111 160Z" fill="${s.trunk}"/>` +
      `<path d="M103 160L104 222Q105 238 118 244H128Q115 238 113 222L111 160Z" fill="${s.trunkDark}"/>` +
      `<g fill="${dark}">${blob(0, 7, 0)}</g><g fill="${crown}">${blob(0, 0, 0)}</g><g fill="${light}" opacity="0.6">${shine}</g>` +
      `<g fill="none" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round">${marks}</g>${blossom}${snow}`,
  );
}

/** Where fruit hangs in the tree's own box. */
export const FRUIT_SPOTS: [number, number][] = [
  [52, 126],
  [140, 112],
  [98, 80],
];
export const FRUIT = { w: 26, h: 28 };

export function fruitSvg(s: Scene): string {
  return doc(
    FRUIT.w,
    FRUIT.h,
    `<path d="M13 7q1-5 6-6" stroke="${s.trunkDark}" stroke-width="2" stroke-linecap="round" fill="none"/>` +
      `<path d="M14 6q5-5 10-2q-4 5-10 2z" fill="${s.crownLight}"/>` +
      `<circle cx="13" cy="16" r="10.5" fill="${s.fruit}"/><ellipse cx="9.5" cy="12" rx="4" ry="3" fill="${s.fruitLight}"/>`,
  );
}

export const PINE = { w: 120, h: 190, origin: [0.5, 0.97] as [number, number] };

/** A cedar in rounded tiers, for the back of the lawn. */
export function pineSvg(s: Scene, season: Season): string {
  const tier = (top: number, half: number, drop: number) =>
    `M60 ${top}Q${60 + half * 0.5} ${top + drop * 0.5} ${60 + half} ${top + drop - 8}Q${60 + half + 4} ${top + drop + 4} ${60 + half - 10} ${top + drop + 2}H${60 - half + 10}Q${60 - half - 4} ${top + drop + 4} ${60 - half} ${top + drop - 8}Q${60 - half * 0.5} ${top + drop * 0.5} 60 ${top}Z`;
  const tiers = [tier(86, 50, 74), tier(46, 40, 66), tier(8, 28, 56)];
  const snow = season === "winter" ? `<path d="M60 8q10 16 20 28q-10-4-20 0q-10-4-20 0q10-12 20-28z" fill="${s.snow}" opacity="0.92"/>` : "";
  return doc(
    PINE.w,
    PINE.h,
    `<ellipse cx="60" cy="184" rx="34" ry="5" fill="${s.shadow}" opacity="0.22"/>` +
      `<path d="M53 150h14l2 34h-18z" fill="${s.trunk}"/><path d="M62 150h5l2 34h-6z" fill="${s.trunkDark}"/>` +
      tiers.map((d, i) => `<path d="${d}" fill="${s.crownDark}" transform="translate(0 5)"/><path d="${d}" fill="${i === 2 ? s.crownLight : s.crown}"/>`).join("") +
      `<g fill="${s.crownLight}" opacity="0.55"><ellipse cx="46" cy="130" rx="16" ry="9"/><ellipse cx="50" cy="88" rx="12" ry="8"/></g>${snow}`,
  );
}

export const CLOUD = { w: 220, h: 96 };

export function cloudSvg(s: Scene, variant: number): string {
  const puffs =
    variant % 2 === 0
      ? `<rect x="14" y="48" width="192" height="38" rx="19"/><circle cx="66" cy="48" r="30"/><circle cx="112" cy="38" r="36"/><circle cx="156" cy="52" r="26"/>`
      : `<rect x="20" y="52" width="180" height="34" rx="17"/><circle cx="74" cy="50" r="26"/><circle cx="118" cy="44" r="32"/><circle cx="160" cy="58" r="20"/><circle cx="46" cy="62" r="18"/>`;
  return doc(CLOUD.w, CLOUD.h, `<g fill="${s.cloudShade}" transform="translate(0 6)">${puffs}</g><g fill="${s.cloud}">${puffs}</g>`);
}

export const ORB = { w: 150, h: 150 };

/** The morning sun, or the evening's big moon. */
export function orbSvg(s: Scene): string {
  if (s.night) {
    return doc(
      ORB.w,
      ORB.h,
      `<circle cx="75" cy="75" r="72" fill="${s.orbHalo}" opacity="0.06"/><circle cx="75" cy="75" r="58" fill="${s.orbHalo}" opacity="0.09"/>` +
        `<circle cx="75" cy="75" r="44" fill="${s.orb}"/>` +
        `<g fill="#E9D9AE"><circle cx="60" cy="62" r="9"/><circle cx="90" cy="84" r="12"/><circle cx="86" cy="54" r="5"/><circle cx="62" cy="94" r="6"/></g>`,
    );
  }
  const rays = Array.from({ length: 10 }, (_, i) => {
    const a = (i / 10) * Math.PI * 2;
    return `<path d="M${n(75 + Math.cos(a) * 52)} ${n(75 + Math.sin(a) * 52)}L${n(75 + Math.cos(a) * 66)} ${n(75 + Math.sin(a) * 66)}"/>`;
  }).join("");
  return doc(
    ORB.w,
    ORB.h,
    `<circle cx="75" cy="75" r="46" fill="${s.orbHalo}" opacity="0.55"/><g stroke="${s.orb}" stroke-width="7" stroke-linecap="round" opacity="0.85">${rays}</g>` +
      `<circle cx="75" cy="75" r="36" fill="${s.orb}"/><ellipse cx="64" cy="63" rx="13" ry="9" fill="#FFF3B8" opacity="0.8"/>`,
  );
}

export const MAILBOX = { w: 76, h: 112, flagPivot: [58, 46] as [number, number] };

export function mailboxSvg(s: Scene, season: Season): string {
  const snow = season === "winter" ? `<path d="M10 30q2-20 22-20h12q20 0 22 20q-8-6-14-2q-6-6-14-2q-8-6-14 0q-6-4-14 4z" fill="${s.snow}"/>` : "";
  return doc(
    MAILBOX.w,
    MAILBOX.h,
    `<ellipse cx="38" cy="106" rx="24" ry="5" fill="${s.shadow}" opacity="0.22"/>` +
      `<rect x="33" y="50" width="10" height="56" rx="3" fill="${s.post}"/><rect x="39" y="50" width="4" height="56" rx="2" fill="${s.woodDark}" opacity="0.25"/>` +
      `<path d="M10 54V32Q10 12 30 12H46Q66 12 66 32V54Q66 58 62 58H14Q10 58 10 54Z" fill="${s.mail}"/>` +
      `<path d="M10 54V32Q10 12 30 12H34Q16 14 16 34V58H14Q10 58 10 54Z" fill="${s.mailDark}"/>` +
      `<path d="M22 54V34Q22 20 34 20Q46 20 46 34V54Z" fill="${s.post}"/><circle cx="34" cy="40" r="3" fill="${s.mailDark}"/>` +
      `<path d="M30 14h16q14 0 18 12q-8-6-18-6h-16z" fill="#FFFFFF" opacity="0.25"/>${snow}`,
  );
}

export const FLAG = { w: 30, h: 30, origin: [0.2, 0.8] as [number, number] };

export function flagSvg(s: Scene): string {
  return doc(FLAG.w, FLAG.h, `<rect x="4" y="2" width="4" height="24" rx="2" fill="${s.post}"/><path d="M8 3h14q3 0 3 3v6q0 3-3 3H8z" fill="${s.flag}"/><circle cx="6" cy="24" r="3.4" fill="${s.woodDark}"/>`);
}

export const SIGN = { w: 96, h: 108, origin: [0.5, 0.96] as [number, number] };

export function signSvg(s: Scene, season: Season): string {
  const snow = season === "winter" ? `<path d="M12 20q4-8 12-8h44l10 6q-8 0-12 4q-8-6-16-2q-8-4-16 0q-8-4-22 0z" fill="${s.snow}"/>` : "";
  return doc(
    SIGN.w,
    SIGN.h,
    `<ellipse cx="48" cy="102" rx="22" ry="5" fill="${s.shadow}" opacity="0.22"/>` +
      `<rect x="43" y="10" width="10" height="92" rx="4" fill="${s.woodDark}"/><rect x="43" y="10" width="5" height="92" rx="2.5" fill="${s.wood}"/>` +
      `<path d="M14 16H70L86 30L70 44H14Q8 44 8 38V22Q8 16 14 16Z" fill="${s.wood}"/><path d="M14 16H70L74 19.5H12Q12 16 14 16Z" fill="${s.woodLight}"/>` +
      `<path d="M8 36V38Q8 44 14 44H70L86 30L82 30L68 40H14Q9 40 8 36Z" fill="${s.woodDark}" opacity="0.6"/>` +
      `<g stroke="${s.woodDark}" stroke-width="2" stroke-linecap="round" opacity="0.5"><path d="M20 26h30"/><path d="M26 34h34"/></g>` +
      `<path d="M82 52H30L16 64L30 76H82Q88 76 88 70V58Q88 52 82 52Z" fill="${s.woodLight}"/><path d="M88 68V70Q88 76 82 76H30L16 64L20 64L32 72H82Q87 72 88 68Z" fill="${s.woodDark}" opacity="0.5"/>` +
      `<g stroke="${s.woodDark}" stroke-width="2" stroke-linecap="round" opacity="0.45"><path d="M40 62h30"/><path d="M36 69h24"/></g>${snow}`,
  );
}

export const LANTERN = { w: 64, h: 132, origin: [0.72, 0.1] as [number, number] };

/** A paper lantern on a bent post: lit in the evening. */
export function lanternSvg(s: Scene): string {
  const paper = s.night ? "#FFD98A" : "#FFF1C4";
  const band = s.night ? "#FFB85C" : "#F2D48E";
  return doc(
    LANTERN.w,
    LANTERN.h,
    `<ellipse cx="18" cy="126" rx="16" ry="4" fill="${s.shadow}" opacity="0.22"/>` +
      `<path d="M18 126V26Q18 10 34 10H46" stroke="${s.woodDark}" stroke-width="6" stroke-linecap="round" fill="none"/>` +
      `<path d="M46 10v10" stroke="${s.woodDark}" stroke-width="2.5" stroke-linecap="round"/>` +
      `<rect x="36" y="18" width="20" height="5" rx="2.5" fill="${s.woodDark}"/>` +
      `<rect x="33" y="22" width="26" height="34" rx="11" fill="${paper}"/><path d="M33 34h26M33 44h26" stroke="${band}" stroke-width="2" opacity="0.8"/>` +
      `<rect x="38" y="55" width="16" height="5" rx="2.5" fill="${s.woodDark}"/><path d="M46 60v8" stroke="${s.mail}" stroke-width="3" stroke-linecap="round"/>`,
  );
}

export const FLOWER = { w: 40, h: 56, origin: [0.5, 0.98] as [number, number] };

export function flowerSvg(s: Scene, petal: string, kind: number): string {
  const stem = `<path d="M20 54Q19 40 20 26" stroke="${s.stem}" stroke-width="3.2" stroke-linecap="round" fill="none"/><path d="M20 44q-10-2-12-10q10 0 12 10z" fill="${s.stem}"/><path d="M20 38q9-1 11-9q-9 0-11 9z" fill="${s.stem}"/>`;
  if (kind % 2 === 0) {
    const petals = Array.from({ length: 5 }, (_, i) => {
      const a = (i / 5) * Math.PI * 2 - Math.PI / 2;
      return `<circle cx="${n(20 + Math.cos(a) * 8.5)}" cy="${n(17 + Math.sin(a) * 8.5)}" r="6.6"/>`;
    }).join("");
    return doc(FLOWER.w, FLOWER.h, `${stem}<g fill="${petal}">${petals}</g><circle cx="20" cy="17" r="5" fill="${s.flowerHeart}"/>`);
  }
  return doc(
    FLOWER.w,
    FLOWER.h,
    `${stem}<path d="M8 12q0-6 5-3q3-8 7-8q4 0 7 8q5-3 5 3v6q0 12-12 12q-12 0-12-12z" fill="${petal}"/><path d="M20 4q4 4 4 12v13q-2 1-4 1z" fill="#000000" opacity="0.08"/>`,
  );
}

export const BALLOON = { w: 64, h: 92 };

export function balloonSvg(color: string): string {
  return doc(
    BALLOON.w,
    BALLOON.h,
    `<path d="M32 78q-4 6 0 12" stroke="#FFFFFF" stroke-opacity="0.75" stroke-width="1.6" fill="none" stroke-linecap="round"/>` +
      `<path d="M27 74l5-7l5 7z" fill="${color}"/><ellipse cx="32" cy="36" rx="27" ry="33" fill="${color}"/>` +
      `<ellipse cx="32" cy="42" rx="27" ry="27" fill="#000000" opacity="0.06"/><ellipse cx="22" cy="22" rx="8" ry="11" fill="#FFFFFF" opacity="0.5" transform="rotate(-24 22 22)"/>`,
  );
}

export const GIFT = { w: 40, h: 40 };

export function giftSvg(s: Scene, open: boolean): string {
  const box = `<rect x="6" y="16" width="28" height="22" rx="4" fill="${s.gift}"/><rect x="24" y="16" width="10" height="22" rx="4" fill="${s.giftDark}" opacity="0.6"/><rect x="17" y="16" width="6" height="22" fill="${s.ribbon}"/>`;
  if (open) return doc(GIFT.w, GIFT.h, `${box}<rect x="5" y="14" width="30" height="5" rx="2.5" fill="${s.giftDark}"/>`);
  return doc(
    GIFT.w,
    GIFT.h,
    `${box}<rect x="3" y="10" width="34" height="9" rx="4" fill="${s.gift}"/><rect x="3" y="15" width="34" height="4" rx="2" fill="${s.giftDark}" opacity="0.7"/><rect x="17" y="10" width="6" height="9" fill="${s.ribbon}"/>` +
      `<path d="M20 10q-9-10-11-3q-1 4 11 3zM20 10q9-10 11-3q1 4-11 3z" fill="${s.ribbon}"/>`,
  );
}

/** The little things a present can hold. */
export const SURPRISES = ["star", "heart", "fruit", "shell", "clover"] as const;
export type Surprise = (typeof SURPRISES)[number];
export const SURPRISE = { w: 34, h: 34 };

export function surpriseSvg(s: Scene, kind: Surprise): string {
  switch (kind) {
    case "star":
      return doc(SURPRISE.w, SURPRISE.h, `<path d="M17 3l4.2 8.6l9.4 1.3l-6.8 6.6l1.6 9.4L17 24.4l-8.4 4.5l1.6-9.4l-6.8-6.6l9.4-1.3z" fill="${s.flag}" stroke="${s.flag}" stroke-width="3" stroke-linejoin="round"/><path d="M12 13l3-5" stroke="#FFFFFF" stroke-width="2" stroke-linecap="round" opacity="0.7"/>`);
    case "heart":
      return doc(SURPRISE.w, SURPRISE.h, `<path d="M17 29Q4 20 4 12Q4 5 10.5 5Q15 5 17 9Q19 5 23.5 5Q30 5 30 12Q30 20 17 29Z" fill="${s.mail}"/><ellipse cx="10.5" cy="11" rx="3" ry="2.2" fill="#FFFFFF" opacity="0.6"/>`);
    case "fruit":
      return doc(SURPRISE.w, SURPRISE.h, `<path d="M18 9q1-5 6-6" stroke="${s.trunkDark}" stroke-width="2" stroke-linecap="round" fill="none"/><circle cx="17" cy="19" r="11" fill="${s.fruit}"/><ellipse cx="13" cy="15" rx="4" ry="3" fill="${s.fruitLight}"/>`);
    case "shell":
      return doc(SURPRISE.w, SURPRISE.h, `<path d="M17 6Q30 8 30 20Q30 27 23 28H11Q4 27 4 20Q4 8 17 6Z" fill="#FFD9C9"/><path d="M17 8v19M17 8l-7 18M17 8l7 18M17 8l-11 13M17 8l11 13" stroke="#F2A58E" stroke-width="1.6" stroke-linecap="round" fill="none"/>`);
    default:
      return doc(
        SURPRISE.w,
        SURPRISE.h,
        `<path d="M17 18v12" stroke="${s.stem}" stroke-width="2.6" stroke-linecap="round"/><g fill="${s.crownLight}"><circle cx="11.5" cy="11.5" r="6"/><circle cx="22.5" cy="11.5" r="6"/><circle cx="11.5" cy="20" r="6"/><circle cx="22.5" cy="20" r="6"/></g>`,
      );
  }
}

export const SPARKLE = { w: 16, h: 16 };
export const sparklePaths = (color: string): VectorPath[] => [{ d: "M8 0Q9 7 16 8Q9 9 8 16Q7 9 0 8Q7 7 8 0Z", fill: color }];

export const FISH = { w: 54, h: 22 };
/** A fish's shadow under the water, swimming left, or right when `flip`. */
export const fishPaths = (s: Scene, flip: boolean): VectorPath[] => [
  { d: flip ? "M50 11Q40 0 24 2Q14 4 10 11L2 4V18L10 11Q14 18 24 20Q40 22 50 11Z" : "M4 11Q14 0 30 2Q40 4 44 11L52 4V18L44 11Q40 18 30 20Q14 22 4 11Z", fill: s.fish, opacity: s.night ? 0.5 : 0.28 },
];

export const DRIFT = { w: 14, h: 14 };
export const driftPaths = (color: string, season: Season): VectorPath[] =>
  season === "winter" ? [{ d: "M7 2a5 5 0 1 0 0.010 0Z", fill: color, opacity: 0.95 }] : season === "spring" ? [{ d: "M7 1Q13 5 7 13Q1 5 7 1Z", fill: color }] : [{ d: "M1 7Q5 0 13 3Q11 12 3 11Q1 10 1 7Z", fill: color }, { d: "M3 9L11 4", stroke: "#00000022", strokeWidth: 1 }];

export const BUTTERFLY = { w: 34, h: 28 };

/** A butterfly with its wings `open` (0 folded shut to 1 spread). */
export function butterflyPaths(wing: readonly [string, string], body: string, open: number): VectorPath[] {
  const k = 0.16 + 0.84 * open;
  const upper = (side: 1 | -1) => `M17 13Q${n(17 + side * 6 * k)} ${1} ${n(17 + side * 14 * k)} 3Q${n(17 + side * 18 * k)} 8 ${n(17 + side * 11 * k)} 14Q${n(17 + side * 5 * k)} 15 17 13Z`;
  const lower = (side: 1 | -1) => `M17 14Q${n(17 + side * 9 * k)} 14 ${n(17 + side * 11 * k)} 20Q${n(17 + side * 9 * k)} 27 ${n(17 + side * 4 * k)} 24Q17 20 17 14Z`;
  return [
    { d: `${lower(1)}${lower(-1)}`, fill: wing[1] },
    { d: `${upper(1)}${upper(-1)}`, fill: wing[0] },
    { d: "M17 8Q19 14 17 23Q15 14 17 8Z", fill: body },
    { d: "M17 9Q15 5 13 4M17 9Q19 5 21 4", stroke: body, strokeWidth: 1, cap: "round" },
  ];
}

export const GROUND_H = 360;

/** The lawn's top edge at `x`: one long gentle crest, like a hill seen from across it. */
export const lawnTop = (x: number, w: number) => {
  const u = (x - w / 2) / (w / 2);
  return 72 + 44 * u * u;
};
export const shoreTop = (x: number) => 268 + 7 * Math.sin(x / 150) + 4 * Math.sin(x / 61 + 1.3);
export const waterTop = (x: number, phase = 0, lap = 0) => 302 + 5 * Math.sin(x / 120 + 0.6 + phase) + 3 * Math.sin(x / 47 - phase * 0.7) + lap;

const edge = (w: number, y: (x: number) => number, step = 24) => {
  let d = `M0 ${n(y(0))}`;
  for (let x = step; x < w + step; x += step) d += `L${Math.min(x, w)} ${n(y(Math.min(x, w)))}`;
  return d;
};

/** The far hills, the lawn with its woven pattern, the sand and the still water under the waves. */
export function groundPaths(s: Scene, w: number, season: Season): VectorPath[] {
  const H = GROUND_H;
  const sides = lawnTop(0, w);
  const lawn = `M0 ${n(sides)}Q${n(w / 2)} ${n(2 * 72 - sides)} ${w} ${n(sides)}V${H}H0Z`;
  const farHill = `M0 ${n(sides + 4)}V70Q${n(w * 0.1)} 22 ${n(w * 0.24)} 58T${n(w * 0.46)} 84V${H}H0Z M${w} ${n(sides + 4)}V52Q${n(w * 0.9)} 6 ${n(w * 0.74)} 50T${n(w * 0.54)} 86V${H}H${w}Z`;
  const nearHill = `M0 ${n(sides + 4)}V98Q${n(w * 0.07)} 62 ${n(w * 0.16)} 86T${n(w * 0.3)} 104V${H}H0Z M${w} ${n(sides + 4)}V88Q${n(w * 0.95)} 52 ${n(w * 0.86)} 80T${n(w * 0.7)} 102V${H}H${w}Z`;

  const rand = seeded(7);
  let weave = "";
  const step = 30;
  for (let row = 0, y = 96; y < 262; row++, y += 24) {
    for (let x = (row % 2) * (step / 2) + 8; x < w - 8; x += step) {
      if (y < lawnTop(x, w) + 16 || y > shoreTop(x) - 14) continue;
      const up = (Math.floor(x / step) + row) % 2 === 0;
      weave += up ? `M${n(x)} ${y + 5}l6-10l6 10z` : `M${n(x)} ${y - 5}l6 10l6-10z`;
    }
  }
  let tufts = "";
  for (let i = 0; i < Math.max(6, Math.round(w / 110)); i++) {
    const x = 20 + rand() * (w - 40);
    const y = lawnTop(x, w) + 26 + rand() * 140;
    tufts += `M${n(x)} ${n(y)}q-3-8-7-10q5 1 7 6q0-8 2-11q2 4 1 11q3-6 7-7q-3 4-6 11z`;
  }
  const shade = `M0 ${n(sides + 30)}Q${n(w / 2)} ${n(2 * 102 - (sides + 30))} ${w} ${n(sides + 30)}V${H}H0Z`;
  const paths: VectorPath[] = [
    { d: farHill, fill: s.hillFar },
    { d: nearHill, fill: s.hillNear },
    { d: lawn, fill: s.grassEdge },
    { d: `M0 ${n(sides + 5)}Q${n(w / 2)} ${n(2 * 77 - (sides + 5))} ${w} ${n(sides + 5)}V${H}H0Z`, fill: s.grass },
    { d: shade, fill: s.grassShade, opacity: 0.35 },
  ];
  if (weave) paths.push({ d: weave, fill: s.grassWeave, opacity: s.night ? 0.9 : 0.8 });
  if (tufts) paths.push({ d: tufts, fill: s.grassEdge, opacity: 0.9 });
  if (season === "winter") {
    let crest = `M0 ${n(sides)}Q${n(w / 2)} ${n(2 * 72 - sides)} ${w} ${n(sides)}`;
    const drips = Math.max(6, Math.round(w / 52));
    for (let i = drips; i > 0; i--) {
      const x0 = (i / drips) * w;
      const x1 = ((i - 1) / drips) * w;
      const deep = 13 + rand() * 13;
      crest += `${i === drips ? `V${n(lawnTop(x0, w) + 7)}` : ""}Q${n((x0 + x1) / 2)} ${n(lawnTop((x0 + x1) / 2, w) + deep)} ${n(x1)} ${n(lawnTop(x1, w) + 7)}`;
    }
    paths.push({ d: `${crest}Z`, fill: s.snow, opacity: s.night ? 0.8 : 0.95 });

    let shadow = "";
    let body = "";
    let cap = "";
    for (let i = 0; i < Math.max(3, Math.round(w / 210)); i++) {
      const a = 20 + rand() * 22;
      const b = a * 0.5;
      const x = a + 6 + rand() * (w - 2 * a - 12);
      const y = lawnTop(x, w) + 52 + rand() * (shoreTop(x) - lawnTop(x, w) - 84);
      shadow += `M${n(x - a)} ${n(y + b * 0.1)}a${n(a * 1.14)} ${n(b * 0.3)} 0 1 0 ${n(a * 2.28)} 0a${n(a * 1.14)} ${n(b * 0.3)} 0 1 0 ${n(-a * 2.28)} 0Z`;
      body += `M${n(x - a)} ${n(y)}C${n(x - a * 0.78)} ${n(y - b * 1.45)} ${n(x + a * 0.42)} ${n(y - b * 1.5)} ${n(x + a)} ${n(y)}Q${n(x)} ${n(y + b * 0.22)} ${n(x - a)} ${n(y)}Z`;
      cap += `M${n(x - a * 0.92)} ${n(y - b * 0.12)}C${n(x - a * 0.68)} ${n(y - b * 1.36)} ${n(x + a * 0.36)} ${n(y - b * 1.42)} ${n(x + a * 0.86)} ${n(y - b * 0.3)}C${n(x + a * 0.3)} ${n(y - b * 0.62)} ${n(x - a * 0.3)} ${n(y - b * 0.4)} ${n(x - a * 0.92)} ${n(y - b * 0.12)}Z`;
    }
    paths.push({ d: shadow, fill: s.snowCast, opacity: 0.4 }, { d: body, fill: s.snowShade }, { d: cap, fill: s.snow });
  }
  paths.push(
    { d: `${edge(w, shoreTop)}V${H}H0Z`, fill: s.sand },
    { d: `${edge(w, (x) => shoreTop(x) + 20 + 3 * Math.sin(x / 90))}V${H}H0Z`, fill: s.sandWet },
    { d: `M0 318H${w}V${H}H0Z`, fill: s.water },
    { d: `${edge(w, (x) => 334 + 4 * Math.sin(x / 140 + 2))}V${H}H0Z`, fill: s.waterDeep },
  );
  return paths;
}

/** The moving edge of the sea: the wave's body and its foam, at a moment. */
export function wavePaths(s: Scene, w: number, phase: number, lap: number): VectorPath[] {
  const top = (x: number) => waterTop(x, phase, lap);
  const line = edge(w, top, 28);
  return [
    { d: `${line}V${GROUND_H}H0Z`, fill: s.water },
    { d: `${edge(w, (x) => 336 + 4 * Math.sin(x / 140 + 2 + phase * 0.5), 40)}V${GROUND_H}H0Z`, fill: s.waterDeep },
    { d: line, stroke: s.foam, strokeWidth: 3.5, cap: "round", opacity: s.night ? 0.55 : 0.95 },
    { d: edge(w, (x) => top(x) + 9 + 2 * Math.sin(x / 33 + phase), 28), stroke: s.foam, strokeWidth: 1.6, cap: "round", opacity: s.night ? 0.2 : 0.45 },
  ];
}

/** The evening's stars across the sky, as one drawing. */
export function starPaths(w: number, h: number): VectorPath[] {
  const rand = seeded(23);
  let small = "";
  let big = "";
  for (let i = 0; i < Math.round((w * h) / 16000); i++) {
    const x = rand() * w;
    const y = rand() * h;
    const r = 0.7 + rand() * 1.1;
    if (rand() < 0.14) big += `M${n(x)} ${n(y - 4)}Q${n(x + 0.6)} ${n(y - 0.6)} ${n(x + 4)} ${n(y)}Q${n(x + 0.6)} ${n(y + 0.6)} ${n(x)} ${n(y + 4)}Q${n(x - 0.6)} ${n(y + 0.6)} ${n(x - 4)} ${n(y)}Q${n(x - 0.6)} ${n(y - 0.6)} ${n(x)} ${n(y - 4)}Z`;
    else small += `M${n(x - r)} ${n(y)}a${n(r)} ${n(r)} 0 1 0 ${n(r * 2)} 0a${n(r)} ${n(r)} 0 1 0 ${n(-r * 2)} 0Z`;
  }
  return [
    { d: small, fill: "#FFFFFF", opacity: 0.7 },
    { d: big, fill: "#FFF3CF", opacity: 0.9 },
  ];
}

/** A ring spreading on the water. */
export const RIPPLE = { w: 120, h: 40 };
export const ripplePaths = (s: Scene): VectorPath[] => [
  { d: "M8 20a52 14 0 1 0 104 0a52 14 0 1 0-104 0Z", stroke: s.foam, strokeWidth: 2.4, opacity: 0.9 },
  { d: "M34 20a26 7 0 1 0 52 0a26 7 0 1 0-52 0Z", stroke: s.foam, strokeWidth: 1.8, opacity: 0.6 },
];
