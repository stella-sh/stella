(function (N) {
  "use strict";
  var g = globalThis;
  var AC = g.HermesAsyncContext || N.asyncContext;
  if (AC) N.asyncContext = AC;
  function invoke(t) {
    if (!AC) return t.fn.apply(undefined, t.args);
    var prev = AC.get();
    AC.set(t.ctx);
    try { return t.fn.apply(undefined, t.args); } finally { AC.set(prev); }
  }
  var heap = [], byId = new Map(), nextId = 1, seq = 0, immediates = [], armed = -2;
  function less(a, b) { return a.at < b.at || (a.at === b.at && a.seq < b.seq); }
  function push(t) { heap.push(t); var i = heap.length - 1; while (i > 0) { var p = (i - 1) >> 1; if (!less(heap[i], heap[p])) break; var x = heap[i]; heap[i] = heap[p]; heap[p] = x; i = p; } }
  function pop() { var top = heap[0], last = heap.pop(); if (heap.length) { heap[0] = last; var i = 0; for (;;) { var l = 2 * i + 1, r = l + 1, m = i; if (l < heap.length && less(heap[l], heap[m])) m = l; if (r < heap.length && less(heap[r], heap[m])) m = r; if (m === i) break; var x = heap[i]; heap[i] = heap[m]; heap[m] = x; i = m; } } return top; }
  function arm() {
    while (heap.length && heap[0].dead) pop();
    var next = heap.length ? heap[0].at : -1;
    if (next === armed) return;
    armed = next;
    N.setTimer(next < 0 ? -1 : Math.max(0, next - N.now()));
  }
  function add(fn, ms, args, repeat) {
    if (typeof fn !== "function") throw new TypeError("timer callback is not a function");
    ms = +ms; if (!(ms >= 1)) ms = repeat ? 1 : 0;
    var t = { id: nextId++, fn: fn, args: args, every: repeat ? ms : 0, at: N.now() + ms, seq: seq++, dead: false, ctx: AC ? AC.get() : undefined };
    byId.set(t.id, t); push(t); arm();
    return t.id;
  }
  function clear(id) { var t = byId.get(+id); if (t) { t.dead = true; byId.delete(t.id); arm(); } }
  function runTimers() {
    armed = -2;
    var now = N.now();
    while (heap.length && (heap[0].dead || heap[0].at <= now)) {
      var t = pop();
      if (t.dead) continue;
      if (t.every) { t.at = Math.max(now, t.at + t.every); t.seq = seq++; push(t); } else byId.delete(t.id);
      try { invoke(t); } catch (e) { report(e, "error"); }
    }
    arm();
  }
  function runImmediates() {
    var batch = immediates; immediates = [];
    for (var i = 0; i < batch.length; i++) { var t = batch[i]; if (t.dead) continue; byId.delete(t.id); try { invoke(t); } catch (e) { report(e, "error"); } }
  }
  N.setLoopSink(function (kind) { if (kind === 2) runImmediates(); else if (kind === 1) runTimers(); });
  g.setTimeout = function (fn, ms) { return add(fn, ms, Array.prototype.slice.call(arguments, 2), false); };
  g.setInterval = function (fn, ms) { return add(fn, ms, Array.prototype.slice.call(arguments, 2), true); };
  g.clearTimeout = g.clearInterval = clear;
  g.setImmediate = function (fn) { var t = { id: nextId++, fn: fn, args: Array.prototype.slice.call(arguments, 1), dead: false, ctx: AC ? AC.get() : undefined }; byId.set(t.id, t); immediates.push(t); N.requestTick(); return t.id; };
  g.clearImmediate = function (id) { var t = byId.get(+id); if (t) { t.dead = true; byId.delete(t.id); } };
  g.performance = { now: N.now, timeOrigin: N.timeOrigin, mark: function () {}, measure: function () {} };
  function stackOf(e) {
    var s = e && e.stack ? String(e.stack) : "";
    if (!s || /(^|\n)\s+at /.test(s)) return s || undefined;
    var lines = s.split("\n"), out = String(e.name || "Error") + ": " + String(e.message);
    for (var i = 0; i < lines.length; i++) {
      var l = lines[i].trim(), at = l.indexOf("@");
      if (l) out += "\n    at " + (at < 0 ? l : at === 0 ? l.slice(1) : l.slice(0, at) + " (" + l.slice(at + 1) + ")");
    }
    return out;
  }
  function fmt(v) {
    if (typeof v === "string") return v;
    if (v instanceof Error) return stackOf(v) || String(v);
    try { var s = JSON.stringify(v); return s === undefined ? String(v) : s; } catch (e) { return String(v); }
  }
  function printer(level) {
    return function () { var parts = []; for (var i = 0; i < arguments.length; i++) parts.push(fmt(arguments[i])); N.print(level, parts.join(" ")); };
  }
  g.console = { log: printer("log"), info: printer("info"), debug: printer("debug"), warn: printer("warn"), error: printer("error"), trace: printer("error") };
  function report(e, kind) {
    var isError = e !== null && typeof e === "object" && "message" in e;
    N.reportError(isError ? String(e.name || "Error") : "Error", isError ? String(e.message) : fmt(e), isError ? stackOf(e) : undefined, kind);
  }
  g.reportError = function (e) { report(e, "error"); };
  if (typeof g.queueMicrotask !== "function") {
    var settled = Promise.resolve();
    g.queueMicrotask = function (fn) { settled.then(function () { fn(); }); };
  }
  if (typeof g.queueMicrotask === "function") {
    var qm = g.queueMicrotask;
    g.queueMicrotask = function (fn) { qm(function () { try { fn(); } catch (e) { report(e, "error"); } }); };
  }
  if (typeof N.onUnhandledRejection === "function") N.onUnhandledRejection(function (p, e) { report(e, "unhandledrejection"); });
  var HI = g.HermesInternal;
  if (HI && typeof HI.enablePromiseRejectionTracker === "function") {
    HI.enablePromiseRejectionTracker({ allRejections: true, onUnhandled: function (id, e) { report(e, "unhandledrejection"); }, onHandled: function () {} });
  }
})(globalThis.__stellaNative.core);