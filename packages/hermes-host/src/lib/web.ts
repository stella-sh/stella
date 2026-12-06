import { N as Native, collector, fromUtf8, utf8 } from "./natives";
import { fileURLToPath } from "./url";

const g = globalThis as any;
const N = {
  encodeUtf8Into: undefined as undefined | ((s: string, dest: Uint8Array, at: number) => number),
  readFileRange(path: string, offset: number, length: number): Uint8Array | null {
    try { const fd = Native.fs.open(path, 0, 0); try { const b = new Uint8Array(length); const n = Native.fs.read(fd, b, 0, length, offset); return b.subarray(0, n); } finally { Native.fs.close(fd); } } catch { return null; }
  },
  fileSize: (path: string) => Native.fs.stat(path, true, false)?.[7] ?? -1,
  random(n: number) { const b = new Uint8Array(n); Native.crypto.fillRandom(b); return b; },
};
// ------------------------------------------------------------------ encoding

/** `s` as UTF-8 into `dest` from `at`, as far as it fits; the UTF-16 units read and bytes written. */
function utf8Into(s: string, dest: Uint8Array, at: number): { read: number; written: number } {
  const n = s.length;
  if (n * 3 <= dest.length - at && N.encodeUtf8Into) {
    const written = N.encodeUtf8Into(s, dest, at);
    if (written >= 0) return { read: n, written };
  }
  const end = dest.length;
  let o = at;
  let i = 0;
  for (; i < n; i++) {
    let c = s.charCodeAt(i);
    if (c < 0x80) {
      if (o >= end) break;
      dest[o++] = c;
      continue;
    }
    let units = 1;
    if (c >= 0xd800 && c <= 0xdfff) {
      const d = c <= 0xdbff && i + 1 < n ? s.charCodeAt(i + 1) : 0;
      if (d >= 0xdc00 && d <= 0xdfff) { c = 0x10000 + ((c - 0xd800) << 10) + (d - 0xdc00); units = 2; }
      else c = 0xfffd;
    }
    if (c < 0x800) {
      if (o + 2 > end) break;
      dest[o++] = 0xc0 | (c >> 6); dest[o++] = 0x80 | (c & 63);
    } else if (c < 0x10000) {
      if (o + 3 > end) break;
      dest[o++] = 0xe0 | (c >> 12); dest[o++] = 0x80 | ((c >> 6) & 63); dest[o++] = 0x80 | (c & 63);
    } else {
      if (o + 4 > end) break;
      dest[o++] = 0xf0 | (c >> 18); dest[o++] = 0x80 | ((c >> 12) & 63); dest[o++] = 0x80 | ((c >> 6) & 63); dest[o++] = 0x80 | (c & 63);
    }
    i += units - 1;
  }
  return { read: i, written: o - at };
}


const B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
g.btoa ??= (s: string) => {
  let out = "";
  for (let i = 0; i < s.length; i += 3) {
    const a = s.charCodeAt(i), b = s.charCodeAt(i + 1), c = s.charCodeAt(i + 2);
    const n = (a << 16) | ((b || 0) << 8) | (c || 0);
    out += B64[(n >> 18) & 63]! + B64[(n >> 12) & 63]! + (i + 1 < s.length ? B64[(n >> 6) & 63]! : "=") + (i + 2 < s.length ? B64[n & 63]! : "=");
  }
  return out;
};
g.atob ??= (s: string) => {
  const clean = String(s).replace(/[\s=]/g, "").replace(/-/g, "+").replace(/_/g, "/");
  let out = "";
  for (let i = 0; i < clean.length; i += 4) {
    const n = (B64.indexOf(clean[i]!) << 18) | (B64.indexOf(clean[i + 1] ?? "A") << 12) | ((B64.indexOf(clean[i + 2] ?? "A") & 63) << 6) | (B64.indexOf(clean[i + 3] ?? "A") & 63);
    out += String.fromCharCode((n >> 16) & 255);
    if (i + 2 < clean.length) out += String.fromCharCode((n >> 8) & 255);
    if (i + 3 < clean.length) out += String.fromCharCode(n & 255);
  }
  return out;
};

// ------------------------------------------------------------------ URL

const SPECIAL: Record<string, string> = { "http:": "80", "https:": "443", "ws:": "80", "wss:": "443", "ftp:": "21", "file:": "" };

class URLSearchParamsPoly {
  private list: [string, string][] = [];
  constructor(init?: string | Record<string, string> | [string, string][] | URLSearchParamsPoly, private owner?: URLPoly) {
    if (init == null) return;
    if (typeof init === "string") this.parse(init);
    else if (init instanceof URLSearchParamsPoly) this.list = [...init.list];
    else if (Array.isArray(init)) this.list = init.map(([k, v]) => [String(k), String(v)]);
    else if (typeof (init as any)[Symbol.iterator] === "function") this.list = [...(init as any)].map(([k, v]: any) => [String(k), String(v)]);
    else this.list = Object.entries(init).map(([k, v]) => [k, String(v)]);
  }
  /** @internal */ parse(s: string) {
    this.list = [];
    s = s.replace(/^\?/, "");
    if (!s) return;
    for (const part of s.split("&")) {
      if (!part) continue;
      const i = part.indexOf("=");
      const k = i < 0 ? part : part.slice(0, i), v = i < 0 ? "" : part.slice(i + 1);
      const dec = (x: string) => { try { return decodeURIComponent(x.replace(/\+/g, " ")); } catch { return x; } };
      this.list.push([dec(k), dec(v)]);
    }
  }
  private sync() { this.owner?._setSearch(this.toString()); }
  get size() { return this.list.length; }
  append(k: string, v: string) { this.list.push([String(k), String(v)]); this.sync(); }
  delete(k: string) { this.list = this.list.filter(([x]) => x !== k); this.sync(); }
  get(k: string) { return this.list.find(([x]) => x === k)?.[1] ?? null; }
  getAll(k: string) { return this.list.filter(([x]) => x === k).map(([, v]) => v); }
  has(k: string) { return this.list.some(([x]) => x === k); }
  set(k: string, v: string) {
    const i = this.list.findIndex(([x]) => x === k);
    if (i < 0) this.list.push([String(k), String(v)]);
    else { this.list[i] = [String(k), String(v)]; this.list = this.list.filter(([x], j) => x !== k || j === i); }
    this.sync();
  }
  sort() { this.list.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)); this.sync(); }
  forEach(fn: (v: string, k: string, p: this) => void) { for (const [k, v] of this.list) fn(v, k, this); }
  keys() { return this.list.map(([k]) => k)[Symbol.iterator](); }
  values() { return this.list.map(([, v]) => v)[Symbol.iterator](); }
  entries() { return this.list.map(([k, v]) => [k, v] as [string, string])[Symbol.iterator](); }
  [Symbol.iterator]() { return this.entries(); }
  toString() {
    const enc = (x: string) => encodeURIComponent(x).replace(/%20/g, "+").replace(/[!'()~]/g, (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase());
    return this.list.map(([k, v]) => `${enc(k)}=${enc(v)}`).join("&");
  }
}

function normalizePath(path: string, special: boolean): string {
  if (special) path = path.replace(/\\/g, "/");
  const segs = path.split("/");
  const out: string[] = [];
  for (let i = 0; i < segs.length; i++) {
    const s = segs[i]!;
    if (s === "..") { if (out.length > 1) out.pop(); if (i === segs.length - 1) out.push(""); }
    else if (s === ".") { if (i === segs.length - 1) out.push(""); }
    else out.push(s);
  }
  let p = out.join("/");
  if (special && !p.startsWith("/")) p = "/" + p;
  return p.replace(/[ "<>`{}]/g, (c) => encodeURIComponent(c));
}

class URLPoly {
  protocol = "";
  username = "";
  password = "";
  hostname = "";
  port = "";
  pathname = "";
  private _search = "";
  hash = "";
  private _params: URLSearchParamsPoly;
  private opaque = false;

  static canParse(u: string, base?: string) { try { new URLPoly(u, base); return true; } catch { return false; } }
  static parse(u: string, base?: string) { try { return new URLPoly(u, base); } catch { return null; } }
  static createObjectURL(blob: any) { return blobRegistry.add(blob); }
  static revokeObjectURL(u: string) { blobRegistry.revoke(u); }

  constructor(input: string | URLPoly, base?: string | URLPoly) {
    let s = String(input).trim();
    const m = /^([a-zA-Z][a-zA-Z0-9+.-]*):(.*)$/.exec(s);
    if (m) {
      this.parseAbsolute(m[1]!.toLowerCase() + ":", m[2]!);
    } else {
      if (base === undefined) throw new TypeError(`Invalid URL: ${s}`);
      const b = base instanceof URLPoly ? base : new URLPoly(String(base));
      this.protocol = b.protocol; this.username = b.username; this.password = b.password; this.hostname = b.hostname; this.port = b.port;
      const special = this.protocol in SPECIAL;
      if (s.startsWith("//")) { this.parseAbsolute(b.protocol, s); }
      else {
        let rest = s;
        let hash = "", search: string | null = null;
        const hi = rest.indexOf("#");
        if (hi >= 0) { hash = rest.slice(hi); rest = rest.slice(0, hi); }
        const qi = rest.indexOf("?");
        if (qi >= 0) { search = rest.slice(qi); rest = rest.slice(0, qi); }
        if (rest === "") { this.pathname = b.pathname; this._search = search ?? b._search; }
        else if (rest.startsWith("/")) { this.pathname = normalizePath(rest, special); this._search = search ?? ""; }
        else { this.pathname = normalizePath(b.pathname.replace(/[^/]*$/, "") + rest, special); this._search = search ?? ""; }
        this.hash = hash;
        this.opaque = b.opaque;
      }
    }
    if (this._search === "?") this._search = "";
    if (this.hash === "#") this.hash = "";
    this._params = new URLSearchParamsPoly(this._search, this);
  }

  private parseAbsolute(protocol: string, rest: string): void {
    this.protocol = protocol;
    const special = protocol in SPECIAL;
    const hi = rest.indexOf("#");
    if (hi >= 0) { this.hash = rest.slice(hi); rest = rest.slice(0, hi); }
    const qi = rest.indexOf("?");
    if (qi >= 0) { this._search = rest.slice(qi); rest = rest.slice(0, qi); }
    if (special) rest = rest.replace(/\\/g, "/");
    if (rest.startsWith("//")) {
      rest = rest.slice(2);
      const pi = rest.indexOf("/");
      let auth = pi >= 0 ? rest.slice(0, pi) : rest;
      const path = pi >= 0 ? rest.slice(pi) : "";
      const at = auth.lastIndexOf("@");
      if (at >= 0) {
        const cred = auth.slice(0, at);
        auth = auth.slice(at + 1);
        const ci = cred.indexOf(":");
        this.username = ci >= 0 ? cred.slice(0, ci) : cred;
        this.password = ci >= 0 ? cred.slice(ci + 1) : "";
      }
      const pm = /^(\[[^\]]*\]|[^:]*)(?::(\d*))?$/.exec(auth);
      if (!pm) throw new TypeError(`Invalid URL: ${protocol}${rest}`);
      this.hostname = special ? pm[1]!.toLowerCase() : pm[1]!;
      this.port = pm[2] && pm[2] !== SPECIAL[protocol] ? String(Number(pm[2])) : "";
      if (special && protocol !== "file:" && !this.hostname) throw new TypeError(`Invalid URL: ${protocol}//${rest}`);
      this.pathname = path ? normalizePath(path, special) : special ? "/" : "";
    } else if (special) {
      // http:example.com style
      const r = rest.replace(/^\/*/, "");
      return this.parseAbsolute(protocol, "//" + r);
    } else {
      this.opaque = !rest.startsWith("/");
      this.pathname = this.opaque ? rest : normalizePath(rest, false);
    }
  }

  /** @internal */ _setSearch(q: string) { this._search = q ? `?${q}` : ""; }
  get search() { return this._search; }
  set search(v: string) { v = String(v); this._search = v && v !== "?" ? (v.startsWith("?") ? v : `?${v}`) : ""; this._params.parse(this._search); }
  get searchParams() { return this._params; }
  get host() { return this.hostname + (this.port ? `:${this.port}` : ""); }
  set host(v: string) { const [h, p] = String(v).split(":"); this.hostname = h ?? ""; this.port = p ?? ""; }
  get origin() { return this.protocol in SPECIAL && this.protocol !== "file:" ? `${this.protocol}//${this.host}` : "null"; }
  get href() {
    const auth = this.username ? `${this.username}${this.password ? `:${this.password}` : ""}@` : "";
    const slashes = this.hostname || this.protocol in SPECIAL || (!this.opaque && this.pathname.startsWith("//")) ? "//" : "";
    return `${this.protocol}${slashes}${auth}${this.host}${this.pathname}${this._search}${this.hash}`;
  }
  set href(v: string) { Object.assign(this, new URLPoly(v)); }
  toString() { return this.href; }
  toJSON() { return this.href; }
}
g.URL ??= URLPoly;
g.URLSearchParams ??= URLSearchParamsPoly;

// ------------------------------------------------------------------ events

class EventPoly {
  readonly type: string;
  readonly bubbles: boolean;
  readonly cancelable: boolean;
  readonly composed: boolean;
  defaultPrevented = false;
  target: any = null;
  currentTarget: any = null;
  readonly timeStamp = Date.now();
  readonly isTrusted = false;
  eventPhase = 0;
  /** @internal */ _stop = false;
  constructor(type: string, init: { bubbles?: boolean; cancelable?: boolean; composed?: boolean } = {}) {
    this.type = String(type);
    this.bubbles = !!init.bubbles;
    this.cancelable = !!init.cancelable;
    this.composed = !!init.composed;
  }
  preventDefault() { if (this.cancelable) this.defaultPrevented = true; }
  stopPropagation() {}
  stopImmediatePropagation() { this._stop = true; }
  composedPath() { return this.target ? [this.target] : []; }
  get srcElement() { return this.target; }
  get returnValue() { return !this.defaultPrevented; }
}
class CustomEventPoly<T = unknown> extends EventPoly {
  readonly detail: T;
  constructor(type: string, init: { detail?: T; bubbles?: boolean; cancelable?: boolean } = {}) { super(type, init); this.detail = init.detail as T; }
}
class MessageEventPoly extends EventPoly {
  readonly data: unknown; readonly origin: string; readonly lastEventId = ""; readonly source = null; readonly ports = [];
  constructor(type: string, init: { data?: unknown; origin?: string } = {}) { super(type); this.data = init.data; this.origin = init.origin ?? ""; }
}
class CloseEventPoly extends EventPoly {
  readonly code: number; readonly reason: string; readonly wasClean: boolean;
  constructor(type: string, init: { code?: number; reason?: string; wasClean?: boolean } = {}) { super(type); this.code = init.code ?? 1005; this.reason = init.reason ?? ""; this.wasClean = init.wasClean ?? true; }
}
class ErrorEventPoly extends EventPoly {
  readonly message: string; readonly error: unknown;
  constructor(type: string, init: { message?: string; error?: unknown } = {}) { super(type); this.message = init.message ?? ""; this.error = init.error; }
}

type Listener = { fn: any; once: boolean; signal?: AbortSignal };
class EventTargetPoly {
  private _listeners = new Map<string, Listener[]>();
  addEventListener(type: string, fn: any, opts?: boolean | { once?: boolean; signal?: AbortSignal; capture?: boolean; passive?: boolean }) {
    if (!fn) return;
    const o = typeof opts === "object" ? opts : {};
    if (o.signal?.aborted) return;
    const list = this._listeners.get(type) ?? [];
    if (list.some((l) => l.fn === fn)) return;
    list.push({ fn, once: !!o.once, signal: o.signal });
    this._listeners.set(type, list);
    o.signal?.addEventListener("abort", () => this.removeEventListener(type, fn));
  }
  removeEventListener(type: string, fn: any) {
    const list = this._listeners.get(type);
    if (!list) return;
    const i = list.findIndex((l) => l.fn === fn);
    if (i >= 0) list.splice(i, 1);
  }
  dispatchEvent(event: EventPoly): boolean {
    try { (event as any).target ??= this; } catch {}
    try { (event as any).currentTarget = this; } catch {}
    const list = [...(this._listeners.get(event.type) ?? [])];
    const prop = (this as any)[`on${event.type}`];
    if (typeof prop === "function") { try { prop.call(this, event); } catch (e) { console.error(`on${event.type} failed`, e); } }
    for (const l of list) {
      if (l.once) this.removeEventListener(event.type, l.fn);
      try { typeof l.fn === "function" ? l.fn.call(this, event) : l.fn.handleEvent(event); } catch (e) { console.error(`${event.type} listener failed`, e); }
      if ((event as any)._stop) break;
    }
    return !event.defaultPrevented;
  }
}
g.Event ??= EventPoly;
g.CustomEvent ??= CustomEventPoly;
g.MessageEvent ??= MessageEventPoly;
g.CloseEvent ??= CloseEventPoly;
g.ErrorEvent ??= ErrorEventPoly;
g.EventTarget ??= EventTargetPoly;
// The global object is an EventTarget, as in browsers and Bun (`window.addEventListener("storage", …)`).
{
  const globalTarget = new EventTargetPoly();
  g.addEventListener = globalTarget.addEventListener.bind(globalTarget);
  g.removeEventListener = globalTarget.removeEventListener.bind(globalTarget);
  g.dispatchEvent = globalTarget.dispatchEvent.bind(globalTarget);
}
for (const name of ["UIEvent", "KeyboardEvent", "MouseEvent", "PointerEvent", "FocusEvent", "InputEvent", "ProgressEvent", "StorageEvent", "PopStateEvent", "HashChangeEvent", "PageTransitionEvent", "DragEvent", "ClipboardEvent", "WheelEvent", "TouchEvent", "AnimationEvent", "TransitionEvent", "PromiseRejectionEvent", "SubmitEvent"]) {
  g[name] ??= class extends EventPoly {
    constructor(type: string, init: Record<string, unknown> = {}) { super(type, init); Object.assign(this, init); }
  };
}

class AbortSignalPoly extends EventTargetPoly {
  aborted = false;
  reason: unknown = undefined;
  onabort: ((e: EventPoly) => void) | null = null;
  throwIfAborted() { if (this.aborted) throw this.reason; }
  static abort(reason?: unknown) { const c = new AbortControllerPoly(); c.abort(reason); return c.signal; }
  static timeout(ms: number) { const c = new AbortControllerPoly(); setTimeout(() => c.abort(new DOMExceptionPoly("The operation timed out.", "TimeoutError")), ms); return c.signal; }
  static any(signals: AbortSignalPoly[]) {
    const c = new AbortControllerPoly();
    for (const s of signals) {
      if (s.aborted) { c.abort(s.reason); break; }
      s.addEventListener("abort", () => c.abort(s.reason), { once: true });
    }
    return c.signal;
  }
}
class AbortControllerPoly {
  readonly signal = new AbortSignalPoly();
  abort(reason?: unknown) {
    if (this.signal.aborted) return;
    this.signal.aborted = true;
    this.signal.reason = reason ?? new DOMExceptionPoly("This operation was aborted", "AbortError");
    this.signal.dispatchEvent(new EventPoly("abort"));
  }
}
class DOMExceptionPoly extends Error {
  readonly code = 0;
  constructor(message = "", name = "Error") { super(message); this.name = name; }
}
g.DOMException ??= DOMExceptionPoly;
g.AbortController ??= AbortControllerPoly;
g.AbortSignal ??= AbortSignalPoly;

// ------------------------------------------------------------------ Blob, File, FormData

const toBytes = (part: unknown): Uint8Array => {
  if (part instanceof Uint8Array) return part;
  if (part instanceof ArrayBuffer) return new Uint8Array(part);
  if (ArrayBuffer.isView(part)) return new Uint8Array(part.buffer, part.byteOffset, part.byteLength);
  if (part instanceof BlobPoly) return part._bytes;
  return utf8(String(part));
};
const concat = (parts: Uint8Array[]) => {
  const n = parts.reduce((a, p) => a + p.length, 0);
  const out = new Uint8Array(n);
  let at = 0;
  for (const p of parts) { out.set(p, at); at += p.length; }
  return out;
};
/**
 * A Blob's bytes: in memory, or a range of a file, read only when asked for. A picked video is hundreds of
 * megabytes; a File of it holds its path, and an upload sends it from disk.
 */
type FilePart = { readonly path: string; readonly start: number; readonly end: number };
type BlobPart = Uint8Array | FilePart;
const partSize = (p: BlobPart) => (p instanceof Uint8Array ? p.length : p.end - p.start);
const notReadable = (p: FilePart) => new DOMExceptionPoly(`${p.path} could not be read`, "NotReadableError");
const readPart = (p: BlobPart, from = 0, to = partSize(p)): Uint8Array => {
  if (p instanceof Uint8Array) return p.subarray(from, to);
  const bytes = N.readFileRange(p.path, p.start + from, to - from);
  if (!bytes || bytes.length !== to - from) throw notReadable(p);
  return bytes;
};
/** `length` bytes of an open file from `position`, off the JS thread; short only at the end of the file. */
async function readFully(fd: number, position: number, length: number): Promise<Uint8Array> {
  const out = new Uint8Array(length);
  let at = 0;
  while (at < length) {
    const got = new Uint8Array(await Native.fs.readAsync(fd, length - at, position + at));
    if (!got.length) break;
    out.set(got, at);
    at += got.length;
  }
  return at === length ? out : out.subarray(0, at);
}
const readPartAsync = async (p: BlobPart): Promise<Uint8Array> => {
  if (p instanceof Uint8Array) return p;
  const fd = await Native.fs.openAsync(p.path, 0, 0).catch(() => { throw notReadable(p); });
  try {
    const bytes = await readFully(fd, p.start, p.end - p.start);
    if (bytes.length !== p.end - p.start) throw notReadable(p);
    return bytes;
  } finally {
    await Native.fs.closeAsync(fd);
  }
};
/** How much of a file-backed Blob a stream or reader reads at a time. */
const READ_CHUNK = 1 << 20;
class BlobPoly {
  /** @internal */ _own: BlobPart[];
  readonly type: string;
  constructor(parts: unknown[] = [], opts: { type?: string } = {}) {
    const own: BlobPart[] = [];
    let bytes: Uint8Array[] = [];
    const flush = () => { if (bytes.length) own.push(concat(bytes)); bytes = []; };
    for (const part of parts) {
      if (part instanceof BlobPoly) { flush(); own.push(...part._parts); } else bytes.push(toBytes(part));
    }
    flush();
    this._own = own;
    this.type = (opts.type ?? "").toLowerCase();
  }
  /** @internal The parts as of now: a file Blob reports the file's current extent. */
  get _parts(): BlobPart[] { return this._own; }
  /** @internal A Blob of `bytes` of the file at `path`, read only when asked for. */
  static _ofFile(path: string, start: number, end: number, type = ""): BlobPoly {
    const b = new BlobPoly([], { type });
    if (end > start) b._own = [{ path, start, end }];
    return b;
  }
  get size() { return this._parts.reduce((a, p) => a + partSize(p), 0); }
  /** @internal Every byte, in one array that may be shared with this Blob; read on the calling thread. */
  get _bytes(): Uint8Array { return this._read(false); }
  /** @internal The file this Blob is all of, so a request can send it from disk. */
  get _file(): string | null {
    const parts = this._parts;
    const p = parts.length === 1 ? parts[0]! : null;
    return p && !(p instanceof Uint8Array) && p.start === 0 && p.end === N.fileSize(p.path) ? p.path : null;
  }
  /** @internal */ _read(fresh: boolean): Uint8Array {
    const parts = this._parts;
    if (parts.length === 0) return new Uint8Array();
    if (parts.length > 1) return concat(parts.map((p) => readPart(p)));
    const p = parts[0]!;
    return p instanceof Uint8Array ? (fresh ? p.slice() : p) : readPart(p);
  }
  /** @internal Every byte, with file parts read off the JS thread. */
  async _readAsync(fresh: boolean): Promise<Uint8Array> {
    const parts = this._parts;
    if (parts.length === 1 && parts[0] instanceof Uint8Array) return fresh ? parts[0].slice() : parts[0];
    const read = await Promise.all(parts.map(readPartAsync));
    return read.length === 1 && !(parts[0] instanceof Uint8Array) ? read[0]! : concat(read);
  }
  async arrayBuffer() { const b = await this._readAsync(true); return b.byteOffset === 0 && b.byteLength === b.buffer.byteLength ? b.buffer : b.slice().buffer; }
  async bytes() { return this._readAsync(true); }
  async text() { return fromUtf8(await this._readAsync(false)); }
  slice(start = 0, end?: number, type = "") {
    const parts = this._parts;
    const size = parts.reduce((a, p) => a + partSize(p), 0);
    const at = (n: number) => (n < 0 ? Math.max(size + n, 0) : Math.min(n, size));
    const from = at(start);
    const to = Math.max(from, at(end ?? size));
    const out = new BlobPoly([], { type });
    let offset = 0;
    for (const p of parts) {
      if (offset >= to) break;
      const n = partSize(p);
      const a = Math.max(from - offset, 0), z = Math.min(to - offset, n);
      if (z > a) out._own.push(p instanceof Uint8Array ? p.subarray(a, z) : { path: p.path, start: p.start + a, end: p.start + z });
      offset += n;
    }
    return out;
  }
  /** The bytes as they are read: file parts a chunk at a time off the JS thread, each file opened once and closed at its end or on cancel. */
  stream() {
    const parts = this._parts;
    let i = 0, at = 0;
    let fd = -1;
    let cancelled = false;
    const closeFile = async () => { if (fd >= 0) { const f = fd; fd = -1; await Native.fs.closeAsync(f); } };
    return new ReadableStreamPoly({
      async pull(c: any) {
        while (i < parts.length && at >= partSize(parts[i]!)) { await closeFile(); i++; at = 0; }
        if (cancelled) return;
        if (i >= parts.length) { c.close(); return; }
        const p = parts[i]!;
        const end = Math.min(partSize(p), at + READ_CHUNK);
        if (p instanceof Uint8Array) { c.enqueue(p.subarray(at, end)); at = end; return; }
        if (fd < 0) {
          const opened = await Native.fs.openAsync(p.path, 0, 0).catch(() => { throw notReadable(p); });
          if (cancelled) { await Native.fs.closeAsync(opened); return; }
          fd = opened;
        }
        const bytes = await readFully(fd, p.start + at, end - at);
        if (cancelled) return;
        if (bytes.length !== end - at) { await closeFile(); throw notReadable(p); }
        c.enqueue(bytes);
        at = end;
      },
      cancel: async () => { cancelled = true; await closeFile(); },
    });
  }
}
class FilePoly extends BlobPoly {
  readonly name: string; readonly lastModified: number;
  constructor(parts: unknown[], name: string, opts: { type?: string; lastModified?: number } = {}) { super(parts, opts); this.name = name; this.lastModified = opts.lastModified ?? Date.now(); }
}
const O_WRONLY_CREAT_TRUNC = 0o1101;
/** `Bun.file(path).writer()`: buffers writes and writes them in order off the JS thread, whole; `write` returns a promise once a megabyte is waiting, as Bun's does under backpressure. */
class FileSinkPoly {
  private readonly fd: number;
  private buffered: Uint8Array[] = [];
  private bufferedBytes = 0;
  private inFlight = 0;
  private tail: Promise<void> = Promise.resolve();
  private failure: unknown = null;
  private closed: Promise<number> | null = null;
  constructor(path: string, private readonly highWaterMark = 1 << 20) { this.fd = Native.fs.open(path, O_WRONLY_CREAT_TRUNC, 0o666); }
  write(chunk: string | ArrayBuffer | ArrayBufferView): number | Promise<number> {
    if (this.closed) throw new TypeError("FileSink is closed");
    if (this.failure) throw this.failure;
    const bytes = typeof chunk === "string" ? utf8(chunk) : toBytes(chunk).slice();
    this.buffered.push(bytes);
    this.bufferedBytes += bytes.length;
    if (this.bufferedBytes < this.highWaterMark) return bytes.length;
    const flushed = this.flush();
    return this.inFlight > 4 * this.highWaterMark ? flushed.then(() => bytes.length) : (flushed.catch(() => undefined), bytes.length);
  }
  flush(): Promise<number> {
    const n = this.bufferedBytes;
    const data = this.buffered.length === 1 ? this.buffered[0]! : concat(this.buffered);
    this.buffered = [];
    this.bufferedBytes = 0;
    const run = this.tail.then(() => {
      if (this.failure) throw this.failure;
      return n ? Native.fs.writeAllAsync(this.fd, data, 0, data.length, -1) : undefined;
    });
    this.inFlight += n;
    this.tail = run.then(() => { this.inFlight -= n; }, (e) => { this.inFlight -= n; this.failure ??= e; });
    return run.then(() => n);
  }
  end(): Promise<number> {
    if (this.closed) return this.closed;
    const flushed = this.flush();
    this.closed = flushed.finally(() => Native.fs.closeAsync(this.fd)).then(() => 0);
    return this.closed;
  }
  ref() {}
  unref() {}
  start() {}
}
const MIME: Record<string, string> = { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp", svg: "image/svg+xml", pdf: "application/pdf", txt: "text/plain;charset=utf-8", md: "text/markdown;charset=utf-8", json: "application/json;charset=utf-8", html: "text/html;charset=utf-8", js: "text/javascript;charset=utf-8", css: "text/css;charset=utf-8", mp4: "video/mp4", mp3: "audio/mpeg", wav: "audio/wav", m4a: "audio/mp4" };
/** `Bun.file(path)`: a Blob of the whole file as it is when read. Composed into a File, Blob or Response it carries a file part of the file's extent at that moment. */
export class FileBlob extends BlobPoly {
  readonly name: string;
  constructor(path: string, type?: string) { super([], { type: type ?? MIME[path.split(".").pop()!.toLowerCase()] ?? "application/octet-stream" }); this.name = path; }
  override get _parts(): BlobPart[] { const size = N.fileSize(this.name); return size > 0 ? [{ path: this.name, start: 0, end: size }] : []; }
  override get size() { return Math.max(N.fileSize(this.name), 0); }
  get lastModified() { return Native.fs.stat(this.name, true, false)?.[11] ?? 0; }
  async exists() { return Native.fs.access(this.name, 0); }
  override async text() { return (await Native.fs.readFileAsync(this.name, true)) as string; }
  override async arrayBuffer() { return (await Native.fs.readFileAsync(this.name, false)) as ArrayBuffer; }
  override async bytes() { return new Uint8Array(await this.arrayBuffer()); }
  async json() { return JSON.parse(await this.text()); }
  async delete() { await Native.fs.unlinkAsync(this.name); }
  writer(options?: { highWaterMark?: number }) { return new FileSinkPoly(this.name, options?.highWaterMark); }
}class FormDataPoly {
  /** @internal */ readonly _list: [string, string | FilePoly][] = [];
  append(k: string, v: string | BlobPoly, name?: string) { this._list.push([k, v instanceof BlobPoly ? (v instanceof FilePoly ? v : new FilePoly([v], name ?? "blob", { type: v.type })) : String(v)]); }
  set(k: string, v: string | BlobPoly, name?: string) { this.delete(k); this.append(k, v, name); }
  get(k: string) { return this._list.find(([x]) => x === k)?.[1] ?? null; }
  getAll(k: string) { return this._list.filter(([x]) => x === k).map(([, v]) => v); }
  has(k: string) { return this._list.some(([x]) => x === k); }
  delete(k: string) { for (let i = this._list.length - 1; i >= 0; i--) if (this._list[i]![0] === k) this._list.splice(i, 1); }
  entries() { return this._list[Symbol.iterator](); }
  [Symbol.iterator]() { return this.entries(); }
  forEach(fn: (v: unknown, k: string) => void) { for (const [k, v] of this._list) fn(v, k); }
}
g.Blob ??= BlobPoly;
g.File ??= FilePoly;
g.FormData ??= FormDataPoly;
const blobRegistry = (() => {
  const map = new Map<string, BlobPoly>();
  return {
    // `blob:<uuid>` as browsers and Bun mint them: the reconciler loads `<image src>` object URLs of that form.
    add(b: BlobPoly) {
      const h = Array.from(N.random(16), (x: number) => x.toString(16).padStart(2, "0")).join("");
      const u = `blob:${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`;
      map.set(u, b);
      return u;
    },
    get(u: string) { return map.get(u); },
    revoke(u: string) { map.delete(u); },
  };
})();
g.__blobRegistry = blobRegistry;

class FileReaderPoly extends EventTargetPoly {
  result: unknown = null; readyState = 0; error: unknown = null;
  onload: any = null; onloadend: any = null; onerror: any = null;
  private done(v: unknown) { this.result = v; this.readyState = 2; this.dispatchEvent(new EventPoly("load")); this.dispatchEvent(new EventPoly("loadend")); }
  readAsArrayBuffer(b: BlobPoly) { void b.arrayBuffer().then((v) => this.done(v)); }
  readAsText(b: BlobPoly) { void b.text().then((v) => this.done(v)); }
  readAsDataURL(b: BlobPoly) {
    void Promise.resolve().then(() => {
      // A piece at a time, each a multiple of 3 bytes so their base64 joins without padding.
      const out: string[] = [];
      const step = 3 * (1 << 18);
      for (let at = 0, size = b.size; at < size; at += step) {
        const bytes = b.slice(at, at + step)._bytes;
        let s = "";
        for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
        out.push(btoa(s));
      }
      this.done(`data:${b.type || "application/octet-stream"};base64,${out.join("")}`);
    }).catch((e: unknown) => { this.error = e; this.readyState = 2; this.dispatchEvent(new EventPoly("error")); this.dispatchEvent(new EventPoly("loadend")); });
  }
  abort() {}
}
g.FileReader ??= FileReaderPoly;

// ------------------------------------------------------------------ streams (the reader slice fetch bodies need)

type ReadRequest = { resolve: (r: IteratorResult<any>) => void; reject: (e: unknown) => void };
type StreamSource = { start?: (c: any) => void | Promise<void>; pull?: (c: any) => void | Promise<void>; cancel?: (r?: unknown) => void | Promise<void> };
type QueuingStrategy = { highWaterMark?: number; size?: (chunk: any) => number };

/** The WHATWG ReadableStream default controller semantics: a sized queue, pull while desiredSize > 0 or a read waits. */
class ReadableStreamPoly {
  private queue: { value: unknown; size: number }[] = [];
  private queueSize = 0;
  private state: "readable" | "closed" | "errored" = "readable";
  private closeRequested = false;
  private storedError: unknown = undefined;
  private requests: ReadRequest[] = [];
  private started = false;
  private pulling = false;
  private pullAgain = false;
  private readonly highWaterMark: number;
  private readonly sizeOf: (chunk: unknown) => number;
  private readonly source: StreamSource;
  private readonly controller: { enqueue(v: unknown): void; close(): void; error(e: unknown): void; readonly desiredSize: number | null };
  private closedSettle: { resolve: () => void; reject: (e: unknown) => void } | null = null;
  private readonly closedPromise: Promise<void>;
  locked = false;
  constructor(source: StreamSource = {}, strategy: QueuingStrategy = {}) {
    this.source = source;
    this.highWaterMark = strategy.highWaterMark ?? 1;
    this.sizeOf = strategy.size ?? (() => 1);
    this.closedPromise = new Promise<void>((resolve, reject) => (this.closedSettle = { resolve, reject }));
    this.closedPromise.catch(() => {});
    const self = this;
    this.controller = {
      enqueue(v: unknown) { self.enqueue(v); },
      close() { self.close(); },
      error(e: unknown) { self.fail(e); },
      get desiredSize() { return self.desiredSize; },
    };
    let starting: unknown;
    try { starting = source.start?.(this.controller); } catch (e) { starting = Promise.reject(e); }
    Promise.resolve(starting).then(() => { this.started = true; this.pullIfNeeded(); }, (e) => this.fail(e));
  }
  private get desiredSize(): number | null {
    return this.state === "errored" ? null : this.state === "closed" ? 0 : this.highWaterMark - this.queueSize;
  }
  private enqueue(value: unknown) {
    if (this.closeRequested || this.state !== "readable") throw new TypeError("Cannot enqueue a chunk into a closed or errored stream");
    const waiting = this.requests.shift();
    if (waiting) waiting.resolve({ value, done: false });
    else {
      const size = this.sizeOf(value);
      this.queue.push({ value, size });
      this.queueSize += size;
    }
    this.pullIfNeeded();
  }
  private close() {
    if (this.closeRequested || this.state !== "readable") return;
    this.closeRequested = true;
    if (!this.queue.length) this.finish();
  }
  private finish() {
    this.state = "closed";
    for (const r of this.requests.splice(0)) r.resolve({ value: undefined, done: true });
    this.closedSettle?.resolve();
  }
  private fail(e: unknown) {
    if (this.state !== "readable") return;
    this.state = "errored";
    this.storedError = e;
    this.queue = [];
    this.queueSize = 0;
    for (const r of this.requests.splice(0)) r.reject(e);
    this.closedSettle?.reject(e);
  }
  private pullIfNeeded() {
    if (!this.started || this.state !== "readable" || this.closeRequested || !this.source.pull) return;
    if (!this.requests.length && (this.desiredSize ?? 0) <= 0) return;
    if (this.pulling) { this.pullAgain = true; return; }
    this.pulling = true;
    Promise.resolve()
      .then(() => this.source.pull!(this.controller))
      .then(
        () => { this.pulling = false; if (this.pullAgain) { this.pullAgain = false; this.pullIfNeeded(); } },
        (e) => this.fail(e),
      );
  }
  private read(): Promise<IteratorResult<any>> {
    const head = this.queue.shift();
    if (head) {
      this.queueSize -= head.size;
      if (this.closeRequested && !this.queue.length) this.finish();
      else this.pullIfNeeded();
      return Promise.resolve({ value: head.value, done: false });
    }
    if (this.state === "closed") return Promise.resolve({ value: undefined, done: true });
    if (this.state === "errored") return Promise.reject(this.storedError);
    const waiting = new Promise<IteratorResult<any>>((resolve, reject) => this.requests.push({ resolve, reject }));
    this.pullIfNeeded();
    return waiting;
  }
  getReader() {
    if (this.locked) throw new TypeError("ReadableStream is locked");
    this.locked = true;
    return {
      read: () => this.read(),
      releaseLock: () => { this.locked = false; },
      cancel: (r?: unknown) => this.cancelStream(r),
      closed: this.closedPromise,
    };
  }
  /** Drops the queue, ends every pending read with done, and tells the source once. */
  private cancelStream(reason?: unknown): Promise<void> {
    if (this.state === "closed") return Promise.resolve();
    if (this.state === "errored") return Promise.reject(this.storedError);
    this.queue = [];
    this.queueSize = 0;
    this.finish();
    return Promise.resolve(this.source.cancel?.(reason)).then(() => undefined);
  }
  cancel(reason?: unknown) {
    if (this.locked) return Promise.reject(new TypeError("Cannot cancel a locked ReadableStream"));
    return this.cancelStream(reason);
  }
  async *[Symbol.asyncIterator]() {
    const r = this.getReader();
    let done = false;
    try {
      while (true) { const step = await r.read(); if (step.done) { done = true; return; } yield step.value; }
    } catch (e) {
      done = true;
      throw e;
    } finally {
      if (!done) await r.cancel();
      r.releaseLock();
    }
  }
  pipeThrough(t: { writable: any; readable: any }) { void this.pipeTo(t.writable); return t.readable; }
  async pipeTo(w: { getWriter(): any }) {
    const wr = w.getWriter();
    for await (const v of this) await wr.write(v);
    await wr.close();
  }
}
g.ReadableStream ??= ReadableStreamPoly;

// ------------------------------------------------------------------ fetch

class HeadersPoly {
  private map = new Map<string, string>();
  constructor(init?: Record<string, string> | [string, string][] | HeadersPoly) {
    if (!init) return;
    if (init instanceof HeadersPoly) init.forEach((v, k) => this.append(k, v));
    else if (Array.isArray(init)) for (const [k, v] of init) this.append(k, v);
    else if (typeof (init as any)[Symbol.iterator] === "function") for (const [k, v] of init as any) this.append(k, v);
    else for (const [k, v] of Object.entries(init)) if (v !== undefined) this.append(k, v);
  }
  append(k: string, v: string) { k = k.toLowerCase(); const old = this.map.get(k); this.map.set(k, old !== undefined ? `${old}, ${v}` : String(v)); }
  set(k: string, v: string) { this.map.set(k.toLowerCase(), String(v)); }
  get(k: string) { return this.map.get(k.toLowerCase()) ?? null; }
  getSetCookie() { const c = this.get("set-cookie"); return c ? [c] : []; }
  has(k: string) { return this.map.has(k.toLowerCase()); }
  delete(k: string) { this.map.delete(k.toLowerCase()); }
  forEach(fn: (v: string, k: string, h: this) => void) { for (const [k, v] of this.map) fn(v, k, this); }
  keys() { return this.map.keys(); }
  values() { return this.map.values(); }
  entries() { return this.map.entries(); }
  [Symbol.iterator]() { return this.map.entries(); }
  /** @internal */ toObject() { return Object.fromEntries(this.map); }
}

type BodyInit = string | Uint8Array | ArrayBuffer | ArrayBufferView | BlobPoly | FormDataPoly | URLSearchParamsPoly | ReadableStreamPoly | null | undefined;

async function bodyBytes(body: BodyInit, headers: HeadersPoly): Promise<Uint8Array | string | undefined> {
  if (body == null) return undefined;
  if (typeof body === "string") { if (!headers.has("content-type")) headers.set("content-type", "text/plain;charset=UTF-8"); return body; }
  if (body instanceof URLSearchParamsPoly) { if (!headers.has("content-type")) headers.set("content-type", "application/x-www-form-urlencoded;charset=UTF-8"); return body.toString(); }
  if (body instanceof BlobPoly) { if (body.type && !headers.has("content-type")) headers.set("content-type", body.type); return body._readAsync(false); }
  if (body instanceof FormDataPoly) {
    const boundary = `----stellarune${Math.random().toString(16).slice(2)}`;
    const enc = { encode: utf8 };
    const parts: Uint8Array[] = [];
    for (const [k, v] of body._list) {
      if (typeof v === "string") parts.push(enc.encode(`--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`));
      else { parts.push(enc.encode(`--${boundary}\r\nContent-Disposition: form-data; name="${k}"; filename="${v.name}"\r\nContent-Type: ${v.type || "application/octet-stream"}\r\n\r\n`)); parts.push(await v._readAsync(false)); parts.push(enc.encode("\r\n")); }
    }
    parts.push(enc.encode(`--${boundary}--\r\n`));
    headers.set("content-type", `multipart/form-data; boundary=${boundary}`);
    return concat(parts);
  }
  if (body instanceof ReadableStreamPoly) { const chunks: Uint8Array[] = []; for await (const c of body) chunks.push(toBytes(c)); return concat(chunks); }
  return toBytes(body);
}

class ResponsePoly {
  readonly headers: HeadersPoly;
  readonly status: number;
  readonly statusText: string;
  readonly type = "basic";
  readonly redirected = false;
  url: string;
  bodyUsed = false;
  /** @internal */ _chunks: Uint8Array[] | null = null;
  /** @internal */ _stream: ReadableStreamPoly | null = null;
  constructor(body?: BodyInit, init: { status?: number; statusText?: string; headers?: any } = {}) {
    this.status = init.status ?? 200;
    this.statusText = init.statusText ?? "";
    this.headers = new HeadersPoly(init.headers);
    this.url = "";
    if (body instanceof ReadableStreamPoly) this._stream = body;
    else if (body instanceof BlobPoly) { if (body.type && !this.headers.has("content-type")) this.headers.set("content-type", body.type); this._stream = body.stream(); }
    else if (body != null) { const s = body; this._stream = new ReadableStreamPoly({ start: async (c: any) => { const b = await bodyBytes(s, this.headers); c.enqueue(typeof b === "string" ? utf8(b) : b ?? new Uint8Array()); c.close(); } }); }
  }
  get ok() { return this.status >= 200 && this.status < 300; }
  get body() { return this._stream; }
  static json(v: unknown, init: any = {}) { return new ResponsePoly(JSON.stringify(v), { ...init, headers: { "content-type": "application/json", ...(init.headers ?? {}) } }); }
  static error() { return new ResponsePoly(null, { status: 0 }); }
  static redirect(url: string, status = 302) { return new ResponsePoly(null, { status, headers: { location: url } }); }
  async bytes(): Promise<Uint8Array> {
    if (this.bodyUsed) throw new TypeError("Body already used");
    this.bodyUsed = true;
    if (!this._stream) return new Uint8Array();
    const id = (this as { _fetchId?: number })._fetchId;
    const pending = id === undefined ? undefined : fetches.get(id);
    let whole: [ArrayBuffer, number] | undefined;
    if (pending) {
      pending.whole = (buffer, gap) => { whole = [buffer, gap]; };
      Native.fetch.collect(id!);
    }
    const chunks: Uint8Array[] = [];
    for await (const c of this._stream) chunks.push(toBytes(c));
    if (whole) {
      const out = new Uint8Array(whole[0]);
      if (whole[1] > 0) {
        let at = 0;
        for (const c of chunks) { out.set(c, at); at += c.length; }
        return out;
      }
      chunks.push(out);
    }
    return chunks.length === 1 ? chunks[0]! : concat(chunks);
  }
  async arrayBuffer() {
    const b = await this.bytes();
    return b.byteOffset === 0 && b.byteLength === b.buffer.byteLength ? (b.buffer as ArrayBuffer) : b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength);
  }
  async text() { return fromUtf8(await this.bytes()); }
  async json() { return JSON.parse(await this.text()); }
  async blob() { return new BlobPoly([await this.bytes()], { type: this.headers.get("content-type") ?? "" }); }
  async formData(): Promise<FormDataPoly> { throw new TypeError("formData() is not supported"); }
  clone(): ResponsePoly {
    const r = new ResponsePoly(null, { status: this.status, statusText: this.statusText, headers: this.headers });
    r.url = this.url;
    if (this._stream) {
      const src = this._stream;
      const buffered: Uint8Array[] = [];
      let done = false;
      const pump = (async () => { for await (const c of src) buffered.push(toBytes(c)); done = true; })();
      const mk = () => new ReadableStreamPoly({ start: async (c: any) => { await pump; for (const b of buffered) c.enqueue(b); c.close(); } });
      void done;
      this._stream = mk();
      r._stream = mk();
    }
    return r;
  }
}

class RequestPoly {
  readonly url: string; readonly method: string; readonly headers: HeadersPoly; readonly signal: AbortSignalPoly | undefined;
  readonly redirect: string; readonly credentials: string; readonly mode = "cors"; readonly cache: string;
  /** @internal */ readonly _body: BodyInit;
  constructor(input: string | URLPoly | RequestPoly, init: any = {}) {
    const from = input instanceof RequestPoly ? input : null;
    this.url = from ? from.url : String(input);
    this.method = (init.method ?? from?.method ?? "GET").toUpperCase();
    this.headers = new HeadersPoly(init.headers ?? from?.headers);
    this.signal = init.signal ?? from?.signal;
    this.redirect = init.redirect ?? from?.redirect ?? "follow";
    this.credentials = init.credentials ?? "same-origin";
    this.cache = init.cache ?? "default";
    this._body = init.body ?? from?._body;
  }
  /** @internal */ private _stream: ReadableStreamPoly | null = null;
  bodyUsed = false;
  /** The body as a stream (null without one): a stream body itself, a Blob's bytes read as they are pulled, anything else encoded once. */
  get body(): ReadableStreamPoly | null {
    if (this._body == null) return null;
    if (this._body instanceof ReadableStreamPoly) return this._body;
    if (!this._stream) {
      const source = this._body;
      const headers = this.headers;
      this._stream = source instanceof BlobPoly ? source.stream() : new ReadableStreamPoly({ start: async (c: any) => { const b = await bodyBytes(source, headers); c.enqueue(typeof b === "string" ? utf8(b) : b ?? new Uint8Array()); c.close(); } });
    }
    return this._stream;
  }
  clone() { return new RequestPoly(this); }
  private async consume(): Promise<Uint8Array> {
    if (this.bodyUsed) throw new TypeError("Body already used");
    this.bodyUsed = true;
    if (this._stream) { const chunks: Uint8Array[] = []; for await (const c of this._stream) chunks.push(toBytes(c)); return concat(chunks); }
    const b = await bodyBytes(this._body, this.headers);
    return typeof b === "string" ? utf8(b) : b ?? new Uint8Array();
  }
  async bytes() { return (await this.consume()).slice(); }
  async text() { return fromUtf8(await this.consume()); }
  async json() { return JSON.parse(await this.text()); }
  async arrayBuffer() { return (await this.consume()).slice().buffer; }
  async blob() { return new BlobPoly([await this.consume()], { type: this.headers.get("content-type") ?? "" }); }
}

type Pending = { resolve: (r: ResponsePoly) => void; reject: (e: unknown) => void; detach: () => void; controller?: any; response?: ResponsePoly; whole?: (buffer: ArrayBuffer, gap: number) => void };
/** Decoded body bytes a response may hold unread before the native read pauses. */
const BODY_HIGH_WATER = 1 << 20;
const fetches = new Map<number, Pending>();
let fetchSink = false;
const onFetch = (id: number, kind: string, a?: any, b?: any, c?: any, d?: any) => {
  const p = fetches.get(id);
  if (!p) return;
  if (kind === "head") {
    let controller: any;
    const stream = new ReadableStreamPoly(
      { start: (ctl: any) => { controller = ctl; }, pull: () => { if (fetches.has(id)) Native.fetch.resume(id); }, cancel: () => { const q = fetches.get(id); if (!q) return; fetches.delete(id); q.detach(); Native.fetch.abort(id); } },
      { highWaterMark: BODY_HIGH_WATER, size: (chunk?: Uint8Array) => chunk?.byteLength ?? 0 },
    );
    const headers = new HeadersPoly();
    for (let i = 0; i < (c as string[]).length; i += 2) headers.append(c[i], c[i + 1]);
    const r = new ResponsePoly(stream, { status: a, statusText: b, headers });
    r.url = d ?? "";
    (r as any).redirected = !!d;
    (r as { _fetchId?: number })._fetchId = id;
    p.controller = controller;
    p.response = r;
    p.resolve(r);
  } else if (kind === "body") {
    p.controller?.enqueue(new Uint8Array(a));
    if (!p.whole && (p.controller?.desiredSize ?? 1) <= 0) Native.fetch.pause(id);
  } else if (kind === "whole") { if (p.whole) p.whole(a, b); else p.controller?.enqueue(new Uint8Array(a, b)); }
  else if (kind === "end") { fetches.delete(id); p.detach(); p.controller?.close(); }
  else if (kind === "error") {
    fetches.delete(id);
    p.detach();
    const err = Object.assign(new TypeError(`fetch failed: ${b ?? a}`), { cause: Object.assign(new Error(String(b ?? a)), { code: a }) });
    if (p.response) p.controller?.error(err); else p.reject(err);
  }
};
const flatHeaders = (h: HeadersPoly) => { const out: string[] = []; h.forEach((v: string, k: string) => out.push(k, v)); return out; };
g.fetch = async (input: string | URL | RequestPoly, init: any = {}): Promise<ResponsePoly> => {
  const req = new RequestPoly(input as any, init);
  const url = String(req.url);
  if (url.startsWith("data:")) {
    const m = /^data:([^,]*?)(;base64)?,(.*)$/s.exec(url);
    const raw = m?.[2] ? atob(m[3]!) : decodeURIComponent(m?.[3] ?? "");
    const bytes = new Uint8Array(raw.length);
    for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i) & 255;
    return new ResponsePoly(bytes, { headers: { "content-type": m?.[1] || "text/plain" } });
  }
  if (url.startsWith("blob:")) {
    const blob = blobRegistry.get(url);
    if (!blob) throw new TypeError("Failed to fetch");
    return new ResponsePoly(blob, { headers: { "content-type": blob.type } });
  }
  if (url.startsWith("file:")) {
    const path = fileURLToPath(url);
    try { return new ResponsePoly(new Uint8Array(await Native.fs.readFileAsync(path, false) as ArrayBuffer)); } catch { return new ResponsePoly(null, { status: 404 }); }
  }
  const signal = req.signal;
  if (signal?.aborted) throw signal.reason;
  if (!fetchSink) { Native.fetch.setSink(onFetch); fetchSink = true; }
  return new Promise<ResponsePoly>((resolve, reject) => {
    let id = -1;
    const onAbort = () => {
      const reason = signal!.reason;
      const p = id >= 0 ? fetches.get(id) : undefined;
      if (id >= 0) { fetches.delete(id); Native.fetch.abort(id); }
      if (p?.response) p.controller?.error(reason); else reject(reason);
    };
    const detach = () => signal?.removeEventListener("abort", onAbort);
    signal?.addEventListener("abort", onAbort, { once: true });
    void (async () => {
      const bodyFile = req._body instanceof BlobPoly ? req._body._file : null;
      const streaming = req._body instanceof ReadableStreamPoly;
      const body = bodyFile || streaming ? undefined : await bodyBytes(req._body, req.headers);
      if (signal?.aborted) return;
      id = Native.fetch.start({ url, method: req.method, headers: flatHeaders(req.headers), body: body ?? null, bodyFile: bodyFile ?? undefined, streamingBody: streaming, redirect: (req.redirect ?? "follow") as "follow" | "manual" | "error", proxy: "env", decompress: init.decompress !== false, reach: init.reach, timeoutMs: init.timeout, pin: init.pin });
      fetches.set(id, { resolve, reject, detach });
      if (streaming) {
        const started = id;
        void (async () => {
          const reader = (req._body as any).getReader();
          for (;;) { const { value, done } = await reader.read(); if (done) break; await Native.fetch.sendBody(started, typeof value === "string" ? value : value); }
          Native.fetch.endBody(started);
        })().catch(() => Native.fetch.abort(started));
      }
    })().catch((error) => { detach(); reject(error); });
  });
};g.Headers = HeadersPoly;
g.Request = RequestPoly;
g.Response = ResponsePoly;

const sockets = new Map<number, WebSocketPoly>();
const serverSockets = new Map<number, (kind: string, a?: any, b?: any, c?: any) => void>();
let wsSink = false;
const ensureWsSink = () => { if (!wsSink) { Native.ws.setSink(onWs); wsSink = true; } };
/** Opens a server-side socket with `open` (an `http.upgrade`) and routes its ws events to `fn` until its "close". */
export function routeServerSocket(open: () => number, fn: (kind: string, a?: any, b?: any, c?: any) => void): number {
  ensureWsSink();
  const id = open();
  serverSockets.set(id, fn);
  return id;
}
class WebSocketPoly extends EventTargetPoly {
  static readonly CONNECTING = 0; static readonly OPEN = 1; static readonly CLOSING = 2; static readonly CLOSED = 3;
  readonly CONNECTING = 0; readonly OPEN = 1; readonly CLOSING = 2; readonly CLOSED = 3;
  readyState = 0;
  protocol = "";
  extensions = "";
  binaryType: "blob" | "arraybuffer" | "nodebuffer" = "blob";
  onopen: any = null; onmessage: any = null; onclose: any = null; onerror: any = null;
  /** @internal */ readonly _id: number;
  constructor(readonly url: string, protocols?: string | string[] | { headers?: Record<string, string>; protocols?: string[] }) {
    super();
    ensureWsSink();
    const o = protocols && typeof protocols === "object" && !Array.isArray(protocols) ? protocols : { protocols: protocols === undefined ? [] : Array.isArray(protocols) ? protocols : [protocols] };
    this._id = Native.ws.open(String(url), o.protocols ?? [], Object.entries(o.headers ?? {}).flat());
    sockets.set(this._id, this);
  }
  get bufferedAmount() { return this.readyState === 1 ? Native.ws.bufferedAmount(this._id) : 0; }
  send(data: string | ArrayBuffer | ArrayBufferView | BlobPoly) {
    if (this.readyState !== 1) throw new DOMExceptionPoly("WebSocket is not open", "InvalidStateError");
    Native.ws.send(this._id, typeof data === "string" ? data : toBytes(data));
  }
  /** Engine-side keepalive: sends `text` every `intervalMs` (0 stops), consumes `pong` replies there, and calls `onSilent` once after `silenceMs` without any frame, so a quiet healthy socket never wakes JS. */
  keepalive(intervalMs: number, text: string, options?: { pong?: string; silenceMs?: number; onSilent?: () => void }) {
    this._onSilent = options?.onSilent ?? null;
    Native.ws.keepalive(this._id, intervalMs, text, options?.pong ?? null, options?.silenceMs ?? 0);
  }
  _onSilent: (() => void) | null = null;
  close(code = 1000, reason = "") {
    if (this.readyState >= 2) return;
    this.readyState = 2;
    Native.ws.close(this._id, code, reason);
  }
  ping() {}
  terminate() { if (this.readyState === 3) return; this.readyState = 2; Native.ws.terminate(this._id); }
  /** @internal */ _closed(code: number, reason: string, clean: boolean) {
    if (this.readyState === 3) return;
    this.readyState = 3;
    sockets.delete(this._id);
    this.dispatchEvent(new CloseEventPoly("close", { code, reason, wasClean: clean }));
  }
}
const onWs = (id: number, kind: string, a?: any, b?: any, c?: any) => {
  const ws = sockets.get(id);
  if (!ws) {
    const server = serverSockets.get(id);
    if (kind === "close") serverSockets.delete(id);
    server?.(kind, a, b, c);
    return;
  }
  if (kind === "open") { if (ws.readyState !== 0) return; ws.readyState = 1; ws.protocol = a ?? ""; ws.extensions = b ?? ""; ws.dispatchEvent(new EventPoly("open")); }
  else if (kind === "message") {
    const data = typeof a === "string" ? a : ws.binaryType === "arraybuffer" ? a : ws.binaryType === "nodebuffer" ? new Uint8Array(a) : new BlobPoly([new Uint8Array(a)]);
    ws.dispatchEvent(new MessageEventPoly("message", { data }));
  } else if (kind === "close") ws._closed(a ?? 1006, b ?? "", !!c);
  else if (kind === "error") { ws.dispatchEvent(Object.assign(new EventPoly("error"), { message: String(a ?? "") })); }
  else if (kind === "silent") ws._onSilent?.();
};
g.WebSocket = WebSocketPoly;

const hex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
const hashName = (alg: any) => String(typeof alg === "string" ? alg : alg?.name ?? alg?.hash?.name ?? alg?.hash ?? "SHA-256").toLowerCase().replace("-", "") as any;
type Key = { type: string; algorithm: any; extractable: boolean; usages: string[]; _handle: number };
const cryptoKeys = collector((h) => Native.crypto.keyFree(h));
const keyOf = (algorithm: any, type: string, handle: number, extractable: boolean, usages: string[]): Key => { const key = { type, algorithm, extractable, usages, _handle: handle }; cryptoKeys.track(key, handle); return key; };
g.crypto = {
  getRandomValues<T extends ArrayBufferView>(arr: T): T { Native.crypto.fillRandom(new Uint8Array(arr.buffer, arr.byteOffset, arr.byteLength)); return arr; },
  randomUUID() {
    const b = N.random(16);
    b[6] = (b[6]! & 0x0f) | 0x40; b[8] = (b[8]! & 0x3f) | 0x80;
    const h = hex(b);
    return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
  },
  subtle: {
    async digest(alg: any, data: BufferSource) { return Native.crypto.hash(hashName(alg), toBytes(data)); },
    async importKey(format: string, data: any, algorithm: any, extractable: boolean, usages: string[]): Promise<Key> {
      const alg = typeof algorithm === "string" ? { name: algorithm } : algorithm;
      const name = String(alg.name).toUpperCase();
      const secret = name === "HMAC" || name.startsWith("AES") || name === "PBKDF2" || name === "HKDF";
      const kind = secret ? "secret" : format === "pkcs8" || (format === "jwk" && data.d) ? "private" : "public";
      const handle = Native.crypto.keyImport(format as any, kind, format === "jwk" ? JSON.stringify(data) : toBytes(data), alg.namedCurve ?? name);
      return keyOf(alg, kind, handle, extractable, usages);
    },
    async exportKey(format: string, key: Key) { const r = Native.crypto.keyExport(key._handle, format as any); return format === "jwk" ? JSON.parse(r as string) : r; },
    async generateKey(algorithm: any, extractable: boolean, usages: string[]) {
      const name = String(algorithm.name).toUpperCase();
      const type = name === "ED25519" ? "ed25519" : name === "X25519" ? "x25519" : name === "ECDSA" || name === "ECDH" ? `ec-${String(algorithm.namedCurve).toLowerCase().replace("-", "")}` : name.startsWith("RSA") ? "rsa" : name.toLowerCase();
      const [pub, priv] = Native.crypto.keyGenerate(type, { modulusLength: algorithm.modulusLength });
      return { publicKey: keyOf(algorithm, "public", pub, true, usages), privateKey: keyOf(algorithm, "private", priv, extractable, usages) };
    },
    async sign(algorithm: any, key: Key, data: BufferSource) {
      const name = String(algorithm.name ?? algorithm).toUpperCase();
      if (name === "HMAC") { const h = Native.crypto.hmacCreate(hashName(key.algorithm.hash), new Uint8Array(Native.crypto.keyExport(key._handle, "raw") as ArrayBuffer)); Native.crypto.hashUpdate(h, toBytes(data)); return Native.crypto.hashDigest(h); }
      return Native.crypto.sign(name === "ED25519" ? null : hashName(algorithm.hash ?? key.algorithm.hash), key._handle, toBytes(data), "ieee-p1363");
    },
    async verify(algorithm: any, key: Key, signature: BufferSource, data: BufferSource) {
      const name = String(algorithm.name ?? algorithm).toUpperCase();
      if (name === "HMAC") { const expected = new Uint8Array(await g.crypto.subtle.sign(algorithm, key, data)); const s = toBytes(signature); if (expected.length !== s.length) return false; let d = 0; for (let i = 0; i < s.length; i++) d |= expected[i]! ^ s[i]!; return d === 0; }
      return Native.crypto.verify(name === "ED25519" ? null : hashName(algorithm.hash ?? key.algorithm.hash), key._handle, toBytes(data), toBytes(signature), "ieee-p1363");
    },
    async encrypt(algorithm: any, key: Key, data: BufferSource) {
      const r = Native.crypto.cipher(`aes-${key.algorithm.length ?? 256}-${String(algorithm.name).slice(4).toLowerCase()}`, true, new Uint8Array(Native.crypto.keyExport(key._handle, "raw") as ArrayBuffer), toBytes(algorithm.iv), toBytes(data), algorithm.additionalData ? toBytes(algorithm.additionalData) : null, null, true);
      return r.tag ? concat([new Uint8Array(r.data), new Uint8Array(r.tag)]).buffer : r.data;
    },
    async decrypt(algorithm: any, key: Key, data: BufferSource) {
      const bytes = toBytes(data);
      const gcm = String(algorithm.name).toUpperCase() === "AES-GCM";
      const r = Native.crypto.cipher(`aes-${key.algorithm.length ?? 256}-${String(algorithm.name).slice(4).toLowerCase()}`, false, new Uint8Array(Native.crypto.keyExport(key._handle, "raw") as ArrayBuffer), toBytes(algorithm.iv), gcm ? bytes.subarray(0, bytes.length - 16) : bytes, algorithm.additionalData ? toBytes(algorithm.additionalData) : null, gcm ? bytes.subarray(bytes.length - 16) : null, true);
      return r.data;
    },
    async deriveBits(algorithm: any, key: Key, length: number) {
      const name = String(algorithm.name).toUpperCase();
      if (name === "PBKDF2") return Native.crypto.pbkdf2(new Uint8Array(Native.crypto.keyExport(key._handle, "raw") as ArrayBuffer), toBytes(algorithm.salt), algorithm.iterations, length / 8, hashName(algorithm.hash));
      if (name === "HKDF") return Native.crypto.hkdf(hashName(algorithm.hash), new Uint8Array(Native.crypto.keyExport(key._handle, "raw") as ArrayBuffer), toBytes(algorithm.salt), toBytes(algorithm.info), length / 8);
      return Native.crypto.ecdh(key._handle, algorithm.public._handle).slice(0, length / 8);
    },
  },
};

g.structuredClone ??= (v: unknown) => {
  const seen = new Map<unknown, unknown>();
  const clone = (x: any): any => {
    if (x === null || typeof x !== "object") return x;
    if (seen.has(x)) return seen.get(x);
    if (x instanceof Date) return new Date(x.getTime());
    if (x instanceof RegExp) return new RegExp(x.source, x.flags);
    if (ArrayBuffer.isView(x)) return (x as any).slice();
    if (x instanceof ArrayBuffer) return x.slice(0);
    if (x instanceof Error) { const e = new (x.constructor as ErrorConstructor)(x.message); e.stack = x.stack; return e; }
    if (x instanceof Map) { const m = new Map(); seen.set(x, m); x.forEach((v, k) => m.set(clone(k), clone(v))); return m; }
    if (x instanceof Set) { const s = new Set(); seen.set(x, s); x.forEach((v) => s.add(clone(v))); return s; }
    if (typeof x === "function") throw new DOMExceptionPoly("function could not be cloned", "DataCloneError");
    const out: any = Array.isArray(x) ? [] : {};
    seen.set(x, out);
    for (const k of Object.keys(x)) out[k] = clone(x[k]);
    return out;
  };
  return clone(v);
};
class MessagePortPoly extends EventTargetPoly {
  other: MessagePortPoly | null = null;
  onmessage: any = null;
  postMessage(data: unknown) { const o = this.other; if (o) g.setImmediate(() => o.dispatchEvent(new MessageEventPoly("message", { data }))); }
  start() {}
  close() { this.other = null; }
}
g.MessageChannel ??= class { port1 = new MessagePortPoly(); port2 = new MessagePortPoly(); constructor() { this.port1.other = this.port2; this.port2.other = this.port1; } };
g.Atomics ??= { wait: (_a: unknown, _i: number, _v: number, ms: number) => { Native.core.sleepSync(ms); return "timed-out"; }, notify: () => 0 };
g.SharedArrayBuffer ??= ArrayBuffer;
const SYM = Symbol as unknown as Record<string, symbol>;
SYM.dispose ??= Symbol.for("Symbol.dispose");
SYM.asyncDispose ??= Symbol.for("Symbol.asyncDispose");
