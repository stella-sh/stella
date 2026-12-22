// This adapter runs inside the existing PsychoScript VM. It never evaluates JS
// in the host. The kit owns the event table, storage sync, timers, capability
// checks and all messages; 'Rune' is just a different set of presentation props.
function __sv_rune(kit, factory, allowed) {
  const host = { $$host: "Rune" };
  const base = new Set(allowed.base);
  const special = Object.create(null);
  for (const name of Object.keys(allowed)) special[name] = new Set(allowed[name]);
  const Fragment = {};
  const update = kit.rune.invalidate;
  let failure;
  let render;

  // Rune invalidates its surface after a handler or timer runs, including both
  // sides of an await. Turn that into a kit update, not a host round trip.
  const action = (fn) => (...args) => {
    const result = fn(...args);
    update();
    if (result && typeof result.then === "function") {
      result.then(update, (error) => {
        failure = error || new Error("The Rune task failed.");
        update();
      });
    }
  };
  const timer = (schedule) => (fn, ms, ...args) => schedule(action(() => fn(...args)), ms);
  const propsOf = (tag, props) => {
    const keys = special[tag] || base;
    const out = { runeTag: tag };
    for (const key of Object.keys(props || {})) {
      if (!keys.has(key)) throw new TypeError("Rune <" + tag + "> has no portable prop " + key);
      const value = props[key];
      if (value == null) continue;
      if (key.slice(0, 2) === "on") {
        if (typeof value !== "function") throw new TypeError(key + " needs a function");
        out[key] = action(value);
      } else {
        out[key] = value;
      }
    }
    return out;
  };
  function flatten(child, out) {
    if (child == null || typeof child === "boolean") return;
    if (Array.isArray(child)) {
      for (const next of child) flatten(next, out);
    } else out.push(child);
  }
  function words(value) {
    if (typeof value !== "string" && typeof value !== "number") throw new TypeError("Rune text needs strings or numbers; use rich for styled runs.");
    return String(value);
  }
  function text(content, props) {
    return kit.h(host, propsOf("text", props), words(content));
  }
  function rich(items, props) {
    const all = propsOf("rich", props);
    for (const item of items) {
      if (item && typeof item === "object" && item.href != null) throw new Error("Rune rich text cannot include href.");
    }
    all.items = items;
    return kit.h(host, all);
  }
  const childNode = (value) => typeof value === "string" || typeof value === "number" ? text(value) : value;
  const container = (tag) => (props, children) => {
    if (Array.isArray(props)) return kit.h(host, { runeTag: tag }, props.map(childNode));
    return kit.h(host, propsOf(tag, props), children && children.map(childNode));
  };
  function input(props) {
    if (!props || props.key == null) throw new Error("A Rune input needs a stable key.");
    return kit.h(host, propsOf("input", props));
  }
  function icon(props) {
    if (!props || !props.name) throw new Error("A Rune icon needs a Lucide name.");
    return kit.h(host, propsOf("icon", props));
  }
  function vector(props) {
    if (!props || !(props.w > 0 && props.h > 0) || !Array.isArray(props.paths)) throw new Error("A Rune vector needs w, h and paths.");
    return kit.h(host, propsOf("vector", props));
  }
  // What ui.Svg paints through. Not a tag of its own.
  function picture(props) {
    return kit.h(host, propsOf("picture", props));
  }
  function hex(color) {
    if (typeof color !== "string" || !/^#[\da-f]{6}([\da-f]{2})?$/i.test(color)) throw new TypeError("ui.hex needs #RRGGBB or #RRGGBBAA");
    return color;
  }
  const tags = { col: container("col"), row: container("row"), box: container("box"), spacer: container("spacer"), glass: container("glass"), text, rich, icon, input, vector, picture };
  for (const tag of ["image", "video", "audio"]) {
    tags[tag] = (props) => kit.h(host, propsOf(tag, props));
  }
  function h(tag, props, ...kids) {
    if (typeof tag === "function") return tag(kids.length ? { ...props, children: kids.length === 1 ? kids[0] : kids } : props || {});
    const children = [];
    flatten(kids, children);
    if (tag === Fragment) return children;
    if (!Object.prototype.hasOwnProperty.call(tags, tag)) throw new TypeError("Unknown Rune tag: " + tag);
    if (tag === "text") return text(children.map(words).join(""), props);
    if (tag === "rich") return rich(children, props);
    if (tag === "icon" || tag === "input" || tag === "vector") return tags[tag](props);
    return tags[tag](props, children);
  }
  const ui = { hex, h, Fragment };
  for (const tag of Object.keys(tags)) {
    ui[tag] = (...args) => {
      if (args.length > 2) throw new TypeError("Use one props object and a child list");
      return tags[tag](...args);
    };
  }
  // The same in-VM capabilities as a regular View. Only the host session can
  // grant calls. Keep storage reads synchronous and subscribed during render.
  const storage = kit.stella.storage;
  function all() {
    const values = Object.create(null);
    for (const key of storage.keys()) values[key] = storage.get(key);
    return values;
  }
  const listeners = { data: new Set(), theme: new Set(), storage: new Set() };
  const listen = (set) => (fn) => {
    if (typeof fn !== "function") throw new TypeError("Expected a listener function.");
    const callback = action(fn);
    set.add(callback);
    return () => set.delete(callback);
  };
  const stella = {
    ...kit.stella,
    kind: kit.rune.kind,
    invalidate: update,
    setTimeout: timer(setTimeout), clearTimeout,
    setInterval: timer(setInterval), clearInterval,
    get data() { return kit.useData(); },
    get theme() { return kit.useTheme(); },
    get platform() { return kit.useTheme().platform; },
    get viewport() { return kit.useViewport(); },
    onData: listen(listeners.data),
    onTheme: listen(listeners.theme),
    storage: {
      ...storage, all, onChange: listen(listeners.storage),
      set: (key, value) => value == null ? storage.remove(key) : storage.set(key, value),
    },
  };
  kit.rune.notify = (message, guard) => {
    const args = message.t === "storage" ? [message.key, message.value ?? undefined] : [message[message.t]];
    for (const fn of Array.from(listeners[message.t])) guard("event", () => fn(...args));
  };
  Object.assign(ui, runeControls(ui, stella));
  function requireModule(name) {
    if (name === "@rune/ui") return ui;
    if (name === "@stella/view") return stella;
    throw new Error("Unknown Rune module: " + name);
  }
  return function RuneView() {
    if (failure) throw failure;
    // A portable tab measures its first root before it has real dimensions.
    // Keep that pass out of user code: e.g. width - padding must never be
    // a negative canvas. useViewport subscribes this root to the real size.
    const room = kit.useViewport();
    if (!(room.width > 0 && room.height > 0)) return kit.h(host, { runeTag: "col", w: "full", h: "full", awaitingViewport: true });
    if (!render) {
      const mod = { exports: {} };
      factory(requireModule, mod, mod.exports, h, Fragment, stella.setTimeout, stella.setInterval);
      render = mod.exports && mod.exports.render;
      if (typeof render !== "function") throw new Error("A Rune view needs module.exports = { render(view) { ... } }.");
    }
    const result = render({ dark: kit.useTheme().dark, Handler: (fn) => fn });
    if (Array.isArray(result)) return tags.col(result);
    return childNode(result);
  };
}
