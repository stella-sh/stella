// Stella Views authoring API. A view is one `.view.tsx` file that `export default`s its root
// component; it runs natively on every device (no browser, no server) and updates live when its
// file changes. Import everything from "@stella/view" (or "react" for the hooks).
//
// Colours take theme names ("text", "muted", "accent", "danger", "success", "warning",
// "surface", "subtle", "border") or any CSS colour ("#1e88e5", "rgb(…)", "oklch(…)").
// Sizes are points; "full" fills the parent; "50%" is a fraction of it. Spacing, radius and text
// and icon sizes also take the web's t-shirt scale (xs, sm, md, lg, xl, 2xl), weights take their
// names (normal, medium, semibold, bold), and a few props take the name the web gives them too.

declare module "@stella/view" {
  export type Key = string | number;
  export type Child = Element | string | number | boolean | null | undefined | Child[];
  export interface Element {
    readonly $$v: 1;
    readonly type: unknown;
    readonly props: unknown;
    readonly key: Key | null;
  }
  export type Component<P = {}> = (props: P) => Child;
  /** Props every kit element takes besides its own (empty here; types/habits.d.ts adds React's). */
  export interface HostHabits {}
  export type HostComponent<P> = { readonly $$host: string; (props: P & HostHabits): Element };

  export type Color = "text" | "muted" | "accent" | "danger" | "success" | "warning" | "surface" | "subtle" | "border" | (string & {});
  export type Size = number | "full" | "fit" | `${number}%`;
  /** The t-shirt scale. */
  export type Scale = "xs" | "sm" | "md" | "lg" | "xl" | "2xl";
  /** Points, or a step of the scale: xs 4, sm 8, md 12, lg 16, xl 24, 2xl 32. */
  export type Space = number | Scale;
  export type Padding = Space | [vertical: Space, horizontal: Space] | [top: Space, right: Space, bottom: Space, left: Space];
  export type IconName = string;

  export type BoxProps = {
    key?: Key;
    children?: Child;
    gap?: Space;
    padding?: Padding;
    align?: "start" | "center" | "end" | "stretch" | "baseline";
    justify?: "start" | "center" | "end" | "between" | "around" | "evenly";
    wrap?: boolean;
    /** Share of the free room along the parent's direction: `grow` alone is a share of 1, a number that share (two `grow` Columns in a Row split it evenly). */
    grow?: number | boolean;
    shrink?: number;
    width?: Size;
    height?: Size;
    minWidth?: Size;
    maxWidth?: Size;
    minHeight?: Size;
    maxHeight?: Size;
    aspect?: number;
    background?: Color;
    /** A step of the scale, "full", "none" or points. */
    radius?: Scale | "full" | "none" | number;
    /** true draws a hairline in the theme's border colour. */
    border?: boolean | Color;
    shadow?: "sm" | "md" | "lg";
    opacity?: number;
    hidden?: boolean;
    /** Animate layout and prop changes on a spring. */
    animate?: boolean;
    /** Entry and exit animations. */
    enter?: "fade" | "rise" | "drop" | "scale" | "pop" | "slide";
    exit?: "fade" | "rise" | "drop" | "scale" | "pop" | "slide";
    tooltip?: string;
  };

  /** Children top to bottom. */
  export const Column: HostComponent<BoxProps>;
  /** Children left to right. */
  export const Row: HostComponent<BoxProps>;
  /** Children layered on top of each other, the first at the back. */
  export const Stack: HostComponent<BoxProps>;
  /** A grid of `columns` equal columns; children fill it row by row. */
  export const Grid: HostComponent<BoxProps & { columns: number }>;
  /** A scrolling area; give it a height (or let it grow in a bounded parent). */
  export const Scroll: HostComponent<BoxProps & { horizontal?: boolean; stickToBottom?: boolean }>;
  /** Flexible empty space (or `size` points of it). */
  export const Spacer: HostComponent<{ key?: Key; size?: Space }>;
  export const Divider: HostComponent<{ key?: Key; vertical?: boolean }>;
  export type DragEvent = { phase: "start" | "move" | "end"; dx: number; dy: number; x: number; y: number };
  /** A box that takes presses, hovers and drags. */
  export const Pressable: HostComponent<
    BoxProps & {
      onPress?: () => void;
      onDoublePress?: () => void;
      onLongPress?: () => void;
      onHover?: (inside: boolean) => void;
      onDrag?: (event: DragEvent) => void;
      cursor?: "pointer" | "grab" | "grabbing" | "crosshair" | "text" | "default";
      disabled?: boolean;
      /** Fill while hovered / pressed. */
      hoverBackground?: Color;
      pressBackground?: Color;
      /** What assistive tech calls it (its text otherwise); give one when it shows only an icon. */
      label?: string;
    }
  >;

  export type TextStyle = {
    variant?: "display" | "title" | "heading" | "subheading" | "body" | "label" | "caption" | "mono";
    /** Points, or a step of the scale for the variant of that size: xs and sm caption, md body, lg subheading, xl heading, 2xl title. */
    size?: number | Scale;
    weight?: 400 | 500 | 600 | 700 | "normal" | "medium" | "semibold" | "bold";
    color?: Color;
    /** The same as `color`. */
    tone?: Color;
    /** left and right are start and end. */
    align?: "start" | "center" | "end" | "left" | "right";
    italic?: boolean;
    underline?: boolean;
    strike?: boolean;
    /** Clamp to this many lines, with an ellipsis. */
    lines?: number;
    selectable?: boolean;
    /** Monospaced digits and letters. */
    mono?: boolean;
  };
  /** Text. Nest `<Text>` inside `<Text>` for bold, coloured or linked runs (`href`: an https:// page, or a Drive file as `stella://drive/<path>`, opened in Stella's file preview). */
  export const Text: HostComponent<{ key?: Key; children?: Child; href?: string } & TextStyle & Pick<BoxProps, "grow" | "width" | "maxWidth" | "hidden">>;
  /** Markdown: headings, lists, tables, code, links. */
  export const Markdown: HostComponent<{ key?: Key; children: string; selectable?: boolean }>;
  /** An image from an https URL or a data: URI. */
  export const Image: HostComponent<
    Pick<BoxProps, "key" | "width" | "height" | "maxWidth" | "maxHeight" | "aspect" | "radius" | "border"> & {
      src: string;
      alt?: string;
      fit?: "cover" | "contain";
      /** Opens full size on press, with pinch and scroll zoom. On by default, except inside a Pressable or below 96 pt; `false` turns it off. */
      zoomable?: boolean;
      /**
       * Sources this Image may show next (the other side of a before/after, the next slide, another tab's picture): loaded
       * and decoded in the background, so moving `src` to one draws it at once. Up to 16.
       */
      preload?: string[];
    }
  >;
  /** One of Stella's icons (Lucide names: "search", "check", "chevron-right", "play", "plus", "x", …). */
  export const Icon: HostComponent<{ key?: Key; name: IconName; /** Points, or a step of the scale: xs 12, sm 14, md 16, lg 20, xl 24, 2xl 32. */ size?: number | Scale; color?: Color }>;
  /** Source code, monospaced and selectable. */
  export const Code: HostComponent<{ key?: Key; children: string; language?: string }>;
  /**
   * A video player with the controls every browser has, built in: play/pause, a timeline to
   * scrub, time, volume and mute, full screen, keys (Space/K, ←/→ 5 s, J/L 10 s, ↑/↓ volume,
   * M, F, 0–9) and a press on the picture to play or pause. 16:9 unless `aspect` or `height`.
   * `autoplay` always starts muted (the viewer unmutes). `controls={false}` is a bare picture
   * for a decorative clip (pair it with `autoplay muted loop`).
   */
  export const Video: HostComponent<Pick<BoxProps, "key" | "width" | "height" | "aspect" | "radius"> & { src: string; autoplay?: boolean; loop?: boolean; muted?: boolean; fit?: "cover" | "contain"; controls?: boolean }>;
  /** An audio player: play/pause, a timeline to scrub, time, volume and mute, keys. Sound never starts by itself: `autoplay` is ignored. */
  export const Audio: HostComponent<{ key?: Key; src: string; autoplay?: boolean; loop?: boolean; muted?: boolean; title?: string }>;
  /** A progress bar; leave out `value` for an ongoing activity. */
  export const Progress: HostComponent<{ key?: Key; value?: number; color?: Color; width?: Size }>;

  export const Button: HostComponent<{
    key?: Key;
    children?: Child;
    /** Its text, the same as children. */
    label?: string;
    variant?: "primary" | "secondary" | "ghost" | "danger";
    size?: "small" | "normal" | "large";
    icon?: IconName;
    iconRight?: IconName;
    disabled?: boolean;
    fullWidth?: boolean;
    tooltip?: string;
    onPress?: () => void;
  }>;
  export const TextField: HostComponent<{
    key?: Key;
    value: string;
    onChange?: (value: string) => void;
    /** Enter (Shift+Enter is a new line when multiline). */
    onSubmit?: (value: string) => void;
    placeholder?: string;
    label?: string;
    error?: string;
    multiline?: boolean;
    secure?: boolean;
    disabled?: boolean;
    autoFocus?: boolean;
    width?: Size;
    grow?: number | boolean;
  }>;
  export const Checkbox: HostComponent<{ key?: Key; checked: boolean; onChange?: (checked: boolean) => void; label?: string; disabled?: boolean }>;
  export const Switch: HostComponent<{ key?: Key; checked: boolean; onChange?: (checked: boolean) => void; label?: string; description?: string; disabled?: boolean }>;
  export const Slider: HostComponent<{ key?: Key; value: number; onChange?: (value: number) => void; min?: number; max?: number; step?: number; label?: string; disabled?: boolean; width?: Size }>;
  export type Option = string | { value: string; label: string };
  /** A calendar day "2026-11-29", or with `time` "2026-11-29T09:30" (local wall time, no zone). */
  export type DateString = string;
  export type DateRange = { start: DateString | null; end: DateString | null };
  /** A date field that opens a calendar. Values are calendar strings, so they mean the same day on every device and store as they are (`new Date(value)` reads them back). */
  export const DatePicker: HostComponent<
    {
      key?: Key;
      label?: string;
      placeholder?: string;
      /** Earliest and latest day that can be picked ("2026-01-01"). */
      min?: DateString | Date;
      max?: DateString | Date;
      disabled?: boolean;
      width?: Size;
      /** Show the calendar itself instead of a field (planners, habit trackers). */
      inline?: boolean;
    } & (
      | { range?: false; time?: false; value: DateString | Date | null; onChange?: (value: DateString) => void }
      /** Pick a day and a time: values read "2026-11-29T09:30". `minuteStep` spaces the times (15). */
      | { range?: false; time: true; minuteStep?: number; value: DateString | Date | null; onChange?: (value: DateString) => void }
      /** Pick a first and last day: `end` is null until the second press. */
      | { range: true; time?: false; value: DateRange | null; onChange?: (value: DateRange) => void }
    )
  >;
  export const Select: HostComponent<{ key?: Key; value: string; options: Option[]; onChange?: (value: string) => void; placeholder?: string; label?: string; disabled?: boolean; width?: Size }>;
  /** A row of mutually exclusive choices. */
  export const Segmented: HostComponent<{ key?: Key; value: string; options: Option[]; onChange?: (value: string) => void }>;

  /** A tab bar; render the selected panel yourself below it. */
  export const Tabs: HostComponent<{ key?: Key; value: string; onChange?: (value: string) => void } & ({ tabs: Option[] } | { /** The same as `tabs`. */ items: Option[] })>;
  /** A titled section that folds open and closed. */
  export const Disclosure: HostComponent<{ key?: Key; children?: Child; defaultOpen?: boolean; open?: boolean; onToggle?: (open: boolean) => void } & ({ title: string } | { /** The same as `title`. */ label: string })>;
  /** A dialog over the view (a bottom sheet on phones). Escape or a press outside calls onClose. */
  export const Modal: HostComponent<{ key?: Key; open: boolean; onClose?: () => void; title?: string; children?: Child; size?: "sm" | "md" | "lg" }>;
  export type TableColumn<Row> = {
    key: keyof Row & string;
    title: string;
    /** left and right are start and end. */
    align?: "start" | "center" | "end" | "left" | "right";
    /**
     * Points, or a share of the free width ("2fr"). Usually best left out: columns fit their values.
     * A column of short values (numbers, amounts, ranges with units, or `align` end or center) is
     * never narrower than its values on one line, whatever width it is given.
     */
    width?: number | `${number}fr`;
    format?: "number" | "currency" | "percent" | "date";
    /** ISO 4217 code for `format: "currency"` ("EUR", "JPY"); the user's local currency when left out. */
    currency?: string;
    sortable?: boolean;
  };
  /** A table that sizes its columns to their content, with a sticky header and sorting. */
  export function Table<Row extends Record<string, unknown>>(props: {
    key?: Key;
    columns: TableColumn<Row>[];
    rows: Row[];
    /** Custom cell content; return undefined to show the value. */
    renderCell?: (row: Row, column: TableColumn<Row>, index: number) => Child;
    onRowPress?: (row: Row, index: number) => void;
    /** Starting sort; the user can change it on sortable columns. */
    sort?: { key: string; direction: "asc" | "desc" };
    maxHeight?: Size;
    striped?: boolean;
  }): Element;
  /** A long list: only the rows on screen are drawn, however many items there are. */
  export function List<Item>(props: {
    key?: Key;
    items: Item[];
    renderItem: (item: Item, index: number) => Child;
    itemKey?: (item: Item, index: number) => Key;
    /**
     * Lets the user drag rows into a new order (a press and drag with a mouse, a long press then
     * drag on touch); called once on drop with where the row was and where it goes. Reorder
     * `items` yourself: `setItems((list) => moveItem(list, from, to))`. Give rows a stable `itemKey`.
     */
    onReorder?: (from: number, to: number) => void;
    /** Typical row height, for scrolling before rows are measured. */
    estimatedItemHeight?: number;
    gap?: Space;
    dividers?: boolean;
    height?: Size;
    grow?: number | boolean;
  }): Element;
  export type ChartType = "line" | "area" | "bar" | "pie" | "scatter";
  /**
   * A chart of `data` rows: `x` names the category or x field, `y` one or more series fields. With
   * no rows it draws an empty plot: say why yourself. Pointing at (or dragging a finger across) a
   * line, area, bar or scatter chart shows the exact values at that point.
   */
  export function Chart<Row extends Record<string, unknown>>(props: {
    key?: Key;
    type: ChartType;
    data: Row[];
    /** Bars run left to right, one row per category (long labels, rankings). Bar charts only. */
    horizontal?: boolean;
    /** Height in points; a horizontal bar chart is as tall as its rows when left out. */
    height?: number;
    stacked?: boolean;
    colors?: Color[];
    legend?: boolean;
    /** Value format for the axis and labels. */
    format?: "number" | "currency" | "percent";
    /** ISO 4217 code for `format: "currency"` ("EUR", "JPY"); the user's local currency when left out. */
    currency?: string;
    title?: string;
  } & (
    | { x: keyof Row & string }
    /** The same as `x`. */
    | { xKey: keyof Row & string }
  ) & (
    | { y: (keyof Row & string) | (keyof Row & string)[] }
    /** The same as `y`. */
    | { yKey: (keyof Row & string) | (keyof Row & string)[] }
    /** The same as `y`. */
    | { series: (keyof Row & string) | (keyof Row & string)[] }
  )): Element;

  /** A small inline trend line (or bars) with no axes, for stat cards, list rows and table cells. */
  export const Sparkline: HostComponent<{
    key?: Key;
    /** The values, or rows read at `y`. */
    data: number[] | Record<string, unknown>[];
    y?: string;
    type?: "line" | "area" | "bar";
    color?: Color;
    /** Points; 80 × 24 when left out ("full" fills the width). */
    width?: Size;
    height?: number;
    /** Fixed ends for the value scale (so several sparklines compare). */
    min?: number;
    max?: number;
  }>;

  export type LatLng = { lat: number; lng: number };
  export type MapMarker = {
    id?: Key;
    lat: number;
    lng: number;
    /** Shown beside the pin. */
    label?: string;
    color?: Color;
    /** A Lucide icon drawn in the pin. */
    icon?: IconName;
  };
  export type MapRegion = { center: LatLng; zoom: number };
  export type MapProps<M extends MapMarker = MapMarker> = {
    key?: Key;
    markers?: M[];
    /** A line through these points (a route, a run, a trip), or an encoded polyline string. */
    route?: LatLng[] | readonly (readonly number[])[] | string;
    routeColor?: Color;
    /** Where the map opens; by default it fits every marker and the route. */
    center?: LatLng;
    /** 1 (the world) to 18 (a street); 14 is a neighbourhood. */
    zoom?: number;
    /** A blue dot for where the user is: pass what `stella.location()` resolved, as it came. */
    userLocation?: LatLng | { latitude: number; longitude: number } | null;
    /** The marker drawn as chosen. */
    selected?: Key;
    /** "auto" follows light and dark mode; "streets" is the colourful street map. */
    basemap?: "auto" | "light" | "dark" | "streets";
    /** Points (280 when left out). */
    height?: Size;
    width?: Size;
    radius?: BoxProps["radius"];
    onMarkerPress?: (marker: M, index: number) => void;
    /** A press on the map itself, with the place pressed. */
    onPress?: (point: LatLng) => void;
    /** After the user pans or zooms. */
    onRegionChange?: (region: MapRegion) => void;
  };
  /**
   * An interactive street map: drag to pan, scroll, pinch or the buttons to zoom. It needs no key and
   * follows light and dark mode. Importing it hides the language's `Map` in that file: import
   * `MapView` (the same component) instead when the file also uses `new Map()`.
   */
  export const Map: HostComponent<MapProps>;
  export const MapView: HostComponent<MapProps>;

  export type Paint = { fill?: Color; stroke?: Color; width?: number; opacity?: number; cap?: "butt" | "round" | "square" };
  export type TextPaint = { color?: Color; size?: number; weight?: 400 | 500 | 600 | 700; align?: "start" | "center" | "end"; mono?: boolean };
  export interface Graphics {
    readonly width: number;
    readonly height: number;
    clear(color?: Color): Graphics;
    rect(x: number, y: number, w: number, h: number, paint?: Paint & { radius?: number }): Graphics;
    circle(cx: number, cy: number, r: number, paint?: Paint): Graphics;
    ellipse(cx: number, cy: number, rx: number, ry: number, paint?: Paint): Graphics;
    line(x1: number, y1: number, x2: number, y2: number, paint?: Paint): Graphics;
    /** SVG path data ("M0 0 L10 10 Z"). */
    path(d: string, paint?: Paint): Graphics;
    polyline(points: number[], paint?: Paint): Graphics;
    text(text: string, x: number, y: number, paint?: TextPaint): Graphics;
    image(src: string, x: number, y: number, w: number, h: number): Graphics;
    save(): Graphics;
    restore(): Graphics;
    translate(x: number, y: number): Graphics;
    rotate(radians: number): Graphics;
    scale(x: number, y?: number): Graphics;
    alpha(opacity: number): Graphics;
  }
  export type PointerEvent = { type: "down" | "move" | "up"; x: number; y: number };
  /** 2D drawing, redrawn only when the component renders: to animate, set state from `useFrame` (a ref changed there never redraws it). */
  export const Canvas: HostComponent<{
    key?: Key;
    width: number;
    height: number;
    draw: (g: Graphics) => void;
    onPointer?: (event: PointerEvent) => void;
    background?: Color;
    /** Scale to the parent's width, keeping the ratio. */
    fit?: boolean;
  }>;

  /** `list` with the item at `from` moved to `to` (a new array), for `List`'s `onReorder`. */
  export function moveItem<T>(list: readonly T[], from: number, to: number): T[];

  export const Fragment: unknown;
  export function createElement(type: unknown, props?: Record<string, unknown> | null, ...children: Child[]): Element;
  export function useState<S>(initial: S | (() => S)): [S, (next: S | ((prev: S) => S)) => void];
  export function useReducer<S, A>(reducer: (state: S, action: A) => S, initial: S): [S, (action: A) => void];
  export function useEffect(effect: () => void | (() => void), deps?: readonly unknown[]): void;
  export function useLayoutEffect(effect: () => void | (() => void), deps?: readonly unknown[]): void;
  export function useMemo<T>(make: () => T, deps: readonly unknown[]): T;
  export function useCallback<T extends (...args: never[]) => unknown>(fn: T, deps: readonly unknown[]): T;
  export function useRef<T>(initial: T): { current: T };
  export type Context<T> = { Provider: HostComponent<{ value: T; children?: Child }> };
  export function createContext<T>(defaultValue: T): Context<T>;
  export function useContext<T>(context: Context<T>): T;
  export function memo<P>(component: Component<P>, equal?: (a: P, b: P) => boolean): (props: P & { key?: Key }) => Element;

  /** A value saved with the view: it survives restarts and edits, and syncs to the user's devices. */
  export function useStorage<T>(key: string, initial: T): [T, (next: T | ((prev: T) => T)) => void];
  /** The view's data file (`name.data.json` beside `name.view.tsx`), live: it re-renders when the file changes. */
  export function useData<T = unknown>(): T | null;
  /** The space the view has, in points. Design narrow-first: phones are ~390 wide, Stella's side panel ~420. */
  export function useViewport(): { width: number; height: number };
  export function useTheme(): { dark: boolean; accent: string; platform: "desktop" | "web" | "ios" | "android" };
  /** Calls `fn(dt, time)` on every display frame while the component is mounted (milliseconds). Pass `active` false once nothing moves (a finished animation, a paused clock): the view then costs no frames until it is true again. */
  export function useFrame(fn: (dt: number, time: number) => void, active?: boolean): void;
  /** Calls `fn` every `ms` milliseconds; `null` pauses it. */
  export function useInterval(fn: () => void, ms: number | null): void;
  /** Keyboard shortcuts while the view has focus: "mod+k" (⌘ on macOS, Ctrl elsewhere), "Escape", "ArrowUp", "shift+Enter". */
  export function useKey(chords: string | string[], fn: (key: string) => void): void;

  export type FetchInit = { method?: string; headers?: Record<string, string>; body?: string };
  export type FetchResponse = { ok: boolean; status: number; statusText: string; headers: Record<string, string>; url: string; text(): Promise<string>; json<T = unknown>(): Promise<T> };
  /**
   * A file the user picked. Its facts are plain data, so it can go into `useStorage` as is (images
   * through their small `dataUrl`; keep big files and photos you store with `stella.keepFile`).
   */
  export type PickedFile = {
    name: string;
    /** "image/jpeg", "application/pdf", "text/csv"…; "" when the device can't tell. */
    type: string;
    /** Bytes. */
    size: number;
    /** Where it is on this computer (desktop only). */
    path?: string;
    /** The contents, for text files (CSV, JSON, Markdown, TXT, code, SVG…) up to 4 MB. */
    text?: string;
    /** Images: the size in pixels, upright. */
    width?: number;
    height?: number;
    /** Images: a JPEG copy as a data: URI, long edge `imageSize` (1024 by default, about 60–200 KB), for `<Image src={file.dataUrl} />`. */
    dataUrl?: string;
    /** The whole file (up to 16 MB), while the view stays open. */
    bytes(): Promise<Uint8Array>;
    /** The whole file as base64 (up to 16 MB), while the view stays open. */
    base64(): Promise<string>;
  };
  /** A file or folder inside a picked folder. */
  export type FolderEntry = {
    name: string;
    /** Where it is in the folder, names joined by "/" ("2024/beach.jpg"): what the folder's methods take. */
    path: string;
    kind: "file" | "folder";
    /** Bytes (0 for folders). */
    size: number;
    /** Last change and, where the system keeps it, creation, in epoch ms (`new Date(entry.modified)`). */
    modified: number;
    created?: number;
    /** The MIME type its name implies ("image/jpeg"); "" for folders and unknown kinds. */
    type: string;
    /** A link (symlink) to another entry inside the folder; `size`, `modified` and `kind` are what it leads to. */
    link?: boolean;
  };
  /** One path of `folder.remove([...])`. `noTrash`: there's no Trash or Recycle Bin that can take it (a USB stick, SD card, network drive or other disk, or too big for the Recycle Bin), so it was left where it is. */
  export type FolderRemoveResult = { path: string; ok: true } | { path: string; ok: false; error: string; noTrash?: boolean };
  /**
   * A folder the user picked for the view (`stella.pickFolder()`). Its methods reach only inside it: every path is
   * relative to the folder ("notes/todo.md"; "" is the folder itself), and ".." or absolute paths are refused.
   * `id` and `name` are plain data; get the folder back after a restart with `stella.folders()`.
   */
  export type Folder = {
    readonly id: string;
    readonly name: string;
    /** Where it is on this computer (desktop only), to show the user. */
    readonly path?: string;
    /** What a folder inside holds ("" or nothing: the folder itself). `recursive` walks every folder below (folders first, up to `max`, 5,000 by default); `hidden` includes dot files. */
    list(path?: string, options?: { recursive?: boolean; max?: number; hidden?: boolean }): Promise<FolderEntry[]>;
    list(options: { recursive?: boolean; max?: number; hidden?: boolean }): Promise<FolderEntry[]>;
    /** One entry, or null when nothing is there. */
    stat(path: string): Promise<FolderEntry | null>;
    exists(path: string): Promise<boolean>;
    /** A file's text (UTF-8, up to 16 MB). */
    readText(path: string): Promise<string>;
    /** A file's bytes (up to 16 MB). */
    readBytes(path: string): Promise<Uint8Array>;
    /** A file as a picked file: `dataUrl`, `width` and `height` for images (`imageSize` long edge), `text` for text; it works with <Image>, `ask`, `keepFile`, `saveFile` and `transcribe`. */
    file(path: string, options?: { imageSize?: number }): Promise<PickedFile>;
    /** Creates or replaces a file (and the folders it needs). */
    writeText(path: string, text: string): Promise<FolderEntry>;
    /** Creates or replaces a file with bytes, a data: URL, a picked file or a recording (any size). */
    writeBytes(path: string, content: Uint8Array | PickedFile | RecordedAudio | string): Promise<FolderEntry>;
    /** Makes a folder (and the ones above it). */
    mkdir(path: string): Promise<FolderEntry>;
    /** Moves or renames a file or folder inside the folder; refuses to replace one unless `overwrite`. */
    move(from: string, to: string, options?: { overwrite?: boolean }): Promise<FolderEntry>;
    /** The same as `move`. */
    rename(from: string, to: string, options?: { overwrite?: boolean }): Promise<FolderEntry>;
    copy(from: string, to: string, options?: { overwrite?: boolean }): Promise<FolderEntry>;
    /**
     * Moves a file or folder to the system's Trash or Recycle Bin (the user can put it back); not in a browser, which has
     * no Trash. What can't go there is left where it is (the call fails; in a list its result says `noTrash`): ask the
     * person before passing `permanently`, which deletes for good. A list (up to 1,000 paths) is one call, and its
     * results come back in the same order.
     */
    remove(path: string, options?: { permanently?: boolean }): Promise<void>;
    remove(paths: string[], options?: { permanently?: boolean }): Promise<FolderRemoveResult[]>;
  };
  /** A finished recording: a WAV file (16 kHz mono) for <Audio src>, `keepFile`, `saveFile`, a folder's `writeBytes` or `transcribe`. */
  export type RecordedAudio = PickedFile & {
    /** Plays in <Audio> while Stella runs; keep it (`keepFile` or a folder) to have it later. */
    src: string;
    /** Seconds. */
    duration: number;
    /** Why it ended early (the microphone went away); what was recorded until then is here. */
    interrupted?: string;
  };
  export type Recorder = {
    readonly state: "recording" | "paused" | "stopped";
    /** Milliseconds recorded so far (pauses not counted). */
    readonly ms: number;
    pause(): Promise<void>;
    resume(): Promise<void>;
    /** Ends it: resolves with the audio. */
    stop(): Promise<RecordedAudio | null>;
    /** Ends it and throws the audio away. */
    cancel(): Promise<void>;
    /** Resolves when it ends any way (`stop`, `cancel`, `maxSeconds`): the audio, or null after a cancel. */
    readonly done: Promise<RecordedAudio | null>;
  };
  export type RecordOptions = {
    /** The loudness, 0–1, about 20 times a second while it records: draw a waveform or level meter from it. */
    onLevel?: (level: number, ms: number) => void;
    onState?: (state: "recording" | "paused" | "stopped") => void;
    /** Stops by itself after this long (4 hours at most). */
    maxSeconds?: number;
  };
  /** What `transcribe` heard: the text, and segments timed in seconds from the start. */
  export type Transcript = { text: string; segments: Array<{ start: number; end: number; text: string }> };
  export type PickFileOptions = {
    /** What may be picked: "image/*" (the photo library on phones), ".csv", "application/pdf", or a list. */
    accept?: string | string[];
    /** Long edge of an image's `dataUrl`, 32–2048 points. */
    imageSize?: number;
  };
  /** A file kept in the user's Stella Drive: `src` shows in `<Image>` on all their devices and survives restarts. */
  export type KeptFile = { src: string; name: string; type: string; size: number; width?: number; height?: number };
  /** What `saveFile` and `keepFile` take: text, a data: URI, bytes, a picked file, or any value (saved as JSON). */
  export type FileContent = string | Uint8Array | PickedFile | object;
  /**
   * The JSON `ask` replies with: a shape (`{ total: "number", items: [{ name: "string", price: "number" }],
   * note: "string?" }`; a list of strings is a choice of one, "a|b" either type, a trailing "?" may be
   * missing, any other string describes a string field) or a JSON Schema.
   */
  export type AskSchema = Record<string, unknown>;
  /** An image `ask` looks at: a picked file, a kept file's `src`, a data: URI, an https URL or bytes. */
  export type AskImage = PickedFile | KeptFile | string | Uint8Array;
  export type AskOptions = {
    /** Instructions that frame the request (role, tone, format). */
    system?: string;
    /** Up to 6 images (5 MB each) for the model to look at. */
    images?: AskImage | AskImage[];
    /** Called as the reply grows: all of it so far, the new piece, and with a schema the JSON parsed so far. */
    onStream?: (text: string, delta: string, partial?: any) => void;
    /** Called with each new piece of the reply. */
    onDelta?: (delta: string, text: string) => void;
  };
  /** Built-in sounds, all made on the device (no files). */
  export type SoundName = "chime" | "bell" | "click" | "tap" | "tick" | "pop" | "success" | "complete" | "notify" | "error" | "warning" | "alarm" | "start" | "stop";
  /** A note: `{ note: "C5" }` or `{ frequency: 440 }`, `duration` and `at` in seconds. */
  export type SoundNote = {
    note?: string;
    frequency?: number;
    /** Slide to this note or frequency over the note. */
    to?: string | number;
    /** Seconds (0.25 by default). */
    duration?: number;
    /** Seconds from the start; in a list, notes without `at` play one after another. */
    at?: number;
    wave?: "sine" | "triangle" | "square" | "sawtooth";
    /** 0–1. */
    volume?: number;
    attack?: number;
    release?: number;
    /** Rings out like a struck bell instead of holding. */
    ring?: boolean;
  };
  export type Sound = SoundName | string | number | SoundNote | Array<SoundName | string | number | SoundNote>;

  /** What the device can do for the view. Each call is a Promise. */
  export const stella: {
    storage: {
      get<T = unknown>(key: string): T | undefined;
      set(key: string, value: unknown): Promise<void>;
      remove(key: string): Promise<void>;
      keys(): string[];
      clear(): Promise<void>;
    };
    /** HTTPS straight from the device, without CORS. Public internet only, plus 127.0.0.1 in a desktop App with a helper. */
    fetch(url: string, init?: FetchInit): Promise<FetchResponse>;
    /** A desktop App with a helper (the view tool's `helper`): its URL, `http://127.0.0.1:<port>`, once it listens. */
    helper(): Promise<string>;
    /**
     * A folder the user picks (from a press; desktop and Chromium browsers), or null if cancelled: list, read,
     * write, move and trash files inside it, and nowhere else. The view keeps it: `folders()` gives it back later.
     */
    pickFolder(): Promise<Folder | null>;
    /** The folders the user already picked for this view, newest first (desktop keeps them across restarts). */
    folders(): Promise<Folder[]>;
    /**
     * Records from the microphone (from a press): resolves once it records. `stop()` gives the audio.
     * `onLevel` drives a live waveform. One recording at a time.
     */
    record(options?: RecordOptions): Promise<Recorder>;
    /** Speech to text through Stella's own dictation (no setup): a recording, a picked or folder file, a kept file or its `src`, an https link, or bytes (WAV; MP3, M4A and others where the device can convert them). */
    transcribe(audio: RecordedAudio | PickedFile | KeptFile | Uint8Array | ArrayBuffer | string): Promise<Transcript>;
    /** Both need the user's press in the view: `readText` within 10 s of it, `writeText` within a minute (a copy may wait on an `ask`). */
    clipboard: { writeText(text: string): Promise<void>; readText(): Promise<string> };
    /** Opens a web, mail or phone link: one per press, within 10 s of it. */
    openUrl(url: string): Promise<void>;
    /** Works once the user has pressed something in the view (a timer they started notifies when it ends); 6 a minute. */
    notify(title: string, options?: { body?: string }): Promise<void>;
    haptic(kind?: "light" | "medium" | "heavy" | "success" | "warning" | "error" | "selection"): Promise<void>;
    /** One per press, within 10 s of it. */
    share(content: { text?: string; url?: string; title?: string }): Promise<void>;
    /** Opens the device's picker; null if cancelled. Images come with `width`, `height` and a `dataUrl` preview. */
    pickFile(options?: PickFileOptions & { multiple?: false }): Promise<PickedFile | null>;
    pickFile(options: PickFileOptions & { multiple: true }): Promise<PickedFile[]>;
    /** Several files at once (`max`, up to 30); empty if cancelled. */
    pickFiles(options?: PickFileOptions & { max?: number }): Promise<PickedFile[]>;
    /** Saves text, JSON, bytes, a data: URI or a picked file where the user picks; resolves with the path (or name), or null if cancelled. */
    saveFile(name: string, content: FileContent, options?: { type?: string }): Promise<string | null>;
    /**
     * Keeps a file in the user's Stella Drive (Views/<view title>/), for photos and files a view stores:
     * put the returned `src` in `useStorage`, not the file. `imageSize` shrinks an image first (long edge).
     */
    keepFile(content: FileContent, options?: { name?: string; imageSize?: number; type?: string }): Promise<KeptFile>;
    /** Deletes a file `keepFile` kept, by its `src`. */
    removeFile(src: string | KeptFile): Promise<void>;
    /**
     * Plays a short sound made on the device: `stella.sound.play("success")`, a note
     * (`{ note: "A5", duration: 0.3 }`) or a tune (a list of notes). It follows the device's mute and
     * silent switch and never throws; `stella.sound("chime")` works too.
     */
    sound: ((sound?: Sound, options?: { volume?: number }) => Promise<void>) & { play(sound?: Sound, options?: { volume?: number }): Promise<void> };
    /**
     * Asks Stella's language model; resolves with its reply text, or with parsed, checked JSON when
     * given a `schema`. `images` lets it see photos. `onStream` gets the reply as it is written.
     */
    ask<T = any>(prompt: string, options: AskOptions & { schema: AskSchema }): Promise<T>;
    ask(prompt: string, options?: AskOptions | string): Promise<string>;
    /** Sends a message to the conversation the view belongs to, marked as from the view. Call it from a press, submit or key handler: one message per press, within 10 s of it (it rejects otherwise, and past 6 a minute). */
    send(message: string): Promise<void>;
    /** Where the user is, from a press in the view (within 10 s of it): a "Use my location" button, not on open. */
    location(): Promise<{ latitude: number; longitude: number; accuracy: number } | null>;
    readonly platform: "desktop" | "web" | "ios" | "android";
  };
}

declare module "react" {
  export * from "@stella/view";
}

declare namespace JSX {
  type Element = import("@stella/view").Element;
  interface ElementChildrenAttribute {
    children: {};
  }
  interface IntrinsicAttributes {
    key?: import("@stella/view").Key;
  }
  interface IntrinsicElements {}
}

// Globals a view has besides the language's own (Math, JSON, Date, Map, Promise, …).
declare const console: { log(...a: unknown[]): void; info(...a: unknown[]): void; warn(...a: unknown[]): void; error(...a: unknown[]): void; debug(...a: unknown[]): void };
declare function setTimeout(fn: (...args: unknown[]) => void, ms?: number, ...args: unknown[]): number;
declare function clearTimeout(id: number | undefined): void;
declare function setInterval(fn: () => void, ms?: number): number;
declare function clearInterval(id: number | undefined): void;
declare function requestAnimationFrame(fn: (time: number) => void): number;
declare function cancelAnimationFrame(id: number): void;
