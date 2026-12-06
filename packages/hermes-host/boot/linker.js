// Links the oxc module format (engine/transpile, INTERFACES.md "T2c module format") inside the engine's JS VM:
// every module factory loads through `__stellaNative.core.loadUnit`, keyed by its graph hash, so a warm start runs
// cached bytecode and a swap compiles only the modules that changed. Plain JS: it runs before anything can transpile.
(function (g) {
  "use strict";
  var core = g.__stellaNative && g.__stellaNative.core;
  var loadUnit = core && core.loadUnit
    ? function (key, url, code) { return core.loadUnit(key, url, code); }
    : function (_key, url, code) { return (0, eval)(code + "\n//# sourceURL=" + url); };

  // `target: hermes` modules call babelHelpers (T2c); the host shims define the real ones, and their own modules
  // load before that, so a function made earlier looks the helper up again each time it runs.
  if (!g.babelHelpers) {
    var early = {};
    var deferMaker = function (name) {
      return function (fn) {
        return function () {
          if (g.babelHelpers === early) throw new Error("babelHelpers." + name + " ran before the host shims were installed");
          return g.babelHelpers[name](fn).apply(this, arguments);
        };
      };
    };
    var deferCall = function (name) {
      return function () {
        if (g.babelHelpers === early) throw new Error("babelHelpers." + name + " ran before the host shims were installed");
        return g.babelHelpers[name].apply(this, arguments);
      };
    };
    early.asyncToGenerator = deferMaker("asyncToGenerator");
    early.wrapAsyncGenerator = deferMaker("wrapAsyncGenerator");
    early.asyncIterator = deferCall("asyncIterator");
    early.awaitAsyncGenerator = deferCall("awaitAsyncGenerator");
    early.asyncGeneratorDelegate = deferCall("asyncGeneratorDelegate");
    g.babelHelpers = early;
  }

  function dirname(file) {
    var at = Math.max(file.lastIndexOf("/"), file.lastIndexOf("\\"));
    return at > 0 ? file.slice(0, at) : file;
  }

  function settled(value, error) {
    return {
      then: function (ok, fail) {
        try { return Promise.resolve(error ? (fail ? fail(error.e) : Promise.reject(error.e)) : ok ? ok(value) : value); }
        catch (e) { return Promise.reject(e); }
      },
      catch: function (fail) { return this.then(undefined, fail); },
      finally: function (f) { return this.then(function (v) { f(); return v; }, function (e) { f(); throw e; }); },
    };
  }

  /**
   * options: { host(spec) → module for an `x:` id or a bare specifier, wrap?: { params: string[], args: unknown[], tag: string },
   *            label: string }
   */
  function createLinker(options) {
    var entries = new Map();
    var helpers = null;
    var deps = null;
    var depValues = new Map();
    var entryFile = null;
    var wrap = options.wrap || null;

    function unit(key, url, code) {
      if (!wrap) return loadUnit(key, url, code);
      var outer = loadUnit(key ? key + "~" + wrap.tag : null, url, "(function (" + wrap.params.join(", ") + ") { return " + code + "\n})");
      return outer.apply(undefined, wrap.args);
    }

    function depValue(file, kind) {
      var key = kind + ":" + file;
      if (depValues.has(key)) return depValues.get(key);
      var info = deps && deps.info.entries[file];
      if (!info) throw new Error("package " + file + " isn't in the " + options.label + " packages bundle");
      var ns = deps.exports[info.name];
      var value = ns;
      if (kind === "r" && info.cjs) value = ns && ns.default;
      else if (ns && !ns.__esModule) {
        var facade = {};
        Object.defineProperty(facade, "__esModule", { value: true });
        Object.getOwnPropertyNames(ns).forEach(function (name) {
          Object.defineProperty(facade, name, { get: function () { return ns[name]; }, enumerable: true });
        });
        value = facade;
      }
      depValues.set(key, value);
      return value;
    }

    function resolve(id) {
      var raw = id.charCodeAt(0) === 0 ? id.slice(1) : id;
      if (raw[1] !== ":") return options.host(raw);
      var tag = raw[0], target = raw.slice(2);
      if (tag === "x") return options.host(target);
      if (tag === "d" || tag === "r") return depValue(target, tag);
      var entry = entries.get(target);
      if (!entry) throw new Error("module " + target + " isn't in the " + options.label + " build");
      return instance(entry);
    }

    function dynamic(id) {
      try { return settled(resolve(id)); } catch (e) { return settled(undefined, { e: e }); }
    }

    function makeRequire() {
      var req = function (id) { return resolve(id); };
      req.dynamic = dynamic;
      req.helpers = helpers;
      req.component = function (value) { return value; };
      return req;
    }

    function instance(entry) {
      if (entry.module) return entry.module.exports;
      if (entry.code == null) throw new Error("module " + entry.file + " has no code");
      var factory = unit(entry.hash, entry.file, entry.code);
      entry.code = null;
      var module = { exports: {} };
      entry.module = module;
      try {
        factory.call(module.exports, module.exports, makeRequire(), module, entry.file, dirname(entry.file));
      } catch (e) {
        entry.module = null;
        throw e;
      }
      return module.exports;
    }

    function loadHelpers(build) {
      if (!build.helpers || !build.helpers.code) return;
      var key = Object.keys(build.helpers.hashes).sort().map(function (k) { return build.helpers.hashes[k]; }).join(".");
      helpers = loadUnit("helpers~" + key, options.label + "-helpers.js", build.helpers.code)();
    }

    function loadDeps(build) {
      if (!build.deps || !build.deps.code) return;
      var file = dirname(build.entry) + "/" + options.label + "-packages.js";
      var factory = unit("deps~" + build.deps.hash, file, build.deps.code);
      var module = { exports: {} };
      var chunks = build.deps.chunks || {};
      var depsRequire = function (spec) { return options.host(spec.charCodeAt(0) === 0 ? spec.slice(3) : spec); };
      depsRequire.chunk = function (name) {
        if (chunks[name] === undefined) throw new Error("packages chunk " + name + " isn't in the " + options.label + " build");
        return unit("deps~" + build.deps.hash + ":" + name, file + "/" + name, chunks[name]);
      };
      factory.call(module.exports, module.exports, depsRequire, module, file, dirname(file));
      deps = { info: { hash: build.deps.hash, entries: build.deps.entries }, exports: module.exports };
      depValues.clear();
    }

    return {
      /** Takes a full build (graph + code for every module); modules evaluate on first require. */
      load: function (build) {
        entryFile = build.entry;
        loadHelpers(build);
        loadDeps(build);
        Object.keys(build.graph).forEach(function (file) {
          entries.set(file, { file: file, hash: build.graph[file].hash, code: build.code[file], module: null });
        });
        return this;
      },
      entry: function () { return resolve("m:" + entryFile); },
      require: resolve,
      depsEntries: function () { return deps ? deps.info.entries : {}; },
      depValue: depValue,
      have: function () {
        var out = {};
        entries.forEach(function (e, file) { out[file] = e.hash; });
        return out;
      },
    };
  }

  /** Boots the host kernel from its build (JSON text): builtins come from the shims the kernel's first module installs. */
  /** The shims' own module graph out of the kernel build: what every worker VM evaluates before its entry. */
  function workerBootBuild(build) {
    var bootFile = Object.keys(build.graph).filter(function (f) { return /[\/\\]hermes-host[\/\\]src[\/\\]boot\.ts$/.test(f); })[0];
    if (!bootFile) return null;
    var keep = {}, stack = [bootFile], packages = false;
    while (stack.length) {
      var file = stack.pop();
      if (keep[file] || !build.graph[file]) continue;
      keep[file] = true;
      (build.graph[file].imports || []).forEach(function (id) {
        var raw = id.charCodeAt(0) === 0 ? id.slice(1) : id;
        if (raw[0] === "m" && raw[1] === ":") stack.push(raw.slice(2));
        else if ((raw[0] === "d" || raw[0] === "r") && raw[1] === ":") packages = true;
      });
    }
    var sub = { entry: bootFile, graph: {}, code: {}, helpers: build.helpers, deps: packages ? build.deps : undefined };
    Object.keys(keep).forEach(function (file) { sub.graph[file] = build.graph[file]; sub.code[file] = build.code[file]; });
    return JSON.stringify(sub);
  }

  function bootKernel(json) {
    var build = typeof json === "string" ? JSON.parse(json) : json;
    var worker = g.__stellaNative && g.__stellaNative.worker;
    if (worker && worker.setBoot && !worker.isWorker) g.__stellaWorkerBootBuild = workerBootBuild(build);
    var linker = createLinker({
      label: "kernel",
      host: function (spec) {
        var builtins = g.__stellaBuiltins;
        var found = builtins && (builtins[spec] !== undefined ? builtins[spec] : builtins["node:" + spec]);
        if (found === undefined) throw Object.assign(new Error("Cannot find module '" + spec + "' from the host kernel"), { code: "MODULE_NOT_FOUND" });
        return found;
      },
    });
    return linker.load(build).entry();
  }

  g.__stellaLinker = { createLinker: createLinker, bootKernel: bootKernel };
})(globalThis);