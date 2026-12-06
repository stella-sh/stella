(function () {
  "use strict";
  var g = globalThis;
  var SN = g.__stellaNative || g.__native || null;
  var RUNE = (SN && SN.rune) || null;
  if (RUNE) {
    var rawSend = RUNE.send.bind(RUNE);
    var tapped = Object.create(RUNE);
    tapped.send = function (frame) { var n = frame.length; if (n >= 22 && frame[n - 18] === 9 && g.__chatbench) g.__chatbench.lastCommitAt = performance.now(); rawSend(frame); };
    tapped.listen = RUNE.listen.bind(RUNE);
    SN.rune = tapped;
  }
  var isBun = typeof g.Bun === "object" && g.Bun !== null && typeof g.Bun.version === "string";
  var hasProcess = typeof g.process === "object" && g.process !== null && typeof g.process.env === "object";
  var hostEnv = hasProcess ? g.process.env : {};
  var mode = RUNE ? "engine" : isBun && hostEnv.CHATBENCH_BRIDGE === "fd" && hostEnv.STELLA_RUNE_BRIDGE_OUT_FD ? "fd" : "headless";
  var vm = isBun ? "bun" : g.HermesInternal ? "hermes" : "other";
  var shimmed = [];

  function exitNow(code) {
    if (SN && SN.run && typeof SN.run.exit === "function") return SN.run.exit(code || 0);
    if (isBun) return g.process.exit(code || 0);
  }

  if (typeof g.queueMicrotask !== "function") {
    shimmed.push("queueMicrotask");
    g.queueMicrotask = function (fn) { Promise.resolve().then(fn); };
  }
  if (typeof g.setImmediate !== "function") {
    shimmed.push("setImmediate");
    g.setImmediate = function (fn) { var a = Array.prototype.slice.call(arguments, 1); return setTimeout(function () { fn.apply(undefined, a); }, 0); };
    g.clearImmediate = function (id) { clearTimeout(id); };
  }

  if (!hasProcess) {
    shimmed.push("process");
    var listeners = {};
    g.process = {
      env: {},
      platform: "linux",
      arch: "x64",
      pid: 1,
      ppid: 0,
      argv: ["hermes", "chatbench.js"],
      execArgv: [],
      version: "v22.0.0",
      versions: { node: "22.0.0" },
      release: { name: "node" },
      execPath: "/hermes",
      exitCode: undefined,
      cwd: function () { return "/"; },
      chdir: function () {},
      uptime: function () { return performance.now() / 1000; },
      hrtime: Object.assign(function (prev) { var t = performance.now(); var s = Math.floor(t / 1000), ns = Math.floor((t % 1000) * 1e6); if (prev) { s -= prev[0]; ns -= prev[1]; if (ns < 0) { s--; ns += 1e9; } } return [s, ns]; }, { bigint: function () { return BigInt(Math.floor(performance.now() * 1e6)); } }),
      memoryUsage: function () { return { rss: 0, heapTotal: 0, heapUsed: 0, external: 0, arrayBuffers: 0 }; },
      cpuUsage: function () { return { user: 0, system: 0 }; },
      nextTick: function (fn) { var a = Array.prototype.slice.call(arguments, 1); queueMicrotask(function () { fn.apply(undefined, a); }); },
      on: function (ev, fn) { (listeners[ev] = listeners[ev] || []).push(fn); return g.process; },
      once: function (ev, fn) { return g.process.on(ev, fn); },
      off: function (ev, fn) { var l = listeners[ev]; if (l) listeners[ev] = l.filter(function (x) { return x !== fn; }); return g.process; },
      removeListener: function (ev, fn) { return g.process.off(ev, fn); },
      emit: function (ev) { var a = Array.prototype.slice.call(arguments, 1); (listeners[ev] || []).forEach(function (fn) { fn.apply(undefined, a); }); return true; },
      emitWarning: function () {},
      exit: function (code) { exitNow(code); },
      kill: function () { return false; },
      getuid: function () { return 1000; },
      stdout: { write: function (s) { console.log(String(s).replace(/\n$/, "")); return true; }, isTTY: false },
      stderr: { write: function (s) { console.error(String(s).replace(/\n$/, "")); return true; }, isTTY: false },
    };
  }
  var env = g.process.env;
  if (RUNE && typeof RUNE.env === "function") {
    ["CHATBENCH_A", "CHATBENCH_B", "CHATBENCH_SWITCHES", "CHATBENCH_PAGES", "CHATBENCH_STREAM", "CHATBENCH_TRACE", "CHATBENCH_HOLD_MS", "CHATBENCH_FONT", "STELLA_RUNE_TRACE"].forEach(function (k) {
      if (env[k] !== undefined) return;
      var v = RUNE.env(k);
      if (typeof v === "string") env[k] = v;
    });
  }
  var fontKey = Symbol.for("stella.rune.systemFontFamily");
  if (!g[fontKey]) g[fontKey] = env.CHATBENCH_FONT || "sans";
  if (env.NODE_ENV === undefined) env.NODE_ENV = "production";
  if (env.STELLA_RUNE_TRACE === undefined && env.CHATBENCH_TRACE !== "0") env.STELLA_RUNE_TRACE = "1";

  if (typeof g.TextEncoder !== "function") {
    shimmed.push("TextEncoder");
    var encodeUtf8 = function (s, out, at, limit) {
      var w = at, i = 0, n = s.length;
      for (; i < n; i++) {
        var c = s.charCodeAt(i);
        if (c >= 0xd800 && c <= 0xdbff && i + 1 < n) {
          var d = s.charCodeAt(i + 1);
          if (d >= 0xdc00 && d <= 0xdfff) { c = 0x10000 + ((c - 0xd800) << 10) + (d - 0xdc00); }
        } else if (c >= 0xd800 && c <= 0xdfff) c = 0xfffd;
        var size = c < 0x80 ? 1 : c < 0x800 ? 2 : c < 0x10000 ? 3 : 4;
        if (out && w + size > limit) break;
        if (out) {
          if (size === 1) out[w] = c;
          else if (size === 2) { out[w] = 0xc0 | (c >> 6); out[w + 1] = 0x80 | (c & 63); }
          else if (size === 3) { out[w] = 0xe0 | (c >> 12); out[w + 1] = 0x80 | ((c >> 6) & 63); out[w + 2] = 0x80 | (c & 63); }
          else { out[w] = 0xf0 | (c >> 18); out[w + 1] = 0x80 | ((c >> 12) & 63); out[w + 2] = 0x80 | ((c >> 6) & 63); out[w + 3] = 0x80 | (c & 63); }
        }
        w += size;
        if (size === 4) i++;
      }
      return { read: i, written: w - at };
    };
    g.TextEncoder = function TextEncoder() {};
    g.TextEncoder.prototype.encoding = "utf-8";
    g.TextEncoder.prototype.encode = function (s) {
      s = s === undefined ? "" : String(s);
      var n = encodeUtf8(s, null, 0, Infinity).written;
      var out = new Uint8Array(n);
      encodeUtf8(s, out, 0, n);
      return out;
    };
    g.TextEncoder.prototype.encodeInto = function (s, dst) { return encodeUtf8(String(s), dst, 0, dst.length); };
  }
  if (typeof g.TextDecoder !== "function") {
    shimmed.push("TextDecoder");
    g.TextDecoder = function TextDecoder() { this._rest = null; };
    g.TextDecoder.prototype.encoding = "utf-8";
    g.TextDecoder.prototype.decode = function (input, opts) {
      var b = input === undefined ? new Uint8Array(0) : input instanceof Uint8Array ? input : ArrayBuffer.isView(input) ? new Uint8Array(input.buffer, input.byteOffset, input.byteLength) : new Uint8Array(input);
      if (this._rest) { var j = new Uint8Array(this._rest.length + b.length); j.set(this._rest); j.set(b, this._rest.length); b = j; this._rest = null; }
      var stream = !!(opts && opts.stream);
      var parts = [], chunk = [], i = 0, n = b.length;
      while (i < n) {
        var c = b[i], need = c < 0x80 ? 0 : c >= 0xf0 ? 3 : c >= 0xe0 ? 2 : c >= 0xc0 ? 1 : -1;
        if (need < 0) { chunk.push(0xfffd); i++; }
        else if (need === 0) { chunk.push(c); i++; }
        else {
          if (i + need >= n) { if (stream) { this._rest = b.slice(i); break; } chunk.push(0xfffd); break; }
          var cp = c & (need === 1 ? 0x1f : need === 2 ? 0x0f : 0x07);
          for (var k = 1; k <= need; k++) cp = (cp << 6) | (b[i + k] & 63);
          i += need + 1;
          if (cp >= 0x10000) { cp -= 0x10000; chunk.push(0xd800 + (cp >> 10), 0xdc00 + (cp & 1023)); } else chunk.push(cp);
        }
        if (chunk.length >= 8192) { parts.push(String.fromCharCode.apply(null, chunk)); chunk = []; }
      }
      if (chunk.length) parts.push(String.fromCharCode.apply(null, chunk));
      return parts.join("");
    };
  }
  if (typeof g.structuredClone !== "function") {
    shimmed.push("structuredClone");
    var clone = function (v, seen) {
      if (v === null || typeof v !== "object") return v;
      if (seen.has(v)) return seen.get(v);
      var out;
      if (v instanceof Date) return new Date(v.getTime());
      if (v instanceof RegExp) return new RegExp(v.source, v.flags);
      if (ArrayBuffer.isView(v)) return v.slice();
      if (v instanceof Map) { out = new Map(); seen.set(v, out); v.forEach(function (x, k) { out.set(clone(k, seen), clone(x, seen)); }); return out; }
      if (v instanceof Set) { out = new Set(); seen.set(v, out); v.forEach(function (x) { out.add(clone(x, seen)); }); return out; }
      out = Array.isArray(v) ? [] : {};
      seen.set(v, out);
      for (var k in v) if (Object.prototype.hasOwnProperty.call(v, k)) out[k] = clone(v[k], seen);
      return out;
    };
    g.structuredClone = function (v) { return clone(v, new Map()); };
  }
  if (typeof g.Event !== "function") {
    shimmed.push("Event");
    g.Event = function Event(type, init) { this.type = type; this.bubbles = !!(init && init.bubbles); this.cancelable = !!(init && init.cancelable); this.defaultPrevented = false; this.timeStamp = performance.now(); this.target = null; this.currentTarget = null; };
    g.Event.prototype.preventDefault = function () { if (this.cancelable) this.defaultPrevented = true; };
    g.Event.prototype.stopPropagation = function () {};
    g.Event.prototype.stopImmediatePropagation = function () { this._stop = true; };
    g.CustomEvent = function CustomEvent(type, init) { g.Event.call(this, type, init); this.detail = init ? init.detail : null; };
    g.CustomEvent.prototype = Object.create(g.Event.prototype);
  }
  if (typeof g.EventTarget !== "function") {
    shimmed.push("EventTarget");
    g.EventTarget = function EventTarget() {};
    g.EventTarget.prototype.addEventListener = function (t, fn) { if (!fn) return; var m = this.__l || (this.__l = {}); (m[t] = m[t] || []).push(fn); };
    g.EventTarget.prototype.removeEventListener = function (t, fn) { var m = this.__l; if (m && m[t]) m[t] = m[t].filter(function (x) { return x !== fn; }); };
    g.EventTarget.prototype.dispatchEvent = function (e) { var m = this.__l, l = m && m[e.type]; try { e.target = e.target || this; e.currentTarget = this; } catch (x) {} if (l) l.slice().forEach(function (fn) { if (typeof fn === "function") fn.call(this, e); else fn.handleEvent(e); }, this); var on = this["on" + e.type]; if (typeof on === "function") on.call(this, e); return !e.defaultPrevented; };
  }
  if (typeof g.addEventListener !== "function") {
    shimmed.push("globalEventTarget");
    var globalTarget = new g.EventTarget();
    g.addEventListener = function (t, fn, o) { return globalTarget.addEventListener(t, fn, o); };
    g.removeEventListener = function (t, fn, o) { return globalTarget.removeEventListener(t, fn, o); };
    g.dispatchEvent = function (e) { return globalTarget.dispatchEvent(e); };
  }
  if (typeof g.AbortController !== "function") {
    shimmed.push("AbortController");
    g.AbortSignal = function AbortSignal() { g.EventTarget.call(this); this.aborted = false; this.reason = undefined; };
    g.AbortSignal.prototype = Object.create(g.EventTarget.prototype);
    g.AbortSignal.prototype.throwIfAborted = function () { if (this.aborted) throw this.reason; };
    g.AbortSignal.abort = function (r) { var s = new g.AbortSignal(); s.aborted = true; s.reason = r; return s; };
    g.AbortSignal.timeout = function (ms) { var c = new g.AbortController(); setTimeout(function () { c.abort(new Error("TimeoutError")); }, ms); return c.signal; };
    g.AbortController = function AbortController() { this.signal = new g.AbortSignal(); };
    g.AbortController.prototype.abort = function (r) { var s = this.signal; if (s.aborted) return; s.aborted = true; s.reason = r === undefined ? new Error("AbortError") : r; s.dispatchEvent(new g.Event("abort")); };
  }
  if (typeof g.URLSearchParams !== "function") {
    shimmed.push("URLSearchParams");
    var dec = function (s) { try { return decodeURIComponent(s.replace(/\+/g, " ")); } catch (e) { return s; } };
    g.URLSearchParams = function URLSearchParams(init) {
      this._p = [];
      if (typeof init === "string") { init = init.replace(/^\?/, ""); if (init) init.split("&").forEach(function (kv) { var i = kv.indexOf("="); this._p.push(i < 0 ? [dec(kv), ""] : [dec(kv.slice(0, i)), dec(kv.slice(i + 1))]); }, this); }
      else if (Array.isArray(init)) init.forEach(function (kv) { this._p.push([String(kv[0]), String(kv[1])]); }, this);
      else if (init && typeof init === "object") Object.keys(init).forEach(function (k) { this._p.push([k, String(init[k])]); }, this);
    };
    var USP = g.URLSearchParams.prototype;
    USP.get = function (k) { for (var i = 0; i < this._p.length; i++) if (this._p[i][0] === k) return this._p[i][1]; return null; };
    USP.getAll = function (k) { return this._p.filter(function (p) { return p[0] === k; }).map(function (p) { return p[1]; }); };
    USP.has = function (k) { return this.get(k) !== null; };
    USP.set = function (k, v) { this.delete(k); this._p.push([k, String(v)]); };
    USP.append = function (k, v) { this._p.push([k, String(v)]); };
    USP.delete = function (k) { this._p = this._p.filter(function (p) { return p[0] !== k; }); };
    USP.forEach = function (fn, t) { this._p.forEach(function (p) { fn.call(t, p[1], p[0], this); }, this); };
    USP.entries = function () { return this._p.map(function (p) { return [p[0], p[1]]; })[Symbol.iterator](); };
    USP.keys = function () { return this._p.map(function (p) { return p[0]; })[Symbol.iterator](); };
    USP.values = function () { return this._p.map(function (p) { return p[1]; })[Symbol.iterator](); };
    USP[Symbol.iterator] = USP.entries;
    USP.toString = function () { return this._p.map(function (p) { return encodeURIComponent(p[0]) + "=" + encodeURIComponent(p[1]); }).join("&"); };
  }
  if (typeof g.URL !== "function") {
    shimmed.push("URL");
    var RE = /^([a-zA-Z][a-zA-Z0-9+.-]*:)(?:\/\/(?:([^:@\/?#]*)(?::([^@\/?#]*))?@)?([^:\/?#]*)(?::(\d+))?)?([^?#]*)(\?[^#]*)?(#.*)?$/;
    var resolvePath = function (base, rel) {
      if (rel.charAt(0) === "/") return rel;
      var parts = base.split("/"); parts.pop();
      rel.split("/").forEach(function (s) { if (s === "..") { if (parts.length > 1) parts.pop(); } else if (s !== ".") parts.push(s); });
      return parts.join("/") || "/";
    };
    g.URL = function URL(input, base) {
      input = String(input);
      var m = RE.exec(input);
      if (!m) {
        if (base === undefined) throw new TypeError("Invalid URL: " + input);
        var b = base instanceof g.URL ? base : new g.URL(base);
        var path = input, search = "", hash = "";
        var h = path.indexOf("#"); if (h >= 0) { hash = path.slice(h); path = path.slice(0, h); }
        var q = path.indexOf("?"); if (q >= 0) { search = path.slice(q); path = path.slice(0, q); }
        if (input.slice(0, 2) === "//") return new g.URL(b.protocol + input);
        m = [null, b.protocol, b.username, b.password, b.hostname, b.port, path === "" ? b.pathname : resolvePath(b.pathname, path), path === "" && !search ? b.search : search, hash];
      }
      this.protocol = m[1].toLowerCase();
      this.username = m[2] || ""; this.password = m[3] || "";
      this.hostname = (m[4] || "").toLowerCase(); this.port = m[5] || "";
      this.pathname = m[6] || (this.hostname ? "/" : "");
      this.hash = m[8] && m[8] !== "#" ? m[8] : "";
      this.searchParams = new g.URLSearchParams(m[7] || "");
      Object.defineProperty(this, "search", { get: function () { var s = this.searchParams.toString(); return s ? "?" + s : ""; }, set: function (v) { this.searchParams = new g.URLSearchParams(String(v)); }, enumerable: true });
      Object.defineProperty(this, "host", { get: function () { return this.hostname + (this.port ? ":" + this.port : ""); }, enumerable: true });
      Object.defineProperty(this, "origin", { get: function () { return this.hostname ? this.protocol + "//" + this.host : "null"; }, enumerable: true });
      Object.defineProperty(this, "href", { get: function () { return this.protocol + (this.hostname || this.protocol === "file:" ? "//" : "") + (this.username ? this.username + (this.password ? ":" + this.password : "") + "@" : "") + this.host + this.pathname + this.search + this.hash; }, set: function (v) { var u = new g.URL(v); for (var k in u) this[k] = u[k]; }, enumerable: true });
    };
    g.URL.prototype.toString = function () { return this.href; };
    g.URL.prototype.toJSON = function () { return this.href; };
    g.URL.canParse = function (u, b) { try { new g.URL(u, b); return true; } catch (e) { return false; } };
    g.URL.createObjectURL = function () { return "blob:00000000-chatbench"; };
    g.URL.revokeObjectURL = function () {};
  }
  if (typeof g.navigator !== "object") {
    shimmed.push("navigator");
    g.navigator = { language: "en-US", languages: ["en-US"], userAgent: "Stella (Hermes)", platform: "Linux x86_64", hardwareConcurrency: 8, onLine: true };
  }
  if (typeof g.crypto !== "object" || typeof g.crypto.getRandomValues !== "function") {
    shimmed.push("crypto");
    var seed = 0x9e3779b9;
    var rnd = function () { seed |= 0; seed = (seed + 0x6d2b79f5) | 0; var t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0); };
    g.crypto = {
      getRandomValues: function (a) { var b = new Uint8Array(a.buffer, a.byteOffset, a.byteLength); for (var i = 0; i < b.length; i++) b[i] = rnd() & 255; return a; },
      randomUUID: function () { var b = new Uint8Array(16); g.crypto.getRandomValues(b); b[6] = (b[6] & 15) | 64; b[8] = (b[8] & 63) | 128; var h = []; for (var i = 0; i < 16; i++) h.push((b[i] + 256).toString(16).slice(1)); return h.slice(0, 4).join("") + "-" + h.slice(4, 6).join("") + "-" + h.slice(6, 8).join("") + "-" + h.slice(8, 10).join("") + "-" + h.slice(10).join(""); },
    };
  }
  if (typeof g.Intl !== "object") {
    shimmed.push("Intl");
    var MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
    var DAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
    var locOf = function (l) { return (Array.isArray(l) ? l[0] : l) || "en-US"; };
    var DTF = function DateTimeFormat(locales, options) {
      if (!(this instanceof DTF)) return new DTF(locales, options);
      var o = options || {};
      var r = { locale: locOf(locales), calendar: "gregory", numberingSystem: "latn", timeZone: o.timeZone || "UTC" };
      ["weekday", "era", "year", "month", "day", "hour", "minute", "second", "dateStyle", "timeStyle", "hour12", "hourCycle", "fractionalSecondDigits", "dayPeriod", "timeZoneName"].forEach(function (k) { if (o[k] !== undefined) r[k] = o[k]; });
      if (!r.dateStyle && !r.timeStyle && !r.weekday && !r.year && !r.month && !r.day && !r.hour && !r.minute && !r.second) { r.year = "numeric"; r.month = "numeric"; r.day = "numeric"; }
      if (r.dateStyle) { r.year = "numeric"; r.month = r.dateStyle === "short" ? "numeric" : r.dateStyle === "medium" ? "short" : "long"; r.day = "numeric"; }
      if (r.timeStyle) { r.hour = "numeric"; r.minute = "2-digit"; }
      this._r = r;
    };
    DTF.prototype.resolvedOptions = function () { var o = {}; for (var k in this._r) o[k] = this._r[k]; return o; };
    DTF.prototype.formatToParts = function (d) {
      var t = d === undefined ? new Date() : new Date(typeof d === "number" ? d : d.getTime());
      var r = this._r, p = [], utc = r.timeZone === "UTC";
      var Y = utc ? t.getUTCFullYear() : t.getFullYear(), M = utc ? t.getUTCMonth() : t.getMonth(), D = utc ? t.getUTCDate() : t.getDate(), W = utc ? t.getUTCDay() : t.getDay(), h = utc ? t.getUTCHours() : t.getHours(), mi = utc ? t.getUTCMinutes() : t.getMinutes(), s = utc ? t.getUTCSeconds() : t.getSeconds();
      var lit = function (v) { p.push({ type: "literal", value: v }); };
      if (r.weekday) { p.push({ type: "weekday", value: r.weekday === "long" ? DAYS[W] : DAYS[W].slice(0, 3) }); lit(", "); }
      if (r.month) p.push({ type: "month", value: r.month === "long" ? MONTHS[M] : r.month === "short" ? MONTHS[M].slice(0, 3) : String(M + 1) });
      if (r.day) { if (r.month) lit(r.month === "numeric" || r.month === "2-digit" ? "/" : " "); p.push({ type: "day", value: String(D) }); }
      if (r.year) { if (r.month || r.day) lit(r.month === "numeric" || r.month === "2-digit" ? "/" : ", "); p.push({ type: "year", value: String(Y) }); }
      if (r.hour || r.minute) {
        if (p.length) lit(", ");
        var h12 = r.hour12 !== false && r.hourCycle !== "h23";
        if (r.hour) p.push({ type: "hour", value: String(h12 ? ((h + 11) % 12) + 1 : h) });
        if (r.minute) { lit(":"); p.push({ type: "minute", value: (mi < 10 ? "0" : "") + mi }); }
        if (r.second) { lit(":"); p.push({ type: "second", value: (s < 10 ? "0" : "") + s }); }
        if (h12 && r.hour) { lit(" "); p.push({ type: "dayPeriod", value: h < 12 ? "AM" : "PM" }); }
      }
      if (p.length && p[p.length - 1].type === "literal") p.pop();
      return p;
    };
    Object.defineProperty(DTF.prototype, "format", { configurable: true, get: function () { var self = this; return function (d) { return self.formatToParts(d).map(function (x) { return x.value; }).join(""); }; } });
    DTF.prototype.formatRange = function (a, b) { return this.format(a) + " – " + this.format(b); };
    DTF.supportedLocalesOf = function (l) { return [].concat(l || []); };
    var NF = function NumberFormat(locales, options) { if (!(this instanceof NF)) return new NF(locales, options); this._o = options || {}; this._l = locOf(locales); };
    NF.prototype.format = function (n) {
      var o = this._o, v = Number(n);
      if (o.style === "percent") v *= 100;
      var max = o.maximumFractionDigits !== undefined ? o.maximumFractionDigits : o.style === "percent" ? 0 : 3;
      var min = o.minimumFractionDigits || 0;
      var s = v.toFixed(Math.max(min, Math.min(20, max)));
      if (max > min && s.indexOf(".") >= 0) { s = s.replace(/0+$/, ""); var dot = s.indexOf("."); if (s.length - dot - 1 < min) s += "0".repeat(min - (s.length - dot - 1)); s = s.replace(/\.$/, ""); }
      if (o.useGrouping !== false) { var parts = s.split("."); parts[0] = parts[0].replace(/\B(?=(\d{3})+(?!\d))/g, ","); s = parts.join("."); }
      if (o.style === "percent") s += "%";
      if (o.style === "currency") s = (o.currency === "USD" ? "$" : (o.currency || "") + " ") + s;
      if (o.style === "unit" && o.unit) s += " " + o.unit;
      return s;
    };
    NF.prototype.formatToParts = function (n) { return [{ type: "integer", value: this.format(n) }]; };
    NF.prototype.resolvedOptions = function () { return Object.assign({ locale: this._l, numberingSystem: "latn" }, this._o); };
    NF.supportedLocalesOf = DTF.supportedLocalesOf;
    var PR = function PluralRules(locales, options) { this._o = options || {}; this._l = locOf(locales); };
    PR.prototype.select = function (n) { if (this._o.type === "ordinal") { var m10 = n % 10, m100 = n % 100; return m10 === 1 && m100 !== 11 ? "one" : m10 === 2 && m100 !== 12 ? "two" : m10 === 3 && m100 !== 13 ? "few" : "other"; } return n === 1 ? "one" : "other"; };
    PR.prototype.resolvedOptions = function () { return { locale: this._l, pluralCategories: ["one", "other"], type: this._o.type || "cardinal" }; };
    PR.supportedLocalesOf = DTF.supportedLocalesOf;
    var RTF = function RelativeTimeFormat(locales, options) { this._o = options || {}; this._l = locOf(locales); };
    RTF.prototype.format = function (v, unit) { unit = String(unit).replace(/s$/, ""); if (this._o.numeric === "auto" && unit === "day" && Math.abs(v) <= 1) return v === 0 ? "today" : v > 0 ? "tomorrow" : "yesterday"; var a = Math.abs(v), u = a === 1 ? unit : unit + "s"; return v < 0 ? a + " " + u + " ago" : "in " + a + " " + u; };
    RTF.prototype.formatToParts = function (v, u) { return [{ type: "literal", value: this.format(v, u) }]; };
    RTF.prototype.resolvedOptions = function () { return { locale: this._l, style: "long", numeric: this._o.numeric || "always", numberingSystem: "latn" }; };
    var Coll = function Collator(locales, options) { this._o = options || {}; this._l = locOf(locales); var self = this; this.compare = function (a, b) { a = String(a); b = String(b); if (self._o.sensitivity === "base" || self._o.sensitivity === "accent") { a = a.toLowerCase(); b = b.toLowerCase(); } if (self._o.numeric) { var na = Number(a), nb = Number(b); if (!isNaN(na) && !isNaN(nb)) return na - nb; } return a < b ? -1 : a > b ? 1 : 0; }; };
    Coll.prototype.resolvedOptions = function () { return Object.assign({ locale: this._l }, this._o); };
    var LF = function ListFormat(locales, options) { this._o = options || {}; };
    LF.prototype.format = function (list) { var a = Array.from(list); if (a.length < 2) return a.join(""); var w = this._o.type === "disjunction" ? " or " : " and "; return a.length === 2 ? a[0] + w + a[1] : a.slice(0, -1).join(", ") + "," + w + a[a.length - 1]; };
    var Seg = function Segmenter(locales, options) { this._o = options || {}; };
    Seg.prototype.segment = function (s) {
      s = String(s); var gran = this._o.granularity || "grapheme"; var out = [];
      if (gran === "word") { var re = /(\w+)|([^\w]+)/g, m; while ((m = re.exec(s))) out.push({ segment: m[0], index: m.index, input: s, isWordLike: !!m[1] }); }
      else { var i = 0; for (var ch of s) { out.push({ segment: ch, index: i, input: s }); i += ch.length; } }
      out.containing = function (idx) { for (var k = 0; k < out.length; k++) if (idx >= out[k].index && idx < out[k].index + out[k].segment.length) return out[k]; return undefined; };
      return out;
    };
    var Loc = function Locale(tag) { this.baseName = String(tag); var p = this.baseName.split("-"); this.language = p[0]; this.region = p[1]; };
    Loc.prototype.toString = function () { return this.baseName; };
    Loc.prototype.maximize = function () { return this; };
    Loc.prototype.minimize = function () { return this; };
    var DN = function DisplayNames(locales, options) { this._o = options || {}; };
    DN.prototype.of = function (c) { return String(c); };
    g.Intl = { DateTimeFormat: DTF, NumberFormat: NF, PluralRules: PR, RelativeTimeFormat: RTF, Collator: Coll, ListFormat: LF, Segmenter: Seg, Locale: Loc, DisplayNames: DN, getCanonicalLocales: function (l) { return [].concat(l || []); }, supportedValuesOf: function () { return []; } };
    Date.prototype.toLocaleDateString = function (l, o) { return new DTF(l, Object.assign({ year: "numeric", month: "numeric", day: "numeric" }, o)).format(this); };
    Date.prototype.toLocaleTimeString = function (l, o) { return new DTF(l, Object.assign({ hour: "numeric", minute: "2-digit" }, o)).format(this); };
    Date.prototype.toLocaleString = function (l, o) { return new DTF(l, o || { year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "2-digit" }).format(this); };
    Number.prototype.toLocaleString = function (l, o) { return new NF(l, o).format(this); };
    String.prototype.localeCompare = function (b, l, o) { return new Coll(l, o).compare(String(this), b); };
  }

  var realFetch = g.fetch;
  g.fetch = function (input) { return Promise.reject(new TypeError("chatbench runs offline: fetch " + String(input && input.url || input))); };
  g.__chatbenchRealFetch = realFetch;

  var queue = [], waiters = [];
  var push = function (chunk) { if (waiters.length) waiters.shift()({ value: chunk, done: false }); else queue.push(chunk); };
  var stream = {};
  stream[Symbol.asyncIterator] = function () { return { next: function () { return queue.length ? Promise.resolve({ value: queue.shift(), done: false }) : new Promise(function (r) { waiters.push(r); }); }, return: function () { return Promise.resolve({ value: undefined, done: true }); } }; };
  var send = null;
  if (RUNE) { RUNE.listen(push); send = function (frame) { RUNE.send(frame); }; }

  if (typeof g.require !== "function" && !isBun) {
    var missing = function (mod) { return new Proxy(function () {}, { get: function (t, k) { if (k === "__esModule") return false; if (k === "default") return missing(mod); if (k === Symbol.toPrimitive) return function () { return ""; }; if (k === "prototype") return {}; return missing(mod + "." + String(k)); }, apply: function () { throw new Error(mod + " is not available on this host"); }, construct: function () { throw new Error(mod + " is not available on this host"); } }); };
    var withFallback = function (name, impl) { return new Proxy(impl, { get: function (t, k) { if (k in t) return t[k]; if (k === "__esModule") return false; if (k === "default") return t; if (typeof k === "symbol") return undefined; return missing(name + "." + k); } }); };
    var normalizeParts = function (parts, abs) { var out = []; parts.forEach(function (p) { if (!p || p === ".") return; if (p === "..") { if (out.length && out[out.length - 1] !== "..") out.pop(); else if (!abs) out.push(".."); } else out.push(p); }); return out; };
    var path = {
      sep: "/", delimiter: ":",
      isAbsolute: function (p) { return String(p).charAt(0) === "/"; },
      normalize: function (p) { p = String(p); var abs = p.charAt(0) === "/", trail = p.slice(-1) === "/"; var s = normalizeParts(p.split("/"), abs).join("/"); if (!s && !abs) s = "."; if (s && trail) s += "/"; return (abs ? "/" : "") + s; },
      join: function () { var a = Array.prototype.filter.call(arguments, function (x) { return x !== ""; }); return a.length ? path.normalize(a.join("/")) : "."; },
      resolve: function () { var r = ""; for (var i = arguments.length - 1; i >= 0 && r.charAt(0) !== "/"; i--) if (arguments[i]) r = arguments[i] + (r ? "/" + r : ""); if (r.charAt(0) !== "/") r = "/" + r; return "/" + normalizeParts(r.split("/"), true).join("/"); },
      dirname: function (p) { p = String(p); var i = p.replace(/\/+$/, "").lastIndexOf("/"); return i < 0 ? "." : i === 0 ? "/" : p.slice(0, i); },
      basename: function (p, ext) { var b = String(p).replace(/\/+$/, ""); b = b.slice(b.lastIndexOf("/") + 1); if (ext && b.slice(-ext.length) === ext && b !== ext) b = b.slice(0, -ext.length); return b; },
      extname: function (p) { var b = path.basename(p); var i = b.lastIndexOf("."); return i <= 0 ? "" : b.slice(i); },
      relative: function (from, to) { var f = path.resolve(from).split("/").filter(Boolean), t = path.resolve(to).split("/").filter(Boolean); var i = 0; while (i < f.length && i < t.length && f[i] === t[i]) i++; return f.slice(i).map(function () { return ".."; }).concat(t.slice(i)).join("/"); },
      parse: function (p) { var base = path.basename(p), ext = path.extname(p); return { root: String(p).charAt(0) === "/" ? "/" : "", dir: path.dirname(p), base: base, ext: ext, name: ext ? base.slice(0, -ext.length) : base }; },
      format: function (o) { return (o.dir ? o.dir + "/" : o.root || "") + (o.base || (o.name || "") + (o.ext || "")); },
      toNamespacedPath: function (p) { return p; },
    };
    path.posix = path; path.win32 = path;
    var os = { EOL: "\n", platform: function () { return "linux"; }, type: function () { return "Linux"; }, arch: function () { return "x64"; }, release: function () { return "6.0.0"; }, homedir: function () { return "/home/hermes"; }, tmpdir: function () { return "/tmp"; }, hostname: function () { return "hermes"; }, cpus: function () { return []; }, totalmem: function () { return 16 * 1073741824; }, freemem: function () { return 8 * 1073741824; }, loadavg: function () { return [0, 0, 0]; }, uptime: function () { return 0; }, userInfo: function () { return { username: "hermes", uid: 1000, gid: 1000, homedir: "/home/hermes", shell: "/bin/sh" }; }, networkInterfaces: function () { return {}; }, setPriority: function () {}, getPriority: function () { return 0; }, endianness: function () { return "LE"; }, availableParallelism: function () { return 8; }, constants: { signals: {}, priority: {} } };
    var EventEmitter = function EventEmitter() { this._events = this._events || {}; };
    var EP = EventEmitter.prototype;
    EP._ev = function () { return this._events || (this._events = {}); };
    EP.on = EP.addListener = function (t, fn) { var e = this._ev(); (e[t] = e[t] || []).push(fn); return this; };
    EP.prependListener = function (t, fn) { var e = this._ev(); (e[t] = e[t] || []).unshift(fn); return this; };
    EP.once = function (t, fn) { var self = this; var w = function () { self.off(t, w); return fn.apply(this, arguments); }; w.listener = fn; return this.on(t, w); };
    EP.prependOnceListener = EP.once;
    EP.off = EP.removeListener = function (t, fn) { var e = this._ev(); if (e[t]) e[t] = e[t].filter(function (x) { return x !== fn && x.listener !== fn; }); return this; };
    EP.removeAllListeners = function (t) { if (t === undefined) this._events = {}; else delete this._ev()[t]; return this; };
    EP.emit = function (t) { var l = this._ev()[t]; if (!l || !l.length) { if (t === "error") throw arguments[1]; return false; } var a = Array.prototype.slice.call(arguments, 1); l.slice().forEach(function (fn) { fn.apply(this, a); }, this); return true; };
    EP.listenerCount = function (t) { var l = this._ev()[t]; return l ? l.length : 0; };
    EP.listeners = EP.rawListeners = function (t) { return (this._ev()[t] || []).slice(); };
    EP.eventNames = function () { return Object.keys(this._ev()); };
    EP.setMaxListeners = function () { return this; };
    EP.getMaxListeners = function () { return 10; };
    EventEmitter.EventEmitter = EventEmitter;
    EventEmitter.defaultMaxListeners = 10;
    EventEmitter.once = function (em, t) { return new Promise(function (r) { em.once(t, function () { r(Array.prototype.slice.call(arguments)); }); }); };
    EventEmitter.setMaxListeners = function () {};
    var ALS = function AsyncLocalStorage() { this._s = undefined; };
    ALS.prototype.getStore = function () { return this._s; };
    ALS.prototype.run = function (store, fn) { var prev = this._s; this._s = store; try { return fn.apply(undefined, Array.prototype.slice.call(arguments, 2)); } finally { this._s = prev; } };
    ALS.prototype.enterWith = function (store) { this._s = store; };
    ALS.prototype.exit = function (fn) { var prev = this._s; this._s = undefined; try { return fn(); } finally { this._s = prev; } };
    ALS.prototype.disable = function () { this._s = undefined; };
    ALS.bind = function (fn) { return fn; };
    ALS.snapshot = function () { return function (fn) { return fn.apply(undefined, Array.prototype.slice.call(arguments, 1)); }; };
    var AsyncResource = function AsyncResource() {};
    AsyncResource.prototype.runInAsyncScope = function (fn, self) { return fn.apply(self, Array.prototype.slice.call(arguments, 2)); };
    AsyncResource.bind = function (fn) { return fn; };
    var enoent = function (syscall, p) { var e = new Error("ENOENT: no such file or directory, " + syscall + " '" + p + "'"); e.code = "ENOENT"; e.errno = -2; e.syscall = syscall; e.path = p; return e; };
    var fsImpl = {
      existsSync: function () { return false; },
      readFileSync: function (p) { throw enoent("open", p); },
      statSync: function (p, o) { if (o && o.throwIfNoEntry === false) return undefined; throw enoent("stat", p); },
      lstatSync: function (p, o) { if (o && o.throwIfNoEntry === false) return undefined; throw enoent("lstat", p); },
      readdirSync: function (p) { throw enoent("scandir", p); },
      realpathSync: function (p) { return p; },
      mkdirSync: function () {}, writeFileSync: function () {}, rmSync: function () {}, unlinkSync: function () {}, renameSync: function () {},
      watch: function () { return { close: function () {}, on: function () { return this; }, unref: function () {} }; },
      writeSync: function (fd, buf, off, len) { off = off || 0; len = len === undefined ? buf.length - off : len; if (fd === 1 || fd === 2) { console.log(new g.TextDecoder().decode(buf.subarray(off, off + len))); return len; } throw new Error("fs.writeSync is not available on this host"); },
      constants: { O_RDONLY: 0, O_WRONLY: 1, O_RDWR: 2, O_CREAT: 64, O_EXCL: 128, F_OK: 0, R_OK: 4, W_OK: 2, X_OK: 1 },
    };
    var fsp = { readFile: function (p) { return Promise.reject(enoent("open", p)); }, stat: function (p) { return Promise.reject(enoent("stat", p)); }, readdir: function (p) { return Promise.reject(enoent("scandir", p)); }, access: function (p) { return Promise.reject(enoent("access", p)); }, mkdir: function () { return Promise.resolve(); }, writeFile: function () { return Promise.resolve(); }, rm: function () { return Promise.resolve(); } };
    fsImpl.promises = fsp;
    var mods = {
      "node:path": path, "node:os": os,
      "node:events": EventEmitter,
      "node:url": { URL: g.URL, URLSearchParams: g.URLSearchParams, fileURLToPath: function (u) { return decodeURIComponent(new g.URL(String(u)).pathname); }, pathToFileURL: function (p) { return new g.URL("file://" + encodeURI(path.resolve(p))); } },
      "node:async_hooks": { AsyncLocalStorage: ALS, AsyncResource: AsyncResource },
      "node:module": { createRequire: function () { return g.require; }, builtinModules: [] },
      "node:fs": fsImpl, "node:fs/promises": fsp,
      "node:perf_hooks": { performance: g.performance },
    };
    Object.keys(mods).forEach(function (k) { mods[k] = withFallback(k, mods[k]); mods[k.slice(5)] = mods[k]; });
    g.require = function (name) { return mods[name] || (mods[name] = missing(name)); };
  }
  g.__chatbench = {
    mode: mode,
    vm: vm,
    shimmed: shimmed,
    native: SN,
    exit: exitNow,
    send: send,
    pushEvents: push,
    bun: mode === "fd" ? null : { stdin: { stream: function () { return stream; } }, file: function () { return { stream: function () { return stream; } }; } },
  };
})();