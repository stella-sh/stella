import { dlopen, FFIType as F, ptr } from 'bun:ffi';
import { setTimeout as delay } from 'node:timers/promises';

/**
 * Text typed into one process, a character at a time. The helper leaves 20 ms between characters, which makes a
 * sentence take seconds; this is the same event at the pace a page or a text view still takes in full.
 */
const load = () => {
  const { symbols: cg } = dlopen('/System/Library/Frameworks/CoreGraphics.framework/CoreGraphics', {
    CGEventCreateKeyboardEvent: { args: [F.u64, F.u16, F.bool], returns: F.u64 },
    CGEventKeyboardSetUnicodeString: { args: [F.u64, F.u64, F.ptr], returns: F.void },
    CGEventSetFlags: { args: [F.u64, F.u64], returns: F.void },
    CGEventPostToPid: { args: [F.i32, F.u64], returns: F.void },
    CGEventCreateMouseEvent: { args: [F.u64, F.u32, F.f64, F.f64, F.u32], returns: F.u64 },
    CGEventSetIntegerValueField: { args: [F.u64, F.u32, F.i64], returns: F.void },
    CGEventSetTimestamp: { args: [F.u64, F.u64], returns: F.void },
    CGEventSetWindowLocation: { args: [F.u64, F.f64, F.f64], returns: F.void },
    CGEventSourceKeyState: { args: [F.i32, F.u16], returns: F.bool },
  });
  const { symbols: cf } = dlopen('/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation', {
    CFRelease: { args: [F.u64], returns: F.void },
  });
  return { ...cg, ...cf };
};
let native: ReturnType<typeof load> | null = null;
const lib = () => (native ??= load());

const PACE_MS = 4;
const RETURN = 36;
const TAB = 48;
const ESCAPE = 53;

export async function typeInto(pid: number, text: string, signal: AbortSignal): Promise<void> {
  const cg = lib();
  for (const character of text) {
    signal.throwIfAborted();
    const code = character === '\n' ? RETURN : character === '\t' ? TAB : 0;
    const units = Uint16Array.from({ length: character.length }, (_, i) => character.charCodeAt(i));
    for (const down of [true, false]) {
      const event = cg.CGEventCreateKeyboardEvent(0n, code, down);
      if (!event) throw new Error('No keyboard event');
      if (!code) cg.CGEventKeyboardSetUnicodeString(event, BigInt(units.length), ptr(units));
      cg.CGEventSetFlags(event, 0n);
      cg.CGEventPostToPid(pid, event);
      cg.CFRelease(event);
    }
    await delay(PACE_MS);
  }
}

const MOUSE = { left: { down: 1, up: 2, drag: 6, button: 0 }, right: { down: 3, up: 4, drag: 7, button: 1 } };
const MOVED = 5;
const CLICK_STATE = 1;
const BUTTON = 3;
const SUBTYPE = 7;
const TARGET_PID = 40;
const WINDOW = 51;
const WINDOW_UNDER = 91;
const WINDOW_FOR = 92;

export type MouseTarget = { pid: number; windowId: number; frame: Place };
type Place = { x: number; y: number };

const mouse = (to: MouseTarget, type: number, at: Place, button: number, clicks: number) => {
  const cg = lib();
  const event = cg.CGEventCreateMouseEvent(0n, type, at.x, at.y, button);
  if (!event) throw new Error('No mouse event');
  cg.CGEventSetIntegerValueField(event, CLICK_STATE, BigInt(clicks));
  cg.CGEventSetIntegerValueField(event, BUTTON, BigInt(button));
  // Which window it is for: without this an app drops a click its own pointer isn't over.
  cg.CGEventSetIntegerValueField(event, SUBTYPE, 3n);
  cg.CGEventSetIntegerValueField(event, TARGET_PID, BigInt(to.pid));
  cg.CGEventSetIntegerValueField(event, WINDOW, BigInt(to.windowId));
  cg.CGEventSetIntegerValueField(event, WINDOW_UNDER, BigInt(to.windowId));
  cg.CGEventSetIntegerValueField(event, WINDOW_FOR, BigInt(to.windowId));
  cg.CGEventSetWindowLocation(event, at.x - to.frame.x, at.y - to.frame.y);
  cg.CGEventSetTimestamp(event, process.hrtime.bigint());
  cg.CGEventSetFlags(event, 0n);
  cg.CGEventPostToPid(to.pid, event);
  cg.CFRelease(event);
};

/** A click at a place in one window, for what Accessibility has no name for: a canvas, a game, a drawing. The person's own pointer stays put. */
export async function clickAt(to: MouseTarget, at: Place, side: 'left' | 'right', count: number): Promise<void> {
  const kind = MOUSE[side];
  mouse(to, MOVED, at, 0, 0);
  for (let n = 1; n <= count; n++) {
    await delay(8);
    mouse(to, kind.down, at, kind.button, n);
    await delay(24);
    mouse(to, kind.up, at, kind.button, n);
  }
}

export async function dragBetween(to: MouseTarget, from: Place, end: Place, ms: number): Promise<void> {
  const kind = MOUSE.left;
  mouse(to, MOVED, from, 0, 0);
  mouse(to, kind.down, from, 0, 1);
  try {
    const steps = Math.max(6, Math.round(ms / 12));
    for (let i = 1; i <= steps; i++) {
      await delay(12);
      mouse(to, kind.drag, { x: from.x + ((end.x - from.x) * i) / steps, y: from.y + ((end.y - from.y) * i) / steps }, 0, 1);
    }
  } finally {
    mouse(to, kind.up, end, 0, 1);
  }
}

const HID = 1;
const DOUBLE_MS = 1_000;
const POLL_MS = 24;

/** Esc pressed twice within a second, in any app. Reads the key's state only: Esc still does its job where the person is. */
export function onDoubleEscape(stop: () => void): () => void {
  const cg = lib();
  let wasDown = cg.CGEventSourceKeyState(HID, ESCAPE);
  let last = 0;
  const timer = setInterval(() => {
    const down = cg.CGEventSourceKeyState(HID, ESCAPE);
    if (down && !wasDown) {
      const now = performance.now();
      if (now - last < DOUBLE_MS) stop();
      last = now;
    }
    wasDown = down;
  }, POLL_MS);
  return () => clearInterval(timer);
}