import { memo } from "react";
import { radius } from "@/theme";
import type { MusicGenre } from "./genres";

// Tiny monochrome record sleeves. Draw at the device's resolution, using only
// the same paper and ink as the landscape above them.
const repeat = (n: number, path: (i: number) => string) => Array.from({ length: n }, (_, i) => path(i)).join("");
const ring = (r: number, x = 20, y = 20) => `M${x - r} ${y}a${r} ${r} 0 1 0 ${r * 2} 0a${r} ${r} 0 1 0 ${-r * 2} 0Z`;
const designs: Record<MusicGenre, { lines?: string; solid?: string; light?: boolean }> = {
  lofi: { lines: repeat(6, (i) => ring(10 + i * 2, 15, 23)), solid: ring(5, 15, 23) },
  ambient: { light: true, lines: repeat(10, (i) => `M-2 ${12 + i * 2.4}Q9 ${-3 + i * 3} 21 ${12 + i * 2.4}T44 ${9 + i * 2}`) },
  jazz: { solid: "M4 30L13 3L13 30Z M16 23L33 3L21 24Z" + ring(6, 30, 30) },
  electronic: { light: true, solid: repeat(5, (i) => repeat(5, (j) => ring(1 + (i + j) * 0.32, 6 + i * 7, 6 + j * 7))) },
  hiphop: { lines: repeat(6, (i) => `M${i * 4 - 10} 43V${i * 4 - 10}H46`), solid: "M14 14H32V32H14Z" },
  pop: { light: true, solid: repeat(12, (i) => ring(3.8, 20 + Math.round(Math.sin(i * Math.PI / 6) * 13), 20 + Math.round(Math.cos(i * Math.PI / 6) * 13))) + ring(6) },
  rock: { solid: "M-5 20L32 2L17 19L45 9L4 41L18 23L-5 29Z" },
  rnb: { light: true, lines: repeat(9, (i) => `M${3 + i * 2} 42C${-12 + i * 3} 10 ${46 - i} 25 ${15 + i * 2} -3`) },
  classical: { lines: repeat(8, (i) => `M${-3 + i * 2.6} 40V20a${21 - i * 2.4} ${18 - i * 1.9} 0 0 1 ${42 - i * 4.8} 0V40`) },
  synthwave: { solid: "M6 21A14 14 0 0 1 34 21Z", lines: repeat(5, (i) => `M${6 + i * 1.6} ${23 + i * 2.5}h${28 - i * 3.2}`) },
  acoustic: { light: true, lines: repeat(6, (i) => `M${5 + i * 3} 43L${19 + i * 3} -2`), solid: ring(10) },
  cinematic: { solid: ring(6, 12, 12) + "M-5 40L28 10L43 26V43Z" },
};

export const GenreCover = memo(function GenreCover({ genre, size, ink, paper, preview }: {
  genre: MusicGenre; size: number; ink: string; paper: string; preview: boolean;
}) {
  const { lines, solid, light } = designs[genre];
  const color = light ? ink : paper;
  return (
    <box shrink={false} w={size} h={size} radius={radius.sm} clip={radius.sm} fill={preview || !light ? ink : paper} center>
      <vector a11yHidden w={size} h={size} viewBox={[40, 40]} cache paths={preview ? [
        { d: "M14 10L29 20L14 30Z", fill: paper },
      ] : [
        ...(lines ? [{ d: lines, stroke: color, strokeWidth: 1.3 }] : []),
        ...(solid ? [{ d: solid, fill: color }] : []),
      ]} />
    </box>
  );
});