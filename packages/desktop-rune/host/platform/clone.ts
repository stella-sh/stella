// The copy a value crosses between the UI and the services as: a structured clone, with a fast
// path for plain objects, arrays, bytes and dates. Neither side ever holds the other's objects.

function fastClone(value: unknown, depth: number): unknown {
  if (value === null || typeof value !== "object") return value;
  if (depth > 32) return structuredClone(value);
  if (Array.isArray(value)) {
    const len = value.length;
    const out = new Array(len);
    for (let i = 0; i < len; i++) {
      const item = value[i];
      out[i] = item !== null && typeof item === "object" ? fastClone(item, depth + 1) : item;
    }
    return out;
  }
  const ctor = (value as { constructor?: unknown }).constructor;
  if (ctor === Object) {
    const src = value as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const k in src) {
      const v = src[k];
      out[k] = v !== null && typeof v === "object" ? fastClone(v, depth + 1) : v;
    }
    return out;
  }
  const proto = Object.getPrototypeOf(value);
  if (proto === null) {
    const src = value as Record<string, unknown>;
    const out: Record<string, unknown> = Object.create(null);
    for (const k in src) {
      const v = src[k];
      out[k] = v !== null && typeof v === "object" ? fastClone(v, depth + 1) : v;
    }
    return out;
  }
  if (value instanceof Uint8Array) {
    return typeof Buffer === "function" && Buffer.isBuffer(value) ? Buffer.from(value) : value.slice();
  }
  if (value instanceof Date) return new Date(value.getTime());
  return structuredClone(value);
}

export const clone = <T>(value: T): T => fastClone(value, 0) as T;
