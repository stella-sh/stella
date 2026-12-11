const g = globalThis as any;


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
  static createObjectURL(blob: any) { return g.__blobRegistry.add(blob); }
  static revokeObjectURL(u: string) { g.__blobRegistry.revoke(u); }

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

export { URLPoly, URLSearchParamsPoly };
export const URL: typeof globalThis.URL = g.URL;
export const URLSearchParams: typeof globalThis.URLSearchParams = g.URLSearchParams;
