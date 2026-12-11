const __sv_main = (() => {
  "use strict";
  const PROTOCOL = 1;
  const post = (message) => {
    __host.post(message);
  };

  const FRAGMENT = { $$frag: 1 };
  const host = (name) => ({ $$host: name });
  let renderEpoch = 0;

  // `h` and `jsx` take their children as rest parameters, not from `arguments`: the VM checks what is stored
  // into an object for cycles by walking it, and the arguments object makes the props it holds count as
  // stored, so `all.children = …` walked every element's whole subtree (a 2,000-row list, each render).
  function h(type, props, ...kids) {
    const count = kids.length;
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
    if (count === 1) all.children = kids[0];
    else if (count > 1) all.children = kids;
    return { $$v: 1, type, props: all, key, $$e: renderEpoch };
  }

  /**
   * `h` for the view's own JSX (`__h`): Sucrase hands every element a fresh props object literal of its own,
   * so we can extract `key` in place rather than cloning the props object via `h()`.
   */
  function jsx(type, props, ...kids) {
    let key = null;
    const all = props || {};
    if (props && props.key !== undefined) {
      if (props.key !== null) key = props.key;
      delete all.key;
    }
    const count = kids.length;
    if (count === 1) all.children = kids[0];
    else if (count > 1) all.children = kids;
    return { $$v: 1, type, props: all, key, $$e: renderEpoch };
  }

  const isElement = (value) => value !== null && typeof value === "object" && value.$$v === 1;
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

  let input = null;
  let root = null;
  let viewport = { width: 0, height: 0 };
  let theme = { dark: false, accent: "#3b82f6", platform: "desktop" };
  let storage = {};
  let data = null;
  let restore = {};

  let useTreeRefs = false;
  let useCanvasPatch = false;
  let useCompactCanvas = false;

  let instances = new Map();
  let seen = new Set();
  const dirty = new Set();
  let current = null;
  let owner = "";
  let rendering = false;
  let activeCacheHostPath = "";
  let hasUnsnapshottedMutable = false;
  let activeCollector = null;
  let activeHostPrev = null;
  let activeHostNext = null;
  let activeNodePrev = null;
  let activeNodeNext = null;
  let hostDepth = 0;
  let cacheableHostDepth = 0;
  let inSlotDepth = 0;
  let subtreeHasCanvas = false;
  let subtreeHasAutoRef = false;
  let anyCanvas = false;
  let hookIndex = 0;
  let pendingKey = null;
  const hookKey = (key) => { pendingKey = key; };
  let contextStack = [];
  let providerValues = new Map();
  let seenProviders = new Set();
  let contextChangedDepth = 0;
  let effects = [];

  let nextRefId = 1;
  let pendingSent = [];
  let deadRefs = [];
  let rowHandlers = null;
  const rowFns = [];
  let memoCheck = false;
  let rowSlot = null;
  const rowHandlerIndex = new Map();
  let memoCheckFailures = 0;

  let canvasIds = new Map();
  let nextCanvasId = 1;
  let lastTree = null;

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

  const describe = (value) => {
    if (value === null) return "null";
    if (Array.isArray(value)) return "an array";
    if (typeof value === "object") return "an object (" + Object.keys(value).slice(0, 4).join(", ") + ")";
    return typeof value;
  };

  function escapeSegment(v) {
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
      const plain = contextChangedDepth === 0 && cacheableHostDepth === 0 && inSlotDepth === 0 && formStack.length === 0 && textStack.length === 0;
      for (let i = 0; i < node.length; i++) {
        const c = node[i];
        if (c !== null && typeof c === "object") {
          const e = c.$$rowE;
          if (e !== undefined) {
            if (plain && e.hit === renderEpoch && e.seen !== renderEpoch && e.parent === path && e.owner === owner) {
              const ref = e.ref;
              if (ref !== null && ref.sent && ref.wireRef !== null) {
                e.seen = renderEpoch;
                e.holder.rendered++;
                out.push(ref.wireRef);
                subtreeHasAutoRef = true;
                continue;
              }
            }
            if (renderRow(c, e, path, out)) continue;
          }
        }
        renderInto(c, childPath(path, c, i), out);
      }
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

  const ADAPTED_PROPS = { className: 1, style: 1, onClick: 1, class: 1, onMouseEnter: 1, onMouseLeave: 1, onDoubleClick: 1 };
  const OBJECT_PROTO = Object.getPrototypeOf({});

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

  const ROW_EL = { $$row: "el" };
  const ROW_NONE = { $$row: "none" };
  const ROW_PRIM = { $$row: "prim" };
  const ROW_ARR = { $$row: "arr" };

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

  function sameRow(t, b, fns) {
    return t[0] === ROW_EL && rowEl(t, 0, b, fns, true) === t.length;
  }

  function rowEl(t, i, b, fns, top) {
    const type = b.type;
    if (type !== t[i + 1] || b.key !== t[i + 2]) return -1;
    const n = t[i + 3];
    const host = t[i + 4];
    i += 5;
    const bp = b.props;
    if (type === FRAGMENT) return rowChild(t, i, bp.children, fns);
    if (!top && !rowLenient && b.$$e !== renderEpoch && bp.children !== undefined) return -1;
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

  function bindRowHandlers(hs, fns) {
    for (let i = 0, j = 0; i < hs.length; i += 3, j += 4) handlerFor(hs[i], hs[i + 1], wrapHandler(fns[j + 1], fns[j + 2], fns[j], fns[j + 3]));
  }

  const ROW_FN = function () {};
  const ROW_NEVER = Object.create(null);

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

  const SNAP_BUDGET = 4096;
  let snapLeft = 0;
  let snapFns = false;
  const SNAP_NO = { $$snap: "no" };
  const SNAP_DATE = { $$snap: "date" };
  const SNAP_MAP = { $$snap: "map" };
  const SNAP_SET = { $$snap: "set" };
  function snapIn(value) {
    if (value === null || typeof value !== "object") return typeof value !== "function" ? value : snapFns ? { $$fn: value } : SNAP_NO;
    if (--snapLeft < 0) return SNAP_NO;
    if (Array.isArray(value)) {
      const out = [value];
      for (let i = 0; i < value.length; i++) {
        const v = snapIn(value[i]);
        if (v === SNAP_NO) return SNAP_NO;
        out.push(v);
      }
      return out;
    }
    if (value.$$v === 1) return SNAP_NO;
    const proto = Object.getPrototypeOf(value);
    if (proto === OBJECT_PROTO || proto === null) {
      const fields = {};
      for (const k in value) {
        const d = Object.getOwnPropertyDescriptor(value, k);
        if (!d || d.get !== undefined || d.set !== undefined) return SNAP_NO;
        const v = snapIn(d.value);
        if (v === SNAP_NO) return SNAP_NO;
        fields[k] = v;
      }
      return { $$of: value, fields };
    }
    if (value instanceof Date) return [SNAP_DATE, value, value.getTime()];
    if (value instanceof Map || value instanceof Set) {
      const out = [value instanceof Map ? SNAP_MAP : SNAP_SET, value];
      for (const entry of value) {
        const k = value instanceof Map ? entry[0] : entry;
        if (k !== null && typeof k === "object") return SNAP_NO;
        const v = snapIn(value instanceof Map ? entry[1] : entry);
        if (v === SNAP_NO) return SNAP_NO;
        out.push(k, v);
      }
      return out;
    }
    return SNAP_NO;
  }
  function snapOf(value, fns) {
    snapLeft = SNAP_BUDGET;
    snapFns = fns === true;
    const out = snapIn(value);
    return snapLeft < 0 ? SNAP_NO : out;
  }
  function sameSnap(s, value) {
    if (s === value) return s === null || typeof s !== "object";
    if (s === null || typeof s !== "object") return typeof s === "number" && typeof value === "number" && s !== s && value !== value;
    if (s === SNAP_NO || value === null || (typeof value !== "object" && typeof value !== "function")) return false;
    if (s.$$fn !== undefined) return s.$$fn === value;
    if (Array.isArray(s)) {
      const tag = s[0];
      if (tag === SNAP_DATE) return s[1] === value && value.getTime() === s[2];
      if (tag === SNAP_MAP || tag === SNAP_SET) {
        if (s[1] !== value || value.size * 2 !== s.length - 2) return false;
        let i = 2;
        for (const entry of value) {
          const k = tag === SNAP_MAP ? entry[0] : entry;
          if (!Object.is(k, s[i]) || !sameSnap(s[i + 1], tag === SNAP_MAP ? entry[1] : entry)) return false;
          i += 2;
        }
        return true;
      }
      if (tag !== value || value.length !== s.length - 1) return false;
      for (let i = 0; i < value.length; i++) if (!sameSnap(s[i + 1], value[i])) return false;
      return true;
    }
    if (s.$$of !== value) return false;
    const fields = s.fields;
    let count = 0;
    for (const k in fields) {
      count++;
      if (!sameSnap(fields[k], value[k])) return false;
    }
    for (const _ in value) count--;
    return count === 0;
  }

  let keptValueDepth = 0;

  function rowsSite(cb, captures, site) {
    if (current === null || !rendering || !useTreeRefs || keptValueDepth > 0) return cb;
    let vals = null;
    if (captures !== null) {
      try {
        vals = captures();
      } catch (e) {
        return cb;
      }
    }
    const inst = current.inst;
    const next = inst.rowsNext || (inst.rowsNext = new Map());
    let list = next.get(site);
    if (!list) next.set(site, (list = []));
    const prevList = inst.rows ? inst.rows.get(site) : undefined;
    const prev = prevList !== undefined ? prevList[list.length] : undefined;
    // The VM walks what is stored into an array or object for cycles: what an occurrence keeps of its captures
    // sits behind a function, which ends the walk.
    let same = false;
    if (prev !== undefined) {
      const was = prev.caps();
      same = was[0] === null ? vals === null : vals !== null && was[0].length === vals.length && sameCaps(was[0], was[1], vals);
    }
    const kept = same ? prev.caps : keepCaps(vals);
    const holder = prev !== undefined ? prev.holder : { cb, rendered: 0 };
    holder.cb = cb;
    holder.rendered = 0;
    const occ = { cb, holder, caps: kept, owner: current.path, rows: prev !== undefined ? prev.rows : [], els: prev !== undefined ? prev.els : [], calls: 0, replaced: null, made: null, same };
    list.push(occ);
    const rows = occ.rows;
    const epoch = renderEpoch;
    const skips = same && !memoCheck;
    return function (item, i) {
      occ.calls++;
      const pe = rows[i];
      if (pe !== undefined && pe.hit !== epoch && pe.made !== epoch) {
        if (skips && pe.ok && (typeof item !== "object" || item === null ? pe.snap === item || (item !== item && pe.snap !== pe.snap) : pe.item === item && sameSnap(pe.snap, item))) {
          pe.hit = epoch;
          return occ.els[i];
        }
        if (memoCheck && same && pe.ok && (pe.item === item || typeof item !== "object") && sameSnap(pe.snap, item)) return checkedRow(occ, pe, item, i);
        return madeRow(occ, pe, cb(item, i), item, i);
      }
      return madeRow(occ, undefined, cb(item, i), item, i);
    };
  }

  function keepCaps(vals) {
    let snaps = null;
    if (vals !== null) {
      snaps = new Array(vals.length);
      for (let i = 0; i < vals.length; i++) snaps[i] = snapOf(vals[i], true);
    }
    const kept = [vals, snaps];
    return () => kept;
  }
  function sameCaps(was, snap, vals) {
    for (let i = 0; i < vals.length; i++) {
      const v = vals[i];
      if (was[i] !== v && !(v !== v && was[i] !== was[i])) return false;
      if (v !== null && (typeof v === "object" || typeof v === "function") && !sameSnap(snap[i], v)) return false;
    }
    return true;
  }

  function madeRow(occ, pe, el, item, i) {
    const snap = snapOf(item);
    const taggable =
      snap !== SNAP_NO &&
      el !== null && typeof el === "object" && el.$$v === 1 && el !== item && el.$$e === renderEpoch && el.key !== null && el.type && el.type.$$host !== undefined && el.$$rowE === undefined;
    const e = { snap, item: snap === SNAP_NO ? undefined : item, i, holder: occ.holder, owner: occ.owner, ok: false, hit: 0, seen: 0, made: renderEpoch, ref: null, prev: pe === undefined ? null : pe, parent: null, lazyEpoch: -1, lazyFns: null };
    if (pe !== undefined) (occ.replaced || (occ.replaced = [])).push(pe);
    (occ.made || (occ.made = [])).push(e);
    if (taggable) el.$$rowE = e;
    occ.rows[i] = e;
    occ.els[i] = el;
    return el;
  }

  function checkedRow(occ, pe, item, i) {
    const el = occ.cb(item, i);
    const fns = [];
    let problem = null;
    if (el === null || typeof el !== "object" || el.$$v !== 1) problem = "not an element";
    else if (!pe.ref || !pe.ref.rowEl || !sameRow(pe.ref.rowEl, el, fns)) problem = "element differs";
    else if (!pe.ref.rowHs || (pe.ref.rowHs.length / 3) * 4 !== fns.length) problem = "handlers differ";
    if (problem !== null) {
      memoCheckFailures++;
      if (memoCheckFailures <= 20) post({ t: "log", level: "error", text: "row skip parity: " + (pe.parent || "") + " [" + i + "]: " + problem });
    }
    return madeRow(occ, pe, el, item, i);
  }

  function remakeRow(e) {
    const saved = current;
    current = null;
    try {
      return e.holder.cb(e.item, e.i);
    } finally {
      current = saved;
    }
  }

  function renderRow(el, e, path, out) {
    const mine = e.owner === owner;
    if (e.hit === renderEpoch) {
      if (mine && e.seen !== renderEpoch && e.parent === path && e.ref !== null && e.ref.sent && e.ref.wireRef !== null && contextChangedDepth === 0 && cacheableHostDepth === 0 && inSlotDepth === 0 && formStack.length === 0 && textStack.length === 0) {
        e.seen = renderEpoch;
        e.holder.rendered++;
        out.push(e.ref.wireRef);
        subtreeHasAutoRef = true;
        return true;
      }
      const made = remakeRow(e);
      renderInto(made, childPath(path, made, e.i), out);
      return true;
    }
    if (e.made !== renderEpoch || e.seen === renderEpoch || !mine) return false;
    if (contextChangedDepth !== 0 || cacheableHostDepth !== 0 || inSlotDepth !== 0 || formStack.length !== 0 || textStack.length !== 0) return false;
    const pr = el.props;
    if (pr.className !== undefined || pr.style !== undefined || pr.onClick !== undefined || pr.class !== undefined || pr.onMouseEnter !== undefined || pr.onMouseLeave !== undefined || pr.onDoubleClick !== undefined) return false;
    e.seen = renderEpoch;
    e.holder.rendered++;
    const pe = e.prev !== null && e.prev.parent === path ? e.prev : null;
    if (pe === null) e.prev = null;
    const hs = pe !== null && pe.ref !== null ? pe.ref.rowHs : null;
    if (hs) for (let i = 0; i < hs.length; i += 3) if (!handlerIds.has(hs[i] + "#" + hs[i + 1])) handlerIds.set(hs[i] + "#" + hs[i + 1], hs[i + 2]);
    rowSlot = e;
    let node;
    try {
      node = renderHost(el.type.$$host, el, path + "/k" + escapeSegment(el.key));
    } finally {
      rowSlot = null;
    }
    out.push(node);
    e.parent = path;
    e.prev = null;
    const ref = e.ref;
    e.ok = ref !== null && ref.wireRef !== null && ref.rowEl !== null && ref.rowEl !== undefined;
    if (ref !== null && ref.rowHs) for (let i = 0; i < ref.rowHs.length; i += 3) rowHandlerIndex.set(ref.rowHs[i + 2], e);
    return true;
  }

  function dropRow(e) {
    e.prev = null;
    const ref = e.ref;
    if (ref === null) return;
    if (ref.rowHs) for (let i = 0; i < ref.rowHs.length; i += 3) if (rowHandlerIndex.get(ref.rowHs[i + 2]) === e) rowHandlerIndex.delete(ref.rowHs[i + 2]);
    releaseRefs(ref);
    e.ref = null;
    e.ok = false;
  }

  function settleRows(inst) {
    const prev = inst.rows;
    const next = inst.rowsNext;
    inst.rows = next;
    inst.rowsNext = null;
    if (prev) {
      for (const [site, list] of prev) {
        const nl = next ? next.get(site) : undefined;
        for (let k = nl !== undefined ? nl.length : 0; k < list.length; k++) {
          const rows = list[k].rows;
          for (let i = 0; i < rows.length; i++) if (rows[i] !== undefined) dropRow(rows[i]);
        }
      }
    }
    if (!next) return;
    for (const list of next.values()) {
      for (let k = 0; k < list.length; k++) {
        const no = list[k];
        if (no.replaced !== null) for (let i = 0; i < no.replaced.length; i++) dropRow(no.replaced[i]);
        no.replaced = null;
        if (no.made !== null) for (let i = 0; i < no.made.length; i++) no.made[i].prev = null;
        no.made = null;
        const rows = no.rows;
        if (no.holder.rendered < no.calls) {
          for (let i = 0; i < rows.length; i++) {
            const e = rows[i];
            if (e !== undefined && e.ref !== null && e.seen !== renderEpoch && (e.hit === renderEpoch || e.made === renderEpoch)) dropRow(e);
          }
        }
        let n = rows.length;
        while (n > 0 && (rows[n - 1] === undefined || (rows[n - 1].hit !== renderEpoch && rows[n - 1].made !== renderEpoch))) n--;
        if (n < rows.length) {
          for (let i = n; i < rows.length; i++) if (rows[i] !== undefined) dropRow(rows[i]);
          rows.length = n;
          no.els.length = n;
        }
      }
    }
  }

  function dropAllRows(inst) {
    for (const map of [inst.rows, inst.rowsNext]) {
      if (!map) continue;
      for (const list of map.values()) {
        for (const occ of list) {
          for (let i = 0; i < occ.rows.length; i++) if (occ.rows[i] !== undefined) dropRow(occ.rows[i]);
          if (occ.replaced !== null) for (let i = 0; i < occ.replaced.length; i++) dropRow(occ.replaced[i]);
          occ.replaced = null;
        }
      }
    }
    inst.rows = null;
    inst.rowsNext = null;
  }

  let rowLenient = false;

  function rowHandler(id) {
    const e = rowHandlerIndex.get(id);
    if (e === undefined || e.ref === null || !e.ref.rowHs || !e.ref.rowEl) return undefined;
    const hs = e.ref.rowHs;
    let j = -1;
    for (let i = 0; i < hs.length; i += 3) if (hs[i + 2] === id) j = i;
    if (j < 0) return undefined;
    return (v) => {
      let fns = e.lazyEpoch === renderEpoch ? e.lazyFns : null;
      if (fns === null) {
        const el = remakeRow(e);
        fns = [];
        let same = false;
        rowLenient = true;
        try {
          same = el !== null && typeof el === "object" && el.$$v === 1 && sameRow(e.ref.rowEl, el, fns) && fns.length === (hs.length / 3) * 4;
        } finally {
          rowLenient = false;
        }
        if (!same) {
          post({ t: "log", level: "warn", text: "A list row changed without rendering again; its " + hs[j + 1] + " didn't run." });
          return undefined;
        }
        e.lazyFns = fns;
        e.lazyEpoch = renderEpoch;
      }
      const k = (j / 3) * 4;
      return wrapHandler(fns[k + 1], fns[k + 2], fns[k], fns[k + 3])(v);
    };
  }
  function releaseHostMap(map) {
    if (!map) return;
    for (const entry of map.values()) releaseRefs(entry);
  }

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
        rows: null,
        rowsNext: null,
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
    inst.rowsNext = null;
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
    if (inst.rows !== null || inst.rowsNext !== null) settleRows(inst);
    inst.el = element;
    inst.props = props;
    if (useTreeRefs && path !== "" && hasCacheableNode(mine)) {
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

  const RENDER_PROPS = { renderItem: 1, renderCell: 1, itemKey: 1, draw: 1 };

  function renderHost(type, element, path) {
    const props = element.props;
    const slot = rowSlot;
    rowSlot = null;
    const depth = hostDepth++;
    const cacheableHost = depth < 3 && element.$$e !== renderEpoch && type !== "Canvas" && (props.children !== undefined || type === "List" || type === "Table");
    const hkey = cacheableHost ? path + "#" + depth : "";
    if (cacheableHost && activeHostPrev) {
      const cached = activeHostPrev.get(hkey);
      if (cached && cached.el === element && contextChangedDepth === 0 && !isDirtyBelow(path)) {
        hostDepth--;
        if (!activeHostNext) activeHostNext = new Map();
        activeHostNext.set(hkey, cached);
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

    const rowCandidate =
      useTreeRefs && element.key !== null && !cacheableHost && cacheableHostDepth === 0 && inSlotDepth === 0 && formStack.length === 0 && textStack.length === 0;
    let rowExpect = null;
    const slotPrev = slot !== null && slot.prev !== null && slot.prev.ref !== null ? slot.prev.ref : undefined;
    if (rowCandidate && (slot !== null || activeNodePrev !== null)) {
      const prev = slot !== null ? slotPrev : activeNodePrev.get(path);
      if (prev !== undefined && prev.rowEl && prev.sent && prev.wireRef !== null && prev.wait === 0 && (slot !== null || !(activeNodeNext !== null && activeNodeNext.has(path)))) {
        try {
          if (sameRow(prev.rowEl, element, rowFns) && sameRowHandlers(prev.rowHs, rowFns)) {
            if (!memoCheck) {
              bindRowHandlers(prev.rowHs, rowFns);
              prev.misses = 0;
              if (slot !== null) {
                slot.ref = prev;
                slot.prev.ref = null;
              } else {
                if (!activeNodeNext) activeNodeNext = new Map();
                activeNodeNext.set(path, prev);
              }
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
    if (rowExpect !== null) checkRowMemo(path, slot !== null ? slotPrev : activeNodePrev.get(path), JSON.stringify(node), rowHs, rowExpect);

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
    const autoRef =
      useTreeRefs &&
      cacheableHostDepth === 0 &&
      inSlotDepth === 0 &&
      !myHasCanvas &&
      !myHasAutoRef &&
      (isHeavy || (element.key !== null && node.c !== undefined && node.c.length > 0));

    if (autoRef) {
      if (slot === null && activeNodeNext && activeNodeNext.has(path)) {
        if (isHeavy) hasUnsnapshottedMutable = true;
        subtreeHasAutoRef = outerHasAutoRef || myHasAutoRef;
        return node;
      }
      subtreeHasAutoRef = true;
      const prev = slot !== null ? slotPrev : activeNodePrev ? activeNodePrev.get(path) : undefined;
      if (prev && prev.wait > 0) {
        prev.wait--;
        if (!activeNodeNext) activeNodeNext = new Map();
        if (isHeavy) hasUnsnapshottedMutable = true;
        const cooling = { refIds: null, wireRef: null, sig: null, misses: prev.misses, wait: prev.wait, sent: false };
        if (slot !== null) slot.ref = cooling;
        else activeNodeNext.set(path, cooling);
        return node;
      }
      const sig = JSON.stringify(node);
      if (prev && prev.sent && prev.sig === sig && prev.wireRef !== null) {
        prev.misses = 0;
        prev.rowEl = rowHs !== null ? snapRow(element) : null;
        prev.rowHs = rowHs;
        if (slot !== null) {
          slot.ref = prev;
          slot.prev.ref = null;
          return prev.wireRef;
        }
        if (!activeNodeNext) activeNodeNext = new Map();
        activeNodeNext.set(path, prev);
        return prev.wireRef;
      }
      const rearming = !!(prev && prev.sig === null);
      const misses = !prev ? 0 : rearming ? prev.misses : Math.min(prev.misses + 1, 6);
      const wait = !rearming && misses >= 3 ? Math.min(32, (1 << misses) - 2) : 0;
      if (!activeNodeNext) activeNodeNext = new Map();
      if (wait > 0) {
        if (isHeavy) hasUnsnapshottedMutable = true;
        const cooling = { refIds: null, wireRef: null, sig: null, misses, wait, sent: false };
        if (slot !== null) slot.ref = cooling;
        else activeNodeNext.set(path, cooling);
        return node;
      }
      const rid = nextRefId++;
      node.$d = rid;
      const entry = { refIds: [rid], wireRef: { $r: rid }, sig, misses, wait: 0, sent: false, rowEl: rowHs !== null ? snapRow(element) : null, rowHs };
      if (slot !== null) slot.ref = entry;
      else activeNodeNext.set(path, entry);
      pendingSent.push(entry);
      return node;
    }

    if (isHeavy && !myHasAutoRef) hasUnsnapshottedMutable = true;
    subtreeHasAutoRef = outerHasAutoRef || myHasAutoRef;
    return node;
  }

  const pad2 = (n) => (n < 10 ? "0" : "") + n;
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

  const LIST_AHEAD = 24;
  const LIST_MARGIN = 6;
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
    dirty.add(path);
    schedule(w.owner || undefined);
  }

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

  const num2 = (v) => (typeof v === "number" && v === v && v !== Infinity && v !== -Infinity ? Math.round(v * 100) / 100 : 0);
  const num3 = (v) => (typeof v === "number" && v === v && v !== Infinity && v !== -Infinity ? Math.round(v * 1000) / 1000 : 0);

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
    dropAllRows(inst);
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
      renderAll = true;
      lastTree = null;
      keptValueDepth = 0;
      for (const inst of instances.values()) dropAllRows(inst);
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

  function hook(kind, make) {
    if (!current) throw new Error("Hooks can only be called inside a component, while it renders.");
    const inst = current.inst;
    const index = hookIndex++;
    const base = (kind === "state" || kind === "reducer") && pendingKey !== null ? kind + ":" + pendingKey : kind;
    pendingKey = null;
    const keys = current.keys || (current.keys = {});
    const seenCount = (keys[base] = (keys[base] || 0) + 1);
    const key = base + "~" + seenCount;
    let slot = inst.hooks[index];
    if (!slot || slot.k !== kind || slot.key !== key) {
      keptValueDepth++;
      try {
        slot = make(restored(current.path, key));
      } finally {
        keptValueDepth--;
      }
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
      keptValueDepth++;
      try {
        slot.v = make();
      } finally {
        keptValueDepth--;
      }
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

  const fileIds = new Map();
  const rememberFile = (key, id) => {
    if (typeof key !== "string" || !key) return;
    fileIds.delete(key);
    fileIds.set(key, id);
    if (fileIds.size > 2000) fileIds.delete(fileIds.keys().next().value);
  };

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

  function fileContent(content) {
    if (content instanceof Uint8Array) return { $bytes: toBase64(content) };
    if (content && typeof content === "object" && !Array.isArray(content)) {
      if (typeof content.$file === "string") return { $file: content.$file };
      const known = (typeof content.src === "string" && fileIds.get(content.src)) || (typeof content.path === "string" && fileIds.get(content.path));
      if (known) return { $file: known };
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
      done.catch(() => undefined);
    });
  }

  function transcribe(audio, options) {
    return call("transcribe", [audioContent(audio), options && typeof options === "object" ? options : {}]);
  }
  function audioContent(audio) {
    if (typeof ArrayBuffer === "function" && audio instanceof ArrayBuffer) return { $bytes: toBase64(new Uint8Array(audio)) };
    if (audio && typeof audio === "object" && !(audio instanceof Uint8Array) && typeof audio.$file !== "string" && typeof audio.dataUrl !== "string" && typeof audio.src === "string" && /^(stella:\/\/drive\/|https?:\/\/)/i.test(audio.src)) return audio.src;
    return fileContent(audio);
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

  function fail(phase, error) {
    const message = error && error.message ? (error.name && error.name !== "Error" ? error.name + ": " : "") + error.message : String(error);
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
  const LOG_WINDOW_MS = 1000;
  const LOG_WINDOW_CHARS = 256 * 1024;
  const LOG_LINE_CHARS = 8192;
  const logWindows = { log: { at: 0, chars: 0, cut: false }, alert: { at: 0, chars: 0, cut: false } };
  const log = (level) =>
    function () {
      const w = level === "warn" || level === "error" ? logWindows.alert : logWindows.log;
      const now = Date.now();
      if (!(now - w.at < LOG_WINDOW_MS && now >= w.at)) {
        w.at = now;
        w.chars = 0;
        w.cut = false;
      }
      if (w.chars >= LOG_WINDOW_CHARS) {
        if (!w.cut) post({ t: "log", level: "warn", text: "More console output this second was dropped: a view logs at most " + LOG_WINDOW_CHARS / 1024 + " KB a second." });
        w.cut = true;
        return;
      }
      const parts = [];
      for (let i = 0; i < arguments.length && w.chars < LOG_WINDOW_CHARS; i++) {
        const part = format(arguments[i]);
        w.chars += part.length + 1;
        parts.push(part);
      }
      let text = parts.join(" ");
      if (text.length > LOG_LINE_CHARS) text = text.slice(0, LOG_LINE_CHARS) + "…";
      post({ t: "log", level, text });
    };
  const consoleShim = { log: log("log"), info: log("info"), warn: log("warn"), error: log("error"), debug: log("debug") };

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
        const fn = handlers.get(message.h) || rowHandler(message.h);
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
  function cloneElement(element, props, ...kids) {
    const all = { ...element.props };
    let key = element.key;
    if (props) for (const k in props) {
      if (k === "key") key = props.key;
      else all[k] = props[k];
    }
    if (kids.length === 1) all.children = kids[0];
    else if (kids.length > 1) all.children = kids;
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
      factory(requireModule, module.exports, module, consoleShim, stella, setTimeout, clearTimeout, setInterval, clearInterval, requestAnimationFrame, cancelAnimationFrame, jsx, FRAGMENT, hookKey, rowsSite);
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
