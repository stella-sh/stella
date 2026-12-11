import { useMemo } from "react";
import { area, rng, type Pt } from "./rough";

const W = 46;
const H = 15;
const BOX = 56;

/** A strip of masking tape with torn ends, as points turned by `angle` about the box's centre. */
function strip(seed: number, angle: number): string {
  const rand = rng(seed);
  const pts: Pt[] = [];
  const teeth = 4;
  for (let i = 0; i <= teeth; i++) pts.push([(i % 2) * 2.2 + rand(), (H * i) / teeth]);
  for (let i = teeth; i >= 0; i--) pts.push([W - (i % 2) * 2.2 - rand(), (H * i) / teeth]);
  const cos = Math.cos(angle);
  const sin = Math.sin(angle);
  return area(
    pts.map(([x, y]) => {
      const dx = x - W / 2;
      const dy = y - H / 2;
      return [BOX / 2 + dx * cos - dy * sin, BOX / 2 + dx * sin + dy * cos] as const;
    }),
  );
}

/** Tape holding a note to the page, over its top edge. */
export function Tape({ color, side }: { color: string; side: "start" | "end" | "both" }) {
  const paths = useMemo(() => [{ d: strip(7, -0.09), fill: color, opacity: 0.82 }], [color]);
  const cross = useMemo(() => [{ d: strip(11, 0.11), fill: color, opacity: 0.82 }], [color]);
  const top = -BOX / 2 - 1;
  return (
    <>
      {side !== "end" ? <vector absolute={{ left: side === "both" ? -18 : 18, top: side === "both" ? top + 6 : top }} w={BOX} h={BOX} viewBox={[BOX, BOX]} paths={side === "both" ? [{ d: strip(7, -0.72), fill: color, opacity: 0.82 }] : paths} cache inert noLook rotate={0} /> : null}
      {side !== "start" ? <vector absolute={{ right: side === "both" ? -18 : 18, top: side === "both" ? top + 6 : top }} w={BOX} h={BOX} viewBox={[BOX, BOX]} paths={side === "both" ? [{ d: strip(11, 0.72), fill: color, opacity: 0.82 }] : cross} cache inert noLook /> : null}
    </>
  );
}
