import "./web";
const kCustom = Symbol.for("nodejs.util.inspect.custom");
const kPromisify = Symbol.for("nodejs.util.promisify.custom");

export function inspect(value: unknown, options: { depth?: number } | boolean = {}): string {
  const depth = typeof options === "object" ? options.depth ?? 2 : 2;
  const seen = new Set<unknown>();
  const fmt = (v: unknown, d: number): string => {
    if (typeof v === "string") return d === depth ? v : JSON.stringify(v);
    if (typeof v === "bigint") return `${v}n`;
    if (typeof v === "symbol") return v.toString();
    if (typeof v === "function") return `[Function: ${v.name || "(anonymous)"}]`;
    if (v === null || typeof v !== "object") return String(v);
    const custom = (v as Record<symbol, unknown>)[kCustom];
    if (typeof custom === "function") return String(custom.call(v, d, {}, inspect));
    if (v instanceof Error) return typeof v.stack === "string" && v.stack ? v.stack : v.message ? `${v.name}: ${v.message}` : String(v.name);
    if (v instanceof Date) return v.toISOString();
    if (v instanceof RegExp) return String(v);
    if (seen.has(v)) return "[Circular]";
    if (d < 0) return Array.isArray(v) ? "[Array]" : "[Object]";
    seen.add(v);
    try {
      if (Array.isArray(v)) return `[ ${v.map((x) => fmt(x, d - 1)).join(", ")} ]`;
      if (v instanceof Map) return `Map(${v.size}) { ${[...v].map(([k, x]) => `${fmt(k, d - 1)} => ${fmt(x, d - 1)}`).join(", ")} }`;
      if (v instanceof Set) return `Set(${v.size}) { ${[...v].map((x) => fmt(x, d - 1)).join(", ")} }`;
      if (ArrayBuffer.isView(v)) return `${v.constructor.name}(${(v as Uint8Array).length}) [ ${Array.from(v as Uint8Array).slice(0, 50).join(", ")} ]`;
      const keys = Object.keys(v);
      const name = v.constructor && v.constructor !== Object ? `${v.constructor.name} ` : "";
      return keys.length ? `${name}{ ${keys.map((k) => `${/^[A-Za-z_$][\w$]*$/.test(k) ? k : JSON.stringify(k)}: ${fmt((v as Record<string, unknown>)[k], d - 1)}`).join(", ")} }` : `${name}{}`;
    } finally { seen.delete(v); }
  };
  return fmt(value, depth);
}
inspect.custom = kCustom;

export function format(first?: unknown, ...rest: unknown[]): string {
  if (typeof first !== "string") return [first, ...rest].map((v) => (typeof v === "string" ? v : inspect(v))).join(" ");
  let i = 0;
  const out = first.replace(/%[sdifjoOc%]/g, (m) => {
    if (m === "%%") return "%";
    if (i >= rest.length) return m;
    const v = rest[i++];
    switch (m) {
      case "%s": return typeof v === "string" ? v : typeof v === "bigint" ? `${v}n` : typeof v === "object" && v !== null ? inspect(v, { depth: 0 }) : String(v);
      case "%d": case "%i": return typeof v === "bigint" ? `${v}n` : String(m === "%i" ? parseInt(String(v)) : Number(v));
      case "%f": return String(parseFloat(String(v)));
      case "%j": try { return JSON.stringify(v); } catch { return "[Circular]"; }
      case "%c": return "";
      default: return inspect(v);
    }
  });
  return [out, ...rest.slice(i).map((v) => (typeof v === "string" ? v : inspect(v)))].join(" ");
}
export const formatWithOptions = (_options: unknown, ...args: unknown[]) => format(...args);

export function promisify<T extends (...args: any[]) => void>(fn: T): (...args: any[]) => Promise<any> {
  const custom = (fn as unknown as Record<symbol, unknown>)[kPromisify];
  if (typeof custom === "function") return custom as (...args: any[]) => Promise<any>;
  return function (this: unknown, ...args: unknown[]) {
    return new Promise((resolve, reject) => fn.call(this, ...args, (error: unknown, value: unknown) => (error ? reject(error) : resolve(value))));
  };
}
promisify.custom = kPromisify;
export const callbackify = (fn: (...args: any[]) => Promise<unknown>) => (...args: any[]) => {
  const cb = args.pop() as (e: unknown, v?: unknown) => void;
  fn(...args).then((v) => cb(null, v), (e) => cb(e));
};
export const deprecate = <T>(fn: T) => fn;
export const inherits = (ctor: Function, superCtor: Function) => { Object.setPrototypeOf(ctor.prototype, superCtor.prototype); Object.setPrototypeOf(ctor, superCtor); };
export const isDeepStrictEqual = (a: unknown, b: unknown): boolean => {
  if (Object.is(a, b)) return true;
  if (typeof a !== "object" || typeof b !== "object" || !a || !b) return false;
  const ka = Object.keys(a), kb = Object.keys(b);
  return ka.length === kb.length && ka.every((k) => isDeepStrictEqual((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]));
};
const ERRNO: Record<number, string> = { [-1]: "EPERM", [-2]: "ENOENT", [-3]: "ESRCH", [-4]: "EINTR", [-5]: "EIO", [-9]: "EBADF", [-11]: "EAGAIN", [-12]: "ENOMEM", [-13]: "EACCES", [-17]: "EEXIST", [-20]: "ENOTDIR", [-21]: "EISDIR", [-22]: "EINVAL", [-24]: "EMFILE", [-28]: "ENOSPC", [-32]: "EPIPE", [-39]: "ENOTEMPTY", [-98]: "EADDRINUSE", [-104]: "ECONNRESET", [-110]: "ETIMEDOUT", [-111]: "ECONNREFUSED" };
export const getSystemErrorName = (errno: number) => ERRNO[errno] ?? `Unknown system error ${errno}`;
export const types = {
  isUint8Array: (v: unknown) => v instanceof Uint8Array,
  isArrayBuffer: (v: unknown) => v instanceof ArrayBuffer,
  isAnyArrayBuffer: (v: unknown) => v instanceof ArrayBuffer,
  isArrayBufferView: (v: unknown) => ArrayBuffer.isView(v),
  isTypedArray: (v: unknown) => ArrayBuffer.isView(v) && !(v instanceof DataView),
  isDate: (v: unknown) => v instanceof Date,
  isRegExp: (v: unknown) => v instanceof RegExp,
  isPromise: (v: unknown) => v instanceof Promise,
  isMap: (v: unknown) => v instanceof Map,
  isSet: (v: unknown) => v instanceof Set,
  isNativeError: (v: unknown) => v instanceof Error,
  isProxy: (_v: unknown) => false,
};
export const isArray = Array.isArray;
export const TextEncoder = globalThis.TextEncoder;
export const TextDecoder = globalThis.TextDecoder;
export const stripVTControlCharacters = (s: string) => s.replace(/\x1b\[[0-9;]*[A-Za-z]/g, "");
export const parseArgs = () => { throw new Error("util.parseArgs is not available in the host"); };
export default { inspect, format, formatWithOptions, promisify, callbackify, deprecate, inherits, isDeepStrictEqual, getSystemErrorName, types, isArray, TextEncoder, TextDecoder, stripVTControlCharacters };