import type {} from "react";
import type { Mods } from "../bridge";

export type Color = string;
export type Size = number | "full" | "fit" | `${number}%`;
export type Run = {
  t: string; w?: number; c?: Color; m?: boolean; bg?: Color; i?: boolean; u?: Color; s?: number; st?: boolean;
  /** A link: pressing it calls the text's `onLink` with the link's id, `l<n>` for the n-th run with an `href` (not the href itself). */
  href?: string;
  /** Draws `bg` as a CSS inline background: the font's content area, with `pad` (padding-inline) and `margin` (margin-inline) taking room in the line. */
  box?: { pad?: number; margin?: number; radius?: number };
};
export type Shadow = { x?: number; y?: number; blur?: number; spread?: number; color: Color; inset?: boolean };
export type Gradient = { angle?: number; stops: [number, Color][] };
export type Radial = { center?: [number, number]; radius: number | [number, number]; stops: [number, Color][] };
export type Insets = { left?: number; top?: number; right?: number; bottom?: number };
export type Side = "top" | "bottom" | "left" | "right";
export type Effect = { opacity?: number; scale?: number; x?: number; y?: number; blur?: number; dur?: number; bounce?: number };
export type Presence = "fade" | "rise" | "drop" | "blur" | "scale" | "pop" | "slide" | "none" | Effect;
export type Frame = { at: number; x?: number; y?: number; scale?: number; scaleX?: number; scaleY?: number; opacity?: number; rotate?: number };
/** `opacity` pulses low↔high, `rotation` spins, `slide` moves from→to, `sequence` plays `frames`. */
export type Loop = {
  kind: "opacity" | "rotation" | "slide" | "sequence"; period: number; delay?: number; times?: number;
  low?: number; high?: number; from?: number | [number, number]; to?: number | [number, number]; frames?: Frame[]; origin?: [number, number];
  /** Each `sequence` segment's timing, like CSS `animation-timing-function`; `easeInOut` by default. `linear` for frames sampled from a curve; `step` holds each frame's values until the next frame (CSS `step-end`), for flip-books. */
  ease?: "linear" | "ease" | "easeIn" | "easeOut" | "easeInOut" | "step";
  /** A status indicator (working dots, a spinner, a progress bar, Stella's mark): keeps playing when the system asks for reduced motion, as the system's own spinners do. Only Stella's Reduce motion set to On stills it. */
  essential?: boolean;
  /** Plays on while the window rests, where other decorative loops land on a still pose; a window whose GPU sleeps keeps drawing it without the GPU. For a small stepped flip-book (`ease: "step"` with a `beat`) that is the window's life, as Stella's mark is. */
  live?: boolean;
  /** `sequence`: starts on the animation clock's next multiple of this many seconds, so sequences on the same beat change on the same frames (one frame for all, not one each). */
  beat?: number;
};
export type Cursor =
  | "default" | "pointer" | "text" | "grab" | "grabbing" | "notAllowed" | "move"
  | "colResize" | "rowResize" | "ewResize" | "nsResize" | "nwseResize" | "neswResize"
  | "n-resize" | "e-resize" | "s-resize" | "w-resize" | "crosshair" | "cell" | "alias" | "copy"
  | "zoomIn" | "zoomOut" | "help" | "progress" | "wait" | "none";
export type KeyEvent = { key: string; chord: string; mods: Mods };
export type InputKeyEvent = KeyEvent & { value: string; start: number; end: number; length: number };
export type Layout = { x: number; y: number; w: number; h: number };
export type PressCurve = { dur?: number; bounce?: number; ease?: [number, number, number, number]; delay?: number; stiffness?: number; damping?: number; mass?: number };
/** `byHand`: a finger or the wheel moved it, not momentum or the app. */
export type ScrollPos = { x: number; y: number; maxX: number; maxY: number; viewport: [number, number]; byHand?: boolean };
/** `onBackdrop`: perceptual (sRGB) luminance behind a glass element and its standard deviation, 0..1. */
export type Backdrop = { lum: number; contrast: number };
/** `cancelled` on an `end`: the gesture was lost (the app left the screen, the platform cancelled it), not let go. */
export type Drag = { phase: "start" | "move" | "end"; dx: number; dy: number; x: number; y: number; cancelled?: boolean };
export type EdgeDrag = Drag & { edge: "left" | "right"; cancelled: boolean };
/** A two-finger pinch (or a trackpad pinch, or Ctrl + wheel when `wheel`): scale by `1 + delta` about `x`, `y`, the fingers' midpoint in the element's own points. */
export type Magnify = { phase: "start" | "move" | "end"; delta: number; x: number; y: number; wheel: boolean };

/** A Liquid Glass lens: refracts and lenses what is painted behind the element, with a bevelled rim catching the light. */
export type Glass = {
  /** Width of the rounded rim that bends light, points (14). */ bevel?: number;
  /** How far the rim pushes the backdrop, points (16). */ depth?: number;
  /** Colour fringing at the rim, 0..1 (0.14). */ dispersion?: number;
  /** Magnifies the backdrop under the flat centre (1.04). */ magnification?: number;
  /** 0..1: the glass materialises by lensing rather than fading (1). */ presence?: number;
  /** 0..1 backdrop blur, frosted glass (0); `frostSigma` is the blur at 1, points (18). */ frost?: number; frostSigma?: number;
  /** Contact shadow under the slab, 0..1 (0.35). */ shadow?: number;
  /** Edge highlight strength (1.6) and the light's angle, radians (-2.09: from the top left). */ rim?: number; lightAngle?: number;
  /** Multiplies the backdrop by `tint` by `tintAmount`; `veil` (0..1) mixes the body toward `tint` so labels stay legible over busy content. */
  tint?: Color; tintAmount?: number; veil?: number;
  /** 0..1 adaptive dimming (0, off): scales `veil` and `shadow` from what is behind the glass, denser over busy content or content far from `tint`, lighter over a plain backdrop. */
  adapt?: number;
  /** Saturation of what shows through, after the blur and before `tint` and `veil` (1; Apple's regular glass is about 1.6). */
  saturation?: number;
  /** Apply `saturation` and `veil` to sRGB-encoded values, as UIKit composites its glass (false: linear light), so tints measured from iOS carry over as is. */
  perceptual?: boolean;
  /** Apple's continuous corner curve (default true); `false` keeps circular corners. */
  continuous?: boolean;
  /** A second shape the glass flows into (a gooey merge), in the element's points; `unionK` is the merge radius (22), `morph` 0..1 moves toward it alone. */
  merge?: { x: number; y: number; w: number; h: number; radius?: number }; unionK?: number; morph?: number;
  /** Glass elements with the same `group` in a window draw as one surface (Apple's `GlassEffectContainer`): shapes within `spacing` points (`unionK`, 22) bridge into each other and pinch apart as they separate. The first member's glass settings apply to all. */
  group?: string; spacing?: number;
  /** Disjoint sibling glass surfaces on the same floating `plane` share one backdrop pass split instead of splitting the frame pass for each other. */
  plane?: string;
  /** Grows out of the element with this `id` (`true`: the `anchor`'s) when it mounts, and goes back into it when removed. `morphUnified` forces or disables unified single-view morphing (default: automatic for standalone glass triggers). `morphMotion` is the spring. */
  morphFrom?: string | true; morphMotion?: { dur?: number; bounce?: number }; morphUnified?: boolean;
  /** Interactive pointer-press jelly ripple (Apple `.interactive()`): tactile specular highlight bloom + elastic swell centered on the press point. Default: enabled automatically on elements with `onPress` or `onDrag`. */
  interactive?: boolean;
};
type FxLayerBase = {
  /** `under` (default): painted after the element's own fill and before its children. `over`: painted over the children. */
  place?: "under" | "over";
  /** Shrinks the layer inside the element's box, points. */ inset?: number;
  opacity?: number; seed?: number;
  blend?: "normal" | "multiply" | "screen" | "overlay" | "softLight";
};
/** Every rune-fx fill also takes `border` (points: paint only a band inside the edge) and `intensity` (0..1). */
type FillCommon = { preset?: string; border?: number; intensity?: number };
export type LiquidMetal = FillCommon & { fill: "liquidMetal"; preset?: "chrome" | "gold" | "rose" | "gunmetal"; tint?: Color; light?: Color; flow?: number; scale?: number; speed?: number; bevel?: number; dome?: number; angle?: number; iridescence?: number; contrast?: number; anchor?: "world" | "element" };
export type FlutedGlass = FillCommon & { fill: "flutedGlass"; preset?: "reeded" | "fine" | "frosted" | "wide"; rib?: number; angle?: number; refraction?: number; frost?: number; dispersion?: number; highlight?: number; tint?: Color; tintAmount?: number };
export type Metaballs = FillCommon & { fill: "metaballs"; preset?: "lava" | "mint"; colors?: Color[]; base?: Color; count?: number; size?: number; speed?: number; gloss?: number };
/** Any other rune-fx fill by catalog id (`meshGradient`, `dither`, `grainGradient`, `swirl`, `voronoi`, `waves`, `halftone`, `plastic`) with its params by name. */
export type OtherFill = FillCommon & { fill: "meshGradient" | "dither" | "grainGradient" | "swirl" | "voronoi" | "waves" | "halftone" | "plastic"; [param: string]: unknown };
export type FxLayer = FxLayerBase & ({ glass: true | Glass } | LiquidMetal | FlutedGlass | Metaballs | OtherFill);
/** A light over the element, in its own points; `z` is its height above the UI (80). */
export type LightSource = {
  x: number; y: number; z?: number; color?: Color; intensity?: number;
  /** Source size (soft shadows, broad highlights) and where it fades out (600), points. */ radius?: number; range?: number;
  bulb?: number; specular?: number; softness?: number; shafts?: number;
  spot?: { axis: [number, number, number]; angle: number };
};
export type Lighting = {
  lights: LightSource[];
  /** Linear ambient light: 1 shows the UI exactly as designed (0.55). */ ambient?: number | [number, number, number];
  exposure?: number; contactAo?: number; rim?: number; backgroundGloss?: number; backgroundRoughness?: number; albedoFloor?: number; shaftsOver?: number;
};
/** How an element stands under its enclosing `light`, in points. */
export type Lit = { raised?: number; floating?: [number, number]; bevel?: [number, number]; gloss?: [number, number]; emissive?: Color; unlit?: boolean };

export type BoxProps = {
  /** Stable identity: Rune key, memo id, anchor target and command target. */
  id?: string;
  /** The document this subtree shows (a conversation, a View): input held while the host slept reaches a control only inside the same scopes. */
  inputScope?: string;
  /** Drawn as written under any look: the look's element styler (`ui/looks`) skips it. Not inherited by children. */
  noLook?: boolean;
  children?: React.ReactNode;
  w?: Size; h?: Size; minW?: Size; maxW?: Size; minH?: Size; maxH?: Size;
  grow?: number;
  /** Flex basis: `"auto"` starts from the content size (CSS `flex: 1 1 auto` with `grow`), a number is points, `"40%"` a fraction. With `grow` and no basis it is 0 (CSS `flex: 1`). */
  basis?: "auto" | number | `${number}%`;
  shrink?: boolean; aspect?: number;
  pad?: number; px?: number; py?: number; pt?: number; pr?: number; pb?: number; pl?: number;
  mt?: number; mb?: number; ml?: number; mr?: number; mx?: number; my?: number;
  gap?: number; rowGap?: number;
  align?: "start" | "center" | "end" | "stretch";
  justify?: "start" | "center" | "end" | "between" | "around" | "evenly";
  selfAlign?: "start" | "center" | "end" | "stretch" | "auto";
  center?: boolean; wrap?: boolean;
  /** CSS grid with `columns` equal tracks; children pick one with `column` (0-based). */
  columns?: number; column?: number;
  /** position:absolute against the parent's padding box. */
  absolute?: Insets; inset?: number;
  /** position:fixed: against the window, painted in its top layer (scrims, dialogs, toasts). */
  fixed?: boolean;
  /** Paint above later siblings (`true`), or an explicit paint order; `{ order }` paints it above
   * everything in the window at that order, as a `fixed` layer is, but where it is in the tree, so
   * toggling it doesn't rebuild the element (its glass, native field and state stay). */
  raise?: boolean | number | { order: number };
  dir?: "ltr" | "rtl";
  fill?: Color; gradient?: Gradient; radial?: Radial;
  border?: Color; borderWidth?: number;
  /** Per-side widths in CSS order: top, right, bottom, left. */
  borderSides?: [number, number, number, number]; borderDash?: number;
  /** Per-corner radii in CSS order: top-left, top-right, bottom-right, bottom-left. */
  radius?: number; corners?: [number, number, number, number];
  /** Clip children to the rounded box (overflow:hidden). */
  clip?: number;
  /** Clips to the box with each side fading out over `[left, top, right, bottom]` points (smoothstep), as a CSS mask-image gradient to transparent. */
  clipFade?: [number, number, number, number];
  shadow?: [number, number, Color]; shadows?: Shadow[];
  opacity?: number; blur?: number; backdropBlur?: number;
  /** GPU effect layers on a `col`/`row`/`box` (ELEMENTS.md "Effects"): Liquid Glass, liquid metal, fluted glass, metaballs and the other rune-fx fills. */
  fx?: FxLayer | FxLayer[];
  /** Lights this container's contents with rune-light: shadows, bevel highlights and glow from `lit` children. */
  light?: Lighting;
  /** This element casts shadows and catches light under an enclosing `light`. */
  lit?: Lit;
  hover?: Color; press?: Color; hoverFill?: Color; pressFill?: Color; hoverBorder?: Color; pressBorder?: Color;
  /** This element's colour while its nearest hover group is hovered. */
  hoverColor?: Color; hoverOpacity?: [number, number]; hoverGroup?: boolean;
  pressScale?: number;
  /** The curves `pressScale` sinks on (`down`) and comes back on (`up`): a tween when `ease` is given, a stiffness/damping spring when `stiffness` is, else a `dur`/`bounce` spring; `delay` in seconds. */
  pressMotion?: { down: PressCurve; up: PressCurve };
  /** Seconds a finger held still on this element (or a descendant) takes to become a long press (`onContextMenu`); the platform's 0.5 s otherwise. Phone only. */
  holdAfter?: number;
  focusRing?: { width?: number; offset?: number; color: Color; radius?: number };
  focusFill?: Color; focusBorder?: Color;
  disabled?: boolean;
  /** Laid out but not drawn, hit-tested or announced (visibility:hidden). */
  hidden?: boolean;
  /** Text inside follows the system's text size (iOS Dynamic Type, Android font scale), up to this factor. Phone only. */
  textScale?: number;
  /** Cache this settled subtree as a GPU bitmap tile across scrolls and repaints. */
  cache?: boolean;
  x?: number; y?: number; scale?: number; origin?: [number, number];
  /** Radians, clockwise; `Frame.rotate` too. */
  rotate?: number;
  /** The spring every prop change on this element moves on. */
  motion?: { dur?: number; bounce?: number };
  /** Animate layout changes on a spring of this duration (s). */
  layout?: number;
  /**
   * Rides the phone's keyboard, applied by the engine on every display frame (no TS round trip).
   * With `kb` the keyboard's overlap with the window: `lift` moves it up by `max(0, kb - lift)`,
   * `pad` = `[min, add]` sets its bottom padding to `max(kb, min) + add`, `fade` fades it out over
   * the keyboard's first `fade` points. No effect on desktops.
   */
  keyboard?: { lift?: number; slack?: number; pad?: [number, number]; fade?: number };
  /**
   * Zones (points in from the window's left and right edges) where a finger that first moves
   * away from that edge drives `onEdgeDrag`, ahead of the scroll view under it (a phone's swipe
   * to open a drawer). A row that scrolls sideways keeps its own pan.
   */
  edgeDrag?: { left?: number; right?: number };
  /**
   * The `id` of a scroll box that a drag (or wheel) starting over this element scrolls, as if it
   * had started over that box: a tap shield laid over a list keeps the list scrollable from it.
   */
  wheelScrolls?: string;
  /**
   * On the phone, a tap here leaves the focused text field focused, its keyboard up, where any
   * other tap outside the field ends editing (the composer's mic and dictation controls).
   * Binaries before it ignore the prop and end editing.
   */
  keepsKeyboard?: boolean;
  /**
   * Rides the phone's drawer stage, applied by the engine on every display frame as the drawer's
   * progress `v` (0 shut, 1 open) follows a finger or a spring: each track is `[v, value]` points,
   * linear between them and carried on past the ends, and replaces the prop. `signed` mirrors `x`
   * and `rotate` for the end drawer; `hideAbove` hides it from that progress on. No effect on desktops.
   */
  stage?: { x?: [number, number][]; y?: [number, number][]; scale?: [number, number][]; opacity?: [number, number][]; rotate?: [number, number][]; radius?: [number, number][]; /** `backdropBlur`'s sigma (points). */ blur?: [number, number][]; /** Scales the fill's alpha. */ tint?: [number, number][]; signed?: boolean; hideAbove?: number };
  /** `"open"` with `edgeDrag`, `"close"` with `onDrag`: the finger drives the phone's drawer stage in the engine instead of the handler, which hears nothing. */
  stageDrag?: "open" | "close";
  /**
   * With `onDrag`, on the phone: the engine never gives this element a drag itself; it hears the
   * drags the scroll views inside it don't use (sideways where they can't scroll that way, down
   * while they're at their top). The file viewer's pager. No effect on desktops.
   */
  scrollHandoff?: boolean;
  enter?: Presence; exit?: Presence;
  loop?: Loop;
  /** Changes inside land at once (search results). */
  instant?: boolean;
  /** Its opacity fades each paint beneath it rather than the subtree as one layer, so Liquid Glass inside fades with its glyphs (a layer has no scene behind it for the glass to read). */
  fadeThrough?: boolean;
  /** Shared-element motion: mounting in the commit that removes another element with this id, it starts where that one was drawn and springs (on `motion`) to its own place. A selection pill rendered only in the selected segment slides between them. */
  matched?: string;
  /** The `matched` element moves in its destination's paint order and clips (under the labels drawn after it) rather than above the window. */
  matchedInPlace?: boolean;
  cursor?: Cursor;
  /** pointer-events:none for the whole subtree. */
  inert?: boolean;
  focusable?: boolean; tabIndex?: number; autoFocus?: boolean;
  /** Arrow-key roving and type-select among focusable children (menus, lists, tabs). */
  focusGroup?: boolean;
  /** Chords this element takes while it (or a child) has focus; each fires `onKey`. Others stay native. */
  keys?: string[];
  windowDrag?: boolean; noWindowDrag?: boolean;
  windowResize?: "n" | "s" | "e" | "w" | "ne" | "nw" | "se" | "sw";
  title?: string; titleSide?: Side;
  /** Dragging this element out drags files or text to other apps. */
  dragOut?: { paths?: string[]; text?: string };
  /** Restrict `onDropFiles` to these extensions. */
  dropExts?: string[];
  scrollY?: boolean; scrollX?: boolean;
  /** Follow the end as content grows (chat). */
  stickBottom?: boolean;
  edgeFade?: number;
  /** Per-edge fades with the content hidden under them; `stops` are `[position, alpha]` pairs (CSS mask stops). */
  scrollFade?: { top?: FadeEdge; bottom?: FadeEdge };
  /** Opts a viewport, list or row out of scroll anchoring (CSS `overflow-anchor: none`). */
  noScrollAnchor?: boolean;
  /** Inside a `stickBottom` viewport: following its end stops once this box's top would rise above this many points below the viewport's top. */
  followStop?: number;
  /** Distance from the bottom past which `onFarFromBottom(true)` fires (default 180). */
  farFromBottom?: number;
  /** A list row whose content arrives complete (a sent message): its height glides on the growth spring alone. */
  arrivesWhole?: boolean;
  sticky?: "top" | "bottom"; stickyInset?: number;
  /**
   * A scroll indicator for the scroll box whose `id` is `of`, as UIScrollView's: a bar of `width`
   * at this box's left edge, in a track `top` below its top and `bottom` above its bottom, at
   * least `min` long and squeezed down to `squeezed` by a pull past an end. It shows while that
   * box scrolls (not while content grows it) and fades on `fade` `hold` seconds after it rests.
   * The engine moves it from the scroll itself, frame by frame, with no scroll events or commits.
   */
  scrollIndicator?: { of: string; top: number; bottom: number; width: number; min: number; squeezed: number; hold: number; fade: { dur?: number; bounce?: number }; fill: string };
  /** Selectable texts inside select as one (drag across paragraphs, Cmd+A). */
  selectionGroup?: boolean;
  role?: string; label?: string; checked?: boolean; expanded?: boolean; selected?: boolean;
  anchor?: { to: string; side?: Side; align?: "start" | "center" | "end"; gap?: number; fit?: boolean };
  /** Escape and (optionally) an outside click call `onDismiss`; traps focus, makes the rest inert. */
  modal?: { clickOutside?: boolean; wheelOutside?: boolean; /** `false`: closing leaves nothing focused (a Radix `onCloseAutoFocus` that prevents the return). */ returnFocus?: boolean; /** Native pages under it stay live and take their own presses, as under a non-modal Radix popover. */ livePages?: boolean };
  onPress?: () => void;
  /** A menu trigger: the mouse's primary button presses it as it goes down, not on release (as native menus and Radix/Kobalte triggers open). Keys, touch and assistive tech still press on the click. Set for you on every element a menu registers as its trigger (`useMenuTriggerPress`). */
  pressOnDown?: boolean;
  /** Where the second press landed, in the element's own points (NaN when a press has no point). */
  onDoublePress?: (at: { x: number; y: number }) => void;
  onContextMenu?: (at: { x: number; y: number }) => void;
  onHover?: (inside: boolean) => void;
  onFocus?: (focused: boolean, keyboard: boolean) => void;
  onFocusWithin?: (within: boolean) => void;
  onLayout?: (r: Layout) => void;
  /** The element's size, on its first layout and whenever it changes; unlike `onLayout`, never for moving (scrolling) alone. */
  onSize?: (s: { w: number; h: number }) => void;
  onScroll?: (p: ScrollPos) => void;
  onScrollEdge?: (p: ScrollPos & { handStart?: boolean; userAway?: boolean; nearTop?: boolean; nearBottom?: boolean; overscrolledEnd?: boolean; first?: boolean }) => void;
  onAtBottom?: (atBottom: boolean) => void;
  /** What a `glass` element sees behind it: mean luminance and its contrast (standard deviation), 0..1, sent when either moves by 0.04, at most every 120 ms. */
  onBackdrop?: (b: Backdrop) => void;
  onFarFromBottom?: (far: boolean) => void;
  onKey?: (e: KeyEvent) => void;
  onDismiss?: () => void;
  onDropFiles?: (paths: string[]) => void;
  /** Plain text dropped from another app; on an element that also takes files, a drag carrying files drops as files. */
  onDropText?: (text: string) => void;
  onDropHover?: (over: boolean) => void;
  onDrag?: (d: Drag) => void;
  /** A swipe from an `edgeDrag` zone: `edge` is the edge it moves away from. */
  onEdgeDrag?: (d: EdgeDrag) => void;
  /** A pinch over this element; while one runs it stays with this element. */
  onMagnify?: (m: Magnify) => void;
  /** A ref gives the host instance (`HostElement`): `nodeId(ref)` is its engine node, and `ref.current.set({...})` changes props without a React render. */
  ref?: React.Ref<unknown>;
};

export type TextProps = BoxProps & {
  spans?: Run[]; size?: number; weight?: number; lineHeight?: number; tracking?: number; color?: Color;
  mono?: boolean;
  /** A registered or installed family ("Manrope", "IBM Plex Mono"), or "sans" / "mono" / "system-mono". */
  family?: string;
  /** CSS `font-feature-settings`, e.g. `"'ss01' 1, 'tnum' 1"`. */
  features?: string;
  /** Thin, grayscale-smoothed glyphs in a browser (`-webkit-font-smoothing: antialiased`), as the engine always draws them; browser text is otherwise smoothed normally. */
  antialias?: boolean;
  italic?: boolean; underline?: boolean; strike?: boolean;
  selectable?: boolean;
  selectionColor?: Color;
  maxLines?: number; truncate?: boolean | "end" | "middle" | "head" | "fade"; nowrap?: boolean;
  /** CSS `text-wrap: balance` (Chromium's): 2 to 6 wrapped lines break at the narrowest width that keeps their count; they still align in the element's width. */
  balance?: boolean;
  /** CSS `overflow-wrap: anywhere`: a word wider than the line (a URL, hash or token) breaks inside itself instead of running past the edge. Wrapping text only. */
  wrapAnywhere?: boolean;
  textAlign?: "start" | "center" | "end"; textCase?: "upper" | "lower";
  onLink?: (href: string) => void;
  /** Right-click (control-click) on a link run, at window points: `href` is the link's id, as `onLink` gets it. It takes the press from the menus around the text. */
  onLinkContextMenu?: (e: { href: string; x: number; y: number }) => void;
};

export type InputProps = Omit<TextProps, "onKey"> & {
  placeholder?: string; placeholderColor?: Color;
  /** Controlled value. Echoes of what the engine reported are recognised, so typing never races. */
  value?: string;
  multiline?: boolean; secure?: boolean; spellcheck?: boolean; readOnly?: boolean; selectOnFocus?: boolean;
  /** HTML `inputmode`: the phone keyboard (`email` has @, `url` has / and .com, `numeric` is a keypad). Anything but
   * `text` and `search` isn't prose: no spellcheck unless asked, and no autocorrect or capitals on a phone. */
  inputMode?: "text" | "email" | "url" | "search" | "numeric" | "decimal" | "tel" | "none";
  /** HTML `autocapitalize`, for an on-screen keyboard; unset follows `inputMode` (sentences for text). */
  autocapitalize?: "none" | "words" | "sentences" | "characters";
  /** HTML `autocorrect`: an on-screen keyboard's corrections and suggestions; unset follows `inputMode`. */
  autocorrect?: boolean;
  /** HTML `autocomplete`: what the OS offers to fill (saved email, password, a texted code). */
  autofill?: "off" | "username" | "email" | "current-password" | "new-password" | "one-time-code" | "name" | "given-name" | "family-name" | "organization" | "tel" | "url" | "street-address" | "postal-code";
  caretColor?: Color;
  onInput?: (value: string) => void;
  /** Enter (Shift+Enter types a newline in a multiline field). */
  onSubmit?: (value: string) => void;
  onSelection?: (sel: { start: number; end: number }) => void;
  /** Files or an image pasted, or text past `pasteAsEvent` (shorter text pastes natively). `image` is a PNG path. */
  onPaste?: (p: { files: string[]; image: string | null; text: string }) => void;
  onKey?: (e: InputKeyEvent) => void;
  /** Chords reported through `onKey` that still do what they do (Tab moves focus, arrows move the caret), as a DOM `onKeyDown` that doesn't `preventDefault`. */
  keysPass?: string[];
  /** Multiline: grow from `minLines` to `maxLines` (or `maxH`), then scroll inside with the caret kept in view. */
  minLines?: number;
  /** Highlights over UTF-16 ranges of the value (mentions, chips, matches). Paint only: no reshaping. */
  /** Highlights over UTF-16 ranges: `pad` widens each side, `vpad` reaches past the font's ascent and descent (both 0 for a CSS inline background). */
  marks?: { start: number; end: number; bg?: Color; color?: Color; radius?: number; pad?: number; vpad?: number }[];
  /** A text paste at or over either threshold isn't inserted; it fires `onPaste` with its text instead. */
  pasteAsEvent?: { minChars?: number; minLines?: number };
  /** The value's laid-out line count, whenever it changes. */
  onLines?: (e: { lines: number; height: number }) => void;
};

export type ImageProps = BoxProps & {
  /** A path, file:// URL, blob:<id>, data: URL or http(s) URL. SVG works too. */
  src: string;
  fit?: "cover" | "contain" | "stretch";
  /** Longest displayed side, with zoom, in points. Bounds static JPEG/PNG blob decoding without changing layout or the source. */
  maxRasterPt?: number;
  /** iOS pager: pre-upload one bounded raster shared by preview, visible page and zoom. */
  warmImage?: boolean;
  /** For square local-file filmstrip cells only: its file identity for a device-pixel cover thumb. */
  localThumbnailRevision?: string;
  tint?: Color;
  /** `"none"`: fetched with no Referer, for media a site hotlinks (web; the desktop engine never sends one). */ referrer?: "none";
  /** Once its source has loaded: the size it draws at (0 × 0 when its header doesn't say). */
  onLoad?: (e: { src: string; w: number; h: number }) => void;
  /** Its source couldn't be fetched, so it draws nothing for it (a host-fetched source: data:, http(s), object URLs). */
  onError?: (error: string) => void;
  /** Loads and decodes the source without drawing it, so an `<image>` given it later draws it at once. Give it `w={0} h={0}`. */
  preload?: boolean;
};

/** One SVG path of a `<vector>`. Transforms and gradients aren't drawn: bake transforms into `d`. */
export type VectorPath = { d: string; fill?: string; stroke?: string; strokeWidth?: number; cap?: "round" | "butt"; opacity?: number; evenOdd?: boolean };

/** SVG paths drawn as shapes, for drawing that changes every frame (nothing is cached per body). */
export type VectorProps = BoxProps & {
  viewBox?: [number, number]; paths?: VectorPath[];
  /** Draw `paths` once into a texture and show that until they change: for a drawing that holds still. One that changes every frame is cheaper without it. */
  cache?: boolean;
  /** A whole `<svg>` document (gradients, clipPath, transforms), rasterized at 2x into this element on each change, replaced in place. Takes precedence over `paths`. */
  svg?: string;
  /**
   * With `svg`: once the raster of its current drawing is in its pixels (or couldn't be made), so it draws from the next
   * frame on. A new element shows nothing until then, since big drawings rasterize off the UI thread. Engines with
   * the `vector-drawn` feature only.
   */
  onDrawn?: () => void;
};

export type SurfacePointer = { kind: "move" | "down" | "up" | "leave"; x: number; y: number; button: "left" | "right" | "middle" | "back" | "forward" | "other" | null; buttons: number; clicks: number; mods: Mods; cancelled?: boolean };
export type SurfaceWheel = { x: number; y: number; dx: number; dy: number; mode: "pixel" | "line"; mods: Mods };
export type SurfaceKey = { type: "down" | "up"; key: string; text: string | null; mods: Mods };

/** Streamed frames (`src="blob:N"`, JPEG/PNG/WebP), decoded off the UI thread and swapped in place, with raw input in its own points. */
export type SurfaceProps = BoxProps & {
  src?: string; fit?: "stretch" | "contain";
  /** On a touch screen, which pans stay the page's: "none" (the default with `onPointer`) gives the surface every touch, "pan-y" leaves vertical scrolling to the page. */
  touch?: "none" | "pan-y";
  onPointer?: (e: SurfacePointer) => void;
  /** Wheels over the surface never scroll what's around it. */
  onWheel?: (e: SurfaceWheel) => void;
  /** Every key while focused (a press focuses it), except chords the `<window keys>` take. */
  onKeyRaw?: (e: SurfaceKey) => void;
};

export type IconProps = BoxProps & {
  /** SVG body (paths inside the root <svg>, `currentColor` tinted by `color`). */
  svg: string; name?: string; view?: number; size?: number; color?: Color;
  /** Spin period in seconds (loaders). */
  spin?: number;
};

export type TableAction = {
  action: string;
  index: number;
  rows: string[][];
  align: ("start" | "center" | "end")[];
  rect: { x: number; y: number; w: number; h: number } | null;
};

export type MarkdownProps = BoxProps & {
  src: string; streaming?: boolean; selectable?: boolean;
  /** CSS `overflow-wrap: anywhere` for its prose, headings, table cells and wrapped code: a word wider than the line (a URL, hash or token) breaks inside itself. */
  wrapAnywhere?: boolean;
  /** MarkdownStyle builders by camelCase name, plus `codeFrame` and `tableFrame` (host/ELEMENTS.md). */
  mdStyle?: Record<string, unknown>;
  onLink?: (href: string) => void;
  /** A `mdStyle.codeFrame.actions` button was pressed on a code block. */
  onCodeAction?: (a: { action: string; index: number; language: string | null; source: string }) => void;
  /** A `mdStyle.tableFrame.actions` button was pressed on a table: its cells (header row first), column alignment, and the button's window rect (null from the keyboard). */
  onTableAction?: (a: TableAction) => void;
  /** Right-click (control-click) on a link, at window points. */
  onLinkContextMenu?: (e: { href: string; x: number; y: number }) => void;
  /** Right-click (control-click) on a code block outside its links (needs `mdStyle.codeFrame`), at window points. It takes the press from the menus around the Markdown. */
  onCodeContextMenu?: (e: { index: number; language: string | null; source: string; x: number; y: number }) => void;
  /** Right-click (control-click) on an image, with its source as written, at window points. */
  onImageContextMenu?: (e: { src: string; alt: string; x: number; y: number }) => void;
  /** Looks for links whose href starts with `prefix`; the first match wins. */
  linkStyles?: LinkStyle[];
  /** Image sources as written → what to load (path, `file://`, `blob:N`). Sources not listed load as written. */
  images?: Record<string, string>;
  /** `:name:` shortcodes in prose drawn as pictures one line tall (custom emoji): name → image URL. Others stay text. */
  emotes?: Record<string, string>;
  imageRadius?: number;
  /** A shown image was pressed. */
  onImage?: (e: { src: string; alt: string }) => void;
};

export type MediaProps = BoxProps & { src: string; fit?: "cover" | "contain"; autoplay?: boolean; muted?: boolean; loopMedia?: boolean; /** 0–1, default 1. */ volume?: number; /** `"none"`: fetched with no Referer, for media a site hotlinks (web; the desktop engine never sends one). */ referrer?: "none"; /** `<audio>` (and a phone `<video>` the app's player plays): what the system's media controls (lock screen, Control Center, notification) show for it; see ui/shell/media-session.ts. Desktop ignores it. */ nowPlaying?: { title: string; artist?: string; album?: string; artwork?: string } };

export type LinkPaint = { color?: string; bg?: string; underline?: string; ring?: [string, number] };
export type LinkStyle = { prefix: string; color?: string; weight?: number; bg?: string; pad?: number; underline?: string; ring?: [string, number]; hover?: LinkPaint; help?: string };

export type FadeEdge = { size: number; stops?: [number, number][]; linear?: boolean; feather?: boolean; fullAt?: number };

export type ListProps = BoxProps & {
  /** Estimated row height; only rows near the viewport are built. Must sit inside a scrollY box. */
  estimate?: number; overscan?: [number, number];
  /** Rows ease their height changes (default on). `edge` is how a streaming row's bottom reveals. */
  growth?: boolean | { dur?: number; bounce?: number; edge?: "feather" | "fastFeather" | "none" | "wordFade"; clip?: boolean };
  /** Visible row indices (inclusive), on first layout and whenever they change. */
  onVisibleRows?: (r: { first: number; last: number; end: number }) => void;
};

/** One isolated, untrusted Rune script. Events include a mount id so an old VM can't reach a new page. */
export type RunePageProps = BoxProps & {
  runeVersion: 1;
  runeActive?: boolean;
  runeSession: string;
  runeSource: string;
  runeInitial: string;
  dark: boolean;
  still?: boolean;
  onRunePost: (event: { session: string; message: string }) => void;
  onRuneError: (event: { session: string; message: string }) => void;
  onRuneReady: (event: { session: string }) => void;
  onRunePress: (event: { session: string }) => void;
};

/**
 * What a native HTML page reports: its first frame (physical `w`×`h`), the first frame at a new size (`resized`), its
 * document height in CSS px (`content`), that it must leave for a `<webview>`, or a link it was asked to follow.
 */
export type HtmlPageState =
  | { state: "painted"; ms: number; w?: number; h?: number }
  | { state: "resized"; w: number; h: number }
  | { state: "content"; h: number }
  | { state: "fallback"; reason: string }
  | { state: "navigate"; url: string };

/** An HTML document drawn by the engine itself (Blitz + Hermes), with no WebView: `html`, or a `file:` `url` to read. `url` is also what relative links resolve against. */
export type HtmlPageProps = BoxProps & {
  html?: string; url?: string; dark?: boolean;
  /** Clear where the page paints nothing (a page on a chat bubble), instead of white (black when dark). */
  transparent?: boolean;
  /**
   * While the page isn't seen: 0 runs; 1 frozen (no timers, frames or animations) with its picture kept, so a scroll back
   * slides a picture that is already there; 2 frozen with its picture let go, and closed until wanted again unless it
   * was pressed or posted to.
   */
  pageSleep?: 0 | 1 | 2;
  onPageState?: (e: HtmlPageState) => void;
  /** What the page sent with `window.__stellaBridge.post(data)` (JSON; over 1 MiB is dropped). Send back with `engine.htmlpage.post`. */
  onPageMessage?: (e: HtmlPageMessage) => void;
  /** A user pressed in the page (primary button down, or a key that isn't a bare modifier); only real input sends it, never page scripts. */
  onPagePress?: () => void;
};

export type HtmlPageMessage = { data: unknown };

export type WebviewMessage = {
  data: unknown;
  targetOrigin: string;
  /**
   * Whether the user's own tap or key in the page made it (within a few seconds, as a browser's
   * transient activation), where the platform's web view can tell: the phone's. Absent elsewhere.
   */
  activated?: boolean;
};
export type WebviewRequest = { rid: number; scheme: string; url: string; method: string; headers: Record<string, string>; body: string | null };

/** What a native HTML page reports: its first frame, that it must leave for a `<webview>`, or a link it was asked to follow. */

/** An HTML document drawn by the engine itself (Blitz + Hermes), with no WebView: `html`, or a `file:` `url` to read. `url` is also what relative links resolve against. */

export type WebviewProps = BoxProps & {
  url?: string; html?: string; transparent?: boolean; devtools?: boolean; userAgent?: string;
  /** JS run before the page's own scripts. */
  preload?: string;
  /** Custom schemes answered by `onRequest` + `engine.webview.respond`. */
  protocols?: string[];
  /** The page may capture the microphone without a prompt (Stella's own pages only, as in Electron's app session). */
  microphone?: boolean;
  onMessage?: (m: WebviewMessage) => void;
  /** Navigations; `mainFrame` is false for a subframe's (macOS asks for those too). */
  onNavigate?: (e: { url: string; mainFrame?: boolean }) => void;
  onTitle?: (title: string) => void;
  /** `kept`: the element took over a live page on a remount, which reports its finished load again. */
  onLoad?: (e: { phase: "started" | "finished"; url: string; kept?: boolean }) => void;
  onRequest?: (r: WebviewRequest) => void;
  onReady?: () => void;
  onError?: (error: string) => void;
  /**
   * The page stopped: its web process ended (`crashed`, `memory`, `killed`, `ended`), or on Linux
   * the web host holding it ended or stopped answering (`host`). The app goes on; the element
   * shows that the page stopped, with a Reload button (`engine.webview.reload` does the same).
   */
  onCrashed?: (e: { reason: string }) => void;
  /** The page's web process stopped or started answering again (Linux). */
  onResponsive?: (e: { responsive: boolean }) => void;
};

export type WindowProps = {
  /** Window id: the name for engine.window.* ops and window events. */
  id: string;
  children?: React.ReactNode;
  /** `background`: on screen for the system (a webview inside runs as a visible page, with media and timers) but shows nothing, takes no clicks or focus, and stays out of the Dock, task switchers and captures. 1×1 unless `w`/`h` say otherwise. */
  kind?: "main" | "panel" | "overlay" | "background";
  title?: string;
  w?: number; h?: number; minSize?: [number, number]; maxSize?: [number, number];
  position?: [number, number];
  resizable?: boolean; frameless?: boolean; transparent?: boolean; alwaysOnTop?: boolean; clickThrough?: boolean;
  /** A click-through window still hears the pointer move over it (Electron's `setIgnoreMouseEvents(true, { forward: true })`). Windows only; macOS and Linux deliver no moves to it. */
  forwardMouse?: boolean;
  visible?: boolean;
  /** Whether a show (`visible` turning true) takes the focus; false leaves it where it is (Electron's `showInactive`). Default true. */
  activate?: boolean;
  /** Leaves the window out of screen captures and recordings (macOS sharingType none, Windows WDA_EXCLUDEFROMCAPTURE; Linux has none). */
  contentProtection?: boolean;
  /** The window's element keys are its own: a command that names a key without naming this window never reaches inside it, so another window (the draft preview's copy of the app) can hold the same keys. */
  isolated?: boolean;
  /** Window background (also `fill`). */
  bg?: Color; fill?: Color; gradient?: Gradient;
  /** Custom titlebar height: the app draws it, the window keeps its controls over it. */
  titlebar?: number;
  /** Whether the OS draws its own caption controls (traffic lights on macOS, caption buttons on Windows). */
  titlebarControls?: boolean;
  trafficLights?: [number, number];
  /** Native chrome colour scheme; unset follows the system. */
  dark?: boolean;
  /** Page zoom, as Electron's `setZoomFactor`: the content lays out `1 / zoom` as wide and draws `zoom` times larger. */
  zoom?: number;
  dir?: "ltr" | "rtl";
  /** CSS `-webkit-font-smoothing` for the window's text on macOS; unset is `antialiased`. */
  fontSmoothing?: "antialiased" | "subpixel-antialiased";
  /** Window-level chords (fire `onKey` when nothing focused takes them). */
  keys?: string[];
  onKey?: (e: KeyEvent) => void;
};
