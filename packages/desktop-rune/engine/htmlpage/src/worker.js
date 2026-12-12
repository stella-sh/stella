// Trusted bootstrap, before any page/worker script. Only strings and byte spans
// cross isolates. Neither source compilation nor message delivery uses JS eval.
globalThis.__installWorker(function (g, N, fire, getters, handlerProp) {
  "use strict";
  var graphics = g.__workerGraphics;
  delete g.__workerGraphics;
  var detachBuffer = g.__stellaNative.core.detachArrayBuffer;
  var stringify = JSON.stringify, parse = JSON.parse, define = Object.defineProperty;
  var targets = new Map(), ids = new WeakMap();
  var views = Object.create(null);
  ["Int8Array", "Uint8Array", "Uint8ClampedArray", "Int16Array", "Uint16Array", "Int32Array", "Uint32Array",
    "Float32Array", "Float64Array", "BigInt64Array", "BigUint64Array", "DataView"].forEach(function (name) {
    if (g[name]) views[name] = g[name];
  });
  function invalid() { throw new DOMException("Value cannot be cloned or transferred", "DataCloneError"); }

  // A flat object table preserves aliases, cycles and typed views on the same buffer.
  // JSON contains only the graph; pixel and buffer bytes take the native path.
  function send(target, value, options) {
    var id = target ? ids.get(target) : 0;
    if (id === undefined) return;
    var list = Array.isArray(options) ? options : options && options.transfer;
    var transfer = new Set(), pending = [], buffers = [], table = [], seen = new Map(), count = 0, chars = 0;
    if (list != null) {
      Array.from(list).forEach(function (item) {
        if (transfer.has(item) || !item || typeof item !== "object") invalid();
        transfer.add(item);
      });
    }
    function binary(bytes) {
      if (buffers.length >= 128 || bytes.byteLength > (32 << 20)) invalid();
      return buffers.push(bytes) - 1;
    }
    function encode(v) {
      if (++count > 131072) invalid();
      if (typeof v === "string" && (chars += v.length) > (4 << 20)) invalid();
      if (v === null || typeof v === "string" || typeof v === "boolean") return v;
      if (typeof v === "number") return Object.is(v, -0) ? ["-0"] : isFinite(v) ? v : [String(v)];
      if (typeof v === "undefined") return ["undefined"];
      if (typeof v === "bigint") return ["bigint", String(v)];
      if (typeof v !== "object" || v === g) invalid();
      if (seen.has(v)) return [seen.get(v)];
      var index = table.push(null) - 1, moving = transfer.has(v), record;
      seen.set(v, index);
      var image = graphics && graphics.pack(v, moving, target);
      if (image) {
        record = ["image", image.meta, image.bytes ? binary(image.bytes) : -1];
        if (moving && image.detach) pending.push(image.detach);
      } else if (v instanceof ArrayBuffer) {
        try { new Uint8Array(v); } catch (_) { invalid(); }
        record = ["buffer", binary(v)];
        if (moving) {
          if (!detachBuffer) invalid();
          pending.push(function () { detachBuffer(v); });
        }
      } else if (moving || v instanceof EventTarget) invalid();
      else if (ArrayBuffer.isView(v)) {
        var type = Object.prototype.toString.call(v).slice(8, -1);
        if (!views[type]) invalid();
        record = ["view", type, encode(v.buffer), v.byteOffset, type === "DataView" ? v.byteLength : v.length];
      } else if (v instanceof Blob) record = ["blob", v.type, binary(v._bytes || new TextEncoder().encode(v._s))];
      else if (v instanceof ImageData) record = ["pixels", encode(v.data), v.width, v.height];
      else if (v instanceof Date) record = ["date", encode(v.getTime())];
      else if (v instanceof RegExp) record = ["regexp", v.source, v.flags];
      else if (v instanceof Error) record = ["error", v.name, v.message, v.stack];
      else if (v instanceof Map) {
        record = ["map", []];
        v.forEach(function (val, key) { record[1].push([encode(key), encode(val)]); });
      } else if (v instanceof Set) {
        record = ["set", []];
        v.forEach(function (val) { record[1].push(encode(val)); });
      } else {
        if (v instanceof Promise || v instanceof WeakMap || v instanceof WeakSet) invalid();
        record = [Array.isArray(v) ? "array" : "object", [], Array.isArray(v) ? v.length : 0];
        Object.keys(v).forEach(function (key) {
          if ((chars += key.length) > (4 << 20)) invalid();
          record[1].push([key, encode(v[key])]);
        });
      }
      table[index] = record;
      return [index];
    }
    var root = encode(value);
    transfer.forEach(function (item) { if (!seen.has(item)) encode(item); });
    var json = stringify([root, table]);
    if (json.length > (4 << 20)) invalid();
    if (N.workerPost.apply(null, [id, false, json].concat(buffers))) pending.forEach(function (detach) { detach(); });
  }

  function receive(json, bytes, target) {
    var packet = parse(json), table = packet[1], seen = new Map();
    function decode(v) {
      if (!Array.isArray(v)) return v;
      var id = v[0];
      if (id === "undefined") return undefined;
      if (id === "bigint") return BigInt(v[1]);
      if (typeof id === "string") return Number(id);
      if (seen.has(id)) return seen.get(id);
      var r = table[id], x;
      switch (r[0]) {
        case "buffer": x = bytes[r[1]].buffer; break;
        case "view": x = new views[r[1]](decode(r[2]), r[3], r[4]); break;
        case "image": x = graphics.unpack(r[1], bytes[r[2]], target); break;
        case "pixels": x = new ImageData(decode(r[1]), r[2], r[3]); break;
        case "blob": x = new Blob([bytes[r[2]]], { type: r[1] }); break;
        case "date": x = new Date(decode(r[1])); break;
        case "regexp": x = new RegExp(r[1], r[2]); break;
        case "error": x = new Error(r[2]); x.name = r[1]; x.stack = r[3]; break;
        case "map":
          x = new Map(); seen.set(id, x);
          r[1].forEach(function (p) { x.set(decode(p[0]), decode(p[1])); }); break;
        case "set":
          x = new Set(); seen.set(id, x);
          r[1].forEach(function (p) { x.add(decode(p)); }); break;
        case "array": case "object":
          x = r[0] === "array" ? new Array(r[2]) : {}; seen.set(id, x);
          r[1].forEach(function (p) {
            define(x, p[0], { value: decode(p[1]), enumerable: true, writable: true, configurable: true });
          }); break;
        default: invalid();
      }
      seen.set(id, x);
      return x;
    }
    return decode(packet[0]);
  }

  function forget(worker) {
    targets.delete(ids.get(worker)); ids.delete(worker);
    if (graphics && graphics.release) graphics.release(worker);
  }
  function Worker(url, options) {
    if (!(this instanceof Worker)) throw new TypeError("Worker requires new");
    var type = options && options.type !== undefined ? String(options.type) : "classic";
    if (type !== "classic" && type !== "module") throw new TypeError("Invalid Worker type");
    EventTarget.call(this);
    var id = N.workerOpen(String(url), options && options.name != null ? String(options.name) : "", type === "module");
    ids.set(this, id); targets.set(id, this);
  }
  Worker.prototype = Object.create(EventTarget.prototype);
  Worker.prototype.constructor = Worker;
  Worker.prototype.postMessage = function (value, options) { send(this, value, options); };
  Worker.prototype.terminate = function () {
    var id = ids.get(this);
    if (id !== undefined) { N.workerTerminate(id); forget(this); }
  };
  getters(Worker.prototype, { onmessage: handlerProp("message"), onmessageerror: handlerProp("messageerror"), onerror: handlerProp("error") });

  if (N.workerOpen) g.Worker = Worker;
  else {
    // A dedicated global, never an alias of the owner. Shared shim internals can
    // still reach their own private document for detached canvas backing stores.
    var remove = ("window document frames top parent opener frameElement closed history location screen " +
      "open focus blur alert confirm prompt print stop scroll scrollTo scrollBy moveBy moveTo resizeBy resizeTo matchMedia getComputedStyle getSelection " +
      "innerWidth innerHeight outerWidth outerHeight scrollX scrollY pageXOffset pageYOffset screenX screenY screenLeft screenTop devicePixelRatio " +
      "Storage localStorage sessionStorage fetch XMLHttpRequest WebSocket EventSource SharedWorker Audio AudioContext webkitAudioContext " +
      "Node NodeFilter Document Element Text Comment CharacterData DocumentFragment Image Option Range DOMParser XMLSerializer customElements " +
      "IntersectionObserver IntersectionObserverEntry ResizeObserver MutationObserver WebKitMutationObserver requestIdleCallback cancelIdleCallback " +
      "setImmediate clearImmediate").split(" ");
    Object.getOwnPropertyNames(g).forEach(function (k) {
      if (remove.indexOf(k) >= 0 || /^(HTML|SVG).*Element$/.test(k) || k === "HTMLDocument") delete g[k];
    });
    delete navigator.clipboard; delete navigator.storage; delete navigator.sendBeacon;
    navigator.cookieEnabled = false;
    g.name = N.workerName;
    define(g, "location", { value: Object.freeze(new URL(N.workerURL)), enumerable: true });
    g.postMessage = function (value, options) { send(null, value, options); };
    g.close = function () { N.workerClose(); };
    getters(g, { onmessageerror: handlerProp("messageerror") });
    function WorkerGlobalScope() { throw new TypeError("Illegal constructor"); }
    function DedicatedWorkerGlobalScope() { throw new TypeError("Illegal constructor"); }
    WorkerGlobalScope.prototype = Object.create(EventTarget.prototype);
    DedicatedWorkerGlobalScope.prototype = Object.create(WorkerGlobalScope.prototype);
    g.WorkerGlobalScope = WorkerGlobalScope; g.DedicatedWorkerGlobalScope = DedicatedWorkerGlobalScope;
    // Hermes globals have an immutable prototype. Brand only this particular
    // global instead of changing its prototype or that of every ECMAScript object.
    function isScope(value) { return value === g; }
    define(WorkerGlobalScope, Symbol.hasInstance, { value: isScope });
    define(DedicatedWorkerGlobalScope, Symbol.hasInstance, { value: isScope });
    define(g, Symbol.toStringTag, { value: "DedicatedWorkerGlobalScope", configurable: true });
  }

  return function (id, kind, text, bytes) {
    var target = id ? targets.get(id) : g;
    if (!target) return;
    switch (kind) {
      case "message":
        var data;
        try { data = receive(text, bytes, id ? target : null); }
        catch (_) { fire(target, "messageerror", false, false, MessageEvent); return; }
        fire(target, "message", false, false, MessageEvent, { data: data }); break;
      case "error": fire(target, "error", false, true, ErrorEvent, { message: text, error: new Error(text) }); break;
      case "close": forget(target); break;
      case "present":
        if (graphics) graphics.present().forEach(function (image) { N.workerPost(0, true, stringify(image.meta), image.bytes); });
        break;
      case "apply": graphics.apply(parse(text), bytes[0], target); break;
      case "gpu": if (id && ids.get(target) === id) graphics.apply(parse(text), null, target); break;
    }
  };
});