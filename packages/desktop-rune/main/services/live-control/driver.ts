import { createHash } from 'node:crypto';
import type { LiveWindow } from '@stella/contracts/desktop/live-control';
import type { SnapshotDocument, SnapshotNode } from '@stella/node-shared/computer-use/mac-ax';
import { checkNativeWindow, currentWindowId } from './driver-ax.js';
import { openObserver } from './driver-observer.js';
import { LiveDriverError, checkContext, protectedApp, requireCurrent } from './driver-safety.js';
import type { Control, LiveDriver } from './types.js';

export { LiveDriverError };

type Binding = { pid: number; bundle: string };
const digest = (text: string) => createHash('sha256').update(text).digest('hex');

function describe(snapshot: SnapshotDocument) {
  checkContext(snapshot.windowTitle ?? '');
  const nodes = new Map<string, SnapshotNode>();
  const controls: Control[] = [];
  let signInButton = false;
  function visit(node: SnapshotNode) {
    const { role, subrole, title, description, placeholder, identifier, actions, frame } = node;
    const hints = [role, subrole, identifier, node.help, placeholder, node.url, node.details];
    // An isolated menu affordance isn't a sign-in form. Never expose an
    // authentication action itself, even in an otherwise ordinary window.
    const login = /^(?:sign|log)[ -]?in$/i.test((title || description || '').trim()) &&
      (role === 'AXButton' || role === 'AXMenuItem');
    if (login) signInButton = true;
    else hints.push(title, description);
    if (role === 'AXStaticText') hints.push(node.value);
    for (const hint of hints) if (hint) checkContext(hint);
    if (role === 'AXSheet' || role === 'AXDialog' || subrole === 'AXDialog' || subrole === 'AXSystemDialog') {
      throw new LiveDriverError('unsupported');
    }
    if (!login && node.enabled !== false && role !== 'AXWindow' && frame && frame.width > 0 && frame.height > 0 &&
        !/^AX(?:Close|Minimize|Zoom|FullScreen)Button$/.test(subrole ?? '')) {
      const editable = node.settable === true && /^AX(?:TextField|SearchField|TextArea)$/.test(role);
      const pressable = actions.includes('AXPress') && !editable;
      const scrollable = actions.some(a => a === 'AXScrollUpByPage' || a === 'AXScrollDownByPage');
      const focused = node.focused === true;
      if (editable || pressable || scrollable || focused) {
        const id = String(node.index);
        requireCurrent(Number.isSafeInteger(node.index) && !nodes.has(id));
        nodes.set(id, node);
        // A value or selected text is never a label; some apps mirror the
        // current value in their AXDescription or AXTitle as well.
        const label = [title, description, placeholder].find(s => s && !s.endsWith('...') &&
          (!node.value || !s.includes(node.value))) ?? '';
        controls.push({ id, role, label, focused, editable, pressable, scrollable,
          selected: node.selected ?? undefined,
          valueDigest: node.value ? digest(node.valueDigest ?? node.value) : undefined });
      }
    }
    for (const child of node.children) visit(child);
  }
  for (const node of snapshot.nodes) visit(node);
  if (signInButton && controls.some(c => c.editable && !/^search$/i.test(c.label))) {
    throw new LiveDriverError('protected');
  }
  // Native v2 sorts object keys. Include the full AX tree (value digests,
  // geometry, focus and actions), not its truncated, presentation-only labels.
  const stamp = digest(JSON.stringify([
    snapshot.pid, snapshot.bundleId, snapshot.windowId, snapshot.windowTitle, snapshot.windowFrame,
    snapshot.selectedText, snapshot.focusedSummary, snapshot.revision, snapshot.nodes,
  ]));
  return { controls, stamp, nodes };
}

export function createLiveDriver(): LiveDriver {
  const bindings = new Map<number, Binding>();
  let observer: ReturnType<typeof openObserver> | undefined;
  let active = false;

  // Refuse overlap instead of queuing an action that might outlive its run.
  async function exclusive<T>(run: (session: ReturnType<typeof openObserver>) => Promise<T>): Promise<T> {
    if (active) throw new LiveDriverError('unavailable');
    active = true;
    try {
      if (observer && !observer.alive()) await reset();
      return await run(observer ??= openObserver());
    } finally {
      active = false;
    }
  }
  async function read(session: ReturnType<typeof openObserver>, window: LiveWindow, signal: AbortSignal) {
    signal.throwIfAborted();
    const binding = bindings.get(window.id);
    requireCurrent(binding);
    const { pid, bundle } = binding;
    if (protectedApp(bundle, window.app)) throw new LiveDriverError('protected');
    // Use only the pid as selector: a bundle selector can launch a replacement
    // application. Check every identity field before exposing any controls.
    const snapshot = await session.snapshot(pid, window.id, signal);
    signal.throwIfAborted();
    requireCurrent(observer === session && snapshot.pid === pid && snapshot.bundleId === bundle &&
      snapshot.appName === window.app && snapshot.windowId === window.id && snapshot.windowFrame &&
      snapshot.revision === snapshot.materializedRevision && snapshot.cacheHit === false && snapshot.screenshotPolicy === 'never');
    if (snapshot.nodes.length !== 1 || snapshot.nodes[0].role !== 'AXWindow' || snapshot.warnings.length) {
      throw new LiveDriverError('unsupported');
    }
    const { controls, nodes, stamp } = describe(snapshot);
    return { snapshot, nodes, frame: { window, controls, stamp } };
  }
  async function reset() {
    const session = observer;
    observer = undefined;
    await session?.close();
  }
  return {
    windows: () => exclusive(async session => {
      const response = await session.windows();
      const candidates = response.windows.filter(w => w.bundleId && w.pid > 0 && w.windowId > 0 &&
        w.pid !== process.pid && !protectedApp(w.bundleId, w.appName));
      const counts = new Map<number, number>();
      for (const { pid } of candidates) counts.set(pid, (counts.get(pid) ?? 0) + 1);
      // Never offer an inactive sibling the PID-only helper cannot select.
      // Limit AX probes to ambiguous apps; omit slow ones rather than guess.
      const current = new Map<number, number>();
      const deadline = performance.now() + 100;
      for (const [pid, count] of counts) {
        if (count < 2 || performance.now() >= deadline) continue;
        requireCurrent(observer === session);
        try { current.set(pid, currentWindowId(pid)); } catch {}
        await Bun.sleep(0);
      }
      requireCurrent(observer === session);
      bindings.clear();
      const windows: LiveWindow[] = [];
      for (const { windowId: id, pid, bundleId: bundle, appName: app, title } of candidates) {
        if (!bundle || (counts.get(pid) !== 1 && current.get(pid) !== id)) continue;
        bindings.set(id, { pid, bundle });
        windows.push({ id, app, title: title ?? '' });
      }
      return windows;
    }),
    observe: (window, signal) => exclusive(async session => {
      const { snapshot, frame } = await read(session, window, signal);
      checkNativeWindow(snapshot);
      return frame;
    }),
    act: (frame, action, signal, guard) => exclusive(async session => {
      const fresh = await read(session, frame.window, signal);
      requireCurrent(fresh.frame.stamp === frame.stamp);
      const node = fresh.nodes.get(action.id);
      const control = fresh.frame.controls.find(c => c.id === action.id);
      requireCurrent(node && control);
      if (!((action.kind === 'click' && control.pressable) ||
            (action.kind === 'fill' && control.editable && action.text && !action.text.includes('\0')) ||
            (action.kind === 'scroll' && control.scrollable && ['up', 'down'].includes(action.direction)) ||
            (action.kind === 'key' && control.focused))) throw new LiveDriverError('unsupported');
      checkNativeWindow(fresh.snapshot, { node, action, guard: () => {
        signal.throwIfAborted();
        requireCurrent(observer === session);
        guard();
      } });
    }),
    reset,
    async close() {
      bindings.clear();
      await reset();
    },
  };
}
