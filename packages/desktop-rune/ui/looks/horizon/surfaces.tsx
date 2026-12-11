import type { BoxProps } from "../../rune";
import { chromeGlass } from "../../shell/glass";
import type { Tokens } from "../../theme/tokens";
import type { LookDefinition, SurfaceStyler } from "../types";
import { tintSky } from "./clock";
import { clamp } from "./colour";
import { noteMessage } from "./rest";

/**
 * The standard surfaces as panes of the hour's air: thin glass lit from where the sun or moon
 * stands, with a glint along each pane's upper edge on that side.
 */

/** The light a pane's edge catches: its colour, how strong, and how far across (0..1) it falls. */
function light(t: Tokens) {
  const sky = tintSky();
  const sunUp = sky.alt > -5;
  const body = sunUp ? sky.sun : sky.moon;
  const at = clamp(0.5 + body.x * 0.46, 0.06, 0.94);
  if (sunUp) return { colour: t.dark ? sky.sun.halo : "#ffffff", strength: t.dark ? 0.34 + 0.4 * sky.tone.warmth : 0.95, at };
  return { colour: "#dbe5ff", strength: 0.14 + 0.3 * sky.moon.glow, at };
}

const alphaOf = (a: number) =>
  Math.round(clamp(a) * 255)
    .toString(16)
    .padStart(2, "0");

function glint(t: Tokens, radius: unknown) {
  const { colour, strength, at } = light(t);
  const inset = Math.min(typeof radius === "number" ? radius : 12, 20) * 0.7;
  const clear = `${colour}00`;
  return <box absolute={{ left: inset, right: inset, top: 0 }} h={1} inert gradient={{ angle: 90, stops: [[0, clear], [Math.max(0.01, at - 0.38), clear], [at, `${colour}${alphaOf(strength)}`], [Math.min(0.99, at + 0.38), clear], [1, clear]] }} />;
}

const lit: SurfaceStyler = (props, { t }) => ({ over: glint(t, props.radius) });

const pane = (t: Tokens): BoxProps => (t.material.solid ? { border: t.c.borderStrong } : { border: t.dark ? "#ffffff14" : "#ffffffb0", shadows: [{ x: 0, y: 8, blur: 18, spread: -12, color: t.dark ? "#00061a70" : "#1e3c6e33" }] });

export const surfaces: LookDefinition["surfaces"] = {
  "topbar.capsule": lit,
  "topbar.stella": lit,
  rail: lit,
  composer: lit,
  menu: lit,
  popover: lit,
  dialog: lit,
  toast: lit,
  chip: (props, { t }) => {
    const glass = chromeGlass(t).controls;
    return { props: glass.fx ? { fx: glass.fx, fill: undefined, border: undefined, hoverFill: t.dark ? "#ffffff12" : "#ffffff55", focusFill: t.dark ? "#ffffff12" : "#ffffff55", hoverBorder: undefined, shadows: glass.shadows } : { fill: glass.fill, border: glass.border }, over: glint(t, props.radius) };
  },
  "composer.control": (props, { t, variant }) => {
    if (variant !== "send") return null;
    return { props: { shadows: [{ x: 0, y: 0, blur: 16, spread: 0, color: `${t.c.primary.slice(0, 7)}${t.dark ? "66" : "55"}` }] } };
  },
  "bubble.assistant": (props, { t, about }) => {
    noteMessage(about?.at);
    return { props: { radius: 20, ...pane(t) }, over: glint(t, 20) };
  },
  "bubble.user": (_, { t, about }) => {
    noteMessage(about?.at);
    return { props: { radius: 20, ...pane(t), border: t.material.solid ? t.c.borderStrong : `${t.c.primary.slice(0, 7)}${t.dark ? "4d" : "00"}` } };
  },
  button: (props, { t, variant }) => (variant === "primary" ? { props: { shadows: [{ x: 0, y: 2, blur: 14, spread: -2, color: `${t.c.primary.slice(0, 7)}55` }] } } : null),
};
