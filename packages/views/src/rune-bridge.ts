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
}`;
}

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
        storage[k] = value;
        return call("storage.set", [k, value]);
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
