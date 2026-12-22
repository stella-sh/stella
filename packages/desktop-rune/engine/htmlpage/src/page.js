(function (N) {
  "use strict";
  var g = globalThis;
  var nodes = new Map();
  var glBridge = null, visible = true;
  if (N.glOpen) g.__installWebGL = function (install) { glBridge = install(N, g, bitmapPixels); delete g.__installWebGL; };
  var SVG = "http://www.w3.org/2000/svg", HTML = "http://www.w3.org/1999/xhtml", MATH = "http://www.w3.org/1998/Math/MathML";
  var hasProxy = typeof Proxy === "function";
  function report(e) {
    var msg;
    try { msg = e && e.stack ? String(e.stack) : e && e.message ? (e.name || "Error") + ": " + e.message : String(e); } catch (x) { msg = "error"; }
    N.error(msg);
  }
  g.__stellaUncaught = function (e, kind) { try { N.error(kind + ": " + (e && e.stack ? e.stack : e && e.message ? (e.name || "Error") + ": " + e.message : String(e))); } catch (x) {} return true; };
  function fmt(v) { if (typeof v === "string") return v; if (v instanceof Error) return v.stack || String(v); try { var s = JSON.stringify(v); return s === undefined ? String(v) : s; } catch (e) { return String(v); } }
  function logger(level) { return function () { var p = []; for (var i = 0; i < arguments.length; i++) p.push(fmt(arguments[i])); N.log(level, p.join(" ")); }; }
  g.console = { log: logger("log"), info: logger("info"), debug: logger("debug"), warn: logger("warn"), error: logger("error"), trace: logger("trace"), table: logger("table"), group: function () {}, groupCollapsed: function () {}, groupEnd: function () {}, time: function () {}, timeEnd: function () {}, timeLog: function () {}, assert: function (c) { if (!c) logger("error")("Assertion failed"); }, count: function () {}, dir: logger("log") };
  function DOMException(message, name) { var e = new Error(message); e.name = name || "Error"; Object.setPrototypeOf(e, DOMException.prototype); return e; }
  DOMException.prototype = Object.create(Error.prototype);
  DOMException.prototype.constructor = DOMException;
  g.DOMException = DOMException;
  // ---------- Stella bridge ----------
  // The embedder and the page talk in JSON: post() sends to the embedder; receive, once the page sets it, gets each
  // message the embedder sent. Messages that came before receive was set wait (the newest 256) and go to the first
  // function assigned, in order.
  var bridgeMessage = !N.hasBridge() ? function () {} : (function () {
    var waiting = [], recv = null;
    function deliver(v) { try { recv(v); } catch (e) { report(e); } }
    function flush() { while (recv && waiting.length) deliver(waiting.shift()); }
    var bridge = {};
    Object.defineProperty(bridge, "post", { enumerable: true, value: function (data) {
      var s;
      try { s = JSON.stringify(data); } catch (e) { return; }
      if (typeof s === "string") N.bridgePost(s);
    } });
    Object.defineProperty(bridge, "receive", { enumerable: true, get: function () { return recv; }, set: function (f) { recv = typeof f === "function" ? f : null; flush(); } });
    Object.defineProperty(g, "__stellaBridge", { value: bridge, enumerable: false, writable: false, configurable: false });
    return function (json) {
      var v;
      try { v = JSON.parse(json); } catch (e) { return; }
      if (recv && !waiting.length) { deliver(v); return; }
      waiting.push(v);
      if (waiting.length > 256) waiting.shift();
      flush();
    };
  })();
  function unsupported(what) { N.fail(what); throw DOMException(what + " is not supported here", "NotSupportedError"); }

  function kebab(p) { if (p.indexOf("-") >= 0 || p.slice(0, 2) === "--") return p; if (p === "cssFloat") return "float"; var s = p.replace(/[A-Z]/g, function (c) { return "-" + c.toLowerCase(); }); if (/^(webkit|moz|ms)-/.test(s)) s = "-" + s; return s; }
  function camel(p) { return p.replace(/-([a-z])/g, function (_, c) { return c.toUpperCase(); }); }

  // ---------- events ----------
  var EVPHASE = { NONE: 0, CAPTURING_PHASE: 1, AT_TARGET: 2, BUBBLING_PHASE: 3 };
  function Event(type, init) {
    if (!(this instanceof Event)) throw new TypeError("Failed to construct 'Event'");
    init = init || {};
    this.type = String(type); this.bubbles = !!init.bubbles; this.cancelable = !!init.cancelable; this.composed = !!init.composed;
    this.defaultPrevented = false; this.target = null; this.currentTarget = null; this.eventPhase = 0; this.isTrusted = false;
    this.timeStamp = performance.now(); this._stop = false; this._stopNow = false; this._path = [];
  }
  Event.prototype.preventDefault = function () { if (this.cancelable && !this._passive) this.defaultPrevented = true; };
  Object.defineProperty(Event.prototype, "returnValue", { get: function () { return !this.defaultPrevented; }, set: function (v) { if (v === false) this.preventDefault(); } });
  Object.defineProperty(Event.prototype, "cancelBubble", { get: function () { return this._stop; }, set: function (v) { if (v) this._stop = true; } });
  Object.defineProperty(Event.prototype, "srcElement", { get: function () { return this.target; } });
  Event.prototype.stopPropagation = function () { this._stop = true; };
  Event.prototype.stopImmediatePropagation = function () { this._stop = true; this._stopNow = true; };
  Event.prototype.composedPath = function () { return this._path.slice(); };
  Event.prototype.initEvent = function (type, bubbles, cancelable) { this.type = type; this.bubbles = !!bubbles; this.cancelable = !!cancelable; };
  for (var k in EVPHASE) { Event[k] = EVPHASE[k]; Event.prototype[k] = EVPHASE[k]; }
  function sub(name, parent, fields) {
    var C = function (type, init) { parent.call(this, type, init); init = init || {}; for (var f in fields) this[f] = init[f] !== undefined ? init[f] : fields[f]; };
    C.prototype = Object.create(parent.prototype); C.prototype.constructor = C;
    Object.defineProperty(C, "name", { value: name });
    g[name] = C; return C;
  }
  g.Event = Event;
  var UIEvent = sub("UIEvent", Event, { detail: 0, view: null });
  var MOUSE = { screenX: 0, screenY: 0, clientX: 0, clientY: 0, pageX: 0, pageY: 0, offsetX: 0, offsetY: 0, movementX: 0, movementY: 0, button: 0, buttons: 0, ctrlKey: false, shiftKey: false, altKey: false, metaKey: false, relatedTarget: null };
  var MouseEvent = sub("MouseEvent", UIEvent, MOUSE);
  MouseEvent.prototype.getModifierState = function (k) { return k === "Shift" ? this.shiftKey : k === "Control" ? this.ctrlKey : k === "Alt" ? this.altKey : k === "Meta" ? this.metaKey : false; };
  Object.defineProperty(MouseEvent.prototype, "x", { get: function () { return this.clientX; } });
  Object.defineProperty(MouseEvent.prototype, "y", { get: function () { return this.clientY; } });
  Object.defineProperty(MouseEvent.prototype, "which", { get: function () { return this.button + 1; } });
  var PointerEvent = sub("PointerEvent", MouseEvent, { pointerId: 1, pointerType: "mouse", isPrimary: true, width: 1, height: 1, pressure: 0 });
  var WheelEvent = sub("WheelEvent", MouseEvent, { deltaX: 0, deltaY: 0, deltaZ: 0, deltaMode: 0 });
  var KeyboardEvent = sub("KeyboardEvent", UIEvent, { key: "", code: "", location: 0, repeat: false, ctrlKey: false, shiftKey: false, altKey: false, metaKey: false, isComposing: false });
  KeyboardEvent.prototype.getModifierState = MouseEvent.prototype.getModifierState;
  Object.defineProperty(KeyboardEvent.prototype, "keyCode", { get: function () { return keyCode(this.key); } });
  Object.defineProperty(KeyboardEvent.prototype, "which", { get: function () { return keyCode(this.key); } });
  Object.defineProperty(KeyboardEvent.prototype, "charCode", { get: function () { return this.type === "keypress" && this.key.length === 1 ? this.key.charCodeAt(0) : 0; } });
  function keyCode(k) { var m = { Enter: 13, Escape: 27, " ": 32, ArrowLeft: 37, ArrowUp: 38, ArrowRight: 39, ArrowDown: 40, Backspace: 8, Tab: 9, Delete: 46, Shift: 16, Control: 17, Alt: 18, Home: 36, End: 35, PageUp: 33, PageDown: 34 }; if (m[k]) return m[k]; if (k && k.length === 1) return k.toUpperCase().charCodeAt(0); return 0; }
  sub("InputEvent", UIEvent, { data: null, inputType: "insertText", isComposing: false });
  sub("FocusEvent", UIEvent, { relatedTarget: null });
  sub("CustomEvent", Event, { detail: null });
  g.CustomEvent.prototype.initCustomEvent = function (t, b, c, d) { this.initEvent(t, b, c); this.detail = d; };
  sub("SubmitEvent", Event, { submitter: null });
  sub("HashChangeEvent", Event, { oldURL: "", newURL: "" });
  sub("PopStateEvent", Event, { state: null });
  sub("ErrorEvent", Event, { message: "", filename: "", lineno: 0, colno: 0, error: null });
  sub("ProgressEvent", Event, { lengthComputable: false, loaded: 0, total: 0 });
  sub("TouchEvent", UIEvent, { touches: [], targetTouches: [], changedTouches: [] });
  sub("AnimationEvent", Event, { animationName: "", elapsedTime: 0 });
  sub("TransitionEvent", Event, { propertyName: "", elapsedTime: 0 });
  sub("StorageEvent", Event, { key: null, newValue: null, oldValue: null });
  sub("ClipboardEvent", Event, { clipboardData: null });
  sub("MessageEvent", Event, { data: null, origin: "", source: null });
  sub("DragEvent", MouseEvent, { dataTransfer: null });

  function EventTarget() { this._l = null; }
  function lkey(type) { return "$" + type; }
  // Pages call these detached too (`const on = addEventListener`): no receiver means the window.
  EventTarget.prototype.addEventListener = function (type, fn, opts) {
    if (this == null) return g.addEventListener(type, fn, opts);
    if (!fn) return;
    var capture = typeof opts === "boolean" ? opts : !!(opts && opts.capture);
    var l = this._l || (this._l = {});
    var list = l[lkey(type)] || (l[lkey(type)] = []);
    for (var i = 0; i < list.length; i++) if (list[i].fn === fn && list[i].capture === capture) return;
    var rec = { fn: fn, capture: capture, once: !!(opts && opts.once), passive: !!(opts && opts.passive), dead: false };
    list.push(rec);
    N.listen(type, true);
    var self = this;
    if (opts && opts.signal) { if (opts.signal.aborted) { rec.dead = true; list.pop(); N.listen(type, false); } else opts.signal.addEventListener("abort", function () { self.removeEventListener(type, fn, opts); }); }
  };
  EventTarget.prototype.removeEventListener = function (type, fn, opts) {
    if (this == null) return g.removeEventListener(type, fn, opts);
    var capture = typeof opts === "boolean" ? opts : !!(opts && opts.capture);
    var list = this._l && this._l[lkey(type)];
    if (!list) return;
    for (var i = 0; i < list.length; i++) if (list[i].fn === fn && list[i].capture === capture) { list[i].dead = true; list.splice(i, 1); N.listen(type, false); return; }
  };
  EventTarget.prototype.dispatchEvent = function (ev) { if (this == null) return g.dispatchEvent(ev); ev.isTrusted = false; dispatch(this, ev); return !ev.defaultPrevented; };
  g.EventTarget = EventTarget;

  function inlineHandler(t, type) {
    var h = t._h && t._h[type];
    if (h !== undefined) return h;
    if (t instanceof Element) {
      var code = N.attr(t._id, "on" + type);
      if (code != null) return compileHandler(t, type, code);
    } else if (t === g && (type === "load" || type === "resize" || type === "scroll" || type === "hashchange" || type === "beforeunload" || type === "message")) {
      var b = document.body;
      if (b) { var c2 = N.attr(b._id, "on" + type); if (c2 != null) return compileHandler(b, type, c2); }
    }
    return null;
  }
  var compiled = new Map();
  function compileHandler(el, type, code) {
    var key = code;
    var f = compiled.get(key);
    if (!f) {
      try { f = new Function("event", code); } catch (e) { report(e); f = function () {}; }
      compiled.set(key, f);
    }
    return f;
  }
  function invoke(t, ev, rec) {
    if (rec.once) t.removeEventListener(ev.type, rec.fn, { capture: rec.capture });
    ev._passive = rec.passive;
    try {
      if (typeof rec.fn === "function") rec.fn.call(t, ev); else if (rec.fn && typeof rec.fn.handleEvent === "function") rec.fn.handleEvent(ev);
    } catch (e) { report(e); }
    ev._passive = false;
  }
  function fire(t, ev, capture) {
    ev.currentTarget = t;
    if (!capture) {
      var h = inlineHandler(t, ev.type);
      if (typeof h === "function") {
        try { var r = h.call(t, ev); if (r === false) ev.preventDefault(); } catch (e) { report(e); }
      }
    }
    var list = t._l && t._l[lkey(ev.type)];
    if (!list || !list.length) return;
    list = list.slice();
    for (var i = 0; i < list.length; i++) {
      var rec = list[i];
      if (rec.dead) continue;
      if (ev.eventPhase === 2 ? false : rec.capture !== capture) continue;
      invoke(t, ev, rec);
      if (ev._stopNow) return;
    }
  }
  function pathOf(t) {
    var p = [t];
    if (t instanceof Node) {
      var id = t._id, top = t;
      for (;;) { var pid = N.parent(id); if (pid < 0) break; id = pid; top = wrap(pid); p.push(top); }
      if (top === document) p.push(g);
    }
    return p;
  }
  function run(ev, path) {
    ev._path = path; ev.target = path[0];
    for (var i = path.length - 1; i > 0 && !ev._stop; i--) { ev.eventPhase = 1; fire(path[i], ev, true); }
    if (!ev._stop) { ev.eventPhase = 2; fire(path[0], ev, false); }
    if (ev.bubbles) for (var j = 1; j < path.length && !ev._stop; j++) { ev.eventPhase = 3; fire(path[j], ev, false); }
    ev.eventPhase = 0; ev.currentTarget = null;
    return !ev.defaultPrevented;
  }
  function dispatch(t, ev) { return run(ev, pathOf(t)); }
  function fireSimple(t, type, bubbles, cancelable, C, init) {
    var ev = new (C || Event)(type, Object.assign({ bubbles: !!bubbles, cancelable: !!cancelable }, init || {}));
    ev.isTrusted = true;
    return dispatch(t, ev);
  }

  // ---------- nodes ----------
  function wrap(id) {
    if (id == null || id < 0) return null;
    var w = nodes.get(id);
    if (w) return w;
    var k = N.kind(id);
    if (k === 0) return null;
    if (k === 9) w = Object.create(Document.prototype);
    else if (k === 3) w = Object.create(Text.prototype);
    else if (k === 8) w = Object.create(Comment.prototype);
    else if (k === 11) w = Object.create(DocumentFragment.prototype);
    else { var tag = N.tag(id); w = Object.create(protoFor(tag)); w._tag = tag; }
    w._id = id; w._l = null;
    nodes.set(id, w);
    return w;
  }
  function forget(gone) { if (gone) for (var i = 0; i < gone.length; i++) nodes.delete(gone[i]); }
  function wrapAll(ids) { var out = []; for (var i = 0; i < ids.length; i++) { var w = wrap(ids[i]); if (w) out.push(w); } return out; }
  function nodeList(arr) { arr.item = function (i) { return arr[i] || null; }; return arr; }
  function collection(arr) { nodeList(arr); arr.namedItem = function (n) { for (var i = 0; i < arr.length; i++) if (arr[i].id === n || arr[i].getAttribute("name") === n) return arr[i]; return null; }; return arr; }
  function toNode(x) { return x instanceof Node ? x : document.createTextNode(String(x)); }
  function toFrag(args) {
    if (args.length === 1) return toNode(args[0]);
    var f = document.createDocumentFragment();
    for (var i = 0; i < args.length; i++) f.appendChild(toNode(args[i]));
    return f;
  }

  function Node() { throw new TypeError("Illegal constructor"); }
  Node.prototype = Object.create(EventTarget.prototype);
  Node.prototype.constructor = Node;
  var NT = { ELEMENT_NODE: 1, ATTRIBUTE_NODE: 2, TEXT_NODE: 3, CDATA_SECTION_NODE: 4, PROCESSING_INSTRUCTION_NODE: 7, COMMENT_NODE: 8, DOCUMENT_NODE: 9, DOCUMENT_TYPE_NODE: 10, DOCUMENT_FRAGMENT_NODE: 11, DOCUMENT_POSITION_DISCONNECTED: 1, DOCUMENT_POSITION_PRECEDING: 2, DOCUMENT_POSITION_FOLLOWING: 4, DOCUMENT_POSITION_CONTAINS: 8, DOCUMENT_POSITION_CONTAINED_BY: 16 };
  for (var nk in NT) { Node[nk] = NT[nk]; Node.prototype[nk] = NT[nk]; }
  function getters(proto, defs) { for (var name in defs) { var d = defs[name]; Object.defineProperty(proto, name, typeof d === "function" ? { get: d, configurable: true } : { get: d[0], set: d[1], configurable: true }); } }

  var observers = [];
  function mutated(type, target, extra) {
    if (!observers.length) return;
    for (var i = 0; i < observers.length; i++) observers[i]._note(type, target, extra);
  }
  function inserted(parent, child) {
    if (parent.isConnected && child instanceof Element) {
      if (child._tag === "script") N.runScript(child._id);
    }
  }
  function insert(parent, child, ref) {
    if (!(child instanceof Node)) throw new TypeError("parameter 1 is not of type 'Node'");
    var frag = child instanceof DocumentFragment;
    var kids = frag || observers.length ? null : null;
    var added = frag ? child.childNodes : [child];
    var oldParent = !frag ? child.parentNode : null;
    if (oldParent && observers.length) mutated("childList", oldParent, { removedNodes: [child] });
    N.insert(parent._id, child._id, ref ? ref._id : -1);
    if (observers.length) mutated("childList", parent, { addedNodes: added, nextSibling: ref || null });
    for (var i = 0; i < added.length; i++) inserted(parent, added[i]);
    return child;
  }
  Node.prototype.appendChild = function (c) { return insert(this, c, null); };
  Node.prototype.insertBefore = function (c, ref) { if (ref && ref.parentNode !== this) throw DOMException("The node before which the new node is to be inserted is not a child of this node.", "NotFoundError"); return insert(this, c, ref || null); };
  Node.prototype.removeChild = function (c) {
    if (!c || c.parentNode !== this) throw DOMException("The node to be removed is not a child of this node.", "NotFoundError");
    N.remove(c._id); mutated("childList", this, { removedNodes: [c] }); return c;
  };
  Node.prototype.replaceChild = function (n, old) { this.insertBefore(n, old); return this.removeChild(old); };
  Node.prototype.cloneNode = function (deep) { return wrap(N.clone(this._id, !!deep)); };
  Node.prototype.hasChildNodes = function () { return N.children(this._id).length > 0; };
  Node.prototype.contains = function (o) { if (!o) return false; var id = o._id; while (id >= 0) { if (id === this._id) return true; id = N.parent(id); } return false; };
  Node.prototype.getRootNode = function () { var id = this._id, p; while ((p = N.parent(id)) >= 0) id = p; return wrap(id); };
  Node.prototype.isSameNode = function (o) { return o === this; };
  Node.prototype.isEqualNode = function (o) { return !!o && o.nodeType === this.nodeType && (this.nodeType === 1 ? this.outerHTML === o.outerHTML : this.textContent === o.textContent); };
  Node.prototype.normalize = function () {};
  Node.prototype.compareDocumentPosition = function (o) {
    if (o === this) return 0;
    if (this.contains(o)) return 20;
    if (o.contains(this)) return 10;
    var a = pathOf(this).reverse(), b = pathOf(o).reverse();
    if (a[0] !== b[0]) return 1 | 32;
    var i = 0; while (a[i] === b[i]) i++;
    var kids = N.children(a[i - 1]._id), ia = -1, ib = -1;
    for (var j = 0; j < kids.length; j++) { if (kids[j] === a[i]._id) ia = j; if (kids[j] === b[i]._id) ib = j; }
    return ia < ib ? 4 : 2;
  };
  getters(Node.prototype, {
    nodeType: function () { return 1; },
    parentNode: function () { return wrap(N.parent(this._id)); },
    parentElement: function () { var p = wrap(N.parent(this._id)); return p instanceof Element ? p : null; },
    childNodes: function () { return nodeList(wrapAll(N.children(this._id))); },
    firstChild: function () { var c = N.children(this._id); return c.length ? wrap(c[0]) : null; },
    lastChild: function () { var c = N.children(this._id); return c.length ? wrap(c[c.length - 1]) : null; },
    nextSibling: function () { return wrap(N.sibling(this._id, 1)); },
    previousSibling: function () { return wrap(N.sibling(this._id, -1)); },
    ownerDocument: function () { return this === document ? null : document; },
    isConnected: function () { return N.connected(this._id); },
    nodeValue: [function () { return null; }, function () {}],
    textContent: [function () { return N.text(this._id); }, function (v) { forget(N.setText(this._id, v == null ? "" : String(v))); mutated("childList", this, {}); }],
    baseURI: function () { return N.href(); }
  });

  function CharacterData() { throw new TypeError("Illegal constructor"); }
  CharacterData.prototype = Object.create(Node.prototype);
  getters(CharacterData.prototype, {
    data: [function () { return N.text(this._id); }, function (v) { N.setText(this._id, String(v)); mutated("characterData", this, {}); }],
    nodeValue: [function () { return N.text(this._id); }, function (v) { this.data = v; }],
    length: function () { return N.text(this._id).length; },
    nextElementSibling: function () { return nextEl(this, 1); },
    previousElementSibling: function () { return nextEl(this, -1); }
  });
  CharacterData.prototype.remove = function () { var p = this.parentNode; if (p) p.removeChild(this); };
  CharacterData.prototype.appendData = function (s) { this.data = this.data + s; };
  function Text(s) { return document.createTextNode(s === undefined ? "" : s); }
  Text.prototype = Object.create(CharacterData.prototype);
  Text.prototype.constructor = Text;
  getters(Text.prototype, { nodeType: function () { return 3; }, nodeName: function () { return "#text"; }, wholeText: function () { return this.data; } });
  Text.prototype.splitText = function (o) { var d = this.data; this.data = d.slice(0, o); var t = document.createTextNode(d.slice(o)); if (this.parentNode) this.parentNode.insertBefore(t, this.nextSibling); return t; };
  function Comment(s) { return document.createComment(s === undefined ? "" : s); }
  Comment.prototype = Object.create(CharacterData.prototype);
  Comment.prototype.constructor = Comment;
  getters(Comment.prototype, { nodeType: function () { return 8; }, nodeName: function () { return "#comment"; } });

  function nextEl(n, step) { var id = n._id; for (;;) { id = N.sibling(id, step); if (id < 0) return null; if (N.kind(id) === 1) return wrap(id); } }
  function elementKids(n) { var ids = N.children(n._id), out = []; for (var i = 0; i < ids.length; i++) if (N.kind(ids[i]) === 1) out.push(wrap(ids[i])); return out; }
  function cssEscape(s) { return String(s).replace(/([^\w-])/g, "\\$1").replace(/^(\d)/, "\\3$1 "); }
  var parentMixin = {
    querySelector: function (s) { return wrap(N.qs(this._id, String(s))); },
    querySelectorAll: function (s) { return nodeList(wrapAll(N.qsa(this._id, String(s)))); },
    getElementsByTagName: function (t) { return collection(wrapAll(N.qsa(this._id, t === "*" ? "*" : cssEscape(t)))); },
    getElementsByClassName: function (c) { var cls = String(c).trim().split(/\s+/).filter(Boolean); if (!cls.length) return collection([]); return collection(wrapAll(N.qsa(this._id, cls.map(function (x) { return "." + cssEscape(x); }).join("")))); },
    append: function () { for (var i = 0; i < arguments.length; i++) this.appendChild(toNode(arguments[i])); },
    prepend: function () { var f = toFrag(arguments); this.insertBefore(f, this.firstChild); },
    replaceChildren: function () { forget(N.setText(this._id, "")); this.append.apply(this, arguments); },
    getElementById: function (id) { var el = wrap(N.byId(String(id))); return el && this.contains(el) ? el : null; }
  };
  var parentGetters = {
    children: function () { return collection(elementKids(this)); },
    childElementCount: function () { return elementKids(this).length; },
    firstElementChild: function () { return elementKids(this)[0] || null; },
    lastElementChild: function () { var k = elementKids(this); return k[k.length - 1] || null; }
  };

  function DocumentFragment() { return document.createDocumentFragment(); }
  DocumentFragment.prototype = Object.create(Node.prototype);
  DocumentFragment.prototype.constructor = DocumentFragment;
  Object.assign(DocumentFragment.prototype, parentMixin);
  getters(DocumentFragment.prototype, parentGetters);
  getters(DocumentFragment.prototype, { nodeType: function () { return 11; }, nodeName: function () { return "#document-fragment"; }, innerHTML: [function () { return N.html(this._id, false); }, function (v) { forget(N.setHtml(this._id, String(v))); }] });

  // ---------- elements ----------
  function Element() { throw new TypeError("Illegal constructor"); }
  Element.prototype = Object.create(Node.prototype);
  Element.prototype.constructor = Element;
  Object.assign(Element.prototype, parentMixin);
  getters(Element.prototype, parentGetters);
  function isHtml(el) { return el._tag.indexOf(":") < 0; }
  function aname(el, n) { n = String(n); return isHtml(el) ? n.toLowerCase() : n; }
  function setAttr(el, n, v) {
    n = aname(el, n); v = String(v);
    var old = observers.length ? N.attr(el._id, n) : null;
    N.setAttr(el._id, n, v);
    if (el._tag === "canvas" && (n === "width" || n === "height")) resetCanvas(el);
    if (el._tag === "img" && n === "src") loadImage(el);
    if (n.slice(0, 2) === "on" && el._h) delete el._h[n.slice(2)];
    if (n.slice(0, 2) === "on") N.listen(n.slice(2), true);
    mutated("attributes", el, { attributeName: n, oldValue: old });
  }
  function removeAttr(el, n) {
    n = aname(el, n);
    var old = observers.length ? N.attr(el._id, n) : null;
    N.removeAttr(el._id, n);
    if (el._tag === "canvas" && (n === "width" || n === "height")) resetCanvas(el);
    if (el._tag === "img" && n === "src") { settleImage(el, "error"); el._img = null; }
    mutated("attributes", el, { attributeName: n, oldValue: old });
  }
  Object.assign(Element.prototype, {
    getAttribute: function (n) { return N.attr(this._id, aname(this, n)); },
    getAttributeNS: function (ns, n) { return N.attr(this._id, n); },
    setAttribute: function (n, v) { setAttr(this, n, v); },
    setAttributeNS: function (ns, n, v) { setAttr(this, n, v); },
    removeAttribute: function (n) { removeAttr(this, n); },
    removeAttributeNS: function (ns, n) { removeAttr(this, n); },
    hasAttribute: function (n) { return N.attr(this._id, aname(this, n)) != null; },
    hasAttributes: function () { return N.attrs(this._id).length > 0; },
    toggleAttribute: function (n, force) { var has = this.hasAttribute(n); var on = force === undefined ? !has : !!force; if (on && !has) setAttr(this, n, ""); else if (!on && has) removeAttr(this, n); return on; },
    getAttributeNames: function () { var a = N.attrs(this._id), out = []; for (var i = 0; i < a.length; i += 2) out.push(a[i]); return out; },
    matches: function (s) { return N.matches(this._id, String(s)); },
    closest: function (s) { return wrap(N.closest(this._id, String(s))); },
    remove: function () { var p = this.parentNode; if (p) p.removeChild(this); },
    before: function () { var p = this.parentNode; if (p) p.insertBefore(toFrag(arguments), this); },
    after: function () { var p = this.parentNode; if (p) p.insertBefore(toFrag(arguments), this.nextSibling); },
    replaceWith: function () { var p = this.parentNode; if (p) { p.insertBefore(toFrag(arguments), this); p.removeChild(this); } },
    insertAdjacentHTML: function (pos, html) { var added = N.adjacent(this._id, String(pos), String(html)); if (observers.length) mutated("childList", pos === "afterbegin" || pos === "beforeend" ? this : this.parentNode, { addedNodes: wrapAll(added) }); },
    insertAdjacentElement: function (pos, el) {
      pos = String(pos).toLowerCase();
      if (pos === "beforebegin") { if (this.parentNode) this.parentNode.insertBefore(el, this); }
      else if (pos === "afterbegin") this.insertBefore(el, this.firstChild);
      else if (pos === "beforeend") this.appendChild(el);
      else if (this.parentNode) this.parentNode.insertBefore(el, this.nextSibling);
      return el;
    },
    insertAdjacentText: function (pos, t) { this.insertAdjacentElement(pos, document.createTextNode(t)); },
    getBoundingClientRect: function () { var r = N.rect(this._id); return new DOMRect(r[0], r[1], r[2], r[3]); },
    getClientRects: function () { var r = N.clientRects(this._id), out = []; for (var i = 0; i < r.length; i += 4) out.push(new DOMRect(r[i], r[i + 1], r[i + 2], r[i + 3])); return out; },
    scrollTo: function (x, y) { scrollCall(this._id, x, y, false); },
    scroll: function (x, y) { scrollCall(this._id, x, y, false); },
    scrollBy: function (x, y) { scrollCall(this._id, x, y, true); },
    scrollIntoView: function (o) { var block = "start", inline = "nearest", smooth = false; if (o === false) block = "end"; else if (o && typeof o === "object") { block = o.block || "start"; inline = o.inline || "nearest"; smooth = o.behavior === "smooth"; } N.scrollIntoView(this._id, block, inline, smooth); },
    scrollIntoViewIfNeeded: function () { N.scrollIntoView(this._id, "nearest", "nearest", false); },
    focus: function () { N.focus(this._id, true); },
    blur: function () { N.focus(this._id, false); },
    click: function () { activate(this); },
    setPointerCapture: function () {}, releasePointerCapture: function () {}, hasPointerCapture: function () { return false; },
    animate: function (frames, opts) { return animateStub(this, frames, opts); },
    getAnimations: function () { return []; },
    attachShadow: function () { unsupported("shadow DOM"); },
    requestFullscreen: function () { return Promise.reject(DOMException("fullscreen is not available", "NotAllowedError")); },
    checkVisibility: function () { var r = N.rect(this._id); return r[2] > 0 || r[3] > 0; },
    computedStyleMap: function () { unsupported("computedStyleMap"); }
  });
  function scrollCall(id, x, y, by) {
    var smooth = false;
    if (x && typeof x === "object") { smooth = x.behavior === "smooth"; y = x.top; x = x.left; }
    N.scroll(id, x == null ? NaN : +x, y == null ? NaN : +y, by, smooth);
  }
  function dataKey(k) { return "data-" + k.replace(/[A-Z]/g, function (c) { return "-" + c.toLowerCase(); }); }
  function makeDataset(el) {
    if (!hasProxy) return {};
    return new Proxy({}, {
      get: function (_, k) { return typeof k === "string" ? (N.attr(el._id, dataKey(k)) ?? undefined) : undefined; },
      set: function (_, k, v) { setAttr(el, dataKey(k), v); return true; },
      has: function (_, k) { return N.attr(el._id, dataKey(k)) != null; },
      deleteProperty: function (_, k) { removeAttr(el, dataKey(k)); return true; },
      ownKeys: function () { var a = N.attrs(el._id), out = []; for (var i = 0; i < a.length; i += 2) if (a[i].slice(0, 5) === "data-") out.push(camel(a[i].slice(5))); return out; },
      getOwnPropertyDescriptor: function (_, k) { var v = N.attr(el._id, dataKey(k)); return v == null ? undefined : { value: v, enumerable: true, configurable: true, writable: true }; }
    });
  }
  function DOMTokenList(el, attr) { this._el = el; this._a = attr; }
  function tokens(t) { var v = N.attr(t._el._id, t._a); return v ? v.trim().split(/\s+/).filter(Boolean) : []; }
  function setTokens(t, list) { setAttr(t._el, t._a, list.join(" ")); }
  DOMTokenList.prototype = {
    add: function () { var l = tokens(this), ch = false; for (var i = 0; i < arguments.length; i++) { var c = String(arguments[i]); if (l.indexOf(c) < 0) { l.push(c); ch = true; } } if (ch) setTokens(this, l); },
    remove: function () { var l = tokens(this), n = l.length; for (var i = 0; i < arguments.length; i++) { var c = String(arguments[i]); l = l.filter(function (x) { return x !== c; }); } if (l.length !== n) setTokens(this, l); },
    toggle: function (c, force) { c = String(c); var has = this.contains(c); var on = force === undefined ? !has : !!force; if (on && !has) this.add(c); else if (!on && has) this.remove(c); return on; },
    contains: function (c) { return tokens(this).indexOf(String(c)) >= 0; },
    replace: function (a, b) { var l = tokens(this), i = l.indexOf(a); if (i < 0) return false; l[i] = b; setTokens(this, l); return true; },
    item: function (i) { return tokens(this)[i] || null; },
    forEach: function (f, t) { tokens(this).forEach(f, t); },
    entries: function () { return tokens(this).entries(); },
    keys: function () { return tokens(this).keys(); },
    values: function () { return tokens(this).values(); },
    supports: function () { return true; },
    toString: function () { return tokens(this).join(" "); }
  };
  if (typeof Symbol === "function") DOMTokenList.prototype[Symbol.iterator] = function () { return tokens(this)[Symbol.iterator](); };
  getters(DOMTokenList.prototype, { length: function () { return tokens(this).length; }, value: [function () { return N.attr(this._el._id, this._a) || ""; }, function (v) { setAttr(this._el, this._a, v); }] });
  g.DOMTokenList = DOMTokenList;

  function CSSStyleDeclaration(el) { this._el = el; }
  CSSStyleDeclaration.prototype = {
    getPropertyValue: function (p) { return N.styleGet(this._el._id, String(p)); },
    setProperty: function (p, v, prio) { N.styleSet(this._el._id, kebab(String(p)), v == null ? "" : String(v), prio === "important"); mutated("attributes", this._el, { attributeName: "style" }); },
    removeProperty: function (p) { return N.styleRemove(this._el._id, kebab(String(p))); },
    getPropertyPriority: function () { return ""; },
    item: function (i) { return this._names()[i] || ""; },
    _names: function () { var css = N.styleGet(this._el._id, ""); return css.split(";").map(function (s) { return s.split(":")[0].trim(); }).filter(Boolean); }
  };
  getters(CSSStyleDeclaration.prototype, {
    cssText: [function () { return N.styleGet(this._el._id, ""); }, function (v) { if (v) setAttr(this._el, "style", v); else removeAttr(this._el, "style"); }],
    length: function () { return this._names().length; }
  });
  g.CSSStyleDeclaration = CSSStyleDeclaration;
  var STYLE_OWN = { getPropertyValue: 1, setProperty: 1, removeProperty: 1, getPropertyPriority: 1, item: 1, _names: 1, _el: 1, cssText: 1, length: 1, constructor: 1, toString: 1 };
  function makeStyle(el) {
    var decl = new CSSStyleDeclaration(el);
    if (!hasProxy) return decl;
    return new Proxy(decl, {
      get: function (t, k) { if (typeof k !== "string" || STYLE_OWN[k]) { var v = t[k]; return typeof v === "function" ? v.bind(t) : v; } if (/^\d+$/.test(k)) return t.item(+k); return N.styleGet(el._id, kebab(k)); },
      set: function (t, k, v) { if (typeof k !== "string") return true; if (k === "cssText") { t.cssText = v; return true; } N.styleSet(el._id, kebab(k), v == null ? "" : String(v), false); if (observers.length) mutated("attributes", el, { attributeName: "style" }); return true; },
      has: function (t, k) { return true; }
    });
  }
  function computedStyle(el, pseudo) {
    var get = function (p) { return el instanceof Element && !pseudo ? N.computed(el._id, p) : ""; };
    var o = { getPropertyValue: function (p) { return get(String(p)); }, getPropertyPriority: function () { return ""; }, item: function () { return ""; }, length: 0 };
    if (!hasProxy) return o;
    return new Proxy(o, { get: function (t, k) { if (typeof k !== "string") return undefined; if (k in t) return t[k]; return get(kebab(k)); } });
  }

  function reflect(proto, names, opts) {
    names.forEach(function (n) {
      var attr = (opts && opts.attr && opts.attr[n]) || n.toLowerCase();
      var kind = opts && opts.kind;
      Object.defineProperty(proto, n, {
        configurable: true,
        get: function () { var v = N.attr(this._id, attr); if (kind === "bool") return v != null; if (kind === "num") { var x = parseInt(v, 10); return isNaN(x) ? (opts.def || 0) : x; } if (kind === "url") return v == null ? "" : N.resolveUrl(v); return v == null ? "" : v; },
        set: function (v) { if (kind === "bool") { if (v) setAttr(this, attr, ""); else removeAttr(this, attr); } else setAttr(this, attr, v); }
      });
    });
  }
  getters(Element.prototype, {
    nodeType: function () { return 1; },
    nodeName: function () { return this.tagName; },
    tagName: function () { var t = this._tag; return t.indexOf(":") < 0 ? t.toUpperCase() : t.slice(t.indexOf(":") + 1); },
    localName: function () { var t = this._tag; return t.indexOf(":") < 0 ? t : t.slice(t.indexOf(":") + 1); },
    namespaceURI: function () { var t = this._tag; return t.slice(0, 4) === "svg:" ? SVG : t.slice(0, 5) === "math:" ? MATH : HTML; },
    prefix: function () { return null; },
    id: [function () { return N.attr(this._id, "id") || ""; }, function (v) { setAttr(this, "id", v); }],
    className: [function () { var v = N.attr(this._id, "class") || ""; return isHtml(this) ? v : { baseVal: v, animVal: v }; }, function (v) { setAttr(this, "class", v); }],
    classList: function () { return this._cl || (this._cl = new DOMTokenList(this, "class")); },
    relList: function () { return new DOMTokenList(this, "rel"); },
    dataset: function () { return this._ds || (this._ds = makeDataset(this)); },
    style: [function () { return this._st || (this._st = makeStyle(this)); }, function (v) { setAttr(this, "style", v); }],
    attributes: function () { var a = N.attrs(this._id), out = []; for (var i = 0; i < a.length; i += 2) out.push({ name: a[i], localName: a[i], value: a[i + 1], nodeName: a[i], nodeValue: a[i + 1], specified: true }); out.getNamedItem = function (n) { for (var j = 0; j < out.length; j++) if (out[j].name === n) return out[j]; return null; }; out.item = function (i) { return out[i] || null; }; return out; },
    innerHTML: [function () { return N.html(this._id, false); }, function (v) { forget(N.setHtml(this._id, v == null ? "" : String(v))); mutated("childList", this, {}); }],
    outerHTML: [function () { return N.html(this._id, true); }, function (v) { var p = this.parentNode; if (!p) return; var t = document.createElement(p instanceof Element ? p.localName : "div"); t.innerHTML = v; var f = document.createDocumentFragment(); while (t.firstChild) f.appendChild(t.firstChild); p.replaceChild(f, this); }],
    innerText: [function () { return N.text(this._id); }, function (v) { this.textContent = v; }],
    outerText: function () { return N.text(this._id); },
    nextElementSibling: function () { return nextEl(this, 1); },
    previousElementSibling: function () { return nextEl(this, -1); },
    clientWidth: function () { return Math.round(N.box(this._id)[0]); },
    clientHeight: function () { return Math.round(N.box(this._id)[1]); },
    scrollWidth: function () { return Math.round(N.box(this._id)[2]); },
    scrollHeight: function () { return Math.round(N.box(this._id)[3]); },
    clientLeft: function () { return N.box(this._id)[6]; },
    clientTop: function () { return N.box(this._id)[7]; },
    scrollLeft: [function () { return N.box(this._id)[4]; }, function (v) { N.scroll(this._id, +v, NaN, false, false); }],
    scrollTop: [function () { return N.box(this._id)[5]; }, function (v) { N.scroll(this._id, NaN, +v, false, false); }],
    slot: function () { return ""; },
    shadowRoot: function () { return null; },
    assignedSlot: function () { return null; },
    part: function () { return new DOMTokenList(this, "part"); }
  });

  function HTMLElement() { throw new TypeError("Illegal constructor"); }
  HTMLElement.prototype = Object.create(Element.prototype);
  HTMLElement.prototype.constructor = HTMLElement;
  reflect(HTMLElement.prototype, ["title", "lang", "dir", "accessKey", "slot"]);
  reflect(HTMLElement.prototype, ["hidden", "inert", "draggable"], { kind: "bool" });
  getters(HTMLElement.prototype, {
    offsetWidth: function () { return Math.round(N.offset(this._id)[2]); },
    offsetHeight: function () { return Math.round(N.offset(this._id)[3]); },
    offsetLeft: function () { return Math.round(N.offset(this._id)[0]); },
    offsetTop: function () { return Math.round(N.offset(this._id)[1]); },
    offsetParent: function () { return wrap(N.offset(this._id)[4]); },
    tabIndex: [function () { var v = N.attr(this._id, "tabindex"); if (v != null) return parseInt(v, 10) || 0; return /^(a|button|input|select|textarea)$/.test(this._tag) ? 0 : -1; }, function (v) { setAttr(this, "tabindex", v); }],
    contentEditable: [function () { return N.attr(this._id, "contenteditable") || "inherit"; }, function (v) { setAttr(this, "contenteditable", v); }],
    isContentEditable: function () { return false; },
    onclick: handlerProp("click")
  });
  function handlerProp(type) { return [function () { return (this._h && this._h[type]) || null; }, function (f) { (this._h || (this._h = {}))[type] = typeof f === "function" ? f : null; if (f) N.listen(type, true); }]; }
  var HANDLERS = ["click", "dblclick", "mousedown", "mouseup", "mousemove", "mouseover", "mouseout", "mouseenter", "mouseleave", "pointerdown", "pointerup", "pointermove", "pointerenter", "pointerleave", "pointerover", "pointerout", "keydown", "keyup", "keypress", "input", "change", "submit", "reset", "focus", "blur", "focusin", "focusout", "load", "error", "scroll", "wheel", "contextmenu", "touchstart", "touchend", "touchmove", "animationend", "transitionend", "toggle", "select", "invalid", "dragstart", "drop", "dragover"];
  function defineHandlers(proto) { var d = {}; HANDLERS.forEach(function (t) { d["on" + t] = handlerProp(t); }); getters(proto, d); }
  defineHandlers(HTMLElement.prototype);

  function SVGElement() { throw new TypeError("Illegal constructor"); }
  SVGElement.prototype = Object.create(Element.prototype);
  SVGElement.prototype.constructor = SVGElement;
  defineHandlers(SVGElement.prototype);
  getters(SVGElement.prototype, { ownerSVGElement: function () { return this.closest("svg"); } });
  SVGElement.prototype.getBBox = function () { var r = N.rect(this._id); return new DOMRect(0, 0, r[2], r[3]); };
  SVGElement.prototype.getTotalLength = function () { return 0; };
  SVGElement.prototype.getComputedTextLength = function () { return N.rect(this._id)[2]; };
  g.SVGElement = SVGElement;
  ["SVGSVGElement", "SVGGraphicsElement", "SVGPathElement", "SVGGElement", "SVGTextElement", "SVGRectElement", "SVGCircleElement"].forEach(function (n) { var C = function () { throw new TypeError("Illegal constructor"); }; C.prototype = Object.create(SVGElement.prototype); C.prototype.constructor = C; g[n] = C; });

  var classes = {};
  function htmlClass(name, tags, setup) {
    var C = function () { throw new TypeError("Illegal constructor"); };
    C.prototype = Object.create(HTMLElement.prototype);
    C.prototype.constructor = C;
    Object.defineProperty(C, "name", { value: name });
    g[name] = C;
    tags.forEach(function (t) { classes[t] = C; });
    if (setup) setup(C.prototype);
    return C;
  }
  g.Node = Node; g.Element = Element; g.HTMLElement = HTMLElement; g.Text = Text; g.Comment = Comment; g.CharacterData = CharacterData; g.DocumentFragment = DocumentFragment;
  function protoFor(tag) {
    if (tag.slice(0, 4) === "svg:") return (tag === "svg:svg" ? g.SVGSVGElement : tag === "svg:path" ? g.SVGPathElement : tag === "svg:g" ? g.SVGGElement : tag === "svg:text" ? g.SVGTextElement : SVGElement).prototype;
    if (tag.slice(0, 5) === "math:") return Element.prototype;
    return (classes[tag] || (tag.indexOf("-") > 0 && customElements._get(tag)) || HTMLElement).prototype;
  }
  htmlClass("HTMLDivElement", ["div"]);
  htmlClass("HTMLSpanElement", ["span"]);
  htmlClass("HTMLParagraphElement", ["p"]);
  htmlClass("HTMLHeadingElement", ["h1", "h2", "h3", "h4", "h5", "h6"]);
  htmlClass("HTMLUListElement", ["ul"]);
  htmlClass("HTMLOListElement", ["ol"]);
  htmlClass("HTMLLIElement", ["li"]);
  htmlClass("HTMLPreElement", ["pre"]);
  htmlClass("HTMLBRElement", ["br"]);
  htmlClass("HTMLHRElement", ["hr"]);
  htmlClass("HTMLBodyElement", ["body"]);
  htmlClass("HTMLHeadElement", ["head"]);
  htmlClass("HTMLHtmlElement", ["html"]);
  htmlClass("HTMLStyleElement", ["style"]);
  htmlClass("HTMLMetaElement", ["meta"], function (p) { reflect(p, ["name", "content"]); reflect(p, ["httpEquiv"], { attr: { httpEquiv: "http-equiv" } }); });
  htmlClass("HTMLTitleElement", ["title"], function (p) { getters(p, { text: [function () { return this.textContent; }, function (v) { this.textContent = v; }] }); });
  htmlClass("HTMLTableElement", ["table"], function (p) { getters(p, { rows: function () { return collection(wrapAll(N.qsa(this._id, "tr"))); }, tBodies: function () { return collection(elementKids(this).filter(function (e) { return e._tag === "tbody"; })); }, tHead: function () { return this.querySelector("thead"); } }); });
  htmlClass("HTMLTableSectionElement", ["tbody", "thead", "tfoot"], function (p) { getters(p, { rows: function () { return collection(elementKids(this).filter(function (e) { return e._tag === "tr"; })); } }); });
  htmlClass("HTMLTableRowElement", ["tr"], function (p) { getters(p, { cells: function () { return collection(elementKids(this).filter(function (e) { return e._tag === "td" || e._tag === "th"; })); }, rowIndex: function () { var t = this.closest("table"); return t ? t.rows.indexOf(this) : -1; }, sectionRowIndex: function () { var s = this.parentNode; return s ? elementKids(s).indexOf(this) : -1; } }); });
  htmlClass("HTMLTableCellElement", ["td", "th"], function (p) { reflect(p, ["colSpan", "rowSpan"], { kind: "num", def: 1 }); getters(p, { cellIndex: function () { var r = this.parentNode; return r ? elementKids(r).indexOf(this) : -1; } }); });
  htmlClass("HTMLAnchorElement", ["a"], function (p) {
    reflect(p, ["target", "rel", "download", "hreflang", "type", "name"]);
    reflect(p, ["href"], { kind: "url" });
    urlParts(p, function () { return this.href; }, function (v) { this.href = v; });
  });
  htmlClass("HTMLAreaElement", ["area"]);
  htmlClass("HTMLLinkElement", ["link"], function (p) { reflect(p, ["rel", "media", "type", "as", "crossOrigin"]); reflect(p, ["href"], { kind: "url" }); });
  htmlClass("HTMLScriptElement", ["script"], function (p) { reflect(p, ["type", "crossOrigin", "integrity"]); reflect(p, ["src"], { kind: "url" }); reflect(p, ["async", "defer", "noModule"], { kind: "bool" }); getters(p, { text: [function () { return this.textContent; }, function (v) { this.textContent = v; }] }); });
  // An image a script gives a source, in the document or not. `images` holds it until the engine says how it ended.
  var images = new Map();
  function loadImage(el) {
    settleImage(el, "error");
    el._img = { state: "loading", waits: [] };
    images.set(el._id, el);
    N.imageLoad(el._id);
  }
  function settleImage(el, state) {
    var img = el._img;
    if (!img || img.state !== "loading") return;
    images.delete(el._id);
    img.state = state;
    img.waits.forEach(function (w) { if (state === "load") w[0](); else w[1](undecodable()); });
  }
  function undecodable() { return DOMException("The source image cannot be decoded.", "EncodingError"); }
  function imageDone(id, ok) {
    var el = images.get(id);
    if (!el) return;
    settleImage(el, ok ? "load" : "error");
    fireSimple(el, ok ? "load" : "error", false, false);
  }
  function naturalSize(el, i) { return el._img && el._img.state !== "load" ? 0 : N.imageSize(el._id)[i]; }
  htmlClass("HTMLImageElement", ["img"], function (p) {
    reflect(p, ["alt", "srcset", "sizes", "loading", "decoding", "crossOrigin", "useMap"]);
    reflect(p, ["src"], { kind: "url" });
    getters(p, {
      width: [function () { return Math.round(N.rect(this._id)[2]) || parseInt(N.attr(this._id, "width"), 10) || naturalSize(this, 0); }, function (v) { setAttr(this, "width", v); }],
      height: [function () { return Math.round(N.rect(this._id)[3]) || parseInt(N.attr(this._id, "height"), 10) || naturalSize(this, 1); }, function (v) { setAttr(this, "height", v); }],
      naturalWidth: function () { return naturalSize(this, 0); },
      naturalHeight: function () { return naturalSize(this, 1); },
      complete: function () { return !this._img || this._img.state !== "loading"; },
      currentSrc: function () { return this.src; }
    });
    p.decode = function () {
      var img = this._img;
      if (!img || img.state === "load") return Promise.resolve();
      if (img.state === "error") return Promise.reject(undecodable());
      return new Promise(function (resolve, reject) { img.waits.push([resolve, reject]); });
    };
  });
  g.Image = function (w, h) { var i = document.createElement("img"); if (w != null) i.width = w; if (h != null) i.height = h; return i; };
  // ---------- <canvas> 2D: calls are recorded as an op stream (see canvas.rs) and replayed before the next frame ----------
  var dirtyCtxs = [];
  var COMPOSITE = ["source-over", "source-in", "source-out", "source-atop", "destination-over", "destination-in", "destination-out", "destination-atop", "lighter", "copy", "xor", "multiply", "screen", "overlay", "darken", "lighten", "color-dodge", "color-burn", "hard-light", "soft-light", "difference", "exclusion", "hue", "saturation", "color", "luminosity"];
  var ALIGN = ["start", "end", "center", "right", "left"], ALIGN_OP = [0, 1, 2, 3, 4];
  var BASELINE = ["alphabetic", "top", "hanging", "middle", "ideographic", "bottom"];
  var gradSeq = 0;
  function CanvasGradient(kind, params) { this._id = ++gradSeq; this._kind = kind; this._p = params; this._stops = []; this._sent = null; }
  CanvasGradient.prototype.addColorStop = function (o, c) { o = +o; if (!(o >= 0 && o <= 1)) throw DOMException("offset out of range", "IndexSizeError"); this._stops.push([o, String(c)]); this._sent = null; };
  g.CanvasGradient = CanvasGradient;
  function CanvasPattern(node, rep) { this._id = ++gradSeq; this._node = node; this._rep = rep || "repeat"; this._sent = null; }
  CanvasPattern.prototype.setTransform = function () {};
  g.CanvasPattern = CanvasPattern;
  function ImageData(a, b, c) {
    if (a instanceof Uint8ClampedArray) { this.data = a; this.width = b; this.height = c || (a.length / 4 / b); }
    else { this.width = a >>> 0; this.height = b >>> 0; this.data = new Uint8ClampedArray(this.width * this.height * 4); }
    this.colorSpace = "srgb";
  }
  g.ImageData = ImageData;
  function TextMetrics(m) { this.width = m[0]; this.actualBoundingBoxLeft = m[1]; this.actualBoundingBoxRight = m[2]; this.actualBoundingBoxAscent = m[3]; this.actualBoundingBoxDescent = m[4]; this.fontBoundingBoxAscent = m[5]; this.fontBoundingBoxDescent = m[6]; this.emHeightAscent = m[7]; this.emHeightDescent = m[8]; this.hangingBaseline = m[9]; this.alphabeticBaseline = m[10]; this.ideographicBaseline = m[11]; }
  g.TextMetrics = TextMetrics;
  // Path2D keeps path ops (in the same encoding) to replay into a context.
  function Path2D(src) { this._ops = []; if (src instanceof Path2D) this._ops = src._ops.slice(); else if (typeof src === "string") svgPath(this, src); }
  ["moveTo", "lineTo", "quadraticCurveTo", "bezierCurveTo", "arc", "arcTo", "ellipse", "rect", "roundRect", "closePath"].forEach(function (n) {
    Path2D.prototype[n] = function () { var o = []; pathOp(n, arguments, o); for (var i = 0; i < o.length; i++) this._ops.push(o[i]); };
  });
  Path2D.prototype.addPath = function (p) { if (p && p._ops) for (var i = 0; i < p._ops.length; i++) this._ops.push(p._ops[i]); };
  g.Path2D = Path2D;
  function radii(r) {
    if (r == null) r = 0;
    if (typeof r === "number" || (typeof r === "object" && !Array.isArray(r))) r = [r];
    r = r.map(function (x) { return typeof x === "object" ? +x.x || 0 : +x || 0; });
    if (r.length === 1) return [r[0], r[0], r[0], r[0]];
    if (r.length === 2) return [r[0], r[1], r[0], r[1]];
    if (r.length === 3) return [r[0], r[1], r[2], r[1]];
    return [r[0], r[1], r[2], r[3]];
  }
  function pathOp(n, a, o) {
    switch (n) {
      case "moveTo": o.push(31, +a[0], +a[1]); break;
      case "lineTo": o.push(32, +a[0], +a[1]); break;
      case "quadraticCurveTo": o.push(33, +a[0], +a[1], +a[2], +a[3]); break;
      case "bezierCurveTo": o.push(34, +a[0], +a[1], +a[2], +a[3], +a[4], +a[5]); break;
      case "arc": if (+a[2] < 0) throw DOMException("negative radius", "IndexSizeError"); o.push(35, +a[0], +a[1], +a[2], +a[3], +a[4], a[5] ? 1 : 0); break;
      case "arcTo": o.push(36, +a[0], +a[1], +a[2], +a[3], +a[4]); break;
      case "ellipse": o.push(37, +a[0], +a[1], +a[2], +a[3], +a[4], +a[5], +a[6], a[7] ? 1 : 0); break;
      case "rect": o.push(38, +a[0], +a[1], +a[2], +a[3]); break;
      case "roundRect": var r = radii(a[4]); o.push(39, +a[0], +a[1], +a[2], +a[3], r[0], r[1], r[2], r[3]); break;
      case "closePath": o.push(40); break;
    }
  }
  function svgPath(p, d) {
    var t = String(d).match(/[a-df-z]|[-+]?(?:\d*\.\d+|\d+\.?)(?:e[-+]?\d+)?/gi) || [], i = 0, cmd = "", x = 0, y = 0, sx = 0, sy = 0;
    function n() { return +t[i++]; }
    while (i < t.length) {
      if (/[a-z]/i.test(t[i])) cmd = t[i++];
      var rel = cmd === cmd.toLowerCase(), C = cmd.toUpperCase(), ox = rel ? x : 0, oy = rel ? y : 0;
      if (C === "M") { x = ox + n(); y = oy + n(); p.moveTo(x, y); sx = x; sy = y; cmd = rel ? "l" : "L"; }
      else if (C === "L") { x = ox + n(); y = oy + n(); p.lineTo(x, y); }
      else if (C === "H") { x = (rel ? x : 0) + n(); p.lineTo(x, y); }
      else if (C === "V") { y = (rel ? y : 0) + n(); p.lineTo(x, y); }
      else if (C === "C") { var a1 = ox + n(), b1 = oy + n(), a2 = ox + n(), b2 = oy + n(); x = ox + n(); y = oy + n(); p.bezierCurveTo(a1, b1, a2, b2, x, y); }
      else if (C === "Q") { var q1 = ox + n(), q2 = oy + n(); x = ox + n(); y = oy + n(); p.quadraticCurveTo(q1, q2, x, y); }
      else if (C === "Z") { p.closePath(); x = sx; y = sy; }
      else { i++; }
    }
  }
  function Context2D(canvas, options) {
    this.canvas = canvas;
    this._alpha = !options || options.alpha !== false;
    this._willRead = !!(options && options.willReadFrequently);
    this._q = new Float64Array(1024); this._n = 0; this._s = [];
    this._dirty = false; this._grads = new Set();
    this._reset();
  }
  var CP = Context2D.prototype;
  CP.getContextAttributes = function () { return { alpha: this._alpha, colorSpace: "srgb", desynchronized: false, willReadFrequently: this._willRead }; };
  CP._defaults = function () {
    this._st = { fillStyle: "#000000", strokeStyle: "#000000", lineWidth: 1, lineCap: "butt", lineJoin: "miter", miterLimit: 10, dash: [], lineDashOffset: 0, globalAlpha: 1, globalCompositeOperation: "source-over", font: "10px sans-serif", textAlign: "start", textBaseline: "alphabetic", direction: "ltr", letterSpacing: "0px", wordSpacing: "0px", shadowBlur: 0, shadowColor: "rgba(0, 0, 0, 0)", shadowOffsetX: 0, shadowOffsetY: 0, imageSmoothingEnabled: true, imageSmoothingQuality: "low", filter: "none", fontKerning: "auto", textRendering: "auto", fontStretch: "normal", fontVariantCaps: "normal", m: [1, 0, 0, 1, 0, 0], ls: 0, ws: 0 };
    this._stack = [];
  };
  CP._reset = function () {
    this._n = 0; this._s.length = 0; this._defaults();
    this._grads.forEach(function (gr) { gr._sent = null; });
    this._grads.clear();
    this._op(70, this.canvas.width, this.canvas.height, this._alpha ? 1 : 0);
  };
  CP._op = function () {
    var k = arguments.length;
    if (this._n + k > this._q.length) { var b = new Float64Array(Math.max(this._q.length * 2, this._n + k)); b.set(this._q.subarray(0, this._n)); this._q = b; }
    for (var i = 0; i < k; i++) this._q[this._n++] = arguments[i];
    if (!this._dirty) { this._dirty = true; dirtyCtxs.push(this); markFrame(this.canvas); N.canvasDirty(); }
  };
  CP._ops = function (o) { for (var i = 0; i < o.length; i++) this._op(o[i]); };
  CP._str = function (s) { this._s.push(String(s).replace(/\0/g, "")); };
  CP._flush = function () {
    if (!this._dirty) return;
    this._dirty = false; this._images = null;
    var n = this._n, s = this._s.join("\0");
    this._n = 0; this._s.length = 0;
    N.canvasRun(this.canvas._id, this._q.subarray(0, n), s);
  };
  function flushCanvases() { var list = dirtyCtxs; dirtyCtxs = []; for (var i = 0; i < list.length; i++) { try { list[i]._flush(); } catch (e) { report(e); } } }
  CP._paint = function (v, op) {
    if (v instanceof CanvasGradient) {
      if (v._sent !== this) {
        var o = [27, v._id, v._kind].concat(v._p, [v._stops.length]);
        for (var i = 0; i < v._stops.length; i++) { o.push(v._stops[i][0]); this._str(v._stops[i][1]); }
        this._ops(o); v._sent = this; this._grads.add(v);
      }
      this._op(op === 4 ? 5 : 7, v._id);
      return v;
    }
    if (v instanceof CanvasPattern) {
      if (v._sent !== this) { var r = v._rep; this._op(28, v._id, capture(this, v._node), r === "repeat" || r === "repeat-x" || r === "" ? 1 : 0, r === "repeat" || r === "repeat-y" || r === "" ? 1 : 0); v._sent = this; this._grads.add(v); }
      this._op(op === 4 ? 29 : 62, v._id);
      return v;
    }
    var c = normColor(String(v));
    if (c == null) return null;
    this._str(c); this._op(op);
    return c;
  };
  function normColor(s) {
    s = s.trim();
    if (!s) return null;
    var m = /^#([0-9a-f]{3,8})$/i.exec(s);
    if (m) { var h = m[1].toLowerCase(); if (h.length === 3) h = h[0] + h[0] + h[1] + h[1] + h[2] + h[2]; if (h.length === 6) return "#" + h; }
    return s;
  }
  function px(v) { var m = /^(-?[\d.]+)(px|em|rem)?$/.exec(String(v).trim()); return m ? +m[1] : null; }
  getters(CP, {
    fillStyle: [function () { return this._st.fillStyle; }, function (v) { var c = this._paint(v, 4); if (c != null) this._st.fillStyle = c; }],
    strokeStyle: [function () { return this._st.strokeStyle; }, function (v) { var c = this._paint(v, 6); if (c != null) this._st.strokeStyle = c; }],
    lineWidth: [function () { return this._st.lineWidth; }, function (v) { v = +v; if (v > 0 && isFinite(v)) { this._st.lineWidth = v; this._op(8, v); } }],
    lineCap: [function () { return this._st.lineCap; }, function (v) { var i = ["butt", "round", "square"].indexOf(v); if (i >= 0) { this._st.lineCap = v; this._op(9, i); } }],
    lineJoin: [function () { return this._st.lineJoin; }, function (v) { var i = ["miter", "round", "bevel"].indexOf(v); if (i >= 0) { this._st.lineJoin = v; this._op(10, i); } }],
    miterLimit: [function () { return this._st.miterLimit; }, function (v) { v = +v; if (v > 0) { this._st.miterLimit = v; this._op(11, v); } }],
    lineDashOffset: [function () { return this._st.lineDashOffset; }, function (v) { v = +v; if (isFinite(v)) { this._st.lineDashOffset = v; this._op(13, v); } }],
    globalAlpha: [function () { return this._st.globalAlpha; }, function (v) { v = +v; if (v >= 0 && v <= 1) { this._st.globalAlpha = v; this._op(14, v); } }],
    globalCompositeOperation: [function () { return this._st.globalCompositeOperation; }, function (v) { var i = COMPOSITE.indexOf(v); if (i >= 0) { this._st.globalCompositeOperation = v; this._op(15, i); } }],
    font: [function () { return this._st.font; }, function (v) { v = String(v); this._st.font = v; this._str(v); this._op(16); }],
    textAlign: [function () { return this._st.textAlign; }, function (v) { var i = ALIGN.indexOf(v); if (i >= 0) { this._st.textAlign = v; this._op(17, [0, 1, 2, 3, 0][i]); } }],
    textBaseline: [function () { return this._st.textBaseline; }, function (v) { var i = BASELINE.indexOf(v); if (i >= 0) { this._st.textBaseline = v; this._op(18, i); } }],
    direction: [function () { return this._st.direction; }, function (v) { if (v === "ltr" || v === "rtl" || v === "inherit") { this._st.direction = v; this._op(25, v === "rtl" ? 1 : 0); } }],
    letterSpacing: [function () { return this._st.letterSpacing; }, function (v) { var n = /em$/.test(String(v).trim()) ? px(v) * this._size() : px(v); if (n != null) { this._st.letterSpacing = String(v); this._st.ls = n; this._op(19, n); } }],
    wordSpacing: [function () { return this._st.wordSpacing; }, function (v) { var n = px(v); if (n != null) { this._st.wordSpacing = String(v); this._st.ws = n; this._op(26, n); } }],
    shadowBlur: [function () { return this._st.shadowBlur; }, function (v) { v = +v; if (v >= 0) { this._st.shadowBlur = v; this._op(20, v); } }],
    shadowColor: [function () { return this._st.shadowColor; }, function (v) { var c = normColor(String(v)); if (c != null) { this._st.shadowColor = c; this._str(c); this._op(21); } }],
    shadowOffsetX: [function () { return this._st.shadowOffsetX; }, function (v) { v = +v; if (isFinite(v)) { this._st.shadowOffsetX = v; this._op(22, v); } }],
    shadowOffsetY: [function () { return this._st.shadowOffsetY; }, function (v) { v = +v; if (isFinite(v)) { this._st.shadowOffsetY = v; this._op(23, v); } }],
    imageSmoothingEnabled: [function () { return this._st.imageSmoothingEnabled; }, function (v) { this._st.imageSmoothingEnabled = !!v; this._op(24, v ? 1 : 0); }],
    imageSmoothingQuality: [function () { return this._st.imageSmoothingQuality; }, function (v) { this._st.imageSmoothingQuality = v; }],
    filter: [function () { return this._st.filter; }, function (v) { this._st.filter = String(v); }],
    fontKerning: [function () { return this._st.fontKerning; }, function (v) { this._st.fontKerning = v; }],
    textRendering: [function () { return this._st.textRendering; }, function (v) { this._st.textRendering = v; }],
    fontStretch: [function () { return this._st.fontStretch; }, function (v) { this._st.fontStretch = v; }],
    fontVariantCaps: [function () { return this._st.fontVariantCaps; }, function (v) { this._st.fontVariantCaps = v; }]
  });
  CP._size = function () { var m = /(\d*\.?\d+)px/.exec(this._st.font); return m ? +m[1] : 10; };
  CP.getContextAttributes = function () { return { alpha: true, desynchronized: false, colorSpace: "srgb", willReadFrequently: false }; };
  CP.save = function () { var s = Object.assign({}, this._st); s.dash = this._st.dash.slice(); s.m = this._st.m.slice(); this._stack.push(s); this._op(1); };
  CP.restore = function () { if (!this._stack.length) return; this._st = this._stack.pop(); this._op(2); };
  CP.reset = function () { this._reset(); };
  CP.isContextLost = function () { return false; };
  CP._setM = function (m) { if (!m.every(isFinite)) return; this._st.m = m; this._op(3, m[0], m[1], m[2], m[3], m[4], m[5]); };
  CP.transform = function (a, b, c, d, e, f) { var m = this._st.m; this._setM([m[0] * a + m[2] * b, m[1] * a + m[3] * b, m[0] * c + m[2] * d, m[1] * c + m[3] * d, m[0] * e + m[2] * f + m[4], m[1] * e + m[3] * f + m[5]]); };
  CP.setTransform = function (a, b, c, d, e, f) {
    if (a === undefined) { this._setM([1, 0, 0, 1, 0, 0]); return; }
    if (typeof a === "object") { var o = a; this._setM([o.a != null ? o.a : o.m11 != null ? o.m11 : 1, o.b || o.m12 || 0, o.c || o.m21 || 0, o.d != null ? o.d : o.m22 != null ? o.m22 : 1, o.e || o.m41 || 0, o.f || o.m42 || 0]); return; }
    this._setM([+a, +b, +c, +d, +e, +f]);
  };
  CP.resetTransform = function () { this._setM([1, 0, 0, 1, 0, 0]); };
  CP.getTransform = function () { var m = this._st.m; return new (g.DOMMatrix || Object)([m[0], m[1], m[2], m[3], m[4], m[5]]); };
  CP.translate = function (x, y) { this.transform(1, 0, 0, 1, +x, +y); };
  CP.scale = function (x, y) { this.transform(+x, 0, 0, +y, 0, 0); };
  CP.rotate = function (r) { var c = Math.cos(r), s = Math.sin(r); this.transform(c, s, -s, c, 0, 0); };
  CP.setLineDash = function (d) { if (!d || !d.every(function (x) { return isFinite(x) && x >= 0; })) return; this._st.dash = Array.prototype.slice.call(d); this._ops([12, d.length].concat(this._st.dash)); };
  CP.getLineDash = function () { var d = this._st.dash.slice(); return d.length % 2 ? d.concat(d) : d; };
  CP.beginPath = function () { this._op(30); };
  ["moveTo", "lineTo", "quadraticCurveTo", "bezierCurveTo", "arc", "arcTo", "ellipse", "rect", "roundRect", "closePath"].forEach(function (n) {
    CP[n] = function () { var o = []; pathOp(n, arguments, o); this._ops(o); };
  });
  function rule(r) { return r === "evenodd" ? 1 : 0; }
  CP._withPath = function (p, op, r) { this._op(60); this._ops(p._ops); this._op(op, rule(r)); this._op(61); };
  CP.fill = function (a, b) { if (a instanceof Path2D) this._withPath(a, 50, b); else this._op(50, rule(a)); };
  CP.stroke = function (p) { if (p instanceof Path2D) this._withPath(p, 51); else this._op(51, 0); };
  CP.clip = function (a, b) { if (a instanceof Path2D) this._withPath(a, 52, b); else this._op(52, rule(a)); };
  CP.fillRect = function (x, y, w, h) { this._op(53, +x, +y, +w, +h); };
  CP.strokeRect = function (x, y, w, h) { this._op(54, +x, +y, +w, +h); };
  CP.clearRect = function (x, y, w, h) { this._op(55, +x, +y, +w, +h); };
  CP.fillText = function (t, x, y, mw) { this._str(t); this._op(56, +x, +y, mw === undefined ? NaN : +mw); };
  CP.strokeText = function (t, x, y, mw) { this._str(t); this._op(57, +x, +y, mw === undefined ? NaN : +mw); };
  var measured = new Map();
  CP.measureText = function (t) {
    t = String(t);
    var k = this._st.font + "\u0001" + this._st.ls + "\u0001" + this._st.ws + "\u0001" + t;
    var m = measured.get(k);
    if (!m) { if (measured.size > 8192) measured.clear(); m = N.canvasMeasure(this._st.font, this._st.ls, this._st.ws, t); measured.set(k, m); }
    return new TextMetrics(m);
  };
  // A DOM canvas and its transferred controller share one native surface. A
  // standalone OffscreenCanvas reserves a detached Blitz id, never a DOM wrapper.
  var controllers = new WeakMap(), offscreens = new WeakMap(), bitmaps = new WeakMap();
  function invalidCanvas() { return DOMException("The canvas or bitmap is not available", "InvalidStateError"); }
  function cloneError() { return DOMException("The object cannot be cloned", "DataCloneError"); }
  function extent(n) {
    n = Math.trunc(Number(n));
    if (!(n >= 0 && n <= 4294967295)) throw new TypeError("Invalid canvas dimension");
    return n;
  }
  function checkSize(w, h) {
    if (!(w >= 0 && h >= 0 && w <= 16384 && h <= 16384 && w * h <= 16777216)) throw new RangeError("Canvas dimensions exceed the limit");
  }
  function live(canvas) {
    var state = offscreens.get(canvas);
    if (!state || state.detached) throw invalidCanvas();
    return state;
  }
  function hasContext(canvas) { return !!(canvas._ctx2d || canvas._gl || canvas._renderer); }
  function prepareCanvas(canvas) {
    var owner = controllers.get(canvas);
    if (owner && !offscreens.get(owner).detached) canvas = owner;
    if (offscreens.has(canvas)) live(canvas);
    if (canvas._gl) {
      if (!glBridge.isLost(canvas)) try { N.glSnapshot(canvas._id); } catch (e) { if (!glBridge.lostBy(canvas, e)) throw e; }
    } else if (owner && N.glPlaceholderSnapshot) N.glPlaceholderSnapshot(canvas._id);
    if (canvas._ctx2d) canvas._ctx2d._flush();
    return canvas;
  }
  function canvasData(canvas, take) {
    canvas = prepareCanvas(canvas);
    var w = canvas.width, h = canvas.height;
    checkSize(w, h);
    if (!hasContext(canvas) && !controllers.has(canvas)) return { width: w, height: h, bytes: new Uint8Array(w * h * 4) };
    var data = N.canvasSnapshot(canvas._id, !!take);
    if (take) {
      if (canvas._gl) glBridge.resize(canvas);
      markFrame(canvas);
    }
    return data;
  }
  function bitmapData(bitmap) {
    var data = bitmaps.get(bitmap);
    if (!data) throw invalidCanvas();
    return data;
  }
  // Used by WebGL's ordinary TexImageSource overloads. ImageBitmap has already
  // applied its own orientation/alpha options, not the context's unpack flags.
  function bitmapPixels(source) {
    var data;
    if (source instanceof ImageBitmap) data = bitmapData(source);
    else if (offscreens.has(source) || controllers.has(source) || (source instanceof classes.canvas && source._renderer)) data = canvasData(source);
    else return;
    return { width: data.width, height: data.height, data: data.bytes, _bitmap: source instanceof ImageBitmap, _premultiplied: !!data.premultiplied };
  }
  function source(img) {
    if (img instanceof ImageBitmap) return bitmapData(img);
    if (img instanceof classes.canvas || offscreens.has(img)) {
      var canvas = prepareCanvas(img);
      if (!canvas.width || !canvas.height) throw invalidCanvas();
      return { id: canvas._id };
    }
    if (img instanceof classes.img) return { id: img._id };
    if (img && img._canvas) return source(img._canvas);
    return null;
  }
  function capture(ctx, src) {
    if (!src.bytes) return N.canvasCapture(ctx.canvas._id, src.id);
    // Multiple sprites from one ImageBitmap share one native copy per batch.
    var images = ctx._images || (ctx._images = new Map());
    if (!images.has(src)) images.set(src, N.canvasCapture(ctx.canvas._id, src.width, src.height, src.bytes));
    return images.get(src);
  }
  CP.drawImage = function (img, a, b, c, d, e, f, gg, h) {
    var s = source(img); if (!s) return;
    var index = capture(this, s);
    if (arguments.length <= 3) this._op(58, index, NaN, NaN, NaN, NaN, +a, +b, NaN, NaN);
    else if (arguments.length <= 5) this._op(58, index, NaN, NaN, NaN, NaN, +a, +b, +c, +d);
    else this._op(58, index, +a, +b, +c, +d, +e, +f, +gg, +h);
  };
  CP.createLinearGradient = function (x0, y0, x1, y1) { return new CanvasGradient(0, [+x0, +y0, +x1, +y1]); };
  CP.createRadialGradient = function (x0, y0, r0, x1, y1, r1) { if (r0 < 0 || r1 < 0) throw DOMException("negative radius", "IndexSizeError"); return new CanvasGradient(1, [+x0, +y0, +r0, +x1, +y1, +r1]); };
  CP.createConicGradient = function (a, x, y) { return new CanvasGradient(2, [+a, +x, +y]); };
  CP.createPattern = function (img, rep) { var s = source(img); return s ? new CanvasPattern(s, rep) : null; };
  CP.createImageData = function (w, h) { if (w instanceof ImageData) return new ImageData(w.width, w.height); return new ImageData(Math.abs(w), Math.abs(h)); };
  CP.getImageData = function (x, y, w, h) { this._flush(); var b = N.canvasRead(this.canvas._id, x | 0, y | 0, w | 0, h | 0); return new ImageData(new Uint8ClampedArray(b.buffer, b.byteOffset, b.length), w | 0, h | 0); };
  CP.putImageData = function (d, x, y) { this._flush(); N.canvasWrite(this.canvas._id, d.data, d.width, d.height, x | 0, y | 0); markFrame(this.canvas); };
  CP._hit = function (kind, a, b, c, d) {
    var path = a instanceof Path2D ? a : null, x = path ? b : a, y = path ? c : b, r = path ? d : c;
    if (path) { this._op(60); this._ops(path._ops); }
    this._flush();
    var m = this._st.m, dpr = 1;
    var hit = N.canvasHit(this.canvas._id, kind, +x * dpr, +y * dpr, r === "evenodd");
    if (path) { this._op(61); }
    return hit;
  };
  CP.isPointInPath = function (a, b, c, d) { return this._hit(0, a, b, c, d); };
  CP.isPointInStroke = function (a, b, c) { return this._hit(1, a, b, c); };
  CP.drawFocusIfNeeded = function () {};
  CP.scrollPathIntoView = function () {};
  g.CanvasRenderingContext2D = Context2D;
  function b64(bytes) { var s = ""; for (var i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000)); return g.btoa(s); }
  function OffscreenCanvasRenderingContext2D() { throw new TypeError("Illegal constructor"); }
  OffscreenCanvasRenderingContext2D.prototype = Object.create(CP);
  OffscreenCanvasRenderingContext2D.prototype.constructor = OffscreenCanvasRenderingContext2D;
  g.OffscreenCanvasRenderingContext2D = OffscreenCanvasRenderingContext2D;

  function ImageBitmap() { throw new TypeError("Illegal constructor"); }
  getters(ImageBitmap.prototype, {
    width: function () { var s = bitmaps.get(this); return s ? s.width : 0; },
    height: function () { var s = bitmaps.get(this); return s ? s.height : 0; }
  });
  ImageBitmap.prototype.close = function () { bitmaps.delete(this); };
  g.ImageBitmap = ImageBitmap;
  function makeBitmap(data, premultiplied) {
    checkSize(data.width, data.height);
    if (!data.width || !data.height || data.bytes.byteLength !== data.width * data.height * 4) throw invalidCanvas();
    var obj = Object.create(ImageBitmap.prototype);
    bitmaps.set(obj, { width: data.width, height: data.height, bytes: data.bytes, premultiplied: premultiplied });
    return obj;
  }
  g.createImageBitmap = function (image, sx, sy, sw, sh, options) {
    var crop = arguments.length >= 5;
    if (!crop) options = sx;
    options = options || {};
    // Snapshot before returning the promise. Drawing, closing or transferring
    // the source during the same JS turn cannot change the resulting bitmap.
    return new Promise(function (resolve) {
      var data;
      if (image instanceof ImageBitmap) data = bitmapData(image);
      else if (image instanceof ImageData) data = { width: image.width, height: image.height, bytes: new Uint8Array(image.data) };
      else if (image instanceof classes.canvas || offscreens.has(image)) data = canvasData(image);
      else if (image instanceof classes.img) data = N.canvasSnapshot(image._id, false);
      else if (image instanceof Blob) data = N.bitmapDecode(image._bytes);
      else throw new TypeError("Invalid ImageBitmap source");
      if (!data.width || !data.height) throw invalidCanvas();
      if (crop) {
        sx = sx | 0; sy = sy | 0; sw = sw | 0; sh = sh | 0;
        if (!sw || !sh) throw new RangeError("Empty ImageBitmap crop");
        if (sw < 0) { sx += sw; sw = -sw; }
        if (sh < 0) { sy += sh; sh = -sh; }
      } else { sx = sy = 0; sw = data.width; sh = data.height; }
      var w = options.resizeWidth, h = options.resizeHeight;
      if (w !== undefined) w = extent(w);
      if (h !== undefined) h = extent(h);
      if (w === 0 || h === 0) throw invalidCanvas();
      if (w === undefined) w = h === undefined ? sw : Math.ceil(h * sw / sh);
      if (h === undefined) h = Math.ceil(w * sh / sw);
      var flip = options.imageOrientation === "flipY";
      if (crop || flip || w !== sw || h !== sh) data = N.bitmapTransform(data.width, data.height, data.bytes, sx, sy, sw, sh, w, h, options.resizeQuality || "low", flip);
      resolve(makeBitmap(data, options.premultiplyAlpha !== "none"));
    });
  };

  function ImageBitmapRenderingContext() { throw new TypeError("Illegal constructor"); }
  ImageBitmapRenderingContext.prototype.transferFromImageBitmap = function (bitmap) {
    var canvas = this.canvas;
    if (bitmap === null) clearRenderer(canvas);
    else {
      if (!(bitmap instanceof ImageBitmap)) throw new TypeError("Expected an ImageBitmap");
      var data = bitmapData(bitmap);
      N.canvasReplace(canvas._id, data.width, data.height, data.bytes, this._alpha);
      bitmaps.delete(bitmap);
    }
    markFrame(canvas);
  };
  function clearRenderer(canvas) { N.canvasReplace(canvas._id, canvas.width, canvas.height, null, canvas._renderer._alpha); }
  g.ImageBitmapRenderingContext = ImageBitmapRenderingContext;
  function context(kind, options) {
    kind = String(kind);
    var offscreen = offscreens.has(this);
    if (offscreen) live(this);
    if (controllers.has(this)) throw invalidCanvas();
    if (this._ctx2d) return kind === "2d" ? this._ctx2d : null;
    if (this._renderer) return kind === "bitmaprenderer" ? this._renderer : null;
    if (kind === "webgl2" || kind === "webgl" || kind === "experimental-webgl") {
      if (!glBridge) { N.fail("canvas " + kind); return null; }
      var gl = glBridge.context(this, options, kind);
      if (gl) this._gl = true;
      return gl;
    }
    if (this._gl) return null;
    if (kind === "bitmaprenderer") {
      var renderer = this._renderer = Object.create(ImageBitmapRenderingContext.prototype);
      renderer.canvas = this; renderer._alpha = !options || options.alpha !== false;
      clearRenderer(this);
      return renderer;
    }
    if (kind !== "2d") { if (kind === "webgpu") N.fail("canvas " + kind); return null; }
    checkSize(this.width, this.height);
    var ctx = this._ctx2d = new Context2D(this, options);
    if (offscreen) Object.setPrototypeOf(ctx, OffscreenCanvasRenderingContext2D.prototype);
    return ctx;
  }
  function resetCanvas(canvas) {
    if (canvas._ctx2d) canvas._ctx2d._reset();
    if (canvas._renderer) clearRenderer(canvas);
    if (canvas._gl) glBridge.resize(canvas);
    markFrame(canvas);
  }
  function canvasPng(canvas) {
    canvas = prepareCanvas(canvas);
    if (!hasContext(canvas) && !controllers.has(canvas)) N.canvasReplace(canvas._id, canvas.width, canvas.height, null, true);
    return N.canvasPng(canvas._id);
  }
  function pngBlob(canvas) { return new Blob([canvasPng(canvas)], { type: "image/png" }); }
  function htmlDimension(name, fallback) {
    return [function () { var v = parseInt(N.attr(this._id, name), 10); return v >= 0 ? v : fallback; }, function (v) {
      if (controllers.has(this)) throw invalidCanvas();
      setAttr(this, name, String(Math.max(0, Math.floor(+v) || 0)));
    }];
  }
  htmlClass("HTMLCanvasElement", ["canvas"], function (p) {
    p.getContext = context;
    p.toDataURL = function () { return this.width && this.height ? "data:image/png;base64," + b64(canvasPng(this)) : "data:,"; };
    p.toBlob = function (cb) { var blob = this.width && this.height ? pngBlob(this) : null; setTimeout(function () { cb(blob); }, 0); };
    p.transferControlToOffscreen = function () {
      if (controllers.has(this) || hasContext(this)) throw invalidCanvas();
      return makeOffscreen(this.width, this.height, this);
    };
    p.captureStream = function () { unsupported("canvas capture"); };
    getters(p, { width: htmlDimension("width", 300), height: htmlDimension("height", 150) });
  });
  function OffscreenCanvas(width, height) {
    if (!(this instanceof OffscreenCanvas)) throw new TypeError("Use new OffscreenCanvas");
    return makeOffscreen(extent(width), extent(height), null);
  }
  // The lease follows structuredClone moves. Unlike a placeholder owned by a
  // DOM node, the private backing surface dies with its final JS controller.
  var releaseOffscreen = typeof FinalizationRegistry === "function" && new FinalizationRegistry(function (id) {
    if (N.glClose) N.glClose(id);
    N.canvasRelease(id);
  });
  function makeOffscreen(width, height, placeholder) {
    checkSize(width, height);
    var canvas = Object.create(OffscreenCanvas.prototype);
    EventTarget.call(canvas);
    var state = { width: width, height: height, placeholder: placeholder, dirty: false };
    offscreens.set(canvas, state);
    Object.defineProperty(canvas, "_id", { value: placeholder ? placeholder._id : N.create(1, "canvas") });
    if (placeholder) controllers.set(placeholder, canvas);
    else if (releaseOffscreen) { state.lease = {}; releaseOffscreen.register(state.lease, canvas._id); }
    return canvas;
  }
  function offscreenDimension(name) {
    return [function () { var s = offscreens.get(this); return s.detached ? 0 : s[name]; }, function (v) {
      var state = live(this), value = extent(v);
      checkSize(name === "width" ? value : this.width, name === "height" ? value : this.height);
      state[name] = value;
      if (state.placeholder) setAttr(state.placeholder, name, String(value));
      resetCanvas(this);
    }];
  }
  OffscreenCanvas.prototype = Object.create(EventTarget.prototype);
  OffscreenCanvas.prototype.constructor = OffscreenCanvas;
  getters(OffscreenCanvas.prototype, { width: offscreenDimension("width"), height: offscreenDimension("height") });
  OffscreenCanvas.prototype.getContext = context;
  OffscreenCanvas.prototype.transferToImageBitmap = function () {
    live(this);
    if (!hasContext(this) || !this.width || !this.height) throw invalidCanvas();
    return makeBitmap(canvasData(this, true), true);
  };
  OffscreenCanvas.prototype.convertToBlob = function () {
    var canvas = this;
    return new Promise(function (resolve) {
      live(canvas);
      if (!canvas.width || !canvas.height) throw DOMException("Empty canvas", "IndexSizeError");
      resolve(pngBlob(canvas));
    });
  };
  g.OffscreenCanvas = OffscreenCanvas;
  if (typeof Symbol === "function" && Symbol.toStringTag) {
    [ImageBitmap, ImageBitmapRenderingContext, OffscreenCanvas, OffscreenCanvasRenderingContext2D].forEach(function (C) {
      Object.defineProperty(C.prototype, Symbol.toStringTag, { value: C.name, configurable: true });
    });
  }
  function markFrame(canvas) {
    var state = offscreens.get(canvas);
    if (state) state.dirty = true;
  }
  function transferable(canvas) {
    var state = offscreens.get(canvas);
    if (!state || state.detached) throw cloneError();
    if (hasContext(canvas)) throw invalidCanvas();
    return state;
  }
  // The page owns each placeholder; a worker sees only a per-transfer token.
  // Do not let a message name a native node or mutate another worker's target.
  if (N.workerPost) {
    var workerOutputs = new Map(), workerInputs = new Map(), transferSeq = 0;
    function validFrame(meta, bytes) {
      var w = meta.width, h = meta.height;
      checkSize(w, h);
      if (w !== (w | 0) || h !== (h | 0) || !(bytes instanceof Uint8Array) || w * h * 4 !== bytes.byteLength) throw cloneError();
    }
    g.__workerGraphics = {
      pack: function (value, transfer, worker) {
        if (value instanceof ImageBitmap) {
          var data = bitmaps.get(value);
          if (!data) throw cloneError();
          return {
            meta: { kind: "bitmap", width: data.width, height: data.height, premultiplied: data.premultiplied },
            bytes: data.bytes,
            detach: transfer ? function () { bitmaps.delete(value); } : undefined
          };
        }
        if (!offscreens.has(value)) return null;
        if (!transfer) throw cloneError();
        var state = transferable(value);
        var token = state.placeholder ? ++transferSeq : state.token || 0;
        return {
          meta: { kind: "offscreen", width: value.width, height: value.height, token: token },
          detach: function () {
            state.detached = true; state.lease = null;
            if (state.placeholder) workerInputs.set(token, { worker: worker, canvas: state.placeholder });
            if (state.token) workerOutputs.delete(state.token);
          }
        };
      },
      unpack: function (meta, bytes, worker) {
        if (meta.kind === "bitmap") {
          validFrame(meta, bytes);
          return makeBitmap({ width: meta.width, height: meta.height, bytes: bytes }, !!meta.premultiplied);
        }
        if (meta.kind !== "offscreen") throw cloneError();
        // An unbound controller can be posted back. Restore the owner-side
        // surface only for the same worker that received the original token.
        if (worker && meta.token) {
          var slot = workerInputs.get(meta.token);
          if (!slot || slot.worker !== worker) throw cloneError();
          var returned = makeOffscreen(extent(meta.width), extent(meta.height), slot.canvas);
          workerInputs.delete(meta.token);
          if (slot.canvas.width !== returned.width) setAttr(slot.canvas, "width", String(returned.width));
          if (slot.canvas.height !== returned.height) setAttr(slot.canvas, "height", String(returned.height));
          return returned;
        }
        var canvas = new OffscreenCanvas(meta.width, meta.height);
        if (meta.token) {
          offscreens.get(canvas).token = meta.token;
          workerOutputs.set(meta.token, canvas);
        }
        return canvas;
      },
      present: function () {
        var frames = [];
        workerOutputs.forEach(function (canvas, token) {
          var state = live(canvas), frame;
          if (canvas._gl) {
            if (glBridge.isLost(canvas)) return;
            var bytes;
            try { bytes = N.glWorkerFrame(canvas._id, token); } catch (e) { if (!glBridge.lostBy(canvas, e)) throw e; }
            if (bytes == null) return;
            frame = { bytes: bytes, width: canvas.width, height: canvas.height };
          } else {
            if (!state.dirty) return;
            frame = canvasData(canvas);
          }
          state.dirty = false;
          frames.push({ meta: { token: token, width: frame.width, height: frame.height }, bytes: frame.bytes });
        });
        return frames;
      },
      apply: function (meta, bytes, worker) {
        var slot = workerInputs.get(meta.token);
        if (!slot || slot.worker !== worker) return;
        if (bytes !== null) validFrame(meta, bytes);
        var canvas = slot.canvas;
        if (canvas.width !== meta.width) setAttr(canvas, "width", String(meta.width));
        if (canvas.height !== meta.height) setAttr(canvas, "height", String(meta.height));
        if (bytes === null) N.glAttachDelivery(canvas._id);
        else {
          if (N.glClearDelivery) N.glClearDelivery(canvas._id);
          N.canvasReplace(canvas._id, meta.width, meta.height, bytes, true);
        }
      },
      release: function (worker) {
        workerInputs.forEach(function (slot, token) { if (slot.worker === worker) workerInputs.delete(token); });
      }
    };
  }

  htmlClass("HTMLVideoElement", ["video"], function (p) { p.play = function () { N.fail("video"); return Promise.reject(DOMException("video", "NotSupportedError")); }; p.pause = function () {}; });
  htmlClass("HTMLAudioElement", ["audio"], function (p) { p.play = function () { return Promise.reject(DOMException("audio", "NotSupportedError")); }; p.pause = function () {}; p.load = function () {}; });
  htmlClass("HTMLIFrameElement", ["iframe"], function (p) { getters(p, { contentWindow: function () { N.fail("iframe"); return null; }, contentDocument: function () { return null; } }); });
  htmlClass("HTMLTemplateElement", ["template"], function (p) { getters(p, { content: function () { return wrap(N.template(this._id)); } }); });
  htmlClass("HTMLDetailsElement", ["details"], function (p) { reflect(p, ["open"], { kind: "bool" }); });
  htmlClass("HTMLDialogElement", ["dialog"], function (p) {
    reflect(p, ["open"], { kind: "bool" });
    reflect(p, ["returnValue"]);
    p.show = function () { setAttr(this, "open", ""); };
    p.showModal = function () { setAttr(this, "open", ""); };
    p.close = function (v) { if (v !== undefined) this.returnValue = v; removeAttr(this, "open"); fireSimple(this, "close", false, false); };
  });
  htmlClass("HTMLLabelElement", ["label"], function (p) { reflect(p, ["htmlFor"], { attr: { htmlFor: "for" } }); getters(p, { control: function () { return labelControl(this); } }); });
  htmlClass("HTMLProgressElement", ["progress"], function (p) { reflect(p, ["value", "max"], { kind: "num" }); });
  htmlClass("HTMLMeterElement", ["meter"], function (p) { reflect(p, ["value", "min", "max", "low", "high", "optimum"], { kind: "num" }); });
  function formOf(el) { var f = N.attr(el._id, "form"); return f ? document.getElementById(f) : el.closest("form"); }
  function formControl(p) {
    reflect(p, ["name", "type", "placeholder", "autocomplete", "pattern", "min", "max", "step", "accept", "inputMode"]);
    reflect(p, ["disabled", "required", "readOnly", "multiple", "autofocus"], { kind: "bool", attr: { readOnly: "readonly" } });
    reflect(p, ["maxLength", "minLength", "size", "rows", "cols"], { kind: "num", def: -1 });
    getters(p, {
      form: function () { return formOf(this); },
      validity: function () { return { valid: true, valueMissing: false, typeMismatch: false, patternMismatch: false, tooLong: false, tooShort: false, rangeUnderflow: false, rangeOverflow: false, stepMismatch: false, badInput: false, customError: false }; },
      validationMessage: function () { return ""; },
      willValidate: function () { return true; },
      labels: function () { var id = this.id, out = id ? wrapAll(N.qsa(N.root(), 'label[for="' + id.replace(/"/g, '\\"') + '"]')) : []; var l = this.closest("label"); if (l) out.push(l); return out; }
    });
    p.checkValidity = p.reportValidity = function () { return true; };
    p.setCustomValidity = function () {};
    p.select = function () {};
    p.setSelectionRange = function () {};
  }
  function inputType(el) { return (N.attr(el._id, "type") || "text").toLowerCase(); }
  htmlClass("HTMLInputElement", ["input"], function (p) {
    formControl(p);
    getters(p, {
      type: [function () { return inputType(this); }, function (v) { setAttr(this, "type", v); }],
      value: [function () { var v = N.value(this._id); var t = inputType(this); if (v == null) return t === "checkbox" || t === "radio" ? "on" : ""; return v; }, function (v) { N.setValue(this._id, v == null ? "" : String(v)); }],
      defaultValue: [function () { return N.attr(this._id, "value") || ""; }, function (v) { setAttr(this, "value", v); }],
      valueAsNumber: [function () { var v = parseFloat(this.value); return v; }, function (v) { this.value = String(v); }],
      checked: [function () { var c = N.checked(this._id); return c == null ? N.attr(this._id, "checked") != null : c; }, function (v) { N.setChecked(this._id, !!v); }],
      defaultChecked: [function () { return N.attr(this._id, "checked") != null; }, function (v) { if (v) setAttr(this, "checked", ""); else removeAttr(this, "checked"); }],
      indeterminate: [function () { return !!this._ind; }, function (v) { this._ind = !!v; }],
      files: function () { return []; },
      selectionStart: function () { return this.value.length; },
      selectionEnd: function () { return this.value.length; }
    });
    p.stepUp = function (n) { this.value = String((parseFloat(this.value) || 0) + (n || 1) * (parseFloat(this.step) || 1)); };
    p.stepDown = function (n) { this.stepUp(-(n || 1)); };
    p.showPicker = function () {};
  });
  htmlClass("HTMLTextAreaElement", ["textarea"], function (p) {
    formControl(p);
    getters(p, {
      value: [function () { var v = N.value(this._id); return v == null ? this.textContent : v; }, function (v) { N.setValue(this._id, v == null ? "" : String(v)); }],
      defaultValue: [function () { return this.textContent; }, function (v) { this.textContent = v; }],
      type: function () { return "textarea"; },
      textLength: function () { return this.value.length; }
    });
  });
  function options(sel) { return wrapAll(N.qsa(sel._id, "option")); }
  function selectedIndex(sel) { var o = options(sel); for (var i = 0; i < o.length; i++) if (N.attr(o[i]._id, "selected") != null) return i; if (sel.multiple) return -1; for (var j = 0; j < o.length; j++) if (!o[j].disabled) return j; return -1; }
  function setSelected(sel, idx) { var o = options(sel); for (var i = 0; i < o.length; i++) { if (i === idx) setAttr(o[i], "selected", ""); else if (N.attr(o[i]._id, "selected") != null) removeAttr(o[i], "selected"); } }
  htmlClass("HTMLSelectElement", ["select"], function (p) {
    formControl(p);
    getters(p, {
      options: function () { var o = collection(options(this)); var s = this; Object.defineProperty(o, "selectedIndex", { get: function () { return selectedIndex(s); }, set: function (v) { setSelected(s, v); } }); o.add = function (opt) { s.appendChild(opt); }; o.remove = function (i) { var x = options(s)[i]; if (x) x.remove(); }; return o; },
      selectedIndex: [function () { return selectedIndex(this); }, function (v) { setSelected(this, +v); }],
      value: [function () { var o = options(this)[selectedIndex(this)]; return o ? o.value : ""; }, function (v) { var o = options(this); for (var i = 0; i < o.length; i++) if (o[i].value === String(v)) return setSelected(this, i); setSelected(this, -1); }],
      selectedOptions: function () { var o = options(this)[selectedIndex(this)]; return collection(o ? [o] : []); },
      length: function () { return options(this).length; },
      type: function () { return this.multiple ? "select-multiple" : "select-one"; }
    });
    p.add = function (o, before) { this.insertBefore(o, before || null); };
    p.item = function (i) { return options(this)[i] || null; };
  });
  htmlClass("HTMLOptionElement", ["option"], function (p) {
    reflect(p, ["label"]);
    reflect(p, ["disabled", "defaultSelected"], { kind: "bool", attr: { defaultSelected: "selected" } });
    getters(p, {
      value: [function () { var v = N.attr(this._id, "value"); return v == null ? this.textContent.trim() : v; }, function (v) { setAttr(this, "value", v); }],
      text: [function () { return this.textContent; }, function (v) { this.textContent = v; }],
      selected: [function () { var s = this.closest("select"); return s ? options(s)[selectedIndex(s)] === this : N.attr(this._id, "selected") != null; }, function (v) { var s = this.closest("select"); if (s) { if (v) setSelected(s, options(s).indexOf(this)); } else if (v) setAttr(this, "selected", ""); }],
      index: function () { var s = this.closest("select"); return s ? options(s).indexOf(this) : 0; }
    });
  });
  g.Option = function (text, value, ds, sel) { var o = document.createElement("option"); if (text != null) o.text = text; if (value != null) o.value = value; if (sel) o.selected = true; return o; };
  htmlClass("HTMLButtonElement", ["button"], function (p) {
    formControl(p);
    getters(p, { type: [function () { var t = (N.attr(this._id, "type") || "submit").toLowerCase(); return t === "button" || t === "reset" ? t : "submit"; }, function (v) { setAttr(this, "type", v); }], value: [function () { return N.attr(this._id, "value") || ""; }, function (v) { setAttr(this, "value", v); }] });
  });
  htmlClass("HTMLFieldSetElement", ["fieldset"], function (p) { reflect(p, ["disabled"], { kind: "bool" }); });
  htmlClass("HTMLOutputElement", ["output"], function (p) { getters(p, { value: [function () { return this.textContent; }, function (v) { this.textContent = v; }] }); });
  htmlClass("HTMLFormElement", ["form"], function (p) {
    reflect(p, ["name", "method", "target", "enctype"]);
    reflect(p, ["action"], { kind: "url" });
    reflect(p, ["noValidate"], { kind: "bool", attr: { noValidate: "novalidate" } });
    getters(p, { elements: function () { return collection(wrapAll(N.qsa(this._id, "input,select,textarea,button,fieldset,output"))); }, length: function () { return this.elements.length; } });
    p.submit = function () { submitForm(this, null, false); };
    p.requestSubmit = function (s) { submitForm(this, s || null, true); };
    p.reset = function () { if (!fireSimple(this, "reset", true, true)) return; this.elements.forEach(function (e) { if (e._tag === "input") { var t = inputType(e); if (t === "checkbox" || t === "radio") N.setChecked(e._id, N.attr(e._id, "checked") != null); else N.setValue(e._id, N.attr(e._id, "value") || ""); } else if (e._tag === "textarea") N.setValue(e._id, e.textContent); }); };
    p.checkValidity = p.reportValidity = function () { return true; };
  });
  function submitForm(form, submitter, events) {
    if (events && !fireSimple(form, "submit", true, true, g.SubmitEvent, { submitter: submitter })) return false;
    var action = N.attr(form._id, "action");
    if (action != null && action !== "" && !/^javascript:/i.test(action)) N.navigate(action);
    return true;
  }
  function labelControl(l) { var f = N.attr(l._id, "for"); if (f) return document.getElementById(f); return l.querySelector("input,select,textarea,button"); }

  var customs = new Map();
  var customElements = {
    define: function (name, C) {
      customs.set(name, C);
      var ids = N.qsa(N.root(), name);
      for (var i = 0; i < ids.length; i++) upgrade(ids[i], C);
    },
    get: function (n) { return customs.get(n); },
    whenDefined: function (n) { return Promise.resolve(customs.get(n)); },
    upgrade: function () {},
    _get: function (n) { var C = customs.get(n); return C ? { prototype: C.prototype } : null; }
  };
  function upgrade(id, C) {
    var w = nodes.get(id);
    if (w) Object.setPrototypeOf(w, C.prototype); else w = wrap(id);
    if (typeof w.connectedCallback === "function") { try { w.connectedCallback(); } catch (e) { report(e); } }
  }
  g.customElements = customElements;

  // Activation behaviour for element.click(), which Blitz's own click handling doesn't see.
  function activate(el) {
    var input = el._tag === "input" ? inputType(el) : "";
    var toggles = input === "checkbox" || input === "radio";
    var old = toggles ? el.checked : false;
    if (toggles) N.setChecked(el._id, input === "radio" ? true : !old);
    var ok = fireSimple(el, "click", true, true, MouseEvent, { detail: 1, view: g });
    if (toggles) {
      if (!ok) N.setChecked(el._id, old);
      else if (el.checked !== old) { fireSimple(el, "input", true, false); fireSimple(el, "change", true, false); }
      return;
    }
    if (!ok) return;
    var a = el.closest("a[href]");
    if (a) { followLink(a); return; }
    var btn = el.closest("button,input[type=submit],input[type=image]");
    if (btn && (btn._tag !== "button" || btn.type === "submit") && !btn.disabled) { var f = formOf(btn); if (f) submitForm(f, btn, true); return; }
    var lab = el.closest("label");
    if (lab) { var c = labelControl(lab); if (c && c !== el) activate(c); return; }
    var sum = el.closest("summary");
    if (sum && sum.parentNode && sum.parentNode._tag === "details") sum.parentNode.toggleAttribute("open");
  }
  function followLink(a) {
    var href = N.attr(a._id, "href");
    if (href == null) return;
    if (/^javascript:/i.test(href)) { runJsUrl(href); return; }
    N.navigate(href);
  }
  function runJsUrl(href) { try { (0, eval)(decodeURIComponent(href.slice(11))); } catch (e) { report(e); } }

  // ---------- document ----------
  function Document() { throw new TypeError("Illegal constructor"); }
  Document.prototype = Object.create(Node.prototype);
  Document.prototype.constructor = Document;
  Object.assign(Document.prototype, parentMixin);
  getters(Document.prototype, parentGetters);
  var readyState = "loading", currentScript = null, cookie = {};
  function rootEl() { var k = N.children(N.root()); for (var i = 0; i < k.length; i++) if (N.kind(k[i]) === 1) return wrap(k[i]); return null; }
  function rootChild(tag) { var r = rootEl(); if (!r) return null; var k = elementKids(r); for (var i = 0; i < k.length; i++) if (k[i]._tag === tag) return k[i]; return null; }
  Object.assign(Document.prototype, {
    getElementById: function (id) { return wrap(N.byId(String(id))); },
    getElementsByName: function (n) { return nodeList(wrapAll(N.qsa(N.root(), '[name="' + String(n).replace(/"/g, '\\"') + '"]'))); },
    createElement: function (t) { t = String(t).toLowerCase(); var w = wrap(N.create(1, t)); var C = customs.get(t); if (C) Object.setPrototypeOf(w, C.prototype); return w; },
    createElementNS: function (ns, t) { t = String(t); if (t.indexOf(":") >= 0) t = t.slice(t.indexOf(":") + 1); return wrap(N.create(1, ns === SVG ? "svg:" + t : ns === MATH ? "math:" + t : t.toLowerCase())); },
    createTextNode: function (s) { return wrap(N.create(3, String(s))); },
    createComment: function (s) { return wrap(N.create(8, String(s))); },
    createDocumentFragment: function () { return wrap(N.create(11, "")); },
    createEvent: function (k) { var C = g[k] || g[String(k).replace(/s$/, "")] || Event; var e = new C(""); return e; },
    createRange: function () { return new Range(); },
    createTreeWalker: function (root, what, filter) { return new TreeWalker(root, what == null ? 0xffffffff : what, filter); },
    createNodeIterator: function (root, what, filter) { return new TreeWalker(root, what == null ? 0xffffffff : what, filter); },
    importNode: function (n, deep) { return n.cloneNode(deep); },
    adoptNode: function (n) { if (n.parentNode) n.parentNode.removeChild(n); return n; },
    elementFromPoint: function (x, y) { return wrap(N.hit(+x, +y)); },
    elementsFromPoint: function (x, y) { var e = wrap(N.hit(+x, +y)), out = []; while (e) { out.push(e); e = e.parentElement; } return out; },
    hasFocus: function () { return true; },
    execCommand: function (cmd) { return false; },
    queryCommandSupported: function () { return false; },
    getSelection: function () { return g.getSelection(); },
    open: function () { unsupported("document.open"); },
    write: function () { unsupported("document.write"); },
    writeln: function () { unsupported("document.write"); },
    close: function () {},
    startViewTransition: function (cb) { var p = Promise.resolve().then(function () { if (cb) return cb(); }); return { finished: p, ready: p, updateCallbackDone: p, skipTransition: function () {} }; }
  });
  getters(Document.prototype, {
    nodeType: function () { return 9; },
    nodeName: function () { return "#document"; },
    documentElement: rootEl,
    scrollingElement: rootEl,
    head: function () { return rootChild("head"); },
    body: function () { return rootChild("body"); },
    title: [function () { var t = this.querySelector("title"); return t ? t.textContent.trim() : ""; }, function (v) { var t = this.querySelector("title"); if (!t) { t = this.createElement("title"); if (this.head) this.head.appendChild(t); } t.textContent = v; }],
    readyState: function () { return readyState; },
    currentScript: function () { return currentScript; },
    activeElement: function () { return wrap(N.active()) || this.body; },
    defaultView: function () { return g; },
    location: [function () { return location; }, function (v) { location.href = v; }],
    URL: function () { return location.href; },
    documentURI: function () { return location.href; },
    referrer: function () { return ""; },
    domain: function () { return location.hostname; },
    cookie: [function () { return Object.keys(cookie).map(function (k) { return k + "=" + cookie[k]; }).join("; "); }, function (v) { var kv = String(v).split(";")[0]; var i = kv.indexOf("="); if (i > 0) cookie[kv.slice(0, i).trim()] = kv.slice(i + 1).trim(); }],
    hidden: function () { return !visible; },
    visibilityState: function () { return visible ? "visible" : "hidden"; },
    compatMode: function () { return "CSS1Compat"; },
    characterSet: function () { return "UTF-8"; },
    charset: function () { return "UTF-8"; },
    contentType: function () { return "text/html"; },
    dir: [function () { var r = rootEl(); return r ? r.dir : ""; }, function (v) { var r = rootEl(); if (r) r.dir = v; }],
    images: function () { return collection(wrapAll(N.qsa(N.root(), "img"))); },
    links: function () { return collection(wrapAll(N.qsa(N.root(), "a[href],area[href]"))); },
    forms: function () { return collection(wrapAll(N.qsa(N.root(), "form"))); },
    scripts: function () { return collection(wrapAll(N.qsa(N.root(), "script"))); },
    styleSheets: function () { return []; },
    fonts: function () { return fonts; },
    implementation: function () { return { hasFeature: function () { return true; }, createHTMLDocument: function () { unsupported("createHTMLDocument"); } }; },
    fullscreenElement: function () { return null; },
    pointerLockElement: function () { return null; },
    doctype: function () { return null; }
  });
  defineHandlers(Document.prototype);
  getters(Document.prototype, { onreadystatechange: handlerProp("readystatechange"), onvisibilitychange: handlerProp("visibilitychange"), onDOMContentLoaded: handlerProp("DOMContentLoaded") });
  var fonts = { ready: Promise.resolve(), status: "loaded", load: function () { return Promise.resolve([]); }, check: function () { return true; }, add: function () {}, delete: function () {}, forEach: function () {}, addEventListener: function () {}, removeEventListener: function () {} };
  // Web fonts load with the document: `ready` and `load()` settle once nothing is loading (or after 3 s).
  function settled() { return new Promise(function (res) { var t0 = Date.now(); (function poll() { if (N.pendingLoads() === 0 || Date.now() - t0 > 3000) res(fonts); else g.setTimeout(poll, 16); })(); }); }
  Object.defineProperty(fonts, "ready", { get: function () { return settled(); }, configurable: true });
  fonts.load = function () { return settled().then(function () { return []; }); };
  g.Document = Document; g.HTMLDocument = Document;
  var document = wrap(N.root());
  g.document = document;
  // Elements with an id are globals in browsers (`chat.appendChild(...)`); scripts' own globals win.
  (function () {
    var ids = N.qsa(N.root(), "[id]");
    for (var i = 0; i < ids.length; i++) {
      var id = N.attr(ids[i], "id");
      if (!id || !/^[A-Za-z_$][\w$]*$/.test(id) || id in g) continue;
      (function (id) { Object.defineProperty(g, id, { configurable: true, enumerable: false, get: function () { return document.getElementById(id); }, set: function (v) { Object.defineProperty(g, id, { value: v, writable: true, configurable: true, enumerable: true }); } }); })(id);
    }
  })();

  function TreeWalker(root, what, filter) { this.root = root; this.whatToShow = what; this.filter = filter || null; this.currentNode = root; this._list = null; this._i = 0; }
  TreeWalker.prototype._all = function () {
    if (this._list) return this._list;
    var out = [], self = this;
    (function walk(n) { var kids = n.childNodes; for (var i = 0; i < kids.length; i++) { var c = kids[i]; var bit = 1 << (c.nodeType - 1); var ok = self.whatToShow & bit; if (ok && self.filter) { var f = typeof self.filter === "function" ? self.filter(c) : self.filter.acceptNode(c); ok = f === 1; if (f === 2) continue; } if (ok) out.push(c); walk(c); } })(this.root);
    return (this._list = out);
  };
  TreeWalker.prototype.nextNode = function () { var l = this._all(); var i = this.currentNode === this.root ? 0 : l.indexOf(this.currentNode) + 1; var n = l[i] || null; if (n) this.currentNode = n; return n; };
  TreeWalker.prototype.previousNode = function () { var l = this._all(); var i = l.indexOf(this.currentNode) - 1; var n = i >= 0 ? l[i] : null; if (n) this.currentNode = n; return n; };
  TreeWalker.prototype.parentNode = function () { var p = this.currentNode.parentNode; if (p && p !== this.root && this.root.contains(p)) { this.currentNode = p; return p; } return null; };
  TreeWalker.prototype.firstChild = function () { var c = this.currentNode.firstChild; if (c) this.currentNode = c; return c; };
  TreeWalker.prototype.nextSibling = function () { var c = this.currentNode.nextSibling; if (c) this.currentNode = c; return c; };
  g.NodeFilter = { FILTER_ACCEPT: 1, FILTER_REJECT: 2, FILTER_SKIP: 3, SHOW_ALL: 0xffffffff, SHOW_ELEMENT: 1, SHOW_TEXT: 4, SHOW_COMMENT: 128 };
  function Range() { this.startContainer = null; this.startOffset = 0; this.endContainer = null; this.endOffset = 0; this.collapsed = true; }
  Range.prototype = {
    selectNode: function (n) { this._n = n; }, selectNodeContents: function (n) { this._n = n; }, setStart: function (n, o) { this.startContainer = n; this.startOffset = o; }, setEnd: function (n, o) { this.endContainer = n; this.endOffset = o; },
    collapse: function () {}, getBoundingClientRect: function () { return this._n && this._n.getBoundingClientRect ? this._n.getBoundingClientRect() : new DOMRect(); }, getClientRects: function () { return []; },
    createContextualFragment: function (html) { var t = document.createElement("template"); t.innerHTML = html; return t.content; }, cloneContents: function () { return document.createDocumentFragment(); }, deleteContents: function () {}, toString: function () { return this._n ? this._n.textContent : ""; }, detach: function () {}
  };
  g.Range = Range;
  g.getSelection = function () { return { rangeCount: 0, isCollapsed: true, toString: function () { return ""; }, removeAllRanges: function () {}, addRange: function () {}, getRangeAt: function () { return new Range(); }, collapse: function () {}, selectAllChildren: function () {} }; };

  // ---------- geometry ----------
  function DOMRect(x, y, w, h) { this.x = x || 0; this.y = y || 0; this.width = w || 0; this.height = h || 0; }
  getters(DOMRect.prototype, { top: function () { return Math.min(this.y, this.y + this.height); }, left: function () { return Math.min(this.x, this.x + this.width); }, right: function () { return Math.max(this.x, this.x + this.width); }, bottom: function () { return Math.max(this.y, this.y + this.height); } });
  DOMRect.prototype.toJSON = function () { return { x: this.x, y: this.y, width: this.width, height: this.height, top: this.top, left: this.left, right: this.right, bottom: this.bottom }; };
  DOMRect.fromRect = function (r) { r = r || {}; return new DOMRect(r.x, r.y, r.width, r.height); };
  g.DOMRect = g.DOMRectReadOnly = DOMRect;
  g.DOMPoint = function (x, y) { this.x = x || 0; this.y = y || 0; this.z = 0; this.w = 1; };
  g.DOMMatrix = function () { this.a = 1; this.b = 0; this.c = 0; this.d = 1; this.e = 0; this.f = 0; this.m41 = 0; this.m42 = 0; this.is2D = true; this.isIdentity = true; };

  // ---------- window ----------
  var win = g;
  win.addEventListener = EventTarget.prototype.addEventListener;
  win.removeEventListener = EventTarget.prototype.removeEventListener;
  win.dispatchEvent = EventTarget.prototype.dispatchEvent;
  win._l = null;
  win.window = win; win.self = win; win.top = win; win.parent = win; win.frames = win; win.globalThis = win;
  win.opener = null; win.frameElement = null; win.closed = false; win.name = "";
  win.isSecureContext = true; win.origin = "null";
  function vp() { return N.viewport(); }
  getters(win, {
    innerWidth: function () { return Math.round(vp()[0]); }, innerHeight: function () { return Math.round(vp()[1]); },
    outerWidth: function () { return Math.round(vp()[0]); }, outerHeight: function () { return Math.round(vp()[1]); },
    scrollX: function () { return vp()[2]; }, scrollY: function () { return vp()[3]; },
    pageXOffset: function () { return vp()[2]; }, pageYOffset: function () { return vp()[3]; },
    screenX: function () { return 0; }, screenY: function () { return 0; }, screenLeft: function () { return 0; }, screenTop: function () { return 0; },
    devicePixelRatio: function () { return vp()[4]; },
    event: function () { return undefined; }
  });
  var winHandlers = {};
  ["load", "resize", "scroll", "hashchange", "popstate", "beforeunload", "unload", "message", "error", "focus", "blur", "keydown", "keyup", "click", "storage", "orientationchange", "pageshow", "pagehide", "DOMContentLoaded", "wheel", "mousemove", "mouseup", "pointerup", "pointermove", "online", "offline", "visibilitychange", "unhandledrejection"].forEach(function (t) { winHandlers["on" + t] = handlerProp(t); });
  getters(win, winHandlers);
  win.screen = { width: 1920, height: 1080, availWidth: 1920, availHeight: 1040, colorDepth: 24, pixelDepth: 24, orientation: { type: "landscape-primary", angle: 0, addEventListener: function () {}, removeEventListener: function () {} } };
  Object.defineProperty(win.screen, "width", { get: function () { return Math.max(1920, Math.round(vp()[0])); } });
  win.scrollTo = win.scroll = function (x, y) { scrollCall(-1, x, y, false); };
  win.scrollBy = function (x, y) { scrollCall(-1, x, y, true); };
  win.getComputedStyle = function (el, pseudo) { return computedStyle(el, pseudo); };
  win.alert = function () {}; win.confirm = function () { return false; }; win.prompt = function () { return null; };
  win.print = function () {}; win.stop = function () {}; win.focus = function () {}; win.blur = function () {}; win.close = function () {};
  win.open = function (u) { if (u) N.navigate(String(u)); return null; };
  win.postMessage = function (data) { setTimeout(function () { fireSimple(win, "message", false, false, g.MessageEvent, { data: data, origin: location.origin, source: win }); }, 0); };
  win.getSelection = g.getSelection;
  win.moveTo = win.resizeTo = win.moveBy = win.resizeBy = function () {};
  win.matchMedia = matchMedia;
  win.CSS = { supports: function (a, b) { return arguments.length > 1 ? N.supports(String(a), String(b)) : N.supports(String(a)); }, escape: cssEscape, registerProperty: function () {} };

  // ---------- media queries ----------
  var mqls = [];
  function mqEval(q) {
    q = String(q).trim().toLowerCase();
    if (!q) return true;
    var v = vp(), w = v[0], h = v[1], dark = v[5] === 1;
    return q.split(",").some(function (part) {
      part = part.trim();
      var neg = false;
      if (/^not\s/.test(part)) { neg = true; part = part.slice(4); }
      part = part.replace(/^only\s+/, "");
      var ok = part.split(/\s+and\s+/).every(function (c) {
        c = c.trim();
        if (c === "all" || c === "screen") return true;
        if (c === "print" || c === "speech") return false;
        var m = /^\(\s*([a-z-]+)\s*(?::\s*([^)]+))?\)$/.exec(c);
        if (!m) return false;
        var f = m[1], val = (m[2] || "").trim();
        function px(s) { var n = parseFloat(s); if (/em$/.test(s)) n *= 16; return n; }
        switch (f) {
          case "min-width": return w >= px(val);
          case "max-width": return w <= px(val);
          case "width": return w === px(val);
          case "min-height": return h >= px(val);
          case "max-height": return h <= px(val);
          case "orientation": return val === (w >= h ? "landscape" : "portrait");
          case "prefers-color-scheme": return val === (dark ? "dark" : "light");
          case "prefers-reduced-motion": return val === "no-preference";
          case "prefers-contrast": return val === "no-preference";
          case "prefers-reduced-transparency": return val === "no-preference";
          case "hover": return val === "" || val === "hover";
          case "any-hover": return val === "" || val === "hover";
          case "pointer": case "any-pointer": return val === "" || val === "fine";
          case "min-resolution": return v[4] * 96 >= parseFloat(val) * (/dppx|x$/.test(val) ? 96 : 1);
          case "max-resolution": return v[4] * 96 <= parseFloat(val) * (/dppx|x$/.test(val) ? 96 : 1);
          case "-webkit-min-device-pixel-ratio": case "min-device-pixel-ratio": return v[4] >= parseFloat(val);
          case "color": return true;
          case "display-mode": return val === "browser";
          case "forced-colors": return val === "none";
          case "scripting": return val === "enabled";
          case "update": return val === "fast";
          default: return false;
        }
      });
      return neg ? !ok : ok;
    });
  }
  function MediaQueryList(q) { EventTarget.call(this); this.media = q; this.matches = mqEval(q); this.onchange = null; }
  MediaQueryList.prototype = Object.create(EventTarget.prototype);
  MediaQueryList.prototype.addListener = function (f) { this.addEventListener("change", f); };
  MediaQueryList.prototype.removeListener = function (f) { this.removeEventListener("change", f); };
  function matchMedia(q) { var m = new MediaQueryList(String(q)); mqls.push(m); return m; }
  g.MediaQueryList = MediaQueryList;
  function mqUpdate() {
    for (var i = 0; i < mqls.length; i++) {
      var m = mqls[i], now = mqEval(m.media);
      if (now !== m.matches) {
        m.matches = now;
        var ev = new Event("change"); ev.matches = now; ev.media = m.media;
        if (typeof m.onchange === "function") { try { m.onchange(ev); } catch (e) { report(e); } }
        dispatch(m, ev);
      }
    }
  }

  // ---------- location / history ----------
  var pushed = null;
  function parseUrl(u, base) {
    var p = N.url(String(u), base == null ? null : String(base));
    return p;
  }
  function urlParts(proto, get, set) {
    var names = ["protocol", "username", "password", "host", "hostname", "port", "pathname", "search", "hash", "origin"];
    names.forEach(function (n, i) {
      Object.defineProperty(proto, n, {
        configurable: true,
        get: function () { var s = get.call(this); if (!s) return ""; try { return parseUrl(s)[i + 1]; } catch (e) { return ""; } },
        set: n === "origin" ? undefined : function (v) { var u = new URL(get.call(this)); u[n] = v; set.call(this, u.href); }
      });
    });
  }
  var location = {
    assign: function (u) { navigateTo(String(u)); },
    replace: function (u) { navigateTo(String(u)); },
    reload: function () {},
    toString: function () { return this.href; },
    ancestorOrigins: []
  };
  function currentHref() { return pushed || N.href(); }
  function navigateTo(u) {
    var target = N.resolveUrl(u), cur = currentHref();
    if (target.split("#")[0] === cur.split("#")[0]) {
      var old = cur;
      pushed = target;
      N.navigate(target);
      if (target !== old) fireSimple(win, "hashchange", false, false, g.HashChangeEvent, { oldURL: old, newURL: target });
      return;
    }
    N.navigate(target);
  }
  Object.defineProperty(location, "href", { get: currentHref, set: function (v) { navigateTo(String(v)); }, enumerable: true });
  urlParts(location, currentHref, function (v) { navigateTo(v); });
  Object.defineProperty(location, "hash", { get: function () { var h = currentHref(), i = h.indexOf("#"); return i < 0 || i === h.length - 1 ? "" : h.slice(i); }, set: function (v) { v = String(v); navigateTo("#" + (v[0] === "#" ? v.slice(1) : v)); } });
  g.location = location;
  var hstate = null;
  g.history = {
    length: 1, scrollRestoration: "auto",
    pushState: function (s, t, u) { hstate = s === undefined ? null : s; if (u != null) pushed = N.resolveUrl(String(u)); this.length++; },
    replaceState: function (s, t, u) { hstate = s === undefined ? null : s; if (u != null) pushed = N.resolveUrl(String(u)); },
    back: function () {}, forward: function () {}, go: function () {}
  };
  Object.defineProperty(g.history, "state", { get: function () { return hstate; } });

  // ---------- navigator ----------
  g.navigator = {
    userAgent: "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36 Stella",
    appName: "Netscape", appVersion: "5.0", vendor: "Stella", product: "Gecko", platform: "Linux x86_64",
    language: "en-US", languages: ["en-US", "en"], onLine: true, cookieEnabled: true, doNotTrack: null,
    hardwareConcurrency: 4, maxTouchPoints: 0, deviceMemory: 8, pdfViewerEnabled: false, webdriver: false,
    userAgentData: { brands: [], mobile: false, platform: "Linux", getHighEntropyValues: function () { return Promise.resolve({}); } },
    clipboard: { writeText: function (t) { N.clipboard(String(t)); return Promise.resolve(); }, readText: function () { return Promise.resolve(""); }, write: function () { return Promise.resolve(); } },
    sendBeacon: function () { return true; },
    vibrate: function () { return false; },
    share: undefined, canShare: function () { return false; },
    permissions: { query: function () { return Promise.resolve({ state: "denied", addEventListener: function () {} }); } },
    storage: { estimate: function () { return Promise.resolve({ quota: 0, usage: 0 }); }, persist: function () { return Promise.resolve(false); } },
    mediaDevices: undefined, serviceWorker: undefined, geolocation: undefined
  };

  // ---------- storage ----------
  function Storage(which) { this._w = which; }
  Storage.prototype = {
    getItem: function (k) { return N.storage(this._w, "get", String(k)); },
    setItem: function (k, v) { N.storage(this._w, "set", String(k), String(v)); },
    removeItem: function (k) { N.storage(this._w, "remove", String(k)); },
    clear: function () { N.storage(this._w, "clear"); },
    key: function (i) { return N.storage(this._w, "keys")[i] || null; }
  };
  getters(Storage.prototype, { length: function () { return N.storage(this._w, "keys").length; } });
  function storage(w) {
    var s = new Storage(w);
    if (!hasProxy) return s;
    return new Proxy(s, {
      get: function (t, k) { if (typeof k !== "string" || k in t) { var v = t[k]; return typeof v === "function" ? v.bind(t) : v; } var x = t.getItem(k); return x === null ? undefined : x; },
      set: function (t, k, v) { if (typeof k === "string" && !(k in Storage.prototype)) t.setItem(k, v); else t[k] = v; return true; },
      deleteProperty: function (t, k) { t.removeItem(k); return true; },
      ownKeys: function (t) { return N.storage(w, "keys"); },
      getOwnPropertyDescriptor: function (t, k) { var x = t.getItem(k); return x === null ? undefined : { value: x, enumerable: true, configurable: true, writable: true }; }
    });
  }
  g.Storage = Storage;
  g.localStorage = storage(0);
  g.sessionStorage = storage(1);

  // ---------- timers ----------
  // HTML's clamp: a timer five or more deep in timers that started timers waits at least 4 ms, and so does every
  // interval, so a page that animates with setTimeout(f, 0) runs its script at most 250 times a second (what it changes
  // is drawn at the display's next frame either way). Timers don't run while the page isn't on screen.
  (function () {
    var setT = g.setTimeout, setI = g.setInterval, nest = 0;
    function nested(fn, args, level) { return function () { var was = nest; nest = level; try { return fn.apply(g, args); } finally { nest = was; } }; }
    g.setTimeout = function (fn, ms) {
      if (typeof fn !== "function") return setT.apply(g, arguments);
      var level = nest + 1; ms = +ms || 0;
      if (level > 5 && ms < 4) ms = 4;
      return setT(nested(fn, Array.prototype.slice.call(arguments, 2), level), ms);
    };
    g.setInterval = function (fn, ms) {
      if (typeof fn !== "function") return setI.apply(g, arguments);
      ms = +ms || 0;
      return setI(nested(fn, Array.prototype.slice.call(arguments, 2), 6), ms < 4 ? 4 : ms);
    };
  })();

  // ---------- frames and observers ----------
  var rafs = [], rafId = 0;
  g.requestAnimationFrame = function (f) { var id = ++rafId; rafs.push({ id: id, f: f }); N.frames(true); return id; };
  g.cancelAnimationFrame = function (id) { for (var i = 0; i < rafs.length; i++) if (rafs[i].id === id) { rafs.splice(i, 1); break; } };
  g.requestIdleCallback = function (f, o) { return setTimeout(function () { f({ didTimeout: false, timeRemaining: function () { return 10; } }); }, 1); };
  g.cancelIdleCallback = function (id) { clearTimeout(id); };
  var ios = [], ros = [];
  function syncObserving() {
    var intersections = ios.some(function (o) { return o._t.length; });
    N.observing(intersections || ros.some(function (o) { return o._t.length; }), intersections);
  }
  function margins(s) {
    var p = String(s || "0px").trim().split(/\s+/).map(function (x) { return { v: parseFloat(x) || 0, pct: /%$/.test(x) }; });
    while (p.length < 4) p.push(p[p.length === 3 ? 1 : p.length === 2 ? 0 : 0]);
    if (p.length === 4 && String(s || "").trim().split(/\s+/).length === 2) { p[2] = p[0]; p[3] = p[1]; }
    return p;
  }
  function IntersectionObserver(cb, opts) {
    if (typeof cb !== "function") throw new TypeError("callback is not a function");
    opts = opts || {};
    this._cb = cb; this.root = opts.root || null; this.rootMargin = opts.rootMargin || "0px 0px 0px 0px";
    this._m = margins(this.rootMargin);
    var th = opts.threshold == null ? [0] : [].concat(opts.threshold);
    this.thresholds = th.map(Number).sort(function (a, b) { return a - b; });
    this._t = []; this._q = [];
  }
  IntersectionObserver.prototype.observe = function (el) { if (!el || this._t.some(function (t) { return t.el === el; })) return; this._t.push({ el: el, last: -2 }); if (ios.indexOf(this) < 0) ios.push(this); syncObserving(); };
  IntersectionObserver.prototype.unobserve = function (el) { this._t = this._t.filter(function (t) { return t.el !== el; }); syncObserving(); };
  IntersectionObserver.prototype.disconnect = function () { this._t = []; syncObserving(); };
  IntersectionObserver.prototype.takeRecords = function () { var q = this._q; this._q = []; return q; };
  IntersectionObserver.prototype._check = function (now) {
    if (!this._t.length) return;
    var v = vp(), root = this.root ? N.rect(this.root._id) : [0, 0, v[0], v[1]], m = this._m;
    var rw = root[2], rh = root[3];
    function mg(i, size) { return m[i].pct ? m[i].v * size / 100 : m[i].v; }
    var rx0 = root[0] - mg(3, rw), ry0 = root[1] - mg(0, rh), rx1 = root[0] + rw + mg(1, rw), ry1 = root[1] + rh + mg(2, rh);
    var ids = this._t.map(function (t) { return t.el._id; });
    var r = N.rects(ids), entries = [];
    for (var i = 0; i < this._t.length; i++) {
      var t = this._t[i], x = r[i * 4], y = r[i * 4 + 1], w = r[i * 4 + 2], h = r[i * 4 + 3];
      var connected = t.el.isConnected;
      var ix0 = Math.max(x, rx0), iy0 = Math.max(y, ry0), ix1 = Math.min(x + w, rx1), iy1 = Math.min(y + h, ry1);
      var hit = connected && ix1 >= ix0 && iy1 >= iy0 && (w > 0 || h > 0);
      var area = w * h, iarea = hit ? (ix1 - ix0) * (iy1 - iy0) : 0;
      var ratio = hit ? (area > 0 ? iarea / area : 1) : 0;
      var idx = -1;
      if (hit) { idx = 0; for (var k = 0; k < this.thresholds.length; k++) if (ratio >= this.thresholds[k] && (this.thresholds[k] > 0 || ratio > 0 || hit)) idx = k + 1; }
      if (idx !== t.last) {
        var first = t.last === -2;
        t.last = idx;
        var crossed = hit && (this.thresholds[0] === 0 ? true : ratio >= this.thresholds[0]);
        if (first || true) entries.push({ target: t.el, isIntersecting: crossed, intersectionRatio: ratio, time: now, boundingClientRect: new DOMRect(x, y, w, h), intersectionRect: hit ? new DOMRect(ix0, iy0, ix1 - ix0, iy1 - iy0) : new DOMRect(), rootBounds: new DOMRect(rx0, ry0, rx1 - rx0, ry1 - ry0), isVisible: crossed });
      }
    }
    if (entries.length) { try { this._cb(entries, this); } catch (e) { report(e); } }
  };
  g.IntersectionObserver = IntersectionObserver;
  g.IntersectionObserverEntry = function () {};
  function ResizeObserver(cb) { this._cb = cb; this._t = []; }
  ResizeObserver.prototype.observe = function (el) { if (this._t.some(function (t) { return t.el === el; })) return; this._t.push({ el: el, w: -1, h: -1 }); if (ros.indexOf(this) < 0) ros.push(this); syncObserving(); };
  ResizeObserver.prototype.unobserve = function (el) { this._t = this._t.filter(function (t) { return t.el !== el; }); syncObserving(); };
  ResizeObserver.prototype.disconnect = function () { this._t = []; syncObserving(); };
  ResizeObserver.prototype._check = function () {
    if (!this._t.length) return;
    var r = N.rects(this._t.map(function (t) { return t.el._id; })), entries = [];
    for (var i = 0; i < this._t.length; i++) {
      var t = this._t[i], w = r[i * 4 + 2], h = r[i * 4 + 3];
      if (w !== t.w || h !== t.h) {
        t.w = w; t.h = h;
        var size = [{ inlineSize: w, blockSize: h }];
        entries.push({ target: t.el, contentRect: new DOMRect(0, 0, w, h), borderBoxSize: size, contentBoxSize: size, devicePixelContentBoxSize: size });
      }
    }
    if (entries.length) { try { this._cb(entries, this); } catch (e) { report(e); } }
  };
  g.ResizeObserver = ResizeObserver;

  function MutationObserver(cb) { this._cb = cb; this._t = []; this._q = []; this._queued = false; }
  MutationObserver.prototype.observe = function (target, o) {
    o = Object.assign({}, o || {});
    if (o.attributeFilter || o.attributeOldValue) o.attributes = true;
    if (o.characterDataOldValue) o.characterData = true;
    this._t = this._t.filter(function (t) { return t.node !== target; });
    this._t.push({ node: target, o: o });
    if (observers.indexOf(this) < 0) observers.push(this);
  };
  MutationObserver.prototype.disconnect = function () { this._t = []; this._q = []; var i = observers.indexOf(this); if (i >= 0) observers.splice(i, 1); };
  MutationObserver.prototype.takeRecords = function () { var q = this._q; this._q = []; return q; };
  MutationObserver.prototype._note = function (type, target, extra) {
    for (var i = 0; i < this._t.length; i++) {
      var t = this._t[i], o = t.o;
      if (type === "attributes" && !o.attributes) continue;
      if (type === "childList" && !o.childList) continue;
      if (type === "characterData" && !o.characterData) continue;
      if (t.node !== target && !(o.subtree && t.node.contains(target))) continue;
      if (type === "attributes" && o.attributeFilter && o.attributeFilter.indexOf(extra.attributeName) < 0) continue;
      this._q.push({ type: type, target: target, addedNodes: extra.addedNodes || [], removedNodes: extra.removedNodes || [], previousSibling: null, nextSibling: extra.nextSibling || null, attributeName: extra.attributeName || null, attributeNamespace: null, oldValue: o.attributeOldValue || o.characterDataOldValue ? extra.oldValue : null });
      if (!this._queued) { this._queued = true; var self = this; queueMicrotask(function () { self._queued = false; var q = self.takeRecords(); if (q.length) self._cb(q, self); }); }
      return;
    }
  };
  g.MutationObserver = g.WebKitMutationObserver = MutationObserver;

  // ---------- animations ----------
  function animateStub(el, frames, opts) {
    var last = Array.isArray(frames) ? frames[frames.length - 1] : frames ? Object.keys(frames).reduce(function (o, k) { var v = frames[k]; o[k] = Array.isArray(v) ? v[v.length - 1] : v; return o; }, {}) : null;
    var fill = opts && typeof opts === "object" ? opts.fill : null;
    var done;
    var finished = new Promise(function (r) { done = r; });
    var anim = { playState: "running", currentTime: 0, effect: null, id: "", onfinish: null, oncancel: null, finished: finished, ready: Promise.resolve(),
      cancel: function () {}, finish: function () {}, pause: function () {}, play: function () {}, reverse: function () {}, commitStyles: function () { apply(); }, persist: function () {}, updatePlaybackRate: function () {},
      addEventListener: function (t, f) { if (t === "finish") finished.then(function () { f({}); }); }, removeEventListener: function () {} };
    function apply() { if (last) for (var k in last) if (k !== "offset" && k !== "easing" && k !== "composite") el.style[k] = last[k]; }
    var dur = typeof opts === "number" ? opts : opts && opts.duration || 0;
    setTimeout(function () { if (fill === "forwards" || fill === "both") apply(); anim.playState = "finished"; done(anim); if (typeof anim.onfinish === "function") anim.onfinish({}); }, Math.min(+dur || 0, 2000));
    return anim;
  }
  g.Animation = function () {};
  g.KeyframeEffect = function () {};

  // ---------- network ----------
  function Headers(init) { this._h = {}; if (init) { if (init instanceof Headers) init = init._h; if (Array.isArray(init)) init.forEach(function (p) { this.set(p[0], p[1]); }, this); else for (var k in init) this.set(k, init[k]); } }
  Headers.prototype = {
    get: function (k) { var v = this._h[String(k).toLowerCase()]; return v === undefined ? null : v; }, set: function (k, v) { this._h[String(k).toLowerCase()] = String(v); }, append: function (k, v) { var o = this.get(k); this.set(k, o == null ? v : o + ", " + v); },
    has: function (k) { return String(k).toLowerCase() in this._h; }, delete: function (k) { delete this._h[String(k).toLowerCase()]; },
    forEach: function (f, t) { for (var k in this._h) f.call(t, this._h[k], k, this); }, entries: function () { var h = this._h; return Object.keys(h).map(function (k) { return [k, h[k]]; })[Symbol.iterator](); }, keys: function () { return Object.keys(this._h)[Symbol.iterator](); }, values: function () { var h = this._h; return Object.keys(h).map(function (k) { return h[k]; })[Symbol.iterator](); }
  };
  if (typeof Symbol === "function") Headers.prototype[Symbol.iterator] = function () { return this.entries(); };
  g.Headers = Headers;
  function guessType(u) {
    if (/^data:/i.test(u)) return u.slice(5).split(/[;,]/, 1)[0] || "text/plain";
    return /\.json(\?|#|$)/i.test(u) ? "application/json" : /\.(html?)(\?|#|$)/i.test(u) ? "text/html" : /\.css(\?|#|$)/i.test(u) ? "text/css" : /\.m?js(\?|#|$)/i.test(u) ? "text/javascript" : /\.svg(\?|#|$)/i.test(u) ? "image/svg+xml" : "text/plain"; }
  function Response(body, init) {
    init = init || {};
    this._body = body == null ? "" : typeof body === "string" || body instanceof Blob ? body : new Blob([body]);
    this.status = init.status == null ? 200 : init.status; this.statusText = init.statusText || (this.status === 200 ? "OK" : "");
    this.ok = this.status >= 200 && this.status < 300; this.headers = new Headers(init.headers); this.url = init.url || ""; this.type = "basic"; this.redirected = false; this.bodyUsed = false;
  }
  Response.prototype = {
    text: function () { this.bodyUsed = true; return this._body instanceof Blob ? this._body.text() : Promise.resolve(this._body); },
    json: function () { return this.text().then(function (s) { return JSON.parse(s); }); },
    arrayBuffer: function () { this.bodyUsed = true; return this._body instanceof Blob ? this._body.arrayBuffer() : Promise.resolve(new TextEncoder().encode(this._body).buffer); },
    blob: function () { this.bodyUsed = true; return Promise.resolve(new Blob([this._body], { type: this.headers.get("content-type") || this._body.type || "" })); },
    clone: function () { return new Response(this._body, { status: this.status, headers: this.headers, url: this.url }); }
  };
  Response.json = function (d, i) { return new Response(JSON.stringify(d), i); };
  Response.error = function () { return new Response("", { status: 0 }); };
  g.Response = Response;
  function Request(input, init) { this.url = typeof input === "string" ? N.resolveUrl(input) : input.url; init = init || {}; this.method = (init.method || "GET").toUpperCase(); this.headers = new Headers(init.headers); this.signal = init.signal || null; }
  g.Request = Request;
  g.fetch = function (input, init) {
    var url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    var method = (init && init.method) || (input && input.method) || "GET";
    var signal = init && init.signal;
    if (signal && signal.aborted) return Promise.reject(DOMException("The operation was aborted.", "AbortError"));
    return N.fetch(String(url), method).then(function (r) { return new Response(method.toUpperCase() === "HEAD" ? "" : r.body, { status: r.status, url: r.url, headers: { "content-type": guessType(r.url) } }); });
  };
  function XMLHttpRequest() { EventTarget.call(this); this.readyState = 0; this.status = 0; this.statusText = ""; this.responseText = ""; this.response = ""; this.responseType = ""; this.responseURL = ""; this.timeout = 0; this.withCredentials = false; this._h = {}; this.upload = new EventTarget(); }
  XMLHttpRequest.prototype = Object.create(EventTarget.prototype);
  XMLHttpRequest.UNSENT = 0; XMLHttpRequest.OPENED = 1; XMLHttpRequest.HEADERS_RECEIVED = 2; XMLHttpRequest.LOADING = 3; XMLHttpRequest.DONE = 4;
  Object.assign(XMLHttpRequest.prototype, {
    open: function (m, u, async) { if (async === false) unsupported("synchronous XMLHttpRequest"); this._m = m; this._u = u; this._state(1); },
    setRequestHeader: function () {}, overrideMimeType: function () {},
    getResponseHeader: function (k) { return String(k).toLowerCase() === "content-type" ? guessType(this.responseURL) : null; },
    getAllResponseHeaders: function () { return "content-type: " + guessType(this.responseURL) + "\r\n"; },
    abort: function () { this._aborted = true; },
    _state: function (s) { this.readyState = s; var e = new Event("readystatechange"); if (typeof this.onreadystatechange === "function") { try { this.onreadystatechange(e); } catch (x) { report(x); } } dispatch(this, e); },
    _fire: function (t) { var e = new g.ProgressEvent(t); if (typeof this["on" + t] === "function") { try { this["on" + t](e); } catch (x) { report(x); } } dispatch(this, e); },
    send: function () {
      var x = this;
      fireLater(function () { x._fire("loadstart"); });
      N.fetch(String(this._u), this._m || "GET").then(function (r) {
        if (x._aborted) return;
        x.status = r.status; x.statusText = "OK"; x.responseURL = r.url;
        if (x.responseType === "arraybuffer") x.response = r.body.buffer;
        else if (x.responseType === "blob") x.response = new Blob([r.body], { type: guessType(r.url) });
        else {
          x.responseText = new TextDecoder().decode(r.body);
          x.response = x.responseType === "json" ? (function () { try { return JSON.parse(x.responseText); } catch (e) { return null; } })() : x.responseText;
        }
        x._state(2); x._state(3); x._state(4); x._fire("load"); x._fire("loadend");
      }, function () { if (x._aborted) return; x._state(4); x._fire("error"); x._fire("loadend"); });
    }
  });
  function fireLater(f) { Promise.resolve().then(f); }
  g.XMLHttpRequest = XMLHttpRequest;
  g.WebSocket = function () { unsupported("WebSocket"); };
  g.DecompressionStream = function () { unsupported("DecompressionStream"); };
  g.CompressionStream = function () { unsupported("CompressionStream"); };
  g.ReadableStream = g.ReadableStream || function () { unsupported("streams"); };
  g.WebAssembly = g.WebAssembly || { instantiate: function () { unsupported("WebAssembly"); }, compile: function () { unsupported("WebAssembly"); }, instantiateStreaming: function () { unsupported("WebAssembly"); } };
  g.EventSource = function () { unsupported("EventSource"); };
  g.SharedWorker = function () { unsupported("SharedWorker"); };
  var workerEvent;
  g.__installWorker = function (install) {
    delete g.__installWorker;
    workerEvent = install(g, N, fireSimple, getters, handlerProp);
  };
  g.AudioContext = g.webkitAudioContext = function () { unsupported("web audio"); };
  // Leave optional browser features absent when libraries use feature detection.
  g.WebGLRenderingContext = g.WebGL2RenderingContext = function () {};
  g.DOMParser = function () {};
  g.DOMParser.prototype.parseFromString = function (s, type) {
    var host = document.createElement("div");
    host.innerHTML = String(s);
    var d = Object.create(DocumentFragment.prototype);
    d._id = host._id; d._l = null;
    d.body = host; d.documentElement = host; d.head = null;
    d.getElementById = function (id) { return host.querySelector("#" + cssEscape(id)); };
    return d;
  };
  g.XMLSerializer = function () {};
  g.XMLSerializer.prototype.serializeToString = function (n) { return n.outerHTML || n.textContent; };

  function AbortSignal() { EventTarget.call(this); this.aborted = false; this.reason = undefined; this.onabort = null; }
  AbortSignal.prototype = Object.create(EventTarget.prototype);
  AbortSignal.prototype.throwIfAborted = function () { if (this.aborted) throw this.reason; };
  AbortSignal.abort = function (r) { var s = new AbortSignal(); s.aborted = true; s.reason = r; return s; };
  AbortSignal.timeout = function (ms) { var c = new AbortController(); setTimeout(function () { c.abort(DOMException("timeout", "TimeoutError")); }, ms); return c.signal; };
  function AbortController() { this.signal = new AbortSignal(); }
  AbortController.prototype.abort = function (r) { var s = this.signal; if (s.aborted) return; s.aborted = true; s.reason = r === undefined ? DOMException("The operation was aborted.", "AbortError") : r; var e = new Event("abort"); if (typeof s.onabort === "function") s.onabort(e); dispatch(s, e); };
  g.AbortSignal = AbortSignal; g.AbortController = AbortController;

  // Retain bytes, not a UTF-8 round trip: canvas PNGs and encoded image blobs
  // routinely contain arbitrary binary data, including invalid UTF-8.
  function Blob(parts, o) {
    var length = 0;
    var chunks = Array.from(parts || []).map(function (part) {
      var bytes = part instanceof Blob ? part._bytes : part instanceof ArrayBuffer ? new Uint8Array(part)
        : ArrayBuffer.isView(part) ? new Uint8Array(part.buffer, part.byteOffset, part.byteLength) : new TextEncoder().encode(String(part));
      length += bytes.length;
      return bytes;
    });
    var data = this._bytes = new Uint8Array(length), offset = 0;
    chunks.forEach(function (bytes) { data.set(bytes, offset); offset += bytes.length; });
    this.size = length; this.type = String(o && o.type || "").toLowerCase();
  }
  getters(Blob.prototype, { _s: function () { return new TextDecoder().decode(this._bytes); } });
  Blob.prototype.text = function () { return Promise.resolve(this._s); };
  Blob.prototype.arrayBuffer = function () { return Promise.resolve(this._bytes.slice().buffer); };
  Blob.prototype.slice = function (a, b, t) { return new Blob([this._bytes.subarray(a, b)], { type: t }); };
  g.Blob = Blob;
  g.File = function (parts, name, o) { Blob.call(this, parts, o); this.name = name; this.lastModified = Date.now(); };
  g.File.prototype = Object.create(Blob.prototype);
  g.FileReader = function () { EventTarget.call(this); this.result = null; this.readyState = 0; };
  g.FileReader.prototype = Object.create(EventTarget.prototype);
  g.FileReader.prototype.readAsText = function (b) { var r = this; setTimeout(function () { r.result = b._s; r.readyState = 2; var e = new Event("load"); if (r.onload) r.onload(e); dispatch(r, e); if (r.onloadend) r.onloadend(e); }, 0); };
  g.FileReader.prototype.readAsDataURL = function (b) { var r = this; setTimeout(function () { r.result = "data:" + (b.type || "text/plain") + ";base64," + b64(b._bytes); var e = new Event("load"); if (r.onload) r.onload(e); dispatch(r, e); }, 0); };
  g.FormData = function (form) {
    this._d = [];
    if (form && form.elements) form.elements.forEach(function (e) { var n = e.name; if (!n || e.disabled) return; var t = e.type; if ((t === "checkbox" || t === "radio") && !e.checked) return; if (t === "submit" || t === "button") return; this._d.push([n, e.value]); }, this);
  };
  g.FormData.prototype = {
    append: function (k, v) { this._d.push([k, String(v)]); }, set: function (k, v) { this.delete(k); this.append(k, v); }, get: function (k) { for (var i = 0; i < this._d.length; i++) if (this._d[i][0] === k) return this._d[i][1]; return null; },
    getAll: function (k) { return this._d.filter(function (p) { return p[0] === k; }).map(function (p) { return p[1]; }); }, has: function (k) { return this.get(k) !== null; }, delete: function (k) { this._d = this._d.filter(function (p) { return p[0] !== k; }); },
    entries: function () { return this._d.slice()[Symbol.iterator](); }, keys: function () { return this._d.map(function (p) { return p[0]; })[Symbol.iterator](); }, values: function () { return this._d.map(function (p) { return p[1]; })[Symbol.iterator](); }, forEach: function (f, t) { this._d.forEach(function (p) { f.call(t, p[1], p[0], this); }, this); }
  };
  if (typeof Symbol === "function") g.FormData.prototype[Symbol.iterator] = function () { return this.entries(); };

  // ---------- URL ----------
  function URL(u, base) {
    if (u instanceof URL) u = u.href;
    var p = N.url(String(u), base === undefined || base === null ? null : String(base instanceof URL ? base.href : base));
    this._set(p);
  }
  URL.prototype._set = function (p) {
    this._href = p[0];
    var self = this;
    this.searchParams = new URLSearchParams(p[8]);
    this.searchParams._url = self;
  };
  var URL_FIELDS = ["protocol", "username", "password", "host", "hostname", "port", "pathname", "search", "hash", "origin"];
  URL_FIELDS.forEach(function (n, i) {
    Object.defineProperty(URL.prototype, n, {
      get: function () { return N.url(this._href, null)[i + 1]; },
      set: n === "origin" ? undefined : function (v) { this._set(N.urlSet(this._href, n, String(v))); }
    });
  });
  Object.defineProperty(URL.prototype, "href", { get: function () { return this._href; }, set: function (v) { this._set(N.url(String(v), null)); } });
  URL.prototype.toString = URL.prototype.toJSON = function () { return this._href; };
  URL.canParse = function (u, b) { try { new URL(u, b); return true; } catch (e) { return false; } };
  URL.parse = function (u, b) { try { return new URL(u, b); } catch (e) { return null; } };
  URL.createObjectURL = function (b) { return "data:" + (b.type || "text/plain") + ";base64," + b64(b._bytes); };
  URL.revokeObjectURL = function () {};
  g.URL = g.webkitURL = URL;
  function URLSearchParams(init) {
    this._p = []; this._url = null;
    if (init == null) return;
    if (typeof init === "object") { if (init instanceof URLSearchParams) init = init._p; if (Array.isArray(init)) this._p = init.map(function (p) { return [String(p[0]), String(p[1])]; }); else for (var k in init) this._p.push([k, String(init[k])]); return; }
    var s = String(init); if (s[0] === "?") s = s.slice(1);
    var dec = function (x) { try { return decodeURIComponent(x.replace(/\+/g, " ")); } catch (e) { return x; } };
    if (s) s.split("&").forEach(function (kv) { if (!kv) return; var i = kv.indexOf("="); this._p.push(i < 0 ? [dec(kv), ""] : [dec(kv.slice(0, i)), dec(kv.slice(i + 1))]); }, this);
  }
  function enc(s) { return encodeURIComponent(s).replace(/%20/g, "+").replace(/[!'()~]/g, function (c) { return "%" + c.charCodeAt(0).toString(16).toUpperCase(); }); }
  URLSearchParams.prototype = {
    _sync: function () { if (this._url) { var s = this.toString(); this._url._set(N.urlSet(this._url._href, "search", s ? "?" + s : "")); this._url.searchParams = this; } },
    append: function (k, v) { this._p.push([String(k), String(v)]); this._sync(); },
    delete: function (k) { this._p = this._p.filter(function (p) { return p[0] !== String(k); }); this._sync(); },
    get: function (k) { for (var i = 0; i < this._p.length; i++) if (this._p[i][0] === String(k)) return this._p[i][1]; return null; },
    getAll: function (k) { return this._p.filter(function (p) { return p[0] === String(k); }).map(function (p) { return p[1]; }); },
    has: function (k) { return this.get(k) !== null; },
    set: function (k, v) { k = String(k); var found = false; this._p = this._p.filter(function (p) { if (p[0] !== k) return true; if (found) return false; found = true; p[1] = String(v); return true; }); if (!found) this._p.push([k, String(v)]); this._sync(); },
    sort: function () { this._p.sort(function (a, b) { return a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0; }); this._sync(); },
    forEach: function (f, t) { this._p.forEach(function (p) { f.call(t, p[1], p[0], this); }, this); },
    keys: function () { return this._p.map(function (p) { return p[0]; })[Symbol.iterator](); },
    values: function () { return this._p.map(function (p) { return p[1]; })[Symbol.iterator](); },
    entries: function () { return this._p.map(function (p) { return [p[0], p[1]]; })[Symbol.iterator](); },
    toString: function () { return this._p.map(function (p) { return enc(p[0]) + "=" + enc(p[1]); }).join("&"); }
  };
  Object.defineProperty(URLSearchParams.prototype, "size", { get: function () { return this._p.length; } });
  if (typeof Symbol === "function") URLSearchParams.prototype[Symbol.iterator] = URLSearchParams.prototype.entries;
  g.URLSearchParams = URLSearchParams;

  // ---------- encoding ----------
  function TextEncoder() { this.encoding = "utf-8"; }
  TextEncoder.prototype.encode = function (s) {
    s = s === undefined ? "" : String(s);
    var out = [];
    for (var i = 0; i < s.length; i++) {
      var c = s.charCodeAt(i);
      if (c >= 0xd800 && c < 0xdc00 && i + 1 < s.length) { var d = s.charCodeAt(i + 1); if (d >= 0xdc00 && d < 0xe000) { c = 0x10000 + ((c - 0xd800) << 10) + (d - 0xdc00); i++; } }
      if (c < 0x80) out.push(c); else if (c < 0x800) out.push(0xc0 | (c >> 6), 0x80 | (c & 63)); else if (c < 0x10000) out.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63)); else out.push(0xf0 | (c >> 18), 0x80 | ((c >> 12) & 63), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63));
    }
    return new Uint8Array(out);
  };
  TextEncoder.prototype.encodeInto = function (s, dst) { var b = this.encode(s); var n = Math.min(b.length, dst.length); dst.set(b.subarray(0, n)); return { read: s.length, written: n }; };
  function TextDecoder(label) { this.encoding = "utf-8"; this.fatal = false; this.ignoreBOM = false; }
  TextDecoder.prototype.decode = function (b) {
    if (!b) return "";
    var u = b instanceof Uint8Array ? b : b.buffer ? new Uint8Array(b.buffer, b.byteOffset, b.byteLength) : new Uint8Array(b);
    var s = "", i = 0, chunk = [];
    while (i < u.length) {
      var c = u[i++], cp;
      if (c < 0x80) cp = c;
      else if (c >= 0xc0 && c < 0xe0) cp = ((c & 31) << 6) | (u[i++] & 63);
      else if (c >= 0xe0 && c < 0xf0) cp = ((c & 15) << 12) | ((u[i++] & 63) << 6) | (u[i++] & 63);
      else if (c >= 0xf0) cp = ((c & 7) << 18) | ((u[i++] & 63) << 12) | ((u[i++] & 63) << 6) | (u[i++] & 63);
      else cp = 0xfffd;
      if (cp > 0xffff) { cp -= 0x10000; chunk.push(0xd800 + (cp >> 10), 0xdc00 + (cp & 1023)); } else chunk.push(cp);
      if (chunk.length > 8000) { s += String.fromCharCode.apply(null, chunk); chunk = []; }
    }
    return s + String.fromCharCode.apply(null, chunk);
  };
  g.TextEncoder = TextEncoder; g.TextDecoder = TextDecoder;
  var B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  g.btoa = function (s) {
    s = String(s); var out = "";
    for (var i = 0; i < s.length; i += 3) {
      var a = s.charCodeAt(i), b = s.charCodeAt(i + 1), c = s.charCodeAt(i + 2);
      if (a > 255 || b > 255 || c > 255) throw DOMException("The string to be encoded contains characters outside of the Latin1 range.", "InvalidCharacterError");
      var n = (a << 16) | ((b || 0) << 8) | (c || 0);
      out += B64[n >> 18] + B64[(n >> 12) & 63] + (i + 1 < s.length ? B64[(n >> 6) & 63] : "=") + (i + 2 < s.length ? B64[n & 63] : "=");
    }
    return out;
  };
  g.atob = function (s) {
    s = String(s).replace(/[\s=]/g, ""); var out = "", buf = 0, bits = 0;
    for (var i = 0; i < s.length; i++) { var v = B64.indexOf(s[i]); if (v < 0) throw DOMException("The string to be decoded is not correctly encoded.", "InvalidCharacterError"); buf = (buf << 6) | v; bits += 6; if (bits >= 8) { bits -= 8; out += String.fromCharCode((buf >> bits) & 255); } }
    return out;
  };
  var detachBuffer = g.__stellaNative.core && g.__stellaNative.core.detachArrayBuffer;
  g.structuredClone = function (value, options) {
    var seen = new Map(), transfer = new Set(), moved = [];
    if (options && options.transfer) Array.from(options.transfer).forEach(function (item) {
      if (transfer.has(item)) throw cloneError();
      if (item instanceof OffscreenCanvas) transferable(item);
      else if (!bitmaps.has(item) && !(item instanceof ArrayBuffer)) throw cloneError();
      transfer.add(item);
    });
    var result = clone(value);
    transfer.forEach(function (item) {
      if (offscreens.has(item)) { var state = offscreens.get(item); state.detached = true; state.lease = null; }
      if (bitmaps.has(item)) bitmaps.delete(item);
      if (item instanceof ArrayBuffer && detachBuffer) detachBuffer(item);
    });
    moved.forEach(function (obj) {
      var state = offscreens.get(obj);
      if (state.placeholder) controllers.set(state.placeholder, obj);
      if (state.token) workerOutputs.set(state.token, obj);
    });
    return result;
    function clone(v) {
      if (v === null || typeof v !== "object") { if (typeof v === "function" || typeof v === "symbol") throw cloneError(); return v; }
      if (seen.has(v)) return seen.get(v);
      var out;
      if (v instanceof OffscreenCanvas) {
        if (!transfer.has(v)) throw cloneError();
        var state = transferable(v);
        out = Object.create(OffscreenCanvas.prototype);
        EventTarget.call(out);
        Object.defineProperty(out, "_id", { value: v._id });
        offscreens.set(out, Object.assign({}, state));
        moved.push(out);
      } else if (v instanceof ImageBitmap) {
        var data = bitmaps.get(v);
        if (!data) throw cloneError();
        out = makeBitmap(data, data.premultiplied);
      } else if (v instanceof ImageData) out = new ImageData(clone(v.data), v.width, v.height);
      else if (v instanceof Blob) out = v.slice(0, v.size, v.type);
      else if (v instanceof Node || v instanceof Context2D || v instanceof ImageBitmapRenderingContext) throw cloneError();
      else if (v instanceof Date) out = new Date(v.getTime());
      else if (v instanceof RegExp) out = new RegExp(v.source, v.flags);
      else if (v instanceof Map) { out = new Map(); seen.set(v, out); v.forEach(function (x, k) { out.set(clone(k), clone(x)); }); return out; }
      else if (v instanceof Set) { out = new Set(); seen.set(v, out); v.forEach(function (x) { out.add(clone(x)); }); return out; }
      else if (ArrayBuffer.isView(v)) out = new v.constructor(clone(v.buffer), v.byteOffset, v instanceof DataView ? v.byteLength : v.length);
      else if (v instanceof ArrayBuffer) out = v.slice(0);
      else if (Array.isArray(v)) { out = []; seen.set(v, out); for (var i = 0; i < v.length; i++) out[i] = clone(v[i]); return out; }
      else if (v instanceof Error) { out = new Error(v.message); out.name = v.name; }
      else { out = {}; seen.set(v, out); Object.keys(v).forEach(function (k) { Object.defineProperty(out, k, { value: clone(v[k]), writable: true, enumerable: true, configurable: true }); }); return out; }
      seen.set(v, out); return out;
    }
  };
  var cryptoObj = g.crypto || {};
  if (!cryptoObj.getRandomValues) cryptoObj.getRandomValues = function (a) { for (var i = 0; i < a.length; i++) a[i] = Math.floor(Math.random() * 4294967296); return a; };
  if (!cryptoObj.randomUUID) cryptoObj.randomUUID = function () { var h = "0123456789abcdef", s = ""; for (var i = 0; i < 36; i++) s += i === 8 || i === 13 || i === 18 || i === 23 ? "-" : i === 14 ? "4" : i === 19 ? h[8 + Math.floor(Math.random() * 4)] : h[Math.floor(Math.random() * 16)]; return s; };
  if (!cryptoObj.subtle) cryptoObj.subtle = { digest: function () { return Promise.reject(DOMException("crypto.subtle is not available", "NotSupportedError")); } };
  g.crypto = cryptoObj;
  if (typeof g.queueMicrotask !== "function") g.queueMicrotask = function (f) { Promise.resolve().then(f); };

  // ---------- Intl (Hermes here is built without ICU: an en-US subset) ----------
  if (typeof g.Intl === "undefined") {
    var SYM = { USD: "$", EUR: "€", GBP: "£", JPY: "¥", CNY: "CN¥", INR: "₹", KRW: "₩", CAD: "CA$", AUD: "A$", MXN: "MX$", BRL: "R$", CHF: "CHF ", RUB: "RUB ", HKD: "HK$", SGD: "SGD ", NZD: "NZ$", SEK: "SEK ", ILS: "₪", VND: "₫", PHP: "₱", NGN: "NGN ", TRY: "TRY ", PLN: "PLN ", BTC: "BTC " };
    var ZERO_DEC = { JPY: 1, KRW: 1, VND: 1, CLP: 1, ISK: 1 };
    function group(int, on) { if (!on) return int; return int.replace(/\B(?=(\d{3})+(?!\d))/g, ","); }
    function roundTo(n, minF, maxF) {
      var s = Math.abs(n).toFixed(maxF);
      if (maxF > minF) { s = s.replace(/0+$/, function (z) { var keep = minF - (s.length - z.length - s.indexOf(".") - 1); return keep > 0 ? z.slice(0, keep) : ""; }); s = s.replace(/\.$/, ""); }
      return s;
    }
    function sig(n, maxS, minS) { if (n === 0) return "0"; var s = Number(Math.abs(n).toPrecision(maxS)).toString(); if (/e/.test(s)) s = Math.abs(n).toFixed(0); return s; }
    function NumberFormat(locales, o) {
      if (!(this instanceof NumberFormat)) return new NumberFormat(locales, o);
      o = o || {};
      this._o = o;
      var style = o.style || "decimal", cur = (o.currency || "USD").toUpperCase();
      var defMin = style === "currency" ? (ZERO_DEC[cur] ? 0 : 2) : 0, defMax = style === "currency" ? (ZERO_DEC[cur] ? 0 : 2) : style === "percent" ? 0 : 3;
      var minF = o.minimumFractionDigits != null ? +o.minimumFractionDigits : defMin;
      var maxF = o.maximumFractionDigits != null ? +o.maximumFractionDigits : Math.max(defMax, minF);
      if (maxF < minF) minF = maxF;
      this._r = { locale: "en-US", numberingSystem: "latn", style: style, currency: style === "currency" ? cur : undefined, minimumIntegerDigits: o.minimumIntegerDigits || 1, minimumFractionDigits: minF, maximumFractionDigits: maxF, useGrouping: o.useGrouping === false ? false : "auto", notation: o.notation || "standard", signDisplay: o.signDisplay || "auto", maximumSignificantDigits: o.maximumSignificantDigits, minimumSignificantDigits: o.minimumSignificantDigits, compactDisplay: o.compactDisplay || "short", currencyDisplay: o.currencyDisplay || "symbol", unit: o.unit, unitDisplay: o.unitDisplay || "short" };
    }
    NumberFormat.prototype.format = function (n) {
      var r = this._r;
      n = typeof n === "bigint" ? Number(n) : +n;
      if (isNaN(n)) return "NaN";
      var neg = n < 0 || (n === 0 && 1 / n < 0 && r.signDisplay !== "auto");
      var v = Math.abs(n);
      if (!isFinite(v)) return (neg ? "-" : "") + "∞";
      if (r.style === "percent") v *= 100;
      var suffix = "";
      if (r.notation === "compact") {
        var units = r.compactDisplay === "long" ? [[1e12, " trillion"], [1e9, " billion"], [1e6, " million"], [1e3, " thousand"]] : [[1e12, "T"], [1e9, "B"], [1e6, "M"], [1e3, "K"]];
        for (var i = 0; i < units.length; i++) if (v >= units[i][0] * 0.9995) { v = v / units[i][0]; suffix = units[i][1]; break; }
      }
      var body;
      if (r.maximumSignificantDigits || r.minimumSignificantDigits) body = sig(v, r.maximumSignificantDigits || 21, r.minimumSignificantDigits || 1);
      else if (r.notation === "compact" && this._o.maximumFractionDigits == null && this._o.minimumFractionDigits == null) body = v < 100 ? sig(v, 2) : Math.round(v).toString();
      else if (r.notation === "scientific" || r.notation === "engineering") { var e = v === 0 ? 0 : Math.floor(Math.log10(v)); body = roundTo(v / Math.pow(10, e), 0, Math.min(r.maximumFractionDigits, 3)); suffix = "E" + e; }
      else body = roundTo(v, r.minimumFractionDigits, r.maximumFractionDigits);
      var parts = body.split("."), int = parts[0];
      while (int.length < r.minimumIntegerDigits) int = "0" + int;
      body = group(int, r.useGrouping !== false && !(r.useGrouping === "min2" && int.length < 5)) + (parts[1] ? "." + parts[1] : "");
      if (+body.replace(/,/g, "") === 0 && r.signDisplay === "auto") neg = false;
      var out = body + suffix;
      if (r.style === "percent") out += "%";
      else if (r.style === "currency") { var sym = r.currencyDisplay === "code" ? r.currency + " " : r.currencyDisplay === "name" ? "" : SYM[r.currency] || r.currency + " "; out = r.currencyDisplay === "name" ? out + " " + r.currency : sym + out; }
      else if (r.style === "unit" && r.unit) { var U = { kilobyte: " kB", megabyte: " MB", gigabyte: " GB", terabyte: " TB", byte: " byte", percent: "%", second: " sec", minute: " min", hour: " hr", day: r.unitDisplay === "long" ? " days" : " days", millisecond: " ms", kilometer: " km", meter: " m", mile: " mi", celsius: "°C", fahrenheit: "°F", kilogram: " kg", gram: " g", liter: " L" }; out += U[r.unit] || " " + r.unit; }
      var sign = neg ? "-" : r.signDisplay === "always" || (r.signDisplay === "exceptZero" && +n !== 0) ? "+" : "";
      if (r.signDisplay === "never") sign = "";
      return sign + out;
    };
    NumberFormat.prototype.formatToParts = function (n) { var s = this.format(n); var out = []; var re = /(\d+)|([.,])|([^\d.,]+)/g, m, seenDec = false; while ((m = re.exec(s))) { if (m[1]) out.push({ type: seenDec ? "fraction" : "integer", value: m[1] }); else if (m[2]) { if (m[2] === ".") { seenDec = true; out.push({ type: "decimal", value: "." }); } else out.push({ type: "group", value: "," }); } else out.push({ type: m[3] === "-" ? "minusSign" : m[3] === "%" ? "percentSign" : "literal", value: m[3] }); } return out; };
    NumberFormat.prototype.formatRange = function (a, b) { return this.format(a) + "–" + this.format(b); };
    NumberFormat.prototype.resolvedOptions = function () { return Object.assign({}, this._r); };
    NumberFormat.supportedLocalesOf = function (l) { return [].concat(l || []).filter(function (x) { return /^en/i.test(x); }); };
    var MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
    var DAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
    function DateTimeFormat(locales, o) {
      if (!(this instanceof DateTimeFormat)) return new DateTimeFormat(locales, o);
      o = Object.assign({}, o || {});
      this._utc = o.timeZone && /^(utc|gmt|etc\/utc|etc\/gmt)$/i.test(o.timeZone);
      var any = ["weekday", "era", "year", "month", "day", "hour", "minute", "second", "dayPeriod", "fractionalSecondDigits", "timeZoneName"].some(function (k) { return o[k] !== undefined; });
      if (!any && !o.dateStyle && !o.timeStyle) { o.year = "numeric"; o.month = "numeric"; o.day = "numeric"; if (this._all) {} }
      this._o = o;
    }
    function two(n) { return n < 10 ? "0" + n : "" + n; }
    DateTimeFormat.prototype._parts = function (d) {
      d = d === undefined ? new Date() : new Date(typeof d === "number" ? d : +d);
      var u = this._utc;
      return { y: u ? d.getUTCFullYear() : d.getFullYear(), mo: u ? d.getUTCMonth() : d.getMonth(), da: u ? d.getUTCDate() : d.getDate(), wd: u ? d.getUTCDay() : d.getDay(), h: u ? d.getUTCHours() : d.getHours(), mi: u ? d.getUTCMinutes() : d.getMinutes(), s: u ? d.getUTCSeconds() : d.getSeconds(), ms: u ? d.getUTCMilliseconds() : d.getMilliseconds(), off: u ? 0 : d.getTimezoneOffset() };
    };
    DateTimeFormat.prototype.format = function (d) {
      var o = this._o, p = this._parts(d);
      if (isNaN(p.y)) return "Invalid Date";
      var ds = o.dateStyle, ts = o.timeStyle;
      if (ds || ts) {
        var date = ds === "full" ? DAYS[p.wd] + ", " + MONTHS[p.mo] + " " + p.da + ", " + p.y : ds === "long" ? MONTHS[p.mo] + " " + p.da + ", " + p.y : ds === "medium" ? MONTHS[p.mo].slice(0, 3) + " " + p.da + ", " + p.y : ds === "short" ? (p.mo + 1) + "/" + p.da + "/" + String(p.y).slice(-2) : "";
        var h12 = o.hour12 !== false && o.hourCycle !== "h23", hh = h12 ? (p.h % 12 || 12) : two(p.h);
        var time = ts ? hh + ":" + two(p.mi) + (ts !== "short" ? ":" + two(p.s) : "") + (h12 ? " " + (p.h < 12 ? "AM" : "PM") : "") + (ts === "full" || ts === "long" ? " " + this._tz(p) : "") : "";
        return date && time ? date + (ds === "full" || ds === "long" ? " at " : ", ") + time : date || time;
      }
      var parts = [];
      var mo = o.month, wd = o.weekday;
      var y = o.year === "2-digit" ? two(p.y % 100) : o.year ? String(p.y) : null;
      var day = o.day === "2-digit" ? two(p.da) : o.day ? String(p.da) : null;
      var dateStr = "";
      if (mo === "long" || mo === "short" || mo === "narrow") {
        var mname = mo === "long" ? MONTHS[p.mo] : mo === "short" ? MONTHS[p.mo].slice(0, 3) : MONTHS[p.mo][0];
        dateStr = mname + (day ? " " + day : "") + (y ? (day ? ", " : " ") + y : "");
      } else if (mo || day || y) {
        var m2 = mo === "2-digit" ? two(p.mo + 1) : mo ? String(p.mo + 1) : null;
        dateStr = [m2, day, y].filter(function (x) { return x != null; }).join("/");
      }
      if (wd) { var wn = wd === "long" ? DAYS[p.wd] : wd === "short" ? DAYS[p.wd].slice(0, 3) : DAYS[p.wd][0]; dateStr = dateStr ? wn + ", " + dateStr : wn; }
      if (dateStr) parts.push(dateStr);
      if (o.hour || o.minute || o.second) {
        var h12b = o.hour12 !== undefined ? o.hour12 : o.hourCycle ? o.hourCycle === "h12" || o.hourCycle === "h11" : true;
        var t = [];
        if (o.hour) t.push(h12b ? String(p.h % 12 || 12) : o.hour === "2-digit" ? two(p.h) : String(p.h));
        if (o.minute) t.push(o.hour ? two(p.mi) : String(p.mi));
        if (o.second) t.push(two(p.s));
        var ts2 = t.join(":");
        if (o.fractionalSecondDigits) ts2 += "." + String(p.ms + 1000).slice(1, 1 + o.fractionalSecondDigits);
        if (o.hour && h12b) ts2 += " " + (p.h < 12 ? "AM" : "PM");
        if (o.timeZoneName) ts2 += " " + this._tz(p);
        parts.push(ts2);
      }
      return parts.join(", ");
    };
    DateTimeFormat.prototype._tz = function (p) { if (this._utc) return "UTC"; var off = -p.off; return "GMT" + (off === 0 ? "" : (off > 0 ? "+" : "-") + Math.floor(Math.abs(off) / 60) + (Math.abs(off) % 60 ? ":" + two(Math.abs(off) % 60) : "")); };
    DateTimeFormat.prototype.formatToParts = function (d) { return [{ type: "literal", value: this.format(d) }]; };
    DateTimeFormat.prototype.formatRange = function (a, b) { return this.format(a) + " – " + this.format(b); };
    DateTimeFormat.prototype.resolvedOptions = function () { return Object.assign({ locale: "en-US", calendar: "gregory", numberingSystem: "latn", timeZone: this._utc ? "UTC" : "UTC" }, this._o); };
    DateTimeFormat.supportedLocalesOf = NumberFormat.supportedLocalesOf;
    function PluralRules(l, o) { this._ord = o && o.type === "ordinal"; }
    PluralRules.prototype.select = function (n) { n = Math.abs(+n); if (!this._ord) return n === 1 ? "one" : "other"; var t = n % 10, h = n % 100; return t === 1 && h !== 11 ? "one" : t === 2 && h !== 12 ? "two" : t === 3 && h !== 13 ? "few" : "other"; };
    PluralRules.prototype.resolvedOptions = function () { return { locale: "en-US", type: this._ord ? "ordinal" : "cardinal" }; };
    function RelativeTimeFormat(l, o) { this._o = o || {}; }
    RelativeTimeFormat.prototype.format = function (v, unit) {
      unit = String(unit).replace(/s$/, ""); v = +v;
      if (this._o.numeric === "auto") { var special = { day: { "-1": "yesterday", "0": "today", "1": "tomorrow" }, year: { "-1": "last year", "0": "this year", "1": "next year" }, month: { "-1": "last month", "0": "this month", "1": "next month" }, week: { "-1": "last week", "0": "this week", "1": "next week" }, second: { "0": "now" } }; if (special[unit] && special[unit][String(v)]) return special[unit][String(v)]; }
      var a = Math.abs(v), word = unit + (a === 1 ? "" : "s");
      if (this._o.style === "short" || this._o.style === "narrow") { var sh = { second: "sec.", minute: "min.", hour: "hr.", day: a === 1 ? "day" : "days", week: "wk.", month: "mo.", year: "yr.", quarter: "qtr." }; word = sh[unit] || word; }
      var num = new NumberFormat().format(a);
      return v < 0 || (v === 0 && 1 / v < 0) ? num + " " + word + " ago" : "in " + num + " " + word;
    };
    function ListFormat(l, o) { this._o = o || {}; }
    ListFormat.prototype.format = function (list) { var a = Array.from(list).map(String), w = this._o.type === "disjunction" ? "or" : this._o.type === "unit" ? "" : "and"; if (a.length < 2) return a.join(""); if (a.length === 2) return w ? a[0] + " " + w + " " + a[1] : a.join(", "); return a.slice(0, -1).join(", ") + ", " + (w ? w + " " : "") + a[a.length - 1]; };
    function Collator(l, o) { this._o = o || {}; }
    Collator.prototype.compare = function (a, b) {
      a = String(a); b = String(b);
      if (this._o.sensitivity === "base" || this._o.sensitivity === "accent") { a = a.toLowerCase(); b = b.toLowerCase(); }
      if (this._o.numeric) { var ra = a.split(/(\d+)/), rb = b.split(/(\d+)/); for (var i = 0; i < Math.min(ra.length, rb.length); i++) { if (ra[i] === rb[i]) continue; if (i % 2) return +ra[i] - +rb[i]; var la = ra[i].toLowerCase(), lb = rb[i].toLowerCase(); return la < lb ? -1 : la > lb ? 1 : ra[i] < rb[i] ? -1 : 1; } return ra.length - rb.length; }
      var x = a.toLowerCase(), y = b.toLowerCase(); return x < y ? -1 : x > y ? 1 : a < b ? -1 : a > b ? 1 : 0;
    };
    Collator.prototype.resolvedOptions = function () { return { locale: "en-US" }; };
    function Segmenter() {}
    Segmenter.prototype.segment = function (s) { return Array.from(String(s)).map(function (c, i) { return { segment: c, index: i, input: s }; }); };
    function DisplayNames(l, o) { this._o = o || {}; }
    DisplayNames.prototype.of = function (c) { return c; };
    g.Intl = { NumberFormat: NumberFormat, DateTimeFormat: DateTimeFormat, PluralRules: PluralRules, RelativeTimeFormat: RelativeTimeFormat, ListFormat: ListFormat, Collator: Collator, Segmenter: Segmenter, DisplayNames: DisplayNames, Locale: function (t) { this.baseName = t; this.language = String(t).split("-")[0]; }, getCanonicalLocales: function (l) { return [].concat(l || []); }, supportedValuesOf: function () { return []; } };
    Number.prototype.toLocaleString = function (l, o) { return new NumberFormat(l, o).format(this); };
    if (typeof BigInt === "function") BigInt.prototype.toLocaleString = function (l, o) { return new NumberFormat(l, o).format(Number(this)); };
    Date.prototype.toLocaleString = function (l, o) { o = o || {}; var any = o.year || o.month || o.day || o.weekday || o.hour || o.minute || o.second || o.dateStyle || o.timeStyle; return new DateTimeFormat(l, any ? o : Object.assign({ year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "2-digit", second: "2-digit" }, o)).format(this); };
    Date.prototype.toLocaleDateString = function (l, o) { o = o || {}; var any = o.year || o.month || o.day || o.weekday || o.dateStyle; return new DateTimeFormat(l, any ? o : Object.assign({ year: "numeric", month: "numeric", day: "numeric" }, o)).format(this); };
    Date.prototype.toLocaleTimeString = function (l, o) { o = o || {}; var any = o.hour || o.minute || o.second || o.timeStyle; return new DateTimeFormat(l, any ? o : Object.assign({ hour: "numeric", minute: "2-digit", second: "2-digit" }, o)).format(this); };
    var lc = String.prototype.localeCompare;
    String.prototype.localeCompare = function (b, l, o) { return new Collator(l, o).compare(this, b); };
    Array.prototype.toLocaleString = function () { return this.map(function (x) { return x == null ? "" : x.toLocaleString(); }).join(","); };
  }

  // ---------- dispatch from the engine ----------
  function isToggle(el) { if (!el || el._tag !== "input") return false; var t = inputType(el); return t === "checkbox" || t === "radio"; }
  var focusValue = new Map();
  var rangeActive = null;
  function engineEvent(type, chain, nums, text, code, flags) {
    var bubbles = (flags & 1) !== 0, cancelable = (flags & 2) !== 0;
    var path = [];
    for (var i = 0; i < chain.length; i++) { var w = wrap(chain[i]); if (w) path.push(w); }
    if (!path.length) return 0;
    var target = path[0];
    var top = path[path.length - 1];
    if (type === "scroll" && top === target && target === document.documentElement) { path = [document, win]; target = document; bubbles = true; }
    else if (top && top.parentNode === document) { path.push(document, win); }
    var mods = nums[8];
    var init = { bubbles: bubbles, cancelable: cancelable, view: win, ctrlKey: !!(mods & 2), shiftKey: !!(mods & 1), altKey: !!(mods & 4), metaKey: !!(mods & 8) };
    var C = Event;
    if (/^(pointer|gotpointer|lostpointer)/.test(type)) C = PointerEvent;
    else if (/^(mouse|click|dblclick|contextmenu|auxclick)/.test(type)) C = MouseEvent;
    else if (type === "wheel") C = WheelEvent;
    else if (/^key/.test(type)) C = KeyboardEvent;
    else if ((type === "input" || type === "beforeinput") && target._tag !== "select") C = g.InputEvent;
    else if (/^(focus|blur)/.test(type)) C = g.FocusEvent;
    else if (/^touch/.test(type)) C = g.TouchEvent;
    if (C === PointerEvent || C === MouseEvent || C === WheelEvent) {
      Object.assign(init, { clientX: nums[0], clientY: nums[1], screenX: nums[0], screenY: nums[1], pageX: nums[2], pageY: nums[3], offsetX: nums[4], offsetY: nums[5], button: nums[6], buttons: nums[7], detail: nums[11] || 0 });
      if (C === WheelEvent) { init.deltaX = nums[9]; init.deltaY = nums[10]; }
    } else if (C === KeyboardEvent) { init.key = text; init.code = code; init.repeat = nums[11] === 1; }
    else if (C === g.InputEvent) { init.data = null; init.inputType = "insertText"; }
    var ev = new C(type, init);
    ev.isTrusted = (flags & 4) !== 0;
    var toggle = type === "click" && isToggle(target);
    var old = toggle ? target.checked : false;
    if (toggle) N.setChecked(target._id, inputType(target) === "radio" ? true : !old);
    run(ev, path);
    if (toggle) N.setChecked(target._id, old);
    var prevented = ev.defaultPrevented;
    if (!prevented && type === "click") {
      var a = target instanceof Element ? target.closest("a[href]") : null;
      if (a) { var href = N.attr(a._id, "href"); if (/^javascript:/i.test(href)) { runJsUrl(href); prevented = true; } else if (href && href[0] === "#") { navigateTo(href); prevented = true; } }
      var btn = !a && target instanceof Element ? target.closest("button,input[type=submit],input[type=image]") : null;
      if (btn && (btn._tag !== "button" || btn.type === "submit") && !btn.disabled) { var f = formOf(btn); if (f && !submitForm(f, btn, true)) prevented = true; else if (f && N.attr(f._id, "action") == null) prevented = true; }
    }
    if (!prevented && type === "keydown" && text === "Enter" && target._tag === "input") { var f2 = formOf(target); if (f2) { if (!submitForm(f2, null, true) || N.attr(f2._id, "action") == null) prevented = true; } }
    if (type === "input" && (isToggle(target) || target._tag === "select")) fireSimple(target, "change", true, false);
    if (type === "input" && target._tag === "input" && inputType(target) === "range") rangeActive = target;
    if ((type === "pointerup" || type === "mouseup") && rangeActive) { var ra = rangeActive; rangeActive = null; fireSimple(ra, "change", true, false); }
    if (type === "focus" && target instanceof Element && (target._tag === "input" || target._tag === "textarea")) focusValue.set(target._id, target.value);
    if (type === "blur" && focusValue.has(target._id)) { var was = focusValue.get(target._id); focusValue.delete(target._id); if (target.value !== was) fireSimple(target, "change", true, false); }
    return (prevented ? 1 : 0) | (ev._stop ? 2 : 0) | 4;
  }
  function frame() {
    var now = performance.now();
    if (rafs.length) {
      var batch = rafs; rafs = [];
      for (var i = 0; i < batch.length; i++) { try { batch[i].f(now); } catch (e) { report(e); } }
    }
    for (var j = 0; j < ios.length; j++) ios[j]._check(now);
    for (var k = 0; k < ros.length; k++) ros[k]._check(now);
    if (!rafs.length) N.frames(false);
  }
  var gameInput;
  if (N.isGame && N.isGame()) g.__installGameInput = function (install) {
    delete g.__installGameInput;
    gameInput = install(N, g, g.canvas, fireSimple, handlerProp);
  };
  N.bind(function (kind, a, b, c, d, e, f) {
    try {
      switch (kind) {
        case "event": N.result(engineEvent(a, b, c, d, e, f)); break;
        case "game": gameInput(a, b, c, d, e, f); break;
        case "frame": frame(); break;
        case "canvas": flushCanvases(); break;
        case "gllost": glBridge.gone(wrap(a), b); break;
        case "message": bridgeMessage(a); break;
        case "worker": workerEvent(a, b, c, d); break;
        case "visibility": visible = !!a; fireSimple(g.document, "visibilitychange", true, false); break;
        case "resize": mqUpdate(); fireSimple(win, "resize", false, false, UIEvent); break;
        case "ready": readyState = "interactive"; fireSimple(document, "readystatechange", false, false); fireSimple(document, "DOMContentLoaded", true, false); break;
        case "load":
          readyState = "complete"; fireSimple(document, "readystatechange", false, false);
          var imgs = N.qsa(N.root(), "img"); for (var i = 0; i < imgs.length; i++) { var im = wrap(imgs[i]); if (im._img) continue; if (im._l || N.attr(im._id, "onload") != null) fireSimple(im, "load", false, false); }
          var lev = new Event("load"); lev.isTrusted = true; run(lev, [win]);
          fireSimple(win, "pageshow", false, false);
          break;
        case "script": currentScript = a < 0 ? null : wrap(a); break;
        case "image": imageDone(a, b); break;
        case "scriptdone": var s = wrap(a); if (s) fireSimple(s, b ? "load" : "error", false, false); break;
      }
    } catch (x) { report(x); }
  });
})(globalThis.__stellaNative.dom);