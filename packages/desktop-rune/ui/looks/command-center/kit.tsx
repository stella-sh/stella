import { useEffect, useRef, type ReactNode, type Ref, type RefObject } from "react";
import { useI18n } from "@/shared/i18n";
import type { HostElement } from "../../../host/reconciler";
import type { BoxProps, TextProps, VectorPath } from "../../rune";
import { FRAME_MS, onFrame, usePhase, type FrameFn } from "./ops";
import { C, DISPLAY, KANJI, LABEL, MONO, stripes } from "./palette";

export type El = HostElement | null;
export const useEl = () => useRef<El>(null);

/** Registers `fn` as part of the display's frame for as long as the component is mounted. */
export function useFrame(fn: FrameFn) {
  const latest = useRef(fn);
  latest.current = fn;
  useEffect(() => onFrame((now) => latest.current(now)), []);
}

/** Whether the console's two faces can set `text`: they hold Latin through Extended-A and a few signs. */
export function latin(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code > 0x17f && !(code >= 0x2010 && code <= 0x2027) && code !== 0x25b6 && code !== 0x25c0 && code !== 0x25a0) return false;
  }
  return true;
}

/** Corner brackets on the box they are placed in: four right angles, `len` long. */
export function Ticks({ color = C.orange, len = 7, width = 1.5, out = 1 }: { color?: string; len?: number; width?: number; out?: number }) {
  const at = -out;
  return (
    <>
      <box inert absolute={{ left: at, top: at }} w={len} h={len} border={color} borderSides={[width, 0, 0, width]} />
      <box inert absolute={{ right: at, top: at }} w={len} h={len} border={color} borderSides={[width, width, 0, 0]} />
      <box inert absolute={{ right: at, bottom: at }} w={len} h={len} border={color} borderSides={[0, width, width, 0]} />
      <box inert absolute={{ left: at, bottom: at }} w={len} h={len} border={color} borderSides={[0, 0, width, width]} />
    </>
  );
}

type Lettering = { children: string; color?: string; size?: number; ref?: Ref<El> } & Omit<TextProps, "children">;

/** A condensed uppercase label. A script the condensed face does not hold is set in the app's own face, a little smaller and heavier. */
export function Tag({ children, color = C.orange, size = 11, ...rest }: Lettering) {
  return latin(children) ? (
    <text family={LABEL} size={size} lineHeight={Math.round(size * 1.15)} tracking={size * 0.1} color={color} nowrap {...rest}>
      {children}
    </text>
  ) : (
    <text size={Math.round(size * 0.92)} weight={650} lineHeight={Math.round(size * 1.15)} color={color} nowrap {...rest}>
      {children}
    </text>
  );
}

/** The display face, big and tight. A script it does not hold is set heavy in the app's own face at three quarters the size, on the same line box. */
export function Big({ children, color = C.orange, size = 32, ...rest }: Lettering) {
  return latin(children) ? (
    <text family={DISPLAY} size={size} lineHeight={Math.round(size * 1.06)} tracking={size * 0.05} color={color} nowrap {...rest}>
      {children}
    </text>
  ) : (
    <text size={Math.round(size * 0.74)} weight={800} lineHeight={Math.round(size * 1.06)} color={color} nowrap {...rest}>
      {children}
    </text>
  );
}

/** A monospace readout. */
export function Code({ children, color = C.orangeDim, size = 10, ...rest }: { children: ReactNode; color?: string; size?: number; ref?: Ref<El> } & TextProps) {
  return (
    <text family={MONO} size={size} lineHeight={Math.round(size * 1.3)} color={color} nowrap {...rest}>
      {children}
    </text>
  );
}

/** Figures in the display face, each in its own cell so the line holds still as they change. `figure` changes them. */
export function Figures({ cells, sample, start, size = 30, color = C.amber, ...rest }: { cells: RefObject<El[]>; sample: string; start?: string; size?: number; color?: string } & BoxProps) {
  return (
    <row align="center" shrink={false} inert dir="ltr" {...rest}>
      {[...sample].map((ch, i) => (
        <text
          key={i}
          ref={(el: El) => {
            cells.current[i] = el;
          }}
          w={Math.round(size * (ch >= "0" && ch <= "9" ? 0.5 : 0.27))}
          textAlign="center"
          family={DISPLAY}
          size={size}
          lineHeight={Math.round(size * 1.06)}
          color={color}
          nowrap
        >
          {start?.[i] ?? ch}
        </text>
      ))}
    </row>
  );
}

/** Sets `cells` to `text`, touching only the figures that differ from `was`. Returns `text`. */
export function figure(cells: RefObject<El[]>, was: string, text: string): string {
  for (let i = 0; i < text.length; i++) if (text[i] !== was[i]) cells.current[i]?.set({ children: text[i] });
  return text;
}

/**
 * A filled, ruled rectangle as a drawing. The engine eases a box's colours from one value to the
 * next; a drawing's cut, which is how this display changes.
 */
export const slab = (w: number, h: number, fill: string, border?: string): VectorPath[] =>
  border ? [{ d: `M0 0H${w}V${h}H0Z`, fill }, { d: `M.5 .5H${w - 0.5}V${h - 0.5}H.5Z`, stroke: border, strokeWidth: 1 }] : [{ d: `M0 0H${w}V${h}H0Z`, fill }];

/**
 * A plate's second voice: the word again in the console's second language, in a black mincho.
 * Where the app itself speaks Japanese the first voice is already that, and the second is English.
 */
export function Gloss({ jp, en, size = 12, color = C.orangeDim, tracking, ...rest }: { jp: string; en?: string; size?: number; color?: string; tracking?: number } & Omit<TextProps, "children" | "ref">) {
  const { locale } = useI18n();
  if (locale === "ja")
    return en ? (
      <Tag size={Math.round(size * 0.95)} color={color} inert {...rest}>
        {en}
      </Tag>
    ) : null;
  return (
    <text family={KANJI} size={size} lineHeight={Math.round(size * 1.2)} tracking={tracking ?? size * 0.1} color={color} nowrap shrink={false} inert {...rest}>
      {jp}
    </text>
  );
}

/**
 * An instrument's plate, as the display lays them over its field: solid black, a heavy rule, a
 * moat and a second, muted rule inside it.
 */
export function Plate({ tone, inside, children, inner, ...rest }: { tone?: string; inside?: string; children?: ReactNode; inner?: BoxProps } & BoxProps) {
  const alert = usePhase() === "alert";
  return (
    <box shrink={false} fill={C.black} border={tone ?? (alert ? C.red : C.orange)} borderWidth={2} pad={2} {...rest}>
      <col w="full" grow={1} minH={0} border={inside ?? (alert ? "#5C050C" : C.rule)} borderWidth={1} {...inner}>
        {children}
      </col>
    </box>
  );
}

/** The console's accents as its condition has them: amber and gold, or all crimson in an alert. */
export function useAccent(): { hot: string; gold: string; dim: string; rule: string } {
  const alert = usePhase() === "alert";
  return alert ? { hot: C.red, gold: C.red, dim: "#8F2A32", rule: "#5C050C" } : { hot: C.orange, gold: C.amber, dim: C.orangeDim, rule: C.rule };
}

/** What a plate's rules and moat take from its width. */
export const PLATE_TRIM = 10;

/** A solid tag: a name in black on a filled ground. */
export function Solid({ children, tone = C.orange, size = 12, h, px = 6, ...rest }: { children: string; tone?: string; size?: number; h?: number; px?: number } & BoxProps) {
  return (
    <row h={h ?? Math.round(size * 1.4)} px={px} align="center" shrink={false} fill={tone} inert {...rest}>
      <Tag size={size} color={C.black}>
        {children}
      </Tag>
    </row>
  );
}

/** Diagonal hazard stripes as a block, cut cleanly. */
export function Hazard({ w, h, pitch = 12, tone = C.orange, ...rest }: { w: number; h: number; pitch?: number; tone?: string } & BoxProps) {
  return (
    <box w={w} h={h} shrink={false} fill={C.black} border={tone} borderWidth={2} clip={0} inert {...rest}>
      <vector absolute={{ left: 0, top: 0 }} w={w} h={h} viewBox={[w, h]} paths={[{ d: stripes(w, h, pitch), fill: tone }]} cache />
    </box>
  );
}

/** Frames since `at`, or -1 once `frames` have passed. */
export const since = (now: number, at: number, frames: number) => {
  const f = Math.floor((now - at) / FRAME_MS);
  return f >= 0 && f < frames ? f : -1;
};
