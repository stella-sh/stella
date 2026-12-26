import { dlopen, FFIType as F, ptr } from 'bun:ffi';
import { setTimeout as delay } from 'node:timers/promises';

/**
 * The Mac's own pointer and keyboard, worked the way a person works them: what is pressed is whatever is really at that
 * spot on screen, in any window, pop-up, menu or canvas. The same events Stella's computer use sends when it works an app
 * in front.
 */
const load = () => {
  const { symbols: cg } = dlopen('/System/Library/Frameworks/CoreGraphics.framework/CoreGraphics', {
    CGEventSourceCreate: { args: [F.i32], returns: F.u64 },
    CGEventCreate: { args: [F.u64], returns: F.u64 },
    CGEventCreateKeyboardEvent: { args: [F.u64, F.u16, F.bool], returns: F.u64 },
    CGEventKeyboardSetUnicodeString: { args: [F.u64, F.u64, F.ptr], returns: F.void },
    CGEventCreateMouseEvent: { args: [F.u64, F.u32, F.f64, F.f64, F.u32], returns: F.u64 },
    CGEventCreateScrollWheelEvent2: { args: [F.u64, F.u32, F.u32, F.i32, F.i32, F.i32], returns: F.u64 },
    CGEventSetIntegerValueField: { args: [F.u64, F.u32, F.i64], returns: F.void },
    CGEventSetFlags: { args: [F.u64, F.u64], returns: F.void },
    CGEventPost: { args: [F.u32, F.u64], returns: F.void },
    CGEventPostToPid: { args: [F.i32, F.u64], returns: F.void },
    CGEventSourceKeyState: { args: [F.i32, F.u16], returns: F.bool },
    CGEventSourceButtonState: { args: [F.i32, F.u32], returns: F.bool },
  });
  const { symbols: cf } = dlopen('/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation', {
    CFRelease: { args: [F.u64], returns: F.void },
  });
  return { ...cg, ...cf, source: cg.CGEventSourceCreate(1) };
};
let native: ReturnType<typeof load> | null = null;
const lib = () => (native ??= load());

export type Place = { x: number; y: number };

/** `to`: straight to one app, when the system would hand the keys to another than the one in front. */
const post = (event: bigint, to: number | null = null) => {
  if (!event) throw new Error('No event');
  if (to === null) lib().CGEventPost(0, event);
  else lib().CGEventPostToPid(to, event);
  lib().CFRelease(event);
};

// ---- Keys ----

const PACE_MS = 4;
const ESCAPE = 53;
const CODES: Record<string, number> = {
  return: 36, enter: 36, tab: 48, space: 49, escape: ESCAPE, esc: ESCAPE, delete: 51, backspace: 51, forwarddelete: 117,
  up: 126, down: 125, left: 123, right: 124, arrowup: 126, arrowdown: 125, arrowleft: 123, arrowright: 124,
  home: 115, end: 119, pageup: 116, pagedown: 121,
  '`': 50, '-': 27, minus: 27, '=': 24, equal: 24, plus: 24, '[': 33, ']': 30, ';': 41, "'": 39, ',': 43, comma: 43, '.': 47, period: 47, '/': 44, slash: 44, '\\': 42,
  a: 0, s: 1, d: 2, f: 3, h: 4, g: 5, z: 6, x: 7, c: 8, v: 9, b: 11, q: 12, w: 13, e: 14, r: 15, y: 16, t: 17, o: 31, u: 32, i: 34, p: 35, l: 37, j: 38, k: 40, n: 45, m: 46,
  1: 18, 2: 19, 3: 20, 4: 21, 5: 23, 6: 22, 7: 26, 8: 28, 9: 25, 0: 29,
  f1: 122, f2: 120, f3: 99, f4: 118, f5: 96, f6: 97, f7: 98, f8: 100, f9: 101, f10: 109, f11: 103, f12: 111,
};
const FLAGS: Record<string, bigint> = { cmd: 0x100000n, command: 0x100000n, meta: 0x100000n, ctrl: 0x40000n, control: 0x40000n, alt: 0x80000n, option: 0x80000n, shift: 0x20000n };

const MODIFIERS = [
  { code: 59, flag: FLAGS.ctrl! },
  { code: 58, flag: FLAGS.alt! },
  { code: 56, flag: FLAGS.shift! },
  { code: 55, flag: FLAGS.cmd! },
];

/** Until when an Escape seen on the keyboard may be one Stella pressed. */
let ownEscape = 0;

/** Chords that are the Mac's own and no app's: desktops, the app switcher, Spotlight, screenshots. */
const SYSTEM_CHORD = /^(?:ctrl|control)\+(?:arrow_?)?(?:up|down|left|right)$|^(?:cmd|command)\+(?:shift\+)?(?:tab|space)$|^(?:cmd|command)\+shift\+[345]$|^f\d+$/u;
/** Presses a key or a chord. False when there is no such key. */
export function pressKey(chord: string, app: number | null = null): boolean {
  const to = SYSTEM_CHORD.test(chord.toLowerCase().replace(/\s/gu, '')) ? null : app;
  const parts = chord.toLowerCase().split('+').map((part) => part.trim());
  const key = parts.pop() || '=';
  const code = CODES[key.replace(/_/gu, '')];
  if (code === undefined || parts.some((part) => FLAGS[part] === undefined)) return false;
  if (code === ESCAPE) ownEscape = performance.now() + 200;
  const cg = lib();
  // The arrows and the keys beside and above them say so themselves on a real keyboard: without it, moving between desktops ignores them.
  const flags = parts.reduce((all, part) => all | FLAGS[part]!, (key === 'plus' ? FLAGS.shift! : 0n) | (code >= 123 && code <= 126 ? 0xa00000n : /^(?:f\d+|home|end|page_?up|page_?down|forward_?delete)$/u.test(key) ? 0x800000n : 0n));
  const send = (which: number, down: boolean, held: bigint) => {
    const event = cg.CGEventCreateKeyboardEvent(cg.source, which, down);
    if (event) cg.CGEventSetFlags(event, held);
    post(event, to);
  };
  // As on a real keyboard, the modifiers go down first and come up last: some apps only listen for that.
  const holding = MODIFIERS.filter(({ flag }) => flags & flag);
  let held = 0n;
  for (const { code: which, flag } of holding) send(which, true, (held |= flag));
  for (const down of [true, false]) send(code, down, flags);
  for (const { code: which, flag } of holding.reverse()) send(which, false, (held &= ~flag));
  return true;
}

/** Text, a character at a time: the pace a page or a text view still takes in full. */
export async function typeText(text: string, signal: AbortSignal, to: number | null = null, entering = false): Promise<void> {
  const cg = lib();
  for (const character of text) {
    signal.throwIfAborted();
    const code = character === '\n' ? CODES.return! : character === '\t' ? CODES.tab! : 0;
    const units = Uint16Array.from({ length: character.length }, (_, i) => character.charCodeAt(i));
    for (const down of [true, false]) {
      const event = cg.CGEventCreateKeyboardEvent(cg.source, code, down);
      if (event && !code) cg.CGEventKeyboardSetUnicodeString(event, BigInt(units.length), ptr(units));
      if (event) cg.CGEventSetFlags(event, 0n);
      post(event, to);
    }
    // In a grid, the first key can create an editor. Give that key one frame under load before
    // sending the rest, or the next key opens a second editor and replaces the first character.
    await delay(entering && text.length > character.length ? 40 : PACE_MS, undefined, { signal });
    entering = false;
  }
}

// ---- Pointer ----

const MOUSE = { left: { down: 1, up: 2, drag: 6, button: 0 }, right: { down: 3, up: 4, drag: 7, button: 1 } };
const MOVED = 5;
const CLICK_STATE = 1;
const STEP_MS = 12;

const mouse = (type: number, at: Place, button: number, clicks: number) => {
  const event = lib().CGEventCreateMouseEvent(lib().source, type, at.x, at.y, button);
  if (event) {
    lib().CGEventSetIntegerValueField(event, CLICK_STATE, BigInt(clicks));
    // A key the person is holding is theirs, not part of this press.
    lib().CGEventSetFlags(event, 0n);
  }
  post(event);
};

/** Waits while the person is in the middle of a press or a drag of their own. */
export async function personDone(signal: AbortSignal): Promise<void> {
  const cg = lib();
  while (cg.CGEventSourceButtonState(1, 0) || cg.CGEventSourceButtonState(1, 1)) await delay(30, undefined, { signal });
}

export async function clickAt(at: Place, side: 'left' | 'right', count: number, signal: AbortSignal): Promise<void> {
  const kind = MOUSE[side];
  mouse(MOVED, at, 0, 0);
  // A control lights up under the pointer before it takes a press.
  await delay(20);
  signal.throwIfAborted();
  for (let n = 1; n <= count; n++) {
    mouse(kind.down, at, kind.button, n);
    await delay(26);
    mouse(kind.up, at, kind.button, n);
    if (n < count) await delay(30);
  }
}

/** Presses at the first place, goes through the others and lets go at the last, or wherever it is when called off. */
export async function dragThrough(places: Place[], ms: number, signal: AbortSignal): Promise<void> {
  const first = places[0]!;
  let here = first;
  const lengths = places.slice(1).map((to, i) => Math.hypot(to.x - places[i]!.x, to.y - places[i]!.y));
  const whole = lengths.reduce((sum, one) => sum + one, 0) || 1;
  mouse(MOVED, first, 0, 0);
  await delay(20);
  signal.throwIfAborted();
  mouse(MOUSE.left.down, first, 0, 1);
  try {
    for (const [i, length] of lengths.entries()) {
      const from = places[i]!;
      const to = places[i + 1]!;
      const steps = Math.max(2, Math.round((ms * length) / whole / STEP_MS));
      for (let step = 1; step <= steps; step++) {
        await delay(STEP_MS);
        signal.throwIfAborted();
        here = { x: from.x + ((to.x - from.x) * step) / steps, y: from.y + ((to.y - from.y) * step) / steps };
        mouse(MOUSE.left.drag, here, 0, 1);
      }
    }
  } finally {
    mouse(MOUSE.left.up, here, 0, 1);
  }
}

const LINES = 12;
export function scrollAt(at: Place | null, direction: 'up' | 'down' | 'left' | 'right', pages: number): void {
  if (at) mouse(MOVED, at, 0, 0);
  const lines = Math.round(LINES * pages) * (direction === 'up' || direction === 'left' ? 1 : -1);
  const upright = direction === 'up' || direction === 'down';
  post(lib().CGEventCreateScrollWheelEvent2(lib().source, 1, 2, upright ? lines : 0, upright ? 0 : lines, 0));
}

// ---- Stopping ----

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
    const now = performance.now();
    if (down && !wasDown && now > ownEscape) {
      if (now - last < DOUBLE_MS) stop();
      last = now;
    }
    wasDown = down;
  }, POLL_MS);
  return () => clearInterval(timer);
}