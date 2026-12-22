import { dlopen, FFIType as F, ptr } from 'bun:ffi';

let user32: { GetPhysicalCursorPos: (at: ReturnType<typeof ptr>) => number } | null = null;
const at = new Int32Array(2);

/** Where the mouse is, in the screen's own pixels whatever this process thinks a pixel is. */
export function pointerAt(): { x: number; y: number } | null {
  user32 ??= dlopen('user32.dll', { GetPhysicalCursorPos: { args: [F.ptr], returns: F.i32 } }).symbols;
  return user32.GetPhysicalCursorPos(ptr(at)) ? { x: at[0]!, y: at[1]! } : null;
}
