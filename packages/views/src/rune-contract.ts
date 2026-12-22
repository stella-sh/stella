export const RUNE_TAGS = ["col", "row", "box", "spacer", "text", "rich", "icon", "input", "glass", "vector", "image", "video", "audio"];

// The portable contract. Used by the TSX checker, save-time lint and the VM's
// dynamic props check. This is author feedback, not a host security boundary.
export const RUNE_PROPS = {
  key: "string | number",
  w: "RuneSize", h: "RuneSize", minW: "number", minH: "number", maxW: "number", maxH: "number",
  grow: "number", shrink: "boolean", cols: "number", aspect: "number",
  pad: "number", px: "number", py: "number", pt: "number", pr: "number", pb: "number", pl: "number",
  m: "number", mx: "number", my: "number", mt: "number", mr: "number", mb: "number", ml: "number",
  gap: "number", align: '"start" | "center" | "end" | "stretch"', justify: '"start" | "center" | "end" | "between"',
  center: "boolean", wrap: "boolean", fill: "string", hover: "string", press: "string", border: "string",
  borderWidth: "number", radius: "number", clip: "boolean | number", corners: "readonly number[]",
  outline: "string", outlineWidth: "number", scrollX: "boolean", scrollY: "boolean", stickBottom: "boolean",
  pin: "{ left?: number; top?: number; right?: number; bottom?: number }", offset: "RunePoint", origin: "RunePoint",
  opacity: "number", scale: "number", rotate: "number", role: "string", label: "string", dir: '"auto" | "ltr" | "rtl"', cursor: "string",
  hoverGroup: "boolean", hoverGroupColor: "string", revealOnHover: "boolean", focusable: "boolean",
  hoverTransition: 'number | "instant" | "default"', shadow: '"raised" | "floating" | "overlay" | "sm" | "md" | "lg"', selected: "boolean", disabled: "boolean",
  pressScale: "number", raise: "boolean", enter: "string", exit: "string", layout: "boolean", bounce: "boolean | number", loop: "string",
  gradient: "readonly string[]", angle: "number", radial: "number", cx: "number", cy: "number",
  color: "string", size: "number", weight: 'number | "regular" | "medium" | "semibold" | "bold"',
  lineHeight: "number", tracking: "number", mono: "boolean", tabular: "boolean", noWrap: "boolean", truncate: "boolean",
  fadeOut: "boolean", maxLines: "number", selectable: "boolean", textAlign: '"start" | "center" | "end"',
  onPress: '(event: {kind: "press"}) => void', onHover: '(event: {kind: "hover"; entered: boolean}) => void',
  onDrag: '(event: {kind: "drag"; phase: "down" | "move" | "up"; x: number; y: number; fx: number; fy: number; dx: number; dy: number}) => void',
  onScroll: '(event: {kind: "scroll"; x: number; y: number; maxX: number; maxY: number; fy: number}) => void',
};

const sizes = { w: "RuneSize", h: "RuneSize", grow: "number", fill: "string", radius: "number", pad: "number" };
const media = { key: "string | number", src: "string" };
const frame = { ...media, w: "RuneSize", h: "RuneSize", radius: "number", fit: '"contain" | "cover"' };
const playback = { loop: "boolean", muted: "boolean" };
const specials: Record<string, Record<string, string>> = {
  text: { ...RUNE_PROPS, href: "string" },
  image: { ...frame, alt: "string", zoomable: "boolean" },
  video: { ...frame, ...playback, controls: "boolean", autoplay: "boolean" },
  audio: { ...media, ...playback, title: "string" },
  input: { ...sizes, key: "string | number", value: "string", placeholder: "string", size: "number", color: "string",
    onInput: '(event: {kind: "input"; value: string}) => void', onSubmit: '(event: {kind: "submit"; value: string}) => void' },
  icon: { name: "string", size: "number", color: "string" },
  glass: { ...sizes, blur: "number", gap: "number" },
  vector: { w: "number", h: "number", viewBox: "readonly [0, 0, number, number]", paths: "readonly RunePath[]" },
  picture: { w: "number", h: "number", viewBox: "readonly number[]", least: "number", accent: "string", art: "unknown" },
};
export const RUNE_REQUIRED_PROPS: Record<string, string[]> = { image: ["src"], video: ["src"], audio: ["src"], input: ["key"], icon: ["name"], vector: ["w", "h", "paths"] };
export const RUNE_ALLOWED_PROPS: Record<string, string[]> = { base: Object.keys(RUNE_PROPS) };
export const runePropTypes = (tag: string): Record<string, string> => specials[tag] ?? RUNE_PROPS;
for (const key of Object.keys(specials)) RUNE_ALLOWED_PROPS[key] = Object.keys(specials[key]!);


// These are ordinary functions that return Rune nodes, not extra primitives.
// The type checker and view_kit read their signatures from the same table.
export const RUNE_CONTROLS = {
  Choices: '(props: { options: readonly string[]; onPick: (option: string) => void; selected?: string; id?: string }): JSX.Element',
  Slider: '(props: { label: string; value: number; onChange: (n: number) => void; min?: number; max?: number; step?: number; prefix?: string; suffix?: string; show?: string; ticks?: readonly string[] }): JSX.Element',
  Stepper: '(props: { label: string; value: number; onChange: (n: number) => void; min?: number; max?: number; step?: number; prefix?: string; suffix?: string }): JSX.Element',
  Play: '(props: { children: (t: number) => JSX.Element; id?: string; seconds?: number; loop?: boolean; label?: string }): JSX.Element',
  Svg: ': ((props: any) => JSX.Element) & Record<string, (props: any) => JSX.Element>',
  Checklist: '(props: { id: string; items: readonly string[] }): JSX.Element',
  Cards: '(props: { items: readonly RuneItem[] }): JSX.Element',
  List: '(props: { items: readonly RuneItem[] }): JSX.Element',
  Split: '(props: { data: Record<string, number>; prefix?: string; suffix?: string; tones?: Record<string, RuneTone> }): JSX.Element',
  Bars: '(props: { data: Record<string, number>; prefix?: string; suffix?: string; color?: string; mark?: string }): JSX.Element',
  Pie: '(props: { data: Record<string, number>; prefix?: string; suffix?: string }): JSX.Element',
  Line: '(props: { data: Record<string, number>; prefix?: string; suffix?: string }): JSX.Element',
  Flow: '(props: { steps: readonly (string | readonly (string | number | null)[])[]; at?: number | string }): JSX.Element',
  Table: '(props: { rows: readonly (readonly (string | number | boolean | null)[])[]; head?: readonly string[]; total?: boolean }): JSX.Element',
  value: '<T>(id: string, initial: T): [T, (next: T) => Promise<void>]',
};