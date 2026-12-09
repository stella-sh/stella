// The host side of one open view, the same on every platform: it compiles the source, starts the
// program on the platform's VM (the Rune engine, psychoscript-mobile, or WebAssembly), answers its
// calls through the platform's capabilities, and hands renderers the latest tree. A new source
// (an agent's edit) swaps in place: the old run hands over its hook state and the new one starts
// from it, so the view keeps what the user did.
import { compileView, describeError, withPosition, type CompiledView } from "./compile";
import { hostZone } from "./zone";
import { shareTree } from "./share";
import { viewSourceHash } from "./paths";
import { isHtmlViewSource } from "./html-view";
import { GESTURE_MS, INLINE_VIEW_METHODS, VIEW_GESTURE_RULES, containCanvasCommands, containTree, gestureRefusal, inlineViewRefusal } from "./call-policy";
import { inlineViewModule } from "./shorthand";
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

/** One live run on the platform's VM. */
export interface ViewRun {
  deliver(messages: ViewMessage[]): void;
  stop(): void;
}

/** Runs programs. `start` rejects with the message of a program that doesn't compile. */
export interface ViewVm {
  start(
    program: string,
    input: ViewInput,
    events: { posts(posts: ViewPost[]): void; exit(exit: ViewExit): void; warning?(message: string): void },
    /** `preludeBytes`: UTF-8 bytes at the program's start that are the runtime, outside `maxProgramBytes` (engines that can't tell count the whole program against 256 KiB). */
    limits: { sliceMs: number; heapBytes: number; preludeBytes?: number; maxProgramBytes?: number },
  ): Promise<ViewRun>;
}

/** The view's saved key-value storage. */
export interface ViewStorage {
  load(): Promise<Record<string, unknown>>;
  set(key: string, value: unknown): Promise<void>;
  remove(key: string): Promise<void>;
  clear(): Promise<void>;
  /** Changes made elsewhere (another device, another window), when the platform syncs them. */
  subscribe?(listener: (key: string, value: unknown) => void): () => void;
  /** What went wrong keeping a change (a server refused it), when the platform syncs storage. */
  onProblem?(listener: (message: string) => void): () => void;
}

export type ViewCallContext = {
  viewId: string;
  title: string;
  /** Sends partial progress of this call to the program (a streaming `ask`) while it runs. */
  progress?: (value: unknown) => void;
};

/** Events that are the user's own gesture in the view (what `VIEW_GESTURE_RULES` calls need), with keys. */
const GESTURE_EVENTS: ReadonlySet<string> = new Set(["onPress", "onDoublePress", "onLongPress", "onSubmit", "onRowPress"]);
/** Inputs whose `onChange` is a click or tap (a toggle, a choice), so a gesture too; typing and dragging aren't. */
const GESTURE_CHANGES: ReadonlySet<string> = new Set(["Checkbox", "Switch", "Select", "Segmented", "Tabs", "DatePicker"]);

const gestureNodeCache = new WeakMap<ViewNode, number[]>();

const EMPTY_IDS: number[] = [];

function collectNodeGestures(node: ViewChild | null): number[] {
  if (node === null || typeof node === "string") return EMPTY_IDS;
  const cached = gestureNodeCache.get(node);
  if (cached !== undefined) return cached;
  let ids: number[] | null = null;
  if (node.h) {
    for (const name in node.h) {
      if (GESTURE_EVENTS.has(name) || (name === "onChange" && GESTURE_CHANGES.has(node.t))) {
        (ids ??= []).push(node.h[name]!);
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
    // Only `List` stores ViewChild[][] in `p.rows` (`Table` stores plain row data objects).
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

/** Each handler id in a tree that is a gesture (`h: { onPress: 3 }` on any node, `onChange` on a Switch…), wherever the node sits (children, List rows, Table cells). */
const gestureHandlers = (tree: ViewChild | null): Set<number> => new Set(collectNodeGestures(tree));
export type ViewCapability = (args: unknown[], context: ViewCallContext) => Promise<unknown>;
export type ViewCapabilities = Partial<Record<ViewCallMethod, ViewCapability>>;

/** What broke, with where in the view's own source when it is known. */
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
  /** The latest program error; the last good tree stays on screen with it. */
  problem: ViewProblem | null;
  keys: readonly string[];
  /** Milliseconds from `load` to the first tree of the current source. */
  firstRenderMs: number | null;
  /** Milliseconds from the latest source change to its first tree. */
  swapMs: number | null;
  /** The content hash (`viewSourceHash`) of the source that drew `tree`; absent from hosts older than it. */
  sourceHash?: string;
  /** An HTML view: the document, drawn by the platform's HTML renderer instead of a tree. Its calls come through `call`. */
  html?: string;
  /** An HTML view's saved values and data, for its page (a TSX view gets these in its VM). */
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
/** Direct canvas frame listener; returns true when handled without a React tree update. */
export type ViewCanvasListener = (commands: unknown) => boolean;

const hasCanvasCache = new WeakMap<ViewNode, boolean>();
/** How long canvas frames drawn directly must pause before the tree catches up with them. */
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

/** Collects Canvas nodes by their `$c` id, skipping unchanged subtrees known to contain no Canvas. */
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

/** Clones only the ancestor spine down to canvases present in `updates`, leaving every other subtree identical. */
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
  /** What this platform's renderer can do beyond the basics (see VIEW_HOST_FEATURES). */
  features?: ViewHostFeature[];
  /**
   * An inline view (a ```view block in a reply, `isInlineViewPath`): it only draws and answers presses.
   * Calls outside `INLINE_VIEW_METHODS` are refused and its tree shows no media from elsewhere (call-policy.ts).
   */
  inline?: boolean;
  /** The platform's frame clock: calls `fn` once on the next display frame. */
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
  /** Folds canvas frames the surfaces drew directly into the tree once frames stop (see `onPost`). */
  private canvasSettle: ReturnType<typeof setTimeout> | null = null;
  private lastDirectCanvasAt = 0;
  private storageCache: Record<string, unknown> | null = null;
  private viewport: { width: number; height: number };
  private theme: ViewTheme;
  private data: unknown;
  private frameWanted = false;
  private lastFrame: number | null = null;
  /** No surface shows the view: frames wait (like a browser's rAF in a background tab), and `frameParked` says one is owed. */
  private hidden = false;
  private frameParked = false;
  private stateWaiter: ((hooks: ViewHookState | null) => void) | null = null;
  private loadStartedAt = 0;
  private disposed = false;
  private unsubscribeStorage: (() => void) | null = null;
  private unsubscribeStorageProblems: (() => void) | null = null;
  /** Storage changes heard while no run was there to take them (one is starting), newest per key. */
  private storageWhileStarting = new Map<string, unknown>();
  /**
   * Replies (and progress) for calls the starting run made before `vm.start` handed it over: its first render
   * and effects run inside the start, and a call answered at once (a refusal) would otherwise find no run.
   */
  private repliesWhileStarting: ViewMessage[] = [];
  /** The run started from the last one's state, and should start fresh instead if that state breaks it. */
  private freshIfStateBreaks = false;
  /** When the user last pressed, submitted or keyed in the view (null before their first). */
  private gestureAt: number | null = null;
  /** The gesture-gated calls the latest gesture already made: each takes it once. */
  private gestureUsed = new Set<ViewCallMethod>();
  /** Recent gesture-gated calls by method, for their rate limits. */
  private gestureCalls = new Map<ViewCallMethod, number[]>();
  private gestures: { tree: ViewChild | null; ids: Set<number> } | null = null;
  private htmlMode = false;
  readonly logs: ViewLog[] = [];

  constructor(options: ViewSessionOptions) {
    this.id = options.id;
    this.options = options;
    this.viewport = options.viewport ?? { width: 0, height: 0 };
    this.theme = options.theme;
    this.data = options.data ?? null;
    this.unsubscribeStorage =
      options.storage.subscribe?.((key, value) => {
        if (this.storageCache) {
          if (value === undefined || value === null) delete this.storageCache[key];
          else this.storageCache[key] = value;
        }
        if (this.htmlMode) this.publishHtmlState();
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

  /** Subscribes to direct canvas-only frame updates for canvas `canvasId` (returns unsubscribe). */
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

  /**
   * Frames every surface drew directly leave the tree behind what is on screen. Once they stop for
   * a moment the tree catches up and the surfaces hear it, so a canvas that remounts (a List row
   * scrolling back, a theme change rebuilding it) or a surface reading `current` draws the last
   * frame, not the one before the direct frames.
   */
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

  /**
   * Loads a source, or swaps a running view to a new one, keeping its state. With
   * `freshIfStateBreaks` (an earlier version the user restored, whose hooks may not fit what the
   * newer one left), a swap that fails before its first tree starts the source again from scratch.
   */
  async load(source: string, fileName = this.fileName, options: { freshIfStateBreaks?: boolean } = {}): Promise<void> {
    if (this.disposed) return;
    if (source === this.source && fileName === this.fileName && this.run) {
      // The file is back as it was (a folder moved back, a save rolled back): its "gone" problem goes.
      if (this.snapshot.problem?.phase === "file") this.publish({ problem: null });
      return;
    }
    this.loadStartedAt = this.options.now();
    // Inline blocks in a reply can be whole HTML documents too: the chat draws them natively, sized to their content.
    if (isHtmlViewSource(source)) {
      await this.loadHtml(source, fileName);
      return;
    }
    if (this.htmlMode) {
      this.htmlMode = false;
      this.snapshot = { ...this.snapshot, html: undefined, storage: undefined, data: undefined };
    }
    this.source = source;
    this.fileName = fileName;
    const compiled = compileView(this.options.inline ? inlineViewModule(source) : source, fileName);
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

  /** An HTML view has no VM: the session keeps its source, values and data for the page and answers its calls. */
  private async loadHtml(source: string, fileName: string) {
    if (this.htmlMode && source === this.source && fileName === this.fileName) {
      if (this.snapshot.problem?.phase === "file") this.publish({ problem: null });
      return;
    }
    this.source = source;
    this.fileName = fileName;
    this.view = null;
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
    const first = !this.htmlMode && this.snapshot.firstRenderMs === null;
    this.htmlMode = true;
    let elapsed = this.options.now() - this.loadStartedAt;
    // The status file settles on a changed time: two loads in the same millisecond still read as a new render.
    if (elapsed === (first ? this.snapshot.firstRenderMs : this.snapshot.swapMs)) elapsed += 0.001;
    this.publish({
      status: "running",
      tree: null,
      html: source,
      storage: { ...this.storageCache },
      data: this.data,
      rev: this.snapshot.rev + 1,
      problem: null,
      keys: [],
      sourceHash: viewSourceHash(source),
      ...(first ? { firstRenderMs: elapsed } : { swapMs: elapsed }),
    });
  }

  private publishHtmlState() {
    if (!this.htmlMode) return;
    this.publish({ storage: { ...(this.storageCache ?? {}) }, data: this.data, rev: this.snapshot.rev + 1 });
  }

  /** A call from an HTML view's page (`window.stella`): the same rules and capabilities a TSX view's calls have. */
  async call(method: ViewCallMethod, args: unknown[], progress?: (value: unknown) => void): Promise<unknown> {
    if (!this.htmlMode) throw new Error("only an HTML view's page calls the session directly");
    if (!(VIEW_CALL_METHODS as readonly string[]).includes(method)) throw new Error(`${String(method)} isn't a view call`);
    const list = Array.isArray(args) ? args : [];
    if (method === "storage.set" || method === "storage.remove" || method === "storage.clear") {
      const storage = this.options.storage;
      if (method === "storage.set") {
        const key = String(list[0]);
        if (this.storageCache) this.storageCache[key] = list[1];
        await storage.set(key, list[1]);
      } else if (method === "storage.remove") {
        if (this.storageCache) delete this.storageCache[String(list[0])];
        await storage.remove(String(list[0]));
      } else {
        this.storageCache = {};
        await storage.clear();
      }
      this.publishHtmlState();
      return undefined;
    }
    if (this.options.inline && !INLINE_VIEW_METHODS.has(method)) throw new Error(inlineViewRefusal(method));
    const capability = this.options.capabilities[method];
    if (!capability) throw new Error(`${method} isn't available here`);
    this.takeGesture(method);
    return await capability(list, { viewId: this.id, title: this.options.title, progress: (v) => progress?.(v) });
  }

  /** The person pressed something in an HTML view's page (a real press the renderer saw, never the page's word). */
  press() {
    if (this.htmlMode) this.grantGesture();
  }

  get isHtml(): boolean {
    return this.htmlMode;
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
      viewport: this.viewport,
      theme: this.theme,
      storage: this.storageCache,
      data: this.data,
      ...(restore ? { restore } : {}),
      ...(this.options.features?.length ? { features: this.options.features } : {}),
      ...(zone ? { zone } : {}),
    };
    let firstTree = true;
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
              if (post.t === "render") firstTree = false;
            }
          },
          exit: (exit) => {
            heard = true;
            clearTimeout(silent);
            if (token !== this.runToken) return;
            this.run = null;
            if (exit.kind === "failed" && firstTree && this.retryFresh()) return;
            if (exit.kind === "failed") this.publish({ status: "failed", problem: problemOf("run", exit.message ?? "The view stopped", undefined, view) });
            else if (exit.kind === "finished") this.publish({ status: "stopped" });
          },
          warning: (message) => this.log("warn", message),
        },
        { sliceMs: VIEW_LIMITS.sliceBudgetMs, heapBytes: VIEW_LIMITS.maxHeapBytes, preludeBytes: view.headBytes, maxProgramBytes: VIEW_LIMITS.maxProgramBytes },
      );
      if (token !== this.runToken) {
        run.stop();
        return;
      }
      this.run = run;
      // The run started from the storage as it was when it began; what changed since comes after.
      if (this.storageWhileStarting.size > 0) {
        run.deliver([...this.storageWhileStarting].map(([key, value]) => ({ t: "storage", key, value }) as const));
        this.storageWhileStarting.clear();
      }
      // And the answers to calls it made while starting.
      if (this.repliesWhileStarting.length > 0) {
        const replies = this.repliesWhileStarting;
        this.repliesWhileStarting = [];
        run.deliver(replies);
      }
      // Likewise its data: live data that came while it was starting had no run to reach.
      if (this.data !== input.data) run.deliver([{ t: "data", data: this.data }]);
    } catch (caught) {
      clearTimeout(silent);
      if (token !== this.runToken) return;
      const message = caught instanceof Error ? caught.message : String(caught);
      this.publish({ status: this.snapshot.tree ? this.snapshot.status : "failed", problem: problemOf("compile", message, undefined, view) });
    }
  }

  /** Starts the source again without the carried state, once, when a swap asked for that. */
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
        // Canvas frames the surfaces drew directly go into the tree first, so sharing compares the
        // new tree against what is on screen: a canvas going back to an earlier drawing is a change.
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
        if (firstTree) {
          next.problem = null;
          if (this.snapshot.firstRenderMs === null) next.firstRenderMs = elapsed;
          else next.swapMs = elapsed;
        }
        const keys = (post as { keys?: string[] }).keys;
        if (keys) next.keys = keys;
        this.publish(next);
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
        void this.answer(post.id, post.m, post.a);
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
        // Before its first tree the view has nothing to show: it failed, rather than still loading.
        this.publish(this.snapshot.tree || this.snapshot.status !== "loading" ? { problem } : { status: "failed", problem });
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
   * Whether any surface shows the view. A hidden view keeps running (its timers, storage and
   * input), but its frame requests wait until it is shown again, so an animation in a tab or card
   * out of sight costs nothing.
   */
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

  private async answer(id: number, method: ViewCallMethod, args: unknown[]) {
    // The reply and progress reach only the run that made the call (a swapped-in run has calls of its own),
    // even one still starting: calls come from its first render and effects, before `start` has it.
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
      const storage = this.options.storage;
      if (method === "storage.set") {
        const [key, v] = args as [string, unknown];
        if (this.storageCache) this.storageCache[key] = v;
        value = await storage.set(key, v);
      } else if (method === "storage.remove") {
        if (this.storageCache) delete this.storageCache[args[0] as string];
        value = await storage.remove(args[0] as string);
      } else if (method === "storage.clear") {
        this.storageCache = {};
        value = await storage.clear();
      } else {
        if (this.options.inline && !INLINE_VIEW_METHODS.has(method)) throw new Error(inlineViewRefusal(method));
        const capability = this.options.capabilities[method];
        if (!capability) throw new Error(`${method} isn't available here`);
        this.takeGesture(method);
        value = await capability(args, context);
      }
      toCaller({ t: "reply", id, ok: true, v: value === undefined ? null : value });
    } catch (caught) {
      toCaller({ t: "reply", id, ok: false, e: caught instanceof Error ? caught.message : String(caught) });
    }
  }

  private deliver(message: ViewMessage) {
    this.run?.deliver([message]);
  }

  private grantGesture() {
    this.gestureAt = this.options.now();
    this.gestureUsed.clear();
  }

  /** Lets a call through only as its gesture rule allows (call-policy.ts), and counts it. Throws what the view sees. */
  private takeGesture(method: ViewCallMethod) {
    const rule = VIEW_GESTURE_RULES[method];
    if (!rule) return;
    const at = this.options.now();
    if (this.gestureAt === null) throw new Error(gestureRefusal(method, rule));
    if (rule.needs === "press" && (at - this.gestureAt > (rule.withinMs ?? GESTURE_MS) || this.gestureUsed.has(method))) throw new Error(gestureRefusal(method, rule));
    const recent = (this.gestureCalls.get(method) ?? []).filter((t) => at - t < 60_000);
    if (recent.length >= rule.perMinute) throw new Error(`${method} is limited to ${rule.perMinute} calls a minute per view`);
    recent.push(at);
    this.gestureCalls.set(method, recent);
    if (rule.needs === "press") this.gestureUsed.add(method);
  }

  private isGesture(handler: number): boolean {
    const tree = this.snapshot.tree;
    if (this.gestures?.tree !== tree) this.gestures = { tree, ids: gestureHandlers(tree) };
    return this.gestures.ids.has(handler);
  }

  /** A problem the host found (the file went away, it can't be read). */
  report(phase: string, message: string) {
    this.publish({ status: this.snapshot.tree ? this.snapshot.status : "failed", problem: { phase, message } });
  }

  /**
   * A handler id from the tree fired (a press, a change). `gesture: false` says the event is never
   * the user's gesture (typing in a field), so the tree isn't searched for it: a keystroke costs no
   * walk of the whole tree.
   */
  dispatch(handler: number, value?: unknown, opts?: ViewDispatchOptions) {
    if (opts?.gesture !== false && this.isGesture(handler)) this.grantGesture();
    this.deliver(value === undefined ? { t: "event", h: handler } : { t: "event", h: handler, v: value });
  }

  key(chord: string, key = chord) {
    this.grantGesture();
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

  setData(data: unknown) {
    this.data = data;
    if (this.htmlMode) this.publishHtmlState();
    else this.deliver({ t: "data", data });
  }

  /** Starts the current source again from scratch (after a crash, or "Restart"). */
  async restart(): Promise<void> {
    if (this.htmlMode) {
      this.publish({ rev: this.snapshot.rev + 1, problem: null, status: "running" });
      return;
    }
    if (!this.view) return;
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
