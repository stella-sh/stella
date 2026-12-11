import type { ReactNode } from "react";
import type { BoxProps, Loop } from "../../../host/rune-jsx/props";
import { STATUS_STEP_MS, steppedLoop } from "../stella-mark/tracks";
import type { IconData } from "./catalog.gen";

export * as Icons from "./catalog.gen";
export type { IconData } from "./catalog.gen";

const strokeCache = new Map<string, IconData>();

export function withStroke(icon: IconData, width: number): IconData {
  const key = `${icon.name}@${width}`;
  let hit = strokeCache.get(key);
  if (!hit) {
    hit = { ...icon, name: key, body: icon.body.replace(/^(<g[^>]*?)stroke-width="[^"]*"/, `$1stroke-width="${width}"`) };
    strokeCache.set(key, hit);
  }
  return hit;
}

const ROOT_STROKE = /^<g[^>]*?stroke-width="([^"]*)"/;
const heavierCache = new Map<string, IconData>();

export const DEFAULT_STROKE_SCALE = 1.1;
function heavier(icon: IconData): IconData {
  let hit = heavierCache.get(icon.name);
  if (!hit) {
    const w = Number(ROOT_STROKE.exec(icon.body)?.[1]);
    hit = Number.isFinite(w) && w > 0 ? withStroke(icon, Math.round(w * DEFAULT_STROKE_SCALE * 100) / 100) : icon;
    heavierCache.set(icon.name, hit);
  }
  return hit;
}

export type IconProps = {
  icon: IconData;
  size?: number;
  color?: string;
  strokeWidth?: number;
  spin?: number;
  id?: string;
  title?: string;
  opacity?: number;
  hoverColor?: string;
  absolute?: BoxProps["absolute"];
  stage?: BoxProps["stage"];
  motion?: BoxProps["motion"];
};

const spinCache = new Map<number, Loop | null>();

export function spinLoop(period: number): Loop | null {
  const key = period;
  if (spinCache.has(key)) return spinCache.get(key) ?? null;
  const steps = Math.max(4, Math.round((period * 1000) / STATUS_STEP_MS));
  const turn = Array.from({ length: steps }, (_, i) => ({ rotate: (i / steps) * Math.PI * 2 }));
  const loop = steppedLoop(turn, STATUS_STEP_MS, { repeat: true, origin: [0.5, 0.5] });
  spinCache.set(key, loop);
  return loop;
}

type IconPlacement = Pick<IconProps, "absolute" | "stage" | "motion">;

/**
 * `children` (an icon `size` points square) turning once every `spin` seconds; as is without `spin`.
 * `place` (where it sits and how it moves) goes on the turning box, since the icon inside it no longer sits on its own.
 */
export function Spinning({ spin, size, place, children }: { spin?: number; size: number; place?: IconPlacement; children: ReactNode }) {
  const loop = spin ? spinLoop(spin) : null;
  if (!loop) return <>{children}</>;
  return (
    <box w={size} h={size} shrink={false} loop={loop} inert absolute={place?.absolute} stage={place?.stage} motion={place?.motion}>
      {children}
    </box>
  );
}


export function Icon({ icon, size = 16, color, strokeWidth, spin, id, title, opacity, hoverColor, absolute, stage, motion }: IconProps) {
  const data = strokeWidth === undefined ? heavier(icon) : withStroke(icon, strokeWidth);
  const spins = Boolean(spin && spinLoop(spin));
  const placed = absolute !== undefined || stage !== undefined || motion !== undefined;
  return (
    <Spinning spin={spin} size={size} place={spins && placed ? { absolute, stage, motion } : undefined}>
      <icon id={id} svg={data.body} name={data.name} view={data.view} size={size} color={color ?? icon.color} hoverColor={hoverColor} title={title} opacity={opacity} {...(!spins && placed ? { absolute, stage, motion } : {})} />
    </Spinning>
  );
}
