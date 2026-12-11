// Host performance trace, on only under STELLA_RUNE_TRACE=1 (scripts/perf.ts sets it): React work per
// scheduler task, commit phases (ops and bytes sent), engine element events, and the commits that first
// mount elements whose id matches a watched pattern. Everything stays in memory until the control
// route `/trace` reads it. Off, nothing is wrapped and every hook is a constant `false` check.
//
// Rows are `[kind, name, start epoch ms, duration ms, a, b]`:
//   task   react.task | react.sync    React render + commit work in one scheduler task / microtask
//   commit commit                     commit phase; a = ops, b = bytes queued for the engine
//   event  <element event>            one engine element event, its handlers and sync re-render
//   mount  <pattern>                  a = the engine commit generation that first carries the element, b = its id
//   mark   <name>                     a UI mark (`globalThis.__stellaTrace.mark`)

export const TRACE = process.env.STELLA_RUNE_TRACE === "1";

type Row = [kind: string, name: string, at: number, dur: number, a?: number | string, b?: number | string];

const MAX_ROWS = 200_000;
const MAX_MAP_KEYS = 8_192;
const OVERFLOW_KEY = "(other)";
let rows: Row[] = [];
let rowHead = 0;
let rowCount = 0;
const origin = performance.timeOrigin;
const epoch = (t: number) => origin + t;

const push = (row: Row) => {
  if (rows.length < MAX_ROWS) {
    rows.push(row);
    rowCount = rows.length;
    return;
  }
  rows[rowHead] = row;
  rowHead = (rowHead + 1) % MAX_ROWS;
  rowCount = MAX_ROWS;
};

const orderedRows = (): Row[] => {
  if (rowCount === 0) return [];
  if (rowHead === 0) return rows.slice(0, rowCount);
  return [...rows.slice(rowHead), ...rows.slice(0, rowHead)];
};

export const traceSpan = (kind: string, name: string, start: number, a?: number | string, b?: number | string) => {
  if (!TRACE) return;
  push([kind, name, epoch(start), performance.now() - start, a, b]);
};

export const traceMark = (name: string, a?: number | string, b?: number | string) => {
  if (!TRACE) return;
  push(["mark", name, epoch(performance.now()), 0, a, b]);
};

/** Ids watched for their first mount; `STELLA_RUNE_TRACE_WATCH` adds comma-separated regex sources. */
const DEFAULT_WATCH = ["^composer-input:", "^chat-row:", "^settings-", "^viewer", "^docked-viewer", "^display-", "^workspace-"];
let watch: { name: string; re: RegExp }[] = [];
const seen = new Set<string>();
let watchRemaining = 0;
const syncWatchRemaining = () => {
  let n = 0;
  for (const w of watch) {
    if (!seen.has(w.name)) n++;
  }
  watchRemaining = n;
};
export const setWatch = (sources: string[]) => {
  watch = sources.filter(Boolean).map((name) => ({ name, re: new RegExp(name) }));
  syncWatchRemaining();
};
const defaultWatchAll = () => [...DEFAULT_WATCH, ...(process.env.STELLA_RUNE_TRACE_WATCH ?? "").split(",")];
if (TRACE) setWatch(defaultWatchAll());

let pendingMounts: { name: string; id: string }[] = [];
/** A created element's id: queued if it is the first match of a watched pattern since the last reset. */
export const traceCreated = (id: unknown) => {
  if (!TRACE || watchRemaining === 0 || typeof id !== "string") return;
  for (const w of watch) {
    if (seen.has(w.name) || !w.re.test(id)) continue;
    seen.add(w.name);
    if (watchRemaining > 0) watchRemaining--;
    pendingMounts.push({ name: w.name, id });
  }
};
/** At a commit: the queued mounts land in the engine commit `generation`. */
export const traceCommitted = (generation: number) => {
  if (!TRACE || !pendingMounts.length) return;
  const at = epoch(performance.now());
  for (const m of pendingMounts) push(["mount", m.name, at, 0, generation, m.id]);
  pendingMounts = [];
};

/** Wraps a scheduler callback (and the continuations it returns) so each run is one `react.task` span. */
const timed = <F extends (...args: any[]) => any>(fn: F, name: string): F => {
  const run = ((...args: any[]) => {
    const start = performance.now();
    try {
      const next = fn(...args);
      return typeof next === "function" ? timed(next, name) : next;
    } finally {
      traceSpan("task", name, start);
    }
  }) as F;
  return run;
};

/** Before `Reconciler(config)`: times React's scheduler tasks and sync-lane microtasks. */
export function instrumentReact(config: { scheduleMicrotask: (fn: () => void) => void }) {
  if (!TRACE) return;
  // The CJS exports object (mutable, unlike an ESM namespace); the reconciler reads it when `Reconciler(config)` runs.
  const scheduler = require("scheduler") as { unstable_scheduleCallback: (p: number, cb: (...a: any[]) => any, o?: unknown) => unknown };
  const schedule = scheduler.unstable_scheduleCallback;
  if (!(schedule as { traced?: boolean }).traced) {
    const wrapped = (p: number, cb: (...a: any[]) => any, o?: unknown) => schedule(p, timed(cb, "react.task"), o);
    (wrapped as { traced?: boolean }).traced = true;
    scheduler.unstable_scheduleCallback = wrapped;
  }
  const micro = config.scheduleMicrotask;
  config.scheduleMicrotask = (fn) => micro(timed(fn, "react.sync"));
  // Here, before the reconciler is made: its profiling build times components only when it finds the hook then.
  (globalThis as Record<string, unknown>).__REACT_DEVTOOLS_GLOBAL_HOOK__ = {
    supportsFiber: true,
    inject: () => 1,
    onCommitFiberRoot: (_id: number, root: { current: Fiber }) => countRenders(root.current.child),
    onCommitFiberUnmount() {},
    onPostCommitFiberRoot() {},
  };
}

const addNumber = (map: Map<string, number>, key: string, delta: number) => {
  const existing = map.get(key);
  if (existing !== undefined) {
    map.set(key, existing + delta);
    return;
  }
  const target = map.size < MAX_MAP_KEYS ? key : OVERFLOW_KEY;
  map.set(target, (map.get(target) ?? 0) + delta);
};

/** Host-element prop updates since the last reset, by element (`id`, else type): [commitUpdate calls, ones that changed what the engine draws]. */
let updates = new Map<string, [number, number]>();
export const traceUpdate = (label: string, changed: boolean) => {
  if (!TRACE) return;
  let u = updates.get(label);
  if (!u) {
    const key = updates.size < MAX_MAP_KEYS ? label : OVERFLOW_KEY;
    u = updates.get(key);
    if (!u) {
      updates.set(key, [1, changed ? 1 : 0]);
      return;
    }
  }
  u[0]++;
  if (changed) u[1]++;
};

/** Components React rendered since the last reset, by name (mounts included), read from each commit's fiber tree
 *  through the DevTools hook: a subtree React reused untouched is skipped, as React DevTools does. */
let renders = new Map<string, number>();
/** The renders whose props were unchanged: the component's own state, store or context changed. Each starts a cascade. */
let triggers = new Map<string, number>();
/** Each component's own render time (its children's left out), where the reconciler is the profiling build. */
let selfMs = new Map<string, number>();
type Fiber = { tag: number; type: any; flags: number; memoizedProps: unknown; alternate: Fiber | null; child: Fiber | null; sibling: Fiber | null; actualDuration?: number };
// Fiber tags for FunctionComponent (0), ClassComponent (1), ForwardRef (11), MemoComponent (14), SimpleMemoComponent (15).
const COMPONENT_TAG_MASK = (1 << 0) | (1 << 1) | (1 << 11) | (1 << 14) | (1 << 15);
const fiberName = (f: Fiber): string => {
  const t = f.type;
  return t?.displayName ?? t?.name ?? t?.type?.displayName ?? t?.type?.name ?? t?.render?.name ?? "anonymous";
};
const countRenders = (fiber: Fiber | null) => {
  for (let f = fiber; f; f = f.sibling) {
    const fresh = f.alternate === null;
    if (f.tag >= 0 && f.tag <= 30 && (((1 << f.tag) & COMPONENT_TAG_MASK) !== 0) && (fresh || (f.flags & 1) === 1)) {
      const name = fiberName(f);
      addNumber(renders, name, 1);
      if (f.actualDuration !== undefined) {
        let own = f.actualDuration;
        for (let c = f.child; c; c = c.sibling) own -= c.actualDuration ?? 0;
        if (own > 0) addNumber(selfMs, name, own);
      }
      if (!fresh && f.memoizedProps === f.alternate!.memoizedProps) addNumber(triggers, name, 1);
    }
    if (fresh || f.child !== f.alternate!.child) countRenders(f.child);
  }
};
export function traceRenders(reconciler: { injectIntoDevTools(...args: never[]): unknown }) {
  if (!TRACE) return;
  (reconciler.injectIntoDevTools as () => unknown)();
}

/** `/trace`: the rows since the last reset (`?reset=1` clears them and the watch's seen set and restores the default
 *  patterns; `?watch=a,b` replaces the patterns). */
export function traceRoute(q: URLSearchParams) {
  if (!TRACE) return { enabled: false };
  const top = [...updates].sort((a, b) => b[1][0] - a[1][0]).slice(0, Number(q.get("updates") ?? 40));
  const topRenders = [...renders].sort((a, b) => b[1] - a[1]).slice(0, Number(q.get("renders") ?? 40));
  const topTriggers = [...triggers].sort((a, b) => b[1] - a[1]).slice(0, 25);
  const topSelf = [...selfMs].sort((a, b) => b[1] - a[1]).slice(0, 40).map(([k, v]) => [k, Math.round(v * 10) / 10]);
  let renderCount = 0;
  for (const n of renders.values()) renderCount += n;
  let updateCalls = 0;
  let updateChanged = 0;
  for (const u of updates.values()) {
    updateCalls += u[0];
    updateChanged += u[1];
  }
  const out = { enabled: true, rows: orderedRows(), renders: Object.fromEntries(topRenders), triggers: Object.fromEntries(topTriggers), selfMs: Object.fromEntries(topSelf), renderCount, updates: Object.fromEntries(top), updateCalls, updateChanged };
  if (q.get("reset") === "1") {
    rows = [];
    rowHead = 0;
    rowCount = 0;
    seen.clear();
    updates = new Map();
    renders = new Map();
    triggers = new Map();
    selfMs = new Map();
    if (q.get("watch") !== null) setWatch(q.get("watch")!.split(","));
    else setWatch(defaultWatchAll());
  } else if (q.get("watch") !== null) {
    setWatch(q.get("watch")!.split(","));
  }
  return out;
}

if (TRACE) (globalThis as { __stellaTrace?: unknown }).__stellaTrace = { mark: traceMark };
