// The pieces of Stella's desktop window, drawn with the app's own sizes (packages/desktop-rune/ui:
// shell/topbar, chat/ComposerActivityRow, shell/dock, shell/workspace/activity-rows). A demo window
// is 1200×750 points; the camera shows the part a demo is about.

import { createStellaMark, type StellaMarkHandle } from "../../../desktop-rune/ui/ui/stella-character/rig";
import { ICONS, ICON_TINT, type IconName } from "./icons";
import { boxSpring, GLASS_CLOSE, type Box, type Clock } from "./motion";
import { v } from "./theme";

export type Style = Partial<Record<keyof CSSStyleDeclaration, string | number>>;

const PX = new Set(["left", "top", "right", "bottom", "width", "height", "minWidth", "maxWidth", "minHeight", "maxHeight", "fontSize", "borderRadius", "gap", "padding", "paddingLeft", "paddingRight", "paddingTop", "paddingBottom", "lineHeight", "marginTop", "marginLeft", "marginBottom", "marginRight"]);

export function css(el: HTMLElement | SVGElement, style: Style) {
  for (const [k, value] of Object.entries(style)) {
    if (value === undefined) continue;
    const str = typeof value === "number" && PX.has(k) && k !== "lineHeight" ? `${value}px` : String(value);
    (el.style as unknown as Record<string, string>)[k] = k === "lineHeight" && typeof value === "number" ? `${value}px` : str;
  }
  return el;
}

export function div(style: Style = {}, ...children: (Node | string | null | undefined | false)[]): HTMLDivElement {
  const el = document.createElement("div");
  css(el, style);
  for (const c of children) if (c) el.append(c);
  return el;
}

export const at = (x: number, y: number, w?: number, h?: number): Style => ({ position: "absolute", left: x, top: y, ...(w !== undefined ? { width: w } : {}), ...(h !== undefined ? { height: h } : {}) });

export function text(content: string, style: Style = {}) {
  const el = document.createElement("span");
  el.textContent = content;
  css(el, { whiteSpace: "nowrap", ...style });
  return el;
}

export function icon(name: IconName, size: number, color: string = "currentColor", stroke?: number): HTMLSpanElement {
  const data = ICONS[name];
  const body = stroke === undefined ? data.body : data.body.replace('stroke-width="2"', `stroke-width="${stroke}"`);
  const span = document.createElement("span");
  css(span, { display: "inline-flex", width: size, height: size, flex: "none", color: ICON_TINT[name] ?? color });
  span.innerHTML = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${data.view} ${data.view}" width="${size}" height="${size}" aria-hidden="true">${body}</svg>`;
  return span;
}

/** Liquid Glass surface styles (chromeGlass in shell/glass.tsx, drawn as frosted CSS). */
export function glass(kind: "controls" | "composer" = "controls"): Style {
  return {
    background: `linear-gradient(180deg, transparent, ${v("glass-sheen")}), ${kind === "composer" ? v("glass-composer") : v("glass")}`,
    boxShadow: `inset 0 0 0 1px ${v("glass-rim")}, inset 0 1px 0 ${v("glass-sheen")}, ${v("glass-shadow")}`,
    backdropFilter: "blur(17px) saturate(1.8)",
    webkitBackdropFilter: "blur(17px) saturate(1.8)",
  } as Style;
}

export function panelSurface(): Style {
  return {
    background: v("panel"),
    boxShadow: `inset 0 0 0 1px ${v("panel-rim")}, ${v("panel-shadow")}`,
    backdropFilter: "blur(24px) saturate(1.6)",
    webkitBackdropFilter: "blur(24px) saturate(1.6)",
    overflow: "hidden",
  } as Style;
}

const decoding: Promise<unknown>[] = [];
const decoded: HTMLImageElement[] = [];
/** Decode pictures before the first frame: the demo starts once they're ready (see demo()). */
export function preloadImages(...srcs: string[]) {
  for (const src of srcs) {
    const img = new Image();
    img.src = src;
    decoded.push(img);
    decoding.push(img.decode().catch(() => undefined));
  }
}
/** Resolves when every preloaded picture can be drawn; null when a scene has none. */
export const imagesReady = (): Promise<unknown> | null => (decoding.length ? Promise.all(decoding) : null);

/** A picture, fit or filled into its box. */
export function photo(src: string, style: Style = {}, fit: "contain" | "cover" = "cover") {
  const img = document.createElement("img");
  img.src = src;
  img.alt = "";
  img.decoding = "sync";
  css(img, { display: "block", objectFit: fit, ...style });
  return img;
}

export const WINDOW = { w: 1200, h: 750 };
export const CHAT = { x: 280, w: 640 };
export const COMPOSER = { x: 250, y: 689, w: 750, h: 46 };
export const INBOX = { x: 200, y: 692, size: 40 };

/** Lays the window out at `w`×`h` as the app does: a chat column up to 640 wide and a message row (Inbox + box) up to 800, centred. */
export function setWindow(w: number, h: number) {
  WINDOW.w = w;
  WINDOW.h = h;
  CHAT.w = Math.min(640, w - 48);
  CHAT.x = (w - CHAT.w) / 2;
  const row = Math.min(800, w - 32);
  INBOX.x = (w - row) / 2;
  COMPOSER.x = INBOX.x + INBOX.size + 10;
  COMPOSER.w = row - INBOX.size - 10;
  COMPOSER.y = h - 15 - COMPOSER.h;
  INBOX.y = COMPOSER.y + (COMPOSER.h - INBOX.size) / 2;
}
export const BUBBLE = { size: 38, y: 9, mark: 22 };

const FONT = "Manrope, system-ui, sans-serif";
export const font = (size: number, weight = 400, line?: number): Style => ({ fontFamily: FONT, fontSize: size, fontWeight: String(weight), letterSpacing: `${(-0.01 * size).toFixed(3)}px`, ...(line ? { lineHeight: line } : {}) });

export type Marks = { add(mark: StellaMarkHandle): StellaMarkHandle; all: StellaMarkHandle[] };

export function mark(marks: Marks, size: number, state: "idle" | "working" = "idle", reduced = false): { el: HTMLElement; handle: StellaMarkHandle } {
  const host = div({ width: size, height: size, flex: "none", display: "inline-flex" });
  const handle = marks.add(createStellaMark(host, { size, state, eyeColor: "var(--bg)", glow: false, paused: reduced, paintOnCreate: true }));
  return { el: host, handle };
}

/** A pill button inside a glass capsule (34×26 with a 17pt icon, or icon + label). */
function capsuleButton(name: IconName, label?: string, extra?: Node) {
  return div(
    { display: "flex", alignItems: "center", justifyContent: "center", gap: 6, height: 26, minWidth: 34, padding: label ? "0 10px" : "0", borderRadius: 13, color: v("text-base"), position: "relative" },
    icon(name, label ? 15 : 17),
    label ? text(label, { ...font(12.5, 500), color: v("text-strong") }) : null,
    extra ?? null,
  );
}

/**
 * The top bar: Notifications + Schedule on the left, the Stella bubble in the middle, AI + Account and
 * window controls on the right. A phone-sized window has no room for all three, so it keeps `focus`.
 */
export function topBar(root: HTMLElement, marks: Marks, reduced: boolean, focus: "bubble" | "right" = "bubble") {
  const left = div({ ...at(16, 12, 76, 32), ...glass(), borderRadius: 16, display: "flex", alignItems: "center", padding: "0 3px", gap: 2 }, capsuleButton("Bell"), capsuleButton("Clock"));
  // The AI button's corner badge is the active model's brand (GlobalModelsControl, BADGE_SIZE 9):
  // Stella's mark while Stella's own AI answers.
  const badge = div({ position: "absolute", left: 10 + 15 + 6 + measure("AI", 12.5, 500) + 2, top: 2, width: 9, height: 9, display: "flex" }, icon("stellaMark", 9));
  const ai = capsuleButton("Monitor", "AI", badge);
  const right = div({ ...at(WINDOW.w - 16 - 32 - 9 - 151, 12, 151, 32), ...glass(), borderRadius: 16, display: "flex", alignItems: "center", justifyContent: "space-between", padding: "0 3px" }, ai, capsuleButton("Settings", "Account"));
  const windowBtn = div({ ...at(WINDOW.w - 16 - 32, 12, 32, 32), ...glass(), borderRadius: 16, display: "flex", alignItems: "center", justifyContent: "center", color: v("text-base") }, icon("AppWindowMac", 15));
  root.append(left, right, windowBtn);
  const bubble = stellaBubble(root, marks, reduced);
  if (WINDOW.w < 600) for (const el of focus === "bubble" ? [left, right, windowBtn] : [bubble.el]) el.style.display = "none";
  return { left, right, windowBtn, bubble, ai, badge };
}

/** The Stella bubble: a 38pt glass circle with Stella's mark, which widens into `N tasks running`. */
export function stellaBubble(root: HTMLElement, marks: Marks, reduced: boolean) {
  const m = mark(marks, BUBBLE.mark, "idle", reduced);
  const label = text("", { ...font(13, 500), color: v("text-strong"), opacity: "0" });
  const el = div(
    { ...at(WINDOW.w / 2 - BUBBLE.size / 2, BUBBLE.y, BUBBLE.size, BUBBLE.size), ...glass(), borderRadius: BUBBLE.size / 2, boxSizing: "border-box", display: "flex", alignItems: "center", gap: 8, paddingLeft: 8, overflow: "hidden", zIndex: "5" },
    m.el,
    label,
  );
  root.append(el);
  return { el, mark: m.handle, label };
}

export type Bubble = { el: HTMLDivElement; y: number; h: number };

/** A chat bubble at `y` in the chat column (15/23 text; the user's is blue on the right). */
export function chatBubble(root: HTMLElement, side: "user" | "assistant", content: string, y: number, maxW = 560, col: { x: number; w: number; win?: number } = CHAT): Bubble {
  const el = div({
    position: "absolute",
    top: y,
    ...(side === "user" ? { right: (col.win ?? WINDOW.w) - col.x - col.w } : { left: col.x }),
    maxWidth: Math.min(maxW, col.w - (side === "user" ? 40 : 24)),
    padding: "7.5px 14px",
    borderRadius: 19,
    background: side === "user" ? v("user") : v("assistant"),
    color: side === "user" ? v("user-text") : v("assistant-text"),
    ...font(15, 400, 23),
    transformOrigin: side === "user" ? "100% 100%" : "0% 100%",
  });
  el.textContent = content;
  root.append(el);
  // Word wrapping, not total glyph width, determines the following row’s position.
  const h = el.offsetHeight;
  if (h > 38) el.style.borderRadius = "20px";
  return { el, y, h };
}

let ctx: CanvasRenderingContext2D | null = null;
/** Width of a line of Manrope text at `size` (for wrapping estimates and widths that animate). */
export function measure(content: string, size: number, weight = 400) {
  ctx ??= document.createElement("canvas").getContext("2d");
  if (!ctx) return content.length * size * 0.52;
  ctx.font = `${weight} ${size}px Manrope`;
  return ctx.measureText(content).width - 0.01 * size * content.length;
}

/** The composer (glass pill with + and the microphone and send) and the Inbox circle to its left. */
/** `row` is the Inbox circle plus the message box: its left edge, width and bottom. */
export function composer(root: HTMLElement, placeholder = "Do anything", row = { x: INBOX.x, w: INBOX.size + 10 + COMPOSER.w, bottom: COMPOSER.y + COMPOSER.h }) {
  const box = { x: row.x + INBOX.size + 10, y: row.bottom - COMPOSER.h, w: row.w - INBOX.size - 10, h: COMPOSER.h };
  const ib = { x: row.x, y: box.y + (COMPOSER.h - INBOX.size) / 2 };
  const plus = div({ ...at(9, 7, 32, 32), borderRadius: 16, display: "flex", alignItems: "center", justifyContent: "center", color: v("text-base"), background: v("hover"), boxShadow: `inset 0 0 0 1px ${v("glass-rim")}` }, icon("Plus", 16));
  const input = text(placeholder, { ...at(53, 12), ...font(15, 400, 22), color: v("text-weaker") });
  const mic = div({ ...at(box.w - 78, 13, 20, 20), color: v("text-base"), display: "flex", alignItems: "center", justifyContent: "center" }, icon("Mic", 16));
  const send = div({ ...at(box.w - 41, 8, 30, 30), borderRadius: 15, background: v("primary"), opacity: "0.55", display: "flex", alignItems: "center", justifyContent: "center", color: "#fff" }, icon("ArrowUp", 15));
  const pill = div({ ...at(box.x, box.y, box.w, box.h), ...glass("composer"), borderRadius: COMPOSER.h / 2 }, plus, input, mic, send);
  const tray = icon("Box", 17);
  tray.innerHTML = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="17" height="17" aria-hidden="true"><g fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round"><path d="M3.5 13.5h4.6l1.6 2.6h4.6l1.6-2.6h4.6"/><path d="M6.2 5.5h11.6l2.7 8v4.3a1.7 1.7 0 0 1-1.7 1.7H5.2a1.7 1.7 0 0 1-1.7-1.7v-4.3l2.7-8z"/></g></svg>`;
  const inbox = div({ ...at(ib.x, ib.y, INBOX.size, INBOX.size), ...glass(), borderRadius: INBOX.size / 2, display: "flex", alignItems: "center", justifyContent: "center", color: v("text-base"), zIndex: "5" }, tray);
  const dot = div({ ...at(ib.x + INBOX.size - 9, ib.y + 1, 8, 8), borderRadius: 4, background: v("primary"), boxShadow: `0 0 0 1.5px ${v("dot-ring")}`, opacity: "0", zIndex: "6" });
  root.append(pill, inbox, dot);
  return { pill, input, inbox, dot, send, box, mic };
}

/** The floating left rail: Files, Apps, Stella and Search. */
export function leftRail(root: HTMLElement, marks: Marks, reduced: boolean, y = 300) {
  const row = (child: Node) => div({ width: 32, height: 32, borderRadius: 16, display: "flex", alignItems: "center", justifyContent: "center", color: v("text-base") }, child);
  const appsGrid = icon("Box", 16);
  appsGrid.innerHTML = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="16" height="16" aria-hidden="true"><g fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round"><rect x="4" y="4" width="6.5" height="6.5" rx="1.6"/><rect x="13.5" y="4" width="6.5" height="6.5" rx="1.6"/><rect x="4" y="13.5" width="6.5" height="6.5" rx="1.6"/><rect x="13.5" y="13.5" width="6.5" height="6.5" rx="1.6"/></g></svg>`;
  const items = [row(icon("Folder", 16)), row(appsGrid), row(icon("Settings", 16)), row(icon("Search", 16))];
  const rail = div({ ...at(16, y, 44, 152), ...glass(), borderRadius: 22, display: "flex", flexDirection: "column", alignItems: "center", gap: 4, padding: "6px 0" }, ...items);
  void marks;
  void reduced;
  root.append(rail);
  return { rail, items };
}

/**
 * The spinning ring the app draws for something running (`spin={0.8}`: a turn every 0.8 s). It turns
 * on the scene's clock, so it stops with everything else off screen and holds still under reduced motion.
 */
export function spinner(clock: Pick<Clock, "animate" | "reduced">, size = 15, color = v("text-weak")) {
  const s = icon("LoaderCircle", size, color);
  s.style.opacity = "0.9";
  if (!clock.reduced) clock.animate(s, [{ transform: "rotate(0deg)" }, { transform: "rotate(360deg)" }], { duration: 800, iterations: Infinity, easing: "linear" });
  return s;
}

/** `--bubble-spring` (chat/bubble-pop.ts): the stops of the app's message entrance curve. */
const BUBBLE_SPRING = [0, 0.069, 0.222, 0.403, 0.577, 0.725, 0.841, 0.924, 0.979, 1.012, 1.029, 1.034, 1.033, 1.028, 1.022, 1.016, 1.011, 1.006, 1];

/**
 * A chat message arriving as the app's bubble-pop does: it rises 14px and grows from 84% about its
 * bottom corner over 360 ms on the bubble spring. The reply fades in over its first 120 ms; your own
 * message is opaque from its first frame (it rises over the message box) and only grows in.
 */
export function bubblePop(clock: Pick<Clock, "animate">, el: HTMLElement, side: "user" | "assistant", rise = 14) {
  const fadeIn = (t: number) => (t >= 1 ? 1 : 1 - Math.pow(1 - t, 2.2));
  const frames: Keyframe[] = [];
  for (let ms = 0; ms <= 360; ms += 10) {
    const x = (ms / 360) * (BUBBLE_SPRING.length - 1);
    const i = Math.min(BUBBLE_SPRING.length - 2, Math.floor(x));
    const p = BUBBLE_SPRING[i]! + (BUBBLE_SPRING[i + 1]! - BUBBLE_SPRING[i]!) * (x - i);
    frames.push({ offset: ms / 360, opacity: side === "user" ? 1 : fadeIn(ms / 120), transform: `translateY(${(rise * (1 - p)).toFixed(2)}px) scale(${(0.84 + 0.16 * p).toFixed(4)})` });
  }
  el.style.transformOrigin = side === "user" ? "100% 100%" : "0% 100%";
  return clock.animate(el, frames, { duration: 360, easing: "linear" });
}

/** One continuous surface on close: the panel's text shrinks and yields to the real trigger
 * glyph while the glass is still moving. No empty shell and no second translucent button. */
export async function foldIntoControl(clock: Clock, panel: HTMLElement, content: HTMLElement, control: HTMLElement, from: Box, to: Box) {
  const glyph = control.firstElementChild!;
  const b = getComputedStyle(control);
  // The glyph keeps the control's own colour and opacity while it rides in the panel, so handing it
  // back is not a visible change.
  const seat = div({ position: "absolute", inset: "0", display: "grid", placeItems: "center", color: b.color, opacity: "0" }, glyph);
  panel.append(seat);
  const close = boxSpring(from, to, GLASS_CLOSE);
  // The panel's text shrinks out as the glyph comes in on the same frames: the two overlap, so
  // the surface is never empty between them.
  const scaleAt = (f: Keyframe) => Math.min(1, parseFloat(String(f.width)) / from.w, parseFloat(String(f.height)) / from.h);
  const clamp01 = (n: number) => Math.min(1, Math.max(0, n));
  content.style.transformOrigin = "0 0";
  clock.animate(content, close.frames.map((f) => {
    const k = scaleAt(f);
    return { offset: f.offset, transform: `scale(${k})`, opacity: clamp01((k - 0.5) / 0.5) };
  }), { duration: close.duration });
  clock.animate(seat, close.frames.map((f) => ({ offset: f.offset, opacity: f.offset === 0 ? 0 : clamp01((0.9 - scaleAt(f)) / 0.4) })), { duration: close.duration });
  clock.animate(panel, close.frames, { duration: close.duration });
  // Take on the idle control's glass (its sheen and backdrop) while moving, and match its rim and
  // tint by the end, before trading the settled shell for that control.
  const a = getComputedStyle(panel);
  panel.style.backgroundImage = b.backgroundImage;
  panel.style.backdropFilter = b.backdropFilter;
  (panel.style as unknown as Record<string, string>).webkitBackdropFilter = (b as unknown as Record<string, string>).webkitBackdropFilter ?? b.backdropFilter;
  clock.animate(panel, [{ backgroundColor: a.backgroundColor, boxShadow: a.boxShadow }, { backgroundColor: b.backgroundColor, boxShadow: b.boxShadow }], { duration: close.duration });
  await clock.wait(close.duration + 16);
  control.prepend(glyph);
  clock.animate(control, [{ opacity: 1 }, { opacity: 1 }], { duration: 0 });
  panel.style.display = "none";
}

/** A press on a glass control: it squeezes slightly and flashes, peaking 40% of the way in. */
export function press(clock: { animate(el: Element, frames: Keyframe[], o: KeyframeAnimationOptions & { duration: number }): Animation }, el: HTMLElement, duration = 180) {
  const flash = div({ position: "absolute", inset: "0", borderRadius: "inherit", background: v("choice-press"), pointerEvents: "none", opacity: "0" });
  el.append(flash);
  clock.animate(flash, [{ opacity: 0 }, { opacity: 1, offset: 0.4 }, { opacity: 0 }], { duration, easing: "ease-out" });
  clock.animate(el, [{ transform: "scale(1)" }, { transform: "scale(0.95)", offset: 0.4 }, { transform: "scale(1)" }], { duration, easing: "ease-out", composite: "add" });
}
