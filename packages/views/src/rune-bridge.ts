import { VIEW_CAPABILITIES, VIEW_RUNE_CONTROLS } from "./runtime.gen";

/**
 * A CommonJS entry for rune-psychoscript, not a script evaluated by Stella.
 * Put the author's module first so its line numbers survive the wrapper. Its
 * require sees only the two public modules. As with the portable VM, the host
 * must treat every call as untrusted, including its method, id and arguments.
 */
export function runePageSource(code: string): string {
  return `(function(require, module, exports) {${code}
})(${RUNE_REQUIRE}, module, exports);
if (!module.exports || typeof module.exports.render !== "function") {
  throw new Error("A Rune view needs module.exports = { render(view) { ... } }.");
}${code.includes("__stellaRows(") ? ROWS : ""}`;
}

// This runs in the guest, not in the renderer. The compiler has already
// evaluated the expressions in source order, once, including offscreen rows.
// Only checked node construction is deferred. A memo hit must dispatch to the
// current closure, not to the state captured when that row was first mounted.
const ROWS = `
const __stellaRows = (function(host, guest) {
  let current;
  module.exports = { render(view) {
    current = [];
    return guest.render(view);
  } };
  function handler(list, row, slot) {
    return event => {
      const fn = current[list]?.[row]?.[slot];
      if (typeof fn === "function") return fn(event);
    };
  }
  return function(site, props, height, rows, build, nodes, staticBytes) {
    const before = Array.isArray(props) ? props.slice(1) : null;
    if (before) props = props[0];
    function eager() { return __rune_jsx("col", props, before, rows.map(build)); }
    if (!host.rows || !Array.isArray(rows) || rows.length < 12 || rows.length > 2048 ||
        !props.scrollY || props.scrollX || props.cols || props.wrap || props.center ||
        props.justify || props.align || props.stickBottom) return eager();
    const versions = [];
    let bytes = 0;
    for (let i = 0; i < rows.length; i++) {
      const values = rows[i];
      if (!Array.isArray(values)) return eager();
      let version = values, size = staticBytes;
      for (let j = 0; j < values.length; j++) {
        const v = values[j];
        if (typeof v === "function") {
          if (version === values) version = values.slice();
          version[j] = [];
        } else if (typeof v === "string") {
          size += 3 * v.length;
        } else if (typeof v === "number") size += 32;
        else if (v != null && typeof v !== "boolean") return eager();
      }
      if (size > bytes) bytes = size;
      versions.push(version);
    }
    const list = current.length;
    const stack = host.rows(site, height, props.gap ?? 0, versions, i => {
      const values = rows[i];
      if (versions[i] === values) return build(values);
      return build(values.map((v, j) => typeof v === "function" ? handler(list, i, j) : v));
    }, nodes, bytes);
    if (stack === undefined) return eager();
    current.push(rows);
    return __rune_jsx("col", props, before, stack);
  };
})(require("@stella/host"), module.exports);`;

// The script owns one set of values and pending calls for its entire lifetime,
// not one per render. Only the initial snapshot and ViewMessage JSON cross in.
const RUNE_REQUIRE = `
(function(host, ui) {
  ${VIEW_CAPABILITIES}
  ${VIEW_RUNE_CONTROLS}
  const state = JSON.parse(host.initial);
  let storage = Object.assign(Object.create(null), state.storage);
  delete state.storage;
  const pending = new Map();
  let next = 0;

  function call(m, a, progress) {
    return new Promise((resolve, reject) => {
      const id = ++next;
      const json = JSON.stringify({ t: "call", id, m, a });
      pending.set(id, { resolve, reject, progress });
      try {
        host.post(json);
      } catch (error) {
        pending.delete(id);
        reject(error);
      }
    });
  }

  // Run each listener as a Rune task: one throwing or awaiting a host call
  // cannot prevent the other listeners from receiving this update.
  const listeners = { storage: new Set(), data: new Set(), theme: new Set() };
  const listen = (set) => (fn) => {
    if (typeof fn !== "function") throw new TypeError("Expected a listener function.");
    const callback = (...args) => fn(...args);
    set.add(callback);
    return () => set.delete(callback);
  };
  function emit(set, ...args) {
    for (const fn of Array.from(set)) task.spawn(fn, ...args);
  }
  host.message.Connect((json) => {
    const msg = JSON.parse(json);
    switch (msg.t) {
      case "reply": {
        const p = pending.get(msg.id);
        if (!p) return;
        pending.delete(msg.id);
        if (msg.ok) p.resolve(msg.v);
        else p.reject(new Error(msg.e || "The call failed"));
        return;
      }
      case "progress": {
        const p = pending.get(msg.id);
        if (p && p.progress) p.progress(msg.v);
        return;
      }
      case "storage":
        if (msg.value == null) delete storage[msg.key];
        else storage[msg.key] = msg.value;
        emit(listeners.storage, msg.key, storage[msg.key]);
        return;
      case "data":
        state.data = msg.data;
        emit(listeners.data, state.data);
        return;
      case "theme":
        state.theme = msg.theme;
        emit(listeners.theme, state.theme);
        return;
      case "viewport":
        state.viewport = { width: msg.width, height: msg.height };
        return;
    }
  });

  function remove(key) {
    const k = String(key);
    delete storage[k];
    return call("storage.remove", [k]);
  }
  const stella = {
    ...viewCapabilities(call, (_, fn) => task.spawn(fn)),
    get data() { return state.data; },
    get theme() { return state.theme; },
    get platform() { return state.theme.platform; },
    get viewport() { return state.viewport; },
    kind: state.kind === "app" ? "app" : "view",
    onData: listen(listeners.data),
    onTheme: listen(listeners.theme),
    storage: {
      get: (key) => storage[String(key)],
      set(key, value) {
        if (value == null) return remove(key);
        const k = String(key);
        const prev = storage[k];
        storage[k] = value;
        return call("storage.set", [k, value, prev]);
      },
      remove,
      keys: () => Object.keys(storage),
      all: () => Object.assign(Object.create(null), storage),
      clear() {
        storage = Object.create(null);
        return call("storage.clear", []);
      },
      onChange: listen(listeners.storage),
    },
    // Unlike the portable VM, Rune redraws automatically after every task,
    // including signal callbacks, timers and promise continuations.
    invalidate() {},
    setTimeout, clearTimeout, setInterval, clearInterval,
  };
  const controls = runeControls(ui, stella);
  const publicUi = { ...ui, ...controls };
  return (name) => {
    if (name === "@rune/ui") return publicUi;
    if (name === "@stella/view") return stella;
    throw new Error("Unknown Rune module: " + name);
  };
})(require("@stella/host"), require("@rune/ui"))`;
