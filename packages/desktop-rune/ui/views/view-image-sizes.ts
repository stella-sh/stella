export type ImageSize = { w: number; h: number };

const sizes = new Map<string, ImageSize>();
const MAX = 512;

const keyOf = (src: string) => (src.length > 512 ? `${src.length}\u0000${src.slice(0, 96)}\u0000${src.slice(-160)}` : src);

export function imageSize(src: string): ImageSize | undefined {
  if (!src) return undefined;
  const key = keyOf(src);
  const size = sizes.get(key);
  if (size) {
    sizes.delete(key);
    sizes.set(key, size);
  }
  return size;
}

export function noteImageSize(src: string, size: ImageSize) {
  if (!src || !(size.w > 0 && size.h > 0)) return;
  const key = keyOf(src);
  sizes.delete(key);
  sizes.set(key, size);
  for (const k of sizes.keys()) {
    if (sizes.size <= MAX) break;
    sizes.delete(k);
  }
}
