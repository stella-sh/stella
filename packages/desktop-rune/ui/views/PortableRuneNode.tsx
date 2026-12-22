import { useEffect, useMemo, useRef, type ReactNode } from "react";
import { viewHrefTarget } from "@stella/views/links";
import { pictureSvg, type Places } from "@stella/views/picture";
import type { ViewNode } from "@stella/views/protocol";
import type { ViewBodyText } from "./ViewRenderer";
import { focusRingFor, type IconData } from "../kit";
import { alpha, assistantBubbleSurface, font, fontSize, type Tokens } from "../theme";
import { runeBox, runeColor, runeSpans, runeText, runeVector } from "./rune-node-props";

type Props = {
  node: ViewNode;
  openLink: (href: string) => void;
  driveLinks: boolean;
  t: Tokens;
  id: string;
  still: boolean;
  bodyText?: ViewBodyText;
  dispatch: (handler: number, event: unknown) => void;
  icon?: IconData | null;
  children: ReactNode;
};

const fraction = (at: number, max: number) => max > 0 && Number.isFinite(at) ? Math.min(1, Math.max(0, at / max)) : 0;

/** Whether this engine says when a picture is painted (it paints them off its UI thread) and keeps the painting for the next one like it. */
export const PICTURES_TELL_DRAWN = typeof process !== "undefined" && (process.env?.STELLA_RUNE_ENGINE_FEATURES ?? "").split(/[\s,]+/u).includes("vector-drawn");

/** The pictures in a drawn tree, as the props `RunePicture` paints. */
export const picturesIn = (node: ViewNode): Record<string, unknown>[] =>
  node.p?.runeTag === "picture" ? [node.p] : (node.c ?? []).flatMap((child) => (child && typeof child === "object" ? picturesIn(child) : []));

/** A picture written as SVG in a reply, painted by the app's own SVG renderer. */
export function RunePicture({ p, t, onDrawn }: { p: Record<string, unknown>; t: Tokens; onDrawn?: () => void }) {
  const places = useRef<Places>(new Map());
  const color = (name: string) => runeColor(name, t)!;
  const svg = useMemo(
    () => pictureSvg(p, { dark: t.dark, ink: color("text"), soft: color("text-secondary"), line: color("separator"), ground: assistantBubbleSurface(t), font: font.sans }, places.current),
    [p, t],
  );
  // One with nothing to paint is as done as it gets.
  useEffect(() => {
    if (!svg) onDrawn?.();
  }, [svg, onDrawn]);
  return svg ? <vector w={p.w as number} h={p.h as number} svg={svg} noLook inert clip={0} onDrawn={onDrawn} /> : null;
}

/** A Rune node in the existing View VM. Only host-built, typed elements leave this boundary. */
export function PortableRuneNode({ node, openLink, driveLinks, t, id, still, dispatch, icon, bodyText, children }: Props) {
  const bounds = useRef({ w: 0, h: 0 });
  const p = node.p ?? {};
  const box = runeBox(p, t, still);
  const h = still ? undefined : node.h;
  const handler = (name: string) => {
    const key = h?.[name];
    return typeof key === "number" && Number.isSafeInteger(key) ? (event: unknown) => dispatch(key, event) : undefined;
  };
  if (h) {
    const press = !box.disabled && handler("onPress");
    const hover = handler("onHover");
    const drag = !box.disabled && handler("onDrag");
    const scroll = (box.scrollY || box.scrollX) && handler("onScroll");
    if (press) {
      box.role ??= "button";
      box.cursor ??= "pointer";
      box.focusable = true;
      box.focusRing = focusRingFor(t);
      box.onPress = () => press({ kind: "press" });
    }
    if (hover) box.onHover = (entered) => hover({ kind: "hover", entered });
    if (scroll) box.onScroll = ({ x, y, maxX, maxY }) => scroll({ kind: "scroll", x, y, maxX, maxY, fy: fraction(y, maxY) });
    if (drag) {
      box.onSize = (size) => { bounds.current = size; };
      box.onDrag = ({ phase, x, y, dx, dy }) => drag({
        kind: "drag", phase: phase === "start" ? "down" : phase === "end" ? "up" : "move", x, y, dx, dy,
        fx: fraction(x, bounds.current.w), fy: fraction(y, bounds.current.h),
      });
    }
  }
  const textStyle = () => {
    const style = runeText(p, t);
    if (bodyText) {
      if (p.color == null && bodyText.color) style.color = bodyText.color;
      if (style.size === undefined) {
        style.size = bodyText.size;
        style.lineHeight ??= bodyText.lineHeight;
        style.tracking ??= bodyText.tracking;
      }
      style.weight ??= bodyText.weight;
      style.features ??= bodyText.features;
    }
    return style;
  };
  switch (p.runeTag) {
    case "col": return <col {...box}>{children}</col>;
    case "row": return <row {...box}>{children}</row>;
    case "spacer":
    case "box": return <box {...box}>{children}</box>;
    case "text": {
      const content = node.c?.filter((c) => typeof c === "string").join("") ?? "";
      const style = textStyle();
      const href = typeof p.href === "string" ? p.href : "";
      const target = href && !still && !box.disabled && !box.onPress ? viewHrefTarget(href) : null;
      if (!target || (target.kind === "drive" && !driveLinks)) return <text {...box} {...style}>{content}</text>;
      // One native run, one host-validated destination. Neither the VM nor
      // the link event supplies a new target at press time.
      const color = p.color == null ? t.c.interactive : style.color;
      return <text {...box} {...style} spans={[{ t: content, href, c: color, u: color }]} onLink={() => openLink(href)} />;
    }
    case "rich": {
      const style = textStyle();
      return <text {...box} {...style} spans={runeSpans(p.items, t, style.color)} />;
    }
    case "glass": {
      const blur = typeof p.blur === "number" && Number.isFinite(p.blur) ? Math.min(48, Math.max(0, p.blur)) : 16;
      return <col {...box} backdropBlur={blur}>{children}</col>;
    }
    case "vector": {
      const drawing = runeVector(p);
      return drawing ? <vector {...drawing} noLook inert clip={0} /> : null;
    }
    case "picture": return <RunePicture p={p} t={t} />;
    case "icon": {
      const size = typeof p.size === "number" && Number.isFinite(p.size) ? Math.min(512, Math.max(1, p.size)) : 16;
      return icon ? <icon noLook svg={icon.body} name={icon.name} view={icon.view} size={size} color={runeColor(p.color, t) ?? bodyText?.color ?? runeColor("text", t)} /> : <box w={size} h={size} />;
    }
    case "input": {
      const input = handler("onInput");
      const submit = handler("onSubmit");
      const value = typeof p.value === "string" ? p.value : undefined;
      const style = textStyle();
      return (
        <input
          {...box}
          id={id}
          size={style.size ?? fontSize.base}
          color={style.color}
          placeholderColor={alpha(style.color, 0.55)}
          value={value}
          placeholder={typeof p.placeholder === "string" ? p.placeholder : undefined}
          readOnly={still || (value !== undefined && !input)}
          onInput={input ? (value) => input({ kind: "input", value }) : undefined}
          onSubmit={submit ? (value) => submit({ kind: "submit", value }) : undefined}
        />
      );
    }
    default: return null;
  }
}
