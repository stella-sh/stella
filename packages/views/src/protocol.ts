// The contract between a view's program (running in a PsychoScript live run) and the host that
// renders it. Every platform's host (Rune desktop, web, mobile) speaks exactly this; the program
// side is `runtime/runtime.js`. Change it here and in the runtime together, and raise
// VIEW_PROTOCOL when either side changes shape.

import type { ViewZone } from "./zone";

export const VIEW_PROTOCOL = 1;

/** A host node: what renderers draw. Text children are plain strings. */
export type ViewNode = {
  /** Node type, one of VIEW_NODE_TYPES. */
  t: ViewNodeType;
  /** The author's `key`, when given. */
  k?: string | number;
  /** Props, JSON only (handlers are in `h`). */
  p?: Record<string, unknown>;
  /** Handlers: prop name → handler id, delivered back as `{ t: "event", h, v }`. */
  h?: Record<string, number>;
  c?: ViewChild[];
};
export type ViewChild = ViewNode | string;

export const VIEW_NODE_TYPES = [
  // layout
  "Column", "Row", "Stack", "Grid", "Scroll", "Spacer", "Divider", "Pressable",
  // content
  "Text", "Markdown", "Image", "Icon", "Code", "Video", "Audio",
  // inputs
  "Button", "TextField", "Checkbox", "Switch", "Slider", "Select", "Segmented", "DatePicker",
  // structure
  "Tabs", "Disclosure", "Modal", "Table", "List", "Chart", "Sparkline", "Map", "Canvas", "Progress",
] as const;
export type ViewNodeType = (typeof VIEW_NODE_TYPES)[number];

/** Everything `import … from "@stella/view"` can name (runtime/runtime.js `api`); types aside. */
export const VIEW_MODULE_EXPORTS = [
  ...VIEW_NODE_TYPES,
  "h", "createElement", "Fragment", "createContext", "memo",
  "useState", "useReducer", "useEffect", "useLayoutEffect", "useMemo", "useCallback", "useRef", "useContext",
  "useStorage", "useData", "useViewport", "useTheme", "useFrame", "useInterval", "useKey",
  "stella", "MapView", "moveItem",
] as const;

/** The rest of React's API, which the runtime gives views too ("@stella/view" and "react" export them). */
export const VIEW_REACT_EXTRAS = [
  "Children", "cloneElement", "isValidElement", "forwardRef", "StrictMode", "Suspense", "Profiler",
  "useId", "useTransition", "startTransition", "useDeferredValue", "useInsertionEffect", "useImperativeHandle",
  "useSyncExternalStore", "useDebugValue", "version",
] as const;

/** useState/useReducer values by component path, then by hook signature (kind, binding, initial value). */
export type ViewHookState = Record<string, Record<string, unknown>>;

/** Program → host posts. */
export type ViewPost =
  | { t: "render"; rev: number; tree: ViewChild | null; keys?: string[]; drop?: number[] }
  | { t: "canvas"; rev: number; c: Array<[number, unknown]> }
  | { t: "call"; id: number; m: ViewCallMethod; a: unknown[] }
  | { t: "frame" }
  | { t: "log"; level: "log" | "info" | "warn" | "error" | "debug"; text: string }
  | { t: "error"; phase: "render" | "event" | "effect" | "timer" | "main"; message: string; stack?: string }
  | { t: "state"; hooks: ViewHookState }
  | { t: "title"; title: string };

/** Host → program messages. */
export type ViewMessage =
  | { t: "event"; h: number; v?: unknown }
  | { t: "frame"; time: number; dt: number }
  | { t: "reply"; id: number; ok: boolean; v?: unknown; e?: string }
  /** Partial progress of a call still running (a streaming `ask`), before its `reply`. */
  | { t: "progress"; id: number; v: unknown }
  | { t: "viewport"; width: number; height: number }
  | { t: "theme"; theme: ViewTheme }
  | { t: "data"; data: unknown }
  | { t: "storage"; key: string; value: unknown }
  | { t: "key"; chord: string; key: string }
  | { t: "save" };

export type ViewTheme = { dark: boolean; accent: string; platform: "desktop" | "web" | "ios" | "android" };

/** What a run starts with (the program's `__input()`). */
export type ViewInput = {
  protocol: number;
  viewport: { width: number; height: number };
  theme: ViewTheme;
  /** The view's saved key-value storage. */
  storage: Record<string, unknown>;
  /** The view's data file, when it has one. */
  data: unknown;
  /** Hook state from the run this one replaces (hot swap). */
  restore?: ViewHookState;
  /** What the host's renderer can do beyond the basics (VIEW_HOST_FEATURES). */
  features?: ViewHostFeature[];
  /**
   * Debug: the runtime renders every keyed row in full and checks that its row memo would have answered with the very
   * nodes and handlers the full render made, logging an error for each row where it wouldn't.
   */
  memoCheck?: boolean;
  /** The host's time zone, which the view's dates are formatted in (a phone's VM can't read the device's; zone.ts). */
  zone?: ViewZone;
};

/**
 * Optional renderer abilities a host declares in `ViewInput.features`.
 * - `listWindows`: a List node may carry only some rows (`rows` from `rowStart`, of `count`) and an
 *   `onVisibleRows` handler; the renderer reports `{ first, last }` (item indices, `last` inclusive)
 *   as the user scrolls, and the program renders the rows around them. Without it every row comes.
 * - `treeRefs`: unchanged subtrees may be tagged `$d: id` on first send and referenced as `{ $r: id }`
 *   on subsequent renders (with `drop: id[]` when discarded), avoiding re-serializing static trees.
 * - `canvasPatch`: Canvas nodes carry a stable `$c` id and frames that change only Canvas draw
 *   commands post `{ t: "canvas", rev, c: [[id, commands], ...] }` instead of the full tree.
 * - `compactCanvas`: Canvas `commands` may use the compact packed encoding (`@stella/views/canvas`).
 */
export const VIEW_HOST_FEATURES = ["listWindows", "treeRefs", "canvasPatch", "compactCanvas"] as const;
export type ViewHostFeature = (typeof VIEW_HOST_FEATURES)[number];

/** Every host capability a program can call (`stella.*` in the authoring API). */
export const VIEW_CALL_METHODS = [
  "storage.set", "storage.remove", "storage.clear",
  "fetch",
  "clipboard.writeText", "clipboard.readText",
  "openUrl", "notify", "haptic", "share",
  "pickFile", "saveFile", "file.read", "keepFile", "removeFile",
  "sound.play",
  "ask", "send",
  "location",
  // A local desktop App's own (desktop only): its helper's URL.
  "helper.url",
  // Folders the user picked for the view, jailed to them (`@stella/views/folders`): pick one, the ones it was given, and the work inside one.
  "pickFolder", "folders", "folder",
  // The microphone (`@stella/views/recording`): a recording runs as one call whose progress carries its levels; `record.control` pauses, resumes, stops or cancels it.
  "record", "record.control",
  // Speech to text of a recording or an audio file, through Stella's own dictation.
  "transcribe",
] as const;
export type ViewCallMethod = (typeof VIEW_CALL_METHODS)[number];

/** Budgets every host runs views with. */
export const VIEW_LIMITS = {
  /** Longest a program may compute without waiting on its host. */
  sliceBudgetMs: 100,
  maxHeapBytes: 64 * 1024 * 1024,
  /** Biggest view source the hosts accept. */
  maxSourceBytes: 1024 * 1024,
} as const;
