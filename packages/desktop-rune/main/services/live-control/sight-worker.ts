import { dlopen, FFIType as F, ptr, toArrayBuffer } from 'bun:ffi';
import type { LiveRect } from '@stella/contracts/desktop/live-control';
import type { MenuPress, ScreenWindow, SightAsk, SightReply, Shot, Under } from './sight.js';

/**
 * Looks at the screen for Live control, on a thread of its own: a still of a whole display takes about 30 ms, and an app
 * that is slow to say what is under a point must not hold up anything else. Nothing is written to disk.
 */
declare const self: Worker;

const { symbols: cg } = dlopen('/System/Library/Frameworks/CoreGraphics.framework/CoreGraphics', {
  CGPreflightScreenCaptureAccess: { args: [], returns: F.bool },
  CGGetDisplaysWithPoint: { args: [F.f64, F.f64, F.u32, F.ptr, F.ptr], returns: F.i32 },
  CGMainDisplayID: { args: [], returns: F.u32 },
  CGDisplayCreateImage: { args: [F.u32], returns: F.u64 },
  CGWindowListCopyWindowInfo: { args: [F.u32, F.u32], returns: F.u64 },
  CGWindowListCreateImageFromArray: { args: [F.f64, F.f64, F.f64, F.f64, F.u64, F.u32], returns: F.u64 },
  CGRectMakeWithDictionaryRepresentation: { args: [F.u64, F.ptr], returns: F.bool },
  CGImageGetWidth: { args: [F.u64], returns: F.u64 },
  CGImageGetHeight: { args: [F.u64], returns: F.u64 },
  CGColorSpaceCreateDeviceRGB: { args: [], returns: F.u64 },
  CGBitmapContextCreate: { args: [F.u64, F.u64, F.u64, F.u64, F.u64, F.u64, F.u32], returns: F.u64 },
  CGBitmapContextGetData: { args: [F.u64], returns: F.ptr },
  CGBitmapContextCreateImage: { args: [F.u64], returns: F.u64 },
  CGContextSetInterpolationQuality: { args: [F.u64, F.i32], returns: F.void },
  CGContextDrawImage: { args: [F.u64, F.f64, F.f64, F.f64, F.f64, F.u64], returns: F.void },
});
const { symbols: cf } = dlopen('/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation', {
  CFRelease: { args: [F.u64], returns: F.void },
  CFRetain: { args: [F.u64], returns: F.u64 },
  CFBooleanGetValue: { args: [F.u64], returns: F.bool },
  CFStringCreateWithCString: { args: [F.u64, F.ptr, F.u32], returns: F.u64 },
  CFStringGetCString: { args: [F.u64, F.ptr, F.i64, F.u32], returns: F.bool },
  CFGetTypeID: { args: [F.u64], returns: F.u64 },
  CFStringGetTypeID: { args: [], returns: F.u64 },
  CFArrayCreate: { args: [F.u64, F.ptr, F.i64, F.u64], returns: F.u64 },
  CFArrayGetTypeID: { args: [], returns: F.u64 },
  CFArrayGetCount: { args: [F.u64], returns: F.i64 },
  CFArrayGetValueAtIndex: { args: [F.u64, F.i64], returns: F.u64 },
  CFDictionaryGetValue: { args: [F.u64, F.u64], returns: F.u64 },
  CFDictionaryCreateMutable: { args: [F.u64, F.i64, F.u64, F.u64], returns: F.u64 },
  CFDictionarySetValue: { args: [F.u64, F.u64, F.u64], returns: F.void },
  CFNumberCreate: { args: [F.u64, F.i64, F.ptr], returns: F.u64 },
  CFNumberGetValue: { args: [F.u64, F.i64, F.ptr], returns: F.bool },
  CFDataCreateMutable: { args: [F.u64, F.i64], returns: F.u64 },
  CFDataGetLength: { args: [F.u64], returns: F.i64 },
  CFDataGetBytePtr: { args: [F.u64], returns: F.ptr },
});
const { symbols: io } = dlopen('/System/Library/Frameworks/ImageIO.framework/ImageIO', {
  CGImageDestinationCreateWithData: { args: [F.u64, F.u64, F.u64, F.u64], returns: F.u64 },
  CGImageDestinationAddImage: { args: [F.u64, F.u64, F.u64], returns: F.void },
  CGImageDestinationFinalize: { args: [F.u64], returns: F.bool },
});
const { symbols: ax } = dlopen('/System/Library/Frameworks/ApplicationServices.framework/ApplicationServices', {
  AXUIElementCreateSystemWide: { args: [], returns: F.u64 },
  AXUIElementCreateApplication: { args: [F.i32], returns: F.u64 },
  AXUIElementPerformAction: { args: [F.u64, F.u64], returns: F.i32 },
  AXUIElementSetMessagingTimeout: { args: [F.u64, F.f32], returns: F.i32 },
  AXUIElementCopyElementAtPosition: { args: [F.u64, F.f32, F.f32, F.ptr], returns: F.i32 },
  AXUIElementCopyAttributeValue: { args: [F.u64, F.u64, F.ptr], returns: F.i32 },
  AXValueGetValue: { args: [F.u64, F.u32, F.ptr], returns: F.bool },
  AXUIElementCopyActionNames: { args: [F.u64, F.ptr], returns: F.i32 },
  AXUIElementSetAttributeValue: { args: [F.u64, F.u64, F.u64], returns: F.i32 },
  AXUIElementGetPid: { args: [F.u64, F.ptr], returns: F.i32 },
  _AXUIElementGetWindow: { args: [F.u64, F.ptr], returns: F.i32 },
});
const { symbols: objc } = dlopen('/usr/lib/libobjc.A.dylib', {
  objc_getClass: { args: [F.cstring], returns: F.u64 },
  sel_registerName: { args: [F.cstring], returns: F.u64 },
  objc_msgSend: { args: [F.u64, F.u64, F.bool], returns: F.u64 },
});
/** Who has the keyboard is asked of the screen itself: the system's list of running apps can have lost one that is in front. */
const { symbols: sky } = dlopen('/System/Library/PrivateFrameworks/SkyLight.framework/SkyLight', {
  SLSMainConnectionID: { args: [], returns: F.i32 },
  SLSGetWindowOwner: { args: [F.i32, F.u32, F.ptr], returns: F.i32 },
  SLSGetConnectionPSN: { args: [F.i32, F.ptr], returns: F.i32 },
  _SLPSGetFrontProcess: { args: [F.ptr], returns: F.i32 },
});
/** Whether keys go to the app this window belongs to. Null when that can't be told. */
function keyboard(windowId: number): boolean | null {
  const [owner, its, front] = [new Int32Array(1), new Uint32Array(2), new Uint32Array(2)];
  if (sky.SLSGetWindowOwner(sky.SLSMainConnectionID(), windowId, ptr(owner)) || sky.SLSGetConnectionPSN(owner[0]!, ptr(its)) || sky._SLPSGetFrontProcess(ptr(front))) return null;
  return its[0] === front[0] && its[1] === front[1];
}
const plainText = (value: string) => Buffer.from(`${value}\0`);
/** Core Foundation's own true and false, which a number wraps. */
const yesNo = (value: boolean) => BigInt(objc.objc_msgSend(objc.objc_getClass(plainText('NSNumber')), objc.sel_registerName(plainText('numberWithBool:')), value));

const UTF8 = 0x08000100;
const LONG_EDGE = 1710;
const QUALITY = 0.68;
const TILE = 8;
const ANSWER_S = 0.25;
const AROUND_MS = 120;
const INSIDE_MS = 160;
const MOST_INSIDE = 90;

const strings = new Map<string, bigint>();
/** Core Foundation strings for names used over and over: made once and kept. */
const name = (text: string): bigint => {
  let made = strings.get(text);
  if (!made) strings.set(text, (made = cf.CFStringCreateWithCString(0n, ptr(Buffer.from(`${text}\0`)), UTF8)));
  return made;
};
const text = (ref: bigint): string => {
  if (!ref || cf.CFGetTypeID(ref) !== cf.CFStringGetTypeID()) return '';
  const out = Buffer.alloc(2048);
  return cf.CFStringGetCString(ref, ptr(out), BigInt(out.length), UTF8) ? out.toString('utf8', 0, out.indexOf(0)) : '';
};
const number = (ref: bigint): number => {
  const out = new Float64Array(1);
  return ref && cf.CFNumberGetValue(ref, 13n, ptr(out)) ? out[0]! : 0;
};
const quality = cf.CFDictionaryCreateMutable(0n, 0n, 0n, 0n);
cf.CFDictionarySetValue(quality, name('kCGImageDestinationLossyCompressionQuality'), cf.CFNumberCreate(0n, 13n, ptr(new Float64Array([QUALITY]))));

/** Stella's own windows: the app that shows them is the parent of the process this runs in. */
const own = (pid: number) => pid === process.pid || pid === process.ppid;
/** Her orb, words and field, which lie over everything. Stella's main window is an app window like any other. */
const floats = (w: ScreenWindow) => own(w.pid) && w.layer !== 0;
/** Every window on screen, frontmost first: pop-ups, menus and sheets are windows of their own. */
function windows(everywhere = false): ScreenWindow[] {
  // 1 is what is on screen now; 0 also has other desktops and what was put away.
  const list = cg.CGWindowListCopyWindowInfo(everywhere ? 0 : 1, 0);
  if (!list) return [];
  const found: ScreenWindow[] = [];
  for (let i = 0n; i < cf.CFArrayGetCount(list); i++) {
    const info = cf.CFArrayGetValueAtIndex(list, i);
    const get = (key: string) => cf.CFDictionaryGetValue(info, name(key));
    const rect = new Float64Array(4);
    const bounds = get('kCGWindowBounds');
    if (!bounds || !cg.CGRectMakeWithDictionaryRepresentation(bounds, ptr(rect)) || number(get('kCGWindowAlpha')) < 0.05) continue;
    found.push({
      pid: number(get('kCGWindowOwnerPID')),
      windowId: number(get('kCGWindowNumber')),
      layer: number(get('kCGWindowLayer')),
      owner: text(get('kCGWindowOwnerName')),
      title: text(get('kCGWindowName')),
      frame: { x: rect[0]!, y: rect[1]!, width: rect[2]!, height: rect[3]! },
    });
  }
  cf.CFRelease(list);
  return found;
}

const displayAt = (at: { x: number; y: number }): number => {
  const ids = new Uint32Array(1);
  const count = new Uint32Array(1);
  cg.CGGetDisplaysWithPoint(at.x, at.y, 1, ptr(ids), ptr(count));
  return count[0] ? ids[0]! : cg.CGMainDisplayID();
};

/** How bright each small square of a drawn picture is. */
function brightness(pixels: Uint8Array, width: number, across: number, down: number): Uint8Array {
  const tiles = new Uint8Array(across * down);
  for (let ty = 0; ty < down; ty++) {
    for (let tx = 0; tx < across; tx++) {
      let sum = 0;
      for (let y = 0; y < TILE; y++) {
        let p = ((ty * TILE + y) * width + tx * TILE) * 4;
        for (let x = 0; x < TILE; x++, p += 4) sum += pixels[p]! + pixels[p + 1]! * 2 + pixels[p + 2]!;
      }
      tiles[ty * across + tx] = sum / (TILE * TILE * 4);
    }
  }
  return tiles;
}

const imageOf = (area: LiveRect, shown: ScreenWindow[]): bigint => {
  const ids = BigUint64Array.from(shown.map((w) => BigInt(w.windowId)));
  if (!ids.length) return 0n;
  const array = cf.CFArrayCreate(0n, ptr(ids), BigInt(ids.length), 0n);
  const image = cg.CGWindowListCreateImageFromArray(area.x, area.y, area.width, area.height, array, 0);
  cf.CFRelease(array);
  return image;
};

/** The same small squares of one spot, as it is this instant and without Stella's own pointer over it. */
function patch(area: LiveRect, across: number, down: number, only: number[] | null): Uint8Array | null {
  if (!cg.CGPreflightScreenCaptureAccess()) return null;
  const image = imageOf(area, windows().filter((w) => !floats(w) && (!only || only.includes(w.pid))));
  if (!image) return null;
  const width = across * TILE;
  const height = down * TILE;
  const space = cg.CGColorSpaceCreateDeviceRGB();
  const context = cg.CGBitmapContextCreate(0n, BigInt(width), BigInt(height), 8n, BigInt(width * 4), space, 5);
  cg.CGContextSetInterpolationQuality(context, 2);
  cg.CGContextDrawImage(context, 0, 0, width, height, image);
  const tiles = brightness(new Uint8Array(toArrayBuffer(cg.CGBitmapContextGetData(context)!, 0, width * height * 4)), width, across, down);
  for (const ref of [image, context, space]) cf.CFRelease(ref);
  return tiles;
}

/** Flat areas and text compress well without losing even the smallest print. Photos and video do not. */
function mostlyFlat(pixels: Uint8Array): boolean {
  let same = 0;
  let total = 0;
  // Sample adjacent pairs across the image, not just the upper-left corner or a single column.
  for (let p = 0; p + 7 < pixels.length; p += 227 * 4) {
    if (pixels[p] === pixels[p + 4] && pixels[p + 1] === pixels[p + 5] && pixels[p + 2] === pixels[p + 6]) same++;
    total++;
  }
  return same > total * 0.8;
}

function imageBytes(image: bigint, bitmap: boolean): Buffer | null {
  const data = cf.CFDataCreateMutable(0n, 0n);
  const destination = io.CGImageDestinationCreateWithData(data, name(bitmap ? 'com.microsoft.bmp' : 'public.jpeg'), 1n, 0n);
  try {
    if (!destination) return null;
    io.CGImageDestinationAddImage(destination, image, bitmap ? 0n : quality);
    if (!io.CGImageDestinationFinalize(destination)) return null;
    // Copy out of the native buffer before it is released.
    return Buffer.from(new Uint8Array(toArrayBuffer(cf.CFDataGetBytePtr(data)!, 0, Number(cf.CFDataGetLength(data)))));
  } finally {
    if (destination) cf.CFRelease(destination);
    cf.CFRelease(data);
  }
}

/** Encode once for the whole conversation, at full size. The bitmap is an uncompressed handoff to Bun. */
async function encode(image: bigint, pixels: Uint8Array): Promise<string | null> {
  if (typeof Bun.Image === 'function') {
    const bitmap = imageBytes(image, true);
    if (bitmap) {
      try {
        // Preserve UI text exactly. For detailed screens, lossy WebP keeps the full resolution
        // but costs much less to resend on each turn than ImageIO JPEG.
        const options = mostlyFlat(pixels) ? { lossless: true } : { quality: 70 };
        return `data:image/webp;base64,${await new Bun.Image(bitmap).webp(options).toBase64()}`;
      } catch {
        // A runtime without WebP can still use ImageIO.
      }
    }
  }
  const jpeg = imageBytes(image, false);
  return jpeg ? `data:image/jpeg;base64,${jpeg.toString('base64')}` : null;
}
async function shoot(at: { x: number; y: number }, area: LiveRect, only: number[] | null): Promise<Shot | null> {
  if (!cg.CGPreflightScreenCaptureAccess()) return null;
  const started = performance.now();
  const all = windows();
  let image: bigint;
  if (only) {
    // Test copies: nothing on this Mac but the app being worked on is ever in the picture.
    image = imageOf(area, all.filter((w) => !floats(w) && only.includes(w.pid)));
  } else {
    // Without her own orb and words over it: she took them for part of the app.
    image = imageOf(area, all.filter((w) => !floats(w))) || cg.CGDisplayCreateImage(displayAt(at));
  }
  if (!image) return null;
  const from = { width: Number(cg.CGImageGetWidth(image)), height: Number(cg.CGImageGetHeight(image)) };
  const scale = Math.min(1, LONG_EDGE / Math.max(from.width, from.height));
  const width = Math.round(from.width * scale);
  const height = Math.round(from.height * scale);
  const space = cg.CGColorSpaceCreateDeviceRGB();
  const context = cg.CGBitmapContextCreate(0n, BigInt(width), BigInt(height), 8n, BigInt(width * 4), space, 5);
  cg.CGContextSetInterpolationQuality(context, 2);
  cg.CGContextDrawImage(context, 0, 0, width, height, image);
  cf.CFRelease(image);
  const small = cg.CGBitmapContextCreateImage(context);
  const pixels = new Uint8Array(toArrayBuffer(cg.CGBitmapContextGetData(context)!, 0, width * height * 4));
  const across = Math.floor(width / TILE);
  const down = Math.floor(height / TILE);
  const tiles = brightness(pixels, width, across, down);
  let picture: string | null;
  try {
    picture = await encode(small, pixels);
  } finally {
    for (const ref of [small, context, space]) cf.CFRelease(ref);
  }
  if (!picture) return null;
  return {
    picture,
    area,
    width,
    height,
    kB: Math.round(((picture.length - picture.indexOf(',') - 1) * 0.75) / 1024),
    ms: Math.round(performance.now() - started),
    tiles,
    across,
    // Not the width over the count: what is left over at the edge has no square, and the difference adds up across.
    tile: (TILE * area.width) / width,
    windows: all.filter((w) => !floats(w) && (!only || only.includes(w.pid))),
  };
}

const attribute = (element: bigint, key: string): bigint => {
  const out = new BigUint64Array(1);
  return ax.AXUIElementCopyAttributeValue(element, name(key), ptr(out)) === 0 ? out[0]! : 0n;
};
const said = (element: bigint, key: string): string => {
  const value = attribute(element, key);
  const found = text(value);
  if (value) cf.CFRelease(value);
  return found;
};
const presses = (element: bigint): boolean => {
  const out = new BigUint64Array(1);
  if (ax.AXUIElementCopyActionNames(element, ptr(out)) !== 0 || !out[0]) return false;
  let found = false;
  for (let i = 0n; i < cf.CFArrayGetCount(out[0]); i++) found ||= text(cf.CFArrayGetValueAtIndex(out[0], i)) === 'AXPress';
  cf.CFRelease(out[0]);
  return found;
};

const frameOf = (element: bigint): LiveRect | null => {
  const value = attribute(element, 'AXFrame');
  if (!value) return null;
  const rect = new Float64Array(4);
  const got = ax.AXValueGetValue(value, 3, ptr(rect));
  cf.CFRelease(value);
  return got ? { x: rect[0]!, y: rect[1]!, width: rect[2]!, height: rect[3]! } : null;
};

const pidOf = (element: bigint): number => {
  const out = new Int32Array(1);
  return ax.AXUIElementGetPid(element, ptr(out)) === 0 ? out[0]! : 0;
};
/** Two windows of one app are told apart by the number the screen gives each. */
const windowOf = (pid: number, windowId: number | null): bigint => {
  const app = ax.AXUIElementCreateApplication(pid);
  ax.AXUIElementSetMessagingTimeout(app, ANSWER_S * 2);
  const list = attribute(app, 'AXWindows');
  let found = 0n;
  if (list && cf.CFGetTypeID(list) === cf.CFArrayGetTypeID()) {
    const id = new Uint32Array(1);
    for (let i = 0n; !found && i < cf.CFArrayGetCount(list); i++) {
      const window = cf.CFArrayGetValueAtIndex(list, i);
      if (windowId === null || (ax._AXUIElementGetWindow(window, ptr(id)) === 0 && id[0] === windowId)) found = cf.CFRetain(window);
    }
  }
  if (list) cf.CFRelease(list);
  cf.CFRelease(app);
  return found;
};

/** Brings a running app forward, by its process: the system can lose track of an app that is still there, and would start it a second time. */
function raise(pid: number, windowId: number | null): boolean {
  const window = windowOf(pid, windowId);
  if (window) {
    ax.AXUIElementSetAttributeValue(window, name('AXMinimized'), yesNo(false));
    ax.AXUIElementSetAttributeValue(window, name('AXMain'), yesNo(true));
    ax.AXUIElementPerformAction(window, name('AXRaise'));
    cf.CFRelease(window);
  }
  const app = ax.AXUIElementCreateApplication(pid);
  ax.AXUIElementSetMessagingTimeout(app, ANSWER_S * 2);
  const took = ax.AXUIElementSetAttributeValue(app, name('AXFrontmost'), yesNo(true)) === 0;
  cf.CFRelease(app);
  return took;
}

/** Puts an app's windows away, or back where they were. */
function hide(pid: number, away: boolean): boolean {
  const app = ax.AXUIElementCreateApplication(pid);
  ax.AXUIElementSetMessagingTimeout(app, ANSWER_S * 2);
  const took = ax.AXUIElementSetAttributeValue(app, name('AXHidden'), yesNo(away)) === 0;
  cf.CFRelease(app);
  return took;
}

/** The nearest part around a point that can be pressed, as its app describes it. */
function partAt(x: number, y: number): Under | null {
  const system = ax.AXUIElementCreateSystemWide();
  ax.AXUIElementSetMessagingTimeout(system, ANSWER_S);
  const out = new BigUint64Array(1);
  const failed = ax.AXUIElementCopyElementAtPosition(system, x, y, ptr(out));
  cf.CFRelease(system);
  let element = failed ? 0n : out[0]!;
  let part: Under | null = null;
  for (let up = 0; element && up < 5; up++) {
    ax.AXUIElementSetMessagingTimeout(element, ANSWER_S);
    const frame = presses(element) ? frameOf(element) : null;
    if (frame) {
      const secure = said(element, 'AXSubrole') === 'AXSecureTextField';
      part = { pid: pidOf(element), role: secure ? 'AXSecureTextField' : said(element, 'AXRole'), label: said(element, 'AXTitle') || said(element, 'AXDescription') || said(element, 'AXHelp'), frame, away: 0 };
      break;
    }
    const parent = attribute(element, 'AXParent');
    cf.CFRelease(element);
    element = parent;
  }
  if (element) cf.CFRelease(element);
  return part;
}

/** What is under a point (away 0), then what can be pressed close around it, nearest first. */
function under(x: number, y: number): Under[] {
  const until = performance.now() + AROUND_MS;
  const parts: Under[] = [];
  for (const away of [0, 14, 28]) {
    for (let turn = 0; turn < (away ? 8 : 1); turn++) {
      if (performance.now() > until) return parts;
      const angle = (turn * Math.PI) / 4;
      const part = partAt(x + away * Math.cos(angle), y + away * Math.sin(angle));
      if (part && !parts.some((one) => one.label === part.label && one.frame.x === part.frame.x && one.frame.y === part.frame.y)) parts.push({ ...part, away });
    }
  }
  return parts;
}

const labelOf = (element: bigint) => said(element, 'AXTitle') || said(element, 'AXDescription') || said(element, 'AXHelp');

/** What can be pressed in the pop-up, menu or sheet at a point: windows of their own that the app in front leaves out. */
function inside(x: number, y: number): Under[] {
  const until = performance.now() + INSIDE_MS;
  const system = ax.AXUIElementCreateSystemWide();
  ax.AXUIElementSetMessagingTimeout(system, ANSWER_S);
  const out = new BigUint64Array(1);
  const failed = ax.AXUIElementCopyElementAtPosition(system, x, y, ptr(out));
  cf.CFRelease(system);
  let root = failed ? 0n : out[0]!;
  for (let up = 0; root && up < 14 && !/^AX(?:Popover|Menu|Sheet|Window|Drawer)$/u.test(said(root, 'AXRole')); up++) {
    const parent = attribute(root, 'AXParent');
    cf.CFRelease(root);
    root = parent;
  }
  return root ? within(root, until) : [];
}
/** The same for one whole window, for an app whose controls can't be read the usual way. */
function controls(pid: number, windowId: number): Under[] {
  const root = windowOf(pid, windowId);
  return root ? within(root, performance.now() + INSIDE_MS * 3) : [];
}
function within(root: bigint, until: number): Under[] {
  const parts: Under[] = [];
  const walk = (element: bigint, depth: number) => {
    if (depth > 12 || parts.length >= MOST_INSIDE || performance.now() > until) return;
    const role = said(element, 'AXRole');
    if (depth && (presses(element) || /^AX(?:TextField|TextArea|SearchField|Row)$/u.test(role))) {
      const frame = frameOf(element);
      const label = labelOf(element);
      if (frame && frame.width > 2 && frame.height > 2) parts.push({ role, label, frame, away: 0 });
    }
    const children = attribute(element, 'AXChildren');
    if (!children) return;
    if (cf.CFGetTypeID(children) === cf.CFArrayGetTypeID()) {
      for (let i = 0n; i < cf.CFArrayGetCount(children); i++) walk(cf.CFArrayGetValueAtIndex(children, i), depth + 1);
    }
    cf.CFRelease(children);
  };
  walk(root, 0);
  cf.CFRelease(root);
  return parts;
}

const plainName = (label: string) => label.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
type MenuItem = { item: bigint; label: string; below: () => bigint };
/** Lists read from an app's menus. What is in one lives only as long as the list does, so all go together at the end. */
let lent: bigint[] = [];
const listed = (element: bigint): bigint[] => {
  const children = element && attribute(element, 'AXChildren');
  if (!children) return [];
  lent.push(children);
  if (cf.CFGetTypeID(children) !== cf.CFArrayGetTypeID()) return [];
  return Array.from({ length: Number(cf.CFArrayGetCount(children)) }, (_, i) => cf.CFArrayGetValueAtIndex(children, BigInt(i)));
};
/** What is directly in a menu or a menu bar, with the menu that hangs off each. */
const itemsOf = (menu: bigint): MenuItem[] => listed(menu).map((item) => ({ item, label: said(item, 'AXTitle'), below: () => listed(item)[0] ?? 0n }));
const enabled = (item: bigint) => {
  const value = attribute(item, 'AXEnabled');
  if (!value) return true;
  const on = cf.CFBooleanGetValue(value);
  cf.CFRelease(value);
  return on;
};
/** An app's own menus, worked by name: no pointer, no aim, and nothing opens on screen. */
function menu(pid: number, path: string[], press: boolean): MenuPress {
  try {
    return inMenus(pid, path.filter((one) => plainName(one)), press);
  } finally {
    for (const list of lent) cf.CFRelease(list);
    lent = [];
  }
}
function inMenus(pid: number, path: string[], press: boolean): MenuPress {
  const app = ax.AXUIElementCreateApplication(pid);
  ax.AXUIElementSetMessagingTimeout(app, 1);
  const bar = attribute(app, 'AXMenuBar');
  cf.CFRelease(app);
  if (!bar) return { item: null, choices: [] };
  lent.push(bar);
  if (!path.length) return { item: null, choices: itemsOf(bar).map((one) => one.label).filter((label) => label && label !== 'Apple') };
  const take = (item: bigint, label: string): MenuPress => {
    if (!enabled(item)) return { item: null, choices: [`(${label} is greyed out right now)`] };
    if (press && ax.AXUIElementPerformAction(item, name('AXPress')) !== 0) return { item: null, choices: [`(${label} did not take it)`] };
    return { item: label, choices: [] };
  };
  const quits = path.length === 1 && plainName(path[0]!) === 'quit';
  if (quits) {
    let nth = 0;
    for (const { below } of itemsOf(bar)) {
      if (nth++ !== 1) continue;
      for (const { item, label } of itemsOf(below())) {
        const mods = attribute(item, 'AXMenuItemCmdModifiers');
        const plainKey = number(mods) === 0;
        if (mods) cf.CFRelease(mods);
        if (said(item, 'AXMenuItemCmdChar') === 'Q' && plainKey) return take(item, label);
      }
    }
    return { item: null, choices: [] };
  }
  // A name alone may be in any menu.
  if (path.length === 1) {
    for (const { below, label } of itemsOf(bar)) {
      if (plainName(label) === plainName(path[0]!)) return { item: null, choices: [...itemsOf(below())].map((one) => one.label).filter(Boolean) };
      for (const inner of itemsOf(below())) if (plainName(inner.label) === plainName(path[0]!)) return take(inner.item, `${label} > ${inner.label}`);
    }
  }
  let here = bar;
  const names: string[] = [];
  for (const [at, wanted] of path.entries()) {
    const all = [...itemsOf(here)];
    const next = all.find((one) => plainName(one.label) === plainName(wanted));
    if (!next) return { item: null, choices: all.map((one) => one.label).filter((label) => label && label !== 'Apple') };
    names.push(next.label);
    const below = next.below();
    if (at === path.length - 1) return below ? { item: null, choices: [...itemsOf(below)].map((one) => one.label).filter(Boolean) } : take(next.item, names.join(' > '));
    if (!below) return { item: null, choices: [] };
    here = below;
  }
  return { item: null, choices: [...itemsOf(bar)].map((one) => one.label).filter((label) => label && label !== 'Apple') };
}

self.onmessage = async ({ data }: MessageEvent<SightAsk>) => {
  const answer = (): SightReply['result'] | Promise<Shot | null> => {
    switch (data.op) {
      case 'shoot':
        return shoot(data.at, data.area, data.only);
      case 'patch':
        return patch(data.area, data.across, data.down, data.only);
      case 'windows':
        return windows(data.everywhere);
      case 'raise':
        return raise(data.pid, data.windowId);
      case 'hide':
        return hide(data.pid, data.away);
      case 'keyboard':
        return keyboard(data.windowId);
      case 'controls':
        return controls(data.pid, data.windowId);
      case 'menu':
        return menu(data.pid, data.path, data.press);
      case 'inside':
        return inside(data.at.x, data.at.y);
      case 'under':
        return under(data.at.x, data.at.y);
    }
  };
  let result: SightReply['result'] = null;
  let error: string | undefined;
  try {
    result = await answer();
  } catch (failure) {
    error = failure instanceof Error ? failure.message : String(failure);
  }
  self.postMessage({ id: data.id, result, error } satisfies SightReply);
};