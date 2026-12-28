import { dlopen, FFIType as F } from 'bun:ffi';
import type { LiveRect } from '@stella/contracts/desktop/live-control';
import { bytesAt } from './com.js';
import { frameOf, outerFrameOf } from './windows.js';

/** One window's own picture, with its menus drawn over it: nothing that lies on top of it from another app. */
// Drawing handles come sign-extended, past what a number holds exactly, so they stay 64-bit integers.
const user32 = dlopen('user32.dll', {
  GetDC: { args: [F.u64], returns: F.u64 },
  ReleaseDC: { args: [F.u64, F.u64], returns: F.i32 },
  PrintWindow: { args: [F.u64, F.u64, F.u32], returns: F.i32 },
}).symbols;
const gdi32 = dlopen('gdi32.dll', {
  CreateCompatibleDC: { args: [F.u64], returns: F.u64 },
  CreateDIBSection: { args: [F.u64, F.ptr, F.u32, F.ptr, F.u64, F.u32], returns: F.u64 },
  SelectObject: { args: [F.u64, F.u64], returns: F.u64 },
  DeleteObject: { args: [F.u64], returns: F.i32 },
  DeleteDC: { args: [F.u64], returns: F.i32 },
  BitBlt: { args: [F.u64, F.i32, F.i32, F.i32, F.i32, F.u64, F.i32, F.i32, F.u32], returns: F.i32 },
  StretchBlt: { args: [F.u64, F.i32, F.i32, F.i32, F.i32, F.u64, F.i32, F.i32, F.i32, F.i32, F.u32], returns: F.i32 },
  SetStretchBltMode: { args: [F.u64, F.i32], returns: F.i32 },
  GdiFlush: { args: [], returns: F.i32 },
}).symbols;

const COVER = 0x60;
const COPY = 0x00cc0020;
const HALFTONE = 4;
const FULL_CONTENT = 2;
const HEADER = 40;
const FILE_HEADER = 14;

type Canvas = { dc: bigint; bits: number; close: () => void };
function canvas(width: number, height: number): Canvas {
  const screen = user32.GetDC(0n);
  const dc = gdi32.CreateCompatibleDC(screen);
  user32.ReleaseDC(0n, screen);
  const at = new BigUint64Array(1);
  const bitmap = gdi32.CreateDIBSection(dc, header(width, height), 0, at, 0n, 0);
  if (!bitmap) throw new Error('No room for a picture');
  const before = gdi32.SelectObject(dc, bitmap);
  return {
    dc,
    bits: Number(at[0]),
    close: () => {
      gdi32.SelectObject(dc, before);
      gdi32.DeleteObject(bitmap);
      gdi32.DeleteDC(dc);
    },
  };
}
/** 32-bit, bottom row first: how a .bmp keeps it. */
const header = (width: number, height: number): Uint8Array => {
  const view = new DataView(new ArrayBuffer(HEADER));
  view.setUint32(0, HEADER, true);
  view.setInt32(4, width, true);
  view.setInt32(8, height, true);
  view.setUint16(12, 1, true);
  view.setUint16(14, 32, true);
  return new Uint8Array(view.buffer);
};

function draw(hwnd: number, to: Canvas, x: number, y: number): boolean {
  const outer = outerFrameOf(hwnd);
  const frame = frameOf(hwnd);
  if (outer.width < 1 || outer.height < 1) return false;
  const own = canvas(outer.width, outer.height);
  try {
    if (!user32.PrintWindow(BigInt(hwnd), own.dc, FULL_CONTENT)) return false;
    gdi32.BitBlt(to.dc, x, y, frame.width, frame.height, own.dc, frame.x - outer.x, frame.y - outer.y, COPY);
    return true;
  } finally {
    own.close();
  }
}

/** How bright each small square of a picture is, for telling two apart: a compressed one differs in every byte. */
const TILE = 8;
function tilesOf(file: Uint8Array, width: number, height: number, stride: number): { tiles: Uint8Array; across: number } {
  const across = Math.floor(width / TILE);
  const down = Math.floor(height / TILE);
  const tiles = new Uint8Array(across * down);
  for (let ty = 0; ty < down; ty++) {
    for (let tx = 0; tx < across; tx++) {
      let sum = 0;
      for (let y = 0; y < TILE; y++) {
        let p = FILE_HEADER + HEADER + (height - 1 - ty * TILE - y) * stride + tx * TILE * 3;
        for (let x = 0; x < TILE; x++, p += 3) sum += file[p]! + file[p + 1]! * 2 + file[p + 2]!;
      }
      tiles[ty * across + tx] = sum / (TILE * TILE * 4);
    }
  }
  return { tiles, across };
}

/** `covered` places, in screen pixels, come out blank. */
export function photograph(hwnd: number, popups: number[], longest: number, covered: LiveRect[], drawing?: LiveRect): { file: Uint8Array; canvas?: string; tiles: Uint8Array; across: number } | null {
  const frame: LiveRect = frameOf(hwnd);
  if (frame.width < 1 || frame.height < 1) return null;
  const whole = canvas(frame.width, frame.height);
  const scale = Math.min(1, longest / Math.max(frame.width, frame.height));
  const width = Math.max(1, Math.round(frame.width * scale));
  const height = Math.max(1, Math.round(frame.height * scale));
  const small = canvas(width, height);
  try {
    if (!draw(hwnd, whole, 0, 0)) return null;
    for (const popup of popups.toReversed()) {
      const at = frameOf(popup);
      draw(popup, whole, at.x - frame.x, at.y - frame.y);
    }
    gdi32.SetStretchBltMode(small.dc, HALFTONE);
    gdi32.StretchBlt(small.dc, 0, 0, width, height, whole.dc, 0, 0, frame.width, frame.height, COPY);
    gdi32.GdiFlush();
    // Three bytes a pixel: the fourth is see-through or not, and most windows leave it unset.
    const from = bytesAt(small.bits, width * height * 4);
    const stride = (width * 3 + 3) & ~3;
    const file = new Uint8Array(FILE_HEADER + HEADER + stride * height);
    const view = new DataView(file.buffer);
    file.set([0x42, 0x4d]);
    view.setUint32(2, file.length, true);
    view.setUint32(10, FILE_HEADER + HEADER, true);
    file.set(header(width, height), FILE_HEADER);
    view.setUint16(FILE_HEADER + 14, 24, true);
    const blank = covered.map((r) => ({ left: Math.floor((r.x - frame.x) * scale), right: Math.ceil((r.x + r.width - frame.x) * scale), top: Math.floor((r.y - frame.y) * scale), bottom: Math.ceil((r.y + r.height - frame.y) * scale) }));
    let lit = false;
    for (let row = 0; row < height; row++) {
      let to = FILE_HEADER + HEADER + row * stride;
      for (let i = row * width * 4, end = i + width * 4; i < end; i += 4) {
        file[to++] = from[i]!;
        file[to++] = from[i + 1]!;
        file[to++] = from[i + 2]!;
        lit ||= from[i]! + from[i + 1]! + from[i + 2]! > 24;
      }
    }
    for (const { left, right, top, bottom } of blank) {
      const [from, to] = [Math.max(0, left), Math.min(width, right)];
      for (let y = Math.max(0, top); y < Math.min(height, bottom) && to > from; y++) {
        const row = FILE_HEADER + HEADER + (height - 1 - y) * stride;
        file.fill(COVER, row + from * 3, row + to * 3);
      }
    }
    // Hash the actual RGB image, not the screen-reader text or tile luminance:
    // selecting a tool changes the ribbon, and equal-luminance fills still count.
    let content: string | undefined;
    if (drawing) {
      const left = Math.max(0, Math.ceil((drawing.x - frame.x) * scale));
      const right = Math.min(width, Math.floor((drawing.x + drawing.width - frame.x) * scale));
      const top = Math.max(0, Math.ceil((drawing.y - frame.y) * scale));
      const bottom = Math.min(height, Math.floor((drawing.y + drawing.height - frame.y) * scale));
      if (right > left && bottom > top) {
        let hash = 0n;
        for (let y = top; y < bottom; y++) {
          const row = FILE_HEADER + HEADER + (height - 1 - y) * stride;
          hash = Bun.hash.wyhash(file.subarray(row + left * 3, row + right * 3), hash);
        }
        content = [left, top, right, bottom, hash.toString(36)].join(':');
      }
    }
    return lit ? { file, canvas: content, ...tilesOf(file, width, height, stride) } : null;
  } finally {
    whole.close();
    small.close();
  }
}

/** Look for the effect where the gesture went, not in the window title,
 * toolbar, clock or caret. Compare uncompressed color patches, including thin
 * strokes and changes between colors with the same luminance. No picture or
 * pixel data from this check is stored or sent outside the helper. */
export function gestureMarks(hwnd: number, path: { x: number; y: number }[]): Uint32Array | null {
  const frame = frameOf(hwnd);
  const capture = photograph(hwnd, [], 1024, []);
  if (!capture) return null;
  const { file } = capture;
  const view = new DataView(file.buffer, file.byteOffset, file.byteLength);
  const width = view.getInt32(18, true);
  const height = view.getInt32(22, true);
  const stride = (width * 3 + 3) & ~3;
  const marks: number[] = [];
  for (let i = 0; i < path.length; i++) {
    const a = path[Math.max(0, i - 1)]!;
    const b = path[i]!;
    const steps = Math.max(1, Math.ceil(Math.hypot(b.x - a.x, b.y - a.y) / 10));
    for (let j = 1; j <= steps; j++) {
      const x = Math.round((a.x + (b.x - a.x) * j / steps - frame.x) * width / frame.width);
      const y = Math.round((a.y + (b.y - a.y) * j / steps - frame.y) * height / frame.height);
      const left = Math.max(0, x - 7);
      const right = Math.min(width, x + 8);
      if (right <= left) continue;
      for (let row = Math.max(0, y - 7); row < Math.min(height, y + 8); row++) {
        const at = FILE_HEADER + HEADER + (height - 1 - row) * stride;
        marks.push(Bun.hash.crc32(file.subarray(at + left * 3, at + right * 3)));
      }
    }
  }
  return marks.length ? Uint32Array.from(marks) : null;
}