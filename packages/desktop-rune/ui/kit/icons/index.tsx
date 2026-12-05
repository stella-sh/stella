import type { ReactNode } from "react";
import type { Loop } from "../../../host/rune-jsx/props";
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

export function Spinning({ spin, size, children }: { spin?: number; size: number; children: ReactNode }) {
  const loop = spin ? spinLoop(spin) : null;
  if (!loop) return <>{children}</>;
  return (
    <box w={size} h={size} shrink={false} loop={loop} inert>
      {children}
    </box>
  );
}

export function Icon({ icon, size = 16, color, strokeWidth, spin, id, title, opacity, hoverColor }: IconProps) {
  const data = strokeWidth === undefined ? heavier(icon) : withStroke(icon, strokeWidth);
  return (
    <Spinning spin={spin} size={size}>
      <icon id={id} svg={data.body} name={data.name} view={data.view} size={size} color={color ?? icon.color} hoverColor={hoverColor} title={title} opacity={opacity} />
    </Spinning>
  );
}
