import { dlopen, FFIType as F, ptr, type Pointer } from 'bun:ffi';
import { setTimeout as delay } from 'node:timers/promises';
import { classOf, exists, foreground, isHers, minimized, ownerOf, rootOf } from './windows.js';

/** Keys and mouse as Windows takes them. They go to whatever is in front, so the window they are for is put there first and checked again as they are sent. */
const user32 = dlopen('user32.dll', {
  SendInput: { args: [F.u32, F.ptr, F.i32], returns: F.u32 },
  SetForegroundWindow: { args: [F.ptr], returns: F.i32 },
  ShowWindow: { args: [F.ptr, F.i32], returns: F.i32 },
  GetCursorPos: { args: [F.ptr], returns: F.i32 },
  GetSystemMetrics: { args: [F.i32], returns: F.i32 },
  WindowFromPoint: { args: [F.u64], returns: F.ptr },
  GetAsyncKeyState: { args: [F.i32], returns: F.i16 },
  MapVirtualKeyW: { args: [F.u32, F.u32], returns: F.u32 },
  VkKeyScanExW: { args: [F.u16, F.i64], returns: F.i16 },
  MapVirtualKeyExW: { args: [F.u32, F.u32, F.i64], returns: F.u32 },
  GetKeyboardLayout: { args: [F.u32], returns: F.i64 },
  GetKeyState: { args: [F.i32], returns: F.i16 },
  GetWindowThreadProcessId: { args: [F.ptr, F.ptr], returns: F.u32 },
  GetGUIThreadInfo: { args: [F.u32, F.ptr], returns: F.i32 },
  GetWindowLongW: { args: [F.ptr, F.i32], returns: F.i32 },
  SendMessageTimeoutW: { args: [F.ptr, F.u32, F.u64, F.i64, F.u32, F.u32, F.ptr], returns: F.i64 },
}).symbols;

export class InputRefused extends Error {}
export class CalledOff extends InputRefused {}

/** Set while a request runs that the person has since called off: from then on nothing more of it is sent. */
let calledOff: () => boolean = () => false;
export const callOffWhen = (stopped: () => boolean): void => void (calledOff = stopped);
export const goOn = (): void => {
  if (calledOff()) throw new CalledOff('They said stop, so this wasn’t done.');
};

const SIZE = 40;
const MOUSE = 0;
const KEYBOARD = 1;
const send = (events: Array<(at: DataView) => void>): void => {
  const bytes = new ArrayBuffer(SIZE * events.length);
  events.forEach((fill, i) => fill(new DataView(bytes, SIZE * i, SIZE)));
  if (events.length && user32.SendInput(events.length, new Uint8Array(bytes), SIZE) !== events.length) throw new InputRefused('Windows didn’t let Stella type or click there. The app may be running as administrator.');
};
const RIGHT_SIDE = 1;
const UP = 2;
const UNICODE = 4;
const key = (code: number, up: boolean) => (at: DataView) => {
  at.setUint32(0, KEYBOARD, true);
  at.setUint16(8, code, true);
  at.setUint16(10, user32.MapVirtualKeyW(code, 0), true);
  at.setUint32(12, (EXTENDED.has(code) ? RIGHT_SIDE : 0) | (up ? UP : 0), true);
};
const unit = (code: number, up: boolean) => (at: DataView) => {
  at.setUint32(0, KEYBOARD, true);
  at.setUint16(10, code, true);
  at.setUint32(12, UNICODE | (up ? UP : 0), true);
};
const button = (flags: number) => (at: DataView) => {
  at.setUint32(0, MOUSE, true);
  at.setUint32(20, flags, true);
};

const CTRL = 0x11;
const SHIFT = 0x10;
const ALT = 0x12;
const WIN = 0x5b;
const RETURN = 0x0d;
const TAB = 0x09;
const ESCAPE = 0x1b;
const EXTENDED = new Set([0x21, 0x22, 0x23, 0x24, 0x25, 0x26, 0x27, 0x28, 0x2d, 0x2e, WIN, 0x5d]);
const HELD = [CTRL, SHIFT, ALT, WIN, 0x5c];
const MODIFIERS: Record<string, number> = { ctrl: CTRL, control: CTRL, cmd: CTRL, command: CTRL, shift: SHIFT, alt: ALT, option: ALT, win: WIN, windows: WIN, super: WIN };
const NAMED: Record<string, number> = {
  return: RETURN, enter: RETURN, tab: TAB, escape: ESCAPE, esc: ESCAPE, space: 0x20, backspace: 0x08, delete: 0x2e, del: 0x2e, insert: 0x2d,
  home: 0x24, end: 0x23, pageup: 0x21, pagedown: 0x22, left: 0x25, up: 0x26, right: 0x27, down: 0x28, menu: 0x5d, plus: 0xbb, minus: 0xbd,
};

function codeOf(name: string): { code: number; shift: boolean } | null {
  const plain = name.toLowerCase().replace(/^arrow/u, '').replace(/^page_/u, 'page');
  const f = /^f(\d{1,2})$/u.exec(plain);
  if (f && Number(f[1]) >= 1 && Number(f[1]) <= 24) return { code: 0x6f + Number(f[1]), shift: false };
  if (NAMED[plain]) return { code: NAMED[plain], shift: false };
  if (name.length !== 1) return null;
  const scan = user32.VkKeyScanExW(plain.charCodeAt(0), user32.GetKeyboardLayout(0));
  return scan === -1 ? null : { code: scan & 0xff, shift: ((scan >> 8) & 1) === 1 };
}

const isDown = (code: number) => (user32.GetAsyncKeyState(code) & 0x8000) !== 0;
/** Keys the person is holding down would turn typing into shortcuts. */
async function handsOff(): Promise<void> {
  for (let i = 0; i < 40 && HELD.some(isDown); i++) await delay(20);
  if (HELD.some(isDown)) throw new InputRefused('A Ctrl, Alt, Shift or Windows key is being held down.');
}

const RESTORE = 9;
const belongs = (hwnd: number, to: number): boolean => {
  for (let at = hwnd, i = 0; at && i < 8; at = ownerOf(at), i++) if (at === to) return true;
  return false;
};
/** Exactly this window. Its menus leave it in front; a dialog of its own doesn't, and would take the keys meant for it. */
export const inFront = (hwnd: number): boolean => rootOf(foreground()) === hwnd;

/** Windows only lets a program put a window in front when it had the last input, so an empty one goes first. */
export async function bringForward(hwnd: number): Promise<boolean> {
  if (!exists(hwnd)) return false;
  if (minimized(hwnd)) user32.ShowWindow(hwnd as Pointer, RESTORE);
  for (let i = 0; i < 12 && !inFront(hwnd); i++) {
    if (i % 4 === 0) {
      send([button(0)]);
      user32.SetForegroundWindow(hwnd as Pointer);
    }
    await delay(15);
  }
  return inFront(hwnd);
}
async function take(hwnd: number): Promise<void> {
  if (!(await bringForward(hwnd))) throw new InputRefused('That window could not be brought to the front.');
}

export async function press(hwnd: number, chord: string): Promise<void> {
  const parts = chord === '+' ? ['+'] : chord.split('+').map((part) => part.trim() || '+');
  const main = codeOf(parts.pop()!);
  const held = parts.map((part) => MODIFIERS[part.toLowerCase()]);
  if (!main || held.some((code) => !code)) throw new InputRefused(`There is no key called ${chord}.`);
  if (main.shift && !held.includes(SHIFT)) held.push(SHIFT);
  await take(hwnd);
  await handsOff();
  goOn();
  const codes = [...(held as number[]), main.code];
  send([...codes.map((code) => key(code, false)), ...codes.reverse().map((code) => key(code, true))]);
}

/** Where the keyboard goes inside a window: its thread, its layout and the exact box that has the focus. */
function keyboardOf(hwnd: number): { layout: bigint; box: number } {
  const thread = user32.GetWindowThreadProcessId(hwnd as Pointer, null);
  const info = new Uint8Array(72);
  const view = new DataView(info.buffer);
  view.setUint32(0, info.length, true);
  const FOCUS = 16;
  const box = user32.GetGUIThreadInfo(thread, info) ? Number(view.getBigUint64(FOCUS, true)) : 0;
  return { layout: BigInt(user32.GetKeyboardLayout(thread)), box: box || hwnd };
}

/** The key that writes a character on this keyboard. Null when it takes more than Shift, or the key waits for another. */
function keyFor(character: string, layout: bigint): { code: number; shift: boolean } | null {
  if (character === '\n') return { code: RETURN, shift: false };
  if (character === '\t') return { code: TAB, shift: false };
  if (character.length > 1) return null;
  const scan = user32.VkKeyScanExW(character.charCodeAt(0), layout);
  const [code, state] = [scan & 0xff, (scan >> 8) & 0xff];
  const TO_CHARACTER = 2;
  const waits = (user32.MapVirtualKeyExW(code, TO_CHARACTER, layout) & 0x8000_0000) !== 0;
  return scan === -1 || state > 1 || waits ? null : { code, shift: state === 1 };
}

/** Layouts that turn keys into other writing: keys sent to those would start a composition. */
const COMPOSES = new Set([0x04, 0x11, 0x12]);
const CAPS = 0x14;
/** Windows' own text boxes, Notepad's among them. Fast keys reach them out of order, so they are handed the text whole. */
const EDIT = /^(?:Edit|RichEdit.*)$/iu;
const STYLE = -16;
const READ_ONLY = 0x0800;
const SELECT = 0x00b1;
const REPLACE_SELECTION = 0x00c2;
const ABORT_IF_HUNG = 2;
function hand(box: number, text: string, replace: boolean): void {
  if (user32.GetWindowLongW(box as Pointer, STYLE) & READ_ONLY) throw new InputRefused('That box can’t be written in.');
  const ask = (message: number, first: bigint, second: bigint) => {
    if (!user32.SendMessageTimeoutW(box as Pointer, message, first, second, ABORT_IF_HUNG, 3_000, new BigUint64Array(1))) throw new InputRefused('That app isn’t answering.');
  };
  if (replace) ask(SELECT, 0n, -1n);
  const written = Buffer.from(`${text.replace(/\n/gu, '\r\n')}\0`, 'utf16le');
  const CAN_UNDO = 1n;
  ask(REPLACE_SELECTION, CAN_UNDO, BigInt(ptr(written)));
}
const RUN = 8;
const PACE_MS = 5;
const SLOW_MS = 16;
/** Browsers and apps made of web pages read every key in order, however fast. */
const WEB = /^(?:Chrome_|Mozilla|Intermediate D3D)/u;
/** Boxes Windows draws itself. They take their whole text at once when asked. */
const DRAWN = /^(?:Windows\.UI\.|Microsoft\.UI\.|ApplicationFrame|Xaml|InputSite)/u;
export const isDrawn = (hwnd: number): boolean => DRAWN.test(classOf(keyboardOf(hwnd).box));

/** Types text where the keyboard goes in a window. Each kind of box loses characters in its own way, so each has its own road. */
export async function type(hwnd: number, text: string, replace: boolean): Promise<void> {
  await take(hwnd);
  await handsOff();
  const { layout, box } = keyboardOf(hwnd);
  const kind = classOf(box);
  const characters = [...text.replace(/\r\n?/gu, '\n')];
  const check = () => {
    goOn();
    if (!inFront(hwnd)) throw new InputRefused('The person went to another window, so typing stopped partway.');
  };

  if (EDIT.test(kind)) {
    check();
    hand(box, characters.join(''), replace);
    return;
  }
  if (replace) await press(hwnd, 'ctrl+a');

  const composes = COMPOSES.has(Number(layout & 0x3ffn));
  const caps = (user32.GetKeyState(CAPS) & 1) === 1;
  const strokes = characters.map((character) => {
    const it = composes && character !== '\n' && character !== '\t' ? null : keyFor(character, layout);
    if (!it) return Array.from({ length: character.length }, (_, n) => character.charCodeAt(n)).flatMap((code) => [unit(code, false), unit(code, true)]);
    const tap = [key(it.code, false), key(it.code, true)];
    return (caps && /^\p{L}$/u.test(character) ? !it.shift : it.shift) ? [key(SHIFT, false), ...tap, key(SHIFT, true)] : tap;
  });
  const run = WEB.test(kind) ? RUN : 1;
  for (let i = 0; i < strokes.length; i += run) {
    check();
    send(strokes.slice(i, i + run).flat());
    await delay(run === 1 ? SLOW_MS : PACE_MS);
  }
}
// ---- The mouse. There is one on Windows, so it is borrowed and put back where the person had it. ----

type Place = { x: number; y: number };
const spot = new Int32Array(2);
const cursor = (): Place => {
  if (!user32.GetCursorPos(ptr(spot))) throw new InputRefused('Windows could not locate the pointer.');
  return { x: spot[0]!, y: spot[1]! };
};
// Absolute mouse packets make both the movement and its position part of the
// same input stream. SetCursorPos followed by a zero-delta move is a warp;
// applications consuming pointer history may never see the intervening path.
const MOVE_ABSOLUTE = 0x8000 | 0x4000 | 0x2000 | 1; // absolute, virtual desk, no coalescing, move
const coordinate = (pixel: number, origin: number, size: number) => {
  const offset = Math.round(pixel) - origin;
  if (offset < 0 || offset >= size) throw new InputRefused('The pointer target is outside the desktop.');
  return Math.floor((offset + 0.5) * 65536 / size);
};
const move = (at: Place) => {
  const x = coordinate(at.x, user32.GetSystemMetrics(76), user32.GetSystemMetrics(78));
  const y = coordinate(at.y, user32.GetSystemMetrics(77), user32.GetSystemMetrics(79));
  send([(event) => {
    button(MOVE_ABSOLUTE)(event);
    event.setInt32(8, x, true);
    event.setInt32(12, y, true);
  }]);
};
const near = (a: Place, b: Place) => Math.hypot(a.x - b.x, a.y - b.y) < 4;
const windowAt = (at: Place): number => {
  spot[0] = Math.round(at.x);
  spot[1] = Math.round(at.y);
  return rootOf(Number(user32.WindowFromPoint(new BigUint64Array(spot.buffer, 0, 1)[0]!) ?? 0));
};
const SIDES = { left: { down: 2, up: 4 }, right: { down: 8, up: 16 } };

const LETS_GO_MS = 250;

async function borrow(hwnd: number, at: Place, use: () => Promise<Place>): Promise<void> {
  // Do not take over a gesture in progress or release the person's button.
  for (let i = 0; isDown(1) || isDown(2); i++) {
    goOn();
    if (i >= 25) throw new InputRefused('The mouse is in use. Nothing was pressed.');
    await delay(20);
  }
  await take(hwnd);
  const top = windowAt(at);
  if (!belongs(top, hwnd) && !isHers(top)) throw new InputRefused('Something else is on top of that spot.');
  goOn();
  const before = cursor();
  move(at);
  // Her strip takes presses while the mouse rests on her, and lets go once it has left.
  for (const until = performance.now() + LETS_GO_MS; !belongs(windowAt(at), hwnd); await delay(10)) {
    if (performance.now() < until) continue;
    move(before);
    throw new InputRefused('Your own orb, or what hangs under it, is on top of that spot.');
  }
  // A move of its own, so what lights up under the pointer does before it is pressed.
  await delay(16);
  // Focus and the pointer can move while the app is waking up. Don't let a
  // click meant for a swatch or canvas go to a different spot or window.
  const arrived = cursor();
  if (isDown(1) || isDown(2) || !inFront(hwnd) || !near(arrived, at) || !belongs(windowAt(arrived), hwnd)) {
    if (near(arrived, at)) move(before);
    throw new InputRefused('The pointer or window moved before the press.');
  }
  const last = await use();
  await delay(14);
  if (near(cursor(), last)) move(before);
  // Told, so what was to follow it isn't asked for either.
  goOn();
}

export const clickAt = (hwnd: number, at: Place, side: 'left' | 'right', count: number): Promise<void> =>
  borrow(hwnd, at, async () => {
    for (let n = 0; n < count; n++) {
      if (n) await delay(40);
      if (calledOff()) break;
      send([button(SIDES[side].down)]);
      try {
        await delay(24);
        if (!isDown(side === 'left' ? 1 : 2)) throw new InputRefused('Windows did not retain the mouse press.');
      } finally {
        send([button(SIDES[side].up)]);
      }
    }
    return at;
  });

/** One gesture, including its corners: only the first point presses and only
 * the last releases. Check for a lost button, focus or pointer at every step. */
export async function drag(hwnd: number, places: Place[], ms: number): Promise<void> {
  const from = places[0];
  if (!from || places.length < 2) throw new InputRefused('The drag needs a path.');
  const lengths = places.slice(1).map((to, i) => Math.hypot(to.x - places[i]!.x, to.y - places[i]!.y));
  const total = lengths.reduce((sum, part) => sum + part, 0);
  if (total < 1) throw new InputRefused('The drag has no distance.');
  await borrow(hwnd, from, async () => {
    goOn();
    send([button(SIDES.left.down)]);
    let last = from;
    try {
      await delay(16);
      for (const [i, length] of lengths.entries()) {
        const a = places[i]!;
        const b = places[i + 1]!;
        const steps = Math.max(1, Math.ceil(ms * length / total / 10));
        for (let j = 1; j <= steps; j++) {
          goOn();
          if (!inFront(hwnd) || !isDown(1) || !near(cursor(), last)) throw new InputRefused('The drag was interrupted before it finished.');
          last = { x: a.x + (b.x - a.x) * j / steps, y: a.y + (b.y - a.y) * j / steps };
          move(last);
          await delay(10);
        }
      }
      if (!near(cursor(), last) || !inFront(hwnd) || !isDown(1)) throw new InputRefused('The drag did not reach its destination.');
    } finally {
      send([button(SIDES.left.up)]);
    }
    return last;
  });
}
const WHEEL = { up: { flag: 0x0800, amount: 120 }, down: { flag: 0x0800, amount: -120 }, left: { flag: 0x1000, amount: -120 }, right: { flag: 0x1000, amount: 120 } };
const NOTCHES = 5;
export const wheel = (hwnd: number, at: Place, direction: keyof typeof WHEEL, pages: number): Promise<void> =>
  borrow(hwnd, at, async () => {
    for (let i = 0; i < pages * NOTCHES && !calledOff(); i++) {
      send([
        (event) => {
          event.setUint32(0, MOUSE, true);
          event.setInt32(16, WHEEL[direction].amount, true);
          event.setUint32(20, WHEEL[direction].flag, true);
        },
      ]);
      await delay(8);
    }
    return at;
  });

const DOUBLE_MS = 1_000;
const POLL_MS = 24;
/** Esc pressed twice within a second, in any app. Reads the key's state only: Esc still does its job where the person is. */
export function onDoubleEscape(stop: () => void): () => void {
  let wasDown = isDown(ESCAPE);
  let last = -Infinity;
  const timer = setInterval(() => {
    const down = isDown(ESCAPE);
    if (down && !wasDown) {
      const now = performance.now();
      if (now - last < DOUBLE_MS) stop();
      last = now;
    }
    wasDown = down;
  }, POLL_MS);
  return () => clearInterval(timer);
}