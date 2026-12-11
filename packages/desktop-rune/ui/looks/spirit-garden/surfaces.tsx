import type { BoxProps, FxLayer } from "../../rune";
import { alpha, mix } from "../../theme/color";
import type { Shadow, Tokens } from "../../theme/tokens";
import type { SurfaceSlot, SurfaceStyler } from "../types";
import { INK_DAY, INK_NIGHT, type Inks } from "./palette";
import { Sheet, Sprig } from "./paper";

export const inks = (t: Tokens): Inks => (t.dark ? INK_NIGHT : INK_DAY);

const seedOf = (text: string | undefined, salt = 0) => {
  let h = 2166136261 + salt;
  for (let i = 0; i < (text?.length ?? 0); i++) h = Math.imul(h ^ text!.charCodeAt(i), 16777619);
  return (h >>> 0) % 9973;
};

const channels = (hex: string) => [1, 3, 5].map((at) => parseInt(hex.slice(at, at + 2), 16));
const shaded = (tone: string, by: string) => {
  const [a, b] = [channels(tone), channels(by)];
  return `#${a.map((v, i) => Math.round((v * b[i]!) / 255).toString(16).padStart(2, "0")).join("")}`;
};

/** Paper tooth: the sheet's tone stippled with a shade of itself, held still. Drawn as a plain layer: a blend mode would cost a copy of the window per sheet, every frame. */
export const tooth = (ink: Inks, dark: boolean, seed = 1, tone = ink.paper): FxLayer => {
  const shade = shaded(tone, ink.tooth);
  return { fill: "grainGradient", kind: "linear", colors: [tone, shade, tone, shade, tone, shade], angle: 0.5 + (seed % 5) * 0.2, amount: 1, size: 1, fps: 0, opacity: dark ? 0.34 : 0.4, seed };
};

/** A shadow as paper casts it on a painted wall: wide, soft and warm. */
export const cast = (ink: Inks, dark: boolean, lift: 1 | 2 | 3): Shadow[] => {
  const strength = dark ? 1.9 : 1;
  return [
    { x: 0, y: 1, blur: 2, spread: 0, color: `rgba(${ink.shade},${0.1 * strength})` },
    { x: 0, y: lift * 3, blur: lift * 9, spread: 0, color: `rgba(${ink.shade},${(0.07 + lift * 0.025) * strength})` },
  ];
};

const bare = { fx: undefined, border: undefined, borderWidth: undefined, gradient: undefined } satisfies BoxProps;

const card = (radius: number, lift: 1 | 2 | 3, rough: number): SurfaceStyler => (props, { t }) => {
  const ink = inks(t);
  const seed = seedOf(typeof props.id === "string" ? props.id : undefined, radius);
  return {
    props: { ...bare, fill: ink.paper, radius, shadows: cast(ink, t.dark, lift), fx: tooth(ink, t.dark, seed) },
    under: <Sheet tone={ink.paper} radius={radius} seed={seed} rough={rough} line={ink.line} />,
  };
};

const charm: SurfaceStyler = (props, { t }) => {
  const ink = inks(t);
  const radius = typeof props.radius === "number" ? props.radius : 14;
  const seed = seedOf(typeof props.id === "string" ? props.id : undefined, 3);
  return {
    props: { ...bare, fill: ink.paper, radius, shadows: cast(ink, t.dark, 2), fx: tooth(ink, t.dark, seed) },
    under: <Sheet tone={ink.paper} radius={radius} seed={seed} rough={1.1} pooled={ink.line} />,
  };
};

export const surfaces: Partial<Record<SurfaceSlot, SurfaceStyler>> = {
  "topbar.capsule": charm,
  "topbar.stella": () => ({ props: { ...bare, fill: undefined, shadows: undefined } }),
  rail: (props, { t }) => {
    const ink = inks(t);
    return { props: { ...bare, fill: ink.paper, radius: 15, shadows: cast(ink, t.dark, 2), fx: tooth(ink, t.dark, 6) }, under: <Sheet tone={ink.paper} radius={15} seed={17} rough={1.2} pooled={ink.line} /> };
  },
  composer: (props, { t }) => {
    const ink = inks(t);
    const radius = Math.min(typeof props.radius === "number" ? props.radius : 18, 18);
    return {
      props: { ...bare, fill: ink.paperWarm, radius, shadows: cast(ink, t.dark, 3), fx: tooth(ink, t.dark, 2, ink.paperWarm) },
      under: <Sheet tone={ink.paperWarm} radius={radius} seed={23} rough={1.5} pooled={ink.line} underline={ink.stroke} />,
    };
  },
  "composer.control": (props, { t, variant }) => {
    const ink = inks(t);
    const send = variant === "send";
    const radius = typeof props.radius === "number" ? props.radius : 99;
    if (send) return { props: { fx: undefined }, under: <Sheet tone={typeof props.fill === "string" ? props.fill : ink.moss} radius={radius} seed={5} rough={1} /> };
    if (variant === "tool") return null;
    if (variant === "scroll") return { props: { ...bare, fill: ink.sage, shadows: cast(ink, t.dark, 2), fx: tooth(ink, t.dark, 3, ink.sage) }, under: <Sheet tone={ink.sage} pooled={ink.sagePooled} radius={radius} seed={23} rough={1} /> };
    return { props: { ...bare, fill: ink.paper, shadows: cast(ink, t.dark, 1), fx: tooth(ink, t.dark, 3) }, under: <Sheet tone={ink.paper} radius={radius} seed={seedOf(variant, 9)} rough={1} pooled={ink.line} /> };
  },
  chip: (props, { t }) => {
    const ink = inks(t);
    const seed = seedOf(typeof props.id === "string" ? props.id : undefined, 11);
    return {
      props: { ...bare, fill: ink.paper, hoverFill: ink.paperWarm, radius: 9, pl: 25, pr: 14, px: undefined, shadows: cast(ink, t.dark, 1), fx: tooth(ink, t.dark, seed) } as BoxProps,
      under: <Sheet tone={ink.paper} radius={9} seed={seed} rough={1.2} hole={t.dark ? "#101c20" : "#cfdcc6"} line={ink.line} />,
    };
  },
  "bubble.user": (props, { t, about }) => {
    const ink = inks(t);
    const seed = seedOf(about?.id, 2);
    return {
      props: { ...bare, fill: ink.sage, radius: 16, shadows: cast(ink, t.dark, 1), fx: tooth(ink, t.dark, seed, ink.sage) },
      under: <Sheet tone={ink.sage} radius={16} seed={seed} rough={1.7} pooled={ink.sagePooled} />,
    };
  },
  "bubble.assistant": (props, { t, about }) => {
    const ink = inks(t);
    const seed = seedOf(about?.id, 1);
    return {
      props: { ...bare, fill: ink.paper, radius: 16, shadows: cast(ink, t.dark, 1), fx: tooth(ink, t.dark, seed) },
      under: <Sheet tone={ink.paper} radius={16} seed={seed} rough={1.8} wash={ink.wash} />,
      over: <Sprig seed={seed} ink={ink.sprig[seed % ink.sprig.length]!} />,
    };
  },
  menu: card(14, 3, 1.5),
  popover: card(16, 3, 1.6),
  dialog: (props, { t, variant }) => {
    const ink = inks(t);
    const band = variant === "page" ? undefined : { tone: ink.band, tall: 54 };
    return {
      props: { ...bare, fill: ink.paper, radius: 18, shadows: cast(ink, t.dark, 3), fx: tooth(ink, t.dark, 8), enter: { opacity: 0, y: 14, scale: 0.985, dur: 0.6, bounce: 0 } },
      under: <Sheet tone={ink.paper} radius={18} seed={29} rough={0} band={band} line={ink.line} />,
    };
  },
  toast: (props, { t, variant }) => {
    const ink = inks(t);
    const mark = variant === "success" ? ink.moss : variant === "error" ? t.c.destructive : undefined;
    return {
      props: { ...bare, fill: ink.paper, radius: 12, shadows: cast(ink, t.dark, 2), fx: tooth(ink, t.dark, 12), enter: { opacity: 0, x: 28, y: -34, dur: 0.95, bounce: 0 }, exit: { opacity: 0, y: 16, dur: 0.6, bounce: 0 } },
      under: <Sheet tone={ink.paper} radius={12} seed={31} rough={0} line={mark ? mix(mark, 60, ink.paper) : ink.line} wash={mark ? alpha(mark, t.dark ? 0.22 : 0.16) : undefined} />,
    };
  },
  button: (props, { t, variant }) => {
    const ink = inks(t);
    const radius = Math.min(typeof props.radius === "number" ? props.radius : 10, 12);
    const seed = seedOf(typeof props.id === "string" ? props.id : variant, 13);
    if (variant === "primary" && typeof props.fill === "string") return { props: { radius, border: undefined, borderWidth: undefined }, under: <Sheet tone={props.fill} radius={radius} seed={seed} rough={1.1} pooled={ink.mossPooled} /> };
    if (variant === "secondary" || variant === "outline") return { props: { ...bare, radius, fill: ink.paper, fx: tooth(ink, t.dark, seed) }, under: <Sheet tone={ink.paper} radius={radius} seed={seed} rough={1.1} pooled={ink.line} /> };
    return { props: { radius } };
  },
};
