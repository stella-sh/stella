// Stella Views runtime: runs inside a PsychoScript live run, before the view's own code.
// It gives the view React-style components and hooks, renders them to the host-node tree of
// `src/protocol.ts`, and talks to the host only through `__host` (post, receive, sleep, now).
// `scripts/gen-runtime.ts` turns this file into `src/runtime.gen.ts`; run `bun run gen` after
// changing it.
const __sv_main = (() => {
  "use strict";
  const PROTOCOL = 1;
  const post = (message) => {
    __host.post(message);
  };

  // ------------------------------------------------------------------ elements

  const FRAGMENT = { $$frag: 1 };
  const host = (name) => ({ $$host: name });
  /**
   * Counts renders. Each element `h`/`__h` makes carries the count it was made in (`$$e`), so a render knows an
   * element made while it runs from one kept from before (a `useMemo`'d subtree, a module constant, a prop).
   */
  let renderEpoch = 0;

  function h(type, props) {
    const count = arguments.length - 2;
    const all = {};
    let key = null;
    if (props) {
      for (const k in props) {
        if (k === "key") {
          const kv = props.key;
          if (kv !== undefined && kv !== null) key = kv;
        } else {
          all[k] = props[k];
        }
      }
    }
    if (count === 1) all.children = arguments[2];
    else if (count > 1) {
      const children = new Array(count);
      for (let i = 0; i < count; i++) children[i] = arguments[i + 2];
      all.children = children;
    }
    return { $$v: 1, type, props: all, key, $$e: renderEpoch };
  }

  /**
   * `h` for the view's own JSX (`__h`): Sucrase hands every element a fresh props object literal of its own,
   * so we can extract `key` in place rather than cloning the props object via `h()`.
   */
  function jsx(type, props) {
    let key = null;
    const all = props || {};
    if (props && props.key !== undefined) {
      if (props.key !== null) key = props.key;
      delete all.key;
    }
    const count = arguments.length - 2;
    if (count === 1) all.children = arguments[2];
    else if (count > 1) {
      const children = new Array(count);
      for (let i = 0; i < count; i++) children[i] = arguments[i + 2];
      all.children = children;
    }
    return { $$v: 1, type, props: all, key, $$e: renderEpoch };
  }

  const isElement = (value) => value !== null && typeof value === "object" && value.$$v === 1;
  /** Whether an array holds an element (`some(isElement)` without a callback per value). */
  const hasElement = (values) => {
    for (let i = 0; i < values.length; i++) if (isElement(values[i])) return true;
    return false;
  };

  let nextContextId = 1;
  function createContext(defaultValue) {
    const id = nextContextId++;
    return { $$context: id, value: defaultValue, Provider: { $$provider: id } };
  }

  function memo(component, equal) {
    return { $$memo: component, equal: equal || shallowEqual };
  }

  function shallowEqual(a, b) {
    if (Object.is(a, b)) return true;
    if (!a || !b || typeof a !== "object" || typeof b !== "object") return false;
    const ak = Object.keys(a);
    const bk = Object.keys(b);
    if (ak.length !== bk.length) return false;
    for (let i = 0; i < ak.length; i++) {
      const k = ak[i];
      if (!Object.is(a[k], b[k])) return false;
    }
    return true;
  }

  // ------------------------------------------------------------------ state

  let input = null;
  let root = null;
  let viewport = { width: 0, height: 0 };
  let theme = { dark: false, accent: "#3b82f6", platform: "desktop" };
  let storage = {};
  let data = null;
  let restore = {};

  /** Host-advertised protocol capabilities. */
  let useTreeRefs = false;
  let useCanvasPatch = false;
  let useCompactCanvas = false;

  /** Component instances by path: { fn, hooks, out, wireRefs, refIds, sig, misses, wait, el, props, contexts, ownHandlers, ownKeys, childInsts, childProviders, hosts, nodeRefs, storageSetters, readStorageKeys, readStorageAll, readData, readStorageHostPaths, readDataHostPaths, sent }. */
  let instances = new Map();
  let seen = new Set();
  const dirty = new Set();
  let current = null;
  /** The component whose output is being turned into nodes (`current` is only set while its function runs). */
  let owner = "";
  /** True only while `flush()` is executing component functions and host render callbacks (`draw`, `renderItem`, `renderCell`). */
  let rendering = false;
  /** Active cached host element path while rendering inside `cacheableHostDepth > 0`. */
  let activeCacheHostPath = "";
  /** True when a render emitted an unsnapshotted mutable host node (e.g., during ref cooldown or duplicate-key skip). */
  let hasUnsnapshottedMutable = false;
  /** Active collector (component or cached host entry) recording direct handlers, keys, child components. */
  let activeCollector = null;
  /** Active component instance's previous & next host-element cache (for `useMemo(() => <Scroll>...</Scroll>, [])`). */
  let activeHostPrev = null;
  let activeHostNext = null;
  /** Active component instance's previous & next structural host-node wire refs (`treeRefs` feature). */
  let activeNodePrev = null;
  let activeNodeNext = null;
  let hostDepth = 0;
  let cacheableHostDepth = 0;
  let inSlotDepth = 0;
  /** Propagated bottom-up through renderHost: true if the subtree contains a Canvas or an auto-ref'd child. */
  let subtreeHasCanvas = false;
  let subtreeHasAutoRef = false;
  let anyCanvas = false;
  let hookIndex = 0;
  /** Signature the compiler stamps on the next useState/useReducer call (its binding and initial value). */
  let pendingKey = null;
  const hookKey = (key) => { pendingKey = key; };
  let contextStack = [];
  let providerValues = new Map();
  let seenProviders = new Set();
  let contextChangedDepth = 0;
  let effects = [];

  /** Subtree wire-reference bookkeeping (`treeRefs` feature). */
  let nextRefId = 1;
  let pendingSent = [];
  let deadRefs = [];
  /**
   * Keyed row memo: the handlers (`hostPath, prop, id` triples, in the order `renderHost` registers
   * them) of the keyed host element being rendered in full. A row the host already holds whose
   * element equals the last render's is answered with its wire ref, without building nodes.
   */
  let rowHandlers = null;
  /** The new handler functions `sameRow` met, in the same order: `[fn, hostType, prop, props]` flattened. */
  const rowFns = [];
  /** Debug parity (`input.memoCheck`): every row renders in full and the memo's decision is checked against it. */
  let memoCheck = false;
  let memoCheckFailures = 0;

  /** Stable integer canvas ids by node path (`canvasPatch` feature), plus previous wire tree. */
  let canvasIds = new Map();
  let nextCanvasId = 1;
  let lastTree = null;

  /** Handler ids stay the same for the same node path and prop, so unchanged nodes stay equal. */
  let handlerIds = new Map();
  let usedHandlerIds = new Map();
  let handlers = new Map();
  let nextHandlerId = 1;
  let keyHandlers = new Map();
  let rev = 0;
  let scheduled = false;
  let renderAll = true;
  let lastKeys = "";

  function handlerFor(path, prop, fn) {
    const name = path + "#" + prop;
    let id = handlerIds.get(name);
    if (id === undefined) id = nextHandlerId++;
    usedHandlerIds.set(name, id);
    handlers.set(id, fn);
    if (activeCollector) {
      const oh = activeCollector.ownHandlers || (activeCollector.ownHandlers = []);
      oh.push([name, id, fn]);
    }
    if (rowHandlers !== null) rowHandlers.push(path, prop, id);
    return id;
  }

  function schedule(instancePath) {
    if (instancePath !== undefined) dirty.add(instancePath);
    else renderAll = true;
    if (scheduled) return;
    scheduled = true;
    Promise.resolve().then(flush);
  }

  // ------------------------------------------------------------------ render

  const describe = (value) => {
    if (value === null) return "null";
    if (Array.isArray(value)) return "an array";
    if (typeof value === "object") return "an object (" + Object.keys(value).slice(0, 4).join(", ") + ")";
    return typeof value;
  };

  function escapeSegment(v) {
    // A number's text holds none of the separators (most row keys are ids or indices).
    if (typeof v === "number") return "" + v;
    const s = String(v);
    if (s.indexOf("/") < 0 && s.indexOf("%") < 0 && s.indexOf("#") < 0 && s.indexOf(":") < 0 && s.indexOf("@") < 0) return s;
    return s.replace(/[%\/#:@]/g, (ch) => "%" + ch.charCodeAt(0).toString(16));
  }

  const childPath = (path, child, index) => (isElement(child) && child.key !== null ? path + "/k" + escapeSegment(child.key) : path + "/" + index);

  function renderInto(node, path, out) {
    if (node === null || node === undefined || node === false || node === true) return;
    if (typeof node === "string") {
      out.push(node);
      return;
    }
    if (typeof node === "number") {
      out.push(String(node));
      return;
    }
    if (Array.isArray(node)) {
      for (let i = 0; i < node.length; i++) renderInto(node[i], childPath(path, node[i], i), out);
      return;
    }
    if (!isElement(node)) {
      throw new TypeError("A view can render elements, strings and numbers, not " + describe(node) + ".");
    }
    const type = node.type;
    if (type === FRAGMENT) {
      renderInto(node.props.children, path + "/f", out);
      return;
    }
    if (typeof type === "string") {
      renderWeb(node, path, out);
      return;
    }
    if (type && type.$$host) {
      const pr = node.props;
      if (pr.className !== undefined || pr.style !== undefined || pr.onClick !== undefined || pr.class !== undefined || pr.onMouseEnter !== undefined || pr.onMouseLeave !== undefined || pr.onDoubleClick !== undefined) {
        const made = adaptElement(node);
        if (made !== node) {
          renderInto(made, path, out);
          return;
        }
      }
      out.push(renderHost(type.$$host, node, path));
      return;
    }
    if (type && type.$$provider) {
      const ppath = path + "/p";
      seenProviders.add(ppath);
      if (activeCollector) {
        const pv = activeCollector.childProviders || (activeCollector.childProviders = []);
        pv.push(ppath);
      }
      // Keyed by place, holding which context and what value it gave last render: a Provider of
      // another context in the same place (a conditional swapping them) counts as a change too.
      const prev = providerValues.get(ppath);
      const nextVal = node.props.value;
      const changed = prev !== undefined && (prev.id !== type.$$provider || !Object.is(prev.value, nextVal));
      if (prev === undefined || changed) providerValues.set(ppath, { id: type.$$provider, value: nextVal });
      contextStack.push({ context: type.$$provider, value: nextVal });
      if (changed) contextChangedDepth++;
      try {
        renderInto(node.props.children, ppath, out);
      } finally {
        if (changed) contextChangedDepth--;
        contextStack.pop();
      }
      return;
    }
    if (typeof type === "function" || (type && type.$$memo)) {
      renderComponent(type, node.props, node, path, out);
      return;
    }
    throw new TypeError("Unknown element type: " + describe(type) + ". Import components from \"@stella/view\".");
  }

  function isDirtyBelow(path) {
    if (renderAll) return true;
    if (dirty.size === 0) return false;
    if (dirty.has(path)) return true;
    const len = path.length;
    for (const p of dirty) {
      if (p.length > len && p.startsWith(path)) {
        const ch = p.charCodeAt(len);
        // Sub-paths start with '/', ':' (direct child component), or '@' (slot prop).
        if (ch === 47 || ch === 58 || ch === 64) return true;
      }
    }
    return false;
  }

  function preserveCollector(col) {
    const oh = col.ownHandlers;
    if (oh) {
      for (let i = 0; i < oh.length; i++) {
        const e = oh[i];
        usedHandlerIds.set(e[0], e[1]);
        handlers.set(e[1], e[2]);
      }
    }
    const ok = col.ownKeys;
    if (ok) {
      for (let i = 0; i < ok.length; i++) keyHandlers.set(ok[i][0], ok[i][1]);
    }
    const ch = col.childInsts;
    if (ch) {
      for (let i = 0; i < ch.length; i++) {
        const ip = ch[i];
        const ci = instances.get(ip);
        if (ci) {
          seen.add(ip);
          preserveCollector(ci);
        }
      }
    }
    const pv = col.childProviders;
    if (pv) {
      for (let i = 0; i < pv.length; i++) seenProviders.add(pv[i]);
    }
  }

  /** Adds what a cached host element registered (handlers, keys, child components, providers) to the collector around it. */
  function mergeCollector(into, from) {
    if (from.ownHandlers) {
      const oh = into.ownHandlers || (into.ownHandlers = []);
      for (let i = 0; i < from.ownHandlers.length; i++) oh.push(from.ownHandlers[i]);
    }
    if (from.ownKeys) {
      const ok = into.ownKeys || (into.ownKeys = []);
      for (let i = 0; i < from.ownKeys.length; i++) ok.push(from.ownKeys[i]);
    }
    if (from.childInsts) {
      const ch = into.childInsts || (into.childInsts = []);
      for (let i = 0; i < from.childInsts.length; i++) ch.push(from.childInsts[i]);
    }
    if (from.childProviders) {
      const pv = into.childProviders || (into.childProviders = []);
      for (let i = 0; i < from.childProviders.length; i++) pv.push(from.childProviders[i]);
    }
  }

  function releaseRefs(entry) {
    const ids = entry.refIds;
    if (ids) {
      for (let i = 0; i < ids.length; i++) deadRefs.push(ids[i]);
      entry.refIds = null;
    }
    entry.wireRefs = null;
    entry.wireRef = null;
    entry.sig = null;
    entry.sent = false;
    entry.rowEl = null;
    entry.rowHs = null;
  }

  // ------------------------------------------------------------------ keyed row memo

  /** Props `renderInto` turns a host element into kit elements for (`adaptElement`) before rendering it. */
  const ADAPTED_PROPS = { className: 1, style: 1, onClick: 1, class: 1, onMouseEnter: 1, onMouseLeave: 1, onDoubleClick: 1 };
  const OBJECT_PROTO = Object.getPrototypeOf({});

  /**
   * Whether two prop values render the same, by value. The last render's value must be a snapshot, so the
   * very same object (or array) on both sides is never equal: it could have been changed in place since.
   */
  function sameValue(a, b) {
    if (a === b) return a === null || typeof a !== "object";
    if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) {
      return typeof a === "number" && typeof b === "number" && a !== a && b !== b;
    }
    if (Array.isArray(a)) {
      if (!Array.isArray(b) || a.length !== b.length) return false;
      for (let i = 0; i < a.length; i++) if (!sameValue(a[i], b[i])) return false;
      return true;
    }
    if (Array.isArray(b) || a.$$v === 1 || b.$$v === 1) return false;
    if (Object.getPrototypeOf(a) !== OBJECT_PROTO || Object.getPrototypeOf(b) !== OBJECT_PROTO) return false;
    let count = 0;
    for (const k in a) {
      count++;
      if (!(k in b) || !sameValue(a[k], b[k])) return false;
    }
    for (const _ in b) count--;
    return count === 0;
  }

  // A row's snapshot is a flat list of tokens, taken when it renders in full: each element as `ROW_EL, type, key,
  // prop count, host name`, its props as `name, value` pairs (a value copied, a function as `ROW_FN`), then its
  // children (`ROW_NONE`, `ROW_PRIM, value`, `ROW_ARR, length, ...` or an element). Whether a row may be memoised at
  // all is settled then: one holding a component, provider, web element, slot, Canvas, List or render prop is not
  // (what those render depends on more than their props), so a later render only compares values.
  const ROW_EL = { $$row: "el" };
  const ROW_NONE = { $$row: "none" };
  const ROW_PRIM = { $$row: "prim" };
  const ROW_ARR = { $$row: "arr" };

  /** The snapshot of keyed host element `element` (rendered as a row), or null when it can't be memoised. */
  function snapRow(element) {
    const t = [];
    return snapEl(element, true, t, 0) ? t : null;
  }

  function snapEl(el, top, t, depth) {
    const type = el.type;
    if (depth > 64) return false;
    if (type === FRAGMENT) {
      t.push(ROW_EL, type, el.key, 0, null);
      return snapChild(el.props.children, t, depth + 1);
    }
    if (!type || type.$$host === undefined) return false;
    const host = type.$$host;
    if (host === "Canvas" || host === "List") return false;
    const props = el.props;
    const at = t.length;
    t.push(ROW_EL, type, el.key, 0, host);
    let count = 0;
    for (const name in props) {
      if (name === "children") continue;
      const v = props[name];
      if (!top && ADAPTED_PROPS[name] === 1 && v !== undefined) return false;
      if (typeof v === "function") {
        if (RENDER_PROPS[name] === 1) return false;
        t.push(name, ROW_FN);
      } else {
        if (typeof v === "object" && v !== null && (v.$$v === 1 || (Array.isArray(v) && hasElement(v)))) return false;
        t.push(name, snapValue(v, 0));
      }
      count++;
    }
    t[at + 3] = count;
    return snapChild(props.children, t, depth + 1);
  }

  function snapChild(c, t, depth) {
    if (c === undefined) {
      t.push(ROW_NONE);
      return true;
    }
    if (c === null || (typeof c !== "object" && typeof c !== "function")) {
      t.push(ROW_PRIM, c);
      return true;
    }
    if (Array.isArray(c)) {
      t.push(ROW_ARR, c.length);
      for (let i = 0; i < c.length; i++) if (!snapChild(c[i], t, depth + 1)) return false;
      return true;
    }
    return typeof c === "object" && c.$$v === 1 && snapEl(c, false, t, depth);
  }

  /**
   * Whether host element `b` renders exactly the nodes the row snapshot `t` did: the same kit types, keys and prop
   * values all the way down. Handler props may be new functions: each one met goes on `fns` (`[fn, hostType, prop,
   * props]`), in the order `renderHost` registers them, to be bound.
   */
  function sameRow(t, b, fns) {
    return t[0] === ROW_EL && rowEl(t, 0, b, fns, true) === t.length;
  }

  /** `sameRow` from token `i` for element `b`: the index after it, or -1. */
  function rowEl(t, i, b, fns, top) {
    const type = b.type;
    if (type !== t[i + 1] || b.key !== t[i + 2]) return -1;
    const n = t[i + 3];
    const host = t[i + 4];
    i += 5;
    const bp = b.props;
    if (type === FRAGMENT) return rowChild(t, i, bp.children, fns);
    // An element kept from an earlier render may be a cached host entry of its component (`renderHost`).
    if (!top && b.$$e !== renderEpoch && bp.children !== undefined) return -1;
    let count = 0;
    for (const name in bp) {
      if (name === "children") continue;
      if (t[i] !== name) return -1;
      const v = bp[name];
      const was = t[i + 1];
      if (v !== was) {
        if (typeof v === "function") {
          if (was !== ROW_FN) return -1;
          fns.push(v, host, name, bp);
        } else if (typeof v === "object" && v !== null) {
          if (!sameValue(was, v)) return -1;
        } else if (!(v !== v && was !== was)) return -1;
      }
      i += 2;
      count++;
    }
    if (count !== n) return -1;
    return rowChild(t, i, bp.children, fns);
  }

  function rowChild(t, i, c, fns) {
    const tag = t[i];
    if (tag === ROW_PRIM) return c === t[i + 1] && (c === null || typeof c !== "object") ? i + 2 : -1;
    if (tag === ROW_EL) return c !== null && typeof c === "object" && c.$$v === 1 ? rowEl(t, i, c, fns, false) : -1;
    if (tag === ROW_ARR) {
      if (!Array.isArray(c) || c.length !== t[i + 1]) return -1;
      i += 2;
      for (let k = 0; k < c.length && i >= 0; k++) i = rowChild(t, i, c[k], fns);
      return i;
    }
    if (tag === ROW_NONE) return c === undefined ? i + 1 : -1;
    return -1;
  }
  /**
   * Whether the handlers `sameRow` met (`fns`) are the ones the row registered (`hs`), prop for prop, and
   * binding them again gives each the id the host holds (two handlers at one path and prop share an id
   * from their second render on: until then the row renders in full).
   */
  function sameRowHandlers(hs, fns) {
    if (!hs || (hs.length / 3) * 4 !== fns.length) return false;
    for (let i = 0, j = 2; i < hs.length; i += 3, j += 4) {
      if (hs[i + 1] !== fns[j]) return false;
      const name = hs[i] + "#" + hs[i + 1];
      const used = usedHandlerIds.get(name);
      if ((used !== undefined ? used : handlerIds.get(name)) !== hs[i + 2]) return false;
    }
    return true;
  }

  /** Binds a reused row's handler ids to this render's functions, as rendering it would have. */
  function bindRowHandlers(hs, fns) {
    for (let i = 0, j = 0; i < hs.length; i += 3, j += 4) handlerFor(hs[i], hs[i + 1], wrapHandler(fns[j + 1], fns[j + 2], fns[j], fns[j + 3]));
  }

  /** A function prop in a row snapshot: only that it was one counts (`sameRow`). */
  const ROW_FN = function () {};
  /** A value a row snapshot can't hold by value (an element, a class instance, too deep): never equal. */
  const ROW_NEVER = Object.create(null);

  /** `value` as it is now, copied, so changing the original in place later can't make it look unchanged. */
  function snapValue(value, depth) {
    if (value === null || typeof value !== "object") return typeof value === "function" ? ROW_FN : value;
    if (depth > 24) return ROW_NEVER;
    if (Array.isArray(value)) {
      const out = new Array(value.length);
      for (let i = 0; i < value.length; i++) out[i] = snapValue(value[i], depth + 1);
      return out;
    }
    if (value.$$v === 1 || Object.getPrototypeOf(value) !== OBJECT_PROTO) return ROW_NEVER;
    const out = {};
    for (const k in value) out[k] = snapValue(value[k], depth + 1);
    return out;
  }

  /**
   * Debug parity (`memoCheck`): a row the memo would have reused just rendered in full. It must have made
   * the very nodes the host holds (`sig`; `null` when it rendered without a snapshot) and registered the
   * same handlers, bound to the functions the memo would have bound.
   */
  function checkRowMemo(path, prev, sig, hs, fns) {
    let problem = null;
    if (!prev || prev.sig !== sig) problem = "nodes differ";
    else if (!hs || !prev.rowHs || hs.length !== prev.rowHs.length) problem = "handler count differs";
    else {
      for (let i = 0, j = 0; i < hs.length; i += 3, j += 4) {
        if (hs[i] !== prev.rowHs[i] || hs[i + 1] !== prev.rowHs[i + 1] || hs[i + 2] !== prev.rowHs[i + 2]) {
          problem = "handler " + hs[i + 1] + " moved";
          break;
        }
        // Two handlers sharing a path and prop share an id too, and the last one registered answers it.
        let later = false;
        for (let m = i + 3; m < hs.length; m += 3) if (hs[m] === hs[i] && hs[m + 1] === hs[i + 1]) later = true;
        if (later) continue;
        const fn = handlers.get(usedHandlerIds.get(hs[i] + "#" + hs[i + 1]));
        if (fn !== fns[j] && wrapHandler(fns[j + 1], fns[j + 2], fns[j], fns[j + 3]) === fns[j]) {
          problem = "handler " + hs[i + 1] + " not bound";
          break;
        }
      }
    }
    if (problem === null) return;
    memoCheckFailures++;
    if (memoCheckFailures <= 20) post({ t: "log", level: "error", text: "row memo parity: " + path + ": " + problem + "\n  memo: " + (prev ? prev.sig : "none") + "\n  full: " + sig });
  }

  function releaseHostMap(map) {
    if (!map) return;
    for (const entry of map.values()) releaseRefs(entry);
  }

  /** Host node types whose payloads are large enough to warrant automatic `$d`/`$r` wire-ref deduplication. */
  const HEAVY_HOST_TYPES = { Table: 1, Chart: 1, Map: 1, List: 1, Markdown: 1, Code: 1 };

  function isCacheableNode(n) {
    if (!n || typeof n !== "object" || n.$r !== undefined) return false;
    if (n.c && n.c.length > 0) return true;
    const p = n.p;
    return !!(p && (p.rows || p.cells || p.data || p.markers || p.route));
  }

  function hasCacheableNode(nodes) {
    for (let i = 0; i < nodes.length; i++) if (isCacheableNode(nodes[i])) return true;
    return false;
  }

  function renderComponent(type, props, element, path, out) {
    const fn = type.$$memo || type;
    const name = fn.name || "C";
    const ipath = path + ":" + name;
    seen.add(ipath);
    if (activeCollector) {
      const ch = activeCollector.childInsts || (activeCollector.childInsts = []);
      ch.push(ipath);
    }
    let inst = instances.get(ipath);
    if (!inst || inst.fn !== fn) {
      if (inst) unmount(ipath, inst);
      inst = {
        fn,
        hooks: [],
        out: null,
        wireRefs: null,
        refIds: null,
        sig: null,
        misses: 0,
        wait: 0,
        el: null,
        props: null,
        contexts: null,
        ownHandlers: null,
        ownKeys: null,
        childInsts: null,
        childProviders: null,
        hosts: null,
        nodeRefs: null,
        storageSetters: null,
        readStorageKeys: null,
        readStorageAll: false,
        readData: false,
        readStorageHostPaths: null,
        readDataHostPaths: null,
        sent: false,
      };
      instances.set(ipath, inst);
    } else if (
      inst.out !== null &&
      contextChangedDepth === 0 &&
      (element === inst.el || (type.$$memo && type.equal(inst.props, props))) &&
      !isDirtyBelow(ipath) &&
      sameContexts(inst)
    ) {
      preserveCollector(inst);
      const src = useTreeRefs && inst.sent && inst.wireRefs ? inst.wireRefs : inst.out;
      for (let i = 0; i < src.length; i++) out.push(src[i]);
      return;
    }
    const saved = current;
    const savedIndex = hookIndex;
    const savedCollector = activeCollector;
    const savedHostPrev = activeHostPrev;
    const savedHostNext = activeHostNext;
    const savedNodePrev = activeNodePrev;
    const savedNodeNext = activeNodeNext;
    const savedDepth = hostDepth;
    clearInstanceReads(ipath, inst);
    inst.ownHandlers = null;
    inst.ownKeys = null;
    inst.childInsts = null;
    inst.childProviders = null;
    activeCollector = inst;
    activeHostPrev = inst.hosts;
    activeHostNext = null;
    activeNodePrev = inst.nodeRefs;
    activeNodeNext = null;
    hostDepth = 0;
    const prevStorageSetters = inst.storageSetters;
    let nextStorageSetters = null;
    current = {
      path: ipath,
      inst,
      keys: null,
      storageSeq: 0,
      prevStorageSetters,
      getNextStorageSetters: () => nextStorageSetters || (nextStorageSetters = new Map()),
    };
    hookIndex = 0;
    inst.contexts = null;
    let result;
    try {
      result = fn(props);
    } finally {
      inst.storageSetters = nextStorageSetters;
      current = saved;
      hookIndex = savedIndex;
    }
    const mine = [];
    const outerOwner = owner;
    owner = ipath;
    try {
      renderInto(result, ipath, mine);
    } finally {
      owner = outerOwner;
      activeCollector = savedCollector;
      // Release wire refs for any host-cache entries of this component that were not reused.
      if (activeHostPrev) {
        const kept = activeHostNext;
        activeHostPrev.forEach((oldEntry, k) => {
          if (!kept || kept.get(k) !== oldEntry) releaseRefs(oldEntry);
        });
      }
      inst.hosts = activeHostNext;
      if (activeNodePrev) {
        const keptNodes = activeNodeNext;
        activeNodePrev.forEach((oldEntry, k) => {
          if (!keptNodes || keptNodes.get(k) !== oldEntry) releaseRefs(oldEntry);
        });
      }
      inst.nodeRefs = activeNodeNext;
      activeHostPrev = savedHostPrev;
      activeHostNext = savedHostNext;
      activeNodePrev = savedNodePrev;
      activeNodeNext = savedNodeNext;
      hostDepth = savedDepth;
    }
    inst.el = element;
    inst.props = props;
    // Tag non-root component outputs as cacheable wire refs so a parent re-rendering never
    // re-serializes a memoized child subtree.
    if (useTreeRefs && path !== "" && hasCacheableNode(mine)) {
      // If every cacheable node in `mine` already carries its own `$d` id (from `nodeRefs` or a child
      // component), wire-ref it directly without re-stringifying the same subtree a second time.
      let allAlreadyDef = true;
      for (let i = 0; i < mine.length; i++) {
        const m = mine[i];
        if (isCacheableNode(m) && m.$d === undefined) {
          allAlreadyDef = false;
          break;
        }
      }
      if (allAlreadyDef) {
        releaseRefs(inst);
        inst.out = mine;
        const wireRefs = mine.slice();
        for (let i = 0; i < mine.length; i++) {
          const m = mine[i];
          if (m && typeof m === "object" && m.$d !== undefined) wireRefs[i] = { $r: m.$d };
        }
        inst.wireRefs = wireRefs;
        pendingSent.push(inst);
        for (let i = 0; i < mine.length; i++) out.push(mine[i]);
        return;
      }
      // The nodes as the host receives them, before this render's own ids go on them. A render that
      // made the same nodes as the one the host holds refers to those again: nothing of it is sent,
      // and the host (and the surfaces drawing it) keep the very same subtree. A component whose
      // output keeps changing is compared less and less often, so it costs next to nothing.
      let sig = null;
      if (inst.wait > 0) inst.wait--;
      else {
        sig = JSON.stringify(mine);
        if (inst.sig !== null && inst.sent && inst.wireRefs !== null) {
          if (sig === inst.sig) {
            inst.misses = 0;
            const kept = inst.wireRefs;
            for (let i = 0; i < kept.length; i++) out.push(kept[i]);
            return;
          }
          inst.misses = Math.min(inst.misses + 1, 6);
          if (inst.misses >= 3) inst.wait = Math.min(32, (1 << inst.misses) - 2);
        }
      }
      releaseRefs(inst);
      inst.out = mine;
      inst.sig = sig;
      let refIds = null;
      let wireRefs = null;
      for (let i = 0; i < mine.length; i++) {
        const m = mine[i];
        if (isCacheableNode(m)) {
          if (!wireRefs) wireRefs = mine.slice();
          // A node a child component (or a cached host element) already defined this render keeps
          // its id: this component refers to it without owning it. Its owner can only re-render or
          // unmount when this component re-renders too, so the id outlives this reference.
          if (m.$d !== undefined) {
            wireRefs[i] = { $r: m.$d };
            continue;
          }
          const rid = nextRefId++;
          m.$d = rid;
          (refIds || (refIds = [])).push(rid);
          wireRefs[i] = { $r: rid };
        }
      }
      if (wireRefs) {
        inst.refIds = refIds;
        inst.wireRefs = wireRefs;
        pendingSent.push(inst);
      }
    } else if (useTreeRefs && path !== "" && mine.length > 0) {
      // Child component returned already-referenced `{ $r }` nodes: keep them as `wireRefs` so a
      // future `memo()` hit on this component still emits the compact `{ $r }` stubs.
      let anyRef = false;
      for (let i = 0; i < mine.length; i++) {
        const m = mine[i];
        if (m && typeof m === "object" && m.$r !== undefined) {
          anyRef = true;
          break;
        }
      }
      releaseRefs(inst);
      inst.out = mine;
      if (anyRef) {
        inst.wireRefs = mine;
        inst.sent = true;
      }
    } else {
      releaseRefs(inst);
      inst.out = mine;
    }
    for (let i = 0; i < mine.length; i++) out.push(mine[i]);
  }

  function sameContexts(inst) {
    const ctxs = inst.contexts;
    if (!ctxs || ctxs.length === 0) return true;
    for (let i = 0; i < ctxs.length; i++) if (!Object.is(readContext(ctxs[i].context), ctxs[i].value)) return false;
    return true;
  }

  /** Function props a host node calls while rendering (not handlers). */
  const RENDER_PROPS = { renderItem: 1, renderCell: 1, itemKey: 1, draw: 1 };

  function renderHost(type, element, path) {
    const props = element.props;
    const depth = hostDepth++;
    // Only cache host elements inside the top 2 levels of a component (e.g. `useMemo(() => <Scroll>...</Scroll>, [])`
    // placed directly inside a parent); deep rows inside a List/Column never pay cache-map overhead. An element made
    // during this render can't be the one a cache entry holds, nor come back unless something keeps it: it's cached
    // once a later render meets it again.
    const cacheableHost = depth < 3 && element.$$e !== renderEpoch && type !== "Canvas" && (props.children !== undefined || type === "List" || type === "Table");
    const hkey = cacheableHost ? path + "#" + depth : "";
    if (cacheableHost && activeHostPrev) {
      const cached = activeHostPrev.get(hkey);
      if (cached && cached.el === element && contextChangedDepth === 0 && !isDirtyBelow(path)) {
        hostDepth--;
        if (!activeHostNext) activeHostNext = new Map();
        activeHostNext.set(hkey, cached);
        // Propagate preserved handlers/children and any storage/data reads inside the cached host.
        preserveCollector(cached);
        if (activeCollector) mergeCollector(activeCollector, cached);
        restoreHostReads(owner, cached);
        if (useTreeRefs) {
          if (cached.sent && cached.wireRef) return cached.wireRef;
          if (!cached.refIds && isCacheableNode(cached.node)) {
            const rid = nextRefId++;
            cached.node.$d = rid;
            cached.refIds = [rid];
            cached.wireRef = { $r: rid };
            pendingSent.push(cached);
          }
        }
        return cached.node;
      }
    }

    // A keyed row the host holds whose element renders what the last one did is answered with the
    // wire ref the host knows it by: no nodes are built, compared or sent, only its handlers bound
    // to this render's functions. Rows that changed render in full below.
    const rowCandidate =
      useTreeRefs && element.key !== null && !cacheableHost && cacheableHostDepth === 0 && inSlotDepth === 0 && formStack.length === 0 && textStack.length === 0;
    let rowExpect = null;
    if (rowCandidate && activeNodePrev !== null) {
      const prev = activeNodePrev.get(path);
      if (prev !== undefined && prev.rowEl && prev.sent && prev.wireRef !== null && prev.wait === 0 && !(activeNodeNext !== null && activeNodeNext.has(path))) {
        try {
          if (sameRow(prev.rowEl, element, rowFns) && sameRowHandlers(prev.rowHs, rowFns)) {
            if (!memoCheck) {
              bindRowHandlers(prev.rowHs, rowFns);
              prev.misses = 0;
              if (!activeNodeNext) activeNodeNext = new Map();
              activeNodeNext.set(path, prev);
              hostDepth--;
              subtreeHasAutoRef = true;
              return prev.wireRef;
            }
            rowExpect = rowFns.slice();
          }
        } finally {
          rowFns.length = 0;
        }
      }
    }
    const outerRowHandlers = rowHandlers;
    let rowHs = null;
    if (rowCandidate) rowHandlers = [];

    const savedCollector = activeCollector;
    const savedCacheHostPath = activeCacheHostPath;
    const outerHasCanvas = subtreeHasCanvas;
    const outerHasAutoRef = subtreeHasAutoRef;
    subtreeHasCanvas = type === "Canvas";
    subtreeHasAutoRef = false;
    if (type === "Canvas") anyCanvas = true;
    let hostEntry = null;
    if (cacheableHost && !(activeHostNext && activeHostNext.has(hkey))) {
      hostEntry = { el: element, node: null, wireRef: null, refIds: null, ownHandlers: null, ownKeys: null, childInsts: null, childProviders: null, readStorageKeys: null, readStorageAll: false, readData: false, hostPath: path, sent: false };
      activeCollector = hostEntry;
      cacheableHostDepth++;
      if (!activeCacheHostPath) activeCacheHostPath = path;
    }

    const node = { t: type };
    if (element.key !== null) node.k = element.key;
    let p = null;
    let hs = null;
    let buttonLabel = undefined;
    try {
      for (const name in props) {
        if (name === "children") continue;
        let value = props[name];
        if (value === undefined) continue;
        if (RENDER_PROPS[name] === 1 && typeof value === "function") continue;
        if (typeof value === "function") {
          (hs || (hs = {}))[name] = handlerFor(path, name, wrapHandler(type, name, value, props));
          continue;
        }
        if (typeof value === "object" && value !== null && (value.$$v === 1 || (Array.isArray(value) && hasElement(value)))) {
          const slot = [];
          inSlotDepth++;
          try {
            renderInto(value, path + "@" + name, slot);
          } finally {
            inSlotDepth--;
          }
          (p || (p = {}))[name] = { $slot: slot };
          continue;
        }
        if (type === "DatePicker" && (name === "value" || name === "min" || name === "max")) {
          (p || (p = {}))[name] = calendarValue(value, !!props.time && name === "value");
          continue;
        }
        // Inline kit web-spelling normalization (no props/element cloning per render).
        let outName = name;
        if (name === "gap") {
          if (typeof value === "string" && hasOwn(SPACE, value)) value = SPACE[value];
        } else if (name === "padding") {
          if (typeof value === "string" && hasOwn(SPACE, value)) value = SPACE[value];
          else if (Array.isArray(value) && hasString(value)) value = value.map(spaceOf);
        } else if (name === "radius") {
          if (typeof value === "string" && hasOwn(RADIUS_STEP, value)) value = RADIUS_STEP[value];
        } else if (type === "Text") {
          if (name === "tone") {
            if (props.color !== undefined) continue;
            outName = "color";
          } else if (name === "size" && typeof value === "string" && hasOwn(TEXT_VARIANT, value)) {
            if (props.variant === undefined) (p || (p = {})).variant = TEXT_VARIANT[value];
            continue;
          } else if (name === "weight" && typeof value === "string" && hasOwn(WEIGHT_NAME, value)) {
            value = WEIGHT_NAME[value];
          } else if (name === "align" && hasOwn(SIDE, value)) {
            value = SIDE[value];
          }
        } else if (type === "Icon") {
          if (name === "size" && typeof value === "string" && hasOwn(ICON_SIZE, value)) value = ICON_SIZE[value];
        } else if (type === "Spacer") {
          if (name === "size" && typeof value === "string" && hasOwn(SPACE, value)) value = SPACE[value];
        } else if (type === "Button") {
          if (name === "label") {
            if (props.children === undefined) buttonLabel = value;
            continue;
          }
        } else if (type === "Disclosure") {
          if (name === "label") {
            if (props.title !== undefined) continue;
            outName = "title";
          }
        } else if (type === "Tabs") {
          if (name === "items") {
            if (props.tabs !== undefined) continue;
            outName = "tabs";
          }
        } else if (type === "Chart") {
          if (name === "xKey") {
            if (props.x !== undefined) continue;
            outName = "x";
          } else if (name === "yKey") {
            if (props.y !== undefined || props.series !== undefined) continue;
            outName = "y";
          } else if (name === "series") {
            if (props.y !== undefined) continue;
            outName = "y";
          }
        } else if (type === "Table" && name === "columns" && Array.isArray(value)) {
          value = sideColumns(value);
        }
        (p || (p = {}))[outName] = value;
      }
      if (type === "Canvas" && typeof props.draw === "function") {
        p = p || {};
        p.commands = drawCommands(props);
        if (useCanvasPatch) {
          let cid = canvasIds.get(path);
          if (cid === undefined) {
            cid = nextCanvasId++;
            canvasIds.set(path, cid);
          }
          p.$c = cid;
        }
      }
      if (type === "List" && Array.isArray(props.items) && typeof props.renderItem === "function") {
        const keyOf = typeof props.itemKey === "function" ? props.itemKey : (item, i) => (item && (item.id ?? item.key)) ?? i;
        const count = props.items.length;
        // A host that windows lists gets the rows around what it shows (`rowStart` on, of `count`)
        // and says where the user scrolled; others get every row.
        const shown = listWindows ? listWindow(path, props, count) : { from: 0, to: count };
        const rows = [];
        const keys = [];
        for (let i = shown.from; i < shown.to; i++) {
          const item = props.items[i];
          const key = keyOf(item, i);
          keys.push(key);
          const row = [];
          renderInto(props.renderItem(item, i), path + "/r" + escapeSegment(key), row);
          rows.push(row);
        }
        p = p || {};
        delete p.items;
        p.rows = rows;
        p.rowKeys = keys;
        if (listWindows) {
          p.rowStart = shown.from;
          p.count = count;
          (hs || (hs = {})).onVisibleRows = handlerFor(path, "onVisibleRows", (visible) => moveListWindow(path, visible));
        }
      }
      if (type === "Table" && Array.isArray(props.rows) && typeof props.renderCell === "function") {
        const columns = Array.isArray(props.columns) ? props.columns : [];
        const cells = [];
        for (let r = 0; r < props.rows.length; r++) {
          const row = [];
          for (let c = 0; c < columns.length; c++) {
            const made = props.renderCell(props.rows[r], columns[c], r);
            if (made === undefined || made === null) {
              row.push(null);
              continue;
            }
            const slot = [];
            renderInto(made, path + "/c" + r + "." + c, slot);
            row.push(slot);
          }
          cells.push(row);
        }
        (p || (p = {})).cells = cells;
      }
      if (p) node.p = p;
      if (hs) node.h = hs;
      const kids = props.children !== undefined ? props.children : buttonLabel;
      if (typeof kids === "string") {
        node.c = [kids];
      } else if (typeof kids === "number") {
        node.c = [String(kids)];
      } else if (kids !== undefined && kids !== null && kids !== false && kids !== true) {
        const c = [];
        renderInto(kids, path, c);
        if (c.length) node.c = c;
      }
    } finally {
      hostDepth--;
      if (hostEntry) cacheableHostDepth--;
      activeCacheHostPath = savedCacheHostPath;
      activeCollector = savedCollector;
      if (rowCandidate) {
        rowHs = rowHandlers;
        rowHandlers = outerRowHandlers;
        if (outerRowHandlers !== null) for (let i = 0; i < rowHs.length; i++) outerRowHandlers.push(rowHs[i]);
      }
    }
    // Before any wire id goes on `node`, as the snapshot the memo would have answered with was taken.
    if (rowExpect !== null) checkRowMemo(path, activeNodePrev.get(path), JSON.stringify(node), rowHs, rowExpect);

    const myHasCanvas = subtreeHasCanvas;
    const myHasAutoRef = subtreeHasAutoRef;
    subtreeHasCanvas = outerHasCanvas || myHasCanvas;

    if (hostEntry) {
      subtreeHasAutoRef = outerHasAutoRef;
      hostEntry.node = node;
      if (savedCollector) mergeCollector(savedCollector, hostEntry);
      if (!activeHostNext) activeHostNext = new Map();
      activeHostNext.set(hkey, hostEntry);
      return node;
    }

    const isHeavy = HEAVY_HOST_TYPES[type] === 1;
    // Automatic wire-ref deduplication for heavy data nodes (Table, Chart, Map, List, Markdown, Code)
    // and keyed subtrees with children: unchanged siblings emit a 10-byte `{ $r: id }` stub instead of
    // re-serializing 10–300 KB over IPC, while handlers registered above stay fresh.
    const autoRef =
      useTreeRefs &&
      cacheableHostDepth === 0 &&
      inSlotDepth === 0 &&
      !myHasCanvas &&
      !myHasAutoRef &&
      (isHeavy || (element.key !== null && node.c !== undefined && node.c.length > 0));

    if (autoRef) {
      // Collision guard (e.g. duplicate sibling keys in the same render): never overwrite an
      // already-claimed ref slot in `activeNodeNext` (which would leak its `$d` id in host `refMap`).
      if (activeNodeNext && activeNodeNext.has(path)) {
        if (isHeavy) hasUnsnapshottedMutable = true;
        subtreeHasAutoRef = outerHasAutoRef || myHasAutoRef;
        return node;
      }
      subtreeHasAutoRef = true;
      const prev = activeNodePrev ? activeNodePrev.get(path) : undefined;
      if (prev && prev.wait > 0) {
        prev.wait--;
        if (!activeNodeNext) activeNodeNext = new Map();
        // Keep cooling without a wire ref until `wait` reaches 0; flag mutable payloads so
        // `flush()` cannot skip a post via `lastTree` reference aliasing during cooldown.
        if (isHeavy) hasUnsnapshottedMutable = true;
        activeNodeNext.set(path, { refIds: null, wireRef: null, sig: null, misses: prev.misses, wait: prev.wait, sent: false });
        return node;
      }
      const sig = JSON.stringify(node);
      if (prev && prev.sent && prev.sig === sig && prev.wireRef !== null) {
        prev.misses = 0;
        prev.rowEl = rowHs !== null ? snapRow(element) : null;
        prev.rowHs = rowHs;
        if (!activeNodeNext) activeNodeNext = new Map();
        activeNodeNext.set(path, prev);
        return prev.wireRef;
      }
      // First post-cooldown probe (`prev && prev.sig === null`): re-arm with a real snapshot & `$d`
      // definition so a node that stabilizes after a burst of updates recovers wire-ref caching.
      const rearming = !!(prev && prev.sig === null);
      const misses = !prev ? 0 : rearming ? prev.misses : Math.min(prev.misses + 1, 6);
      const wait = !rearming && misses >= 3 ? Math.min(32, (1 << misses) - 2) : 0;
      if (!activeNodeNext) activeNodeNext = new Map();
      if (wait > 0) {
        if (isHeavy) hasUnsnapshottedMutable = true;
        activeNodeNext.set(path, { refIds: null, wireRef: null, sig: null, misses, wait, sent: false });
        return node;
      }
      const rid = nextRefId++;
      node.$d = rid;
      const entry = { refIds: [rid], wireRef: { $r: rid }, sig, misses, wait: 0, sent: false, rowEl: rowHs !== null ? snapRow(element) : null, rowHs };
      activeNodeNext.set(path, entry);
      pendingSent.push(entry);
      return node;
    }

    if (isHeavy && !myHasAutoRef) hasUnsnapshottedMutable = true;
    subtreeHasAutoRef = outerHasAutoRef || myHasAutoRef;
    return node;
  }

  // ------------------------------------------------------------------ dates

  const pad2 = (n) => (n < 10 ? "0" : "") + n;
  /** A Date (or a range of them) as the calendar strings `<DatePicker>` works in, in local time. */
  function calendarValue(value, time) {
    if (value instanceof Date) {
      if (isNaN(value.getTime())) return null;
      const day = value.getFullYear() + "-" + pad2(value.getMonth() + 1) + "-" + pad2(value.getDate());
      return time ? day + "T" + pad2(value.getHours()) + ":" + pad2(value.getMinutes()) : day;
    }
    if (Array.isArray(value)) return { start: calendarValue(value[0], false), end: calendarValue(value[1], false) };
    if (value && typeof value === "object" && ("start" in value || "end" in value || "from" in value || "to" in value)) {
      return { start: calendarValue(value.start !== undefined ? value.start : value.from, false), end: calendarValue(value.end !== undefined ? value.end : value.to, false) };
    }
    return value === undefined ? null : value;
  }

  // ------------------------------------------------------------------ list windows

  /** Rows rendered past each edge of what the host shows, and how close the edge may come before it moves. */
  const LIST_AHEAD = 24;
  const LIST_MARGIN = 6;
  /** Each windowed List's rendered rows by node path, with the component that renders it; null when the host draws every row. */
  let listWindows = null;

  function listWindow(path, props, count) {
    let w = listWindows.get(path);
    if (!w) {
      const estimate = typeof props.estimatedItemHeight === "number" && props.estimatedItemHeight > 0 ? props.estimatedItemHeight : 44;
      const height = typeof props.height === "number" ? props.height : viewport.height > 0 ? viewport.height : 800;
      w = { from: 0, to: Math.ceil(height / estimate) + LIST_AHEAD, count, owner: "" };
      listWindows.set(path, w);
    }
    w.owner = owner;
    w.count = count;
    const from = Math.min(w.from, Math.max(0, count - (w.to - w.from)));
    return { from: Math.max(0, from), to: Math.min(count, Math.max(from, 0) + (w.to - w.from)) };
  }

  /** The host shows rows `first`..`last` of a windowed List: render around them once they near an edge. */
  function moveListWindow(path, visible) {
    const w = listWindows && listWindows.get(path);
    if (!w || !visible) return;
    const first = Math.max(0, Math.floor(Number(visible.first) || 0));
    const last = Math.max(first, Math.floor(Number(visible.last) || 0));
    const topOk = w.from === 0 || first - w.from >= LIST_MARGIN;
    const bottomOk = w.to >= w.count || w.to - 1 - last >= LIST_MARGIN;
    if (first >= w.from && last < w.to && topOk && bottomOk) return;
    w.from = Math.max(0, first - LIST_AHEAD);
    w.to = Math.min(Math.max(w.count, last + 1), last + 1 + LIST_AHEAD);
    // The List's own path is dirty too, so a cached host element holding it (a memoized
    // `<List>` or a `<Scroll>` around one) renders again with the new rows.
    dirty.add(path);
    schedule(w.owner || undefined);
  }

  /** Host events carry one JSON value; handlers that take richer arguments are adapted here. */
  function wrapHandler(type, name, fn, props) {
    if (type === "Table" && name === "onRowPress") {
      const rows = props.rows || [];
      return (index) => fn(rows[index], index);
    }
    if (type === "Map" && name === "onMarkerPress") {
      const markers = Array.isArray(props.markers) ? props.markers : [];
      return (index) => fn(markers[index], index);
    }
    if (type === "List" && name === "onReorder") return (v) => fn(v && v.from, v && v.to);
    if (type === "Table" && name === "onSort") return (v) => fn(v && v.key, v && v.direction);
    return fn;
  }

  // ------------------------------------------------------------------ canvas draw recorder

  const num2 = (v) => (typeof v === "number" && v === v && v !== Infinity && v !== -Infinity ? Math.round(v * 100) / 100 : 0);
  const num3 = (v) => (typeof v === "number" && v === v && v !== Infinity && v !== -Infinity ? Math.round(v * 1000) / 1000 : 0);

  // Fixed-point values outside the fast range: NaN and ±Infinity are 0 (as the tuple encoding has
  // them), finite values clamp to what a 32-bit integer holds, and angles wrap to one turn so a
  // rotation that keeps growing (`g.rotate(time)`) keeps turning.
  const FIXED_MAX = 2147483647;
  function fixedBig(v, unit) {
    if (typeof v !== "number" || v !== v || v === Infinity || v === -Infinity) return 0;
    const scaled = Math.round(v * unit);
    return scaled > FIXED_MAX ? FIXED_MAX : scaled < -FIXED_MAX ? -FIXED_MAX : scaled;
  }
  const TURN = Math.PI * 2;
  function angleBig(v) {
    if (typeof v !== "number" || v !== v || v === Infinity || v === -Infinity) return 0;
    return Math.round((v % TURN) * 1000);
  }

  // Shared Graphics recorders: reused across every Canvas frame to eliminate per-frame closure churn.
  // Outside a draw (a view that kept `g` and calls it from a timer) they record nothing.
  // Compact mode writes pure integers (1/100 pt coords, 1/1000 angle/scale/alpha, pool indices) so
  // PsychoScript's JSON writer hits its zero-allocation integer fast path for every element of `a`.
  let cmdFlat = null;
  let cmdPool = null;
  let cmdColors = null;
  let c0 = "";
  let i0 = -1;
  let c1 = "";
  let i1 = -1;
  let cmdLegacy = null;

  function internColor(color) {
    if (color === c0) return i0;
    if (color === c1) return i1;
    let idx = cmdColors.get(color);
    if (idx === undefined) {
      idx = cmdPool.length;
      cmdPool.push(color);
      cmdColors.set(color, idx);
    }
    if (i0 < 0) { c0 = color; i0 = idx; }
    else if (i1 < 0) { c1 = color; i1 = idx; }
    return idx;
  }

  const pushPool = (val) => {
    const idx = cmdPool.length;
    cmdPool.push(val);
    return idx;
  };
  const pushStyle = (style) => (style && typeof style === "object" ? pushPool(style) : -1);

  const gCompact = {
    width: 0,
    height: 0,
    clear(color) {
      if (cmdFlat === null) return gCompact;
      cmdFlat.push(18, color ? internColor(String(color)) : -1);
      return gCompact;
    },
    rect(x, y, w, h, style) {
      if (cmdFlat === null) return gCompact;
      const ix = typeof x === "number" && x > -2e7 && x < 2e7 ? (x * 100 + (x < 0 ? -0.5 : 0.5)) | 0 : fixedBig(x, 100);
      const iy = typeof y === "number" && y > -2e7 && y < 2e7 ? (y * 100 + (y < 0 ? -0.5 : 0.5)) | 0 : fixedBig(y, 100);
      const iw = typeof w === "number" && w > -2e7 && w < 2e7 ? (w * 100 + (w < 0 ? -0.5 : 0.5)) | 0 : fixedBig(w, 100);
      const ih = typeof h === "number" && h > -2e7 && h < 2e7 ? (h * 100 + (h < 0 ? -0.5 : 0.5)) | 0 : fixedBig(h, 100);
      if (style && typeof style.fill === "string" && style.fill !== "" && !style.stroke && style.opacity === undefined && style.radius === undefined) {
        const f = style.fill;
        cmdFlat.push(3, ix, iy, iw, ih, f === c0 ? i0 : f === c1 ? i1 : internColor(f));
      } else {
        cmdFlat.push(4, ix, iy, iw, ih, pushStyle(style));
      }
      return gCompact;
    },
    circle(x, y, r, style) {
      if (cmdFlat === null) return gCompact;
      const ix = typeof x === "number" && x > -2e7 && x < 2e7 ? (x * 100 + (x < 0 ? -0.5 : 0.5)) | 0 : fixedBig(x, 100);
      const iy = typeof y === "number" && y > -2e7 && y < 2e7 ? (y * 100 + (y < 0 ? -0.5 : 0.5)) | 0 : fixedBig(y, 100);
      const ir = typeof r === "number" && r > -2e7 && r < 2e7 ? (r * 100 + (r < 0 ? -0.5 : 0.5)) | 0 : fixedBig(r, 100);
      if (style && typeof style.fill === "string" && style.fill !== "" && !style.stroke && style.opacity === undefined) {
        const f = style.fill;
        cmdFlat.push(1, ix, iy, ir, f === c0 ? i0 : f === c1 ? i1 : internColor(f));
      } else {
        cmdFlat.push(2, ix, iy, ir, pushStyle(style));
      }
      return gCompact;
    },
    ellipse(x, y, rx, ry, style) {
      if (cmdFlat === null) return gCompact;
      const ix = typeof x === "number" && x > -2e7 && x < 2e7 ? (x * 100 + (x < 0 ? -0.5 : 0.5)) | 0 : fixedBig(x, 100);
      const iy = typeof y === "number" && y > -2e7 && y < 2e7 ? (y * 100 + (y < 0 ? -0.5 : 0.5)) | 0 : fixedBig(y, 100);
      const irx = typeof rx === "number" && rx > -2e7 && rx < 2e7 ? (rx * 100 + (rx < 0 ? -0.5 : 0.5)) | 0 : fixedBig(rx, 100);
      const iry = typeof ry === "number" && ry > -2e7 && ry < 2e7 ? (ry * 100 + (ry < 0 ? -0.5 : 0.5)) | 0 : fixedBig(ry, 100);
      if (style && typeof style.fill === "string" && style.fill !== "" && !style.stroke && style.opacity === undefined) {
        const f = style.fill;
        cmdFlat.push(5, ix, iy, irx, iry, f === c0 ? i0 : f === c1 ? i1 : internColor(f));
      } else {
        cmdFlat.push(6, ix, iy, irx, iry, pushStyle(style));
      }
      return gCompact;
    },
    line(x1, y1, x2, y2, style) {
      if (cmdFlat === null) return gCompact;
      const ix1 = typeof x1 === "number" && x1 > -2e7 && x1 < 2e7 ? (x1 * 100 + (x1 < 0 ? -0.5 : 0.5)) | 0 : fixedBig(x1, 100);
      const iy1 = typeof y1 === "number" && y1 > -2e7 && y1 < 2e7 ? (y1 * 100 + (y1 < 0 ? -0.5 : 0.5)) | 0 : fixedBig(y1, 100);
      const ix2 = typeof x2 === "number" && x2 > -2e7 && x2 < 2e7 ? (x2 * 100 + (x2 < 0 ? -0.5 : 0.5)) | 0 : fixedBig(x2, 100);
      const iy2 = typeof y2 === "number" && y2 > -2e7 && y2 < 2e7 ? (y2 * 100 + (y2 < 0 ? -0.5 : 0.5)) | 0 : fixedBig(y2, 100);
      cmdFlat.push(7, ix1, iy1, ix2, iy2, pushStyle(style));
      return gCompact;
    },
    path(d, style) {
      if (cmdFlat === null) return gCompact;
      cmdFlat.push(8, pushPool(String(d)), pushStyle(style));
      return gCompact;
    },
    polyline(points, style) {
      if (cmdFlat === null) return gCompact;
      const n = points ? points.length : 0;
      cmdFlat.push(9, pushStyle(style), n);
      for (let i = 0; i < n; i++) {
        const v = points[i];
        cmdFlat.push(typeof v === "number" && v > -2e7 && v < 2e7 ? (v * 100 + (v < 0 ? -0.5 : 0.5)) | 0 : fixedBig(v, 100));
      }
      return gCompact;
    },
    text(text, x, y, style) {
      if (cmdFlat === null) return gCompact;
      const ix = typeof x === "number" && x > -2e7 && x < 2e7 ? (x * 100 + (x < 0 ? -0.5 : 0.5)) | 0 : fixedBig(x, 100);
      const iy = typeof y === "number" && y > -2e7 && y < 2e7 ? (y * 100 + (y < 0 ? -0.5 : 0.5)) | 0 : fixedBig(y, 100);
      cmdFlat.push(10, pushPool(String(text)), ix, iy, pushStyle(style));
      return gCompact;
    },
    image(src, x, y, w, h) {
      if (cmdFlat === null) return gCompact;
      const ix = typeof x === "number" && x > -2e7 && x < 2e7 ? (x * 100 + (x < 0 ? -0.5 : 0.5)) | 0 : fixedBig(x, 100);
      const iy = typeof y === "number" && y > -2e7 && y < 2e7 ? (y * 100 + (y < 0 ? -0.5 : 0.5)) | 0 : fixedBig(y, 100);
      const iw = typeof w === "number" && w > -2e7 && w < 2e7 ? (w * 100 + (w < 0 ? -0.5 : 0.5)) | 0 : fixedBig(w, 100);
      const ih = typeof h === "number" && h > -2e7 && h < 2e7 ? (h * 100 + (h < 0 ? -0.5 : 0.5)) | 0 : fixedBig(h, 100);
      cmdFlat.push(11, pushPool(String(src)), ix, iy, iw, ih);
      return gCompact;
    },
    save() {
      if (cmdFlat === null) return gCompact;
      cmdFlat.push(12);
      return gCompact;
    },
    restore() {
      if (cmdFlat === null) return gCompact;
      cmdFlat.push(13);
      return gCompact;
    },
    translate(x, y) {
      if (cmdFlat === null) return gCompact;
      const ix = typeof x === "number" && x > -2e7 && x < 2e7 ? (x * 100 + (x < 0 ? -0.5 : 0.5)) | 0 : fixedBig(x, 100);
      const iy = typeof y === "number" && y > -2e7 && y < 2e7 ? (y * 100 + (y < 0 ? -0.5 : 0.5)) | 0 : fixedBig(y, 100);
      cmdFlat.push(14, ix, iy);
      return gCompact;
    },
    rotate(radians) {
      if (cmdFlat === null) return gCompact;
      const ir = typeof radians === "number" && radians > -2e6 && radians < 2e6 ? (radians * 1000 + (radians < 0 ? -0.5 : 0.5)) | 0 : angleBig(radians);
      cmdFlat.push(15, ir);
      return gCompact;
    },
    scale(x, y) {
      if (cmdFlat === null) return gCompact;
      const ix = typeof x === "number" && x > -2e6 && x < 2e6 ? (x * 1000 + (x < 0 ? -0.5 : 0.5)) | 0 : fixedBig(x, 1000);
      const iy = y === undefined ? ix : typeof y === "number" && y > -2e6 && y < 2e6 ? (y * 1000 + (y < 0 ? -0.5 : 0.5)) | 0 : fixedBig(y, 1000);
      cmdFlat.push(16, ix, iy);
      return gCompact;
    },
    alpha(a) {
      if (cmdFlat === null) return gCompact;
      const ia = typeof a === "number" && a > -2e6 && a < 2e6 ? (a * 1000 + (a < 0 ? -0.5 : 0.5)) | 0 : fixedBig(a, 1000);
      cmdFlat.push(17, ia);
      return gCompact;
    },
  };

  const gLegacy = {
    width: 0,
    height: 0,
    clear(color) { if (cmdLegacy === null) return gLegacy; cmdLegacy.push(["clear", color || null]); return gLegacy; },
    rect(x, y, w, h, style) { if (cmdLegacy === null) return gLegacy; cmdLegacy.push(["rect", num2(x), num2(y), num2(w), num2(h), style || {}]); return gLegacy; },
    circle(x, y, r, style) { if (cmdLegacy === null) return gLegacy; cmdLegacy.push(["circle", num2(x), num2(y), num2(r), style || {}]); return gLegacy; },
    ellipse(x, y, rx, ry, style) { if (cmdLegacy === null) return gLegacy; cmdLegacy.push(["ellipse", num2(x), num2(y), num2(rx), num2(ry), style || {}]); return gLegacy; },
    line(x1, y1, x2, y2, style) { if (cmdLegacy === null) return gLegacy; cmdLegacy.push(["line", num2(x1), num2(y1), num2(x2), num2(y2), style || {}]); return gLegacy; },
    path(d, style) { if (cmdLegacy === null) return gLegacy; cmdLegacy.push(["path", String(d), style || {}]); return gLegacy; },
    polyline(points, style) {
      if (cmdLegacy === null) return gLegacy;
      const pts = [];
      if (points) for (let i = 0; i < points.length; i++) pts.push(num2(points[i]));
      cmdLegacy.push(["poly", pts, style || {}]);
      return gLegacy;
    },
    text(text, x, y, style) { if (cmdLegacy === null) return gLegacy; cmdLegacy.push(["text", String(text), num2(x), num2(y), style || {}]); return gLegacy; },
    image(src, x, y, w, h) { if (cmdLegacy === null) return gLegacy; cmdLegacy.push(["image", String(src), num2(x), num2(y), num2(w), num2(h)]); return gLegacy; },
    save() { if (cmdLegacy === null) return gLegacy; cmdLegacy.push(["save"]); return gLegacy; },
    restore() { if (cmdLegacy === null) return gLegacy; cmdLegacy.push(["restore"]); return gLegacy; },
    translate(x, y) { if (cmdLegacy === null) return gLegacy; cmdLegacy.push(["translate", num2(x), num2(y)]); return gLegacy; },
    rotate(radians) { if (cmdLegacy === null) return gLegacy; cmdLegacy.push(["rotate", num3(radians)]); return gLegacy; },
    scale(x, y) { if (cmdLegacy === null) return gLegacy; const sx = num2(x); cmdLegacy.push(["scale", sx, y === undefined ? sx : num2(y)]); return gLegacy; },
    alpha(a) { if (cmdLegacy === null) return gLegacy; cmdLegacy.push(["alpha", num2(a)]); return gLegacy; },
  };

  function drawCommands(props) {
    if (useCompactCanvas) {
      const prevFlat = cmdFlat;
      const prevPool = cmdPool;
      const prevColors = cmdColors;
      const prevC0 = c0, prevI0 = i0, prevC1 = c1, prevI1 = i1;
      const prevW = gCompact.width;
      const prevH = gCompact.height;
      const flat = [];
      const pool = [];
      cmdFlat = flat;
      cmdPool = pool;
      cmdColors = new Map();
      c0 = ""; i0 = -1; c1 = ""; i1 = -1;
      gCompact.width = props.width || 0;
      gCompact.height = props.height || 0;
      try {
        props.draw(gCompact);
      } finally {
        cmdFlat = prevFlat;
        cmdPool = prevPool;
        cmdColors = prevColors;
        c0 = prevC0; i0 = prevI0; c1 = prevC1; i1 = prevI1;
        gCompact.width = prevW;
        gCompact.height = prevH;
      }
      return pool.length > 0 ? { $: 2, a: flat, p: pool } : { $: 2, a: flat };
    }
    const prevLegacy = cmdLegacy;
    const prevW = gLegacy.width;
    const prevH = gLegacy.height;
    const commands = [];
    cmdLegacy = commands;
    gLegacy.width = props.width || 0;
    gLegacy.height = props.height || 0;
    try {
      props.draw(gLegacy);
    } finally {
      cmdLegacy = prevLegacy;
      gLegacy.width = prevW;
      gLegacy.height = prevH;
    }
    return commands;
  }

  // ------------------------------------------------------------------ canvas-only diff

  function sameDeep(a, b) {
    if (a === b) return true;
    if (a === null || b === null || typeof a !== "object" || typeof b !== "object") return false;
    const aArr = Array.isArray(a);
    if (aArr !== Array.isArray(b)) return false;
    if (aArr) {
      if (a.length !== b.length) return false;
      for (let i = 0; i < a.length; i++) if (!sameDeep(a[i], b[i])) return false;
      return true;
    }
    let count = 0;
    for (const k in a) {
      count++;
      if (!(k in b) || !sameDeep(a[k], b[k])) return false;
    }
    for (const k in b) {
      if (!(k in a)) return false;
      count--;
    }
    return count === 0;
  }

  function samePropsExcept(a, b, skip) {
    if (a === b) return true;
    if (!a || !b) return !a && !b;
    let count = 0;
    for (const k in a) {
      if (k === skip) continue;
      count++;
      const av = a[k];
      const bv = b[k];
      if (av !== bv) {
        if (!(k in b) || !sameDeep(av, bv)) return false;
      }
    }
    for (const k in b) {
      if (k === skip) continue;
      if (!(k in a)) return false;
      count--;
    }
    return count === 0;
  }

  function sameCommands(a, b) {
    if (a === b) return true;
    if (a && b && a.$ === 2 && b.$ === 2) {
      const aa = a.a;
      const ba = b.a;
      if (aa.length !== ba.length) return false;
      for (let i = 0; i < aa.length; i++) if (aa[i] !== ba[i]) return false;
      return sameDeep(a.p, b.p);
    }
    return false;
  }

  /**
   * True when `next` differs from `prev` only in `<Canvas>` draw commands (or not at all).
   * Pushes `[canvasId, nextCommands, prevPropsObj]` for each changed canvas into `patches`.
   */
  function canvasOnlyDiff(prev, next, patches) {
    if (prev === next) return true;
    if (typeof prev !== "object" || prev === null || typeof next !== "object" || next === null) return false;
    if (next.$r !== undefined) return prev.$r === next.$r || prev.$d === next.$r;
    if (prev.$r !== undefined) return false;
    if (prev.t !== next.t || prev.k !== next.k) return false;
    if (!samePropsExcept(prev.h, next.h, null)) return false;
    if (next.t === "Canvas" && next.p && typeof next.p.$c === "number") {
      if (!samePropsExcept(prev.p, next.p, "commands")) return false;
      if (prev.c || next.c) return false;
      if (!sameCommands(prev.p && prev.p.commands, next.p.commands)) {
        patches.push([next.p.$c, next.p.commands, prev.p]);
      }
      return true;
    }
    if (!samePropsExcept(prev.p, next.p, null)) return false;
    const pc = prev.c;
    const nc = next.c;
    if (!pc && !nc) return true;
    if (!pc || !nc || pc.length !== nc.length) return false;
    for (let i = 0; i < nc.length; i++) {
      if (!canvasOnlyDiff(pc[i], nc[i], patches)) return false;
    }
    return true;
  }

  function unmount(path, inst) {
    releaseRefs(inst);
    releaseHostMap(inst.hosts);
    inst.hosts = null;
    releaseHostMap(inst.nodeRefs);
    inst.nodeRefs = null;
    inst.storageSetters = null;
    clearInstanceReads(path, inst);
    viewportReaders.delete(path);
    for (const hook of inst.hooks) {
      if (hook && hook.k === "effect" && typeof hook.cleanup === "function") {
        const cleanup = hook.cleanup;
        hook.cleanup = null;
        guard("effect", cleanup);
      }
    }
    instances.delete(path);
  }

  function flush() {
    scheduled = false;
    if (!root) return;
    renderEpoch++;
    seen = new Set();
    seenProviders = new Set();
    usedHandlerIds = new Map();
    handlers = new Map();
    keyHandlers = new Map();
    effects = [];
    pendingSent = [];
    anyCanvas = false;
    subtreeHasCanvas = false;
    subtreeHasAutoRef = false;
    cacheableHostDepth = 0;
    inSlotDepth = 0;
    activeCacheHostPath = "";
    hasUnsnapshottedMutable = false;
    storageFallbackAll = false;
    dataFallbackAll = false;
    const out = [];
    rendering = true;
    try {
      renderInto(h(root, null), "", out);
    } catch (error) {
      dirty.clear();
      // What this pass changed is half done: the next render starts over from the root and is
      // sent whole, not as canvas patches against the tree before it.
      renderAll = true;
      lastTree = null;
      for (let i = 0; i < pendingSent.length; i++) {
        pendingSent[i].out = null;
        pendingSent[i].el = null;
        pendingSent[i].sig = null;
      }
      pendingSent = [];
      fail("render", error);
      return;
    } finally {
      rendering = false;
      activeCacheHostPath = "";
    }
    dirty.clear();
    renderAll = false;
    handlerIds = usedHandlerIds;
    let unmountedAny = false;
    for (const [path, inst] of instances) {
      if (!seen.has(path)) {
        unmount(path, inst);
        unmountedAny = true;
      }
    }
    if (providerValues.size > 0) {
      for (const path of providerValues.keys()) {
        if (!seenProviders.has(path)) providerValues.delete(path);
      }
    }
    if (listWindows) for (const [path, w] of listWindows) if (!instances.has(w.owner)) listWindows.delete(path);
    const keys = Array.from(keyHandlers.keys());
    const keyList = keys.join("\n");
    const tree = out.length === 0 ? null : out.length === 1 ? out[0] : { t: "Column", c: out };

    let sentCanvasOnly = false;
    if (
      useCanvasPatch &&
      !hasUnsnapshottedMutable &&
      lastTree !== null &&
      !unmountedAny &&
      keyList === lastKeys &&
      pendingSent.length === 0 &&
      (anyCanvas || deadRefs.length === 0)
    ) {
      const patches = [];
      if (canvasOnlyDiff(lastTree, tree, patches)) {
        if (patches.length > 0) {
          rev += 1;
          const wire = new Array(patches.length);
          for (let i = 0; i < patches.length; i++) {
            const p = patches[i];
            if (p[2]) p[2].commands = p[1];
            wire[i] = [p[0], p[1]];
          }
          post({ t: "canvas", rev, c: wire });
          sentCanvasOnly = true;
        } else if (deadRefs.length === 0) {
          sentCanvasOnly = true;
        }
      }
    }

    if (!sentCanvasOnly) {
      rev += 1;
      const message = { t: "render", rev, tree };
      if (keyList !== lastKeys) {
        message.keys = keys;
        lastKeys = keyList;
      }
      if (useTreeRefs && deadRefs.length > 0) {
        message.drop = deadRefs;
        deadRefs = [];
      }
      post(message);
      lastTree = tree;
      for (let i = 0; i < pendingSent.length; i++) pendingSent[i].sent = true;
      pendingSent = [];
    }

    const run = effects;
    effects = [];
    for (const effect of run) {
      if (typeof effect.hook.cleanup === "function") guard("effect", effect.hook.cleanup);
      effect.hook.cleanup = null;
      guard("effect", () => {
        const cleanup = effect.fn();
        effect.hook.cleanup = typeof cleanup === "function" ? cleanup : null;
      });
    }
  }

  // ------------------------------------------------------------------ hooks

  function hook(kind, make) {
    if (!current) throw new Error("Hooks can only be called inside a component, while it renders.");
    const inst = current.inst;
    const index = hookIndex++;
    // A hot swap carries state by signature, not position, like React Fast Refresh: a hook the
    // agent adds, removes or reorders doesn't shift values into the wrong hooks, and one whose
    // initial value changed starts fresh. Repeats (a custom hook called twice) count up.
    const base = (kind === "state" || kind === "reducer") && pendingKey !== null ? kind + ":" + pendingKey : kind;
    pendingKey = null;
    const keys = current.keys || (current.keys = {});
    const seenCount = (keys[base] = (keys[base] || 0) + 1);
    const key = base + "~" + seenCount;
    let slot = inst.hooks[index];
    if (!slot || slot.k !== kind || slot.key !== key) {
      slot = make(restored(current.path, key));
      slot.k = kind;
      slot.key = key;
      inst.hooks[index] = slot;
    }
    return slot;
  }

  function restored(path, key) {
    const saved = restore[path];
    if (!saved || !Object.prototype.hasOwnProperty.call(saved, key)) return undefined;
    return { value: saved[key] };
  }

  function useState(initial) {
    const path = current && current.path;
    const slot = hook("state", (prior) => {
      const s = { v: prior ? prior.value : typeof initial === "function" ? initial() : initial };
      s.set = (next) => {
        const value = typeof next === "function" ? next(s.v) : next;
        if (Object.is(value, s.v)) return;
        s.v = value;
        schedule(path);
      };
      return s;
    });
    return [slot.v, slot.set];
  }

  function useReducer(reducer, initialArg, init) {
    const path = current && current.path;
    const slot = hook("reducer", (prior) => {
      const s = { v: prior ? prior.value : init ? init(initialArg) : initialArg };
      s.dispatch = (action) => {
        const value = s.reducer(s.v, action);
        if (Object.is(value, s.v)) return;
        s.v = value;
        schedule(path);
      };
      return s;
    });
    slot.reducer = reducer;
    return [slot.v, slot.dispatch];
  }

  const depsChanged = (a, b) => !a || !b || a.length !== b.length || a.some((v, i) => !Object.is(v, b[i]));

  function useEffect(fn, deps) {
    const slot = hook("effect", () => ({ deps: undefined, cleanup: null, first: true }));
    if (slot.first || deps === undefined || depsChanged(slot.deps, deps)) {
      slot.first = false;
      slot.deps = deps;
      effects.push({ hook: slot, fn });
    }
  }

  function useMemo(make, deps) {
    const slot = hook("memo", () => ({ deps: undefined, v: undefined, first: true }));
    if (slot.first || depsChanged(slot.deps, deps)) {
      slot.first = false;
      slot.deps = deps;
      slot.v = make();
    }
    return slot.v;
  }

  const useCallback = (fn, deps) => useMemo(() => fn, deps);

  function useRef(initial) {
    return hook("ref", () => ({ current: initial }));
  }

  function readContext(context) {
    const id = context.$$context;
    for (let i = contextStack.length - 1; i >= 0; i--) if (contextStack[i].context === id) return contextStack[i].value;
    return context.value;
  }

  function useContext(context) {
    const value = readContext(context);
    if (current) (current.inst.contexts || (current.inst.contexts = [])).push({ context, value });
    return value;
  }

  /** Components that read a storage key (or all keys): a change only re-renders readers of that key. */
  const storageReaders = new Map();
  const storageAllReaders = new Set();
  const dataReaders = new Set();
  let storageFallbackAll = false;
  let dataFallbackAll = false;

  function clearInstanceReads(path, inst) {
    if (inst.readStorageKeys) {
      for (const k of inst.readStorageKeys) {
        const set = storageReaders.get(k);
        if (set) {
          set.delete(path);
          if (set.size === 0) storageReaders.delete(k);
        }
      }
      inst.readStorageKeys = null;
    }
    if (inst.readStorageAll) {
      storageAllReaders.delete(path);
      inst.readStorageAll = false;
    }
    if (inst.readData) {
      dataReaders.delete(path);
      inst.readData = false;
    }
    inst.readStorageHostPaths = null;
    inst.readDataHostPaths = null;
  }

  function restoreHostReads(ownerPath, entry) {
    if (!ownerPath || !entry) return;
    const inst = instances.get(ownerPath);
    if (!inst) return;
    const hp = entry.hostPath;
    if (entry.readStorageKeys) {
      for (const k of entry.readStorageKeys) {
        let set = storageReaders.get(k);
        if (!set) storageReaders.set(k, (set = new Set()));
        set.add(ownerPath);
        (inst.readStorageKeys || (inst.readStorageKeys = new Set())).add(k);
        if (hp) {
          const hm = inst.readStorageHostPaths || (inst.readStorageHostPaths = new Map());
          let hs = hm.get(k);
          if (!hs) hm.set(k, (hs = new Set()));
          hs.add(hp);
        }
      }
    }
    if (entry.readStorageAll) {
      storageAllReaders.add(ownerPath);
      inst.readStorageAll = true;
      if (hp) {
        const hm = inst.readStorageHostPaths || (inst.readStorageHostPaths = new Map());
        let hs = hm.get("*");
        if (!hs) hm.set("*", (hs = new Set()));
        hs.add(hp);
      }
    }
    if (entry.readData) {
      dataReaders.add(ownerPath);
      inst.readData = true;
      if (hp) (inst.readDataHostPaths || (inst.readDataHostPaths = new Set())).add(hp);
    }
  }

  function trackStorageRead(k) {
    if (!rendering) return;
    const path = current ? current.path : owner;
    if (!path) {
      storageFallbackAll = true;
      return;
    }
    const inst = current ? current.inst : instances.get(path);
    if (!inst) {
      storageFallbackAll = true;
      return;
    }
    let set = storageReaders.get(k);
    if (!set) {
      set = new Set();
      storageReaders.set(k, set);
    }
    set.add(path);
    (inst.readStorageKeys || (inst.readStorageKeys = new Set())).add(k);
    if (activeCacheHostPath) {
      let hostMap = inst.readStorageHostPaths;
      if (!hostMap) hostMap = inst.readStorageHostPaths = new Map();
      let hset = hostMap.get(k);
      if (!hset) {
        hset = new Set();
        hostMap.set(k, hset);
      }
      hset.add(activeCacheHostPath);
      if (activeCollector && activeCollector !== inst) {
        (activeCollector.readStorageKeys || (activeCollector.readStorageKeys = new Set())).add(k);
      }
    }
  }

  function trackStorageAllRead() {
    if (!rendering) return;
    const path = current ? current.path : owner;
    if (!path) {
      storageFallbackAll = true;
      return;
    }
    const inst = current ? current.inst : instances.get(path);
    if (!inst) {
      storageFallbackAll = true;
      return;
    }
    storageAllReaders.add(path);
    inst.readStorageAll = true;
    if (activeCacheHostPath) {
      let hostMap = inst.readStorageHostPaths;
      if (!hostMap) hostMap = inst.readStorageHostPaths = new Map();
      let hset = hostMap.get("*");
      if (!hset) {
        hset = new Set();
        hostMap.set("*", hset);
      }
      hset.add(activeCacheHostPath);
      if (activeCollector && activeCollector !== inst) activeCollector.readStorageAll = true;
    }
  }

  function dirtyStorageHostPaths(inst, k) {
    const hostMap = inst && inst.readStorageHostPaths;
    if (!hostMap) return;
    const hset = k === null ? null : hostMap.get(k);
    if (hset) for (const hp of hset) dirty.add(hp);
    const allSet = hostMap.get("*");
    if (allSet) for (const hp of allSet) dirty.add(hp);
    if (k === null) {
      for (const s of hostMap.values()) for (const hp of s) dirty.add(hp);
    }
  }

  function scheduleStorageKey(k) {
    if (storageFallbackAll) {
      schedule();
      return;
    }
    const readers = storageReaders.get(k);
    if (readers) {
      for (const path of readers) {
        const inst = instances.get(path);
        if (inst) {
          dirtyStorageHostPaths(inst, k);
          schedule(path);
        } else {
          readers.delete(path);
        }
      }
      if (readers.size === 0) storageReaders.delete(k);
    }
    for (const path of storageAllReaders) {
      const inst = instances.get(path);
      if (inst) {
        dirtyStorageHostPaths(inst, k);
        schedule(path);
      } else {
        storageAllReaders.delete(path);
      }
    }
  }

  function scheduleStorageAll() {
    if (storageFallbackAll) {
      schedule();
      return;
    }
    for (const [k, readers] of storageReaders) {
      for (const path of readers) {
        const inst = instances.get(path);
        if (inst) {
          dirtyStorageHostPaths(inst, null);
          schedule(path);
        } else {
          readers.delete(path);
        }
      }
      if (readers.size === 0) storageReaders.delete(k);
    }
    for (const path of storageAllReaders) {
      const inst = instances.get(path);
      if (inst) {
        dirtyStorageHostPaths(inst, null);
        schedule(path);
      } else {
        storageAllReaders.delete(path);
      }
    }
  }

  function useStorage(key, initial) {
    const k = String(key);
    trackStorageRead(k);
    const value = Object.prototype.hasOwnProperty.call(storage, k) ? storage[k] : initial;
    if (current) {
      const site = ++current.storageSeq;
      const skey = site + "\0" + k;
      const prevSetters = current.prevStorageSetters;
      let entry = prevSetters ? prevSetters.get(skey) : undefined;
      if (!entry) {
        entry = { initial };
        entry.set = (next) => {
          const prev = Object.prototype.hasOwnProperty.call(storage, k) ? storage[k] : entry.initial;
          const v = typeof next === "function" ? next(prev) : next;
          if (Object.is(v, prev)) return;
          storage[k] = v;
          call("storage.set", [k, v]).catch(() => {});
          scheduleStorageKey(k);
        };
      } else {
        entry.initial = initial;
      }
      current.getNextStorageSetters().set(skey, entry);
      return [value, entry.set];
    }
    const set = (next) => {
      const prev = Object.prototype.hasOwnProperty.call(storage, k) ? storage[k] : initial;
      const v = typeof next === "function" ? next(prev) : next;
      if (Object.is(v, prev)) return;
      storage[k] = v;
      call("storage.set", [k, v]).catch(() => {});
      scheduleStorageKey(k);
    };
    return [value, set];
  }

  function trackDataRead() {
    if (!rendering) return;
    const path = current ? current.path : owner;
    if (!path) {
      dataFallbackAll = true;
      return;
    }
    const inst = current ? current.inst : instances.get(path);
    if (!inst) {
      dataFallbackAll = true;
      return;
    }
    dataReaders.add(path);
    inst.readData = true;
    if (activeCacheHostPath) {
      (inst.readDataHostPaths || (inst.readDataHostPaths = new Set())).add(activeCacheHostPath);
      if (activeCollector && activeCollector !== inst) activeCollector.readData = true;
    }
  }

  function scheduleDataReaders() {
    if (dataFallbackAll) {
      schedule();
      return;
    }
    for (const path of dataReaders) {
      const inst = instances.get(path);
      if (inst) {
        if (inst.readDataHostPaths) for (const hp of inst.readDataHostPaths) dirty.add(hp);
        schedule(path);
      } else {
        dataReaders.delete(path);
      }
    }
  }

  const useData = () => {
    trackDataRead();
    return data;
  };
  /** Components that read the viewport: only a change they can see renders again. */
  const viewportReaders = new Set();
  const useViewport = () => {
    if (current) viewportReaders.add(current.path);
    return viewport;
  };
  const useTheme = () => theme;

  // `active === false` stops asking for frames (an animation at rest costs nothing); true again picks up with dt 0.
  function useFrame(fn, active) {
    const ref = useRef(fn);
    ref.current = fn;
    const on = active !== false;
    useEffect(() => {
      if (!on) return undefined;
      let live = true;
      let last = null;
      let pending = 0;
      const tick = (time) => {
        pending = 0;
        if (!live) return;
        const dt = last === null ? 0 : time - last;
        last = time;
        ref.current(dt, time);
        if (live) pending = requestAnimationFrame(tick);
      };
      pending = requestAnimationFrame(tick);
      return () => {
        live = false;
        if (pending) cancelAnimationFrame(pending);
      };
    }, [on]);
  }

  function useInterval(fn, ms) {
    const ref = useRef(fn);
    ref.current = fn;
    useEffect(() => {
      if (ms === null || ms === undefined) return undefined;
      const id = setInterval(() => ref.current(), ms);
      return () => clearInterval(id);
    }, [ms]);
  }

  function useKey(chords, fn) {
    const list = Array.isArray(chords) ? chords : [chords];
    for (let i = 0; i < list.length; i++) {
      const chord = String(list[i]);
      keyHandlers.set(chord, fn);
      if (activeCollector) {
        const ok = activeCollector.ownKeys || (activeCollector.ownKeys = []);
        ok.push([chord, fn]);
      }
    }
  }

  // ------------------------------------------------------------------ timers

  let timerSeq = 0;
  const timers = new Set();

  function setTimeout(fn, ms, ...args) {
    const id = ++timerSeq;
    timers.add(id);
    __host.sleep(Math.max(0, Number(ms) || 0)).then(() => {
      if (!timers.delete(id)) return;
      guard("timer", () => fn.apply(null, args));
    });
    return id;
  }

  function setInterval(fn, ms) {
    const id = ++timerSeq;
    const every = Math.max(4, Number(ms) || 0);
    timers.add(id);
    const tick = () =>
      __host.sleep(every).then(() => {
        if (!timers.has(id)) return;
        guard("timer", fn);
        tick();
      });
    tick();
    return id;
  }

  const clearTimeout = (id) => {
    timers.delete(id);
  };
  // Intervals share the timer ids, so clearing one is the same call.
  const clearInterval = clearTimeout;

  let frameCallbacks = [];
  let frameRequested = false;
  let frameSeq = 0;

  function requestAnimationFrame(fn) {
    const id = ++frameSeq;
    frameCallbacks.push({ id, fn });
    if (!frameRequested) {
      frameRequested = true;
      post({ t: "frame" });
    }
    return id;
  }

  function cancelAnimationFrame(id) {
    frameCallbacks = frameCallbacks.filter((entry) => entry.id !== id);
  }

  // ------------------------------------------------------------------ host calls

  let callSeq = 0;
  const calls = new Map();

  function call(method, args, progress) {
    const id = ++callSeq;
    post({ t: "call", id, m: method, a: args || [] });
    return new Promise((resolve, reject) => {
      calls.set(id, { resolve, reject, progress });
    });
  }

  function response(reply) {
    const status = reply.status;
    const body = typeof reply.body === "string" ? reply.body : "";
    return {
      ok: status >= 200 && status < 300,
      status,
      statusText: reply.statusText || "",
      headers: reply.headers || {},
      url: reply.url,
      text: () => Promise.resolve(body),
      json: () => Promise.resolve(JSON.parse(body)),
    };
  }

  // ------------------------------------------------------------------ files and sound

  const toBase64 = (bytes) => {
    if (typeof bytes.toBase64 === "function") return bytes.toBase64();
    const parts = [];
    for (let i = 0; i < bytes.length; i += 8192) parts.push(String.fromCharCode.apply(null, Array.from(bytes.subarray(i, i + 8192))));
    return btoa(parts.join(""));
  };
  const fromBase64 = (text) => {
    if (typeof Uint8Array.fromBase64 === "function") return Uint8Array.fromBase64(text);
    const s = atob(text);
    const out = new Uint8Array(s.length);
    for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
    return out;
  };
  const hidden = (target, name, value) => Object.defineProperty(target, name, { value, enumerable: false });

  /**
   * The handle of each file this view was handed, by its `src` (a recording) and `path`: a copy of the file object
   * (`{ ...audio, text }`) loses the hidden handle, and still names the same file through these.
   */
  const fileIds = new Map();
  const rememberFile = (key, id) => {
    if (typeof key !== "string" || !key) return;
    fileIds.delete(key);
    fileIds.set(key, id);
    if (fileIds.size > 2000) fileIds.delete(fileIds.keys().next().value);
  };

  /** A picked file as the view sees it: its facts as plain data (so it can go into useStorage), plus `bytes()` and `base64()`. */
  function pickedFile(reply) {
    if (!reply || typeof reply !== "object") return null;
    const file = {};
    for (const k in reply) if (k !== "id") file[k] = reply[k];
    const id = reply.id;
    rememberFile(reply.src, id);
    rememberFile(reply.path, id);
    const read = () => call("file.read", [id]);
    hidden(file, "$file", id);
    hidden(file, "base64", read);
    hidden(file, "bytes", () => read().then(fromBase64));
    return file;
  }

  /** What `saveFile` / `keepFile` were handed, in a shape the host can take. */
  function fileContent(content) {
    if (content instanceof Uint8Array) return { $bytes: toBase64(content) };
    if (content && typeof content === "object" && !Array.isArray(content)) {
      if (typeof content.$file === "string") return { $file: content.$file };
      // A copy of a file this view was handed (`{ ...audio, text }`): the same file.
      const known = (typeof content.src === "string" && fileIds.get(content.src)) || (typeof content.path === "string" && fileIds.get(content.path));
      if (known) return { $file: known };
      // A picked file kept in useStorage has lost its handle: what it still carries.
      if (typeof content.name === "string" && typeof content.size === "number") {
        if (typeof content.dataUrl === "string") return content.dataUrl;
        if (typeof content.text === "string") return content.text;
      }
    }
    return content;
  }
  const fileName = (content, fallback) => (content && typeof content === "object" && typeof content.name === "string" && content.name ? content.name : fallback);

  function playSound(sound, options) {
    return call("sound.play", [sound === undefined || sound === null ? "chime" : sound, options || {}]).then(
      () => undefined,
      () => undefined,
    );
  }
  const sound = (s, options) => playSound(s, options);
  sound.play = playSound;

  /** An image `ask` can look at, in a shape the host takes: a data: URI, an https or `stella://drive` URL, or bytes. */
  function askImage(image) {
    if (image instanceof Uint8Array) return { $bytes: toBase64(image) };
    if (image && typeof image === "object") {
      if (typeof image.dataUrl === "string") return image.dataUrl;
      if (typeof image.src === "string") return image.src;
      if (typeof image.url === "string") return image.url;
      if (typeof image.uri === "string") return image.uri;
    }
    return image;
  }

  /**
   * `stella.ask(prompt, options)`: the host answers with text, or with parsed JSON when the options
   * carry a schema. `onStream(text, delta, partial)` (or `onDelta(delta, text)`) gets the reply as it
   * is written; hosts that can't stream call it once with the whole reply.
   */
  function ask(prompt, options) {
    const o = options && typeof options === "object" && !Array.isArray(options) ? options : typeof options === "string" ? { system: options } : {};
    const onStream = typeof o.onStream === "function" ? o.onStream : typeof o.onText === "function" ? o.onText : typeof o.onPartial === "function" ? o.onPartial : null;
    const onDelta = typeof o.onDelta === "function" ? o.onDelta : typeof o.onChunk === "function" ? o.onChunk : typeof o.onToken === "function" ? o.onToken : null;
    const send = {};
    for (const key in o) if (typeof o[key] !== "function" && key !== "signal") send[key] = o[key];
    if (o.images !== undefined || o.image !== undefined) {
      const given = o.images !== undefined ? o.images : o.image;
      send.images = (Array.isArray(given) ? given : [given]).map(askImage);
      delete send.image;
    }
    const streaming = Boolean(onStream || onDelta);
    if (streaming) send.stream = true;
    let text = "";
    let streamed = false;
    const tell = (all, delta, partial) => {
      if (onStream) guard("event", () => onStream(all, delta, partial));
      if (onDelta && delta) guard("event", () => onDelta(delta, all));
    };
    const progress = streaming
      ? (v) => {
          if (!v || typeof v !== "object") return;
          streamed = true;
          const delta = typeof v.delta === "string" ? v.delta : "";
          text = typeof v.text === "string" ? v.text : text + delta;
          tell(text, delta, v.partial);
        }
      : undefined;
    return call("ask", [String(prompt === undefined || prompt === null ? "" : prompt), send], progress).then((value) => {
      if (streaming && !streamed) {
        const all = typeof value === "string" ? value : JSON.stringify(value);
        tell(all, all, typeof value === "string" ? undefined : value);
      }
      return value;
    });
  }

  /**
   * A folder the user picked for the view: its facts as plain data (`id`, `name`, and `path` on a desktop), plus
   * methods that work only inside it. Every path is relative to the folder ("photos/beach.jpg", "" for the folder).
   */
  function folderHandle(reply) {
    if (!reply || typeof reply !== "object") return null;
    const folder = {};
    for (const k in reply) folder[k] = reply[k];
    const id = reply.id;
    const op = (name, args) => call("folder", [id, name].concat(args));
    const rel = (path) => (path === undefined || path === null ? "" : String(path));
    hidden(folder, "list", (path, options) => {
      if (path && typeof path === "object") return op("list", ["", path]);
      return op("list", [rel(path), options || {}]);
    });
    hidden(folder, "stat", (path) => op("stat", [rel(path)]));
    hidden(folder, "exists", (path) => op("stat", [rel(path)]).then((entry) => entry !== null));
    hidden(folder, "readText", (path) => op("readText", [rel(path)]));
    hidden(folder, "readBytes", (path) => op("readBytes", [rel(path)]).then(fromBase64));
    hidden(folder, "file", (path, options) => op("file", [rel(path), options || {}]).then(pickedFile));
    hidden(folder, "writeText", (path, text) => op("writeText", [rel(path), String(text === undefined || text === null ? "" : text)]));
    hidden(folder, "writeBytes", (path, content) => op("writeBytes", [rel(path), fileContent(content)]));
    hidden(folder, "mkdir", (path) => op("mkdir", [rel(path)]));
    const move = (from, to, options) => op("move", [rel(from), rel(to), options || {}]);
    hidden(folder, "move", move);
    hidden(folder, "rename", move);
    hidden(folder, "copy", (from, to, options) => op("copy", [rel(from), rel(to), options || {}]));
    hidden(folder, "remove", (path) => op("remove", [rel(path)]));
    return folder;
  }

  /**
   * `stella.record(options)`: resolves once the microphone records, with a recorder whose `stop()` resolves with the
   * audio (a picked file with `src` and `duration`), or null after `cancel()`. `onLevel(level, ms)` hears the
   * loudness (0–1) about 20 times a second, for a waveform.
   */
  function record(options) {
    const o = options && typeof options === "object" ? options : {};
    const onLevel = typeof o.onLevel === "function" ? o.onLevel : null;
    const onState = typeof o.onState === "function" ? o.onState : null;
    const send = {};
    if (typeof o.maxSeconds === "number") send.maxSeconds = o.maxSeconds;
    return new Promise((resolve, reject) => {
      let recorder = null;
      const setState = (state) => {
        if (!recorder || recorder.state === state) return;
        recorder.state = state;
        if (onState) guard("event", () => onState(state));
      };
      const progress = (v) => {
        if (!v || typeof v !== "object") return;
        if (v.started && !recorder) {
          const id = v.id;
          const control = (name) => call("record.control", [id, name]).then(() => undefined);
          recorder = {
            state: "recording",
            ms: 0,
            pause: () => control("pause"),
            resume: () => control("resume"),
            stop: () => control("stop").then(() => done),
            cancel: () => control("cancel").then(() => done).then(() => undefined),
          };
          hidden(recorder, "done", done);
          resolve(recorder);
          return;
        }
        if (!recorder) return;
        if (typeof v.ms === "number") recorder.ms = v.ms;
        if (typeof v.state === "string") setState(v.state);
        if (typeof v.level === "number" && onLevel) guard("event", () => onLevel(v.level, recorder.ms));
      };
      const done = call("record", [send], progress).then(
        (reply) => {
          setState("stopped");
          return reply ? pickedFile(reply) : null;
        },
        (error) => {
          setState("stopped");
          throw error;
        },
      );
      done.then(
        () => {
          if (!recorder) resolve(null);
        },
        (error) => {
          if (!recorder) reject(error);
        },
      );
      // A recorder nobody awaits the end of must not report an unhandled rejection.
      done.catch(() => undefined);
    });
  }

  /** `stella.transcribe(audio)`: the words in a recording or an audio file, with timed segments. */
  function transcribe(audio, options) {
    return call("transcribe", [audioContent(audio), options && typeof options === "object" ? options : {}]);
  }
  /** What `transcribe` sends: bytes for an ArrayBuffer, the `src` of a kept file or link, else as `fileContent`. */
  function audioContent(audio) {
    if (typeof ArrayBuffer === "function" && audio instanceof ArrayBuffer) return { $bytes: toBase64(new Uint8Array(audio)) };
    if (audio && typeof audio === "object" && !(audio instanceof Uint8Array) && typeof audio.$file !== "string" && typeof audio.dataUrl !== "string" && typeof audio.src === "string" && /^(stella:\/\/drive\/|https?:\/\/)/i.test(audio.src)) return audio.src;
    return fileContent(audio);
  }

  const stella = {
    storage: {
      get: (key) => {
        const k = String(key);
        trackStorageRead(k);
        return storage[k];
      },
      set: (key, value) => {
        const k = String(key);
        storage[k] = value;
        scheduleStorageKey(k);
        return call("storage.set", [k, value]);
      },
      remove: (key) => {
        const k = String(key);
        delete storage[k];
        scheduleStorageKey(k);
        return call("storage.remove", [k]);
      },
      keys: () => {
        trackStorageAllRead();
        return Object.keys(storage);
      },
      clear: () => {
        storage = {};
        scheduleStorageAll();
        return call("storage.clear", []);
      },
    },
    fetch: (url, init) => call("fetch", [String(url), init || {}]).then(response),
    clipboard: {
      writeText: (text) => call("clipboard.writeText", [String(text)]),
      readText: () => call("clipboard.readText", []),
    },
    openUrl: (url) => call("openUrl", [String(url)]),
    notify: (title, options) => call("notify", [String(title), options || {}]),
    haptic: (kind) => call("haptic", [kind || "light"]).catch(() => undefined),
    share: (content) => call("share", [content]),
    pickFile: (options) =>
      call("pickFile", [options || {}, false]).then((reply) => (Array.isArray(reply) ? reply.map(pickedFile).filter(Boolean) : pickedFile(reply))),
    pickFiles: (options) => call("pickFile", [options || {}, true]).then((reply) => (Array.isArray(reply) ? reply : reply ? [reply] : []).map(pickedFile).filter(Boolean)),
    saveFile: (name, content, options) => {
      if (content === undefined && name && typeof name === "object") return call("saveFile", [fileName(name, "file"), fileContent(name), options || {}]);
      return call("saveFile", [String(name), fileContent(content), options || {}]);
    },
    keepFile: (content, options) => {
      const o = options && typeof options === "object" ? options : typeof options === "string" ? { name: options } : {};
      return call("keepFile", [fileContent(content), { ...o, name: o.name ? String(o.name) : fileName(content, "") }]);
    },
    removeFile: (src) => call("removeFile", [src && typeof src === "object" ? src.src : src]),
    sound,
    ask,
    send: (message) => call("send", [message]),
    location: () => call("location", []),
    helper: () => call("helper.url", []),
    pickFolder: () => call("pickFolder", []).then(folderHandle),
    folders: () => call("folders", []).then((list) => (Array.isArray(list) ? list.map(folderHandle).filter(Boolean) : [])),
    record,
    transcribe,
    get platform() {
      return theme.platform;
    },
  };

  // ------------------------------------------------------------------ errors and logs

  function fail(phase, error) {
    const message = error && error.message ? (error.name && error.name !== "Error" ? error.name + ": " : "") + error.message : String(error);
    // The stack's frames say where in the view it happened; the host maps them to its source.
    let stack;
    try {
      stack = error && typeof error.stack === "string" ? error.stack.slice(0, 4000) : undefined;
    } catch (e) {
      stack = undefined;
    }
    post(stack ? { t: "error", phase, message, stack } : { t: "error", phase, message });
  }

  function guard(phase, fn) {
    try {
      return fn();
    } catch (error) {
      fail(phase, error);
      return undefined;
    }
  }

  const format = (value) => {
    if (typeof value === "string") return value;
    try {
      return JSON.stringify(value);
    } catch (e) {
      return String(value);
    }
  };
  const log = (level) =>
    function () {
      const parts = [];
      for (let i = 0; i < arguments.length; i++) parts.push(format(arguments[i]));
      post({ t: "log", level, text: parts.join(" ") });
    };
  const consoleShim = { log: log("log"), info: log("info"), warn: log("warn"), error: log("error"), debug: log("debug") };

  // ------------------------------------------------------------------ messages

  function saveState() {
    const hooks = {};
    for (const [path, inst] of instances) {
      const values = {};
      let any = false;
      for (const slot of inst.hooks) {
        if (slot && (slot.k === "state" || slot.k === "reducer")) {
          try {
            values[slot.key] = JSON.parse(JSON.stringify(slot.v === undefined ? null : slot.v));
            any = true;
          } catch (e) {}
        }
      }
      if (any) hooks[path] = values;
    }
    post({ t: "state", hooks });
  }

  function handle(message) {
    switch (message && message.t) {
      case "event": {
        const fn = handlers.get(message.h);
        if (fn) guard("event", () => fn(message.v));
        return;
      }
      case "frame": {
        frameRequested = false;
        const run = frameCallbacks;
        frameCallbacks = [];
        for (let i = 0; i < run.length; i++) guard("timer", () => run[i].fn(message.time));
        return;
      }
      case "progress": {
        const pending = calls.get(message.id);
        if (pending && pending.progress) pending.progress(message.v);
        return;
      }
      case "reply": {
        const pending = calls.get(message.id);
        if (!pending) return;
        calls.delete(message.id);
        if (message.ok) pending.resolve(message.v);
        else pending.reject(new Error(message.e || "The call failed"));
        return;
      }
      case "viewport":
        if (message.width !== viewport.width || message.height !== viewport.height) {
          viewport = { width: message.width, height: message.height };
          // A surface resizing (a window dragged) re-renders only views that read their size.
          for (const path of viewportReaders) {
            if (instances.has(path)) schedule(path);
            else viewportReaders.delete(path);
          }
        }
        return;
      case "theme":
        theme = message.theme;
        schedule();
        return;
      case "data":
        data = message.data;
        scheduleDataReaders();
        return;
      case "storage":
        if (message.value === undefined || message.value === null) delete storage[message.key];
        else storage[message.key] = message.value;
        scheduleStorageKey(String(message.key));
        return;
      case "key": {
        const fn = keyHandlers.get(message.chord);
        if (fn) guard("event", () => fn(message.key));
        return;
      }
      case "save":
        saveState();
        return;
      default:
        return;
    }
  }

// @include dialect.js

  /** A lowercase HTML element: drawn as the kit element it stands for, with the text look and form it gives its children. */
  function renderWeb(node, path, out) {
    const made = adaptElement(node);
    if (made === null || made === undefined || made === false) return;
    const form = made.$$form !== undefined ? made : null;
    const el = form ? form.el : made;
    const inherited = inheritFrom(lookOf(node.props || {}));
    if (form && form.$$form) formStack.push(form.$$form);
    if (inherited) textStack.push(inherited);
    try {
      renderInto(el, path, out);
    } finally {
      if (inherited) textStack.pop();
      if (form && form.$$form) formStack.pop();
    }
  }

  // ------------------------------------------------------------------ React extras

  // The rest of React's API that views write from habit, over the kit's own hooks.
  let nextId = 1;
  const flattenChildren = (children, out) => {
    if (Array.isArray(children)) for (let i = 0; i < children.length; i++) flattenChildren(children[i], out);
    else if (children !== null && children !== undefined && typeof children !== "boolean") out.push(children);
    return out;
  };
  const Children = {
    toArray: (children) => flattenChildren(children, []),
    map: (children, fn) => (children === null || children === undefined ? children : flattenChildren(children, []).map(fn)),
    forEach: (children, fn) => {
      flattenChildren(children, []).forEach(fn);
    },
    count: (children) => flattenChildren(children, []).length,
    only: (children) => {
      const all = flattenChildren(children, []);
      if (all.length !== 1) throw new Error("React.Children.only expected to receive a single child.");
      return all[0];
    },
  };
  function cloneElement(element, props) {
    const all = { ...element.props };
    let key = element.key;
    if (props) for (const k in props) {
      if (k === "key") key = props.key;
      else all[k] = props[k];
    }
    if (arguments.length === 3) all.children = arguments[2];
    else if (arguments.length > 3) all.children = Array.prototype.slice.call(arguments, 2);
    return { $$v: 1, type: element.type, props: all, key };
  }
  const passThrough = (props) => props.children === undefined ? null : props.children;
  const reactExtras = {
    Children,
    cloneElement,
    isValidElement: isElement,
    forwardRef: (render) => (props) => render(props, props.ref === undefined ? null : props.ref),
    StrictMode: passThrough,
    Suspense: passThrough,
    Profiler: passThrough,
    useId: () => {
      const ref = useRef(null);
      if (ref.current === null) ref.current = ":r" + (nextId++).toString(36) + ":";
      return ref.current;
    },
    useTransition: () => [false, (fn) => fn()],
    startTransition: (fn) => fn(),
    useDeferredValue: (value) => value,
    useInsertionEffect: useEffect,
    useImperativeHandle: (ref, make, deps) =>
      useEffect(() => {
        if (typeof ref === "function") ref(make());
        else if (ref) ref.current = make();
      }, deps),
    useSyncExternalStore: (subscribe, getSnapshot) => {
      const [, bump] = useReducer((n) => n + 1, 0);
      useEffect(() => subscribe(() => bump()), [subscribe]);
      return getSnapshot();
    },
    useDebugValue: () => {},
    version: "18.3.1",
  };

  // ------------------------------------------------------------------ module

  const api = {
    ...reactExtras,
    h,
    createElement: h,
    Fragment: FRAGMENT,
    createContext,
    memo,
    useState,
    useReducer,
    useEffect,
    useLayoutEffect: useEffect,
    useMemo,
    useCallback,
    useRef,
    useContext,
    useStorage,
    useData,
    useViewport,
    useTheme,
    useFrame,
    useInterval,
    useKey,
    stella,
  };
  for (const name of [
    "Column", "Row", "Stack", "Grid", "Scroll", "Spacer", "Divider", "Pressable",
    "Text", "Markdown", "Image", "Icon", "Code", "Video", "Audio",
    "Button", "TextField", "Checkbox", "Switch", "Slider", "Select", "Segmented", "DatePicker",
    "Tabs", "Disclosure", "Modal", "Table", "List", "Chart", "Sparkline", "Canvas", "Progress",
  ]) api[name] = host(name);
  // `<Map>` is the kit's map, and `new Map()` in a file that imports it still makes the language's
  // Map (PsychoScript constructs only classes and can't extend Map; `instanceof` reads false).
  const LanguageMap = Map;
  class MapHost {
    constructor(entries) {
      return new LanguageMap(entries);
    }
  }
  if (typeof LanguageMap.groupBy === "function") MapHost.groupBy = LanguageMap.groupBy;
  MapHost.$$host = "Map";
  api.Map = MapHost;
  api.MapView = MapHost;
  api.moveItem = (list, from, to) => {
    const out = Array.isArray(list) ? list.slice() : [];
    if (!(from >= 0 && from < out.length)) return out;
    const [item] = out.splice(from, 1);
    out.splice(Math.max(0, Math.min(out.length, to)), 0, item);
    return out;
  };

  let lucideNames = {};
  let lucide = null;
  function requireModule(name) {
    if (name === "@stella/view" || name === "react" || name === "react/jsx-runtime" || name === "react-dom") return api;
    if (name === "lucide-react" || name === "lucide" || name === "lucide-react-native") return lucide || (lucide = lucideModule(lucideNames));
    if (name === "clsx" || name === "classnames" || name === "tailwind-merge" || name === "@/lib/utils" || name === "~/lib/utils" || name === "@/utils" || name === "@/lib/cn") return classNamesModule;
    throw new Error("A view can import only \"@stella/view\" (it asked for \"" + name + "\").");
  }

  /** The component a module exports for the view: its default, else `App`, else its one exported component. */
  function rootOf(exported) {
    if (typeof exported === "function") return exported;
    if (!exported) return null;
    if (typeof exported.default === "function") return exported.default;
    if (typeof exported.App === "function") return exported.App;
    const named = Object.keys(exported).filter((k) => /^[A-Z]/.test(k) && typeof exported[k] === "function");
    return named.length >= 1 ? exported[named[named.length - 1]] : null;
  }

  async function main(given, factory, meta) {
    input = given || {};
    if (input.protocol !== undefined && input.protocol !== PROTOCOL) {
      post({ t: "error", phase: "main", message: "This view needs a different version of Stella (view protocol " + PROTOCOL + ", host " + input.protocol + ")." });
      return null;
    }
    if (input.viewport) viewport = input.viewport;
    if (input.theme) theme = input.theme;
    // The host's time zone, for the Intl layer's dates (intl.js): a phone's VM can't find the device's own.
    main.zone = input.zone && typeof input.zone === "object" ? input.zone : null;
    storage = input.storage && typeof input.storage === "object" ? { ...input.storage } : {};
    data = input.data === undefined ? null : input.data;
    restore = input.restore || {};
    const feats = Array.isArray(input.features) ? input.features : null;
    listWindows = feats && feats.indexOf("listWindows") >= 0 ? new Map() : null;
    useTreeRefs = !!(feats && feats.indexOf("treeRefs") >= 0);
    useCanvasPatch = !!(feats && feats.indexOf("canvasPatch") >= 0);
    useCompactCanvas = !!(feats && feats.indexOf("compactCanvas") >= 0);
    memoCheck = input.memoCheck === true;
    lucideNames = meta && meta.lucide && typeof meta.lucide === "object" ? meta.lucide : {};
    const module = { exports: {} };
    try {
      factory(requireModule, module.exports, module, consoleShim, stella, setTimeout, clearTimeout, setInterval, clearInterval, requestAnimationFrame, cancelAnimationFrame, jsx, FRAGMENT, hookKey);
      const exported = module.exports;
      root = rootOf(exported);
      if (typeof root !== "function") throw new Error("A view must `export default` its root component.");
    } catch (error) {
      fail("main", error);
      root = null;
    }
    if (root) flush();
    restore = {};
    for (;;) {
      const message = await __host.receive();
      handle(message);
    }
  }
  main.globals = webGlobals;
  return main;
})();
