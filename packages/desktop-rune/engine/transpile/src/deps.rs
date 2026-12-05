use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::Path;
use std::sync::Arc;

use rayon::prelude::*;

use crate::resolve::{Resolver, Target};
use crate::transform::ModuleOut;
use crate::{Config, DepEntry, HelpersOut, Stamp, hash36, script_module, stamp_of, substitute, vite};

pub const HELPERS: &[(&str, &str)] = &[
    ("__export", "var __export = (target, all) => {\n  for (let name in all)\n    Object.defineProperty(target, name, { get: all[name], enumerable: true, configurable: true, set: (v) => { all[name] = () => v; } });\n};"),
    ("__toCommonJS", "var __toCommonJS = (from) => {\n  var entry = (__toCommonJS.cache ??= new WeakMap()).get(from), desc;\n  if (entry) return entry;\n  entry = Object.defineProperty({}, \"__esModule\", { value: true });\n  if (from && typeof from === \"object\" || typeof from === \"function\")\n    for (let key of Object.getOwnPropertyNames(from))\n      if (!Object.prototype.hasOwnProperty.call(entry, key))\n        Object.defineProperty(entry, key, { get: () => from[key], enumerable: !(desc = Object.getOwnPropertyDescriptor(from, key)) || desc.enumerable });\n  __toCommonJS.cache.set(from, entry);\n  return entry;\n};"),
    ("__toESM", "var __toESM = (mod, isNodeMode, target) => {\n  var canCache = mod != null && typeof mod === \"object\";\n  if (canCache) {\n    var cache = isNodeMode ? (__toESM.node ??= new WeakMap()) : (__toESM.esm ??= new WeakMap());\n    var cached = cache.get(mod);\n    if (cached) return cached;\n  }\n  target = mod != null ? Object.create(Object.getPrototypeOf(mod)) : {};\n  var to = isNodeMode || !mod || !mod.__esModule || !Object.prototype.hasOwnProperty.call(mod, \"default\") ? Object.defineProperty(target, \"default\", { value: mod, enumerable: true }) : target;\n  if (mod && typeof mod === \"object\" || typeof mod === \"function\")\n    for (let key of Object.getOwnPropertyNames(mod))\n      if (!Object.prototype.hasOwnProperty.call(to, key))\n        Object.defineProperty(to, key, { get: () => mod[key], enumerable: true });\n  if (canCache) cache.set(mod, to);\n  return to;\n};"),
    ("__reExport", "var __reExport = (target, mod, secondTarget) => {\n  var keys = mod && typeof mod === \"object\" || typeof mod === \"function\" ? Object.getOwnPropertyNames(mod) : [];\n  for (let key of keys)\n    if (!Object.prototype.hasOwnProperty.call(target, key) && key !== \"default\")\n      Object.defineProperty(target, key, { get: () => mod[key], enumerable: true });\n  if (secondTarget)\n    for (let key of keys)\n      if (!Object.prototype.hasOwnProperty.call(secondTarget, key) && key !== \"default\")\n        Object.defineProperty(secondTarget, key, { get: () => mod[key], enumerable: true });\n  return secondTarget;\n};"),
];

pub fn helpers_code() -> String {
    let body: Vec<&str> = HELPERS.iter().map(|(_, s)| *s).collect();
    let names: Vec<&str> = HELPERS.iter().map(|(n, _)| *n).collect();
    format!("(function() {{\n{}\nreturn {{ {} }};\n}})", body.join("\n"), names.join(", "))
}

pub fn helper_hashes() -> BTreeMap<String, String> {
    HELPERS.iter().map(|(n, s)| (n.to_string(), hash36(s.as_bytes()))).collect()
}

pub fn helpers_out(known: Option<&HashMap<String, String>>) -> HelpersOut {
    let hashes = helper_hashes();
    let same = known.is_some_and(|k| k.len() == hashes.len() && hashes.iter().all(|(n, h)| k.get(n) == Some(h)));
    HelpersOut { hashes, code: (!same).then(helpers_code) }
}

struct PkgFile {
    stamp: Option<Stamp>,
    out: Arc<ModuleOut>,
    targets: Vec<Target>,
}

pub struct DepsState {
    pub hash: String,
    pub entries: BTreeMap<String, DepEntry>,
    pub code: Arc<str>,
    pub files: Vec<String>,
    cache: HashMap<String, PkgFile>,
}

fn load_package(config: &Config, resolver: &Resolver, id: &str) -> Result<PkgFile, String> {
    let path = Path::new(id);
    let stamp = stamp_of(path);
    let ext = path.extension().and_then(|e| e.to_str()).unwrap_or("").to_ascii_lowercase();
    let out = match ext.as_str() {
        "json" => vite::json_module(&std::fs::read_to_string(path).map_err(|e| format!("{id}: {e}"))?),
        "js" | "mjs" | "cjs" | "jsx" | "ts" | "tsx" | "mts" | "cts" => {
            let source = std::fs::read_to_string(path).map_err(|e| format!("{id}: {e}"))?;
            script_module(config, path, &source, true)?
        }
        "css" => vite::css_module(),
        _ => vite::asset_module(config, path),
    };
    let targets = out
        .specs
        .iter()
        .map(|s| match resolver.resolve(&s.value, path, s.kind) {
            Ok(Target::App(_)) => Target::External(s.value.clone()),
            Ok(t) => t,
            Err(_) => Target::Unresolved(s.value.clone()),
        })
        .collect();
    Ok(PkgFile { stamp, out: Arc::new(out), targets })
}

pub fn build_deps(config: &Config, resolver: &Resolver, entries: &BTreeMap<String, bool>, hash: String, prev: Option<DepsState>) -> Result<DepsState, String> {
    let mut cache = prev.map(|p| p.cache).unwrap_or_default();
    let mut order: Vec<String> = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();
    let mut wave: Vec<String> = entries.keys().cloned().collect();
    for w in &wave {
        seen.insert(w.clone());
    }
    while !wave.is_empty() {
        let stale: Vec<String> = wave.iter().filter(|id| cache.get(*id).is_none_or(|f| f.stamp != stamp_of(Path::new(id)))).cloned().collect();
        let loaded: Vec<(String, Result<PkgFile, String>)> = stale.into_par_iter().map(|id| {
            let r = load_package(config, resolver, &id);
            (id, r)
        }).collect();
        for (id, r) in loaded {
            cache.insert(id, r?);
        }
        let mut next = Vec::new();
        for id in &wave {
            order.push(id.clone());
            for t in &cache[id].targets {
                if let Target::Package(p) = t
                    && seen.insert(p.clone())
                {
                    next.push(p.clone());
                }
            }
        }
        wave = next;
    }
    cache.retain(|id, _| seen.contains(id));

    let mut code = String::with_capacity(1 << 20);
    code.push_str(crate::FACTORY_HEAD);
    code.push_str("var __helpers = ");
    code.push_str(&helpers_code());
    code.push_str("();\nvar __outer = require;\nvar __defs = {\n");
    for (n, id) in order.iter().enumerate() {
        let f = &cache[id];
        let ids: Vec<String> = f
            .targets
            .iter()
            .map(|t| match t {
                Target::Package(p) => serde_json::to_string(&format!("\u{0}p:{p}")).unwrap(),
                Target::External(s) => serde_json::to_string(&format!("\u{0}x:{s}")).unwrap(),
                Target::App(s) | Target::Unresolved(s) => serde_json::to_string(s).unwrap(),
            })
            .map(|s| s.replace("\\u0000", "\\x00"))
            .collect();
        let importer_node = id.ends_with(".mjs");
        let node: Vec<bool> = f
            .targets
            .iter()
            .map(|t| match t {
                Target::External(_) => true,
                Target::Package(p) => importer_node && cache.get(p).is_some_and(|c| !c.out.esm),
                _ => false,
            })
            .collect();
        if n > 0 {
            code.push_str(",\n");
        }
        code.push_str(&serde_json::to_string(id).unwrap());
        code.push_str(": ");
        code.push_str(&substitute(&f.out.code, &ids, &node));
    }
    code.push_str("\n};\n");
    code.push_str(DEPS_RUNTIME);
    let mut out_entries = BTreeMap::new();
    for (n, id) in entries.keys().enumerate() {
        let cjs = !cache[id].out.esm;
        let name = format!("d{n}");
        code.push_str(&format!("Object.defineProperty(exports, \"{name}\", {{ enumerable: true, get: function () {{ return __entry({}, {cjs}); }} }});\n", serde_json::to_string(id).unwrap()));
        out_entries.insert(id.clone(), DepEntry { name, cjs });
    }
    code.push_str("})");
    let mut files = order.clone();
    files.sort();
    Ok(DepsState { hash, entries: out_entries, code: code.into(), files, cache })
}

const DEPS_RUNTIME: &str = r#"var __cache = new Map();
function __load(file) {
  var hit = __cache.get(file);
  if (hit) return hit.exports;
  var mod = { exports: {} };
  __cache.set(file, mod);
  __defs[file].call(mod.exports, mod.exports, __require, mod, file, file.slice(0, file.lastIndexOf("/")));
  return mod.exports;
}
function __resolve(id) {
  if (id.charCodeAt(0) === 0) return id[1] === "p" ? __load(id.slice(3)) : __outer(id.slice(3));
  return __outer(id);
}
var __require = Object.assign(function (id) { return __resolve(id); }, {
  helpers: __helpers,
  dynamic: function (id) { try { return Promise.resolve(__resolve(id)); } catch (error) { return Promise.reject(error); } },
  component: function (value) { return value; },
});
var __entries = new Map();
function __entry(file, cjs) {
  if (__entries.has(file)) return __entries.get(file);
  var value = cjs ? __helpers.__toESM(__load(file), 1) : __load(file);
  __entries.set(file, value);
  return value;
}
"#;

