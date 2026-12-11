// Activity-aware, debounced memory reclamation for the Rune Bun host:
// - Runs full GC + mimalloc shrink (`Bun.gc(true); Bun.shrink()`) once boot settles, after heavy
//   bursts (image previews, View stops, prolonged chat streams), when all windows hide/minimize,
//   on system suspend/lock, or when idle heap/RSS/external memory grows materially above the
//   settled floor.
// - Never runs synchronous stop-the-world GC during active user input, window reopen/resume, or
//   live React commit bursts: defers until input and commits go quiet so typing/scrolling stay
//   jank-free.

import { onEngineEvent, stats } from "../kernel/bridge-io";
import { hostWindows } from "../platform/browser-window";

const DEFAULT_DELAY_MS = 5_000;
const MIN_INTERVAL_MS = 15_000;
const HIDDEN_DELAY_MS = 1_500;
const SUSPEND_DELAY_MS = 300;
const INPUT_QUIET_MS = 2_500;
const COMMIT_QUIET_MS = 1_500;
const DEFER_POLL_MS = 1_500;
const WATCHDOG_INTERVAL_MS = 10_000;
const WATCHDOG_QUIET_MS = 4_000;
const ASYNC_GC_COOLDOWN_MS = 5_000;

const RSS_GROWTH_THRESHOLD_BYTES = 20 * 1024 * 1024;
const HEAP_GROWTH_THRESHOLD_BYTES = 14 * 1024 * 1024;
const EXTERNAL_GROWTH_THRESHOLD_BYTES = 16 * 1024 * 1024;
const PRESSURE_ASYNC_GC_RSS_BYTES = 64 * 1024 * 1024;

const PASSIVE_EVENTS = new Set(["layout", "hover"]);

let timer: ReturnType<typeof setTimeout> | null = null;
let lastShrinkAt = 0;
let lastAsyncGcAt = 0;
let lastInputAt = 0;
let lastSeenCommits = stats.commits;
let lastCommitActivityAt = 0;
let settledRss = 0;
let settledHeapUsed = 0;
let settledExternal = 0;
let pendingBypassQuiet = false;
let monitorsInstalled = false;
let hadVisibleWindow = false;

function hasVisibleWindow(): boolean {
  for (const win of hostWindows.all()) {
    if (!win.isDestroyed() && win.isVisible() && !win.isMinimized()) return true;
  }
  return false;
}

function isHiddenState(): boolean {
  const all = hostWindows.all();
  return all.length > 0 && !hasVisibleWindow();
}

function syncCommitActivity(now: number): boolean {
  if (stats.commits !== lastSeenCommits) {
    lastSeenCommits = stats.commits;
    lastCommitActivityAt = now;
    return true;
  }
  return false;
}

function armTimer(waitMs: number, bypassQuiet: boolean): void {
  if (timer) clearTimeout(timer);
  pendingBypassQuiet = bypassQuiet;
  timer = setTimeout(runShrink, Math.max(0, waitMs));
  timer.unref();
}

/** Records foreground interaction/resume: clears any suspend quiet-bypass and pushes any pending
 *  shrink past the quiet window instead of dropping it (preserving boot/post-burst reclamation). */
function deferPendingOnForeground(): void {
  lastInputAt = Date.now();
  pendingBypassQuiet = false;
  if (timer) {
    armTimer(Math.max(DEFAULT_DELAY_MS, INPUT_QUIET_MS), false);
  }
}

function recordSettledBaseline(): void {
  const after = process.memoryUsage();
  settledRss = after.rss;
  settledHeapUsed = after.heapUsed;
  settledExternal = after.external + after.arrayBuffers;
}

function runShrink(): void {
  timer = null;
  const now = Date.now();
  syncCommitActivity(now);
  const bypass = pendingBypassQuiet;
  pendingBypassQuiet = false;

  if (!bypass && !isHiddenState()) {
    const inputRecent = now - lastInputAt < INPUT_QUIET_MS;
    const commitsRecent = now - lastCommitActivityAt < COMMIT_QUIET_MS;
    if (inputRecent || commitsRecent) {
      // Never block active typing, scrolling, or streaming with a synchronous full GC.
      // If RSS is significantly elevated, nudge an asynchronous collection (~0.3 ms) and defer.
      if (settledRss > 0 && now - lastAsyncGcAt >= ASYNC_GC_COOLDOWN_MS) {
        const mem = process.memoryUsage();
        if (mem.rss - settledRss >= PRESSURE_ASYNC_GC_RSS_BYTES) {
          lastAsyncGcAt = now;
          Bun.gc(false);
        }
      }
      armTimer(DEFER_POLL_MS, false);
      return;
    }
  }

  lastShrinkAt = Date.now();
  Bun.gc(true);
  Bun.shrink();

  recordSettledBaseline();
  syncCommitActivity(Date.now());
}

function checkIdleGrowth(): void {
  const now = Date.now();
  const commitsMoved = syncCommitActivity(now);
  if (timer) return;

  const mem = process.memoryUsage();
  const externalNow = mem.external + mem.arrayBuffers;
  if (settledRss === 0) {
    // If boot shrink has not completed yet (e.g., deferred or unscheduled), establish a
    // baseline once quiet rather than disabling idle reclamation for the whole session.
    if (isHiddenState() || now - Math.max(lastInputAt, lastCommitActivityAt) >= WATCHDOG_QUIET_MS) {
      scheduleHostShrink(500, true);
    }
    return;
  }
  if (mem.rss < settledRss) settledRss = mem.rss;
  if (mem.heapUsed < settledHeapUsed) settledHeapUsed = mem.heapUsed;
  if (externalNow < settledExternal) settledExternal = externalNow;

  const rssGrew = mem.rss - settledRss >= RSS_GROWTH_THRESHOLD_BYTES;
  const heapGrew = mem.heapUsed - settledHeapUsed >= HEAP_GROWTH_THRESHOLD_BYTES;
  const extGrew = externalNow - settledExternal >= EXTERNAL_GROWTH_THRESHOLD_BYTES;
  if (!rssGrew && !heapGrew && !extGrew) return;

  const hidden = isHiddenState();
  const minGap = hidden ? 5_000 : MIN_INTERVAL_MS;
  if (now - lastShrinkAt < minGap) return;

  if (hidden) {
    scheduleHostShrink(250, true);
    return;
  }

  if (now - lastInputAt < WATCHDOG_QUIET_MS) return;

  // If a sparse commit happened sometime during the last 10s poll window, arm a short quiet
  // recheck (`COMMIT_QUIET_MS`) instead of skipping the whole 10s interval; `runShrink()` will
  // verify commits stayed quiet over that window before reclaiming.
  if (commitsMoved || now - lastCommitActivityAt < COMMIT_QUIET_MS) {
    armTimer(COMMIT_QUIET_MS, false);
    return;
  }

  scheduleHostShrink(500, false);
}

function ensureMonitors(): void {
  if (monitorsInstalled) return;
  monitorsInstalled = true;
  hadVisibleWindow = hasVisibleWindow();

  onEngineEvent("ev", (ev) => {
    if (!PASSIVE_EVENTS.has(ev.e)) {
      lastInputAt = Date.now();
      if (pendingBypassQuiet) {
        deferPendingOnForeground();
      }
    }
  });

  onEngineEvent("window", (ev) => {
    const kind: string = ev.kind;
    if (kind === "focus" || kind === "restore") {
      deferPendingOnForeground();
      return;
    }
    if (kind === "minimize" || kind === "closed" || kind === "close") {
      if (isHiddenState()) {
        scheduleHostShrink(HIDDEN_DELAY_MS, true);
      }
    }
  });

  onEngineEvent("app.visible", (ev) => {
    if (ev.visible) {
      deferPendingOnForeground();
    } else {
      scheduleHostShrink(HIDDEN_DELAY_MS, true);
    }
  });

  onEngineEvent("power", (ev) => {
    if (ev.kind === "suspend" || ev.kind === "lock-screen") {
      armTimer(SUSPEND_DELAY_MS, true);
    } else if (ev.kind === "resume" || ev.kind === "unlock-screen") {
      deferPendingOnForeground();
    }
  });

  hostWindows.subscribe(() => {
    const visible = hasVisibleWindow();
    if (hadVisibleWindow && !visible) {
      scheduleHostShrink(HIDDEN_DELAY_MS, true);
    } else if (!hadVisibleWindow && visible) {
      deferPendingOnForeground();
    }
    hadVisibleWindow = visible;
  });

  const watchdog = setInterval(checkIdleGrowth, WATCHDOG_INTERVAL_MS);
  watchdog.unref();
}

export function scheduleHostShrink(delayMs = DEFAULT_DELAY_MS, force = false): void {
  ensureMonitors();
  const now = Date.now();
  syncCommitActivity(now);
  const wait = force || lastShrinkAt === 0 ? delayMs : Math.max(delayMs, lastShrinkAt + MIN_INTERVAL_MS - now);
  armTimer(wait, false);
}
