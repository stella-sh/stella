// One registry per document or dedicated worker. Only the compiled JS factory enters the page VM;
// the native compiler and unit evaluator stay private to this bootstrap.
(function (N, loadUnit) {
  "use strict";
  delete globalThis.__stellaNative;
  const imports = new Map(), scopes = new Map(), registry = new Map();
  const own = Function.call.bind(Object.prototype.hasOwnProperty);
  const isMap = value => value !== null && typeof value === "object" && !Array.isArray(value);
  function asURL(name, base) {
    // Unlike a URL attribute, a bare module specifier is not a relative path.
    if (!/^(?:\.{0,2}\/|[a-z][a-z0-9+.-]*:)/i.test(name)) return null;
    // Embedded script URLs can be large. Absolute URLs don't need the referrer.
    try { return new URL(name, /^[a-z]/i.test(name) ? undefined : base).href; } catch (_) { return null; }
  }
  function merge(map, entries, base) {
    if (!isMap(entries)) throw new TypeError("Invalid import map");
    for (const key of Object.keys(entries)) {
      if (!key) continue;
      const name = asURL(key, base) || key;
      if (map.has(name)) continue;
      const address = typeof entries[key] === "string" && asURL(entries[key], base);
      map.set(name, address && (!key.endsWith("/") || address.endsWith("/")) ? address : null);
    }
  }
  function addMap(source, base) {
    const map = JSON.parse(source);
    if (!isMap(map)) throw new TypeError("Invalid import map");
    if (own(map, "integrity")) throw new TypeError("Unsupported module integrity policy");
    if (own(map, "imports")) merge(imports, map.imports, base);
    if (own(map, "scopes")) {
      if (!isMap(map.scopes)) throw new TypeError("Invalid import map scopes");
      for (const key of Object.keys(map.scopes)) {
        let url;
        try { url = new URL(key, base).href; } catch (_) { continue; }
        if (!scopes.has(url)) scopes.set(url, new Map());
        merge(scopes.get(url), map.scopes[key], base);
      }
    }
  }
  function lookup(map, name) {
    if (map.has(name)) return map.get(name);
    let prefix = "";
    for (const key of map.keys()) {
      if (key.length > prefix.length && key.endsWith("/") && name.startsWith(key)) prefix = key;
    }
    if (!prefix) return undefined;
    const target = map.get(prefix);
    if (!target) return null;
    const result = new URL(name.slice(prefix.length), target).href;
    return result.startsWith(target) ? result : null;
  }
  function resolve(specifier, base) {
    const spec = String(specifier), url = asURL(spec, base), name = url || spec;
    let found;
    if (scopes.size) {
      const matching = Array.from(scopes.keys()).filter(k => k === base || (k.endsWith("/") && base.startsWith(k)));
      for (const key of matching.sort((a, b) => b.length - a.length)) {
        found = lookup(scopes.get(key), name);
        if (found !== undefined) break;
      }
    }
    if (found === undefined) found = lookup(imports, name);
    if (found === undefined) found = url;
    if (!found) throw new TypeError("Unresolved module: " + spec.slice(0, 128));
    return found;
  }

  // Instantiate the whole graph before any body runs, including cycles. A
  // module script without src is a fresh entry, not a cache hit on the page URL.
  function instantiate(url, source, graph) {
    const external = source == null;
    if (external && registry.has(url)) {
      return registry.get(url);
    }
    if (registry.size >= 1024) throw new RangeError("Too many modules in this page");
    const record = { ns: Object.create(null), bindings: new Map(), url };
    if (external) registry.set(url, record);
    graph.push(record);
    // Never use the (potentially multi-megabyte) data URL as a stack frame.
    const label = url.startsWith("data:") ? "data:module" : url;
    const [[requests, checks, stars, topLevelAwait], factory] = loadUnit(null, label, N.compileModule(url, source));
    record.async = topLevelAwait;
    record.checks = checks;
    record.stars = stars;
    record.deps = requests.map(spec => instantiate(resolve(spec, url), null, graph));
    const meta = Object.assign(Object.create(null), { url, resolve: spec => resolve(spec, url) });
    const ready = new Promise(start => { record.start = start; });
    record.done = factory({
      deps: Object.freeze(record.deps.map(dep => dep.ns)), meta, ready,
      import: importFrom(url), export: (name, get) => record.bindings.set(name, get)
    });
    return record;
  }
  function gather(record, visited) {
    const bindings = new Map();
    if (visited.has(record)) return bindings;
    visited.add(record);
    for (const index of record.stars) {
      for (const [key, get] of gather(record.deps[index], visited)) {
        if (key !== "default") bindings.set(key, bindings.has(key) && bindings.get(key) !== get ? null : get);
      }
    }
    // Explicit exports shadow ambiguous stars, including in nested barrels.
    for (const [key, get] of record.bindings) bindings.set(key, get);
    return bindings;
  }
  function link(record) {
    const bindings = gather(record, new Set());
    for (const key of Array.from(bindings.keys()).sort()) {
      const get = bindings.get(key);
      if (get) Object.defineProperty(record.ns, key, { enumerable: true, get });
    }
    Object.defineProperty(record.ns, Symbol.toStringTag, { value: "Module" });
    Object.preventExtensions(record.ns);
  }
  function evaluate(record, order) {
    if (record.evaluation) return record.evaluation;
    if (record.visiting) return; // Back edge in the current depth-first walk.
    record.visiting = true;
    const pending = record.deps.map(dep => evaluate(dep, order));
    record.visiting = false;
    // The link gate is asynchronous even for ordinary synchronous modules.
    // Preserve depth-first side-effect order; only a top-level await can
    // let an unrelated sibling start before this branch has completed.
    if (order.tail) pending.push(order.tail);
    record.async = record.async || record.deps.some(dep => dep.async);
    record.evaluation = Promise.all(pending).then(() => {
      record.start();
      return record.done;
    });
    if (!record.async) order.tail = record.evaluation;
    return record.evaluation;
  }
  function run(url, source) {
    const graph = [];
    let root;
    try {
      root = instantiate(url, source, graph);
      graph.forEach(link);
      for (const record of graph) {
        for (const [index, name] of record.checks) {
          if (!own(record.deps[index].ns, name)) throw new SyntaxError("Missing module export: " + name);
        }
      }
    } catch (e) {
      for (const record of graph) {
        if (registry.get(record.url) === record) registry.delete(record.url);
      }
      throw e;
    }
    return evaluate(root, {}).then(() => root.ns);
  }
  function importFrom(base) {
    return function (specifier, options) {
      return Promise.resolve().then(() => {
        if (options && options.with && Object.keys(options.with).length) throw new TypeError("Unsupported module attributes");
        return run(resolve(specifier, base), null);
      });
    };
  }
  // The only hook needed by classic scripts. It can request exactly the same
  // embedded modules as import(), never source bytes, native APIs or app units.
  Object.defineProperty(globalThis, "__htmlImportFrom", { value: N.workerClose ? () => importFrom(N.workerURL) : importFrom });
  if (N.workerClose) {
    // A worker's entry is an external module in its own registry. Never accept
    // a document import map, an owner-provided referrer or a page callback.
    return function () {
      function failed(e) {
        try { N.error(e && e.stack || String(e)); } finally { N.workerClose(); }
      }
      try { run(N.workerURL, null).then(() => N.workerReady(), failed); }
      catch (e) { failed(e); }
    };
  }
  if (typeof HTMLScriptElement === "function") {
    HTMLScriptElement.supports = type => type === "module" || type === "importmap" || type === "classic";
  }
  return function (map, url, source, notify) {
    function failed(e) {
      if (notify >= 0) N.moduleDone(notify, false);
      N.error(e && e.stack || String(e));
    }
    try {
      if (map) { addMap(source, url); return; }
      run(url, source).then(() => { if (notify >= 0) N.moduleDone(notify, true); }, failed);
    } catch (e) { failed(e); }
  };
})(globalThis.__stellaNative.dom, globalThis.__stellaNative.core.loadUnit)