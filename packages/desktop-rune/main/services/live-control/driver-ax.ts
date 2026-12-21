import { dlopen, FFIType as F, ptr } from 'bun:ffi';
import type { Rect, SnapshotDocument, SnapshotNode } from '@stella/node-shared/computer-use/mac-ax';
import type { Action } from './types.js';
import { checkContext, LiveDriverError, requireCurrent } from './driver-safety.js';

// These bindings have no global input, activation, clipboard or capture route.
// The helper does the expensive tree walk. Here we check only the current
// window, the proposed control and its ancestor chain, never a second AX walk.
function load() {
  const ref = F.u64;
  const cf = dlopen('/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation', {
    CFRelease: { args: [ref], returns: F.void },
    CFGetTypeID: { args: [ref], returns: F.u64 },
    CFEqual: { args: [ref, ref], returns: F.bool },
    CFURLGetTypeID: { args: [], returns: F.u64 },
    CFURLGetString: { args: [ref], returns: ref },
    CFStringGetTypeID: { args: [], returns: F.u64 },
    CFStringCreateWithCString: { args: [ref, F.ptr, F.u32], returns: ref },
    CFStringGetCString: { args: [ref, F.ptr, F.i64, F.u32], returns: F.bool },
  }).symbols;
  const ax = dlopen('/System/Library/Frameworks/ApplicationServices.framework/ApplicationServices', {
    AXUIElementCreateApplication: { args: [F.i32], returns: ref },
    AXUIElementGetTypeID: { args: [], returns: F.u64 },
    AXUIElementGetPid: { args: [ref, F.ptr], returns: F.i32 },
    AXUIElementSetMessagingTimeout: { args: [ref, F.f32], returns: F.i32 },
    AXUIElementCopyAttributeValue: { args: [ref, ref, F.ptr], returns: F.i32 },
    AXUIElementCopyElementAtPosition: { args: [ref, F.f32, F.f32, F.ptr], returns: F.i32 },
    AXUIElementSetAttributeValue: { args: [ref, ref, ref], returns: F.i32 },
    AXUIElementPerformAction: { args: [ref, ref], returns: F.i32 },
    AXValueGetTypeID: { args: [], returns: F.u64 },
    AXValueGetValue: { args: [ref, F.u32, F.ptr], returns: F.bool },
    _AXUIElementGetWindow: { args: [ref, F.ptr], returns: F.i32 },
  }).symbols;
  const cg = dlopen('/System/Library/Frameworks/CoreGraphics.framework/CoreGraphics', {
    CGEventCreateKeyboardEvent: { args: [ref, F.u16, F.bool], returns: ref },
    CGEventSetFlags: { args: [ref, F.u64], returns: F.void },
    CGEventPostToPid: { args: [F.i32, ref], returns: F.void },
  }).symbols;
  return { ...cf, ...ax, ...cg };
}
let native: ReturnType<typeof load> | undefined;
const utf8 = 0x08000100;
const keyCodes = { Return: 36, Tab: 48, Space: 49, Escape: 53, Up: 126, Down: 125, Left: 123, Right: 124 };

type Dispatch = { node: SnapshotNode; action: Action; guard: () => void };

/** Resolve only the app's AX window attributes, never the element tree. */
export function currentWindowId(pid: number): number {
  return inspectWindow(pid);
}

export function checkNativeWindow(snapshot: SnapshotDocument, dispatch?: Dispatch) {
  inspectWindow(snapshot.pid, snapshot, dispatch);
}

function inspectWindow(pid: number, snapshot?: SnapshotDocument, dispatch?: Dispatch): number {
  const lib = native ??= load();
  const refs: bigint[] = [];
  const keep = (ref: bigint) => {
    requireCurrent(ref);
    refs.push(ref);
    return ref;
  };
  const str = (value: string) => keep(lib.CFStringCreateWithCString(0, ptr(Buffer.from(`${value}\0`)), utf8));
  const attr = (item: bigint, key: string) => {
    const result = new BigUint64Array(1);
    const error = lib.AXUIElementCopyAttributeValue(item, str(key), ptr(result));
    if (error === -25205 || error === -25212) return 0n; // unsupported / absent
    requireCurrent(error === 0);
    return keep(result[0]);
  };
  const element = (value: bigint) => {
    const owner = new Int32Array(1);
    requireCurrent(value && lib.CFGetTypeID(value) === lib.AXUIElementGetTypeID() &&
      lib.AXUIElementGetPid(value, ptr(owner)) === 0 && owner[0] === pid);
    requireCurrent(lib.AXUIElementSetMessagingTimeout(value, snapshot ? 0.25 : 0.02) === 0);
    return value;
  };
  const text = (item: bigint, key: string) => {
    let value = attr(item, key);
    if (!value) return '';
    if (lib.CFGetTypeID(value) === lib.CFURLGetTypeID()) value = lib.CFURLGetString(value);
    const buf = Buffer.alloc(8192);
    requireCurrent(value && lib.CFGetTypeID(value) === lib.CFStringGetTypeID() &&
      lib.CFStringGetCString(value, ptr(buf), buf.length, utf8));
    return buf.toString('utf8', 0, buf.indexOf(0)).trim();
  };
  const checkURLs = (item: bigint) => {
    checkContext(text(item, 'AXURL'));
    checkContext(text(item, 'AXDocument'));
  };
  const checkFrame = (item: bigint, rect: Rect) => {
    const pair = new Float64Array(2);
    for (const [key, type, x, y] of [['AXPosition', 1, rect.x, rect.y], ['AXSize', 2, rect.width, rect.height]] as const) {
      const value = attr(item, key);
      requireCurrent(value && lib.CFGetTypeID(value) === lib.AXValueGetTypeID() &&
        lib.AXValueGetValue(value, type, ptr(pair)) && pair[0] === x && pair[1] === y);
    }
  };
  try {
    const app = element(keep(lib.AXUIElementCreateApplication(pid)));
    const main = attr(app, 'AXMainWindow');
    const win = element(attr(app, 'AXFocusedWindow') || main);
    const id = new Uint32Array(1);
    // snapshotRoots may include *both* windows. A mismatched main window
    // isn't a usable fallback, even when AXFocusedWindow is the right one.
    requireCurrent(!main || lib.CFEqual(main, win));
    requireCurrent(lib._AXUIElementGetWindow(win, ptr(id)) === 0 && id[0] > 0);
    if (!snapshot) return id[0];
    requireCurrent(snapshot.windowFrame && snapshot.windowId === id[0]);
    checkFrame(win, snapshot.windowFrame);
    checkURLs(app);
    checkURLs(win);
    const focused = attr(app, 'AXFocusedUIElement');
    if (focused) checkURLs(element(focused));
    if (!dispatch) return id[0];

    const { node, action, guard } = dispatch;
    const frame = node.frame;
    requireCurrent(frame);
    // Hit-test within this process solely to acquire an AX reference. Never
    // send a coordinate event, guess a nearby item or search by fuzzy label.
    const hit = new BigUint64Array(1);
    requireCurrent(lib.AXUIElementCopyElementAtPosition(app, frame.x + frame.width / 2,
      frame.y + frame.height / 2, ptr(hit)) === 0);
    let item = element(keep(hit[0]));
    let target = 0n;
    for (let depth = 0; depth < 32 && !lib.CFEqual(item, win); depth++) {
      checkURLs(item);
      if (!target && text(item, 'AXRole') === node.role) target = item;
      item = element(attr(item, 'AXParent'));
    }
    requireCurrent(target && lib.CFEqual(item, win));
    checkFrame(target, frame);
    requireCurrent(text(target, 'AXSubrole') === (node.subrole ?? '') &&
      text(target, 'AXTitle') === (node.title ?? '') &&
      text(target, 'AXDescription') === (node.description ?? '') &&
      text(target, 'AXIdentifier') === (node.identifier ?? ''));

    if (action.kind === 'key') {
      requireCurrent(node.focused && focused && lib.CFEqual(target, focused) && Object.hasOwn(keyCodes, action.key));
      const down = keep(lib.CGEventCreateKeyboardEvent(0, keyCodes[action.key], true));
      const up = keep(lib.CGEventCreateKeyboardEvent(0, keyCodes[action.key], false));
      lib.CGEventSetFlags(down, 0);
      lib.CGEventSetFlags(up, 0);
      const currentFocus = attr(app, 'AXFocusedUIElement');
      requireCurrent(currentFocus && lib.CFEqual(target, currentFocus));
      guard();
      lib.CGEventPostToPid(pid, down);
      lib.CGEventPostToPid(pid, up);
    } else if (action.kind === 'fill') {
      const key = str('AXValue');
      const value = str(action.text);
      guard();
      if (lib.AXUIElementSetAttributeValue(target, key, value) !== 0) throw new LiveDriverError('failed');
      const actual = attr(target, 'AXValue');
      if (!actual || !lib.CFEqual(value, actual)) throw new LiveDriverError('failed');
    } else {
      const name = action.kind === 'click' ? 'AXPress' : action.direction === 'up' ? 'AXScrollUpByPage' : 'AXScrollDownByPage';
      if (!node.actions.includes(name)) throw new LiveDriverError('unsupported');
      const operation = str(name);
      guard();
      if (lib.AXUIElementPerformAction(target, operation) !== 0) throw new LiveDriverError('failed');
    }
    return id[0];
  } finally {
    for (const ref of refs) lib.CFRelease(ref);
  }
}
