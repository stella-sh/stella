export const VIEW_PROTOCOL = 1;

export type ViewNode = {
  t: ViewNodeType;
  k?: string | number;
  p?: Record<string, unknown>;
  h?: Record<string, number>;
  c?: ViewChild[];
};
export type ViewChild = ViewNode | string;

export const VIEW_NODE_TYPES = [
  "Column", "Row", "Stack", "Grid", "Scroll", "Spacer", "Divider", "Pressable",
  "Text", "Markdown", "Image", "Icon", "Code", "Video", "Audio",
  "Button", "TextField", "Checkbox", "Switch", "Slider", "Select", "Segmented", "DatePicker",
  "Tabs", "Disclosure", "Modal", "Table", "List", "Chart", "Sparkline", "Map", "Canvas", "Progress",
] as const;
// Rune is a wire node, not a legacy kit component or auto-import.
export type ViewNodeType = (typeof VIEW_NODE_TYPES)[number] | "Rune";

export const VIEW_MODULE_EXPORTS = [
  ...VIEW_NODE_TYPES,
  "h", "createElement", "Fragment", "createContext", "memo",
  "useState", "useReducer", "useEffect", "useLayoutEffect", "useMemo", "useCallback", "useRef", "useContext",
  "useStorage", "useData", "useViewport", "useTheme", "useFrame", "useInterval", "useKey",
  "stella", "MapView", "moveItem",
] as const;

export const VIEW_REACT_EXTRAS = [
  "Children", "cloneElement", "isValidElement", "forwardRef", "StrictMode", "Suspense", "Profiler",
  "useId", "useTransition", "startTransition", "useDeferredValue", "useInsertionEffect", "useImperativeHandle",
  "useSyncExternalStore", "useDebugValue", "version",
] as const;

export type ViewHookState = Record<string, Record<string, unknown>>;

export type ViewPost =
  | { t: "render"; rev: number; tree: ViewChild | null; keys?: string[]; drop?: number[] }
  | { t: "canvas"; rev: number; c: Array<[number, unknown]> }
  | { t: "call"; id: number; m: ViewCallMethod; a: unknown[]; press?: number }
  | { t: "frame" }
  | { t: "log"; level: "log" | "info" | "warn" | "error" | "debug"; text: string }
  | { t: "error"; phase: "render" | "event" | "effect" | "timer" | "main"; message: string; stack?: string }
  | { t: "state"; hooks: ViewHookState }
  | { t: "title"; title: string };

export type ViewMessage =
  | { t: "event"; h: number; v?: unknown; press?: number }
  | { t: "frame"; time: number; dt: number }
  | { t: "reply"; id: number; ok: boolean; v?: unknown; e?: string }
  | { t: "progress"; id: number; v: unknown }
  | { t: "viewport"; width: number; height: number }
  | { t: "theme"; theme: ViewTheme }
  | { t: "data"; data: unknown }
  | { t: "storage"; key: string; value: unknown }
  | { t: "key"; chord: string; key: string }
  | { t: "save" };

export type ViewTheme = { dark: boolean; accent: string; platform: "desktop" | "web" | "ios" | "android" };

export type ViewInput = {
  protocol: number;
  kind?: "app" | "view";
  viewport: { width: number; height: number };
  theme: ViewTheme;
  storage: Record<string, unknown>;
  data: unknown;
  restore?: ViewHookState;
  features?: ViewHostFeature[];
  memoCheck?: boolean;
};

export const VIEW_HOST_FEATURES = ["listWindows", "treeRefs", "canvasPatch", "compactCanvas"] as const;
export type ViewHostFeature = (typeof VIEW_HOST_FEATURES)[number];

export const VIEW_CALL_METHODS = [
  "storage.set", "storage.remove", "storage.clear",
  "fetch",
  "clipboard.writeText", "clipboard.readText",
  "openUrl", "notify", "haptic", "share",
  "pickFile", "saveFile", "file.read", "keepFile", "removeFile",
  "sound.play",
  "ask", "send",
  "location",
  "helper.url",
  "pickFolder", "folders", "folder",
  "record", "record.control",
  "transcribe",
] as const;
export type ViewCallMethod = (typeof VIEW_CALL_METHODS)[number];

/** Whether a run ended because it computed past its limit (views.rs and web/views/view-worker.ts word it alike). */
export const isComputeLimitExit = (message: string | undefined): boolean => /computed for more than \d+ ms without waiting/u.test(message ?? "");

export const VIEW_LIMITS = {
  sliceBudgetMs: 100,
  /** The limit for the one more try a run gets when it hit `sliceBudgetMs` before it drew anything. */
  firstDrawRetrySliceMs: 2000,
  maxHeapBytes: 64 * 1024 * 1024,
  maxSourceBytes: 1024 * 1024,
  maxProgramBytes: 2 * 1024 * 1024,
} as const;
