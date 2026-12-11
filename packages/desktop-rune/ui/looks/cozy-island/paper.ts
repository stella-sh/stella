import { derive, type Shadow, type Tokens } from "../../theme";
import { PAPER, type Paper } from "./palette";

const hard = (y: number, color: string, spread = 0): Shadow => ({ x: 0, y, blur: 0, spread, color });
const soft = (y: number, blur: number, color: string, spread = 0): Shadow => ({ x: 0, y, blur, spread, color });

/** How far a stitched card's paper runs past its seam. */
export const SEAM = 4;

/** The squash every pressable on the island takes: down at once, back up on a real spring. */
export const SQUASH = { down: { dur: 0.1, bounce: 0 }, up: { dur: 0.5, bounce: 0.62 } };
/** A card blooming open. */
export const BLOOM = { scale: 0.8, dur: 0.38, bounce: 0.46 };

function build(t: Tokens) {
  const p: Paper = t.dark ? PAPER.dark : PAPER.light;
  return {
    p,
    /** A cream piece with thickness: a darker edge under it and a soft tinted shadow. */
    lip: [hard(3, p.lip), soft(9, 16, p.shade, -5)],
    lipSmall: [hard(2, p.lip), soft(6, 10, p.shade, -4)],
    mintLip: [hard(3, p.mintLip), soft(9, 16, p.shade, -5)],
    tealLip: [hard(2, p.tealLip)],
    tagLip: [hard(2, p.tagLip)],
    tileLips: p.tileLips.map((color) => [hard(2, color)]),
    /** A card whose dashed border reads as a seam sewn a little way in from its edge. */
    stitched: [hard(0, p.cream, SEAM), hard(0, p.lip, SEAM + 1.5), hard(4, p.lip, SEAM + 1.5), soft(18, 30, p.shadeDeep, -2)],
    sheet: [hard(5, p.lip), soft(26, 56, p.shadeDeep, -8)],
  };
}

export type Kit = ReturnType<typeof build>;

/** The look's materials for one set of tokens, worked out once. */
export const kit = (t: Tokens): Kit => derive(t, "cozy-island:kit", build);
