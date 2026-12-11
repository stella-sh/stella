import { useEffect, useMemo, useSyncExternalStore } from "react";
import type { VectorPath } from "../../../host/rune-jsx/props";
import { useSize } from "./ink";
import { useNarrowFoot } from "./measures";
import type { Page } from "./page";
import { area, draw, hatch, nib, noise, rng, type Pt } from "./rough";

/** Room above the composer for the torn edge, and below it down past the foot of the window. */
const ABOVE = 13;
const BELOW = 44;
const SHADE = 7;

function torn(p: Page, w: number, h: number): VectorPath[] {
  const rand = rng(23);
  const edge: Pt[] = [];
  const fibre: Pt[] = [];
  for (let x = 0; x <= w; x += 4 + rand() * 5) {
    const y = 7 + noise(31, x * 0.03) * 2.8 + (rand() - 0.5) * 2.4;
    edge.push([x, y]);
    fibre.push([x, y - 1.6 - rand() * 2.2]);
  }
  edge.push([w, edge[edge.length - 1]![1]]);
  fibre.push([w, fibre[fibre.length - 1]![1]]);
  const paths: VectorPath[] = [
    { d: hatch(5, w + 1.5, 16, h - 16, "y", SHADE - 2, SHADE - 2), stroke: p.pencil, strokeWidth: 0.9, opacity: 0.55 },
    { d: area([...fibre, [w, h], [0, h]]), fill: p.torn },
    { d: area([...edge, [w, h], [0, h]]), fill: p.sheet },
    { d: `M${fibre.map(([x, y]) => `${x.toFixed(1)} ${y.toFixed(1)}`).join("L")}`, stroke: p.pencil, strokeWidth: 0.8, opacity: 0.6 },
  ];
  nib(draw([[0.8, fibre[0]![1] - 1], [1.4, h]], { seed: 61, weight: 1.3, wander: 0.8, boil: 0 }), p.ink, 1, paths);
  nib(draw([[w - 0.8, fibre[fibre.length - 1]![1] - 1], [w - 1.5, h]], { seed: 67, weight: 1.3, wander: 0.8, boil: 0 }), p.ink, 1, paths);
  return paths;
}

type Foot = { w: number; h: number };
let foot: Foot | null = null;
const watchers = new Set<() => void>();
const watch = (watcher: () => void) => {
  watchers.add(watcher);
  return () => {
    watchers.delete(watcher);
  };
};
function setFoot(next: Foot | null) {
  if (foot === next || (foot && next && foot.w === next.w && foot.h === next.h)) return;
  foot = next;
  for (const watcher of watchers) watcher();
}

/** Under the composer's own surface: it tells the strip how large the composer is, and rules the line to write on. */
export function WritingLine({ p }: { p: Page }) {
  const [size, setSize] = useSize();
  useEffect(() => {
    setFoot(size);
  }, [size]);
  useEffect(() => () => setFoot(null), []);
  const lined = size !== null && size.h <= 52;
  const paths = useMemo(() => {
    if (!size || !lined) return [];
    return nib(draw([[46, size.h - 9], [size.w - 88, size.h - 8.2]], { seed: 71, weight: 1.05, wander: 0.7, boil: 0 }), p.pencil);
  }, [p, size, lined]);
  return (
    <box absolute={{ left: 0, top: 0, right: 0, bottom: 0 }} inert noLook onSize={setSize}>
      {size && lined ? <vector absolute={{ left: 0, top: 0 }} w={size.w} h={size.h} viewBox={[size.w, size.h]} paths={paths} opacity={0.7} cache inert noLook enter="none" /> : null}
    </box>
  );
}

/**
 * The composer as a strip of lighter paper torn across its top and running off the foot of the
 * page, laid under the composer's own surface. In a narrow window it runs from the binding to the
 * far edge.
 */
export function Strip({ p }: { p: Page }) {
  const size = useSyncExternalStore(watch, () => foot);
  const narrow = useNarrowFoot();
  const lead = narrow ? 12 : 24;
  const w = size ? lead + size.w + (narrow ? 40 : 24) : 0;
  const h = size ? size.h + ABOVE + BELOW : 0;
  const paths = useMemo(() => (size ? torn(p, w, h) : []), [p, w, h, size]);
  if (!size) return null;
  return <vector absolute={{ left: -lead, top: -ABOVE }} w={w + SHADE} h={h} viewBox={[w + SHADE, h]} paths={paths} cache inert noLook enter="none" />;
}
