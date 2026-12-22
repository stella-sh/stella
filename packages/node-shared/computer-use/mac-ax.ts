export type Rect = {
  x: number;
  y: number;
  width: number;
  height: number;
};

export type Screenshot = {
  frame?: Rect;
  mimeType: string;
  data: string;
  path?: string | null;
  widthPx?: number | null;
  heightPx?: number | null;
  byteCount?: number | null;
  captureMethod?: string | null;
  exactWindowMatch?: boolean | null;
  occludedRectFallback?: boolean | null;
  treeRevision?: number | null;
  reliableFinalFrame?: boolean | null;
};

export type SnapshotNode = {
  index?: number | null;
  ref?: string | null;
  role: string;
  subrole?: string | null;
  title?: string | null;
  description?: string | null;
  value?: string | null;
  valueDigest?: string | null;
  valueType?: string | null;
  settable?: boolean | null;
  details?: string | null;
  help?: string | null;
  identifier?: string | null;
  url?: string | null;
  enabled?: boolean | null;
  focused?: boolean | null;
  selected?: boolean | null;
  expanded?: boolean | null;
  placeholder?: string | null;
  frame?: Rect | null;
  actions: string[];
  children: SnapshotNode[];
};

type OverlayEntry = {
  frame?: Rect | null;
};

export type SnapshotDocument = {
  ok: boolean;
  appName: string;
  bundleId?: string | null;
  pid: number;
  windowTitle?: string | null;
  windowFrame?: Rect | null;
  windowId?: number | null;
  // Front to back, including the base window, even without a screenshot.
  surfaces?: { windowId: number; frame: Rect; layer: number }[];
  nodeCount: number;
  refCount: number;
  refs?: Record<string, OverlayEntry> | null;
  indices?: Record<string, OverlayEntry> | null;
  warnings: string[];
  screenshotPath?: string | null;
  screenshot?: Screenshot | null;
  appInstructions?: string | null;
  selectedText?: string | null;
  focusedSummary?: string | null;
  nodes: SnapshotNode[];
  capturedAt?: string | null;
  maxDepth?: number | null;
  maxNodes?: number | null;
  allWindows?: boolean | null;
  revision?: number | null;
  materializedRevision?: number | null;
  cacheHit?: boolean | null;
  pendingActionCount?: number | null;
  screenshotPolicy?: string | null;
  settle?: AutomationSettle | null;
};

export type ActionPayload = {
  ok: boolean;
  action: string;
  ref?: string | null;
  message: string;
  matchedRef?: string | null;
  usedAction?: string | null;
  warnings: string[];
  screenshotPath?: string | null;
  screenshot?: Screenshot | null;
  appInstructions?: string | null;
  snapshotText?: string | null;
  settle?: AutomationSettle | null;
  receipt?: {
    id: string;
    baselineRevision: number;
    invalidatedRevision: number;
    deferred: boolean;
  } | null;
  revision?: number | null;
  deferred?: boolean | null;
  stateUpdated?: boolean | null;
};

export type AutomationSettle = {
  observed: boolean;
  quietMs: number;
  waitedMs: number;
  eventCount: number;
  timedOut: boolean;
  reason?: string | null;
  lastEventAt?: string | null;
  baselineRevision?: number | null;
  finalRevision?: number | null;
  pendingActionCount?: number | null;
  dirtyElementCount?: number | null;
  dirtyScopes?: string[] | null;
};

export type ListedAppPayload = {
  name: string;
  bundleId?: string | null;
  pid: number;
  activationPolicy: string;
  isRunning?: boolean | null;
  isActive: boolean;
  lastUsedDate?: string | null;
  useCount?: number | null;
};

export type ListAppsPayload = {
  ok: boolean;
  apps: ListedAppPayload[];
  warnings: string[];
};

export type ListWindowsPayload = {
  ok: boolean;
  windows: Array<{
    appName: string;
    bundleId?: string | null;
    pid: number;
    windowId: number;
    title?: string | null;
    frame: Rect;
    isActive: boolean;
  }>;
  warnings: string[];
};

export type ErrorPayload = {
  ok: boolean;
  error: string;
  warnings?: string[];
  screenshotPath?: string | null;
  screenshot?: Screenshot | null;
};
