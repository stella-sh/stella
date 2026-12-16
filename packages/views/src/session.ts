import { compileInlineView, compileRuneViewSource, compileView, describeError, withPosition, type CompiledView } from "./compile";
import { lowerRuneRows } from "./rune-rows";
import { utf8Length } from "./head-measure";
import { hostZone } from "./zone";
import { shareTree } from "./share";
import { viewSourceHash } from "./paths";
import { isHtmlViewSource } from "./html-view";
import { GESTURE_MS, INLINE_VIEW_METHODS, VIEW_GESTURE_RULES, containCanvasCommands, containTree, gestureRefusal, inlineViewRefusal } from "./call-policy";
import { isRuneGameSource, isRuneViewSource, runeGameBundle, type RuneGameBundle } from "./rune-source";
import {
  VIEW_LIMITS,
  VIEW_PROTOCOL,
  VIEW_CALL_METHODS,
  type ViewCallMethod,
  type ViewChild,
  type ViewNode,
  type ViewInput,
  type ViewMessage,
  type ViewPost,
  type ViewTheme,
  type ViewHookState,
  type ViewHostFeature,
} from "./protocol";

export type ViewExit = { kind: "finished" | "failed" | "stopped"; message?: string };

export interface ViewRun {
  deliver(messages: ViewMessage[]): void;
  stop(): void;
  /** Freezes the run (its timers, its clock and messages delivered to it) until `resume`, which tells it `{ type: "resumed", pausedMs }`. */
  pause?(): void;
  resume?(): void;
}

export interface ViewVm {
  start(
    program: string,
    input: ViewInput,
    events: { posts(posts: ViewPost[]): void; exit(exit: ViewExit): void; warning?(message: string): void },
    limits: { sliceMs: number; heapBytes: number; preludeBytes: number; maxProgramBytes: number; head?: { key: string; length: number } },
  ): Promise<ViewRun>;
}

export interface ViewStorage {
  load(): Promise<Record<string, unknown>>;
  set(key: string, value: unknown): Promise<void>;
  remove(key: string): Promise<void>;
  clear(): Promise<void>;
  subscribe?(listener: (key: string, value: unknown) => void): () => void;
  onProblem?(listener: (message: string) => void): () => void;
}

export type ViewCallContext = {
  viewId: string;
  title: string;
  progress?: (value: unknown) => void;
};

const GESTURE_EVENTS: ReadonlySet<string> = new Set(["onPress", "onDoublePress", "onLongPress", "onSubmit", "onRowPress"]);
const GESTURE_CHANGES: ReadonlySet<string> = new Set(["Checkbox", "Switch", "Select", "Segmented", "Tabs", "DatePicker"]);

type Gesture = [handler: number, node: ViewNode];
const gestureNodeCache = new WeakMap<ViewNode, Gesture[]>();

const EMPTY_IDS: Gesture[] = [];

function collectNodeGestures(node: ViewChild | null): Gesture[] {
  if (node === null || typeof node === "string") return EMPTY_IDS;
  const cached = gestureNodeCache.get(node);
  if (cached !== undefined) return cached;
  let ids: Gesture[] | null = null;
  if (node.h) {
    for (const name in node.h) {
      if (GESTURE_EVENTS.has(name) || (name === "onChange" && GESTURE_CHANGES.has(node.t))) {
        (ids ??= []).push([node.h[name]!, node]);
      }
    }
  }
  const append = (child: ViewChild | null) => {
    const sub = collectNodeGestures(child);
    if (sub.length > 0) {
      const target = (ids ??= []);
      for (let i = 0; i < sub.length; i++) target.push(sub[i]!);
    }
  };
  if (node.c) {
    for (let i = 0; i < node.c.length; i++) append(node.c[i]!);
  }
  const p = node.p;
  if (p) {
    if (node.t === "List" && Array.isArray(p.rows)) {
      const rows = p.rows as ViewChild[][];
      for (let r = 0; r < rows.length; r++) {
        const row = rows[r];
        if (!Array.isArray(row)) continue;
        for (let i = 0; i < row.length; i++) append(row[i]!);
      }
    }
    if (Array.isArray(p.cells)) {
      const cells = p.cells as Array<Array<ViewChild[] | null>>;
      for (let r = 0; r < cells.length; r++) {
        const row = cells[r];
        if (!Array.isArray(row)) continue;
        for (let c = 0; c < row.length; c++) {
          const slot = row[c];
          if (!Array.isArray(slot)) continue;
          for (let i = 0; i < slot.length; i++) append(slot[i]!);
        }
      }
    }
  }
  const out = ids ?? EMPTY_IDS;
  gestureNodeCache.set(node, out);
  return out;
}

const gestureHandlers = (tree: ViewChild | null): Map<number, ViewNode> => new Map(collectNodeGestures(tree));
export type ViewCapability = (args: unknown[], context: ViewCallContext) => Promise<unknown>;
export type ViewCapabilities = Partial<Record<ViewCallMethod, ViewCapability>>;

export type ViewProblem = { phase: string; message: string; line?: number; column?: number };

const problemOf = (phase: string, message: string, stack: string | undefined, view: CompiledView): ViewProblem => {
  const { message: text, position } = describeError(message, stack, view);
  return { phase, message: text, ...(position ? { line: position.line, column: position.column } : {}) };
};
export type ViewLog = { level: string; text: string; at: number };

export type ViewSnapshot = {
  status: "loading" | "running" | "failed" | "stopped";
  tree: ViewChild | null;
  rev: number;
  problem: ViewProblem | null;
  keys: readonly string[];
  /** Portable Rune needs a mounted root to learn its bounds before running the author. */
  measuring?: boolean;
  firstRenderMs: number | null;
  swapMs: number | null;
  /** The content hash (`viewSourceHash`) of the source that drew `tree`; absent from hosts older than it. */
  sourceHash?: string;
  /** An HTML view: the document, drawn by the platform's HTML renderer instead of a tree. Its calls come through `call`. */
  html?: string;
  /** Versioned Rune script. Only hosts that can run it directly receive this instead of a portable tree. */
  rune?: string;
  /** A standalone, transpiled game module. Its platform player owns its VM and canvas. */
  game?: string;
  /** Pinned game for an owned desktop tab only. All other surfaces render the ordinary Rune cover. */
  runeGameBundle?: RuneGameBundle;
  kind?: "app" | "view";
  /** A page has a VM outside the session; give it the saved values and data. */
  storage?: Record<string, unknown>;
  data?: unknown;
};

/** Each compiled view's source hash, taken once per compile rather than per frame. */
const sourceHashes = new WeakMap<CompiledView, string>();
const sourceHashOf = (view: CompiledView): string => {
  let hash = sourceHashes.get(view);
  if (hash === undefined) sourceHashes.set(view, (hash = viewSourceHash(view.source)));
  return hash;
};

/**
 * A host's hold on a view for one surface: calling it lets go; `setShown` says whether that
 * surface is on screen (it starts shown), so a view no surface shows stops drawing frames.
 */
/** How an event reaches the program: `gesture: false` for one that is never the user's gesture (typing). */
export type ViewDispatchOptions = { gesture?: boolean };

export type ViewRelease = (() => void) & { setShown?: (shown: boolean) => void };
export type ViewCanvasListener = (commands: unknown) => boolean;

const hasCanvasCache = new WeakMap<ViewNode, boolean>();
const CANVAS_SETTLE_MS = 200;

function resolveNodeRefs(node: ViewChild | null, refMap: Map<number, ViewNode>): ViewChild | null {
  if (node === null || typeof node === "string") return node;
  const raw = node as ViewNode & { $r?: number; $d?: number };
  if (typeof raw.$r === "number") return refMap.get(raw.$r) ?? node;
  if (node.c) {
    for (let i = 0; i < node.c.length; i++) {
      const resolved = resolveNodeRefs(node.c[i]!, refMap);
      if (resolved !== null) node.c[i] = resolved;
    }
  }
  const p = node.p;
  if (p) {
    if (node.t === "List" && Array.isArray(p.rows)) {
      const rows = p.rows as ViewChild[][];
      for (let r = 0; r < rows.length; r++) {
        const row = rows[r];
        if (!Array.isArray(row)) continue;
        for (let i = 0; i < row.length; i++) {
          const resolved = resolveNodeRefs(row[i]!, refMap);
          if (resolved !== null) row[i] = resolved;
        }
      }
    }
    if (Array.isArray(p.cells)) {
      const cells = p.cells as Array<Array<ViewChild[] | null>>;
      for (let r = 0; r < cells.length; r++) {
        const row = cells[r];
        if (!Array.isArray(row)) continue;
        for (let c = 0; c < row.length; c++) {
          const slot = row[c];
          if (!Array.isArray(slot)) continue;
          for (let i = 0; i < slot.length; i++) {
            const resolved = resolveNodeRefs(slot[i]!, refMap);
            if (resolved !== null) slot[i] = resolved;
          }
        }
      }
    }
  }
  if (typeof raw.$d === "number") {
    const defId = raw.$d;
    delete raw.$d;
    refMap.set(defId, node);
  }
  return node;
}

function indexCanvases(node: ViewChild | null, out: Map<number, ViewNode>): boolean {
  if (node === null || typeof node === "string") return false;
  if (node.t === "Canvas") {
    const cid = node.p?.$c;
    if (typeof cid === "number") {
      out.set(cid, node);
      return true;
    }
    return false;
  }
  if (hasCanvasCache.get(node) === false) return false;
  let found = false;
  if (node.c) {
    for (let i = 0; i < node.c.length; i++) {
      if (indexCanvases(node.c[i]!, out)) found = true;
    }
  }
  const p = node.p;
  if (p) {
    if (node.t === "List" && Array.isArray(p.rows)) {
      for (const row of p.rows as ViewChild[][]) {
        if (!Array.isArray(row)) continue;
        for (const child of row) if (indexCanvases(child, out)) found = true;
      }
    }
    if (Array.isArray(p.cells)) {
      for (const row of p.cells as Array<Array<ViewChild[] | null>>) {
        if (!Array.isArray(row)) continue;
        for (const slot of row) {
          if (!Array.isArray(slot)) continue;
          for (const child of slot) if (indexCanvases(child, out)) found = true;
        }
      }
    }
  }
  hasCanvasCache.set(node, found);
  return found;
}

function applyCanvasUpdates(node: ViewChild | null, updates: Map<number, unknown>, outNodes: Map<number, ViewNode>): ViewChild | null {
  if (node === null || typeof node === "string") return node;
  if (node.t === "Canvas") {
    const cid = node.p?.$c;
    if (typeof cid === "number" && updates.has(cid)) {
      const next: ViewNode = { ...node, p: { ...(node.p ?? {}), commands: updates.get(cid) } };
      outNodes.set(cid, next);
      return next;
    }
    return node;
  }
  if (hasCanvasCache.get(node) === false) return node;
  let changed = false;
  let nextChildren = node.c;
  if (node.c) {
    for (let i = 0; i < node.c.length; i++) {
      const prevChild = node.c[i]!;
      const nextChild = applyCanvasUpdates(prevChild, updates, outNodes);
      if (nextChild !== prevChild && nextChild !== null) {
        if (!changed) {
          nextChildren = node.c.slice();
          changed = true;
        }
        nextChildren![i] = nextChild;
      }
    }
  }
  let nextProps = node.p;
  if (node.p) {
    if (Array.isArray(node.p.rows)) {
      const rows = node.p.rows as ViewChild[][];
      let nextRows: ViewChild[][] | null = null;
      for (let r = 0; r < rows.length; r++) {
        const row = rows[r];
        if (!Array.isArray(row)) continue;
        let nextRow: ViewChild[] | null = null;
        for (let i = 0; i < row.length; i++) {
          const prevChild = row[i]!;
          const nextChild = applyCanvasUpdates(prevChild, updates, outNodes);
          if (nextChild !== prevChild && nextChild !== null) {
            if (!nextRow) nextRow = row.slice();
            nextRow[i] = nextChild;
          }
        }
        if (nextRow) {
          if (!nextRows) nextRows = rows.slice();
          nextRows[r] = nextRow;
        }
      }
      if (nextRows) {
        nextProps = { ...node.p, rows: nextRows };
        changed = true;
      }
    }
    if (Array.isArray(node.p.cells)) {
      const cells = node.p.cells as Array<Array<ViewChild[] | null>>;
      let nextCells: Array<Array<ViewChild[] | null>> | null = null;
      for (let r = 0; r < cells.length; r++) {
        const row = cells[r];
        if (!Array.isArray(row)) continue;
        let nextRow: Array<ViewChild[] | null> | null = null;
        for (let c = 0; c < row.length; c++) {
          const slot = row[c];
          if (!Array.isArray(slot)) continue;
          let nextSlot: ViewChild[] | null = null;
          for (let i = 0; i < slot.length; i++) {
            const prevChild = slot[i]!;
            const nextChild = applyCanvasUpdates(prevChild, updates, outNodes);
            if (nextChild !== prevChild && nextChild !== null) {
              if (!nextSlot) nextSlot = slot.slice();
              nextSlot[i] = nextChild;
            }
          }
          if (nextSlot) {
            if (!nextRow) nextRow = row.slice();
            nextRow[c] = nextSlot;
          }
        }
        if (nextRow) {
          if (!nextCells) nextCells = cells.slice();
          nextCells[r] = nextRow;
        }
      }
      if (nextCells) {
        nextProps = { ...(nextProps ?? node.p), cells: nextCells };
        changed = true;
      }
    }
  }
  if (!changed) return node;
  const cloned: ViewNode = { ...node, ...(nextProps !== node.p ? { p: nextProps } : {}), ...(nextChildren !== node.c ? { c: nextChildren } : {}) };
  hasCanvasCache.set(cloned, true);
  return cloned;
}

export type ViewSessionOptions = {
  id: string;
  title: string;
  vm: ViewVm;
  storage: ViewStorage;
  capabilities: ViewCapabilities;
  theme: ViewTheme;
  viewport?: { width: number; height: number };
  data?: unknown;
  features?: ViewHostFeature[];
  memoCheck?: boolean;
  inline?: boolean;
  nativeRune?: boolean;
  kind?: "app" | "view";
  requestFrame: (fn: (time: number) => void) => void;
  now: () => number;
  onLog?: (log: ViewLog) => void;
};

const LOG_LIMIT = 200;
/** How long a started run may stay silent (no screen, no error, no exit) before the view says it stopped; a first screen takes milliseconds. */
const SILENT_RUN_MS = 8_000;
const SILENT_RUN_MESSAGE = "This view stopped before it showed anything.";

export class ViewSession {
  readonly id: string;
  private options: ViewSessionOptions;
  private run: ViewRun | null = null;
  private parked = false;
  private runRendered = false;
  private runPaused = false;
  private runToken = 0;
  private view: CompiledView | null = null;
  private source: string | null = null;
  private fileName = "view.tsx";
  private snapshot: ViewSnapshot = { status: "loading", tree: null, rev: 0, problem: null, keys: [], firstRenderMs: null, swapMs: null };
  private listeners = new Set<(snapshot: ViewSnapshot) => void>();
  private passiveListeners = new Set<(snapshot: ViewSnapshot) => void>();
  private refMap = new Map<number, ViewNode>();
  private canvasNodes = new Map<number, ViewNode>();
  private canvasListeners = new Map<number, Set<ViewCanvasListener>>();
  private latestCanvas = new Map<number, unknown>();
  private latestCanvasRev = 0;
  private canvasSettle: ReturnType<typeof setTimeout> | null = null;
  private lastDirectCanvasAt = 0;
  private storageCache: Record<string, unknown> | null = null;
  private viewport: { width: number; height: number };
  private theme: ViewTheme;
  private data: unknown;
  private frameWanted = false;
  private lastFrame: number | null = null;
  private hidden = false;
  private frameParked = false;
  private stateWaiter: ((hooks: ViewHookState | null) => void) | null = null;
  private loadStartedAt = 0;
  private disposed = false;
  private unsubscribeStorage: (() => void) | null = null;
  private unsubscribeStorageProblems: (() => void) | null = null;
  private storageWhileStarting = new Map<string, unknown>();
  private storageEdits = 0;
  private storageEditOf = new Map<string, number>();
  private storageClearedAt = 0;
  private storageRolledBack = new Set<string>();
  private repliesWhileStarting: ViewMessage[] = [];
  private freshIfStateBreaks = false;
  // Only portable inline Rune has this map. Its VM echoes the host's opaque press id
  // on calls made inside that handler, never on later hover, timer or scroll events.
  private inlinePresses?: Map<number, { at: number; label?: string; used: Set<ViewCallMethod> }>;
  private gestureLabel?: string;
  private gestureAt: number | null = null;
  private gestureUsed = new Set<ViewCallMethod>();
  private gestureCalls = new Map<ViewCallMethod, number[]>();
  private gestures: { tree: ViewChild | null; ids: Map<number, ViewNode> } | null = null;
  private pageMode = false;
  readonly logs: ViewLog[] = [];

  constructor(options: ViewSessionOptions) {
    this.id = options.id;
    this.options = options;
    this.viewport = options.viewport ?? { width: 0, height: 0 };
    this.theme = options.theme;
    this.data = options.data ?? null;
    this.unsubscribeStorage =
      options.storage.subscribe?.((key, value) => {
        this.storageEditOf.set(key, ++this.storageEdits);
        if (this.storageCache) {
          if (value === undefined || value === null) delete this.storageCache[key];
          else this.storageCache[key] = value;
        }
        if (this.pageMode) this.publishPageState();
        else if (this.run) this.run.deliver([{ t: "storage", key, value }]);
        else this.storageWhileStarting.set(key, value);
      }) ?? null;
    this.unsubscribeStorageProblems =
      options.storage.onProblem?.((message) => {
        this.log("error", `storage: ${message}`);
        this.publish({ problem: { phase: "storage", message } });
      }) ?? null;
  }

  get current(): ViewSnapshot {
    this.materializeCanvas();
    return this.snapshot;
  }

  subscribe(listener: (snapshot: ViewSnapshot) => void, options?: { passive?: boolean }): () => void {
    const bucket = options?.passive ? this.passiveListeners : this.listeners;
    bucket.add(listener);
    return () => {
      bucket.delete(listener);
    };
  }

  subscribeCanvas(canvasId: number, listener: ViewCanvasListener): () => void {
    let set = this.canvasListeners.get(canvasId);
    if (!set) this.canvasListeners.set(canvasId, (set = new Set()));
    set.add(listener);
    return () => {
      set!.delete(listener);
      if (set!.size === 0 && this.canvasListeners.get(canvasId) === set) this.canvasListeners.delete(canvasId);
    };
  }

  private materializeCanvas(): boolean {
    if (this.latestCanvas.size === 0) return false;
    if (!this.snapshot.tree) {
      this.latestCanvas.clear();
      return false;
    }
    const nextTree = applyCanvasUpdates(this.snapshot.tree, this.latestCanvas, this.canvasNodes);
    const rev = Math.max(this.snapshot.rev + 1, this.latestCanvasRev);
    this.latestCanvas.clear();
    if (nextTree === this.snapshot.tree) return false;
    this.snapshot = { ...this.snapshot, tree: nextTree, rev };
    return true;
  }

  private publish(next: Partial<ViewSnapshot>) {
    this.snapshot = { ...this.snapshot, ...next };
    for (const listener of this.listeners) listener(this.snapshot);
    for (const listener of this.passiveListeners) listener(this.snapshot);
  }

  private notifyUi() {
    for (const listener of this.listeners) listener(this.snapshot);
  }

  private settleCanvasSoon() {
    this.lastDirectCanvasAt = this.options.now();
    if (this.canvasSettle) return;
    const check = () => {
      const quiet = this.options.now() - this.lastDirectCanvasAt;
      if (quiet < CANVAS_SETTLE_MS) {
        this.canvasSettle = setTimeout(check, CANVAS_SETTLE_MS - quiet);
        return;
      }
      this.canvasSettle = null;
      if (this.materializeCanvas()) this.notifyUi();
    };
    this.canvasSettle = setTimeout(check, CANVAS_SETTLE_MS);
  }

  private cancelCanvasSettle() {
    if (this.canvasSettle) clearTimeout(this.canvasSettle);
    this.canvasSettle = null;
  }

  async load(source: string, fileName = this.fileName, options: { freshIfStateBreaks?: boolean } = {}): Promise<void> {
    if (this.disposed) return;
    if (source === this.source && fileName === this.fileName && this.run) {
      if (this.snapshot.problem?.phase === "file") this.publish({ problem: null });
      return;
    }
    this.loadStartedAt = this.options.now();
    // Inline blocks in a reply can be whole HTML documents too: the chat draws them natively, sized to their content.
    if (isHtmlViewSource(source)) {
      await this.loadPage(source, fileName);
      return;
    }
    if (!this.options.inline && isRuneGameSource(source)) {
      // Games always own their VM, including on hosts without the native Rune UI leaf.
      if (this.pageMode && this.snapshot.game && this.source === source && this.fileName === fileName) {
        return this.loadPage(source, fileName, { game: this.snapshot.game });
      }
      const compiled = compileRuneViewSource(source, { playback: true });
      if (!compiled.ok) {
        this.publish({ status: "failed", problem: { ...compiled.error, phase: "compile" } });
        return;
      }
      return this.loadPage(source, fileName, { game: compiled.code });
    }
    if (!this.options.inline && this.options.nativeRune && isRuneViewSource(source)) {
      // Read storage while the compiler works. Identical reloads already have
      // their compiled page; don't parse the list templates a second time.
      if (this.pageMode && this.snapshot.rune && this.source === source && this.fileName === fileName) {
        return this.loadPage(source, fileName, { rune: this.snapshot.rune });
      }
      const storage = this.storageCache ? null : this.options.storage.load().catch(() => ({}));
      const result = compileRuneViewSource(source);
      if (!result.ok) {
        this.publish({ status: "failed", problem: { ...result.error, phase: "compile" } });
        return;
      }
      // The native leaf admits a 512 KiB module (including the bridge) and
      // 2 MiB initial JSON. Use the portable VM for larger local documents.
      const fits = (s: string, limit: number) => s.length * 3 <= limit || utf8Length(s) <= limit;
      // The native leaf has no resource loader. Route media to the portable
      // Rune VM: only its trusted renderer can resolve an owned Drive path.
      const media = /(?:__rune_jsx\(\s*["']|\.)(?:image|video|audio)\b/u.test(result.code);
      // Link presses belong to the trusted host, never the native guest.
      const admitted = !media && !/\bhref\b/u.test(result.code) && fits(result.code, 448 * 1024);
      const rows = admitted ? lowerRuneRows(result.code) : result.code;
      if (storage) {
        this.source = source;
        this.storageCache = await storage;
        if (this.disposed || this.source !== source) return;
      }
      if (admitted && fits(JSON.stringify([this.storageCache, this.data]), 1984 * 1024)) {
        return this.loadPage(source, fileName, { rune: fits(rows, 448 * 1024) ? rows : result.code });
      }
    }
    if (this.pageMode) {
      this.pageMode = false;
      this.snapshot = { ...this.snapshot, html: undefined, rune: undefined, game: undefined, runeGameBundle: undefined, kind: undefined, storage: undefined, data: undefined };
    }
    this.source = source;
    this.fileName = fileName;
    const compiled = this.options.inline ? compileInlineView(source, fileName) : compileView(source, fileName);
    if (!compiled.ok) {
      const { line, column } = compiled.error;
      this.publish({
        status: this.snapshot.tree ? this.snapshot.status : "failed",
        problem: { phase: "compile", message: line ? withPosition(compiled.error.message, line, column) : compiled.error.message, ...(line ? { line } : {}), ...(column ? { column } : {}) },
      });
      return;
    }
    const restore = this.run ? await this.saveState() : undefined;
    if (this.disposed || this.source !== source) return;
    this.view = compiled.view;
    this.freshIfStateBreaks = Boolean(options.freshIfStateBreaks && restore);
    await this.start(compiled.view, restore ?? undefined);
  }

  /** Native Rune, games and HTML pages own their VM. The session still owns permissions, storage and live data. */
  private async loadPage(source: string, fileName: string, { rune, game }: { rune?: string; game?: string } = {}) {
    if (this.pageMode && this.snapshot.status !== "failed" && source === this.source && fileName === this.fileName && this.snapshot.rune === rune && this.snapshot.game === game) {
      if (this.snapshot.problem?.phase === "file") this.publish({ problem: null });
      return;
    }
    this.source = source;
    this.fileName = fileName;
    this.view = null;
    this.inlinePresses = undefined;
    this.runToken++;
    const previous = this.run;
    this.run = null;
    previous?.stop();
    this.cancelCanvasSettle();
    this.refMap.clear();
    this.canvasNodes.clear();
    this.latestCanvas.clear();
    if (!this.storageCache) this.storageCache = await this.options.storage.load().catch(() => ({}));
    if (this.disposed || this.source !== source) return;
    for (const [key, value] of this.storageWhileStarting) {
      if (value === undefined || value === null) delete this.storageCache[key];
      else this.storageCache[key] = value;
    }
    this.storageWhileStarting.clear();
    const first = !this.pageMode && this.snapshot.firstRenderMs === null;
    this.pageMode = true;
    this.gestureAt = null;
    this.gestureLabel = undefined;
    let elapsed = this.options.now() - this.loadStartedAt;
    // The status file settles on a changed time: two loads in the same millisecond still read as a new render.
    if (elapsed === (first ? this.snapshot.firstRenderMs : this.snapshot.swapMs)) elapsed += 0.001;
    this.publish({
      status: "running",
      tree: null,
      measuring: false,
      html: rune === undefined && game === undefined ? source : undefined,
      rune,
      game,
      runeGameBundle: rune ? runeGameBundle(source) ?? undefined : undefined,
      kind: rune || game ? this.options.kind ?? "view" : undefined,
      storage: { ...this.storageCache },
      data: this.data,
      rev: this.snapshot.rev + 1,
      problem: null,
      keys: [],
      sourceHash: viewSourceHash(source),
      ...(first ? { firstRenderMs: elapsed } : { swapMs: elapsed }),
    });
  }

  private publishPageState() {
    if (!this.pageMode) return;
    this.publish({ storage: { ...(this.storageCache ?? {}) }, data: this.data, rev: this.snapshot.rev + 1 });
  }

  /** A call from a native Rune, game or HTML page: the same rules and capabilities a TSX view's calls have. */
  async call(method: ViewCallMethod, args: unknown[], progress?: (value: unknown) => void): Promise<unknown> {
    if (!this.pageMode) throw new Error("only a running page calls the session directly");
    if (!(VIEW_CALL_METHODS as readonly string[]).includes(method)) throw new Error(`${String(method)} isn't a view call`);
    const list = Array.isArray(args) ? args : [];
    if (method === "storage.set" || method === "storage.remove" || method === "storage.clear") {
      await this.changeStorage(method, list);
      this.publishPageState();
      return undefined;
    }
    const capability = this.options.capabilities[method];
    if (!capability) throw new Error(`${method} isn't available here`);
    this.takeGesture(method);
    return await capability(list, { viewId: this.id, title: this.options.title, progress: (v) => progress?.(v) });
  }

  /** The person pressed something in a page (a real press the renderer saw, never the page's word). */
  press() {
    if (this.pageMode) this.grantGesture();
  }

  get isHtml(): boolean {
    return this.pageMode && this.snapshot.html !== undefined;
  }

  private async saveState(): Promise<ViewHookState | null> {
    if (!this.run) return null;
    const hooks = new Promise<ViewHookState | null>((resolve) => {
      this.stateWaiter = resolve;
      setTimeout(() => {
        if (this.stateWaiter === resolve) {
          this.stateWaiter = null;
          resolve(null);
        }
      }, 100);
    });
    this.run.deliver([{ t: "save" }]);
    return hooks;
  }

  private async start(view: CompiledView, restore?: ViewHookState) {
    const token = ++this.runToken;
    const previous = this.run;
    this.run = null;
    previous?.stop();
    this.inlinePresses = this.options.inline && isRuneViewSource(view.source) ? new Map() : undefined;
    if (this.inlinePresses) {
      this.gestureAt = null;
      this.gestureLabel = undefined;
    }
    this.repliesWhileStarting = [];
    this.frameWanted = false;
    this.frameParked = false;
    this.lastFrame = null;
    this.refMap.clear();
    this.canvasNodes.clear();
    this.latestCanvas.clear();
    this.latestCanvasRev = 0;
    this.cancelCanvasSettle();
    if (!this.storageCache) this.storageCache = await this.options.storage.load().catch(() => ({}));
    const zone = hostZone();
    const input: ViewInput = {
      protocol: VIEW_PROTOCOL,
      ...(this.options.kind ? { kind: this.options.kind } : {}),
      viewport: this.viewport,
      theme: this.theme,
      storage: this.storageCache,
      data: this.data,
      ...(restore ? { restore } : {}),
      ...(this.options.features?.length ? { features: this.options.features } : {}),
      ...(zone ? { zone } : {}),
      ...(this.options.memoCheck ? { memoCheck: true } : {}),
    };
    let firstTree = true;
    this.runRendered = false;
    this.runPaused = false;
    // A run that is up but never says anything (no screen, no error, no exit) died where nothing could
    // report it: say so after a while, with Try again, rather than leave the view blank for good.
    let heard = false;
    const silent = setTimeout(() => {
      if (heard || token !== this.runToken || this.disposed || this.snapshot.problem) return;
      this.log("error", "run: the view stopped before it showed anything");
      this.publish({ status: this.snapshot.tree ? this.snapshot.status : "failed", problem: { phase: "run", message: SILENT_RUN_MESSAGE } });
    }, SILENT_RUN_MS);
    try {
      const run = await this.options.vm.start(
        view.program,
        input,
        {
          posts: (posts) => {
            if (token !== this.runToken) return;
            if (!heard) {
              heard = true;
              clearTimeout(silent);
            }
            for (const post of posts) {
              this.onPost(post, view, firstTree);
              if (post.t === "render" && !this.snapshot.measuring) firstTree = false;
            }
          },
          exit: (exit) => {
            heard = true;
            clearTimeout(silent);
            if (token !== this.runToken) return;
            this.run = null;
            if (exit.kind === "failed" && firstTree && this.retryFresh()) return;
            if (exit.kind === "failed") this.publish({ status: "failed", problem: problemOf("run", exit.message ?? "The view stopped", undefined, view) });
            // A run that ends before its first tree would leave the view loading forever, with nothing drawn and nothing said.
            else if (firstTree) this.publish({ status: "failed", problem: { phase: "run", message: "The view ended before it drew anything" } });
            else if (exit.kind === "finished") this.publish({ status: "stopped" });
          },
          warning: (message) => this.log("warn", message),
        },
        { sliceMs: VIEW_LIMITS.sliceBudgetMs, heapBytes: VIEW_LIMITS.maxHeapBytes, preludeBytes: view.headBytes, maxProgramBytes: VIEW_LIMITS.maxProgramBytes, head: { key: view.headKey, length: view.headLength } },
      );
      if (token !== this.runToken) {
        run.stop();
        return;
      }
      this.run = run;
      this.applyParked();
      if (this.storageWhileStarting.size > 0) {
        run.deliver([...this.storageWhileStarting].map(([key, value]) => ({ t: "storage", key, value }) as const));
        this.storageWhileStarting.clear();
      }
      if (this.repliesWhileStarting.length > 0) {
        const replies = this.repliesWhileStarting;
        this.repliesWhileStarting = [];
        run.deliver(replies);
      }
      if (this.viewport !== input.viewport && isRuneViewSource(view.source)) run.deliver([{ t: "viewport", ...this.viewport }]);
      if (this.data !== input.data) run.deliver([{ t: "data", data: this.data }]);
    } catch (caught) {
      clearTimeout(silent);
      if (token !== this.runToken) return;
      const message = caught instanceof Error ? caught.message : String(caught);
      this.publish({ status: this.snapshot.tree ? this.snapshot.status : "failed", problem: problemOf("compile", message, undefined, view) });
    }
  }

  private retryFresh(): boolean {
    if (!this.freshIfStateBreaks) return false;
    this.freshIfStateBreaks = false;
    void this.restart();
    return true;
  }

  private onPost(post: ViewPost, view: CompiledView, firstTree: boolean) {
    switch (post.t) {
      case "render": {
        if (firstTree) this.freshIfStateBreaks = false;
        this.materializeCanvas();
        this.cancelCanvasSettle();
        const resolved = resolveNodeRefs(post.tree, this.refMap);
        if (this.options.inline) containTree(resolved);
        if (Array.isArray(post.drop)) {
          for (let i = 0; i < post.drop.length; i++) this.refMap.delete(post.drop[i]!);
        }
        const shared = shareTree(this.snapshot.tree, resolved);
        this.canvasNodes.clear();
        indexCanvases(shared, this.canvasNodes);
        const elapsed = this.options.now() - this.loadStartedAt;
        const next: Partial<ViewSnapshot> = { status: "running", tree: shared, rev: this.snapshot.rev + 1, sourceHash: sourceHashOf(view) };
        if (firstTree) next.runeGameBundle = runeGameBundle(view.source) ?? undefined;
        if (typeof shared === "object" && shared?.t === "Rune" && shared.p?.awaitingViewport === true) {
          this.publish({ ...next, status: "loading", measuring: true });
          return;
        }
        if (this.snapshot.measuring) next.measuring = false;
        if (firstTree) {
          next.problem = null;
          if (this.snapshot.firstRenderMs === null) next.firstRenderMs = elapsed;
          else next.swapMs = elapsed;
        }
        const keys = (post as { keys?: string[] }).keys;
        if (keys) next.keys = keys;
        this.publish(next);
        this.runRendered = true;
        this.applyParked();
        return;
      }
      case "canvas": {
        const patches = post.c;
        if (!Array.isArray(patches) || patches.length === 0 || !this.snapshot.tree) return;
        const uiCount = this.listeners.size;
        let allDirect = true;
        for (let i = 0; i < patches.length; i++) {
          const [cid, raw] = patches[i]!;
          const commands = this.options.inline ? containCanvasCommands(raw) : raw;
          this.latestCanvas.set(cid, commands);
          if (!allDirect || uiCount === 0) continue;
          const set = this.canvasListeners.get(cid);
          if (!set || set.size < uiCount) {
            allDirect = false;
            continue;
          }
          for (const fn of set) {
            if (!fn(commands)) allDirect = false;
          }
        }
        this.latestCanvasRev = Math.max(this.latestCanvasRev, this.snapshot.rev + 1);
        if (allDirect) {
          this.settleCanvasSoon();
          return;
        }
        this.cancelCanvasSettle();
        if (this.materializeCanvas()) this.notifyUi();
        return;
      }
      case "call":
        void this.answer(post.id, post.m, post.a, post.press);
        return;
      case "frame":
        this.wantFrame();
        return;
      case "log":
        this.log(post.level, post.text);
        return;
      case "error":
        if (firstTree && this.retryFresh()) {
          this.log("warn", `${post.phase}: ${post.message} (with the state it carried over; starting it fresh)`);
          return;
        }
        const problem = problemOf(post.phase, post.message, post.stack, view);
        if (this.snapshot.measuring) this.publish({ status: "failed", measuring: false, tree: null, problem });
        else this.publish(this.snapshot.tree || this.snapshot.status !== "loading" ? { problem } : { status: "failed", problem });
        this.log("error", `${post.phase}: ${problem.message}`);
        return;
      case "state": {
        const waiter = this.stateWaiter;
        this.stateWaiter = null;
        waiter?.(post.hooks);
        return;
      }
      default:
        return;
    }
  }

  private log(level: string, text: string) {
    const entry = { level, text, at: this.options.now() };
    this.logs.push(entry);
    if (this.logs.length > LOG_LIMIT) this.logs.splice(0, this.logs.length - LOG_LIMIT);
    this.options.onLog?.(entry);
  }

  /**
   * While parked (the app shows no window), the run is paused once it has drawn its first tree, so a view nobody can see
   * spends no CPU and sends nothing; unparking resumes it.
   */
  setParked(parked: boolean) {
    if (this.parked === parked) return;
    this.parked = parked;
    this.applyParked();
  }

  private applyParked() {
    const pause = this.parked && this.runRendered;
    if (!this.run || pause === this.runPaused) return;
    this.runPaused = pause;
    if (pause) this.run.pause?.();
    else this.run.resume?.();
  }

  setVisible(visible: boolean) {
    if (this.hidden === !visible) return;
    this.hidden = !visible;
    if (visible && this.frameParked) {
      this.frameParked = false;
      this.wantFrame();
    }
  }

  private wantFrame() {
    if (this.frameWanted) return;
    if (this.hidden) {
      this.frameParked = true;
      return;
    }
    this.frameWanted = true;
    this.options.requestFrame((time) => {
      this.frameWanted = false;
      if (this.hidden) {
        this.frameParked = true;
        return;
      }
      const dt = this.lastFrame === null ? 0 : time - this.lastFrame;
      this.lastFrame = time;
      this.deliver({ t: "frame", time, dt });
    });
  }

  private async answer(id: number, method: ViewCallMethod, args: unknown[], press?: number) {
    const token = this.runToken;
    const toCaller = (message: ViewMessage) => {
      if (token !== this.runToken) return;
      if (this.run) this.run.deliver([message]);
      else this.repliesWhileStarting.push(message);
    };
    const context: ViewCallContext = {
      viewId: this.id,
      title: this.options.title,
      progress: (v) => toCaller({ t: "progress", id, v: v === undefined ? null : v }),
    };
    try {
      let value: unknown;
      if (method === "storage.set" || method === "storage.remove" || method === "storage.clear") {
        value = await this.changeStorage(method, args);
      } else {
        if (this.options.inline && !INLINE_VIEW_METHODS.has(method)) throw new Error(inlineViewRefusal(method));
        const capability = this.options.capabilities[method];
        if (!capability) throw new Error(`${method} isn't available here`);
        const label = this.takeGesture(method, press);
        value = await capability(method === "send" ? [args[0], label] : args, context);
      }
      toCaller({ t: "reply", id, ok: true, v: value === undefined ? null : value });
    } catch (caught) {
      toCaller({ t: "reply", id, ok: false, e: caught instanceof Error ? caught.message : String(caught) });
    }
  }

  private async changeStorage(method: "storage.set" | "storage.remove" | "storage.clear", args: unknown[]): Promise<void> {
    const storage = this.options.storage;
    const edit = ++this.storageEdits;
    const key = method === "storage.clear" ? null : String(args[0]);
    if (key === null) {
      this.storageCache = {};
      this.storageEditOf.clear();
      this.storageClearedAt = edit;
    } else {
      this.storageEditOf.set(key, edit);
      if (this.storageCache) {
        if (method === "storage.set") this.storageCache[key] = args[1];
        else delete this.storageCache[key];
      }
    }
    try {
      if (method === "storage.set") await storage.set(key!, args[1]);
      else if (method === "storage.remove") await storage.remove(key!);
      else await storage.clear();
    } catch (caught) {
      const message = caught instanceof Error && caught.message ? caught.message : String(caught);
      const kept = await storage.load().catch(() => null);
      if (kept) {
        const stale = (k: string) => (this.storageEditOf.get(k) ?? this.storageClearedAt) <= edit;
        const keys = key === null ? new Set([...Object.keys(this.storageCache ?? {}), ...Object.keys(kept)]) : [key];
        const back: ViewMessage[] = [];
        for (const k of keys) {
          if (!stale(k)) continue;
          const v = Object.prototype.hasOwnProperty.call(kept, k) ? kept[k] : null;
          if (this.storageCache) {
            if (v === null || v === undefined) delete this.storageCache[k];
            else this.storageCache[k] = v;
          }
          back.push({ t: "storage", key: k, value: v });
          this.storageRolledBack.add(k);
        }
        this.toRun(back);
      }
      this.log("error", `storage: ${message}`);
      this.publish({ problem: { phase: "storage", message: `A change to this view's saved data wasn't kept (${message}); it's back to what was saved.` } });
      throw caught;
    }
    if (this.storageRolledBack.size === 0) return;
    const shown = key === null ? [...this.storageRolledBack] : this.storageRolledBack.has(key) ? [key] : [];
    const again: ViewMessage[] = [];
    for (const k of shown) {
      if ((this.storageEditOf.get(k) ?? this.storageClearedAt) !== edit) continue;
      this.storageRolledBack.delete(k);
      again.push({ t: "storage", key: k, value: key === null || method === "storage.remove" ? null : args[1] });
    }
    this.toRun(again);
  }

  private toRun(messages: ViewMessage[]) {
    if (messages.length === 0) return;
    if (this.pageMode) {
      this.publishPageState();
      return;
    }
    if (this.run) this.run.deliver(messages);
    else for (const m of messages) if (m.t === "storage") this.storageWhileStarting.set(m.key, m.value);
  }

  private deliver(message: ViewMessage) {
    this.run?.deliver([message]);
  }

  private grantGesture(node?: ViewNode) {
    this.gestureLabel = node?.t === "Button" ? node.c?.filter((part) => typeof part === "string").join("") : undefined;
    this.gestureAt = this.options.now();
    this.gestureUsed.clear();
  }

  private takeGesture(method: ViewCallMethod, press?: number) {
    const rule = VIEW_GESTURE_RULES[method];
    if (!rule) return;
    const at = this.options.now();
    const ticket = press !== undefined ? this.inlinePresses?.get(press) : undefined;
    const granted = this.inlinePresses ? ticket?.at : this.gestureAt;
    const used = ticket?.used ?? this.gestureUsed;
    if (granted == null) throw new Error(gestureRefusal(method, rule));
    if (rule.needs === "press" && (at - granted > (rule.withinMs ?? GESTURE_MS) || used.has(method))) throw new Error(gestureRefusal(method, rule));
    const recent = (this.gestureCalls.get(method) ?? []).filter((t) => at - t < 60_000);
    if (recent.length >= rule.perMinute) throw new Error(`${method} is limited to ${rule.perMinute} calls a minute per view`);
    recent.push(at);
    this.gestureCalls.set(method, recent);
    if (rule.needs === "press") used.add(method);
    return ticket?.label ?? this.gestureLabel;
  }

  private gestureNode(handler: number): ViewNode | undefined {
    const tree = this.snapshot.tree;
    if (this.gestures?.tree !== tree) this.gestures = { tree, ids: gestureHandlers(tree) };
    return this.gestures.ids.get(handler);
  }

  report(phase: string, message: string) {
    this.publish({ status: this.snapshot.tree ? this.snapshot.status : "failed", problem: { phase, message } });
  }

  /**
   * A handler id from the tree fired (a press, a change). `gesture: false` says the event is never
   * the user's gesture (typing in a field), so the tree isn't searched for it: a keystroke costs no
   * walk of the whole tree.
   */
  dispatch(handler: number, value?: unknown, opts?: ViewDispatchOptions) {
    if (this.inlinePresses) {
      // Both the live handler and the host-created event must be a press. In particular,
      // a hover/drag on the same node must not gain or spend another event's authority.
      if (this.runRendered && opts?.gesture !== false && (value as { kind?: unknown } | null)?.kind === "press") {
        const node = this.gestureNode(handler);
        if (node?.t === "Rune" && node.h?.onPress === handler && node.p?.disabled !== true) {
          const at = this.options.now();
          const tickets = this.inlinePresses;
          for (const [key, ticket] of tickets) if (at - ticket.at > GESTURE_MS || tickets.size >= 16) tickets.delete(key);
          const bits = crypto.getRandomValues(new Uint32Array(2));
          const press = (bits[0]! & 0xfffff) * 0x100000000 + bits[1]! + 1;
          const label = typeof node.p?.label === "string" ? node.p.label : undefined;
          tickets.set(press, { at, label, used: new Set() });
          this.deliver({ t: "event", h: handler, v: value, press });
          return;
        }
      }
    } else {
      const node = opts?.gesture === false ? undefined : this.gestureNode(handler);
      if (node) this.grantGesture(node);
    }
    this.deliver(value === undefined ? { t: "event", h: handler } : { t: "event", h: handler, v: value });
  }

  key(chord: string, key = chord) {
    if (!this.inlinePresses) this.grantGesture();
    this.deliver({ t: "key", chord, key });
  }

  setViewport(width: number, height: number) {
    const w = Math.round(width);
    const h = Math.round(height);
    if (w === this.viewport.width && h === this.viewport.height) return;
    this.viewport = { width: w, height: h };
    this.deliver({ t: "viewport", width: w, height: h });
  }

  setTheme(theme: ViewTheme) {
    if (theme.dark === this.theme.dark && theme.accent === this.theme.accent && theme.platform === this.theme.platform) return;
    this.theme = theme;
    this.deliver({ t: "theme", theme });
  }

  /** A save or index event can arrive after this file opened. Kind is metadata, not authority. */
  setKind(kind?: "app" | "view") {
    if ((kind !== "app" && kind !== "view") || this.disposed || kind === (this.options.kind ?? "view")) return;
    this.options.kind = kind;
    if (!this.source || !isRuneViewSource(this.source)) return;
    if (this.snapshot.rune || this.snapshot.game) {
      this.gestureAt = null;
      this.publish({ kind, rev: this.snapshot.rev + 1 });
      return;
    }
    if (this.view) void this.restart();
  }

  setData(data: unknown) {
    this.data = data;
    if (this.pageMode) this.publishPageState();
    else this.deliver({ t: "data", data });
  }

  async restart(): Promise<void> {
    if (this.pageMode) {
      this.publish({ rev: this.snapshot.rev + 1, problem: null, status: "running" });
      return;
    }
    if (!this.view) {
      // It never compiled or never got its source: loading it again is the retry.
      if (this.source) await this.load(this.source, this.fileName);
      return;
    }
    this.freshIfStateBreaks = false;
    this.loadStartedAt = this.options.now();
    await this.start(this.view);
  }

  dispose() {
    this.disposed = true;
    this.runToken++;
    this.run?.stop();
    this.run = null;
    this.unsubscribeStorage?.();
    this.unsubscribeStorageProblems?.();
    this.listeners.clear();
    this.passiveListeners.clear();
    this.canvasListeners.clear();
    this.refMap.clear();
    this.canvasNodes.clear();
    this.latestCanvas.clear();
    this.cancelCanvasSettle();
  }
}
