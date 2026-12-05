import type { StellaNative } from "../native";

export const N: StellaNative = globalThis.__stellaNative;
let encoder: TextEncoder | null = null;
let decoder: TextDecoder | null = null;
export const utf8 = (s: string) => (encoder ??= new TextEncoder()).encode(s);
export const fromUtf8 = (b: Uint8Array | ArrayBuffer) => (decoder ??= new TextDecoder()).decode(b);
export const view = (b: ArrayBuffer | ArrayBufferView): Uint8Array =>
  b instanceof Uint8Array ? b : b instanceof ArrayBuffer ? new Uint8Array(b) : new Uint8Array(b.buffer, b.byteOffset, b.byteLength);
/** Node's Error for a code the shim itself detects (the natives make their own). */
export function nodeError(code: string, syscall: string, path?: string, message?: string): Error & { code: string; syscall: string; path?: string } {
  const text = message ?? ({ ENOENT: "no such file or directory", EEXIST: "file already exists", ENOTDIR: "not a directory", EISDIR: "illegal operation on a directory", EINVAL: "invalid argument", ENOTSUP: "operation not supported" } as Record<string, string>)[code] ?? code;
  const error = new Error(`${code}: ${text}, ${syscall}${path ? ` '${path}'` : ""}`) as Error & { code: string; syscall: string; path?: string; errno: number };
  error.code = code; error.syscall = syscall; error.errno = -1;
  if (path !== undefined) error.path = path;
  return error;
}
export function sinkRouter(): { sink: (h: number, kind: string, a?: unknown, b?: unknown, c?: unknown, d?: unknown) => void; on: (h: number, fn: (kind: string, a?: any, b?: any, c?: any, d?: any) => void) => void; off: (h: number) => void } {
  const routes = new Map<number, (kind: string, a?: unknown, b?: unknown, c?: unknown, d?: unknown) => void>();
  return {
    sink: (h, kind, a, b, c, d) => routes.get(h)?.(kind, a, b, c, d),
    on: (h, fn) => void routes.set(h, fn),
    off: (h) => void routes.delete(h),
  };
}