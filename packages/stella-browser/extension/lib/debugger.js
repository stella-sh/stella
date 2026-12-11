/*
 * One debugger session per tab. Every attach and detach of a tab runs in the
 * order it was asked for, one at a time, so an attach that arrives while an
 * earlier detach is still releasing input or detaching waits for it and then
 * attaches for real, instead of acknowledging the session that detach is
 * about to end. A session counts as attached only once it is fully set up.
 * Sessions live in memory only: tab ids mean nothing past this worker.
 */
const sessions = new Map();
const settingUp = new Map();
const queues = new Map();

/* Page commands during setup and teardown are bounded so a hung renderer
 * cannot hold up every later attach and detach of its tab. */
const PAGE_STEP_MS = 2_000;

function inOrder(tabId, step) {
  const previous = queues.get(tabId) ?? Promise.resolve();
  const run = previous.then(step);
  const tail = run.catch(() => undefined);
  queues.set(tabId, tail);
  void tail.then(() => {
    if (queues.get(tabId) === tail) queues.delete(tabId);
  });
  return run;
}

function bounded(promise) {
  let timer;
  return Promise.race([
    Promise.resolve(promise).catch(() => undefined),
    new Promise((resolve) => {
      timer = setTimeout(resolve, PAGE_STEP_MS);
    }),
  ]).finally(() => clearTimeout(timer));
}

/** Tabs with a debugger session, or one being set up or torn down. */
export function debuggerTabs() {
  return new Set([...sessions.keys(), ...queues.keys()]);
}

/**
 * Attach to the tab unless already attached. In order with the tab's other
 * attaches and detaches, `check` runs first (throw to refuse, e.g. the tab is
 * no longer the caller's) and `onAttached` once the session is set up.
 */
export function attachDebugger(tabId, { check, onAttached } = {}) {
  return inOrder(tabId, async () => {
    check?.();
    if (!sessions.has(tabId)) {
      const setup = { detached: false };
      settingUp.set(tabId, setup);
      let session;
      try {
        try {
          await chrome.debugger.attach({ tabId }, "1.3");
        } catch (error) {
          if (!/already attached/i.test(String(error?.message || error))) throw error;
          await chrome.debugger.sendCommand({ tabId }, "Runtime.evaluate", {
            expression: "1",
            returnByValue: true,
          });
        }
        session = await keepPageRunning(tabId);
      } finally {
        settingUp.delete(tabId);
      }
      if (setup.detached) {
        await endSession(tabId, session);
        throw new Error("The tab stopped being debugged while it was being attached");
      }
      sessions.set(tabId, session);
    }
    onAttached?.();
  });
}

/**
 * Detach from the tab. `beforeDetach` runs first, in order with the tab's
 * other attaches and detaches, while the session (if any) is still there.
 */
export function detachDebugger(tabId, beforeDetach) {
  return inOrder(tabId, async () => {
    if (beforeDetach) await bounded(beforeDetach());
    const session = sessions.get(tabId);
    if (!session) return;
    sessions.delete(tabId);
    await chrome.debugger.detach({ tabId }).catch(() => undefined);
    await endSession(tabId, session);
  });
}

/**
 * Detach sessions a previous service worker left: its state is gone, so
 * nothing would ever detach them.
 */
export async function detachLeftoverDebuggers() {
  const targets = await chrome.debugger.getTargets();
  const steps = [];
  for (const { attached, tabId } of targets) {
    if (!attached || !Number.isInteger(tabId)) continue;
    steps.push(
      inOrder(tabId, async () => {
        if (sessions.has(tabId)) return;
        await chrome.debugger.detach({ tabId }).catch(() => undefined);
      }),
    );
  }
  await Promise.allSettled(steps);
}

/**
 * Chrome throttles timers and stops requestAnimationFrame in background tabs,
 * and freezes or discards them under memory or energy saving, so a page the
 * agent drives without showing it stops reacting. Focus emulation makes
 * Chrome treat the tab as visible and focused for as long as the debugger is
 * attached; the lifecycle call unfreezes a frozen page. The tab is kept from
 * being discarded for as long as the session lasts, unless something else
 * already did that.
 */
async function keepPageRunning(tabId) {
  const [, , keptLoaded] = await Promise.all([
    bounded(
      chrome.debugger.sendCommand({ tabId }, "Emulation.setFocusEmulationEnabled", {
        enabled: true,
      }),
    ),
    bounded(
      chrome.debugger.sendCommand({ tabId }, "Page.setWebLifecycleState", {
        state: "active",
      }),
    ),
    keepLoaded(tabId),
  ]);
  return { keptLoaded };
}

async function keepLoaded(tabId) {
  try {
    const tab = await chrome.tabs.get(tabId);
    if (tab.autoDiscardable === false) return false;
    await chrome.tabs.update(tabId, { autoDiscardable: false });
    return true;
  } catch {
    return false;
  }
}

async function endSession(tabId, session) {
  if (!session?.keptLoaded) return;
  await chrome.tabs.update(tabId, { autoDiscardable: true }).catch(() => undefined);
}

chrome.tabs.onRemoved.addListener((tabId) => {
  sessions.delete(tabId);
});

// The session ended without us: the tab crashed or closed, or the user
// cancelled debugging from Chrome's bar.
chrome.debugger.onDetach.addListener((source) => {
  if (!source.tabId || source.sessionId) return;
  const setup = settingUp.get(source.tabId);
  if (setup) setup.detached = true;
  const session = sessions.get(source.tabId);
  if (!session) return;
  sessions.delete(source.tabId);
  void inOrder(source.tabId, async () => {
    if (!sessions.has(source.tabId)) await endSession(source.tabId, session);
  });
});
