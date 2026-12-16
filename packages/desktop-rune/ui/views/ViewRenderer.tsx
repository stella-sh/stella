import { useDriveFileRevision } from "@/features/cloud/drive-file-versions";
import { isLinkedFilePath } from "@stella/contracts/device-files";
import { translateNow } from "@/shared/i18n";
// Draws a Stella View's node tree (packages/views/src/protocol.ts) with Rune elements and Stella's
// kit, so views look like the rest of Stella and follow its theme. Handlers in the tree are ids;
// every event goes back to the view's program through `dispatch`. The same file renders on the
// web through the DOM host.
import { Component, createContext, memo, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ErrorInfo, type ReactNode } from "react";
import type { ViewChild, ViewNode } from "@stella/views/protocol";
import type { ViewDispatchOptions } from "@stella/views/session";
import type { HostElement } from "../../host/reconciler";
import { VIEW_CENTRE_PROP, centreViewContent, viewGrow } from "@stella/views/layout";
import { markdownWithoutDriveLinks, viewHrefTarget } from "@stella/views/links";
import { isContainedSource, markdownContained } from "@stella/views/call-policy";
import { Button, Dialog, DialogBody, DialogCloseButton, DialogHeader, DialogTitle, Icon, Icons, ImageLightbox, Markdown, Select, Switch, Tabs, TextField, type IconData } from "../kit";
import { parseColor } from "@stella/theme";
import { font, fontSize, hex, layer, look, mix, OffSurface, radius as radii, useTokens, type TextLook, type Tokens } from "../theme";
import type { Cursor } from "../rune";
import { ViewCanvas, type SubscribeCanvas } from "./ViewCanvas";
import { ViewChart, ViewSparkline } from "./ViewChart";
import { ViewDatePicker } from "./ViewDatePicker";
import { ViewMap } from "./ViewMap";
import { ViewTable } from "./ViewTable";
import { PreviewProblem } from "../shell/display/preview-states";
import { reportRendererError } from "@/platform/diagnostics/report-error";
import { viewDriveAudioPath, viewDriveMediaPath, viewDrivePicturePath } from "@stella/views/links";
import { driveMediaUrl } from "@/features/cloud/CloudFileSource";
import { useViewMediaOwner } from "./view-media-owner";
import { imageSize, noteImageSize, type ImageSize } from "./view-image-sizes";
import { AudioPlayer, VideoPlayer } from "../shell/display/media-tab/MediaControls";
import { useEngineWindowId } from "../host/engine-window";

type Dispatch = (handler: number, value?: unknown, opts?: ViewDispatchOptions) => void;
/** Typing is never the user's gesture: its events skip the program's gesture lookup. */
const TYPED: ViewDispatchOptions = { gesture: false };
/**
 * How a surface draws the view, on top of what the views session already removed:
 * - `sealed`: an inline view (a ```view block in a reply). It loads nothing from outside the tree:
 *   images, video and audio show only data: sources, a Map draws no tiles, Markdown shows no images.
 * - `still`: a picture of the view (a chat card's thumbnail). Nothing in it takes the keyboard, focus
 *   or the window: no Modal, no autofocus, no autoplay, no zoom.
 */
export type ViewRenderMode = { sealed?: boolean; still?: boolean };
/** Opens a Drive file a view links to (`stella://drive/<path>`); only the owner's own surfaces give one. */
export type OpenViewDrive = (drivePath: string) => void;
type Ctx = { dispatch: Dispatch; scope: string; icons?: boolean; subscribeCanvas?: SubscribeCanvas; sealed: boolean; still: boolean; openLink: (href: string) => void; driveLinks: boolean; mediaOwner?: object };
const RenderCtx = createContext<Ctx>({ dispatch: () => {}, scope: "view", sealed: false, still: false, openLink: () => {}, driveLinks: false });
/** The source a sealed surface may load: data: URIs only (`""` for anything else). */
const sealedSrc = (sealed: boolean, src: string): string => (!sealed || isContainedSource(src) ? src : "");
/** Whether this surface is the one that moves the view's List windows (view-front.ts); its own context, so a change re-renders only Lists. */
const ListFront = createContext(true);
/** True for the direct children of a Row: there a field, slider or bar with no width shares the row instead of filling it. */
const InRow = createContext(false);
/** True inside a Pressable: there its press wins, so an Image doesn't open full size by default. */
const InPressable = createContext(false);
const fillMain = (width: unknown, inRow: boolean) => {
  const w = size(width);
  if (w !== undefined) return { w };
  return inRow ? { grow: 1, basis: 0, minW: 0 } : { w: "full" as const };
};

// ------------------------------------------------------------------ props → elements

export type Paint = (value: unknown) => string | undefined;

const paintCache = new WeakMap<Tokens, Paint>();

export function paintFor(t: Tokens): Paint {
  const cached = paintCache.get(t);
  if (cached) return cached;
  const c = t.c;
  const named: Record<string, string> = {
    text: c.foreground,
    muted: c.textWeak,
    accent: c.interactive,
    danger: c.destructive,
    success: c.success,
    warning: c.warning,
    surface: c.card,
    subtle: mix(c.foreground, 5, c.background),
    border: c.border,
    background: c.background,
  };
  const parsed = new Map<string, string | null>();
  const fn: Paint = (value) => {
    if (typeof value !== "string" || !value) return undefined;
    const token = named[value];
    if (token) return token;
    const hit = parsed.get(value);
    if (hit !== undefined) return hit ?? undefined;
    // Any CSS colour (`red`, `#f00`, `hsl()`, `oklch()`, …); something that isn't one paints
    // nothing rather than the parser's grey.
    const out = parseColor(value) ? hex(value) : null;
    if (parsed.size >= 512) parsed.delete(parsed.keys().next().value!);
    parsed.set(value, out);
    return out ?? undefined;
  };
  paintCache.set(t, fn);
  return fn;
}

const RADIUS: Record<string, number> = { sm: radii.sm, md: radii.md, lg: radii.lg, xl: radii.xl, full: radii.full };
const SIZE_PROPS = [
  ["width", "w"],
  ["height", "h"],
  ["minWidth", "minW"],
  ["maxWidth", "maxW"],
  ["minHeight", "minH"],
  ["maxHeight", "maxH"],
] as const;
const PERCENT_RE = /^\d+(\.\d+)?%$/u;
const size = (v: unknown) => (typeof v === "number" || (typeof v === "string" && (v === "full" || v === "fit" || PERCENT_RE.test(v))) ? (v as number | "full" | "fit" | `${number}%`) : undefined);

function boxProps(p: Record<string, unknown>, t: Tokens, paint: Paint): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (typeof p.gap === "number") out.gap = p.gap;
  const pad = p.padding;
  if (typeof pad === "number") out.pad = pad;
  else if (Array.isArray(pad) && pad.length === 2) Object.assign(out, { py: pad[0], px: pad[1] });
  else if (Array.isArray(pad) && pad.length === 4) Object.assign(out, { pt: pad[0], pr: pad[1], pb: pad[2], pl: pad[3] });
  if (p.align === "baseline") out.align = "end";
  else if (typeof p.align === "string") out.align = p.align;
  if (typeof p.justify === "string") out.justify = p.justify;
  if (p.wrap) out.wrap = true;
  const grow = viewGrow(p.grow);
  if (grow !== undefined) out.grow = grow;
  if (p.shrink === 0 || p.shrink === false) out.shrink = false;
  for (let i = 0; i < SIZE_PROPS.length; i++) {
    const pair = SIZE_PROPS[i]!;
    const v = size(p[pair[0]]);
    if (v !== undefined) out[pair[1]] = v;
  }
  if (typeof p.aspect === "number") out.aspect = p.aspect;
  const fill = paint(p.background);
  if (fill) out.fill = fill;
  if (typeof p.radius === "number") out.radius = p.radius;
  else if (typeof p.radius === "string" && RADIUS[p.radius] !== undefined) out.radius = RADIUS[p.radius];
  if (p.border === true) out.border = t.c.border;
  else if (typeof p.border === "string") out.border = paint(p.border);
  if (p.shadow === "sm" || p.shadow === "md" || p.shadow === "lg") out.shadows = t.shadow[p.shadow];
  if (typeof p.opacity === "number") out.opacity = p.opacity;
  if (p.hidden) out.hidden = true;
  if (p.animate) {
    out.motion = { dur: 0.3, bounce: 0.1 };
    out.layout = 0.3;
  }
  if (typeof p.enter === "string") out.enter = p.enter;
  if (typeof p.exit === "string") out.exit = p.exit;
  if (typeof p.tooltip === "string") out.title = p.tooltip;
  // The view's content column, narrower than the surface: in the middle of it.
  if (p[VIEW_CENTRE_PROP] === true) out.selfAlign = "center";
  return out;
}

// ------------------------------------------------------------------ text

const TEXT_VARIANTS = {
  display: look(fontSize["4xl"], 600, { lh: 1.15, em: -0.02 }),
  title: look(fontSize["3xl"], 600, { lh: 1.2, em: -0.02 }),
  heading: look(fontSize.xl, 600, { lh: 1.3 }),
  subheading: look(fontSize.lg, 500, { lh: 1.4 }),
  body: look(fontSize.md, 400, { lh: 1.5 }),
  label: look(fontSize.sm, font.emphasisWeight, { lh: 1.4 }),
  caption: look(fontSize.sm, 400, { lh: 1.4 }),
  mono: look(fontSize.sm, 400, { lh: 1.5, em: 0, family: font.mono }),
} as const;

type TextVariants = { [K in keyof typeof TEXT_VARIANTS]: TextLook & { features?: string } };

/** The body text a host draws a view's text against (a reply bubble's): every variant keeps its size relative to it. */
export type ViewBodyText = { size: number; weight: number; lineHeight: number; tracking: number; features?: string; color?: string };

function textVariantsFor(body: ViewBodyText): TextVariants {
  const scale = body.size / TEXT_VARIANTS.body.size;
  const scaled = (v: TextLook): TextLook & { features?: string } => ({
    ...v,
    size: Math.round(v.size * scale * 2) / 2,
    lineHeight: Math.round(v.lineHeight * scale * 2) / 2,
    tracking: v.family ? v.tracking : Math.round(v.tracking * scale * 1000) / 1000,
    ...(body.features && !v.family ? { features: body.features } : {}),
  });
  const scaledAll = Object.fromEntries(Object.entries(TEXT_VARIANTS).map(([k, v]) => [k, scaled(v)])) as TextVariants;
  return { ...scaledAll, body: { ...TEXT_VARIANTS.body, size: body.size, weight: body.weight, lineHeight: body.lineHeight, tracking: body.tracking, ...(body.features ? { features: body.features } : {}) } };
}

const PAGE_TEXT: { variants: TextVariants; color?: string } = { variants: TEXT_VARIANTS };
const TextScale = createContext<{ variants: TextVariants; color?: string }>(PAGE_TEXT);

type Run = { t: string; w?: number; c?: string; m?: boolean; i?: boolean; u?: string; st?: boolean; s?: number; href?: string };

function textRuns(children: ViewChild[] | undefined, paint: Paint, inherited: Omit<Run, "t">, out: Run[], driveLinks: boolean) {
  for (const child of children ?? []) {
    if (typeof child === "string") {
      out.push({ t: child, ...inherited });
      continue;
    }
    if (child.t !== "Text") continue;
    const p = child.p ?? {};
    const run: Omit<Run, "t"> = { ...inherited };
    if (typeof p.weight === "number") run.w = p.weight;
    const color = paint(p.color);
    if (color) run.c = color;
    if (p.mono) run.m = true;
    if (p.italic) run.i = true;
    if (p.strike) run.st = true;
    if (typeof p.size === "number") run.s = p.size;
    const target = typeof p.href === "string" ? viewHrefTarget(p.href) : null;
    if (target && (target.kind === "web" || driveLinks)) {
      run.href = p.href as string;
      run.u = run.c ?? paint("accent");
      run.c = run.c ?? paint("accent");
    } else if (p.underline) run.u = run.c ?? paint("text");
    textRuns(child.c, paint, run, out, driveLinks);
  }
}

function ViewText({ node, paint, t }: { node: ViewNode; paint: Paint; t: Tokens }) {
  const { variants, color: bodyColor } = useContext(TextScale);
  const { openLink, driveLinks } = useContext(RenderCtx);
  const p = node.p ?? {};
  const variant = variants[(p.variant as keyof typeof TEXT_VARIANTS) ?? "body"] ?? variants.body;
  const color = paint(p.color) ?? (p.variant === "caption" ? t.c.textWeak : (bodyColor ?? t.c.foreground));
  const c = node.c;
  const singleString = c !== undefined && c.length === 1 && typeof c[0] === "string";
  const nested = !singleString && c !== undefined && c.some((child) => typeof child !== "string");
  const grow = viewGrow(p.grow);
  const width = size(p.width);
  const maxWidth = size(p.maxWidth);
  const style: Record<string, unknown> = {
    ...variant,
    color,
    ...(typeof p.size === "number" ? { size: p.size, lineHeight: Math.round(p.size * 1.45) } : {}),
    ...(typeof p.weight === "number" ? { weight: p.weight } : {}),
    ...(p.italic ? { italic: true } : {}),
    ...(p.underline ? { underline: true } : {}),
    ...(p.strike ? { strike: true } : {}),
    ...(p.mono ? { family: font.mono, tracking: 0 } : {}),
    ...(typeof p.align === "string" ? { textAlign: p.align } : {}),
    ...(typeof p.lines === "number" ? { maxLines: p.lines, truncate: true } : {}),
    ...(p.selectable ? { selectable: true } : {}),
    ...(grow !== undefined ? { grow } : {}),
    ...(width !== undefined ? { w: width } : {}),
    ...(maxWidth !== undefined ? { maxW: maxWidth } : {}),
    ...(p.hidden ? { hidden: true } : {}),
  };
  if (nested || typeof p.href === "string") {
    const runs: Run[] = [];
    textRuns([node], paint, {}, runs, driveLinks);
    // The engine names a pressed run `l<n>` (the n-th run with an href); the web host gives the href itself.
    const onLink = (link: string) => {
      const href = /^l\d+$/u.test(link) ? runs.filter((run) => run.href)[Number(link.slice(1))]?.href : link;
      if (href) openLink(href);
    };
    return <text {...style} spans={runs} onLink={onLink} />;
  }
  return <text {...style}>{singleString ? (c[0] as string) : c ? c.join("") : ""}</text>;
}

// A pressed link: web pages open where the engine opens them (a page alone, a shared view, in a new tab);
// Drive files only where the surface gave an opener.
function openViewLink(href: string, openDrive: OpenViewDrive | undefined): void {
  const target = viewHrefTarget(href);
  if (!target) return;
  if (target.kind === "drive") {
    openDrive?.(target.path);
    return;
  }
  const url = target.url;
  const engine = (globalThis as { stella?: { engine?: { shell: { openExternal(u: string): Promise<void> } } } }).stella?.engine;
  if (engine) {
    void engine.shell.openExternal(url.toString());
    return;
  }
  window.open(url.toString(), "_blank", "noopener,noreferrer");
}

// ------------------------------------------------------------------ icons

// Stella's own drawn icons win where they cover a name; every other Lucide name comes from the
// shared catalog in @stella/views, loaded the first time a view mounts and kept after.
type IconCatalog = typeof import("@stella/views/icons");
let catalog: IconCatalog | null = null;
let catalogLoad: Promise<void> | null = null;
const catalogListeners = new Set<() => void>();
function loadIconCatalog(): void {
  catalogLoad ??= import("@stella/views/icons").then((mod) => {
    catalog = mod;
    iconNameCache.clear();
    for (const listener of catalogListeners) listener();
  });
}
const subscribeCatalog = (listener: () => void) => {
  catalogListeners.add(listener);
  return () => void catalogListeners.delete(listener);
};
const catalogReady = () => catalog !== null;

/** A Lucide icon by name as Stella draws it in views (the Apps list shows each view's first icon). */
export function useViewIcon(name: string | null | undefined): IconData | null {
  useEffect(() => {
    if (name) loadIconCatalog();
  }, [name]);
  useSyncExternalStore(subscribeCatalog, catalogReady);
  return name ? iconNamed(name) : null;
}

let kitIndex: Map<string, IconData> | null = null;
const lucideIcons = new Map<string, IconData>();
const iconNameCache = new Map<string, IconData | null>();
export function iconNamed(name: unknown): IconData | null {
  if (typeof name !== "string" || !name) return null;
  const cached = iconNameCache.get(name);
  if (cached !== undefined) return cached;
  const trimmed = name.trim();
  if (!trimmed) return null;
  if (!kitIndex) {
    kitIndex = new Map();
    for (const group of Object.values(Icons) as Record<string, IconData>[]) {
      if (!group || typeof group !== "object") continue;
      for (const [key, icon] of Object.entries(group)) {
        if (!icon || typeof icon !== "object" || !("body" in icon)) continue;
        const kebab = key.replace(/([a-z0-9])([A-Z])/gu, "$1-$2").replace(/([A-Za-z])(\d)/gu, "$1-$2").toLowerCase();
        if (!kitIndex.has(kebab)) kitIndex.set(kebab, icon);
      }
    }
  }
  const remember = (result: IconData | null): IconData | null => {
    if (iconNameCache.size >= 512) iconNameCache.delete(iconNameCache.keys().next().value!);
    iconNameCache.set(name, result);
    return result;
  };
  const key = trimmed.toLowerCase().replace(/[\s_]+/gu, "-");
  const own = kitIndex.get(key);
  if (own) return remember(own);
  if (!catalog) return null;
  const lucide = catalog.viewIconName(name);
  if (!lucide) return remember(null);
  const kit = kitIndex.get(lucide);
  if (kit) return remember(kit);
  let icon = lucideIcons.get(lucide);
  if (!icon) {
    icon = { name: `lucide/${lucide}`, view: 24, body: `<g fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${catalog.VIEW_ICONS[lucide]}</g>` };
    lucideIcons.set(lucide, icon);
  }
  return remember(icon);
}

// ------------------------------------------------------------------ nodes

const optionList = (options: unknown): { value: string; label: string }[] =>
  Array.isArray(options) ? options.map((o) => (typeof o === "string" ? { value: o, label: o } : { value: String((o as { value: unknown }).value), label: String((o as { label?: unknown }).label ?? (o as { value: unknown }).value) })) : [];

function Children({ nodes, path }: { nodes: ViewChild[] | undefined; path: string }) {
  if (!nodes || nodes.length === 0) return null;
  return (
    <>
      {nodes.map((child, i) => (
        <ViewNodeView key={typeof child === "string" ? `s${i}` : child.k !== undefined ? `k${String(child.k)}` : `${child.t}${i}`} node={child} path={`${path}.${child && typeof child !== "string" && child.k !== undefined ? `k${String(child.k)}` : i}`} />
      ))}
    </>
  );
}

export const ViewNodeView = memo(function ViewNodeView({ node, path }: { node: ViewChild; path: string }) {
  const t = useTokens();
  const paint = paintFor(t);
  const { dispatch, scope, subscribeCanvas, sealed, still, openLink, driveLinks } = useContext(RenderCtx);
  const { variants, color: bodyColor } = useContext(TextScale);
  if (typeof node === "string") {
    return <text {...variants.body} color={bodyColor ?? t.c.foreground}>{node}</text>;
  }
  const p = node.p ?? {};
  const h = node.h ?? {};
  const fire = (name: string) => (h[name] !== undefined ? (value?: unknown) => dispatch(h[name]!, value) : undefined);
  const id = `${scope}${path}`;
  const inRow = useContext(InRow);
  const renderKids = () => {
    const nextInRow = node.t === "Row";
    const children = <Children nodes={node.c} path={path} />;
    return nextInRow === inRow ? children : <InRow.Provider value={nextInRow}>{children}</InRow.Provider>;
  };
  switch (node.t) {
    case "Column":
      return <col {...boxProps(p, t, paint)}>{renderKids()}</col>;
    case "Row":
      return <row {...boxProps({ align: "center", ...p }, t, paint)}>{renderKids()}</row>;
    case "Stack":
      return (
        <col {...boxProps(p, t, paint)}>
          {(node.c ?? []).map((child, i) =>
            i === 0 ? (
              <ViewNodeView key={i} node={child} path={`${path}.${i}`} />
            ) : (
              <col key={i} absolute={{ left: 0, top: 0, right: 0, bottom: 0 }}>
                <ViewNodeView node={child} path={`${path}.${i}`} />
              </col>
            ),
          )}
        </col>
      );
    case "Grid":
      return (
        <col {...boxProps(p, t, paint)} columns={Math.max(1, Math.round(Number(p.columns) || 2))} rowGap={typeof p.gap === "number" ? p.gap : undefined}>
          {renderKids()}
        </col>
      );
    case "Scroll":
      return (
        <col {...boxProps({ grow: p.height === undefined && p.maxHeight === undefined ? 1 : undefined, ...p }, t, paint)} {...(p.horizontal ? { scrollX: true } : { scrollY: true })} {...(p.stickToBottom ? { stickBottom: true } : {})} minH={0}>
          {p.horizontal ? <row gap={typeof p.gap === "number" ? p.gap : undefined}>{renderKids()}</row> : renderKids()}
        </col>
      );
    case "Spacer":
      return typeof p.size === "number" ? <box w={p.size} h={p.size} /> : <box grow={1} />;
    case "Divider":
      return p.vertical ? <box w={1} selfAlign="stretch" fill={t.c.border} /> : <box h={1} w="full" fill={t.c.border} />;
    case "Pressable": {
      const press = fire("onPress");
      const doublePress = fire("onDoublePress");
      const longPress = fire("onLongPress");
      const hover = fire("onHover");
      const drag = fire("onDrag");
      const hoverBg = paint(p.hoverBackground);
      const pressBg = paint(p.pressBackground);
      return (
        <col
          {...boxProps(p, t, paint)}
          {...(press && !p.disabled ? { onPress: () => press(), cursor: ((p.cursor as Cursor | undefined) ?? "pointer") } : p.cursor ? { cursor: p.cursor as Cursor } : {})}
          {...(doublePress ? { onDoublePress: () => doublePress() } : {})}
          {...(longPress ? { onContextMenu: () => longPress() } : {})}
          {...(hover ? { onHover: (inside: boolean) => hover(inside) } : {})}
          {...(drag ? { onDrag: (d: unknown) => drag(d) } : {})}
          {...(hoverBg ? { hoverFill: hoverBg } : press ? { hoverFill: mix(t.c.foreground, 5, "transparent") } : {})}
          {...(pressBg ? { pressFill: pressBg } : press ? { pressFill: mix(t.c.foreground, 9, "transparent") } : {})}
          {...(p.disabled ? { opacity: 0.5 } : {})}
        >
          <InPressable.Provider value={true}>{renderKids()}</InPressable.Provider>
        </col>
      );
    }
    case "Text":
      return <ViewText node={node} paint={paint} t={t} />;
    case "Markdown": {
      const raw = (node.c ?? []).filter((c) => typeof c === "string").join("");
      const text = driveLinks ? raw : markdownWithoutDriveLinks(raw);
      return <Markdown id={id} text={sealed ? markdownContained(text) : text} onLink={openLink} />;
    }
    case "Image":
      return <ViewImage id={id} p={p} t={t} />;
    case "Icon": {
      const icon = iconNamed(p.name);
      return icon ? <Icon icon={icon} size={typeof p.size === "number" ? p.size : 16} color={paint(p.color) ?? t.c.foreground} /> : <box w={typeof p.size === "number" ? p.size : 16} h={typeof p.size === "number" ? p.size : 16} />;
    }
    case "Code":
      return (
        <col fill={mix(t.c.foreground, 5, t.c.background)} radius={radii.md} px={12} py={10} scrollX>
          <text {...variants.mono} color={t.c.foreground} selectable nowrap>
            {(node.c ?? []).filter((c) => typeof c === "string").join("")}
          </text>
        </col>
      );
    case "Video":
      return <ViewVideo id={id} p={p} />;
    case "Audio":
      return <ViewAudio id={id} p={p} />;
    case "Progress":
      return <ViewProgress p={p} t={t} paint={paint} />;
    case "Button": {
      const press = fire("onPress");
      const label = (node.c ?? []).filter((c) => typeof c === "string").join("");
      const variant = p.variant === "primary" || p.variant === "ghost" ? p.variant : p.variant === "danger" ? "primary" : "secondary";
      const icon = iconNamed(p.icon);
      const iconRight = iconNamed(p.iconRight);
      return (
        <Button id={id} variant={variant} size={(p.size as "small" | "normal" | "large") ?? "normal"} disabled={Boolean(p.disabled)} {...(icon ? { icon } : {})} {...(iconRight ? { iconRight } : {})} {...(typeof p.tooltip === "string" ? { title: p.tooltip } : {})} {...(p.fullWidth ? { w: "full" as const } : {})} {...(press ? { onPress: () => press() } : {})}>
          {label || undefined}
        </Button>
      );
    }
    case "TextField": {
      const change = h.onChange !== undefined ? (value: unknown) => dispatch(h.onChange!, value, TYPED) : undefined;
      const submit = fire("onSubmit");
      return (
        <col {...(viewGrow(p.grow) ? boxProps({ width: p.width, grow: p.grow }, t, paint) : fillMain(p.width, inRow))}>
          <TextField id={id} value={String(p.value ?? "")} {...(typeof p.placeholder === "string" ? { placeholder: p.placeholder } : {})} {...(typeof p.label === "string" ? { label: p.label } : {})} {...(typeof p.error === "string" ? { error: p.error } : {})} multiline={Boolean(p.multiline)} secure={Boolean(p.secure)} disabled={Boolean(p.disabled)} autoFocus={!still && Boolean(p.autoFocus)} onValueChange={(v) => change?.(v)} onSubmit={(v) => submit?.(v)} />
        </col>
      );
    }
    case "Checkbox":
      return <ViewCheckbox id={id} p={p} t={t} onChange={fire("onChange")} />;
    case "Switch": {
      const change = fire("onChange");
      return <Switch id={id} checked={Boolean(p.checked)} {...(typeof p.label === "string" ? { label: p.label } : { hideLabel: true, label: "" })} {...(typeof p.description === "string" ? { description: p.description } : {})} disabled={Boolean(p.disabled)} onCheckedChange={(v) => change?.(v)} />;
    }
    case "Slider":
      return <ViewSlider id={id} p={p} t={t} onChange={fire("onChange")} />;
    case "Select":
      return <ViewSelect id={id} p={p} onChange={fire("onChange")} />;
    case "Segmented":
      return <ViewSegmented id={id} p={p} t={t} onChange={fire("onChange")} />;
    case "Tabs": {
      const change = fire("onChange");
      return <Tabs id={id} value={String(p.value ?? "")} items={optionList(p.tabs)} onValueChange={(v) => change?.(v)} />;
    }
    case "Disclosure":
      return <ViewDisclosure p={p} t={t} onToggle={fire("onToggle")}>{renderKids()}</ViewDisclosure>;
    case "Modal": {
      // A still never opens one: a dialog would take the keyboard from the page around the card.
      if (still) return null;
      const close = fire("onClose");
      return (
        <OffSurface>
        <TextScale.Provider value={PAGE_TEXT}>
        <Dialog id={id} open={Boolean(p.open)} onOpenChange={(open) => (!open ? close?.() : undefined)} size={p.size === "lg" ? "lg" : p.size === "xl" ? "xl" : "md"} fit label={typeof p.title === "string" ? p.title : "Dialog"}>
          <DialogHeader>
            <DialogTitle>{typeof p.title === "string" ? p.title : ""}</DialogTitle>
            <DialogCloseButton id={`${id}-close`} onPress={() => close?.()} />
          </DialogHeader>
          <DialogBody>
            <col px={24} pb={20} gap={14}>
              {renderKids()}
            </col>
          </DialogBody>
        </Dialog>
        </TextScale.Provider>
        </OffSurface>
      );
    }
    case "Table":
      return <ViewTable id={id} node={node} paint={paint} onRowPress={fire("onRowPress")} renderSlot={(nodes, key) => <Children nodes={nodes} path={`${path}.${key}`} />} />;
    case "List":
      return <ViewList id={id} node={node} path={path} t={t} />;
    case "Chart":
      return <ViewChart p={p} paint={paint} />;
    case "Sparkline":
      return <ViewSparkline p={p} paint={paint} />;
    case "Map":
      return <ViewMap id={id} p={p} paint={paint} fire={fire} tiles={!sealed} />;
    case "DatePicker":
      return <ViewDatePicker id={id} p={p} onChange={fire("onChange")} fill={fillMain(p.width, inRow)} />;
    case "Canvas":
      return <ViewCanvas p={p} paint={paint} onPointer={fire("onPointer")} subscribeCanvas={subscribeCanvas} sealed={sealed} />;
    default:
      return renderKids();
  }
});

/** Resolve only for an indexed owner. A new account or path must never see the previous URL. */
function useMediaSrc(src: string, kind: "image" | "audio" | "video" = "image") {
  const { mediaOwner } = useContext(RenderCtx);
  const drive = /^stella:/iu.test(src.trim());
  const named = kind === "image" ? viewDrivePicturePath(src) : kind === "audio" ? viewDriveAudioPath(src) : viewDriveMediaPath(src);
  const path = mediaOwner && named && (kind !== "video" || /\.(?:mp4|mov|m4v|webm|mkv|avi|ogv)$/iu.test(named)) ? named : null;
  const [resolved, setResolved] = useState<{ path: string; owner: object; url: string; error?: string }>();
  const revision = useDriveFileRevision(path && isLinkedFilePath(path) ? path : null);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (!path || !mediaOwner) return;
    let live = true;
    void driveMediaUrl(path).then((url) => {
      if (live) setResolved({ path, owner: mediaOwner, url });
    }, (cause: unknown) => {
      const reason = (cause as { details?: { reason?: string } } | null)?.details?.reason;
      const error = reason === "linked_file_offline" || isLinkedFilePath(path)
        ? translateNow("cloudDrive.file.peerOffline") : translateNow("cloudDrive.file.copyLoadFailed");
      if (live) setResolved({ path, owner: mediaOwner, url: "", error });
    });
    return () => { live = false; };
  }, [path, mediaOwner, attempt, revision]);
  const current = resolved && resolved.owner === mediaOwner && resolved.path === path ? resolved : undefined;
  const retry = () => { setResolved(undefined); setAttempt((n) => n + 1); };
  return { src: drive ? current?.url ?? "" : src, error: current?.error, retry };
}

function MediaUnavailable({ error, retry }: { error: string; retry: () => void }) {
  const t = useTokens();
  return (
    <col w="full" center gap={5} pad={8} fill={t.c.background} role="button" label={`${error} ${translateNow("common.tryAgain")}`} onPress={retry} cursor="pointer">
      <text {...look(fontSize.sm, 400)} color={t.c.textMuted} maxLines={3}>{error}</text>
      <text {...look(fontSize.sm, 500)} color={t.c.interactive}>{translateNow("common.tryAgain")}</text>
    </col>
  );
}

/** Images open full size on press unless they sit in a Pressable, are icon-sized, or say `zoomable={false}`. */
const ZOOM_MIN = 96;
function zoomsByDefault(p: Record<string, unknown>, inPressable: boolean) {
  if (inPressable) return false;
  return !["width", "height", "maxWidth", "maxHeight"].some((k) => typeof p[k] === "number" && (p[k] as number) < ZOOM_MIN);
}

/** The box an image with no size of its own holds before anything about it is known. */
const PLACEHOLDER_ASPECT = 16 / 10;
/** How many sources one Image's `preload` warms. */
const PRELOAD_MAX = 16;

/**
 * An Image takes its final size on the first frame whenever its size is known (it loaded before, here or as a `preload`): the
 * box follows the image's own ratio, as wide as its room up to its natural width. A new source keeps the old picture and box
 * until it has loaded. Only an image never seen holds a quiet 16:10 box until its bytes arrive.
 */
function ViewImage({ id, p, t }: { id: string; p: Record<string, unknown>; t: Tokens }) {
  const [open, setOpen] = useState(false);
  const { sealed, still } = useContext(RenderCtx);
  const inPressable = useContext(InPressable);
  const inRow = useContext(InRow);
  const given = sealedSrc(sealed, String(p.src ?? ""));
  const zoomable = !still && given !== "" && (typeof p.zoomable === "boolean" ? p.zoomable : zoomsByDefault(p, inPressable));
  const { src, error, retry } = useMediaSrc(given);
  const known = imageSize(given);
  const [seen, setSeen] = useState<ImageSize | undefined>(known);
  const current = useRef({ given, src });
  current.current = { given, src };
  const onLoad = useCallback((e: { src: string; w: number; h: number }) => {
    if (e.src !== current.current.src) return;
    const size = { w: e.w, h: e.h };
    noteImageSize(current.current.given, size);
    setSeen((was) => (was && was.w === size.w && was.h === size.h ? was : size));
  }, []);
  const r = typeof p.radius === "number" ? p.radius : typeof p.radius === "string" ? RADIUS[p.radius] : undefined;
  const w = size(p.width);
  const h = size(p.height);
  const aspect = typeof p.aspect === "number" && p.aspect > 0 ? p.aspect : undefined;
  const natural = known ?? (seen && seen.w > 0 ? seen : undefined);
  // Seen but of no known size (an unreadable header): the engine sizes it from its pixels.
  const unknown = !natural && seen !== undefined;
  const pending = !natural && !unknown;
  const ratio = aspect ?? (w !== undefined && h !== undefined ? undefined : natural ? natural.w / natural.h : pending ? PLACEHOLDER_ASPECT : undefined);
  const box: Record<string, unknown> = {};
  if (w !== undefined) box.w = w;
  if (h !== undefined) box.h = h;
  if (ratio !== undefined) box.aspect = ratio;
  const maxW = size(p.maxWidth);
  const maxH = size(p.maxHeight);
  if (w === undefined && h === undefined && !unknown) {
    Object.assign(box, inRow ? { grow: 1, basis: 0, minW: 0 } : { w: "full" });
    let cap = typeof maxW === "number" ? maxW : Infinity;
    if (natural) cap = Math.min(cap, natural.w);
    if (typeof maxH === "number" && ratio) cap = Math.min(cap, maxH * ratio);
    box.maxW = Number.isFinite(cap) ? cap : (maxW ?? "full");
  } else box.maxW = maxW ?? "full";
  if (maxH !== undefined) box.maxH = maxH;
  if (error) return <box {...box} center clip={0}><MediaUnavailable error={error} retry={retry} /></box>;
  const preload = Array.isArray(p.preload) ? [...new Set(p.preload.filter((s): s is string => typeof s === "string" && s !== "" && s !== given && (!sealed || isContainedSource(s))))].slice(0, PRELOAD_MAX) : [];
  return (
    <>
      <image
        src={src}
        referrer="none"
        fit={(p.fit as "cover" | "contain") ?? "cover"}
        {...box}
        {...(r !== undefined ? { radius: r } : {})}
        {...(p.border ? { border: t.c.border } : {})}
        {...(pending ? { fill: mix(t.c.foreground, 4, t.c.background) } : {})}
        {...(zoomable ? { onPress: () => setOpen(true), cursor: "zoomIn" } : {})}
        {...(typeof p.alt === "string" ? { label: p.alt } : {})}
        onLoad={onLoad}
      />
      {preload.length ? (
        <box absolute={{ left: 0, top: 0 }} w={0} h={0} opacity={0} inert>
          {preload.map((s) => (
            <PreloadImage key={s} given={s} />
          ))}
        </box>
      ) : null}
      {zoomable && open ? (
        <OffSurface>
          <ImageLightbox id={`${id}-zoom`} open={open} onOpenChange={setOpen} src={src} referrer="none" {...(typeof p.alt === "string" ? { alt: p.alt } : {})} />
        </OffSurface>
      ) : null}
    </>
  );
}

/** One of an Image's `preload` sources, fetched and decoded out of sight, its size noted for when the Image moves to it. */
function PreloadImage({ given }: { given: string }) {
  const { src } = useMediaSrc(given);
  const onLoad = useCallback((e: { src: string; w: number; h: number }) => noteImageSize(given, { w: e.w, h: e.h }), [given]);
  return src ? <image src={src} referrer="none" w={0} h={0} preload onLoad={onLoad} /> : null;
}

/**
 * `<Video>`: the player every browser has, by default. Play and pause, a timeline to scrub, time,
 * volume, full screen, keys, and a press on the picture to play or pause. `autoplay` always starts
 * muted (the volume button unmutes); `controls={false}` is a bare picture for a decorative clip.
 */
function ViewVideo({ id, p }: { id: string; p: Record<string, unknown> }) {
  const { sealed, still } = useContext(RenderCtx);
  const { src, error, retry } = useMediaSrc(sealedSrc(sealed, String(p.src ?? "")), "video");
  const windowId = useEngineWindowId();
  const [full, setFull] = useState(false);
  // Whether this player put the window into full screen, so leaving only undoes its own.
  const owned = useRef(false);
  const controls = p.controls !== false;
  const autoplay = !still && Boolean(p.autoplay);
  const r = typeof p.radius === "number" ? p.radius : typeof p.radius === "string" ? RADIUS[p.radius] : undefined;
  const leave = useCallback(() => {
    setFull(false);
    // Keys keep working on the player after it leaves full screen.
    setTimeout(() => void stella.engine.focus(`${id}-video-player`).catch(() => undefined), 60);
    if (!owned.current) return;
    owned.current = false;
    void stella.engine.window.setFullScreen(windowId, false).catch(() => undefined);
  }, [id, windowId]);
  const toggleFull = useCallback(() => {
    if (full) return leave();
    setFull(true);
    void stella.engine.window
      .getBounds(windowId)
      .then((b) => {
        if (b.fullScreen) return;
        owned.current = true;
        return stella.engine.window.setFullScreen(windowId, true);
      })
      .catch(() => undefined);
  }, [full, leave, windowId]);
  // Leaving the window's full screen another way (Escape in a browser, the window's own button) closes the player's too.
  useEffect(() => {
    if (!full) return;
    let live = true;
    let seen = false;
    const timer = setInterval(() => {
      void stella.engine.window
        .getBounds(windowId)
        .then((b) => {
          if (!live) return;
          if (b.fullScreen) seen = true;
          else if (seen && owned.current) {
            owned.current = false;
            setFull(false);
          }
        })
        .catch(() => undefined);
    }, 400);
    return () => {
      live = false;
      clearInterval(timer);
    };
  }, [full, windowId]);
  useEffect(
    () => () => {
      if (owned.current) void stella.engine.window.setFullScreen(windowId, false).catch(() => undefined);
    },
    [windowId],
  );
  const w = size(p.width);
  const h = size(p.height);
  const aspect = typeof p.aspect === "number" && p.aspect > 0 ? p.aspect : h === undefined ? 16 / 9 : undefined;
  if (error) return <box w={w ?? "full"} h={h} aspect={aspect} center clip={0}><MediaUnavailable error={error} retry={retry} /></box>;
  if (!src) return <box w={w ?? "full"} {...(h !== undefined ? { h } : {})} {...(aspect !== undefined ? { aspect } : {})} maxW="full" shrink={false} fill="#000000" {...(r !== undefined ? { radius: r } : {})} />;
  return (
    <box w={w ?? "full"} {...(h !== undefined ? { h } : {})} {...(aspect !== undefined ? { aspect } : {})} maxW="full" shrink={false}>
      <VideoPlayer
        key={src}
        id={`${id}-video`}
        src={src}
        referrer="none"
        fit={p.fit === "cover" ? "cover" : "contain"}
        autoplay={autoplay}
        loop={Boolean(p.loop)}
        muted={autoplay || Boolean(p.muted)}
        controls={controls}
        {...(controls ? { onFullSize: toggleFull, fullSized: full } : {})}
        frame={
          full
            ? { fixed: true, inset: 0, raise: layer.lightbox, fill: "#000000", modal: { clickOutside: false }, onDismiss: leave }
            : { w: "full", h: "full", ...(r !== undefined ? { radius: r, clip: r } : {}) }
        }
      />
    </box>
  );
}

/** `<Audio>`: play and pause, a timeline to scrub, time, volume and keys. It never starts by itself: sound waits for a press. */
function ViewAudio({ id, p }: { id: string; p: Record<string, unknown> }) {
  const { sealed } = useContext(RenderCtx);
  const { src, error, retry } = useMediaSrc(sealedSrc(sealed, String(p.src ?? "")), "audio");
  if (error) return <MediaUnavailable error={error} retry={retry} />;
  if (!src) return null;
  return <AudioPlayer key={src} id={`${id}-audio`} src={src} referrer="none" loop={Boolean(p.loop)} muted={Boolean(p.muted)} {...(typeof p.title === "string" && p.title ? { title: p.title } : {})} />;
}

function ViewProgress({ p, t, paint }: { p: Record<string, unknown>; t: Tokens; paint: Paint }) {
  const inRow = useContext(InRow);
  const value = typeof p.value === "number" ? Math.max(0, Math.min(1, p.value)) : null;
  const color = paint(p.color) ?? t.c.interactive;
  return (
    <box {...fillMain(p.width, inRow)} h={4} radius={2} fill={mix(t.c.foreground, 10, "transparent")} clip={2}>
      {value === null ? <box w="30%" h={4} radius={2} fill={color} loop={{ kind: "sequence", period: 1.4, ease: "easeInOut", frames: [{ at: 0, x: -120 }, { at: 1, x: 420 }] }} /> : <box w={`${Math.round(value * 1000) / 10}%`} h={4} radius={2} fill={color} motion={{ dur: 0.25, bounce: 0 }} />}
    </box>
  );
}

function ViewCheckbox({ id, p, t, onChange }: { id: string; p: Record<string, unknown>; t: Tokens; onChange?: (v: unknown) => void }) {
  const { variants, color: bodyColor } = useContext(TextScale);
  const checked = Boolean(p.checked);
  const disabled = Boolean(p.disabled);
  return (
    <row id={id} gap={8} align="center" role="checkbox" checked={checked} focusable={!disabled} {...(!disabled ? { onPress: () => onChange?.(!checked), cursor: "pointer" } : { opacity: 0.5 })}>
      <box w={16} h={16} radius={4} center fill={checked ? t.c.primary : t.c.background} border={checked ? t.c.primary : t.c.border} borderWidth={1}>
        {checked ? <Icon icon={Icons.stella.Check} size={12} color={t.c.primaryForeground} strokeWidth={3} /> : null}
      </box>
      {typeof p.label === "string" ? <text {...variants.body} color={bodyColor ?? t.c.foreground}>{p.label}</text> : null}
    </row>
  );
}

function ViewSlider({ id, p, t, onChange }: { id: string; p: Record<string, unknown>; t: Tokens; onChange?: (v: unknown) => void }) {
  const inRow = useContext(InRow);
  const { variants } = useContext(TextScale);
  const min = typeof p.min === "number" ? p.min : 0;
  const max = typeof p.max === "number" ? p.max : 1;
  const step = typeof p.step === "number" && p.step > 0 ? p.step : (max - min) / 100;
  const value = Math.max(min, Math.min(max, typeof p.value === "number" ? p.value : min));
  const snap = (v: number) => Math.max(min, Math.min(max, Math.round((v - min) / step) * step + min));
  const disabled = Boolean(p.disabled);
  // The track's fill and the thumb are moved straight on the engine (`HostElement.set`), as
  // image-zoom.ts moves a picture: a drag draws at the display's rate with no React render per move,
  // and the program hears each new value as before.
  const width = useRef(0);
  const fill = useRef<HostElement | null>(null);
  const thumb = useRef<HostElement | null>(null);
  const drag = useRef<{ start: number; last: number } | null>(null);
  const drawn = useRef(value);
  const latest = useRef(value);
  latest.current = value;
  const resync = useRef<ReturnType<typeof setTimeout> | null>(null);
  const frac = (v: number) => (max > min ? (v - min) / (max - min) : 0);
  const paint = (v: number) => {
    drawn.current = v;
    const f = frac(v);
    fill.current?.set({ w: `${Math.round(f * 1000) / 10}%` });
    thumb.current?.set({ absolute: { left: Math.max(0, f * width.current - 8), top: 2 } });
  };
  const paintRef = useRef(paint);
  paintRef.current = paint;
  // The program's value draws whenever no finger holds the thumb (a drag draws its own).
  useLayoutEffect(() => {
    if (!drag.current) paintRef.current(value);
  }, [value, min, max]);
  useEffect(
    () => () => {
      if (resync.current) clearTimeout(resync.current);
    },
    [],
  );
  const f0 = frac(drawn.current);
  return (
    <col {...fillMain(p.width, inRow)} gap={6}>
      {typeof p.label === "string" ? (
        <row justify="between">
          <text {...variants.label} color={t.c.mutedForeground}>{p.label}</text>
          <text {...variants.caption} color={t.c.textWeak}>{Math.round(value * 100) / 100}</text>
        </row>
      ) : null}
      <box
        id={id}
        h={20}
        w="full"
        align="center"
        role="slider"
        focusable={!disabled}
        keys={["ArrowLeft", "ArrowRight"]}
        onKey={(e: { key: string }) => onChange?.(snap(value + (e.key === "ArrowRight" ? step : -step)))}
        onSize={(r: { w: number }) => {
          width.current = r.w;
          paintRef.current(drawn.current);
        }}
        {...(disabled
          ? { opacity: 0.5 }
          : {
              cursor: "pointer",
              onDrag: (d: { phase: string; dx: number; x: number; cancelled?: boolean }) => {
                const w = width.current;
                if (w <= 0) return;
                if (resync.current) clearTimeout(resync.current);
                resync.current = null;
                if (d.phase === "start") {
                  const at = snap(min + (d.x / w) * (max - min));
                  drag.current = { start: at, last: at };
                  paint(at);
                  onChange?.(at);
                  return;
                }
                const cur = drag.current;
                if (!cur) return;
                const v = snap(cur.start + (d.dx / w) * (max - min));
                if (v !== cur.last) {
                  cur.last = v;
                  paint(v);
                  onChange?.(v);
                }
                if (d.phase === "end") {
                  drag.current = null;
                  // The program's answer to the last value draws when it comes; one it never
                  // takes (a value it holds back) draws what the program has once it's had time.
                  resync.current = setTimeout(() => {
                    resync.current = null;
                    if (!drag.current && drawn.current !== latest.current) paintRef.current(latest.current);
                  }, SLIDER_RESYNC_MS);
                }
              },
            })}
      >
        <box w="full" h={4} radius={2} fill={mix(t.c.foreground, 12, "transparent")}>
          <box ref={fill} w={`${Math.round(f0 * 1000) / 10}%`} h={4} radius={2} fill={t.c.primary} />
        </box>
        <box ref={thumb} absolute={{ left: Math.max(0, f0 * width.current - 8), top: 2 }} w={16} h={16} radius={8} fill={t.c.background} border={t.c.border} borderWidth={1} shadows={t.shadow.sm} />
      </box>
    </col>
  );
}

/** After a drag, how long the program has to answer its last value before the slider draws what the program holds. */
const SLIDER_RESYNC_MS = 400;

function ViewSelect({ id, p, onChange }: { id: string; p: Record<string, unknown>; onChange?: (v: unknown) => void }) {
  const [open, setOpen] = useState(false);
  return (
    <Select
      id={id}
      value={String(p.value ?? "")}
      options={optionList(p.options)}
      open={open}
      onOpenChange={setOpen}
      w={typeof p.width === "number" || p.width === "full" ? p.width : "fit"}
      minW={160}
      disabled={Boolean(p.disabled)}
      {...(typeof p.placeholder === "string" ? { placeholder: p.placeholder } : {})}
      {...(typeof p.label === "string" ? { label: p.label } : {})}
      onValueChange={(v) => onChange?.(v)}
    />
  );
}

function ViewSegmented({ id, p, t, onChange }: { id: string; p: Record<string, unknown>; t: Tokens; onChange?: (v: unknown) => void }) {
  const value = String(p.value ?? "");
  const text = useContext(TextScale).variants.label;
  return (
    <row id={id} role="radiogroup" pad={2} gap={2} radius={radii.md} fill={mix(t.c.foreground, 6, t.c.background)} focusGroup>
      {optionList(p.options).map((o) => {
        const on = o.value === value;
        return (
          <box key={o.value} grow={1} h={24} px={10} center radius={radii.sm} role="radio" checked={on} focusable cursor="pointer" fill={on ? t.c.background : undefined} shadows={on ? t.shadow.xsBorder : undefined} hoverFill={on ? undefined : mix(t.c.foreground, 5, "transparent")} onPress={() => (on ? undefined : onChange?.(o.value))} motion={{ dur: 0.2, bounce: 0 }}>
            <text {...text} color={on ? t.c.foreground : t.c.textWeak} nowrap>{o.label}</text>
          </box>
        );
      })}
    </row>
  );
}

function ViewDisclosure({ p, t, onToggle, children }: { p: Record<string, unknown>; t: Tokens; onToggle?: (v: unknown) => void; children: ReactNode }) {
  const { variants, color: bodyColor } = useContext(TextScale);
  const [local, setLocal] = useState(Boolean(p.defaultOpen));
  const controlled = typeof p.open === "boolean";
  const open = controlled ? (p.open as boolean) : local;
  const toggle = () => {
    if (!controlled) setLocal(!open);
    onToggle?.(!open);
  };
  return (
    <col w="full">
      <row gap={6} py={6} align="center" cursor="pointer" role="button" expanded={open} focusable onPress={toggle}>
        <box rotate={open ? Math.PI / 2 : 0} motion={{ dur: 0.2, bounce: 0 }}>
          <Icon icon={Icons.stella.ChevronRight} size={14} color={t.c.textWeak} />
        </box>
        <text {...variants.label} size={variants.body.size} color={bodyColor ?? t.c.foreground}>{String(p.title ?? "")}</text>
      </row>
      {open ? (
        <col pl={20} pt={4} pb={8} gap={8} enter="fade">
          {children}
        </col>
      ) : null}
    </col>
  );
}

/** How close the shown rows may come to a List window's edge before it moves (runtime.js LIST_MARGIN). */
const LIST_MARGIN = 6;
/** How long a window move may go unanswered before it is asked for again. */
const LIST_RETRY_MS = 500;

const ViewListRow = memo(function ViewListRow({
  id,
  nodes,
  path,
  pb,
  dividerColor,
  dividerGap,
  reorderProps,
}: {
  id: string;
  nodes: ViewChild[] | undefined;
  path: string;
  pb: number;
  dividerColor: string | null;
  dividerGap: number;
  reorderProps: Record<string, unknown> | null;
}) {
  return (
    <col id={id} w="full" pb={pb} {...(reorderProps ?? undefined)}>
      {dividerColor ? <box h={1} w="full" fill={dividerColor} mb={dividerGap} /> : null}
      <Children nodes={nodes} path={path} />
    </col>
  );
});

function ViewList({ id, node, path, t }: { id: string; node: ViewNode; path: string; t: Tokens }) {
  const { dispatch } = useContext(RenderCtx);
  const front = useContext(ListFront);
  const p = node.p ?? {};
  const rows = (Array.isArray(p.rows) ? p.rows : []) as ViewChild[][];
  const keys = (Array.isArray(p.rowKeys) ? p.rowKeys : []) as (string | number)[];
  const gap = typeof p.gap === "number" ? p.gap : 0;
  const estimate = typeof p.estimatedItemHeight === "number" ? p.estimatedItemHeight : 44;
  const bounded = p.height !== undefined || viewGrow(p.grow) !== undefined;
  // A windowed list (VIEW_HOST_FEATURES "listWindows") carries only the rows around what's shown,
  // from `rowStart` on, of `count`: the rest are placeholders of the estimated height. When the rows
  // on screen near the window's edge they go back to the program, which renders the rows around them.
  // Every surface showing the view draws the same window, so only the surface in front asks (two at
  // different scroll positions would move it back and forth for ever), one move at a time: the latest
  // rows go once the window lands.
  const visibleHandler = node.h?.onVisibleRows;
  const start = typeof p.rowStart === "number" ? p.rowStart : 0;
  const count = typeof p.count === "number" ? Math.max(p.count, start + rows.length) : rows.length;
  const end = start + rows.length;
  const windowed = visibleHandler !== undefined;
  const shown = useRef<{ first: number; last: number } | null>(null);
  const asked = useRef<{ at: number; first: number; last: number } | null>(null);
  const retry = useRef<ReturnType<typeof setTimeout> | null>(null);
  const placeholders = useRef<{ h: number; made: Map<number, ReactNode> }>({ h: -1, made: new Map() });
  if (placeholders.current.h !== estimate + gap) placeholders.current = { h: estimate + gap, made: new Map() };
  const placeholder = (i: number): ReactNode => {
    const made = placeholders.current.made;
    let el = made.get(i);
    if (!el) made.set(i, (el = <box key={`~${i}`} w="full" h={estimate + gap} />));
    return el;
  };
  const want = () => {
    const seen = shown.current;
    if (!front || !seen || visibleHandler === undefined) return;
    const holds = seen.first >= start && seen.last < end && (start === 0 || seen.first - start >= LIST_MARGIN) && (end >= count || end - 1 - seen.last >= LIST_MARGIN);
    if (holds) return;
    const pending = asked.current;
    const now = Date.now();
    if (pending && now - pending.at < LIST_RETRY_MS) {
      retry.current ??= setTimeout(() => {
        retry.current = null;
        wantRef.current();
      }, LIST_RETRY_MS - (now - pending.at));
      return;
    }
    asked.current = { at: now, first: seen.first, last: seen.last };
    dispatch(visibleHandler, { first: seen.first, last: seen.last });
  };
  const wantRef = useRef(want);
  wantRef.current = want;
  const report = (visible: { first: number; last: number }) => {
    shown.current = { first: visible.first, last: visible.last };
    wantRef.current();
  };
  // A new window that holds the rows asked for answers the move; then (or when this surface comes
  // to the front, or a new run starts back at the top) check it holds what's on screen now.
  useEffect(() => {
    const pending = asked.current;
    if (pending && pending.first >= start && pending.last < end) asked.current = null;
    wantRef.current();
  }, [start, end, count]);
  useEffect(() => {
    asked.current = null;
    wantRef.current();
  }, [front]);
  useEffect(
    () => () => {
      if (retry.current) clearTimeout(retry.current);
    },
    [],
  );
  // The last window that held what this surface shows. Where the current window doesn't reach
  // (another surface in front moved it, or a move is on its way), the surface draws those rows
  // rather than blank ones until its own come.
  const kept = useRef<{ start: number; rows: ViewChild[][]; keys: (string | number)[]; count: number } | null>(null);
  const seen = shown.current;
  if (!windowed || !seen || (seen.first >= start && seen.last < end) || kept.current?.count !== count) kept.current = { start, rows, keys, count };
  const reorder = useReorder(node, start, keys, gap, count, dispatch);
  const row = (i: number, nodes: ViewChild[] | undefined, key: string) => (
    <ViewListRow
      key={`k${key}`}
      id={`${id}/r${key}`}
      nodes={nodes}
      path={`${path}.r${key}`}
      pb={i < count - 1 ? gap : 0}
      dividerColor={p.dividers && i > 0 ? t.c.border : null}
      dividerGap={gap}
      reorderProps={reorder ? reorder.rowProps(i, key, t) : null}
    />
  );
  const old = kept.current.rows === rows ? null : kept.current;
  const live = old ? new Set(keys.map(String)) : null;
  const outside = (i: number): ReactNode => {
    if (old && i >= old.start && i < old.start + old.rows.length) {
      const key = String(old.keys[i - old.start] ?? i);
      if (!live!.has(key)) return row(i, old.rows[i - old.start], key);
    }
    return placeholder(i);
  };
  const body: ReactNode[] = [];
  for (let i = 0; i < start; i++) body.push(outside(i));
  for (let r = 0; r < rows.length; r++) body.push(row(start + r, rows[r], String(keys[r] ?? start + r)));
  for (let i = end; i < count; i++) body.push(outside(i));
  const list = (
    <list estimate={estimate} overscan={[6, 10]} growth={false} {...(windowed ? { onVisibleRows: report } : {})}>
      {body}
    </list>
  );
  if (!bounded) return windowed ? <col w="full">{list}</col> : <col w="full">{body}</col>;
  return (
    <col id={`${id}-scroll`} scrollY w="full" minH={0} {...(size(p.height) !== undefined ? { h: size(p.height) } : {})} {...(viewGrow(p.grow) !== undefined ? { grow: viewGrow(p.grow) } : {})}>
      {list}
    </col>
  );
}

/** A press that moves less than this before the row lifts is left to what's under it. */
const REORDER_SLOP = 5;
/** How long a dropped row waits for the view's new order before it slides back. */
const REORDER_WAIT_MS = 1200;

type ReorderDrag = { key: string; from: number; dy: number; to: number; lifted: boolean };
type ReorderSettle = { from: number; to: number; key: string; order: string; at: number };

/**
 * `List onReorder`: a row pressed and dragged lifts and follows the pointer (a `y` offset, no
 * layout), the rows it passes slide out of its way on a spring, and on drop it springs into its
 * slot and `onReorder(from, to)` goes to the view. The offsets stay until the view's new order
 * arrives, and go in the same frame as it (with no spring), so nothing jumps.
 */
function useReorder(node: ViewNode, start: number, keys: (string | number)[], gap: number, count: number, dispatch: Dispatch) {
  const handler = node.h?.onReorder;
  const heights = useRef(new Map<string, number>());
  const [drag, setDragState] = useState<ReorderDrag | null>(null);
  const dragRef = useRef<ReorderDrag | null>(null);
  const setDrag = (next: ReorderDrag | null) => {
    dragRef.current = next;
    setDragState(next);
  };
  const [settle, setSettle] = useState<ReorderSettle | null>(null);
  const order = keys.join("\u0000");
  const settled = settle !== null && settle.order !== order;
  useEffect(() => {
    if (!settle) return;
    if (settled) {
      setSettle(null);
      return;
    }
    const timer = setTimeout(() => setSettle(null), REORDER_WAIT_MS);
    return () => clearTimeout(timer);
  }, [settle, settled]);
  if (handler === undefined) return null;
  const keyAt = (i: number) => String(keys[i - start] ?? i);
  const heightAt = (i: number) => (heights.current.get(keyAt(i)) ?? 44) + (i < count - 1 ? gap : 0);
  const targetFor = (from: number, dy: number) => {
    let to = from;
    if (dy > 0) {
      let passed = 0;
      for (let i = from + 1; i < start + keys.length; i++) {
        const h = heightAt(i);
        if (dy < passed + h / 2) break;
        passed += h;
        to = i;
      }
    } else if (dy < 0) {
      let passed = 0;
      for (let i = from - 1; i >= start; i--) {
        const h = heightAt(i);
        if (-dy < passed + h / 2) break;
        passed += h;
        to = i;
      }
    }
    return to;
  };
  // Where each row is drawn, from the drag in flight or the drop waiting for its new order.
  const live = drag?.lifted ? { from: drag.from, to: drag.to, key: drag.key } : settle && !settled ? settle : null;
  const lift = live ? heightAt(live.from) : 0;
  const slotOffset = (from: number, to: number) => {
    let y = 0;
    if (to > from) for (let i = from + 1; i <= to; i++) y += heightAt(i);
    else for (let i = to; i < from; i++) y -= heightAt(i);
    return y;
  };
  const rowProps = (i: number, key: string, t: Tokens): Record<string, unknown> => {
    const out: Record<string, unknown> = {
      cursor: drag?.lifted ? "grabbing" : "grab",
      onSize: (r: { h: number }) => {
        heights.current.set(key, r.h - (i < count - 1 ? gap : 0));
      },
      onDrag: (d: { phase: string; dy: number }) => {
        if (d.phase === "start") {
          setDrag({ key, from: i, dy: 0, to: i, lifted: false });
          return;
        }
        const cur = dragRef.current;
        if (!cur || cur.key !== key) return;
        if (d.phase === "move") {
          if (!cur.lifted && Math.abs(d.dy) < REORDER_SLOP) return;
          setDrag({ ...cur, lifted: true, dy: d.dy, to: targetFor(cur.from, d.dy) });
          return;
        }
        setDrag(null);
        if (!cur.lifted) return;
        const to = targetFor(cur.from, d.dy);
        if (to === cur.from) return;
        setSettle({ from: cur.from, to, key, order, at: Date.now() });
        dispatch(handler, { from: cur.from, to });
      },
    };
    if (settled) return Object.assign(out, { y: 0 });
    if (!live) return out;
    if (key === live.key) {
      // The lifted row: on the pointer while dragging, then into its slot.
      const y = drag?.lifted ? drag.dy : slotOffset(live.from, live.to);
      Object.assign(out, { y, raise: 3, shadows: drag?.lifted ? t.shadow.lg : undefined, fill: t.c.background, radius: radii.md, ...(drag?.lifted ? {} : { motion: { dur: 0.22, bounce: 0 } }) });
      return out;
    }
    const shift = live.to > live.from && i > live.from && i <= live.to ? -lift : live.to < live.from && i >= live.to && i < live.from ? lift : 0;
    Object.assign(out, { y: shift, motion: { dur: 0.2, bounce: 0 } });
    return out;
  };
  return { rowProps };
}

type DrawBoundaryState = { error: Error | null; tree: ViewChild };

/**
 * A tree the host can't draw (a prop shape no component expected) fails inside its own card or
 * panel, with a retry, instead of taking the app's route down. The next tree the view sends
 * draws again.
 */
class ViewDrawBoundary extends Component<{ tree: ViewChild; children: ReactNode }, DrawBoundaryState> {
  state: DrawBoundaryState = { error: null, tree: this.props.tree };

  static getDerivedStateFromError(error: Error): Partial<DrawBoundaryState> {
    return { error };
  }

  static getDerivedStateFromProps(props: { tree: ViewChild }, state: DrawBoundaryState): Partial<DrawBoundaryState> | null {
    return props.tree === state.tree ? null : { error: null, tree: props.tree };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    reportRendererError({ kind: "react", message: error.message, ...(error.stack ? { stack: error.stack } : {}), source: info.componentStack?.trim().split("\n")[0]?.trim() ?? "view" });
  }

  render() {
    if (this.state.error) return <PreviewProblem size="compact" error={this.state.error.message} onRetry={() => this.setState({ error: null })} />;
    return this.props.children;
  }
}

/** Each edge of the view's room fades in as content runs past it, so a view taller than a card or the panel reads as scrolling, not cut off. */
const ROOT_FADE = { top: { size: 20, linear: true }, bottom: { size: 40, linear: true } };

/** The whole view: the tree, scrolled when taller than its room, with the dispatch context. */
export function ViewRoot({ tree, dispatch, scope, onSize, maxHeight, front = true, subscribeCanvas, bodyText, mode, scrollFade = true, openDrive, mediaFile }: { tree: ViewChild | null; dispatch: Dispatch; scope: string; onSize?: (w: number, h: number) => void; maxHeight?: number; /** Whether this surface moves the view's List windows (view-front.ts). */ front?: boolean; subscribeCanvas?: SubscribeCanvas; /** The text the view sits among (a reply bubble's); its text variants scale to it. */ bodyText?: ViewBodyText; /** Whether to apply soft scroll-edge fading on the scroller itself (set false when an opaque surface renders gradient edge feathers instead, avoiding per-element offscreen fade isolation). */ scrollFade?: boolean; mode?: ViewRenderMode; openDrive?: OpenViewDrive; mediaFile?: string }) {
  useEffect(loadIconCatalog, []);
  // The catalog arriving re-renders every node through the context, past their memo.
  const icons = useSyncExternalStore(subscribeCatalog, catalogReady);
  const sealed = Boolean(mode?.sealed);
  const still = Boolean(mode?.still);
  const openLink = useCallback((href: string) => openViewLink(href, openDrive), [openDrive]);
  const mediaOwner = useViewMediaOwner(!sealed && openDrive ? mediaFile : undefined);
  const ctx = useMemo(() => ({ dispatch, scope, mediaOwner, icons, subscribeCanvas, sealed, still, openLink, driveLinks: Boolean(openDrive) }), [dispatch, scope, icons, subscribeCanvas, sealed, still, openLink, openDrive, mediaOwner]);
  const textScale = useMemo(() => (bodyText ? { variants: textVariantsFor(bodyText), color: bodyText.color } : { variants: TEXT_VARIANTS }), [bodyText]);
  // In the panel the view fills its room; elsewhere (a chat card) it is as tall as its content
  // up to maxHeight, then scrolls.
  const sizing = maxHeight === undefined ? { grow: 1, minH: 0 } : { maxH: maxHeight };
  // A narrow-first view sits in the middle of a wider card or panel.
  const shown = useMemo(() => centreViewContent(tree), [tree]);
  return (
    <RenderCtx.Provider value={ctx}>
      <TextScale.Provider value={textScale}>
        <ListFront.Provider value={front}>
          {/* The room the view has (its `useViewport`), not its content's height. */}
          <col id={`${scope}-root`} {...sizing} w="full" scrollY {...(still || !scrollFade ? {} : { scrollFade: ROOT_FADE })} {...(onSize ? { onSize: (r: { w: number; h: number }) => onSize(r.w, r.h) } : {})}>
            {shown === null ? null : (
              <ViewDrawBoundary tree={shown}>
                <ViewNodeView node={shown} path="" />
              </ViewDrawBoundary>
            )}
          </col>
        </ListFront.Provider>
      </TextScale.Provider>
    </RenderCtx.Provider>
  );
}
