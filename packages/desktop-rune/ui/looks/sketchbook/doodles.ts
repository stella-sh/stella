import { ring, rng, trace, type Pt } from "./rough";

/**
 * The doodles the margins draw. Each is a list of pen marks in a 100 x 100 box, in the order a
 * hand would make them: `p` is where the pen goes, `c` which pen (0 ink, 1 a crayon, 2 a stain),
 * `w` its weight, `o` its opacity and `wait` a pause before it, in milliseconds.
 */
export type Mark = { p: readonly Pt[]; c?: 0 | 1 | 2; w?: number; o?: number; wait?: number };
export type Doodle = (seed: number) => Mark[];

const ink = (d: string): Mark[] => trace(d).map((p) => ({ p }));
const crayon = (d: string, w = 1.6): Mark[] => trace(d).map((p) => ({ p, c: 1, w }));
const fixed =
  (d: string, colour = ""): Doodle =>
  () => [...ink(d), ...(colour ? crayon(colour) : [])];

const polar = (cx: number, cy: number, r: number, a: number): Pt => [cx + Math.cos(a) * r, cy + Math.sin(a) * r];

const spiral: Doodle = (seed) => {
  const turns = 3 + (seed % 2);
  const p: Pt[] = [];
  for (let i = 0; i <= turns * 28; i++) {
    const a = (i / 28) * Math.PI * 2;
    p.push(polar(50, 50, 3 + (i / (turns * 28)) * 40, a + seed));
  }
  return [{ p }];
};

const sun: Doodle = (seed) => {
  const marks: Mark[] = [{ p: ring(50, 50, 17, 17, 1.08, -2 + (seed % 5)) }];
  const rays = 9 + (seed % 3);
  for (let i = 0; i < rays; i++) {
    const a = (i / rays) * Math.PI * 2 + 0.2;
    marks.push({ p: [polar(50, 50, 25, a), polar(50, 50, i % 2 ? 36 : 43, a)], c: 1, w: 1.7 });
  }
  marks.push(...ink("M43 46L43 50M57 46L57 50M42 56Q50 63 58 56"));
  return marks;
};

const flower: Doodle = (seed) => {
  const marks: Mark[] = [];
  const petals = 5 + (seed % 3);
  for (let i = 0; i < petals; i++) {
    const a = (i / petals) * Math.PI * 2 - 1.2;
    const tip = polar(50, 36, 23, a);
    const l = polar(50, 36, 15, a - 0.55);
    const r = polar(50, 36, 15, a + 0.55);
    marks.push(...crayon(`M50 36Q${l[0]} ${l[1]} ${tip[0]} ${tip[1]}Q${r[0]} ${r[1]} 50 36`, 1.5));
  }
  marks.push({ p: ring(50, 36, 5, 5, 1.6, 0, 0.3) }, ...ink("M50 44Q46 68 52 94M51 70Q66 62 72 50Q58 54 51 70M50 78Q36 74 30 62Q44 62 50 78"));
  return marks;
};

const snail: Doodle = (seed) => {
  const shell: Pt[] = [];
  for (let i = 0; i <= 62; i++) shell.push(polar(42, 54, 2 + (i / 62) * 23, (i / 26) * Math.PI * 2 + 2.6 + (seed % 3) * 0.2));
  return [...ink("M8 80L74 80Q90 80 90 64Q90 54 80 54Q72 54 70 64Q68 74 60 78M82 54L78 40M88 56L93 43"), { p: shell, c: 1, w: 1.6 }, ...ink("M84 62L85 62")];
};

const planet: Doodle = (seed) => {
  const tilt = -0.42 + (seed % 3) * 0.12;
  const hoop: Pt[] = [];
  for (let i = 0; i <= 44; i++) {
    const a = (i / 40) * Math.PI * 2 + 0.6;
    const x = Math.cos(a) * 44;
    const y = Math.sin(a) * 10;
    hoop.push([50 + x * Math.cos(tilt) - y * Math.sin(tilt), 52 + x * Math.sin(tilt) + y * Math.cos(tilt)]);
  }
  return [{ p: ring(50, 52, 22, 22) }, { p: hoop, c: 1, w: 1.6 }, ...ink("M38 46Q46 42 54 44M40 58Q50 62 62 56M14 20L14 28M10 24L18 24M84 78L84 84M81 81L87 81")];
};

const stain: Doodle = (seed) => {
  const rand = rng(seed);
  const marks: Mark[] = [
    { p: ring(50, 50, 34, 33, 1.02, rand() * 6, 0.02), c: 2, w: 5.5, o: 0.16 },
    { p: ring(50.5, 50, 36, 35, 0.74, rand() * 6, 0.03), c: 2, w: 2.2, o: 0.26 },
    { p: ring(50, 50, 31, 30.5, 0.4, rand() * 6, 0), c: 2, w: 1.6, o: 0.14 },
  ];
  for (let i = 0; i < 4; i++) {
    const at = polar(50, 50, 42 + rand() * 9, rand() * 6.3);
    marks.push({ p: ring(at[0], at[1], 1.2 + rand(), 1.2 + rand(), 1, 0, 0), c: 2, w: 2, o: 0.22 });
  }
  return marks;
};

const LINES: readonly (readonly [number, number, number])[] = [
  [0, 1, 2], [3, 4, 5], [6, 7, 8], [0, 3, 6], [1, 4, 7], [2, 5, 8], [0, 4, 8], [2, 4, 6],
];

/** Noughts and crosses that plays itself: the grid, then a game move by move, then a line through the winner. */
const game: Doodle = (seed) => {
  const rand = rng(seed);
  const marks: Mark[] = ink("M37 12L36 88M63 11L64 89M11 37L89 36M12 63L88 64");
  const cells: (0 | 1 | 2)[] = [0, 0, 0, 0, 0, 0, 0, 0, 0];
  const centre = (i: number): Pt => [24 + (i % 3) * 26, 24 + Math.floor(i / 3) * 26];
  const wins = (who: 1 | 2) => LINES.find((l) => l.every((i) => cells[i] === who));
  const finishing = (who: 1 | 2) => {
    for (const l of LINES) {
      const mine = l.filter((i) => cells[i] === who).length;
      const open = l.find((i) => cells[i] === 0);
      if (mine === 2 && open !== undefined) return open;
    }
    return undefined;
  };
  let who: 1 | 2 = 1;
  for (let turn = 0; turn < 9; turn++) {
    const free = cells.flatMap((c, i) => (c === 0 ? [i] : []));
    const at = finishing(who) ?? (rand() < 0.7 ? finishing(who === 1 ? 2 : 1) : undefined) ?? free[Math.floor(rand() * free.length)]!;
    cells[at] = who;
    const [x, y] = centre(at);
    if (who === 1) marks.push({ p: [[x - 8, y - 8], [x + 8, y + 8]], wait: 380 }, { p: [[x + 8, y - 8], [x - 8, y + 8]] });
    else marks.push({ p: ring(x, y, 8.5, 8.5), c: 1, w: 1.6, wait: 380 });
    const line = wins(who);
    if (line) {
      const a = centre(line[0]);
      const b = centre(line[2]);
      const k = 0.28;
      marks.push({ p: [[a[0] - (b[0] - a[0]) * k, a[1] - (b[1] - a[1]) * k], [b[0] + (b[0] - a[0]) * k, b[1] + (b[1] - a[1]) * k]], c: 1, w: 2.4, wait: 320 });
      break;
    }
    who = who === 1 ? 2 : 1;
  }
  return marks;
};

const DRAWN: readonly Doodle[] = [
  fixed("M50 8L76 88L8 38L92 38L24 88L50 8"),
  fixed("O50 50 36 36M36 40L36 47M62 40L62 47M32 60Q50 78 68 60"),
  fixed("M12 80C22 34 52 26 84 38M84 38L68 30M84 38L74 54"),
  fixed("M8 50L92 14L62 88L46 58L8 50M46 58L92 14", "M30 68L24 76M20 82L14 90M40 76L36 84"),
  fixed("M22 42L26 12L44 28Q50 26 56 28L74 12L78 42Q84 72 50 82Q16 72 22 42M36 46Q38 41 41 46M59 46Q62 41 64 46M48 56L52 56L50 59L48 56M50 59Q46 66 42 62M50 59Q54 66 58 62M33 58L13 54M33 63L13 67M67 58L87 54M67 63L87 67"),
  fixed("M24 36L60 36L60 76L24 76L24 36M24 36L42 18L78 18L60 36M78 18L78 58L60 76"),
  fixed("", "M50 86C8 58 12 22 34 22C45 22 50 30 50 37C50 30 55 22 66 22C88 22 92 58 50 86"),
  fixed("M58 8L26 54L48 54L38 92L76 42L54 42L58 8"),
  fixed("M24 62Q8 62 10 50Q12 38 26 40Q28 22 46 24Q60 16 68 32Q86 28 88 46Q92 62 76 62L24 62", "M32 72L28 82M48 72L44 82M64 72L60 82"),
  fixed("M62 14C36 18 26 50 44 72C56 86 78 84 86 70C66 76 46 62 50 40C52 28 56 20 62 14", "M20 22L20 32M15 27L25 27M32 56L32 62M29 59L35 59"),
  fixed("M14 54Q16 16 50 16Q84 16 86 54Q50 62 14 54M38 59Q34 82 40 88L60 88Q66 82 62 59", "O34 38 5 5O56 30 6 6O68 46 4 4"),
  fixed("M50 8C68 24 70 52 62 70L38 70C30 52 32 24 50 8M38 56L24 76L39 70M62 56L76 76L61 70O50 36 7 7", "M44 73Q50 96 56 73M48 74Q50 84 52 74"),
  fixed("M12 50Q40 20 70 50Q40 80 12 50M70 50L90 34L85 50L90 66L70 50M27 45L28 46M40 34Q46 50 40 66", "O82 22 3 3O90 12 2 2"),
  fixed("M10 44Q24 28 36 46Q48 28 62 42M52 70Q62 58 70 72Q80 58 90 68"),
  fixed("M8 50Q50 12 92 50Q50 88 8 50O50 50 14 14M50 46L50 54M30 24L26 16M50 18L50 10M70 24L74 16"),
  fixed("M32 76L32 26L72 18L72 68", "O24 78 8 6O64 70 8 6"),
  fixed("M14 76L10 34L32 54L50 22L68 54L90 34L86 76L14 76M16 68L84 68", "O32 34 2 2O50 16 3 3O68 34 2 2"),
  fixed("M30 62L70 62L64 90L36 90L30 62M26 62L74 62", "M50 62Q48 46 50 32M50 46Q30 42 26 24Q46 24 50 46M50 38Q70 32 76 14Q56 16 50 38"),
  fixed("M42 88L42 30Q42 16 50 16Q58 16 58 30L58 88M42 60L32 60Q24 60 24 50L24 40M58 52L68 52Q76 52 76 42L76 34M30 88L72 88M50 26L50 30M47 44L50 46M52 62L55 64M48 76L50 78"),
  fixed("M26 88L26 44Q26 14 50 14Q74 14 74 44L74 88L66 78L58 88L50 78L42 88L34 78L26 88M40 42L40 50M58 42L58 50M44 60Q50 66 56 60"),
  fixed("M36 58C22 46 24 18 50 18C76 18 78 46 64 58L62 70L38 70L36 58M40 76L60 76M43 82L57 82M44 58L46 44L50 50L54 44L56 58", "M50 4L50 10M18 20L24 25M82 20L76 25M8 44L16 44M92 44L84 44"),
  fixed("M18 82L26 62L70 18L82 30L38 74L18 82M26 62L38 74M62 26L74 38M18 82L24 76", "M8 92Q30 84 48 92"),
  fixed("M50 8L78 40L50 82L22 40L50 8M22 40L78 40M50 8L50 82", "M50 82Q38 86 46 92Q54 96 44 100M46 92L40 90M44 100L50 102"),
  fixed("M16 52L50 20L84 52M26 46L26 86L74 86L74 46M44 86L44 64L56 64L56 86M62 28L62 16L70 16L70 36", "M66 10Q72 4 66 0"),
  fixed("M10 52Q50 4 90 52Q80 44 70 52Q60 44 50 52Q40 44 30 52Q20 44 10 52M50 52L50 82Q50 92 40 90"),
  fixed("O50 36 22 27M48 64L52 64L50 60M50 64Q42 76 52 82Q60 88 48 98", "M40 26Q44 18 52 18"),
  fixed("M22 40L26 82Q28 88 34 88L60 88Q66 88 68 82L72 40L22 40M72 50Q88 48 86 62Q84 74 70 72", "M36 30Q30 22 38 14M52 30Q46 22 54 14"),
  fixed("M22 38L38 20L62 20L78 38L50 86L22 38M22 38L78 38M38 20L44 38L50 86M62 20L56 38L50 86"),
  fixed("M14 60L86 60L72 82L28 82L14 60M50 60L50 14L78 50L50 50M50 22L28 50L50 50", "M6 92Q16 86 26 92Q36 98 46 92Q56 86 66 92Q76 98 86 92"),
  fixed("M50 34L50 62M50 62L36 86M50 62L64 86M50 44L30 34M50 44L72 28O50 22 11 11M46 20L46 22M54 20L54 22M46 26Q50 29 54 26", "M78 22L84 14M80 28L90 26"),
  fixed("O38 40 26 26M56 60L88 92M84 84L92 92", "M26 34Q30 24 40 24"),
  fixed("M10 26L90 26L90 78L10 78L10 26M10 26L50 56L90 26M10 78L38 50M90 78L62 50"),
  fixed("M50 90L50 54M50 54Q20 60 18 34Q14 12 38 16Q50 2 64 14Q88 10 84 36Q82 60 50 54M50 72L62 62M50 80L40 70"),
  spiral,
  sun,
  flower,
  snail,
  planet,
];

/** Everything a tap may draw: mostly drawings, now and then a ring left by a cup or a game against itself. */
export function pickDoodle(seed: number): Doodle {
  const roll = seed % 23;
  if (roll === 0) return stain;
  if (roll === 1 || roll === 2) return game;
  return DRAWN[(seed >> 3) % DRAWN.length]!;
}

export const ALL_DOODLES: readonly Doodle[] = [...DRAWN, stain, game];
